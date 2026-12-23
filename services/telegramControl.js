/**
 * Kontrol live lewat Telegram. Bot membaca pesan dengan long polling, jadi tidak butuh
 * domain atau HTTPS. Hanya chat yang tersimpan di Pengaturan yang dilayani.
 */
import { db, logEvent } from '../db/database.js';
import { ACTIVE_STATUS_SQL, getStreamHealth } from './ffmpegRunner.js';
import { startCampaign } from './campaignLauncher.js';
import { stopActiveCampaignStream } from './streamManager.js';
import { getScheduledCampaignsInfo } from './scheduler.js';
import { getOperations } from './operationsConfig.js';
import { buildDailyReport, formatHours, formatTime } from './dailyReport.js';
import { serverSnapshot } from './streamGuard.js';
import { callTelegram, esc, getTelegramConfig } from './telegramService.js';

const POLL_SECONDS = 25;
const PAGE_SIZE = 8;
const COMMANDS = [
  ['status', 'Live yang sedang berjalan'],
  ['kampanye', 'Mulai atau hentikan kampanye'],
  ['jadwal', 'Jadwal live berikutnya'],
  ['server', 'Kondisi server'],
  ['laporan', 'Ringkasan 24 jam terakhir'],
  ['bantuan', 'Daftar perintah'],
];

let session = null; // { controller } sesi polling yang aktif
let lastError = null;

export function getControlStatus() {
  const { botToken, chatId } = getTelegramConfig();
  return { configured: Boolean(botToken && chatId), running: Boolean(session) && !lastError, error: lastError };
}

// ── Isi pesan ────────────────────────────────────────────────────────────────

const button = (text, data) => ({ text, callback_data: data });

function helpView() {
  return { text: ['🎛 <b>KONTROL LIVE PILOT</b>', '', ...COMMANDS.map(([c, d]) => `/${c} - ${d}`)].join('\n') };
}

function statusView() {
  const rows = db.prepare(`
    SELECT s.*, c.name AS campaign_name FROM streams s LEFT JOIN campaigns c ON c.id = s.campaign_id
    WHERE s.status IN (${ACTIVE_STATUS_SQL}) ORDER BY s.id
  `).all();
  if (rows.length === 0) return { text: '⚪ Tidak ada live yang berjalan.', keyboard: [[button('Mulai kampanye', 'list:0')]] };

  const lines = [`🔴 <b>${rows.length} LIVE BERJALAN</b>`];
  for (const row of rows.slice(0, 15)) {
    const health = getStreamHealth(row.id);
    const link = row.youtube_watch_url || row.facebook_watch_url;
    lines.push(
      '',
      `<b>${esc((row.campaign_name || `Stream #${row.id}`).slice(0, 80))}</b>`,
      `${row.status === 'Online' ? '🟢 Online' : row.status === 'Reconnecting' ? '🟠 Menyambung ulang' : '🟡 Memulai'}, ${formatHours(Date.now() - new Date(row.started_at).getTime())}`,
      [health?.bitrate ? `${Math.round(health.bitrate)} kbps` : '', row.youtube_broadcast_id ? `${row.youtube_concurrent_viewers || 0} penonton` : ''].filter(Boolean).join(', '),
      link ? esc(link) : '',
    );
  }
  return {
    text: lines.filter((line, i) => line || lines[i + 1]).join('\n'),
    keyboard: [
      ...rows.slice(0, 15).filter((r) => r.campaign_id).map((r) => [button(`⏹ Stop ${r.campaign_name}`.slice(0, 60), `ask-stop:${r.campaign_id}`)]),
      [button('🔄 Perbarui', 'status')],
    ],
  };
}

