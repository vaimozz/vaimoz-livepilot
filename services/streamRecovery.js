/**
 * Lanjut otomatis: menghidupkan lagi live yang terputus karena server restart,
 * dan mengganti broadcast YouTube yang sudah ditutup YouTube selama koneksi putus.
 *
 * Kolom streams.resume_json berisi cara memulai lagi sebuah live. Isinya ada selama live
 * seharusnya berjalan dan dikosongkan saat live dihentikan, selesai, atau gagal permanen.
 */
import fs from 'node:fs';
import path from 'node:path';
import { db, logEvent, readJson } from '../db/database.js';
import { getEffectiveStopTime, resetCampaignStatusIfIdle } from './ffmpegRunner.js';
import { startRtmpCampaign, startSimulcastCampaign, startYoutubeCampaign } from './campaignLauncher.js';
import { getBroadcastStatus } from './youtubeLiveService.js';
import { endFacebookLiveVideo } from './facebookLiveService.js';
import { hasActiveStream } from '../utils/campaignAssets.js';
import { getOperations } from './operationsConfig.js';
import { createNotification } from './notificationService.js';
import { esc, sendTelegram } from './telegramService.js';

// Server yang mati lebih lama dari ini tidak lagi menghidupkan live lama secara tiba-tiba.
const MAX_OFFLINE_MS = 6 * 60 * 60 * 1000;
const RETRY_DELAYS_MS = [0, 30_000, 120_000, 300_000];
const ENDED_BROADCAST = new Set(['complete', 'revoked']);
// Dibuat oleh scripts/vps-data.sh setelah data dipulihkan dari VPS lain: VPS lama mungkin masih live.
const IMPORT_MARKER = path.resolve(process.cwd(), '.data-imported');

export function clearResume(streamId) {
  db.prepare('UPDATE streams SET resume_json = NULL WHERE id = ?').run(streamId);
}

/** Ambil live yang terputus. Dipanggil saat startup, sebelum status stream lama dirapikan. */
export function takeInterruptedStreams(now = Date.now()) {
  const rows = db.prepare(`
    SELECT s.*, c.name AS campaign_name, c.config_json AS campaign_config
    FROM streams s JOIN campaigns c ON c.id = s.campaign_id
    WHERE s.resume_json IS NOT NULL ORDER BY s.id
  `).all();

  let imported = false;
  if (fs.existsSync(IMPORT_MARKER)) {
    imported = true;
    fs.rmSync(IMPORT_MARKER, { force: true });
  }
  const enabled = getOperations().autoResume;

  const seen = new Set();
  const resumable = rows.filter((row) => {
    const lastAlive = new Date(row.last_alive_at || row.started_at || 0).getTime();
    const stopAt = getEffectiveStopTime(row.id);
    const skip = (imported && 'data baru dipindah dari VPS lain')
      || (!enabled && 'lanjut otomatis dimatikan')
      || (now - lastAlive > MAX_OFFLINE_MS && 'server mati lebih dari 6 jam')
      || (stopAt && stopAt - now < 60_000 && 'durasi live sudah habis')
      || (seen.has(row.campaign_id) && 'kampanye yang sama sudah dilanjutkan');
    if (!skip) {
      seen.add(row.campaign_id);
      return true;
    }
    logEvent('INFO', 'Lanjut Otomatis', `Live "${row.campaign_name}" (stream #${row.id}) tidak dilanjutkan: ${skip}.`);
    return false;
  });
  const keep = new Set(resumable.map((r) => r.id));
  for (const row of rows) if (!keep.has(row.id)) clearResume(row.id);
  return resumable;
}

export async function resumeInterruptedStreams(rows) {
  if (rows.length === 0) return;
  logEvent('INFO', 'Lanjut Otomatis', `Melanjutkan ${rows.length} live yang terputus karena server restart.`);
  sendTelegram([
    '🔁 <b>SERVER MENYALA LAGI</b>', '',
    `Melanjutkan ${rows.length} live yang terputus:`,
    ...rows.slice(0, 20).map((r) => `• ${esc(r.campaign_name)}`),
  ].join('\n')).catch(() => {});
  await Promise.all(rows.map((row) => resumeStream(row)));
}

function stillWanted(row) {
  const current = db.prepare('SELECT campaign_id, resume_json FROM streams WHERE id = ?').get(row.id);
  return Boolean(current?.resume_json && current.campaign_id) && !hasActiveStream(row.campaign_id);
}

