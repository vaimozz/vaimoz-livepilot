/**
 * YouTube Live Service
 * 
 * Service untuk mengelola lifecycle YouTube live broadcast:
 * - Create broadcast & stream
 * - Bind broadcast ke stream
 * - Transition broadcast status (testing → live)
 * - Upload thumbnail
 * - Add to playlist
 * - Stop broadcast
 */

import { google } from 'googleapis';
import fs from 'node:fs';
import { db, logEvent } from '../db/database.js';
import { getOAuthClient, youtubeWithTokens } from './youtubeService.js';
import { getChannelTokens } from './youtubeTokenUtils.js'; // BUG-020 FIX: Shared utility
import { consumeQuota } from './youtubeQuotaTracker.js';

// getChannelTokens sekarang di youtubeTokenUtils.js (BUG-020 FIX)

/**
 * Parse Spintax format e.g. {Hello|Hi|Hey} there!
 */
function parseSpintax(text) {
  if (!text) return text;
  let result = String(text);
  let matches;
  while ((matches = /\{([^{}]+)\}/.exec(result)) !== null) {
    const options = matches[1].split('|');
    const randomOption = options[Math.floor(Math.random() * options.length)];
    result = result.substring(0, matches.index) + randomOption + result.substring(matches.index + matches[0].length);
  }
  return result;
}

/**
 * Create YouTube live broadcast and stream
 * Returns: { broadcast, stream, rtmpUrl, streamKey }
 */
