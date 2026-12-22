import { Router } from 'express';
import { db } from '../../db/database.js';
import { requireAuth } from '../../middleware/auth.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { serializeStream } from '../../utils/serializers.js';
import { listRunningStreams, startFfmpegStream, stopFfmpegStream, resetCampaignStatusIfIdle, ACTIVE_STATUS_SQL } from '../ffmpegRunner.js';
import { getLiveStreamStats } from '../youtubeAnalyticsService.js';
import { pickCampaignThumbnail, pickCampaignTitle, hasActiveStream } from '../../utils/campaignAssets.js';
import { resolveCampaignVideos, playlistSummary } from '../videoPlaylist.js';

export const streamsRouter = Router();
streamsRouter.use(requireAuth);

// ── GET /streams ──────────────────────────────────────────────────────────────
streamsRouter.get('/', asyncHandler(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
  const offset = (page - 1) * limit;

  const totalRow = db.prepare('SELECT COUNT(*) as total FROM streams').get();
  const rows = db.prepare('SELECT * FROM streams ORDER BY created_at DESC LIMIT ? OFFSET ?').all(limit, offset);
  
  res.json({ 
    streams: rows.map(serializeStream), 
    running: listRunningStreams(),
    pagination: {
      page,
      limit,
      total: totalRow.total,
      totalPages: Math.ceil(totalRow.total / limit)
    }
  });
}));

// ── GET /streams/running — hanya stream yang sedang Online ───────────────────
streamsRouter.get('/running', asyncHandler(async (req, res) => {
  const rows = db.prepare(
    `SELECT * FROM streams WHERE status IN (${ACTIVE_STATUS_SQL}) ORDER BY created_at DESC`
  ).all();
  const running = listRunningStreams();
  res.json({
    streams: rows.map(serializeStream),
    processes: running,
    count: rows.length,
  });
}));

// ── POST /streams/start  (start langsung dengan assetId) ─────────────────────
streamsRouter.post('/start', asyncHandler(async (req, res) => {
  const campaignId = req.body.campaignId ? Number(req.body.campaignId) : null;
  const platform   = String(req.body.platform || 'Manual RTMP');
  const assetId    = req.body.assetId ? Number(req.body.assetId) : null;
  const asset      = assetId ? db.prepare("SELECT * FROM assets WHERE id = ? AND type = 'Video'").get(assetId) : null;
  const rtmpUrl    = String(req.body.rtmpUrl   || '').trim();
  const streamKey  = String(req.body.streamKey || '').trim();
  const encoder    = req.body.encoder || {};

  // inputPath bebas tidak lagi diterima: hanya file dari Pustaka Aset
  if (!asset?.path) return res.status(400).json({ error: 'Pilih asset video dari Pustaka Aset.' });
  if (campaignId && hasActiveStream(campaignId)) {
    return res.status(409).json({ error: 'Kampanye ini sudah memiliki stream yang aktif.' });
  }

  const started = startFfmpegStream({ campaignId, platform, inputPath: asset.path, rtmpUrl, streamKey, encoder });
  res.status(201).json({
    streamId: started.streamId,
    pid: started.pid,
    chosenVideo: { id: asset.id, name: asset.name },
  });
}));

