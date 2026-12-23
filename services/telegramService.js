/**
 * Telegram Notification Service
 *
 * Kirim notifikasi ke Telegram bot untuk event-event penting:
 * stream start/stop/error, broadcast live, viewer milestone, smart stop.
 *
 * Credentials dibaca dari tabel `settings` (DB), fallback ke .env.
 */

import { db, logEvent } from '../db/database.js';

// Bisa diarahkan ke server Bot API sendiri lewat TELEGRAM_API_URL
const TELEGRAM_API = `${(process.env.TELEGRAM_API_URL || 'https://api.telegram.org').replace(/\/+$/, '')}/bot`;

// parse_mode HTML: teks dinamis (nama kampanye, judul, nama file) wajib di-escape,
// jika tidak Telegram menolak pesan yang mengandung <, > atau &.
export function esc(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function getTelegramConfig() {
  const tokenRow = db.prepare("SELECT value FROM settings WHERE key = 'telegram_bot_token'").get();
  const chatRow  = db.prepare("SELECT value FROM settings WHERE key = 'telegram_chat_id'").get();
  return {
    botToken: tokenRow?.value || process.env.TELEGRAM_BOT_TOKEN || '',
    chatId:   chatRow?.value  || process.env.TELEGRAM_CHAT_ID   || '',
  };
}

function isPrefEnabled(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value === 'true' : true; // default enabled
}

/** Panggil method Bot API. Melempar error berisi keterangan dari Telegram (tanpa token). */
export async function callTelegram(botToken, method, body = {}, signal = AbortSignal.timeout(15_000)) {
  const res = await fetch(`${TELEGRAM_API}${botToken}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  const data = await res.json();
  if (!data.ok) {
    throw Object.assign(new Error(data.description || `HTTP ${res.status}`), { code: data.error_code, retryAfter: data.parameters?.retry_after });
  }
  return data.result;
}

export async function sendTelegram(text, options = {}) {
  const { botToken, chatId } = { ...getTelegramConfig(), ...options };
  if (!botToken || !chatId) {
    logEvent('WARN', 'Telegram', 'Bot token atau Chat ID belum dikonfigurasi.');
    return { ok: false, reason: 'not_configured' };
  }
  try {
    const res = await fetch(`${TELEGRAM_API}${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: false }),
    });
    const data = await res.json();
    if (!data.ok) {
      logEvent('ERROR', 'Telegram', `Gagal kirim: ${data.description}`);
      return { ok: false, reason: data.description };
    }
    logEvent('INFO', 'Telegram', `Pesan terkirim ke chat ${chatId}`);
    return { ok: true, messageId: data.result?.message_id };
  } catch (error) {
    logEvent('ERROR', 'Telegram', `Error: ${error.message}`);
    return { ok: false, reason: error.message };
  }
}

export async function testTelegramConnection(botToken, chatId) {
  const text = `✅ <b>Vaimoz LivePilot</b>\n\nKoneksi Telegram berhasil!\nWaktu: ${new Date().toLocaleString('id-ID')}`;
  return sendTelegram(text, { botToken, chatId });
}

export async function notifyStreamStarted({ campaignName, platform, chosenTitle, chosenVideo, watchUrl, pid, streamId, resolution, targetDuration, serverMem }) {
  if (!isPrefEnabled('notify_stream_start')) return;

  const lines = [
    `🔴 <b>LIVE DIMULAI</b>`,
    ``,
    `📌 <b>Kampanye:</b> ${esc(campaignName)}`,
    `🎬 <b>Platform:</b> ${esc(platform)}`,
    chosenTitle ? `📝 <b>Judul:</b> ${esc(chosenTitle)}` : null,
    chosenVideo ? `🎥 <b>Video:</b> ${esc(chosenVideo)}` : null,
    resolution  ? `📺 <b>Kualitas:</b> ${esc(resolution)}` : null,
    targetDuration ? `⏱ <b>Target Durasi:</b> ${esc(targetDuration)}` : null,
    watchUrl    ? `🔗 <b>Tonton Live:</b> ${esc(watchUrl)}` : null,
    ``,
    `⏱ ${new Date().toLocaleString('id-ID')}`,
  ].filter(Boolean);
  return sendTelegram(lines.join('\n'));
}