export async function createYoutubeLiveBroadcast(options) {
  const {
    channelId,
    title = 'Vaimoz LivePilot Stream',
    description = '',
    categoryId = '10',
    privacyStatus = 'public',
    scheduledStartTime = null,
    enableAutoStart = true,
    enableAutoStop = true,
    recordFromStart = true,
    frameRate = '30fps',
    resolution = '1080p',
    tags = [],
  } = options;

  const tokens = getChannelTokens(channelId);
  const youtube = youtubeWithTokens(tokens);

  // Calculate scheduled start time (default: 10 minutes from now)
  const startTime = scheduledStartTime || new Date(Date.now() + 10 * 60 * 1000).toISOString();

  // Parse Spintax
  let finalTitle = parseSpintax(title);
  let finalDesc = parseSpintax(description);

  // Batasi panjang judul maksimal 100 karakter untuk YouTube
  if (finalTitle.length > 100) {
    finalTitle = finalTitle.substring(0, 97) + '...';
  }

  logEvent('INFO', 'YouTube Live', `Creating broadcast: ${finalTitle}`);

  // 1. Create broadcast
  const broadcastResponse = await youtube.liveBroadcasts.insert({
    part: ['snippet', 'status', 'contentDetails'],
    requestBody: {
      snippet: {
        title: finalTitle,
        description: finalDesc,
        scheduledStartTime: startTime,
      },
      status: {
        privacyStatus,
        selfDeclaredMadeForKids: false,
      },
      contentDetails: {
        enableAutoStart,
        enableAutoStop,
        recordFromStart,
        enableDvr: true,
        enableContentEncryption: false,
        enableEmbed: false,
        latencyPreference: 'normal',
      },
    },
  });

  const broadcast = broadcastResponse.data;
  logEvent('INFO', 'YouTube Live', `Broadcast created: ${broadcast.id}`);

  // 2-3. Create stream & bind. Jika gagal, hapus broadcast agar tidak ada broadcast yatim.
  let stream;
  try {
  const streamResponse = await youtube.liveStreams.insert({
    part: ['snippet', 'cdn', 'status'],
    requestBody: {
      snippet: {
        title: `${finalTitle} - Stream`,
      },
      cdn: {
        frameRate,
        ingestionType: 'rtmp',
        resolution,
      },
    },
  });

  stream = streamResponse.data;
  logEvent('INFO', 'YouTube Live', `Stream created: ${stream.id}`);

  // 3. Bind broadcast to stream
  await youtube.liveBroadcasts.bind({
    part: ['id', 'snippet', 'contentDetails', 'status'],
    id: broadcast.id,
    streamId: stream.id,
  });
  } catch (error) {
    logEvent('ERROR', 'YouTube Live', `Gagal menyiapkan stream untuk broadcast ${broadcast.id}, membersihkan: ${error.message}`);
    await youtube.liveBroadcasts.delete({ id: broadcast.id }).catch(() => {});
    if (stream?.id) await youtube.liveStreams.delete({ id: stream.id }).catch(() => {});
    throw error;
  }

  logEvent('INFO', 'YouTube Live', `Broadcast ${broadcast.id} bound to stream ${stream.id}`);

  // 4. Update video metadata to set categoryId, tags, and AI content
  // Dilakukan SETELAH bind agar tidak tertimpa oleh sinkronisasi internal YouTube
  try {
    let videoFound = false;
    let retries = 0;
    
    while (!videoFound && retries < 3) {
      await new Promise(resolve => setTimeout(resolve, 3000));
      
      const videoResponse = await youtube.videos.list({
        part: ['snippet'],
        id: [broadcast.id]
      });
      if (tokens.project?.clientId) consumeQuota(tokens.project.clientId, 1);
      
      if (videoResponse.data.items && videoResponse.data.items.length > 0) {
        videoFound = true;
        const video = videoResponse.data.items[0];
        const videoSnippet = video.snippet || {};

        // Hanya field snippet yang bisa ditulis; status tidak dikirim ulang agar tidak menimpa
        // field read-only / privacy yang sudah diset di broadcast.
        await youtube.videos.update({
          part: ['snippet'],
          requestBody: {
            id: broadcast.id,
            snippet: {
              title: videoSnippet.title,
              description: videoSnippet.description,
              defaultLanguage: videoSnippet.defaultLanguage,
              categoryId: String(categoryId || '10'),
              tags: Array.isArray(tags) ? tags : String(tags || '').split(',').map(t => t.trim()).filter(Boolean),
            },
          }
        });
        logEvent('INFO', 'YouTube Live', `Updated categoryId and tags for video ${broadcast.id}`);
      } else {
        retries++;
        logEvent('WARN', 'YouTube Live', `Video entity ${broadcast.id} not found yet, retrying... (${retries}/3)`);
      }
    }
  } catch (error) {
    logEvent('WARN', 'YouTube Live', `Failed to update video category and tags: ${error.message}`);
  }

  // Report quota usage
  if (tokens.project?.clientId) {
    consumeQuota(tokens.project.clientId, 200); // Insert Broadcast (50), Update Video (50), Insert Stream (50), Bind (50)
  }

  // Extract RTMP URL and stream key
  const rtmpUrl = stream.cdn?.ingestionInfo?.ingestionAddress || '';
  const streamKey = stream.cdn?.ingestionInfo?.streamName || '';

  return {
    broadcast,
    stream,
    rtmpUrl,
    streamKey,
    broadcastId: broadcast.id,
    streamId: stream.id,
    watchUrl: `https://www.youtube.com/watch?v=${broadcast.id}`,
  };
}

/**
 * Transition broadcast to 'live' status
 * Call this after FFmpeg starts streaming
 */