// ── POST /streams/start-campaign ─────────────────────────────────────────────
// Baca campaign dari SQLite → pilih video & thumbnail acak → jalankan FFmpeg
// ─────────────────────────────────────────────────────────────────────────────
streamsRouter.post('/start-campaign', asyncHandler(async (req, res) => {
  const campaignId = req.body.campaignId ? Number(req.body.campaignId) : null;
  if (!campaignId) return res.status(400).json({ error: 'campaignId wajib diisi.' });

  const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(campaignId);
  if (!campaign) return res.status(404).json({ error: 'Kampanye tidak ditemukan.' });

  let cfg = {};
  try { cfg = JSON.parse(campaign.config_json || '{}'); } catch { cfg = {}; }

  const rtmpUrl   = String(req.body.rtmpUrl   || cfg.rtmpUrl   || '').trim();
  const streamKey = String(req.body.streamKey || cfg.streamKey || '').trim();
  if (!rtmpUrl) return res.status(400).json({ error: 'RTMP URL wajib diisi untuk memulai stream.' });

  const videos = await resolveCampaignVideos(cfg, campaign.name);
  const chosenVideo = videos.video;
  // Dicek setelah membaca format video (async) agar klik ganda tidak memulai dua live
  if (hasActiveStream(campaignId)) return res.status(409).json({ error: 'Kampanye ini sudah memiliki stream yang aktif.' });
  const chosenThumbnail = cfg.thumbnailMode === 'Tanpa thumbnail' ? null : pickCampaignThumbnail(cfg);
  const chosenTitle = pickCampaignTitle(cfg.liveTitles, campaign.name);

  const encoder  = cfg.encoder || req.body.encoder || {};
  const platform = cfg.platform || 'Manual RTMP';

  const started = startFfmpegStream({ campaignId, platform, inputPath: chosenVideo.path, playlist: videos.playlist, rtmpUrl, streamKey, encoder });
  db.prepare('UPDATE campaigns SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run('Aktif', campaignId);

  db.prepare(
    `UPDATE streams SET chosen_video_id = ?, chosen_thumbnail_id = ?, chosen_title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
  ).run(chosenVideo.id ?? null, chosenThumbnail?.id ?? null, chosenTitle, started.streamId);

  res.status(201).json({
    streamId: started.streamId,
    pid: started.pid,
    chosenVideo:     { id: chosenVideo.id, name: chosenVideo.name },
    ...playlistSummary(videos),
    chosenThumbnail: chosenThumbnail ? { id: chosenThumbnail.id, name: chosenThumbnail.name } : null,
    chosenTitle,
  });
}));

// ── POST /streams/:id/stop ────────────────────────────────────────────────────
streamsRouter.post('/:id/stop', asyncHandler(async (req, res) => {
  const streamId = Number(req.params.id);
  const stream = db.prepare('SELECT campaign_id FROM streams WHERE id = ?').get(streamId);
  if (!stream) return res.status(404).json({ error: 'Stream tidak ditemukan.' });

  if (stream.campaign_id) {
    // Lewat streamManager agar chatbot, monitoring, broadcast YouTube & Facebook ikut dibereskan
    const { stopActiveCampaignStream } = await import('../streamManager.js');
    const result = await stopActiveCampaignStream(stream.campaign_id, { streamId });
    resetCampaignStatusIfIdle(stream.campaign_id);
    return res.json(result);
  }
  res.json(stopFfmpegStream(streamId));
}));

// ── POST /streams/delete ──────────────────────────────────────────────────────
streamsRouter.post('/delete', asyncHandler(async (req, res) => {
  const ids = req.body.ids || [];
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'Berikan array id stream yang ingin dihapus.' });
  }
  // BUG-M4 FIX: Validasi bahwa semua id adalah integer positif sebelum query ke DB
  const validIds = ids.map(Number).filter(id => Number.isInteger(id) && id > 0);
  if (validIds.length === 0) {
    return res.status(400).json({ error: 'ID stream tidak valid. Semua ID harus berupa integer positif.' });
  }
  const placeholders = validIds.map(() => '?').join(', ');
  const info = db.prepare(`DELETE FROM streams WHERE id IN (${placeholders})`).run(...validIds);
  res.json({ message: `${info.changes} riwayat stream berhasil dihapus.` });
}));

// ── POST /streams/sync ────────────────────────────────────────────────────────
streamsRouter.post('/sync', asyncHandler(async (req, res) => {
  const ids = req.body.ids || [];
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'Berikan array id stream yang ingin disinkronkan.' });
  }

  let syncedCount = 0;
  for (const streamId of ids) {
    const stream = db.prepare('SELECT * FROM streams WHERE id = ?').get(streamId);
    if (!stream || !stream.youtube_broadcast_id || !stream.campaign_id) continue;

    const campaign = db.prepare('SELECT config_json FROM campaigns WHERE id = ?').get(stream.campaign_id);
    if (!campaign) continue;

    let cfg = {};
    try { cfg = JSON.parse(campaign.config_json || '{}'); } catch { continue; }
    if (!cfg.youtubeChannelId) continue;

    try {
      const stats = await getLiveStreamStats(cfg.youtubeChannelId, stream.youtube_broadcast_id);
      if (stats) {
        db.prepare(`
          UPDATE streams 
          SET youtube_total_views = ?,
              youtube_likes = ?,
              youtube_comments = ?,
              youtube_stats_updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(stats.viewCount, stats.likeCount, stats.commentCount, streamId);
        syncedCount++;
      }
    } catch (err) {
      console.warn(`Gagal sinkronisasi stream #${streamId}:`, err.message);
    }
  }

  res.json({ message: `${syncedCount} dari ${ids.length} stream berhasil disinkronkan dengan YouTube Studio.` });
}));
