/**
 * Memulai live sebuah kampanye. Dipakai tombol Start, scheduler, kontrol Telegram,
 * dan lanjut otomatis supaya semuanya berperilaku sama.
 */
import { db, logEvent, readJson } from '../db/database.js';
import { startFfmpegStream, startSimulcastStream } from './ffmpegRunner.js';
import { startYoutubeLiveCampaign } from './youtubeLiveService.js';
import { createFacebookLiveVideo, endFacebookLiveVideo } from './facebookLiveService.js';
import { resolveCampaignVideos, playlistSummary } from './videoPlaylist.js';
import { pickCampaignThumbnail, pickCampaignTitle, hasActiveStream } from '../utils/campaignAssets.js';

function httpError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function loadCampaign(campaignId) {
  const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(Number(campaignId));
  if (!campaign) throw httpError('Kampanye tidak ditemukan.', 404);
  return { campaign, cfg: readJson(campaign.config_json, {}) };
}

function assertIdle(campaignId) {
  if (hasActiveStream(campaignId)) throw httpError('Kampanye ini sudah live. Hentikan dulu sebelum memulai lagi.', 409);
}

function markActive(campaignId) {
  db.prepare("UPDATE campaigns SET status = 'Aktif', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(campaignId);
}

export function isYoutubeCampaign(campaign) {
  return campaign.mode === 'YouTube API' || readJson(campaign.config_json, {}).mode === 'YouTube API';
}

/** Durasi auto-stop dari form kampanye YouTube dalam menit (0 = non-stop). */
export function youtubeFormDuration(cfg) {
  if ((cfg.youtubeAutoStopEnabled ?? cfg.autoStopEnabled ?? true) === false) return 0;
  const mode = cfg.durationMode || cfg.youtubeDurationMode || 'Tetap (Pilih Durasi Jam)';
  if (mode === 'Tetap (Pilih Durasi Jam)') {
    return Math.round((parseFloat(cfg.stopTime || cfg.youtubeStopTime || '0') || 0) * 60);
  }
  if (mode === 'Acak (Random Range)') {
    let min = parseFloat(cfg.randomStopMin || '1') || 1;
    let max = parseFloat(cfg.randomStopMax || '3') || 3;
    if (max < min) [min, max] = [max, min];
    return Math.round((min + Math.random() * (max - min)) * 60);
  }
  return parseInt(cfg.repeatLiveDuration || '60', 10) || 60;
}

/** Live lewat YouTube Data API. `durationMinutes` kosong berarti mengikuti form kampanye. */
export async function startYoutubeCampaign(campaignId, { durationMinutes, channelId, scheduledStartTime, reuse } = {}) {
  const { campaign, cfg } = loadCampaign(campaignId);
  assertIdle(campaign.id);
  const minutes = durationMinutes ?? youtubeFormDuration(cfg);
  return startYoutubeLiveCampaign(campaign.id, {
    durationMinutes: minutes > 0 ? minutes : undefined,
    channelIdOverride: channelId,
    scheduledStartTime: scheduledStartTime || null,
    reuse,
  });
}

/** Live ke satu tujuan RTMP, atau ke Facebook bila kampanye memakai Halaman Facebook. */
export async function startRtmpCampaign(campaignId, options = {}) {
  const { campaign, cfg } = loadCampaign(campaignId);
  const id = campaign.id;
  let rtmpUrl = String(options.rtmpUrl || cfg.rtmpUrl || '').trim();
  let streamKey = String(options.streamKey || cfg.streamKey || '').trim();

  // Ditentukan lebih dulu supaya video yang bermasalah tidak meninggalkan live kosong di Facebook
  const videos = await resolveCampaignVideos(cfg, campaign.name);
  const chosenVideo = videos.video;
  // Dicek setelah membaca format video (async) agar klik ganda tidak memulai dua live
  assertIdle(id);

  const chosenThumbnail = cfg.thumbnailMode === 'Tanpa thumbnail' ? null : pickCampaignThumbnail(cfg);
  const chosenTitle = pickCampaignTitle(cfg.liveTitles, campaign.name);

  // Facebook Live via Graph API: buat live video dan pakai RTMPS dinamis dari Facebook
  let facebookLive = null;
  let pageToken = null;
  if (cfg.facebookPageId) {
    pageToken = db.prepare('SELECT access_token FROM facebook_pages WHERE page_id = ?').get(String(cfg.facebookPageId))?.access_token;
    if (!pageToken) throw httpError('Halaman Facebook pada kampanye ini belum tersambung di Pengaturan.');
    facebookLive = await createFacebookLiveVideo({
      pageId: String(cfg.facebookPageId),
      pageAccessToken: pageToken,
      title: chosenTitle,
      description: cfg.description || '',
    });
    rtmpUrl = facebookLive.secureStreamUrl || facebookLive.streamUrl;
    streamKey = '';
  }
  if (!rtmpUrl) throw httpError('RTMP URL tidak ditemukan. Isi RTMP URL di form kampanye dan simpan draft dulu.');

  let started;
  try {
    started = startFfmpegStream({
      campaignId: id,
      platform: facebookLive ? 'Facebook Live' : (cfg.platform || 'Manual RTMP'),
      inputPath: chosenVideo.path,
      playlist: videos.playlist,
      rtmpUrl,
      streamKey,
      encoder: cfg.encoder || {},
      durationMinutes: options.durationMinutes,
      // URL Facebook hanya berlaku untuk satu live video, jadi live baru dibuat saat melanjutkan
      resume: facebookLive ? { kind: 'campaign' } : { kind: 'campaign', rtmpUrl, streamKey },
    });
  } catch (err) {
    if (facebookLive) await endFacebookLiveVideo(facebookLive.liveVideoId, pageToken).catch(() => {});
    throw err;
  }

  markActive(id);
  db.prepare('UPDATE streams SET chosen_video_id = ?, chosen_thumbnail_id = ?, chosen_title = ?, facebook_live_video_id = ?, facebook_watch_url = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(chosenVideo.id ?? null, chosenThumbnail?.id ?? null, chosenTitle, facebookLive?.liveVideoId ?? null, facebookLive?.permalinkUrl ?? null, started.streamId);
  logEvent('INFO', 'Kampanye', `Campaign #${id} "${campaign.name}" dimulai. Video: ${chosenVideo.name}, Thumbnail: ${chosenThumbnail?.name || 'none'}, Judul: ${chosenTitle}`);

  return {
    streamId: started.streamId,
    pid: started.pid,
    chosenVideo: { id: chosenVideo.id, name: chosenVideo.name },
    ...playlistSummary(videos),
    chosenThumbnail: chosenThumbnail ? { id: chosenThumbnail.id, name: chosenThumbnail.name } : null,
    chosenTitle,
    facebookWatchUrl: facebookLive?.permalinkUrl ?? null,
  };
}

/** Live ke 2 sampai 5 tujuan sekaligus. */
export async function startSimulcastCampaign(campaignId, { targets, durationMinutes } = {}) {
  const { campaign, cfg } = loadCampaign(campaignId);
  const videos = await resolveCampaignVideos(cfg, campaign.name);
  assertIdle(campaign.id);
  const started = startSimulcastStream({
    campaignId: campaign.id,
    platform: `Simulcast (${targets.map((t) => t.name).join(', ')})`,
    inputPath: videos.video.path,
    playlist: videos.playlist,
    targets,
    encoder: cfg.encoder || {},
    durationMinutes,
  });
  markActive(campaign.id);
  db.prepare('UPDATE streams SET chosen_video_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(videos.video.id ?? null, started.streamId);
  logEvent('INFO', 'Kampanye', `Campaign #${campaign.id} simulcast dimulai ke ${targets.length} platform. Stream #${started.streamId}`);
  return {
    streamId: started.streamId,
    pid: started.pid,
    chosenVideo: { id: videos.video.id, name: videos.video.name },
    ...playlistSummary(videos),
    targets: targets.map((t) => ({ name: t.name })),
  };
}

/** Mulai kampanye sesuai modenya, dengan pengaturan yang tersimpan. */
export function startCampaign(campaignId) {
  const { campaign } = loadCampaign(campaignId);
  return isYoutubeCampaign(campaign) ? startYoutubeCampaign(campaign.id) : startRtmpCampaign(campaign.id);
}
