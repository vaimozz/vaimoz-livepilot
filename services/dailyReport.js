/** Laporan harian ke Telegram: ringkasan live 24 jam terakhir dan jadwal berikutnya. */
import cron from 'node-cron';
import { db, logEvent } from '../db/database.js';
import { getOperations } from './operationsConfig.js';
import { serverSnapshot } from './streamGuard.js';
import { getScheduledCampaignsInfo } from './scheduler.js';
import { esc, sendTelegram } from './telegramService.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ROWS = 15;
let job = null;

export function formatHours(ms) {
  const minutes = Math.round(ms / 60_000);
  return minutes < 60 ? `${minutes} menit` : `${Math.floor(minutes / 60)} jam ${minutes % 60} menit`;
}

export function formatTime(value, timezone) {
  return new Date(value).toLocaleString('id-ID', { timeZone: timezone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/** Ringkasan live per kampanye dalam rentang waktu; durasi dipotong di batas rentang. */
export function summarizeStreams(from, to) {
  const rows = db.prepare(`
    SELECT s.*, c.name AS campaign_name FROM streams s LEFT JOIN campaigns c ON c.id = s.campaign_id
    WHERE s.started_at < ? AND (s.stopped_at IS NULL OR s.stopped_at > ?)
  `).all(new Date(to).toISOString(), new Date(from).toISOString());

  const campaigns = new Map();
  for (const row of rows) {
    const key = row.campaign_id ?? `stream-${row.id}`;
    const item = campaigns.get(key) || { name: row.campaign_name || row.chosen_title || `Stream #${row.id}`, sessions: 0, errors: 0, liveMs: 0, peakViewers: 0 };
    const start = Math.max(from, new Date(row.started_at).getTime());
    const end = Math.min(to, row.stopped_at ? new Date(row.stopped_at).getTime() : to);
    item.sessions += 1;
    item.errors += row.status === 'Error' ? 1 : 0;
    item.liveMs += Math.max(0, end - start);
    item.peakViewers = Math.max(item.peakViewers, row.youtube_peak_viewers || 0);
    campaigns.set(key, item);
  }
  return [...campaigns.values()].sort((a, b) => b.liveMs - a.liveMs);
}

export function buildDailyReport(now = Date.now()) {
  const { timezone } = getOperations();
  const items = summarizeStreams(now - DAY_MS, now);
  const total = (key) => items.reduce((sum, item) => sum + item[key], 0);
  const { disk, memoryPercent } = serverSnapshot();
  const next = getScheduledCampaignsInfo().filter((c) => c.isActive && c.next_execution_at).slice(0, 5);

  const lines = ['📊 <b>LAPORAN 24 JAM TERAKHIR</b>', esc(formatTime(now, timezone)), ''];
  if (items.length === 0) {
    lines.push('Tidak ada live dalam 24 jam terakhir.');
  } else {
    lines.push(`Total tayang: <b>${formatHours(total('liveMs'))}</b> dari ${total('sessions')} sesi`);
    if (total('errors')) lines.push(`Berakhir dengan error: <b>${total('errors')}</b>`);
    lines.push('');
    for (const item of items.slice(0, MAX_ROWS)) {
      const extra = [
        item.peakViewers ? `puncak ${item.peakViewers.toLocaleString('id-ID')} penonton` : '',
        item.errors ? `${item.errors} error` : '',
      ].filter(Boolean).join(', ');
      lines.push(`• ${esc(item.name.slice(0, 80))}: ${formatHours(item.liveMs)}${extra ? ` (${extra})` : ''}`);
    }
    if (items.length > MAX_ROWS) lines.push(`• dan ${items.length - MAX_ROWS} kampanye lain`);
  }
  if (next.length) {
    lines.push('', '<b>Jadwal berikutnya</b>');
    for (const c of next) lines.push(`• ${esc(formatTime(c.next_execution_at, timezone))}: ${esc(c.name.slice(0, 80))}`);
  }
  lines.push('', `Server: memori ${memoryPercent}%${disk ? `, disk ${disk.percent}% (sisa ${(disk.freeBytes / 1024 ** 3).toFixed(1)} GB)` : ''}`);
  return lines.join('\n');
}

export function sendDailyReport() {
  return sendTelegram(buildDailyReport());
}

/** Pasang ulang jadwal laporan sesuai pengaturan terbaru. */
export function applyReportSchedule() {
  job?.destroy();
  job = null;
  const { dailyReport, reportTime, timezone } = getOperations();
  if (!dailyReport) return;
  const [hour, minute] = reportTime.split(':').map(Number);
  job = cron.schedule(`${minute} ${hour} * * *`, () => {
    sendDailyReport().catch((e) => logEvent('ERROR', 'Laporan Harian', e.message));
  }, { timezone });
}