export async function notifyStreamStopped({ campaignName, streamId, duration, concurrentViewers, reason }) {
  if (!isPrefEnabled('notify_stream_stop')) return;
  const lines = [
    `⏹ <b>STREAM DIHENTIKAN</b>`,
    ``,
    `📌 <b>Kampanye:</b> ${esc(campaignName)}`,
    reason            ? `ℹ️ <b>Alasan:</b> ${esc(reason)}` : null,
    duration          ? `⏱ <b>Durasi Aktual:</b> ${esc(duration)}` : null,
    concurrentViewers !== undefined ? `👥 <b>Penonton Terakhir:</b> ${esc(concurrentViewers)}` : null,
    ``,
    `🕐 ${new Date().toLocaleString('id-ID')}`,
  ].filter(Boolean);
  return sendTelegram(lines.join('\n'));
}

export async function notifyStreamError({ campaignName, error }) {
  if (!isPrefEnabled('notify_stream_error')) return;
  return sendTelegram([
    `❌ <b>ERROR STREAM</b>`,
    ``,
    `📌 <b>Kampanye:</b> ${esc(campaignName)}`,
    `⚠️ <b>Error:</b> ${esc(error)}`,
    ``,
    `🕐 ${new Date().toLocaleString('id-ID')}`,
  ].join('\n'));
}

export async function notifyStreamReconnecting({ campaignName, attempt, maxRetries, delaySeconds }) {
  if (!isPrefEnabled('notify_stream_error')) return; // Re-use error preference
  return sendTelegram([
    `🔄 <b>RECONNECTING STREAM</b>`,
    ``,
    `📌 <b>Kampanye:</b> ${esc(campaignName)}`,
    `⚠️ <b>Status:</b> Koneksi terputus. Mencoba menyambung ulang...`,
    `🔄 <b>Percobaan:</b> ${esc(attempt)} dari ${esc(maxRetries)}`,
    `⏳ <b>Jeda:</b> ${esc(delaySeconds)} detik`,
    ``,
    `🕐 ${new Date().toLocaleString('id-ID')}`,
  ].join('\n'));
}

export async function notifyStreamRecovered({ campaignName, seconds }) {
  if (!isPrefEnabled('notify_stream_error')) return;
  return sendTelegram([
    `✅ <b>LIVE TERSAMBUNG LAGI</b>`,
    ``,
    `📌 <b>Kampanye:</b> ${esc(campaignName)}`,
    `⏱ <b>Terputus selama:</b> ${esc(seconds < 120 ? `${seconds} detik` : `${Math.round(seconds / 60)} menit`)}`,
  ].join('\n'));
}

export async function notifyBroadcastLive({ campaignName, broadcastId, watchUrl, title }) {
  if (!isPrefEnabled('notify_broadcast_live')) return;
  const lines = [
    `📡 <b>YOUTUBE BROADCAST LIVE</b>`,
    ``,
    `📌 <b>Kampanye:</b> ${esc(campaignName)}`,
    title       ? `📝 <b>Judul:</b> ${esc(title)}` : null,
    broadcastId ? `🆔 <b>Broadcast ID:</b> ${esc(broadcastId)}` : null,
    watchUrl    ? `🔗 <b>Tonton:</b> ${esc(watchUrl)}` : null,
    ``,
    `🕐 ${new Date().toLocaleString('id-ID')}`,
  ].filter(Boolean);
  return sendTelegram(lines.join('\n'));
}

export async function notifyViewerMilestone({ campaignName, viewers, watchUrl }) {
  if (!isPrefEnabled('notify_viewer_milestone')) return;
  const lines = [
    `🎉 <b>MILESTONE PENONTON</b>`,
    ``,
    `📌 <b>Kampanye:</b> ${esc(campaignName)}`,
    `👥 <b>Penonton sekarang:</b> ${esc(viewers.toLocaleString())}`,
    watchUrl ? `🔗 <b>Tonton:</b> ${esc(watchUrl)}` : null,
    ``,
    `🕐 ${new Date().toLocaleString('id-ID')}`,
  ].filter(Boolean);
  return sendTelegram(lines.join('\n'));
}

export async function notifySmartStopDelayed({ campaignName, viewers, threshold, delayMinutes }) {
  if (!isPrefEnabled('notify_smart_stop')) return;
  return sendTelegram([
    `⏸ <b>SMART STOP DITUNDA</b>`,
    ``,
    `📌 <b>Kampanye:</b> ${esc(campaignName)}`,
    `👥 <b>Penonton:</b> ${esc(viewers)} (threshold: ${esc(threshold)})`,
    `⏱ <b>Ditunda:</b> ${esc(delayMinutes)} menit`,
    ``,
    `🕐 ${new Date().toLocaleString('id-ID')}`,
  ].join('\n'));
}
