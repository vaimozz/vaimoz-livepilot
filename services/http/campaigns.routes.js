import { Router } from 'express';
import { db, writeJson, logEvent } from '../../db/database.js';
import { requireAuth } from '../../middleware/auth.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { serializeCampaign, serializeStream } from '../../utils/serializers.js';
import { ACTIVE_STATUS_SQL } from '../ffmpegRunner.js';
import { startRtmpCampaign, startSimulcastCampaign, startYoutubeCampaign } from '../campaignLauncher.js';
import { stopScheduledCampaign } from '../scheduler.js';
import {
  startChatbot,
  stopChatbot,
  getChatbotStatus,
  sendChatMessage,
  normalizeChatbotMode,
} from '../youtubeChatService.js';
import { getLiveStreamStats } from '../youtubeAnalyticsService.js';
import { stopActiveCampaignStream } from '../streamManager.js';

export const campaignsRouter = Router();
campaignsRouter.use(requireAuth);

// ── GET /campaigns ────────────────────────────────────────────────────────────
campaignsRouter.get('/', asyncHandler(async (req, res) => {
  const rows = db.prepare('SELECT * FROM campaigns ORDER BY created_at DESC').all();
  // Enrich each campaign with the connected YouTube channel title
  const campaigns = rows.map(row => {
    const c = serializeCampaign(row);
    if (c.config?.youtubeChannelId) {
      // youtubeChannelId in config may be the SQLite row id (number) or YT channel id (string)
      const chRow = db.prepare(
        `SELECT title FROM youtube_channels WHERE id = ? OR youtube_channel_id = ? LIMIT 1`
      ).get(Number(c.config.youtubeChannelId) || 0, String(c.config.youtubeChannelId));
      if (chRow) c.config.youtubeChannelTitle = chRow.title;
    }
    return c;
  });
  res.json({ campaigns });
}));

// ── POST /campaigns ───────────────────────────────────────────────────────────
campaignsRouter.post('/', asyncHandler(async (req, res) => {
  const name   = String(req.body.name   || 'Kampanye Baru').trim();
  const mode   = String(req.body.mode   || 'YouTube API').trim();
  const status = String(req.body.status || 'Draft').trim();
  const config = req.body.config || {};
  const result = db.prepare('INSERT INTO campaigns (name, mode, status, config_json) VALUES (?, ?, ?, ?)')
    .run(name, mode, status, writeJson(config));
  const row = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(result.lastInsertRowid);
  res.status(201).json({ campaign: serializeCampaign(row) });
}));

// ── GET /campaigns/:id ────────────────────────────────────────────────────────
campaignsRouter.get('/:id', asyncHandler(async (req, res) => {
  const row = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Kampanye tidak ditemukan.' });
  res.json({ campaign: serializeCampaign(row) });
}));

// ── PATCH /campaigns/:id ──────────────────────────────────────────────────────
campaignsRouter.patch('/:id', asyncHandler(async (req, res) => {
  const id      = Number(req.params.id);
  const current = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
  if (!current) return res.status(404).json({ error: 'Kampanye tidak ditemukan.' });
  const name   = String(req.body.name   || current.name).trim();
  const mode   = String(req.body.mode   || current.mode).trim();
  const status = String(req.body.status || current.status).trim();
  const config = req.body.config || JSON.parse(current.config_json || '{}');
  db.prepare('UPDATE campaigns SET name = ?, mode = ?, status = ?, config_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(name, mode, status, writeJson(config), id);
  // Jika kampanye tidak lagi berstatus Scheduled, job cron lama harus dimatikan
  if (status !== 'Scheduled' && status !== 'Aktif') stopScheduledCampaign(id);
  res.json({ campaign: serializeCampaign(db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id)) });
}));

// ── DELETE /campaigns/:id ─────────────────────────────────────────────────────
campaignsRouter.delete('/:id', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  // BUG-004 FIX: Stop any active stream before deleting the campaign
  try {
    const { stopActiveCampaignStream } = await import('../streamManager.js');
    await stopActiveCampaignStream(id);
  } catch (e) {
    logEvent('WARN', 'Kampanye', `Gagal menghentikan stream sebelum hapus kampanye #${id}: ${e.message}`);
  }
  stopScheduledCampaign(id);
  db.prepare('DELETE FROM campaigns WHERE id = ?').run(id);
  res.json({ ok: true });
}));