function listView(page = 0) {
  const total = db.prepare('SELECT COUNT(*) AS n FROM campaigns').get().n;
  if (total === 0) return { text: 'Belum ada kampanye. Buat dulu dari dashboard.' };
  const lastPage = Math.ceil(total / PAGE_SIZE) - 1;
  const current = Math.min(Math.max(page, 0), lastPage);
  const rows = db.prepare(`
    SELECT c.id, c.name, c.status,
      EXISTS(SELECT 1 FROM streams s WHERE s.campaign_id = c.id AND s.status IN (${ACTIVE_STATUS_SQL})) AS live
    FROM campaigns c ORDER BY live DESC, c.name COLLATE NOCASE, c.id LIMIT ? OFFSET ?
  `).all(PAGE_SIZE, current * PAGE_SIZE);
  const nav = [];
  if (current > 0) nav.push(button('◀ Sebelumnya', `list:${current - 1}`));
  if (current < lastPage) nav.push(button('Berikutnya ▶', `list:${current + 1}`));
  return {
    text: `📋 <b>KAMPANYE</b>${lastPage > 0 ? ` (halaman ${current + 1} dari ${lastPage + 1})` : ''}\n\nTekan untuk memulai ▶ atau menghentikan ⏹.`,
    keyboard: [
      ...rows.map((r) => [button(`${r.live ? '⏹' : '▶'} ${r.name}`.slice(0, 60), `${r.live ? 'ask-stop' : 'ask-start'}:${r.id}`)]),
      ...(nav.length ? [nav] : []),
    ],
  };
}

function scheduleView() {
  const { timezone } = getOperations();
  const rows = getScheduledCampaignsInfo().filter((c) => c.isActive && c.next_execution_at).slice(0, 15);
  if (rows.length === 0) return { text: '🗓 Tidak ada jadwal aktif.' };
  return { text: ['🗓 <b>JADWAL BERIKUTNYA</b>', '', ...rows.map((c) => `• ${esc(formatTime(c.next_execution_at, timezone))}: ${esc(c.name.slice(0, 80))}`)].join('\n') };
}

function serverView() {
  const { disk, memoryPercent, loadPercent } = serverSnapshot();
  return {
    text: [
      '🖥 <b>SERVER</b>', '',
      `CPU: ${loadPercent}%`,
      `Memori: ${memoryPercent}%`,
      ...(disk ? [`Disk: ${disk.percent}% (sisa ${(disk.freeBytes / 1024 ** 3).toFixed(1)} GB)`] : []),
      `Aplikasi menyala: ${formatHours(process.uptime() * 1000)}`,
    ].join('\n'),
    keyboard: [[button('🔄 Perbarui', 'server')]],
  };
}

function campaignName(id) {
  return db.prepare('SELECT name FROM campaigns WHERE id = ?').get(id)?.name ?? null;
}

function confirmView(action, id) {
  const name = campaignName(id);
  if (!name) return { text: 'Kampanye sudah tidak ada.' };
  const verb = action === 'start' ? 'Mulai' : 'Hentikan';
  return {
    text: `${verb} live <b>${esc(name)}</b>?`,
    keyboard: [[button(`Ya, ${verb.toLowerCase()}`, `${action}:${id}`), button('Batal', 'list:0')]],
  };
}

async function runAction(action, id) {
  const name = campaignName(id);
  if (!name) return { text: 'Kampanye sudah tidak ada.' };
  const back = [[button('Lihat status', 'status')]];
  try {
    if (action === 'start') {
      logEvent('INFO', 'Telegram', `Kampanye #${id} "${name}" dimulai lewat Telegram.`);
      await startCampaign(id);
      return { text: `▶ Live <b>${esc(name)}</b> dimulai.`, keyboard: back };
    }
    logEvent('INFO', 'Telegram', `Kampanye #${id} "${name}" dihentikan lewat Telegram.`);
    const result = await stopActiveCampaignStream(id);
    return { text: result.stopped ? `⏹ Live <b>${esc(name)}</b> dihentikan.` : `<b>${esc(name)}</b> tidak sedang live.`, keyboard: back };
  } catch (error) {
    logEvent('ERROR', 'Telegram', `Perintah Telegram untuk kampanye #${id} gagal: ${error.message}`);
    return { text: `❌ <b>${esc(name)}</b>: ${esc(String(error.message).slice(0, 500))}`, keyboard: back };
  }
}

const VIEWS = {
  start: helpView, menu: helpView, bantuan: helpView, help: helpView,
  status: statusView, kampanye: () => listView(0), jadwal: scheduleView, server: serverView,
  laporan: () => ({ text: buildDailyReport() }),
};

// ── Penerimaan update ────────────────────────────────────────────────────────

