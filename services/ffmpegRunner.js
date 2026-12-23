import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../utils/config.js';
import { db, logEvent } from '../db/database.js';
import { notifyStreamStarted, notifyStreamStopped, notifyStreamError, notifyStreamReconnecting, notifyStreamRecovered } from './telegramService.js';
import { createNotification } from './notificationService.js';
import { triggerWebhooks } from './webhookService.js';
import { stopChatbot } from './youtubeChatService.js';
import { stopStreamMonitoring } from './youtubeAnalyticsService.js';
import { cleanupFailedStream } from './youtubeLiveService.js';
import { closePlaylist, openPlaylist, writePlaylistFile } from './videoPlaylist.js';

/** Status stream yang dianggap masih "hidup" (termasuk yang sedang menunggu reconnect). */
export const ACTIVE_STREAM_STATUSES = ['Starting', 'Online', 'Reconnecting'];
export const ACTIVE_STATUS_SQL = ACTIVE_STREAM_STATUSES.map((s) => `'${s}'`).join(',');

// Live yang belum pernah stabil (stream key/URL salah) cepat menyerah. Live yang sudah
// berjalan terus dicoba sekitar 50 menit agar gangguan jaringan VPS tidak mengakhirinya.
const FIRST_START_DELAYS = [10, 10, 10];
const RECONNECT_DELAYS = [10, 10, 10, 30, 60, 120, ...Array(9).fill(300)];
const ESTABLISHED_SECONDS = 30;
// Broadcast YouTube bisa ditutup otomatis setelah kira-kira satu menit tanpa siaran.
const BROADCAST_CHECK_AFTER_MS = 45 * 1000;
// Proses yang sudah berjalan lebih lama dari ini dianggap stabil → hitungan reconnect di-reset.
const STABLE_RUN_SECONDS = 60;
const KILL_GRACE_MS = 10 * 1000;
// setTimeout memakai integer 32-bit; delay lebih besar dari ini langsung terpicu.
const MAX_TIMEOUT_MS = 2_147_000_000;

const runningProcesses = new Map(); // streamId -> { process, startedAt, args, campaignName }
const reconnectTimers = new Map(); // streamId -> timeoutId
const autoStopTimers = new Map(); // streamId -> timeoutId
const killTimers = new Map(); // streamId -> timeoutId
let shuttingDown = false; // server dimatikan: live dilanjutkan lagi saat server menyala

// ── Fitur 1: Stream Health Metrics ───────────────────────────────────────────
const streamHealth = new Map();

function parseHealthFromStderr(line) {
  const frame = parseInt(line.match(/frame=\s*(\d+)/)?.[1] ?? '-1', 10);
  const fps = parseFloat(line.match(/fps=\s*([\d.]+)/)?.[1] ?? '-1');
  const bitrateStr = line.match(/bitrate=\s*([\d.]+)kbits\/s/)?.[1];
  const bitrate = bitrateStr ? parseFloat(bitrateStr) : -1;
  const speed = line.match(/speed=\s*([\d.]+x)/)?.[1] ?? '';
  const dropFrames = parseInt(line.match(/drop_frames=\s*(\d+)/)?.[1] ?? '0', 10);
  const dupFrames = parseInt(line.match(/dup_frames=\s*(\d+)/)?.[1] ?? '0', 10);
  if (frame < 0 && fps < 0 && bitrate < 0) return null;
  // Mode stream copy tidak melaporkan FPS (null), hanya bitrate dan kecepatan
  return { frame: frame >= 0 ? frame : 0, fps: fps >= 0 ? fps : null, bitrate: bitrate >= 0 ? bitrate : 0, speed, dropFrames, dupFrames };
}

export function getStreamHealth(streamId) {
  return streamHealth.get(Number(streamId)) ?? null;
}

export function getAllStreamHealth() {
  return Object.fromEntries(streamHealth.entries());
}

// ── Validasi input/output ────────────────────────────────────────────────────

/**
 * Output hanya boleh ke server streaming (rtmp/rtmps/srt). Mencegah ffmpeg menulis
 * file lokal di server dan mencegah injeksi output tambahan pada muxer tee ("|").
 */