// ═══════════════════════════════════════════════════════════════════════════════
// POST /campaigns/:id/start
// Baca config campaign → pilih video+thumbnail acak → jalankan FFmpeg
// ═══════════════════════════════════════════════════════════════════════════════
campaignsRouter.post('/:id/start', asyncHandler(async (req, res) => {
  const result = await startRtmpCampaign(req.params.id, {
    rtmpUrl: req.body.rtmpUrl,
    streamKey: req.body.streamKey,
    durationMinutes: Number(req.body.durationMinutes) > 0 ? Number(req.body.durationMinutes) : undefined,
  });
  res.status(201).json({ ok: true, ...result });
}));

// ═══════════════════════════════════════════════════════════════════════════════
// POST /campaigns/:id/start-youtube-live
// Start campaign dengan YouTube API - create broadcast, bind stream, start FFmpeg
// ═══════════════════════════════════════════════════════════════════════════════
campaignsRouter.post('/:id/start-youtube-live', asyncHandler(async (req, res) => {
  const result = await startYoutubeCampaign(req.params.id, {
    channelId: req.body.youtubeChannelId,
    scheduledStartTime: req.body.scheduledStartTime,
  });

  res.status(201).json({
    ok: true,
    streamId: result.streamId,
    pid: result.pid,
    chosenVideo: result.chosenVideo,
    playlist: result.playlist,
    skippedVideos: result.skippedVideos,
    chosenThumbnail: result.chosenThumbnail,
    chosenTitle: result.chosenTitle,
    youtube: {
      broadcastId: result.broadcastId,
      streamId: result.youtubeStreamId,
      watchUrl: result.watchUrl,
      liveChatId: result.liveChatId,
    },
  });
}));

// ═══════════════════════════════════════════════════════════════════════════════
// POST /campaigns/:id/start-simulcast
// Start kampanye dengan simulcast ke banyak platform sekaligus
// ═══════════════════════════════════════════════════════════════════════════════
campaignsRouter.post('/:id/start-simulcast', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
  if (!campaign) return res.status(404).json({ error: 'Kampanye tidak ditemukan.' });

  const targets = req.body.targets;
  if (!Array.isArray(targets) || targets.length < 2) {
    return res.status(400).json({ error: 'Simulcast membutuhkan minimal 2 target platform.' });
  }
  if (targets.length > 5) {
    return res.status(400).json({ error: 'Simulcast maksimal 5 target platform.' });
  }

  // Validasi setiap target
  for (const t of targets) {
    if (!t || !t.rtmpUrl) return res.status(400).json({ error: `Target "${t?.name || '?'}" tidak memiliki RTMP URL.` });
  }

  const result = await startSimulcastCampaign(id, {
    targets,
    durationMinutes: Number(req.body.durationMinutes) > 0 ? Number(req.body.durationMinutes) : undefined,
  });
  res.status(201).json({ ok: true, ...result });
}));

// ── POST /campaigns/:id/save-as-template ──────────────────────────────────────
campaignsRouter.post('/:id/save-as-template', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
  if (!campaign) return res.status(404).json({ error: 'Kampanye tidak ditemukan.' });

  const name = String(req.body.name || campaign.name).trim();
  const description = String(req.body.description || '').trim();

  const result = db.prepare(`
    INSERT INTO campaign_templates (name, description, mode, config_json)
    VALUES (?, ?, ?, ?)
  `).run(name, description, campaign.mode, campaign.config_json);

  const template = db.prepare('SELECT * FROM campaign_templates WHERE id = ?').get(result.lastInsertRowid);
  logEvent('INFO', 'Template', `Template "${name}" dibuat dari kampanye #${id}.`);
  res.status(201).json({ ok: true, template: serializeTemplate(template) });
}));

