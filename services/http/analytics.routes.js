import { Router } from 'express';
import { db } from '../../db/database.js';
import { requireAuth } from '../../middleware/auth.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { serializeStream } from '../../utils/serializers.js';

export const analyticsRouter = Router();

// SQLite CURRENT_TIMESTAMP ("YYYY-MM-DD HH:MM:SS") adalah UTC tanpa penanda zona;
// new Date() akan membacanya sebagai waktu lokal server → durasi meleset. Normalkan ke UTC.
function parseDbTime(value) {
  const str = String(value || '');
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str)) return new Date(`${str.replace(' ', 'T')}Z`).getTime();
  return new Date(str).getTime();
}
analyticsRouter.use(requireAuth);

// GET /api/analytics
analyticsRouter.get('/', asyncHandler(async (req, res) => {
  const campaignId = req.query.campaignId ? Number(req.query.campaignId) : null;
  const platform = req.query.platform ? String(req.query.platform).trim() : '';
  const period = req.query.period ? String(req.query.period).trim() : '';

  let sql = `
    SELECT s.*, c.name as campaign_name, c.config_json as campaign_config
    FROM streams s 
    LEFT JOIN campaigns c ON s.campaign_id = c.id
  `;
  
  const conditions = [];
  const queryParams = [];

  if (campaignId) {
    conditions.push('s.campaign_id = ?');
    queryParams.push(campaignId);
  }
  
  if (platform && platform !== 'Semua Platform') {
    conditions.push('s.platform = ?');
    queryParams.push(platform);
  }

  if (period) {
    if (period === '7 Hari Terakhir') {
      conditions.push("s.created_at >= datetime('now', '-7 days')");
    } else if (period === '28 Hari Terakhir') {
      conditions.push("s.created_at >= datetime('now', '-28 days')");
    } else if (period === '90 Hari Terakhir') {
      conditions.push("s.created_at >= datetime('now', '-90 days')");
    } else if (period === '12 Bulan Terakhir') {
      conditions.push("s.created_at >= datetime('now', '-1 year')");
    }
  }

  if (conditions.length > 0) {
    sql += ' WHERE ' + conditions.join(' AND ');
  }
  
  sql += ' ORDER BY s.created_at DESC';

  const rows = db.prepare(sql).all(...queryParams);

  // Ambil list campaign untuk filter dropdown
  const campaignsList = db.prepare('SELECT id, name FROM campaigns ORDER BY name ASC').all();

  // Mapping channel name
  const channelsList = db.prepare('SELECT youtube_channel_id, title FROM youtube_channels').all();
  const channelMap = {};
  channelsList.forEach(ch => channelMap[ch.youtube_channel_id] = ch.title);

  // 1. Hitung Ringkasan (Summary)
  let totalViews = 0;
  let peakViewers = 0;
  let totalLikes = 0;
  let totalComments = 0;
  let totalDurationMinutes = 0;
  let completedStreamsCount = 0;

  rows.forEach(s => {
    totalViews += s.youtube_total_views || 0;
    peakViewers = Math.max(peakViewers, s.youtube_concurrent_viewers || 0);
    totalLikes += s.youtube_likes || 0;
    totalComments += s.youtube_comments || 0;

    if (s.started_at) {
      const start = parseDbTime(s.started_at);
      const end = s.stopped_at ? parseDbTime(s.stopped_at) : Date.now();
      const durationMin = Math.round((end - start) / 60000);
      if (durationMin >= 0) {
        totalDurationMinutes += durationMin;
        completedStreamsCount++;
      }
    }

    const config = s.campaign_config ? (() => { try { return JSON.parse(s.campaign_config); } catch { return {}; } })() : {};
    s.channelName = config.youtubeChannelId ? channelMap[config.youtubeChannelId] || 'Channel Tidak Dikenal' : 'Platform Lain';
  });

  const summary = {
    totalStreams: rows.length,
    totalViews,
    peakViewers,
    totalInteractions: totalLikes + totalComments,
    averageDurationMinutes: completedStreamsCount > 0 ? Math.round(totalDurationMinutes / completedStreamsCount) : 0,
  };

  // 2. Data Grafik Harian
  const dailyGroups = {};
  rows.forEach(s => {
    // Format YYYY-MM-DD
    const dateStr = s.created_at ? s.created_at.substring(0, 10) : new Date().toISOString().substring(0, 10);
    if (!dailyGroups[dateStr]) {
      dailyGroups[dateStr] = {
        day: dateStr,
        views: 0,
        viewers: 0,
        likes: 0,
        comments: 0,
        watchHours: 0,
        streamsCount: 0,
      };
    }
    const group = dailyGroups[dateStr];
    group.views += s.youtube_total_views || 0;
    group.viewers = Math.max(group.viewers, s.youtube_concurrent_viewers || 0);
    group.likes += s.youtube_likes || 0;
    group.comments += s.youtube_comments || 0;
    group.streamsCount += 1;

    if (s.started_at) {
      const start = parseDbTime(s.started_at);
      const end = s.stopped_at ? parseDbTime(s.stopped_at) : Date.now();
      const durationHours = (end - start) / 3600000;
      if (durationHours > 0) {
        group.watchHours += Number(durationHours.toFixed(2));
      }
    }
  });

  // Urutkan berdasarkan tanggal menaik untuk grafik
  const chartData = Object.values(dailyGroups).sort((a, b) => a.day.localeCompare(b.day));

  // 3. Performa Kampanye
  const campaignGroups = {};
  rows.forEach(s => {
    const name = s.campaign_name || 'Stream Manual';
    if (!campaignGroups[name]) {
      campaignGroups[name] = {
        name,
        views: 0,
        viewers: 0,
        likes: 0,
        comments: 0,
        streamsCount: 0,
      };
    }
    const group = campaignGroups[name];
    group.views += s.youtube_total_views || 0;
    group.viewers = Math.max(group.viewers, s.youtube_concurrent_viewers || 0);
    group.likes += s.youtube_likes || 0;
    group.comments += s.youtube_comments || 0;
    group.streamsCount += 1;
  });

  const campaignPerformance = Object.values(campaignGroups).sort((a, b) => b.views - a.views);

  // 4. Distribusi Platform
  const platformGroups = {};
  rows.forEach(s => {
    const plat = s.platform || 'Manual RTMP';
    if (!platformGroups[plat]) {
      platformGroups[plat] = {
        name: plat,
        value: 0,
        views: 0,
      };
    }
    platformGroups[plat].value += 1;
    platformGroups[plat].views += s.youtube_total_views || 0;
  });

  const platformShare = Object.values(platformGroups);

  res.json({
    ok: true,
    campaignsList,
    summary,
    chartData,
    campaignPerformance,
    platformShare,
    streams: rows.map(serializeStream),
  });
}));