export async function transitionBroadcastToLive(channelId, broadcastId) {
  const tokens = getChannelTokens(channelId);
  const youtube = youtubeWithTokens(tokens);

  logEvent('INFO', 'YouTube Live', `Transitioning broadcast ${broadcastId} to live`);

  // Get current status first to avoid invalid transition
  const current = await getBroadcastStatus(channelId, broadcastId);
  const currentStatus = current?.status?.lifeCycleStatus;

  logEvent('INFO', 'YouTube Live', `Broadcast ${broadcastId} current status: ${currentStatus}`);

  try {
    // If already live, skip transition
    if (currentStatus === 'live') {
      logEvent('INFO', 'YouTube Live', `Broadcast ${broadcastId} already live, skipping transition`);
      return current;
    }

    // Only attempt manual transition if NOT using autoStart (i.e. status is 'ready' or 'testing')
    if (currentStatus === 'testing') {
      // Already in testing, just go live
      const response = await youtube.liveBroadcasts.transition({
        part: ['id', 'status', 'snippet'],
        broadcastStatus: 'live',
        id: broadcastId,
      });
      logEvent('INFO', 'YouTube Live', `Broadcast ${broadcastId} → live`);
      return response.data;
    }

    if (currentStatus === 'ready') {
      // Go through testing first
      await youtube.liveBroadcasts.transition({
        part: ['id', 'status'],
        broadcastStatus: 'testing',
        id: broadcastId,
      });
      logEvent('INFO', 'YouTube Live', `Broadcast ${broadcastId} → testing`);
      await new Promise(resolve => setTimeout(resolve, 5000));

      const response = await youtube.liveBroadcasts.transition({
        part: ['id', 'status', 'snippet'],
        broadcastStatus: 'live',
        id: broadcastId,
      });
      logEvent('INFO', 'YouTube Live', `Broadcast ${broadcastId} → live`);
      return response.data;
    }

    // For any other status (created, liveStarting, etc.) — throw to caller
    throw new Error(`Invalid transition: broadcast is in status '${currentStatus}', cannot transition to live yet`);

  } catch (error) {
    logEvent('ERROR', 'YouTube Live', `Failed to transition broadcast: ${error.message}`);
    throw error;
  }
}

/**
 * Upload custom thumbnail to broadcast
 */
export async function uploadBroadcastThumbnail(channelId, broadcastId, thumbnailPath) {
  if (!thumbnailPath || !fs.existsSync(thumbnailPath)) {
    logEvent('WARN', 'YouTube Live', `Thumbnail not found: ${thumbnailPath}`);
    return null;
  }

  const tokens = getChannelTokens(channelId);
  const youtube = youtubeWithTokens(tokens);

  logEvent('INFO', 'YouTube Live', `Uploading thumbnail for broadcast ${broadcastId}`);

  try {
    if (tokens.project?.clientId) consumeQuota(tokens.project.clientId, 50);
    const response = await youtube.thumbnails.set({
      videoId: broadcastId,
      media: {
        body: fs.createReadStream(thumbnailPath),
      },
    });

    logEvent('INFO', 'YouTube Live', `Thumbnail uploaded for broadcast ${broadcastId}`);
    return response.data;
  } catch (error) {
    logEvent('ERROR', 'YouTube Live', `Failed to upload thumbnail: ${error.message}`);
    return null;
  }
}

/**
 * Add broadcast to playlist
 */
export async function addBroadcastToPlaylist(channelId, broadcastId, playlistId) {
  if (!playlistId) return null;

  const tokens = getChannelTokens(channelId);
  const youtube = youtubeWithTokens(tokens);

  logEvent('INFO', 'YouTube Live', `Adding broadcast ${broadcastId} to playlist ${playlistId}`);

  try {
    if (tokens.project?.clientId) consumeQuota(tokens.project.clientId, 50);
    const response = await youtube.playlistItems.insert({
      part: ['snippet'],
      requestBody: {
        snippet: {
          playlistId,
          resourceId: {
            kind: 'youtube#video',
            videoId: broadcastId,
          },
        },
      },
    });

    logEvent('INFO', 'YouTube Live', `Broadcast added to playlist ${playlistId}`);
    return response.data;
  } catch (error) {
    logEvent('ERROR', 'YouTube Live', `Failed to add to playlist: ${error.message}`);
    return null;
  }
}

/**
 * Stop/Complete broadcast
 */