/** Tangani satu update. `call(method, body)` mengirim ke Bot API. */
export async function handleUpdate(update, { chatId, call }) {
  const query = update.callback_query;
  const message = query?.message || update.message;
  if (!message || String(message.chat?.id) !== String(chatId)) return;

  const payload = (view) => ({
    chat_id: message.chat.id,
    text: view.text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: view.keyboard || [] },
  });

  if (!query) {
    const command = String(message.text || '').match(/^\/([a-z]+)(?:@\w+)?(?:\s|$)/i)?.[1]?.toLowerCase();
    if (command && VIEWS[command]) await call('sendMessage', payload(VIEWS[command]()));
    return;
  }

  await call('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});
  const edit = (view) => call('editMessageText', { ...payload(view), message_id: message.message_id })
    .catch((e) => { if (!/not modified/i.test(e.message)) throw e; });

  const [action, rawValue] = String(query.data || '').split(':');
  const value = Number(rawValue);
  if (action === 'status' || action === 'server') return edit(VIEWS[action]());
  if (!Number.isInteger(value)) return;
  if (action === 'list') return edit(listView(value));
  if (action === 'ask-start' || action === 'ask-stop') return edit(confirmView(action.slice(4), value));
  if (action === 'start' || action === 'stop') {
    // Tombol dihapus lebih dulu supaya tidak tertekan dua kali
    await edit({ text: '⏳ Sedang diproses...' });
    return edit(await runAction(action, value));
  }
}

function describeError(error) {
  if (error.code === 401 || error.code === 404) return 'Bot Token ditolak Telegram. Periksa lagi token di Pengaturan.';
  if (error.code === 409 && /webhook/i.test(error.message)) return 'Bot ini memakai webhook di aplikasi lain. Gunakan bot terpisah untuk LIVE PILOT.';
  if (error.code === 409) return 'Bot ini sedang dipakai server lain. Matikan kontrol Telegram di VPS lama.';
  return `Koneksi ke Telegram gagal: ${error.message}`;
}

const wait = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
  signal.addEventListener('abort', done);
});

async function poll({ botToken, chatId }, signal) {
  const call = (method, body) => callTelegram(botToken, method, body);
  let offset = null;
  let failures = 0;
  while (!signal.aborted) {
    try {
      if (offset === null) {
        // Perintah yang dikirim saat server mati tidak dijalankan terlambat
        const [latest] = await call('getUpdates', { offset: -1, timeout: 0 });
        offset = latest ? latest.update_id + 1 : 0;
        await call('setMyCommands', { commands: COMMANDS.map(([command, description]) => ({ command, description })) });
      }
      const updates = await callTelegram(botToken, 'getUpdates',
        { offset, timeout: POLL_SECONDS, allowed_updates: ['message', 'callback_query'] },
        AbortSignal.any([signal, AbortSignal.timeout((POLL_SECONDS + 10) * 1000)]));
      if (lastError) logEvent('INFO', 'Telegram', 'Kontrol Telegram aktif lagi.');
      lastError = null;
      failures = 0;
      for (const update of updates) {
        offset = update.update_id + 1;
        // Tidak ditunggu: memulai live YouTube bisa memakan belasan detik
        handleUpdate(update, { chatId, call }).catch((e) => logEvent('WARN', 'Telegram', `Gagal menjawab perintah: ${e.message}`));
      }
    } catch (error) {
      if (signal.aborted) return;
      failures += 1;
      const message = describeError(error);
      if (message !== lastError) logEvent('WARN', 'Telegram', message);
      lastError = message;
      await wait(error.retryAfter ? error.retryAfter * 1000 : Math.min(5_000 * failures, 60_000), signal);
    }
  }
}

export function stopTelegramControl() {
  session?.controller.abort();
  session = null;
  lastError = null;
}

/** Nyalakan, matikan, atau muat ulang sesuai pengaturan dan token terbaru. */
export function applyTelegramControl() {
  stopTelegramControl();
  const credentials = getTelegramConfig();
  if (!getOperations().telegramControl || !credentials.botToken || !credentials.chatId) return;
  const controller = new AbortController();
  session = { controller };
  poll(credentials, controller.signal).catch((e) => logEvent('ERROR', 'Telegram', `Kontrol Telegram berhenti: ${e.message}`));
}