// ── GET /api/analytics/export ─────────────────────────────────────────────────
// Query parameter sama dengan endpoint analytics utama.
analyticsRouter.get('/export', asyncHandler(async (req, res) => {
  const { format = 'csv', campaignId, platform, period } = req.query;

  if (format !== 'csv') {
    return res.status(400).json({ error: 'Format tidak didukung. Gunakan ?format=csv' });
  }

  let sql = `
    SELECT s.*, c.name as campaign_name
    FROM streams s
    LEFT JOIN campaigns c ON s.campaign_id = c.id
  `;
  const conditions = [];
  const queryParams = [];

  if (campaignId) {
    conditions.push('s.campaign_id = ?');
    queryParams.push(Number(campaignId));
  }
  if (platform && platform !== 'Semua Platform') {
    conditions.push('s.platform = ?');
    queryParams.push(platform);
  }
  if (period) {
    if (period === '7 Hari Terakhir') {
      conditions.push("s.created_at >= datetime('now', '-7 days')");
    } else if (period === '28 Hari Terakhir') {
      conditions.push("s.created_at >= datetime('now', '-28 days')");
    } else if (period === '90 Hari Terakhir') {
      conditions.push("s.created_at >= datetime('now', '-90 days')");
    } else if (period === '12 Bulan Terakhir') {
      conditions.push("s.created_at >= datetime('now', '-1 year')");
    }
  }
  if (conditions.length > 0) {
    sql += ' WHERE ' + conditions.join(' AND ');
  }
  sql += ' ORDER BY s.created_at DESC';

  const rows = db.prepare(sql).all(...queryParams);

  // Helper: escape nilai CSV yang mengandung koma, kutip, atau newline
  function escapeCell(value) {
    if (value === null || value === undefined) return '';
    const str = String(value);
    if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  // Header CSV
  const headers = [
    'ID',
    'Judul',
    'Kampanye',
    'Platform',
    'Status',
    'Mulai',
    'Selesai',
    'Durasi (menit)',
    'Views',
    'Puncak Penonton',
    'Likes',
    'Komentar',
    'Broadcast ID',
  ];

  const csvRows = rows.map((s) => {
    let durationMinutes = '';
    if (s.started_at) {
      const start = parseDbTime(s.started_at);
      const end = s.stopped_at ? parseDbTime(s.stopped_at) : Date.now();
      const diff = Math.round((end - start) / 60000);
      if (diff >= 0) durationMinutes = diff;
    }
    return [
      s.id,
      s.chosen_title || '',
      s.campaign_name || '',
      s.platform || '',
      s.status || '',
      s.started_at || '',
      s.stopped_at || '',
      durationMinutes,
      s.youtube_total_views || 0,
      s.youtube_concurrent_viewers || 0,
      s.youtube_likes || 0,
      s.youtube_comments || 0,
      s.youtube_broadcast_id || '',
    ].map(escapeCell);
  });

  const csvContent = [
    headers.join(','),
    ...csvRows.map((row) => row.join(',')),
  ].join('\n');

  const dateStr = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="vaimoz-analytics-${dateStr}.csv"`);
  res.send('\uFEFF' + csvContent); // BOM agar Excel baca UTF-8 dengan benar
}));