function serializeTemplate(row) {
  if (!row) return null;
  let config = {};
  try { config = JSON.parse(row.config_json || '{}'); } catch { config = {}; }
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    mode: row.mode,
    config,
    isDefault: Boolean(row.is_default),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
campaignsRouter.post('/:id/stop', asyncHandler(async (req, res) => {
  const result = await stopActiveCampaignStream(req.params.id);
  if (!result.ok) {
    return res.status(404).json({ error: result.message });
  }
  res.json(result);
}));

// ═══════════════════════════════════════════════════════════════════════════════
// POST /campaigns/:id/chatbot/start
// Start chatbot manually for active stream
// ═══════════════════════════════════════════════════════════════════════════════
campaignsRouter.post('/:id/chatbot/start', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
  if (!campaign) return res.status(404).json({ error: 'Kampanye tidak ditemukan.' });

  // Find active stream
  const activeStream = db.prepare(
    `SELECT * FROM streams WHERE campaign_id = ? AND status IN (${ACTIVE_STATUS_SQL}) ORDER BY created_at DESC LIMIT 1`
  ).get(id);

  if (!activeStream) {
    return res.status(404).json({ error: 'Tidak ada stream aktif untuk kampanye ini.' });
  }

  if (!activeStream.youtube_live_chat_id) {
    return res.status(400).json({ error: 'Stream ini tidak punya live chat ID. Hanya YouTube live yang support chatbot.' });
  }

  // Get config
  let cfg = {};
  try { cfg = JSON.parse(campaign.config_json || '{}'); } catch { cfg = {}; }

  const youtubeChannelId = cfg.youtubeChannelId || cfg.channelId;
  if (!youtubeChannelId) {
    return res.status(400).json({ error: 'YouTube channel tidak ditemukan di config kampanye.' });
  }

  // Start chatbot
  const chatbotMessages = req.body.messages || cfg.chatbot?.messages || [];
  const chatbotInterval = parseInt(req.body.intervalMinutes || cfg.chatbot?.interval || '10', 10);
  const chatbotMode = req.body.mode || cfg.chatbot?.mode || 'Pesan berkala';
  if (!Number.isFinite(chatbotInterval) || chatbotInterval < 1 || chatbotInterval > 1440) {
    return res.status(400).json({ error: 'Interval chatbot harus antara 1 dan 1440 menit.' });
  }

  if (chatbotMessages.length === 0) {
    return res.status(400).json({ error: 'Tidak ada pesan chatbot. Tambahkan pesan di config kampanye.' });
  }

  const started = startChatbot(activeStream.id, {
    channelId: youtubeChannelId,
    liveChatId: activeStream.youtube_live_chat_id,
    messages: chatbotMessages,
    intervalMinutes: chatbotInterval,
    mode: normalizeChatbotMode(chatbotMode),
    timezone: campaign.recurring_timezone || 'Asia/Jakarta',
  });

  if (!started) {
    return res.status(500).json({ error: 'Gagal memulai chatbot.' });
  }

  res.json({
    ok: true,
    streamId: activeStream.id,
    chatbot: {
      status: 'active',
      intervalMinutes: chatbotInterval,
      messageCount: chatbotMessages.length,
      mode: chatbotMode,
    },
  });
}));

// ═══════════════════════════════════════════════════════════════════════════════
// POST /campaigns/:id/chatbot/stop
// Stop chatbot for active stream
// ═══════════════════════════════════════════════════════════════════════════════
campaignsRouter.post('/:id/chatbot/stop', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
  if (!campaign) return res.status(404).json({ error: 'Kampanye tidak ditemukan.' });

  // Find active stream
  const activeStream = db.prepare(
    `SELECT * FROM streams WHERE campaign_id = ? AND status IN (${ACTIVE_STATUS_SQL}) ORDER BY created_at DESC LIMIT 1`
  ).get(id);

  if (!activeStream) {
    return res.status(404).json({ error: 'Tidak ada stream aktif untuk kampanye ini.' });
  }

  const stopped = stopChatbot(activeStream.id);

  res.json({
    ok: true,
    streamId: activeStream.id,
    stopped,
  });
}));

