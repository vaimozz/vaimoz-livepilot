/**
 * Penjaga live: memutus proses yang macet agar tersambung ulang, dan memberi peringatan
 * saat live berjalan terlalu lambat atau server hampir kehabisan disk, memori, atau CPU.
 */
import fs from 'node:fs';
import os from 'node:os';
import { config } from '../utils/config.js';
import { db, logEvent } from '../db/database.js';
import { ACTIVE_STATUS_SQL, listStreamProgress, restartStalledStream } from './ffmpegRunner.js';
import { createNotification } from './notificationService.js';
import { getOperations } from './operationsConfig.js';
import { esc, sendTelegram } from './telegramService.js';

const CHECK_MS = 15_000;
const STALL_MS = 60_000;
const SPEED_WINDOW_MS = 120_000;
const MIN_SPEED = 0.9; // detik video terkirim per detik nyata
const SPEED_ALERT_EVERY_MS = 30 * 60_000;
const SERVER_ALERT_EVERY_MS = 6 * 60 * 60_000;
const SERVER_CHECKS_BEFORE_ALERT = 8; // 2 menit berturut-turut

const samples = new Map(); // streamId -> [{ at, mediaSeconds }]
const lastAlert = new Map(); // kunci -> waktu peringatan terakhir
const badChecks = new Map(); // kunci -> jumlah pemeriksaan buruk berturut-turut

/** Kecepatan kirim selama jendela pengamatan, atau null bila datanya belum cukup. */
export function deliverySpeed(history, windowMs = SPEED_WINDOW_MS) {
  if (history.length < 2) return null;
  const first = history[0];
  const last = history.at(-1);
  const elapsed = last.at - first.at;
  if (elapsed < windowMs * 0.9) return null;
  return (last.mediaSeconds - first.mediaSeconds) / (elapsed / 1000);
}

export function serverSnapshot() {
  let disk = null;
  try {
    const s = fs.statfsSync(config.uploadDir);
    const used = s.blocks - s.bfree;
    disk = { percent: Math.round((used / (used + s.bavail)) * 100), freeBytes: s.bavail * s.bsize };
  } catch { /* tidak didukung */ }
  return {
    disk,
    memoryPercent: Math.round((1 - os.freemem() / os.totalmem()) * 100),
    loadPercent: Math.round((os.loadavg()[1] / os.cpus().length) * 100),
  };
}

function alert(key, everyMs, title, message) {
  if (Date.now() - (lastAlert.get(key) || 0) < everyMs) return;
  lastAlert.set(key, Date.now());
  logEvent('WARN', 'Penjaga Live', message);
  createNotification('system', title, message);
  sendTelegram(`⚠️ <b>${esc(title.toUpperCase())}</b>\n\n${esc(message)}`).catch(() => {});
}

function checkStreams(now) {
  const running = listStreamProgress();
  const ids = new Set(running.map((s) => s.streamId));
  for (const id of samples.keys()) if (!ids.has(id)) samples.delete(id);

  for (const { streamId, campaignName, mediaSeconds, lastAdvanceMs } of running) {
    if (now - lastAdvanceMs > STALL_MS) {
      samples.delete(streamId);
      if (restartStalledStream(streamId)) {
        logEvent('WARN', 'Penjaga Live', `Stream #${streamId} "${campaignName}" macet lebih dari ${STALL_MS / 1000} detik, disambungkan ulang.`);
      }
      continue;
    }
    let history = samples.get(streamId) || [];
    // Posisi mundur berarti proses baru saja disambungkan ulang
    if (history.length && mediaSeconds < history.at(-1).mediaSeconds) history = [];
    history.push({ at: now, mediaSeconds });
    while (history.length > 2 && now - history[1].at >= SPEED_WINDOW_MS) history.shift();
    samples.set(streamId, history);

    const speed = deliverySpeed(history);
    if (speed !== null && speed < MIN_SPEED) {
      alert(`speed:${streamId}`, SPEED_ALERT_EVERY_MS, 'Live Tersendat',
        `"${campaignName}" hanya terkirim ${Math.round(speed * 100)}% dari kecepatan normal, jadi penonton bisa melihat buffering. Penyebab umum: upload VPS tidak cukup atau CPU penuh. Coba turunkan resolusi/bitrate atau kurangi jumlah live.`);
    }
  }
}

function checkServer(diskLimit) {
  const { disk, memoryPercent, loadPercent } = serverSnapshot();
  const checks = [
    ['disk', disk && disk.percent >= diskLimit, 'Disk Hampir Penuh',
      disk && `Disk terpakai ${disk.percent}%, sisa ${(disk.freeBytes / 1024 ** 3).toFixed(1)} GB. Hapus video yang tidak dipakai di Pustaka Aset.`],
    ['memory', memoryPercent >= 92, 'Memori Hampir Penuh', `Memori terpakai ${memoryPercent}%. Live bisa dihentikan paksa oleh sistem.`],
    ['cpu', loadPercent >= 150, 'CPU Kelebihan Beban', `Beban CPU ${loadPercent}% dari kapasitas. Pakai mode Stream Copy atau kurangi jumlah live.`],
  ];
  for (const [key, bad, title, message] of checks) {
    const count = bad ? (badChecks.get(key) || 0) + 1 : 0;
    badChecks.set(key, count);
    if (count >= SERVER_CHECKS_BEFORE_ALERT) alert(key, SERVER_ALERT_EVERY_MS, title, message);
  }
}

export function startStreamGuard() {
  setInterval(() => {
    try {
      // Penanda live masih berjalan; dipakai lanjut otomatis setelah server mati mendadak
      db.prepare(`UPDATE streams SET last_alive_at = ? WHERE status IN (${ACTIVE_STATUS_SQL})`).run(new Date().toISOString());
      const { watchdog, diskAlertPercent } = getOperations();
      if (!watchdog) return;
      checkStreams(Date.now());
      checkServer(diskAlertPercent);
    } catch (error) {
      logEvent('ERROR', 'Penjaga Live', error.message);
    }
  }, CHECK_MS).unref();
}
