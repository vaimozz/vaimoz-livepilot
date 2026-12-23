/**
 * Pengaturan "Operasional 24/7" (tabel settings): lanjut otomatis, penjaga live,
 * kontrol lewat Telegram, dan laporan harian.
 */
import { db } from '../db/database.js';

const DEFAULTS = {
  autoResume: true,
  watchdog: true,
  diskAlertPercent: 90,
  telegramControl: false,
  dailyReport: false,
  reportTime: '07:00',
  timezone: 'Asia/Jakarta',
};

const KEYS = {
  autoResume: 'ops_auto_resume',
  watchdog: 'ops_watchdog',
  diskAlertPercent: 'ops_disk_alert_percent',
  telegramControl: 'ops_telegram_control',
  dailyReport: 'ops_daily_report',
  reportTime: 'ops_report_time',
  timezone: 'ops_timezone',
};

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function isValidTimezone(timezone) {
  try {
    new Intl.DateTimeFormat('id-ID', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

export function getOperations() {
  const read = db.prepare('SELECT value FROM settings WHERE key = ?');
  const result = {};
  for (const [name, fallback] of Object.entries(DEFAULTS)) {
    const value = read.get(KEYS[name])?.value;
    if (value === undefined || value === '') result[name] = fallback;
    else if (typeof fallback === 'boolean') result[name] = value === 'true';
    else if (typeof fallback === 'number') result[name] = Number(value) || fallback;
    else result[name] = value;
  }
  return result;
}

/** Simpan sebagian atau semua pengaturan. Tidak ada yang disimpan bila salah satu nilai tidak valid. */
export function saveOperations(input = {}) {
  const updates = [];
  for (const [name, fallback] of Object.entries(DEFAULTS)) {
    const value = input[name];
    if (value === undefined) continue;
    if (typeof value !== typeof fallback) throw badRequest(`Nilai "${name}" tidak valid.`);
    if (name === 'diskAlertPercent' && !(value >= 50 && value <= 99)) throw badRequest('Batas disk harus antara 50 dan 99 persen.');
    if (name === 'reportTime' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) throw badRequest('Jam laporan harus berformat JJ:MM.');
    if (name === 'timezone' && !isValidTimezone(value)) throw badRequest('Zona waktu tidak dikenal.');
    updates.push([KEYS[name], String(value)]);
  }
  const write = db.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
  `);
  db.transaction(() => updates.forEach((u) => write.run(...u)))();
  return getOperations();
}