// ═══════════════════════════════════════════════════════════════════════════════
// GET /campaigns/:id/chatbot/status
// Get chatbot status for active stream
// ═══════════════════════════════════════════════════════════════════════════════
campaignsRouter.get('/:id/chatbot/status', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
  if (!campaign) return res.status(404).json({ error: 'Kampanye tidak ditemukan.' });

  // Find active stream
  const activeStream = db.prepare(
    `SELECT * FROM streams WHERE campaign_id = ? AND status IN (${ACTIVE_STATUS_SQL}) ORDER BY created_at DESC LIMIT 1`
  ).get(id);

  if (!activeStream) {
    return res.json({
      ok: true,
      active: false,
      message: 'Tidak ada stream aktif.',
    });
  }

  const status = getChatbotStatus(activeStream.id);
  const streamData = serializeStream(activeStream);

  res.json({
    ok: true,
    streamId: activeStream.id,
    chatbot: {
      ...status,
      messageCount: streamData.chatbotMessageCount,
      lastMessage: streamData.chatbotLastMessage,
      startedAt: streamData.chatbotStartedAt,
      stoppedAt: streamData.chatbotStoppedAt,
    },
  });
}));

// ═══════════════════════════════════════════════════════════════════════════════
// POST /campaigns/:id/chatbot/send
// Send single message to live chat
// ═══════════════════════════════════════════════════════════════════════════════
campaignsRouter.post('/:id/chatbot/send', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
  if (!campaign) return res.status(404).json({ error: 'Kampanye tidak ditemukan.' });

  const message = String(req.body.message || '').trim();
  if (!message) {
    return res.status(400).json({ error: 'Pesan wajib diisi.' });
  }

  // Find active stream
  const activeStream = db.prepare(
    `SELECT * FROM streams WHERE campaign_id = ? AND status IN (${ACTIVE_STATUS_SQL}) ORDER BY created_at DESC LIMIT 1`
  ).get(id);

  if (!activeStream) {
    return res.status(404).json({ error: 'Tidak ada stream aktif untuk kampanye ini.' });
  }

  if (!activeStream.youtube_live_chat_id) {
    return res.status(400).json({ error: 'Stream ini tidak punya live chat ID.' });
  }

  // Get config
  let cfg = {};
  try { cfg = JSON.parse(campaign.config_json || '{}'); } catch { cfg = {}; }

  const youtubeChannelId = cfg.youtubeChannelId || cfg.channelId;
  if (!youtubeChannelId) {
    return res.status(400).json({ error: 'YouTube channel tidak ditemukan.' });
  }

  // Send message
  await sendChatMessage(youtubeChannelId, activeStream.youtube_live_chat_id, message);

  res.json({
    ok: true,
    streamId: activeStream.id,
    message,
    sentAt: new Date().toISOString(),
  });
}));

// ═══════════════════════════════════════════════════════════════════════════════
// GET /campaigns/:id/analytics
// Get live stream analytics (viewer count, etc.)
// ═══════════════════════════════════════════════════════════════════════════════
campaignsRouter.get('/:id/analytics', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
  if (!campaign) return res.status(404).json({ error: 'Kampanye tidak ditemukan.' });

  // Find active stream
  const activeStream = db.prepare(
    `SELECT * FROM streams WHERE campaign_id = ? AND status IN (${ACTIVE_STATUS_SQL}) ORDER BY created_at DESC LIMIT 1`
  ).get(id);

  if (!activeStream) {
    return res.json({
      ok: true,
      active: false,
      message: 'Tidak ada stream aktif.',
    });
  }

  if (!activeStream.youtube_broadcast_id) {
    return res.json({
      ok: true,
      active: true,
      streamId: activeStream.id,
      analytics: null,
      message: 'Stream ini bukan YouTube live, tidak ada analytics.',
    });
  }

  // Get config
  let cfg = {};
  try { cfg = JSON.parse(campaign.config_json || '{}'); } catch { cfg = {}; }

  const youtubeChannelId = cfg.youtubeChannelId || cfg.channelId;
  if (!youtubeChannelId) {
    return res.status(400).json({ error: 'YouTube channel tidak ditemukan.' });
  }

  // Get live stats
  const stats = await getLiveStreamStats(youtubeChannelId, activeStream.youtube_broadcast_id);

  const streamData = serializeStream(activeStream);

  res.json({
    ok: true,
    streamId: activeStream.id,
    analytics: {
      concurrentViewers: streamData.youtubeConcurrentViewers,
      totalViews: streamData.youtubeTotalViews,
      likes: streamData.youtubeLikes,
      comments: streamData.youtubeComments,
      statsUpdatedAt: streamData.youtubeStatsUpdatedAt,
      live: stats,
    },
  });
}));