export function validateOutputUrl(url) {
  const value = String(url || '').trim();
  if (!value) throw Object.assign(new Error('RTMP URL wajib diisi.'), { status: 400 });
  if (!/^(rtmps?|srt):\/\//i.test(value)) {
    throw Object.assign(new Error('URL tujuan harus diawali rtmp://, rtmps:// atau srt://.'), { status: 400 });
  }
  if (/[|\s\[\]]/.test(value)) {
    throw Object.assign(new Error('URL tujuan atau stream key mengandung karakter yang tidak diizinkan.'), { status: 400 });
  }
  return value;
}

/** Input hanya boleh file yang ada di dalam folder upload. */
export function resolveInputPath(inputPath) {
  if (!inputPath) throw Object.assign(new Error('Path video input wajib diisi.'), { status: 400 });
  const resolved = path.resolve(String(inputPath));
  const root = path.resolve(config.uploadDir) + path.sep;
  if (!resolved.startsWith(root)) {
    throw Object.assign(new Error('File video harus berasal dari Pustaka Aset (folder upload).'), { status: 400 });
  }
  if (!fs.existsSync(resolved)) {
    throw Object.assign(new Error(`File video tidak ditemukan di disk: ${path.basename(resolved)}`), { status: 400 });
  }
  return resolved;
}

function buildOutputUrl({ rtmpUrl, streamKey }) {
  const base = String(rtmpUrl || '').trim();
  const key = String(streamKey || '').trim();
  if (!base) throw Object.assign(new Error('RTMP URL wajib diisi.'), { status: 400 });
  const full = !key ? base : (base.endsWith('/') ? `${base}${key}` : `${base}/${key}`);
  return validateOutputUrl(full);
}

function maskOutputUrl(url, key) {
  if (key) return url.split(key).join('***');
  return url.replace(/\/[^/]+$/, '/***');
}

function redact(text, secrets) {
  let out = String(text);
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join('***');
  }
  return out;
}

function encoderArgs(encoder = {}) {
  const mode = encoder?.mode || 'Stream Copy (CPU ringan)';
  if (mode === 'Stream Copy (CPU ringan)') return ['-c', 'copy'];
  const presetByResolution = {
    '720p HD': { scale: '1280:720', bitrate: '3000k', maxrate: '3500k', bufsize: '6000k' },
    '1080p Full HD': { scale: '1920:1080', bitrate: '4500k', maxrate: '5000k', bufsize: '9000k' },
    '1440p 2K': { scale: '2560:1440', bitrate: '9000k', maxrate: '10000k', bufsize: '18000k' },
    '2160p 4K': { scale: '3840:2160', bitrate: '18000k', maxrate: '20000k', bufsize: '36000k' },
  };
  const selected = presetByResolution[encoder.resolution] || presetByResolution['1080p Full HD'];
  const fps = String(encoder.fps || '30 FPS').replace(/[^0-9]/g, '') || '30';
  return [
    '-vf', `scale=${selected.scale}`,
    '-r', fps,
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-b:v', selected.bitrate,
    '-maxrate', selected.maxrate,
    '-bufsize', selected.bufsize,
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ar', '44100',
  ];
}

export function listRunningStreams() {
  return [...runningProcesses.entries()].map(([streamId, item]) => ({ streamId, pid: item.process.pid, startedAt: item.startedAt }));
}

/** Kemajuan tiap live untuk penjaga live: posisi video terkirim dan kapan terakhir bertambah. */
export function listStreamProgress() {
  return [...runningProcesses.entries()].map(([streamId, item]) => ({
    streamId, campaignName: item.campaignName, mediaSeconds: item.mediaSeconds, lastAdvanceMs: item.lastAdvanceMs,
  }));
}

/** Putuskan proses yang macet; alur reconnect biasa menyambungkannya lagi. */
export function restartStalledStream(streamId) {
  const item = runningProcesses.get(Number(streamId));
  if (!item || getStreamStatus(streamId) !== 'Online') return false;
  return item.process.kill('SIGKILL');
}