export async function completeBroadcast(channelId, broadcastId) {
  const tokens = getChannelTokens(channelId);
  const youtube = youtubeWithTokens(tokens);

  logEvent('INFO', 'YouTube Live', `Completing broadcast ${broadcastId}`);

  try {
    if (tokens.project?.clientId) consumeQuota(tokens.project.clientId, 50);
    const response = await youtube.liveBroadcasts.transition({
      part: ['id', 'status'],
      broadcastStatus: 'complete',
      id: broadcastId,
    });

    logEvent('INFO', 'YouTube Live', `Broadcast ${broadcastId} completed`);
    return response.data;
  } catch (error) {
    logEvent('ERROR', 'YouTube Live', `Failed to complete broadcast: ${error.message}`);
    throw error;
  }
}

/**
 * Get broadcast status
 */
export async function getBroadcastStatus(channelId, broadcastId) {
  const tokens = getChannelTokens(channelId);
  const youtube = youtubeWithTokens(tokens);

  try {
    const response = await youtube.liveBroadcasts.list({
      part: ['id', 'snippet', 'status', 'contentDetails'],
      id: [broadcastId],
    });
    if (tokens.project?.clientId) consumeQuota(tokens.project.clientId, 1);

    return response.data.items?.[0] || null;
  } catch (error) {
    logEvent('ERROR', 'YouTube Live', `Failed to get broadcast status: ${error.message}`);
    return null;
  }
}

/**
 * Cleanup failed broadcast and stream
 */
export async function cleanupFailedStream(channelId, broadcastId, streamId) {
  const tokens = getChannelTokens(channelId);
  const youtube = youtubeWithTokens(tokens);

  try {
    if (broadcastId) {
      const current = await getBroadcastStatus(channelId, broadcastId);
      const status = current?.status?.lifeCycleStatus;
      
      if (status === 'live' || status === 'testing') {
        logEvent('INFO', 'YouTube Live', `Broadcast ${broadcastId} is ${status}, transitioning to complete`);
        await youtube.liveBroadcasts.transition({
          part: ['id', 'status'],
          broadcastStatus: 'complete',
          id: broadcastId,
        });
      } else if (status === 'created' || status === 'ready') {
        // Hanya broadcast yang belum pernah tayang yang dihapus (tidak ada rekaman yang hilang)
        logEvent('INFO', 'YouTube Live', `Broadcast ${broadcastId} is ${status}, deleting...`);
        await youtube.liveBroadcasts.delete({ id: broadcastId });
      } else if (status) {
        logEvent('INFO', 'YouTube Live', `Broadcast ${broadcastId} berstatus ${status}, dibiarkan.`);
      }
    }

    if (streamId) {
      logEvent('INFO', 'YouTube Live', `Deleting stream key ${streamId}`);
      await youtube.liveStreams.delete({ id: streamId });
    }
  } catch (error) {
    logEvent('WARN', 'YouTube Live', `Cleanup failed stream error: ${error.message}`);
  }
}

/**
 * Update broadcast metadata (title, description, tags)
 */
export async function updateBroadcastMetadata(channelId, broadcastId, updates) {
  const tokens = getChannelTokens(channelId);
  const youtube = youtubeWithTokens(tokens);

  logEvent('INFO', 'YouTube Live', `Updating broadcast ${broadcastId} metadata`);

  try {
    // Get current broadcast data
    const current = await getBroadcastStatus(channelId, broadcastId);
    if (!current) throw new Error('Broadcast not found');

    const response = await youtube.liveBroadcasts.update({
      part: ['snippet', 'status'],
      requestBody: {
        id: broadcastId,
        snippet: {
          ...current.snippet,
          title: updates.title || current.snippet.title,
          description: updates.description !== undefined ? updates.description : current.snippet.description,
        },
        status: current.status,
      },
    });

    // Update tags & category pada video (liveBroadcast snippet tidak mendukung category/tags)
    if (updates.tags || updates.categoryId) {
      const videoResponse = await youtube.videos.list({ part: ['snippet'], id: [broadcastId] });
      if (videoResponse.data.items?.length > 0) {
        const videoSnippet = videoResponse.data.items[0].snippet;
        await youtube.videos.update({
          part: ['snippet'],
          requestBody: {
            id: broadcastId,
            snippet: {
              ...videoSnippet,
              categoryId: updates.categoryId || videoSnippet.categoryId,
              tags: updates.tags ? (Array.isArray(updates.tags) ? updates.tags : String(updates.tags).split(',').map(t => t.trim()).filter(Boolean)) : videoSnippet.tags,
            }
          }
        });
      }
    }

    logEvent('INFO', 'YouTube Live', `Broadcast ${broadcastId} metadata updated`);
    return response.data;
  } catch (error) {
    logEvent('ERROR', 'YouTube Live', `Failed to update broadcast: ${error.message}`);
    throw error;
  }
}