/** Status siklus hidup broadcast, atau null bila tidak bisa dibaca. */
async function broadcastState(row) {
  const broadcastId = row.youtube_broadcast_id || readJson(row.resume_json, {}).broadcastId;
  const cfg = readJson(db.prepare('SELECT config_json FROM campaigns WHERE id = ?').get(row.campaign_id)?.config_json, {});
  const channelId = cfg.youtubeChannelId || cfg.channelId;
  if (!channelId || !broadcastId) return null;
  try {
    return (await getBroadcastStatus(channelId, broadcastId))?.status?.lifeCycleStatus ?? null;
  } catch {
    return null;
  }
}

async function relaunch(row, isLastTry) {
  const spec = readJson(row.resume_json, {});
  const stopAt = getEffectiveStopTime(row.id);
  // 0 = non-stop; durasi yang tersisa dipertahankan
  const durationMinutes = stopAt ? Math.max(1, Math.ceil((stopAt - Date.now()) / 60_000)) : 0;

  if (spec.kind === 'youtube') {
    // Broadcast lama dipakai lagi selama YouTube belum menutupnya, supaya link dan penonton tidak hilang
    const state = await broadcastState(row);
    const reusable = spec.streamKey && ['live', 'liveStarting', 'testing', 'testStarting', 'ready'].includes(state);
    // Jangan buru-buru membuat live baru hanya karena API sesaat tidak menjawab
    if (!state && !isLastTry) throw new Error('Status broadcast YouTube belum bisa dibaca.');
    return startYoutubeCampaign(row.campaign_id, { durationMinutes, reuse: reusable ? spec : undefined });
  }
  if (spec.kind === 'simulcast') return startSimulcastCampaign(row.campaign_id, { targets: spec.targets, durationMinutes });

  const result = await startRtmpCampaign(row.campaign_id, { rtmpUrl: spec.rtmpUrl, streamKey: spec.streamKey, durationMinutes });
  if (row.facebook_live_video_id) {
    const pageId = readJson(row.campaign_config, {}).facebookPageId;
    const token = db.prepare('SELECT access_token FROM facebook_pages WHERE page_id = ?').get(String(pageId || ''))?.access_token;
    if (token) await endFacebookLiveVideo(row.facebook_live_video_id, token).catch(() => {});
  }
  return result;
}

export async function resumeStream(row, delays = RETRY_DELAYS_MS) {
  let lastError = null;
  for (const [index, delay] of delays.entries()) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay).unref());
    if (!stillWanted(row)) {
      clearResume(row.id);
      return null;
    }
    try {
      const result = await relaunch(row, index === delays.length - 1);
      clearResume(row.id);
      logEvent('INFO', 'Lanjut Otomatis', `Live "${row.campaign_name}" dilanjutkan sebagai stream #${result.streamId}.`);
      createNotification('stream_start', 'Live Dilanjutkan Otomatis', `Campaign "${row.campaign_name}" live lagi setelah terputus.`, { streamId: result.streamId, campaignName: row.campaign_name });
      return result;
    } catch (error) {
      lastError = error;
      logEvent('WARN', 'Lanjut Otomatis', `Gagal melanjutkan "${row.campaign_name}": ${error.message}`);
      if (error.status === 409) break;
    }
  }
  clearResume(row.id);
  resetCampaignStatusIfIdle(row.campaign_id);
  if (lastError?.status === 409) return null;
  const message = `Live "${row.campaign_name}" tidak bisa dilanjutkan otomatis: ${lastError?.message}`;
  logEvent('ERROR', 'Lanjut Otomatis', message);
  createNotification('stream_error', 'Gagal Melanjutkan Live', message, { campaignName: row.campaign_name });
  sendTelegram(`❌ <b>GAGAL MELANJUTKAN LIVE</b>\n\n${esc(message)}\n\nMulai lagi secara manual dari dashboard.`).catch(() => {});
  return null;
}

/** Apakah YouTube sudah menutup broadcast stream ini selama koneksi putus. */
export async function broadcastHasEnded(streamId) {
  const row = db.prepare('SELECT * FROM streams WHERE id = ?').get(streamId);
  if (!row?.youtube_broadcast_id) return false;
  return ENDED_BROADCAST.has(await broadcastState(row));
}

/** Buat live baru untuk menggantikan stream yang broadcast-nya sudah ditutup YouTube. */
export function replaceStream(streamId) {
  const row = db.prepare(`
    SELECT s.*, c.name AS campaign_name, c.config_json AS campaign_config
    FROM streams s JOIN campaigns c ON c.id = s.campaign_id WHERE s.id = ?
  `).get(streamId);
  return row ? resumeStream(row) : null;
}