/** Hentikan semua proses saat server dimatikan, tanpa menandai live sebagai selesai. */
export function suspendAllStreams() {
  shuttingDown = true;
  for (const timer of reconnectTimers.values()) clearTimeout(timer);
  reconnectTimers.clear();
  for (const [streamId, item] of runningProcesses) {
    cancelAutoStop(streamId);
    db.prepare('UPDATE streams SET last_alive_at = ? WHERE id = ?').run(new Date().toISOString(), streamId);
    // Dicatat sekarang karena server bisa keluar sebelum proses FFmpeg selesai berhenti
    setStreamStatus(streamId, 'Stopped', true);
    try { item.process.kill('SIGTERM'); } catch { /* sudah mati */ }
  }
}

function clearResume(streamId) {
  db.prepare('UPDATE streams SET resume_json = NULL WHERE id = ?').run(streamId);
}

function getStreamStatus(streamId) {
  return db.prepare('SELECT status FROM streams WHERE id = ?').get(streamId)?.status ?? null;
}

function setStreamStatus(streamId, status, stopped = false) {
  if (stopped) {
    db.prepare('UPDATE streams SET status = ?, stopped_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(status, new Date().toISOString(), streamId);
  } else {
    db.prepare('UPDATE streams SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(status, streamId);
  }
}

/**
 * Waktu stop efektif = maksimum dari rencana durasi dan perpanjangan Smart Stop.
 * null berarti stream non-stop (tanpa durasi).
 */
export function getEffectiveStopTime(streamId) {
  const row = db.prepare('SELECT planned_stop_at, smart_stop_delayed_until FROM streams WHERE id = ?').get(streamId);
  if (!row?.planned_stop_at) return null;
  const planned = new Date(row.planned_stop_at).getTime();
  const smart = row.smart_stop_delayed_until ? new Date(row.smart_stop_delayed_until).getTime() : 0;
  return Math.max(planned, Number.isFinite(smart) ? smart : 0);
}

/** Kembalikan status kampanye dari 'Aktif' bila sudah tidak ada stream aktif. */
export function resetCampaignStatusIfIdle(campaignId) {
  if (!campaignId) return;
  const active = db.prepare(`SELECT COUNT(*) AS n FROM streams WHERE campaign_id = ? AND status IN (${ACTIVE_STATUS_SQL})`).get(campaignId).n;
  if (active > 0) return;
  const campaign = db.prepare('SELECT status, recurring_enabled, recurring_type FROM campaigns WHERE id = ?').get(campaignId);
  if (!campaign || campaign.status !== 'Aktif') return;
  const next = (campaign.recurring_enabled && campaign.recurring_type !== 'once') ? 'Scheduled' : 'Draft';
  db.prepare('UPDATE campaigns SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(next, campaignId);
}

// ── Auto-stop (durasi) ───────────────────────────────────────────────────────

export function cancelAutoStop(streamId) {
  const id = Number(streamId);
  const timerId = autoStopTimers.get(id);
  if (!timerId) return false;
  clearTimeout(timerId);
  autoStopTimers.delete(id);
  return true;
}

function scheduleAutoStop(streamId, campaignId) {
  cancelAutoStop(streamId);
  const check = () => {
    autoStopTimers.delete(streamId);
    try {
      const status = getStreamStatus(streamId);
      if (!status || !ACTIVE_STREAM_STATUSES.includes(status)) return;
      const stopAt = getEffectiveStopTime(streamId);
      if (!stopAt) return;
      const remaining = stopAt - Date.now();
      if (remaining > 1000) {
        autoStopTimers.set(streamId, setTimeout(check, Math.min(remaining, MAX_TIMEOUT_MS)));
        return;
      }
      logEvent('INFO', 'Scheduler', `Durasi stream #${streamId} telah habis. Menghentikan stream secara otomatis.`);
      if (campaignId) {
        import('./streamManager.js')
          .then(({ stopActiveCampaignStream }) => stopActiveCampaignStream(campaignId, { streamId }))
          .catch((e) => logEvent('ERROR', 'Scheduler', `Gagal auto-stop stream #${streamId}: ${e.message}`));
      } else {
        stopFfmpegStream(streamId);
      }
    } catch (e) {
      logEvent('ERROR', 'Scheduler', `Gagal mengecek auto-stop stream #${streamId}: ${e.message}`);
    }
  };
  const stopAt = getEffectiveStopTime(streamId);
  if (!stopAt) return;
  autoStopTimers.set(streamId, setTimeout(check, Math.min(Math.max(stopAt - Date.now(), 0), MAX_TIMEOUT_MS)));
}

// ── Cleanup YouTube setelah stream berakhir ──────────────────────────────────

async function cleanupYoutubeAfterExit(streamId, { manual }) {
  const row = db.prepare('SELECT campaign_id, youtube_broadcast_id, youtube_stream_id FROM streams WHERE id = ?').get(streamId);
  if (!row?.youtube_broadcast_id || !row.campaign_id) return;
  const campRow = db.prepare('SELECT config_json FROM campaigns WHERE id = ?').get(row.campaign_id);
  if (!campRow) return;
  try {
    const cfg = JSON.parse(campRow.config_json || '{}');
    const channelId = cfg.youtubeChannelId || cfg.channelId;
    if (!channelId) return;
    // Stop manual: broadcast di-complete oleh streamManager; di sini hanya stream key yang dibersihkan.
    await cleanupFailedStream(channelId, manual ? null : row.youtube_broadcast_id, row.youtube_stream_id);
  } catch (e) {
    logEvent('WARN', 'FFmpeg Server', `Gagal cleanup YouTube: ${e.message}`);
  }
}

// ── Lifecycle proses ─────────────────────────────────────────────────────────

/** Argumen input FFmpeg: satu video diulang terus, atau daftar playlist yang diulang terus. */
function inputArgs(resolvedInput, listPath) {
  if (listPath) return ['-re', '-stream_loop', '-1', '-f', 'concat', '-safe', '0', '-i', listPath];
  return ['-re', '-stream_loop', '-1', '-i', resolvedInput];
}

function launch(streamId, ctx) {
  const { args, secrets, campaignName, label } = ctx;
  let child;
  try {
    if (ctx.playlist) {
      // Setelah koneksi putus, lanjut dari video yang terakhir tayang
      writePlaylistFile(ctx.playlist, ctx.playedSeconds);
      ctx.playedSeconds = 0;
    }
    child = spawn(config.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    handleEnded(streamId, ctx, { child: null, code: null, signal: null, spawnError: err });
    return null;
  }
  const startedMs = Date.now();
  let finished = false;
  const finish = (code, signal, spawnError) => {
    if (finished) return;
    finished = true;
    handleEnded(streamId, ctx, { child, code, signal, spawnError });
  };

  // Tanpa listener 'error', kegagalan spawn (ENOENT/EACCES) membuat seluruh server crash.
  child.on('error', (err) => finish(null, null, err));
  child.on('exit', (code, signal) => finish(code, signal, null));

  if (!child.pid) return null; // 'error' akan dipancarkan dan ditangani di atas

  const entry = { process: child, startedAt: ctx.startedAt, args, campaignName, mediaSeconds: 0, lastAdvanceMs: startedMs };
  runningProcesses.set(streamId, entry);
  db.prepare('UPDATE streams SET status = ?, pid = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run('Online', child.pid, streamId);
  logEvent('FFMPEG', 'FFmpeg Server', `${label} #${streamId} dimulai dengan PID ${child.pid} (Attempt ${ctx.attempt})`);

  if (ctx.attempt === 1 && !ctx.announced) {
    ctx.announced = true;
    ctx.onFirstStart?.(child.pid);
  }

  const handleOutput = (buffer) => {
    for (const raw of buffer.toString().split(/[\r\n]+/)) {
      const line = raw.trim();
      if (!line) continue;
      // Dibaca terpisah: pada mode stream copy baris progres tidak selalu berisi frame=
      const time = line.includes('bitrate=') && line.match(/time=(\d+):(\d+):([\d.]+)/);
      if (time) {
        ctx.playedSeconds = Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]);
        if (ctx.playedSeconds > entry.mediaSeconds) {
          entry.mediaSeconds = ctx.playedSeconds;
          entry.lastAdvanceMs = Date.now();
          if (entry.mediaSeconds >= ESTABLISHED_SECONDS) ctx.established = true;
          if (ctx.downSince && entry.mediaSeconds >= 5) announceRecovered(streamId, ctx);
        }
      }
      if (time || (line.includes('frame=') && (line.includes('fps=') || line.includes('bitrate=')))) {
        const parsed = parseHealthFromStderr(line);
        if (parsed) streamHealth.set(streamId, { ...parsed, updatedAt: new Date().toISOString() });
        continue;
      }
      if (line.includes('bitrate=')) continue;
      logEvent('FFMPEG', 'FFmpeg Server', redact(line, secrets).slice(0, 500));
    }
  };
  child.stdout.on('data', handleOutput);
  child.stderr.on('data', handleOutput);
  return child.pid;
}

function announceRecovered(streamId, ctx) {
  const seconds = Math.round((Date.now() - ctx.downSince) / 1000);
  ctx.downSince = null;
  logEvent('INFO', 'FFmpeg Server', `${ctx.label} #${streamId} tersambung lagi setelah ${seconds} detik.`);
  createNotification('stream_start', `${ctx.label} Tersambung Lagi`, `Campaign "${ctx.campaignName}" live lagi setelah terputus ${seconds} detik.`, { streamId, campaignName: ctx.campaignName });
  notifyStreamRecovered({ campaignName: ctx.campaignName, seconds }).catch((e) => logEvent('ERROR', 'Telegram', e.message));
}

/** Akhiri stream tanpa pemberitahuan karena akan diteruskan oleh stream lain. */
function finalizeSilently(streamId, ctx) {
  closePlaylist(ctx.playlist);
  setStreamStatus(streamId, 'Stopped', true);
  cancelAutoStop(streamId);
  try { stopChatbot(streamId); stopStreamMonitoring(streamId); } catch { /* abaikan */ }
}

function finalizeStopped(streamId, ctx, { manual, code, signal }) {
  closePlaylist(ctx.playlist);
  setStreamStatus(streamId, 'Stopped', true);
  clearResume(streamId);
  cancelAutoStop(streamId);
  try { stopChatbot(streamId); stopStreamMonitoring(streamId); } catch { /* abaikan */ }
  logEvent('INFO', 'FFmpeg Server', `${ctx.label} #${streamId} berhenti (kode: ${code}, signal: ${signal})`);
  notifyStreamStopped({ campaignName: ctx.campaignName, streamId }).catch((e) => logEvent('ERROR', 'Telegram', e.message));
  createNotification('stream_stop', `${ctx.label} Dihentikan`, `Campaign "${ctx.campaignName}" telah selesai streaming.`, { streamId, campaignName: ctx.campaignName });
  triggerWebhooks('stream.stop', { streamId, campaignName: ctx.campaignName });
  cleanupYoutubeAfterExit(streamId, { manual }).catch(() => {});
  if (!manual) resetCampaignStatusIfIdle(ctx.campaignId);
}

function finalizeError(streamId, ctx, { code, signal, spawnError }) {
  closePlaylist(ctx.playlist);
  setStreamStatus(streamId, 'Error', true);
  clearResume(streamId);
  cancelAutoStop(streamId);
  try { stopChatbot(streamId); stopStreamMonitoring(streamId); } catch { /* abaikan */ }
  const reason = spawnError
    ? `FFmpeg tidak bisa dijalankan (${spawnError.code || spawnError.message}). Periksa FFMPEG_PATH.`
    : `FFmpeg gagal reconnect setelah ${reconnectDelays(ctx).length} percobaan. (kode: ${code}, signal: ${signal})`;
  logEvent('ERROR', 'FFmpeg Server', `${ctx.label} #${streamId}: ${reason}`);
  notifyStreamError({ campaignName: ctx.campaignName, error: reason }).catch((e) => logEvent('ERROR', 'Telegram', e.message));
  createNotification('stream_error', `${ctx.label} Error`, `Campaign "${ctx.campaignName}": ${reason}`, { streamId, campaignName: ctx.campaignName, code, signal });
  triggerWebhooks('stream.error', { streamId, campaignName: ctx.campaignName, code, signal });
  cleanupYoutubeAfterExit(streamId, { manual: false }).catch(() => {});
  resetCampaignStatusIfIdle(ctx.campaignId);
}

function reconnectDelays(ctx) {
  return ctx.established ? RECONNECT_DELAYS : FIRST_START_DELAYS;
}

function handleEnded(streamId, ctx, { child, code, signal, spawnError }) {
  const entry = runningProcesses.get(streamId);
  if (!child || entry?.process === child) runningProcesses.delete(streamId);
  const killTimer = killTimers.get(streamId);
  if (killTimer) { clearTimeout(killTimer); killTimers.delete(streamId); }
  streamHealth.delete(streamId);

  if (shuttingDown) return finalizeSilently(streamId, ctx);

  const status = getStreamStatus(streamId);
  const manual = status === 'Stopping' || status === 'Stopped';

  if (spawnError) {
    // Binary tidak ada / tidak bisa dieksekusi: reconnect tidak akan membantu.
    if (manual) return finalizeStopped(streamId, ctx, { manual, code, signal });
    return finalizeError(streamId, ctx, { code, signal, spawnError });
  }

  // Stop manual sudah ditandai lewat status 'Stopping'. Sinyal dari luar (mis. OOM killer
  // mengirim SIGKILL) dianggap putus dan ikut reconnect.
  // Playlist diulang tanpa akhir, jadi keluar normal (kode 0) berarti ada file yang gagal dibuka.
  const isError = !manual && (Boolean(signal) || code !== 0 || Boolean(ctx.playlist));
  if (!isError) return finalizeStopped(streamId, ctx, { manual, code, signal });

  // Stream yang sempat stabil → hitungan reconnect mulai dari awal lagi. Diukur dari video yang
  // terkirim, karena proses yang menggantung saat menyambung juga bisa berumur lebih dari semenit.
  if ((entry?.mediaSeconds ?? 0) >= STABLE_RUN_SECONDS) ctx.attempt = 1;

  const stopAt = getEffectiveStopTime(streamId);
  if (stopAt && Date.now() >= stopAt) {
    logEvent('INFO', 'FFmpeg Server', `${ctx.label} #${streamId} terputus setelah batas waktu. Tidak auto-reconnect.`);
    return finalizeStopped(streamId, ctx, { manual: false, code, signal });
  }

  const delays = reconnectDelays(ctx);
  const maxRetries = delays.length;
  if (ctx.attempt > maxRetries) return finalizeError(streamId, ctx, { code, signal, spawnError: null });

  const delaySeconds = delays[ctx.attempt - 1];
  ctx.downSince ??= Date.now();
  setStreamStatus(streamId, 'Reconnecting');
  logEvent('WARN', 'FFmpeg Server', `${ctx.label} #${streamId} terputus. Mencoba reconnect ${ctx.attempt}/${maxRetries} dalam ${delaySeconds} detik...`);
  // Cukup kabari di awal dan sesekali, bukan di setiap percobaan
  if (ctx.attempt === 1 || ctx.attempt % 5 === 0) {
    notifyStreamReconnecting({ campaignName: ctx.campaignName, attempt: ctx.attempt, maxRetries, delaySeconds })
      .catch((e) => logEvent('ERROR', 'Telegram', e.message));
    createNotification('stream_error', `${ctx.label} Terputus - Reconnecting`, `Campaign "${ctx.campaignName}" terputus. Mencoba reconnect ${ctx.attempt}/${maxRetries}...`, { streamId, campaignName: ctx.campaignName, attempt: ctx.attempt, maxRetries });
  }

  // Chatbot & monitoring dibiarkan berjalan: broadcast YouTube tetap sama setelah reconnect.
  const timer = setTimeout(async () => {
    reconnectTimers.delete(streamId);
    let ended = false;
    if (Date.now() - ctx.downSince > BROADCAST_CHECK_AFTER_MS) {
      const { broadcastHasEnded } = await import('./streamRecovery.js');
      ended = await broadcastHasEnded(streamId).catch(() => false);
    }
    if (shuttingDown || getStreamStatus(streamId) !== 'Reconnecting') return; // dibatalkan oleh user
    if (ended) {
      // Menyambung ke broadcast yang sudah ditutup tidak akan terlihat penonton: buat live baru
      logEvent('WARN', 'FFmpeg Server', `Broadcast YouTube stream #${streamId} sudah ditutup selama koneksi putus. Membuat live baru.`);
      finalizeSilently(streamId, ctx);
      const { replaceStream } = await import('./streamRecovery.js');
      await replaceStream(streamId);
      return;
    }
    ctx.attempt += 1;
    launch(streamId, ctx);
  }, delaySeconds * 1000);
  reconnectTimers.set(streamId, timer);
}

function campaignNameOf(campaignId) {
  if (!campaignId) return 'Campaign #Unknown';
  return db.prepare('SELECT name FROM campaigns WHERE id = ?').get(campaignId)?.name || `Campaign #${campaignId}`;
}

function plannedStopFrom(durationMinutes) {
  const mins = Number(durationMinutes);
  return Number.isFinite(mins) && mins > 0 ? new Date(Date.now() + mins * 60000).toISOString() : null;
}

export function startFfmpegStream({ campaignId = null, platform = 'Manual RTMP', inputPath, playlist = null, rtmpUrl, streamKey, encoder, durationMinutes, resume }) {
  const resolvedInput = resolveInputPath(inputPath);
  const outputUrl = buildOutputUrl({ rtmpUrl, streamKey });
  // Dibuat sebelum baris stream disimpan: bila gagal (disk penuh), tidak ada stream yang tertinggal 'Starting'
  const livePlaylist = playlist ? openPlaylist(playlist) : null;
  const startedAt = new Date().toISOString();
  const plannedStopTime = plannedStopFrom(durationMinutes);
  const campaignName = campaignNameOf(campaignId);
  const key = String(streamKey || '').trim();

  const insert = db.prepare(`
    INSERT INTO streams (campaign_id, platform, status, rtmp_url, started_at, planned_stop_at, resume_json, last_alive_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    campaignId, platform, 'Starting', maskOutputUrl(outputUrl, key), startedAt, plannedStopTime,
    campaignId ? JSON.stringify(resume || { kind: 'campaign', rtmpUrl, streamKey: key }) : null, startedAt
  );
  const streamId = Number(insert.lastInsertRowid);

  const args = ['-hide_banner', ...inputArgs(resolvedInput, livePlaylist?.listPath), ...encoderArgs(encoder), '-f', 'flv', outputUrl];
  const ctx = {
    label: 'Stream', campaignId, campaignName, args, startedAt, attempt: 1, playlist: livePlaylist, playedSeconds: 0,
    secrets: [key, outputUrl],
    onFirstStart: (pid) => {
      const isStreamCopy = !encoder?.mode || encoder.mode === 'Stream Copy (CPU ringan)';
      notifyStreamStarted({
        campaignName, platform, pid, streamId,
        chosenVideo: playlist
          ? `Playlist ${playlist.count} video (${playlist.mode === 'shuffle' ? 'acak' : 'urut'}), mulai dari ${playlist.entries[0].name}`
          : path.basename(resolvedInput),
        resolution: isStreamCopy ? 'Original (Copy)' : (encoder?.resolution || '1080p Full HD'),
        targetDuration: plannedStopTime ? `${durationMinutes} Menit` : 'Non-stop (Loop)',
        serverMem: `${(os.freemem() / 1024 ** 3).toFixed(2)}GB / ${(os.totalmem() / 1024 ** 3).toFixed(2)}GB`,
      }).catch((e) => logEvent('ERROR', 'Telegram', e.message));
      createNotification('stream_start', 'Stream Dimulai', `Campaign "${campaignName}" mulai live di ${platform}.`, { streamId, campaignName, platform });
      triggerWebhooks('stream.start', { streamId, campaignName, platform });
    },
  };

  const pid = launch(streamId, ctx);
  if (plannedStopTime) scheduleAutoStop(streamId, campaignId);
  return { streamId, pid };
}

/**
 * Fitur 3: Simulcast — kirim satu input ke banyak RTMP target sekaligus.
 * targets = [{ name, rtmpUrl, streamKey }, ...]
 */
export function startSimulcastStream({ campaignId = null, platform = 'Simulcast', inputPath, playlist = null, targets, encoder, durationMinutes }) {
  if (!Array.isArray(targets) || targets.length < 2) throw Object.assign(new Error('Simulcast membutuhkan minimal 2 target.'), { status: 400 });
  if (targets.length > 5) throw Object.assign(new Error('Simulcast maksimal 5 target.'), { status: 400 });
  const resolvedInput = resolveInputPath(inputPath);

  const outputUrls = targets.map((t) => buildOutputUrl({ rtmpUrl: t.rtmpUrl, streamKey: t.streamKey }));
  const teeTargets = outputUrls.map((url) => `[f=flv:onfail=ignore]${url}`).join('|');

  // Dibuat sebelum baris stream disimpan: bila gagal (disk penuh), tidak ada stream yang tertinggal 'Starting'
  const livePlaylist = playlist ? openPlaylist(playlist) : null;
  const startedAt = new Date().toISOString();
  const plannedStopTime = plannedStopFrom(durationMinutes);
  const campaignName = campaignNameOf(campaignId);
  const keys = targets.map((t) => String(t.streamKey || '').trim());

  const insert = db.prepare(`
    INSERT INTO streams (campaign_id, platform, status, rtmp_url, started_at, planned_stop_at, simulcast_targets_json, resume_json, last_alive_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    campaignId, platform, 'Starting',
    maskOutputUrl(outputUrls[0], keys[0]),
    startedAt, plannedStopTime,
    JSON.stringify(targets.map(({ name, rtmpUrl }) => ({ name, rtmpUrl }))),
    campaignId ? JSON.stringify({ kind: 'simulcast', targets }) : null, startedAt
  );
  const streamId = Number(insert.lastInsertRowid);
  const names = targets.map((t) => t.name).join(', ');

  const args = [
    '-hide_banner', ...inputArgs(resolvedInput, livePlaylist?.listPath),
    // Muxer tee tidak memilih stream sendiri dan tidak menerjemahkan tag codec MP4 ke FLV
    '-map', '0:v:0', '-map', '0:a:0?',
    ...encoderArgs(encoder), '-tag:v', '7', '-tag:a', '10',
    '-f', 'tee', teeTargets,
  ];
  const ctx = {
    label: 'Simulcast', campaignId, campaignName, args, startedAt, attempt: 1, playlist: livePlaylist, playedSeconds: 0,
    secrets: [...keys, ...outputUrls],
    onFirstStart: () => {
      createNotification('stream_start', 'Simulcast Dimulai', `Campaign "${campaignName}" mulai simulcast ke ${targets.length} platform: ${names}.`, { streamId, campaignName, targets: targets.map((t) => t.name) });
      triggerWebhooks('stream.start', { streamId, campaignName, platform, targets: targets.map((t) => t.name) });
    },
  };

  const pid = launch(streamId, ctx);
  if (plannedStopTime) scheduleAutoStop(streamId, campaignId);
  return { streamId, pid };
}

export function stopFfmpegStream(streamId) {
  const numericId = Number(streamId);
  cancelAutoStop(numericId);
  clearResume(numericId);

  const pendingReconnect = reconnectTimers.get(numericId);
  if (pendingReconnect) {
    clearTimeout(pendingReconnect);
    reconnectTimers.delete(numericId);
  }

  const item = runningProcesses.get(numericId);
  if (!item) {
    setStreamStatus(numericId, 'Stopped', true);
    try { stopChatbot(numericId); stopStreamMonitoring(numericId); } catch { /* abaikan */ }
    return { stopped: Boolean(pendingReconnect), message: 'Process tidak aktif, status database diset berhenti.' };
  }

  // Tandai 'Stopping' SEBELUM SIGTERM agar handler exit tahu ini stop manual (tidak reconnect).
  setStreamStatus(numericId, 'Stopping', true);
  try {
    item.process.kill('SIGTERM');
  } catch (e) {
    logEvent('WARN', 'FFmpeg Server', `Gagal mengirim SIGTERM ke stream #${numericId}: ${e.message}`);
  }
  // Eskalasi ke SIGKILL bila ffmpeg menggantung (misalnya koneksi RTMP macet).
  if (!killTimers.has(numericId)) {
    killTimers.set(numericId, setTimeout(() => {
      killTimers.delete(numericId);
      const still = runningProcesses.get(numericId);
      if (still?.process === item.process) {
        logEvent('WARN', 'FFmpeg Server', `Stream #${numericId} tidak berhenti dalam ${KILL_GRACE_MS / 1000} detik, mengirim SIGKILL.`);
        try { item.process.kill('SIGKILL'); } catch { /* sudah mati */ }
      }
    }, KILL_GRACE_MS));
  }

  logEvent('INFO', 'FFmpeg Server', `Perintah stop dikirim ke stream #${numericId}`);
  return { stopped: true };
}