/**
 * Start a YouTube Live campaign. Dipakai oleh tombol Start (route) dan Scheduler,
 * sehingga keduanya punya perilaku yang sama.
 */
export async function startYoutubeLiveCampaign(campaignId, options = {}) {
  const { startFfmpegStream } = await import('./ffmpegRunner.js');
  const { getLiveChatId, startChatbot, normalizeChatbotMode } = await import('./youtubeChatService.js');
  const { startStreamMonitoring } = await import('./youtubeAnalyticsService.js');
  const { resolveCampaignVideos, playlistSummary } = await import('./videoPlaylist.js');
  const { pickCampaignThumbnail, pickCampaignTitle } = await import('../utils/campaignAssets.js');

  const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(Number(campaignId));
  if (!campaign) throw Object.assign(new Error(`Kampanye #${campaignId} tidak ditemukan.`), { status: 404 });

  let cfg = {};
  try { cfg = JSON.parse(campaign.config_json || '{}'); } catch { cfg = {}; }

  const youtubeChannelId = cfg.youtubeChannelId || cfg.channelId || options.channelIdOverride;
  if (!youtubeChannelId) throw Object.assign(new Error('YouTube channel belum dipilih. Pilih channel di form kampanye.'), { status: 400 });

  // Video & thumbnail hanya dari pilihan user (tanpa fallback acak ke seluruh pustaka)
  const videos = await resolveCampaignVideos(cfg, campaign.name);
  const chosenVideo = videos.video;
  const thumbnailMode = cfg.thumbnailMode || cfg.youtubeThumbnailMode || 'Rotasi otomatis';
  const chosenThumbnail = thumbnailMode === 'Tanpa thumbnail' ? null : pickCampaignThumbnail(cfg);
  if (thumbnailMode === 'Auto Generate via Gemini AI' && !chosenThumbnail) {
    logEvent('WARN', 'YouTube Live', 'Mode thumbnail "Auto Generate via Gemini AI" belum tersedia; broadcast dibuat tanpa thumbnail kustom.');
  }

  let chosenTitle = options.reuse?.title || parseSpintax(pickCampaignTitle(cfg.youtubeLiveTitles || cfg.liveTitles, campaign.name));
  if (chosenTitle.length > 100) chosenTitle = chosenTitle.substring(0, 97) + '...';
  let chosenDescription = parseSpintax(cfg.youtubeDescription || cfg.description || '');
  if (chosenDescription.length > 5000) chosenDescription = chosenDescription.substring(0, 4997) + '...';

  logEvent('INFO', 'YouTube Live', `Memulai YouTube Live untuk kampanye #${campaignId}: ${chosenTitle}`);

  const privacySetting = String(cfg.youtubePrivacy || cfg.privacy || 'Publik').toLowerCase();
  // options.reuse: broadcast yang masih terbuka saat live dilanjutkan setelah server restart
  const broadcastData = options.reuse || await createYoutubeLiveBroadcast({
    channelId: youtubeChannelId,
    title: chosenTitle,
    description: chosenDescription,
    categoryId: cfg.categoryId || cfg.youtubeCategoryId || '10',
    tags: cfg.youtubeTags || cfg.tags || '',
    privacyStatus: privacySetting === 'publik' ? 'public' : privacySetting === 'tidak publik' ? 'unlisted' : 'private',
    scheduledStartTime: options.scheduledStartTime || null,
    enableAutoStart: true,
    enableAutoStop: (cfg.youtubeAutoStopEnabled ?? cfg.autoStopEnabled ?? true) !== false,
    recordFromStart: true,
    frameRate: (() => {
      const fps = String(cfg.encoder?.frameRate || cfg.encoder?.fps || 'variable').toLowerCase();
      if (fps.includes('ikut') || fps.includes('sumber')) return 'variable';
      if (fps.includes('60') || fps.includes('50')) return '60fps';
      if (fps.includes('30') || fps.includes('25') || fps.includes('24')) return '30fps';
      return 'variable';
    })(),
    resolution: (() => {
      const res = String(cfg.encoder?.resolution || 'variable').toLowerCase();
      if (res.includes('ikut') || res.includes('sumber')) return 'variable';
      if (res.includes('2160') || res.includes('4k')) return '2160p';
      if (res.includes('1440') || res.includes('2k')) return '1440p';
      if (res.includes('1080')) return '1080p';
      if (res.includes('720')) return '720p';
      if (res.includes('480')) return '480p';
      if (res.includes('360')) return '360p';
      if (res.includes('240')) return '240p';
      return 'variable';
    })(),
  });

  const { rtmpUrl, streamKey, broadcastId, streamId, watchUrl } = broadcastData;

  if (!options.reuse && chosenThumbnail?.path) {
    try { await uploadBroadcastThumbnail(youtubeChannelId, broadcastId, chosenThumbnail.path); }
    catch (e) { logEvent('WARN', 'YouTube Live', `Thumbnail upload gagal: ${e.message}`); }
  }

  const playlistId = cfg.youtubePlaylistId || cfg.playlist?.id;
  if (playlistId && !options.reuse) {
    try { await addBroadcastToPlaylist(youtubeChannelId, broadcastId, playlistId); }
    catch (e) { logEvent('WARN', 'YouTube Live', `Add to playlist gagal: ${e.message}`); }
  }

  let started;
  try {
    started = startFfmpegStream({
      campaignId: campaign.id,
      platform: 'YouTube API',
      inputPath: chosenVideo.path,
      playlist: videos.playlist,
      rtmpUrl,
      streamKey,
      encoder: cfg.encoder || {},
      durationMinutes: options.durationMinutes,
      resume: { kind: 'youtube', rtmpUrl, streamKey, broadcastId, streamId, watchUrl, title: chosenTitle },
    });
  } catch (err) {
    // FFmpeg gagal dijalankan → jangan tinggalkan broadcast yatim di channel
    await cleanupFailedStream(youtubeChannelId, broadcastId, streamId);
    throw err;
  }

  // Status 'Aktif' baru diset setelah FFmpeg berhasil dijalankan
  db.prepare("UPDATE campaigns SET status = 'Aktif', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(campaign.id);

  try {
    db.prepare(`UPDATE streams SET chosen_video_id=?, chosen_thumbnail_id=?, chosen_title=?, youtube_broadcast_id=?, youtube_stream_id=?, youtube_watch_url=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`)
      .run(chosenVideo.id ?? null, chosenThumbnail?.id ?? null, chosenTitle, broadcastId, streamId, watchUrl, started.streamId);
  } catch (e) { logEvent('WARN', 'YouTube Live', `Simpan stream info gagal: ${e.message}`); }

  let liveChatId = null;
  try {
    liveChatId = await getLiveChatId(youtubeChannelId, broadcastId);
    if (liveChatId) db.prepare('UPDATE streams SET youtube_live_chat_id=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(liveChatId, started.streamId);
  } catch (e) { logEvent('WARN', 'YouTube Live', `Get live chat ID gagal: ${e.message}`); }

  try {
    startStreamMonitoring(started.streamId, { channelId: youtubeChannelId, broadcastId, youtubeStreamId: streamId });
  } catch (e) { logEvent('WARN', 'YouTube Live', `Start monitoring gagal: ${e.message}`); }

  if (cfg.chatbot?.enabled && liveChatId) {
    try {
      startChatbot(started.streamId, {
        channelId: youtubeChannelId,
        liveChatId,
        messages: cfg.chatbot.messages || [],
        intervalMinutes: parseInt(cfg.chatbot.interval || '10', 10),
        mode: normalizeChatbotMode(cfg.chatbot.mode),
        timezone: campaign.recurring_timezone || 'Asia/Jakarta',
      });
    } catch (e) { logEvent('WARN', 'YouTube Chatbot', `Start chatbot gagal: ${e.message}`); }
  }

  pollUntilLiveAndNotify(youtubeChannelId, broadcastId, campaign.name, watchUrl, chosenTitle, 12, 15);

  logEvent('INFO', 'Kampanye', `Kampanye #${campaignId} live di YouTube. Video: ${chosenVideo.name}, Broadcast: ${broadcastId}`);
  return {
    streamId: started.streamId,
    pid: started.pid,
    broadcastId,
    youtubeStreamId: streamId,
    watchUrl,
    liveChatId,
    chosenTitle,
    chosenVideo: { id: chosenVideo.id, name: chosenVideo.name },
    ...playlistSummary(videos),
    chosenThumbnail: chosenThumbnail ? { id: chosenThumbnail.id, name: chosenThumbnail.name } : null,
  };
}
// ── Helper: Poll broadcast status until LIVE (for enableAutoStart=true broadcasts) ──
export async function pollUntilLiveAndNotify(channelId, broadcastId, campaignName, watchUrl, title, maxRetries = 12, intervalSeconds = 15) {
  const { notifyBroadcastLive } = await import('./telegramService.js');
  let attempt = 0;

  const poll = async () => {
    attempt++;
    try {
      const status = await getBroadcastStatus(channelId, broadcastId);
      const lifeCycleStatus = status?.status?.lifeCycleStatus;

      logEvent('INFO', 'YouTube Live', `Polling broadcast ${broadcastId} status: ${lifeCycleStatus} (${attempt}/${maxRetries})`);

      if (lifeCycleStatus === 'live') {
        logEvent('INFO', 'YouTube Live', `Broadcast ${broadcastId} is now LIVE`);
        notifyBroadcastLive({ campaignName, broadcastId, watchUrl, title })
          .catch(e => logEvent('ERROR', 'Telegram', e.message));
        // Fitur 7: Webhook outbound — broadcast.live
        try {
          const { triggerWebhooks } = await import('./webhookService.js');
          triggerWebhooks('broadcast.live', { broadcastId, campaignName, watchUrl, title });
        } catch { /* abaikan jika webhookService belum tersedia */ }
        return; // Done!
      }

      if (lifeCycleStatus === 'complete' || lifeCycleStatus === 'revoked') {
        logEvent('WARN', 'YouTube Live', `Broadcast ${broadcastId} ended unexpectedly: ${lifeCycleStatus}`);
        return;
      }

      // If not live yet and still have retries, keep polling
      if (attempt < maxRetries) {
        setTimeout(poll, intervalSeconds * 1000);
      } else {
        logEvent('ERROR', 'YouTube Live', `Broadcast ${broadcastId} did not go LIVE after ${maxRetries} attempts. Final status: ${lifeCycleStatus}`);
      }
    } catch (e) {
      logEvent('WARN', 'YouTube Live', `Poll broadcast status error (${attempt}/${maxRetries}): ${e.message}`);
      if (attempt < maxRetries) setTimeout(poll, intervalSeconds * 1000);
    }
  };

  // Start polling after initial delay (wait for FFmpeg to connect + YouTube to detect stream)
  logEvent('INFO', 'YouTube Live', `Starting live status polling for broadcast ${broadcastId} (enableAutoStart mode)`);
  setTimeout(poll, 30 * 1000); // First check after 30s
}

