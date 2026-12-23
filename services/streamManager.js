import { db, logEvent } from '../db/database.js';
import { stopFfmpegStream, ACTIVE_STATUS_SQL } from './ffmpegRunner.js';
import { completeBroadcast } from './youtubeLiveService.js';
import { stopChatbot } from './youtubeChatService.js';
import { stopStreamMonitoring } from './youtubeAnalyticsService.js';

/**
 * Stop an active campaign stream and clean up all associated services
 * (FFmpeg, Chatbot, Analytics, YouTube Broadcast, Facebook Live)
 * @param {number} campaignId
 * @param {{ streamId?: number }} [options] - hanya hentikan stream tertentu (dipakai auto-stop)
 * @returns {Promise<{ok: boolean, stopped: boolean, message?: string, streamId?: number}>}
 */
export async function stopActiveCampaignStream(campaignId, options = {}) {
  const id = Number(campaignId);
  const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);

  if (!campaign) {
    return { ok: false, stopped: false, message: 'Kampanye tidak ditemukan.' };
  }

  // Live yang sedang menunggu dilanjutkan otomatis ikut dibatalkan
  if (!options.streamId) db.prepare('UPDATE streams SET resume_json = NULL WHERE campaign_id = ?').run(id);

  // Termasuk stream yang sedang 'Reconnecting' agar tidak hidup lagi setelah user menekan Stop.
  let activeStreams = db.prepare(
    `SELECT * FROM streams WHERE campaign_id = ? AND status IN (${ACTIVE_STATUS_SQL})`
  ).all(id);
  if (options.streamId) activeStreams = activeStreams.filter((s) => s.id === Number(options.streamId));

  let cfg = {};
  try { cfg = JSON.parse(campaign.config_json || '{}'); } catch { cfg = {}; }

  let anyStopped = false;
  let lastStreamId = null;

  for (const activeStream of activeStreams) {
    lastStreamId = activeStream.id;

    try { stopChatbot(activeStream.id); } catch (error) {
      logEvent('WARN', 'YouTube Chatbot', `Failed to stop chatbot: ${error.message}`);
    }
    try { stopStreamMonitoring(activeStream.id); } catch (error) {
      logEvent('WARN', 'YouTube Analytics', `Failed to stop monitoring: ${error.message}`);
    }

    // stopFfmpegStream juga membatalkan timer auto-stop dan timer reconnect yang tertunda
    const result = stopFfmpegStream(activeStream.id);
    if (result.stopped) anyStopped = true;

    if (activeStream.youtube_broadcast_id) {
      const youtubeChannelId = cfg.youtubeChannelId || cfg.channelId;
      if (youtubeChannelId) {
        try {
          await completeBroadcast(youtubeChannelId, activeStream.youtube_broadcast_id);
        } catch (error) {
          logEvent('ERROR', 'YouTube Live', `Failed to complete broadcast: ${error.message}`);
        }
      }
    }

    if (activeStream.facebook_live_video_id && cfg.facebookPageId) {
      try {
        const pageRow = db.prepare('SELECT access_token FROM facebook_pages WHERE page_id = ?').get(String(cfg.facebookPageId));
        if (pageRow?.access_token) {
          const { endFacebookLiveVideo } = await import('./facebookLiveService.js');
          await endFacebookLiveVideo(activeStream.facebook_live_video_id, pageRow.access_token);
        }
      } catch (err) {
        logEvent('WARN', 'Facebook Live', `Gagal mengakhiri Facebook live video: ${err.message}`);
      }
    }
  }

  // Jika hanya satu stream yang dihentikan (auto-stop), status kampanye diubah hanya bila tak ada stream lain.
  const remaining = db.prepare(`SELECT COUNT(*) AS n FROM streams WHERE campaign_id = ? AND status IN (${ACTIVE_STATUS_SQL})`).get(id).n;
  const fresh = db.prepare('SELECT status, recurring_enabled, recurring_type FROM campaigns WHERE id = ?').get(id);
  let newStatus = fresh.status;
  if (remaining === 0 && fresh.status === 'Aktif') {
    newStatus = (fresh.recurring_enabled && fresh.recurring_type !== 'once') ? 'Scheduled' : 'Draft';
    db.prepare('UPDATE campaigns SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(newStatus, id);
  }

  if (activeStreams.length === 0) {
    return { ok: true, stopped: false, message: 'Tidak ada stream aktif untuk kampanye ini.' };
  }

  logEvent('INFO', 'Kampanye', `Campaign #${id} "${campaign.name}" dihentikan. Status: ${newStatus}`);
  return { ok: true, stopped: anyStopped, streamId: lastStreamId };
}
