import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'livepilot-test-'));
process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = path.join(dir, 'db.sqlite');
process.env.UPLOAD_DIR = path.join(dir, 'uploads');

const { db, initDatabase } = await import('../db/database.js');
const { saveOperations, getOperations } = await import('../services/operationsConfig.js');
const { takeInterruptedStreams } = await import('../services/streamRecovery.js');
const { summarizeStreams } = await import('../services/dailyReport.js');
const { deliverySpeed } = await import('../services/streamGuard.js');
const { handleUpdate } = await import('../services/telegramControl.js');

initDatabase();
db.prepare("INSERT INTO campaigns (id, name, mode) VALUES (1, 'Hujan <malam>', 'Manual RTMP')").run();
after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();

function addStream(fields = {}) {
  const now = Date.now();
  const row = { status: 'Online', started_at: iso(now - HOUR), last_alive_at: iso(now), planned_stop_at: null, stopped_at: null, resume_json: '{"kind":"campaign"}', ...fields };
  return Number(db.prepare(`INSERT INTO streams (campaign_id, status, started_at, last_alive_at, planned_stop_at, stopped_at, resume_json)
    VALUES (1, @status, @started_at, @last_alive_at, @planned_stop_at, @stopped_at, @resume_json)`).run(row).lastInsertRowid);
}

beforeEach(() => {
  db.prepare('DELETE FROM streams').run();
  saveOperations({ autoResume: true });
});

test('live yang terputus dilanjutkan sekali per kampanye', () => {
  const first = addStream();
  addStream();
  assert.deepEqual(takeInterruptedStreams().map((r) => r.id), [first]);
});

test('live yang dihentikan, habis durasinya, terlalu lama mati, atau dimatikan tidak dilanjutkan', () => {
  addStream({ resume_json: null });
  assert.equal(takeInterruptedStreams().length, 0);
  addStream({ planned_stop_at: iso(Date.now() - 1000) });
  assert.equal(takeInterruptedStreams().length, 0);
  addStream({ last_alive_at: iso(Date.now() - 7 * HOUR) });
  assert.equal(takeInterruptedStreams().length, 0);
  saveOperations({ autoResume: false });
  addStream();
  assert.equal(takeInterruptedStreams().length, 0);
});

test('laporan memotong durasi di batas rentang waktu', () => {
  const now = Date.now();
  addStream({ status: 'Error', started_at: iso(now - 30 * HOUR), stopped_at: iso(now - 22 * HOUR) });
  addStream({ started_at: iso(now - HOUR) });
  const [item] = summarizeStreams(now - 24 * HOUR, now);
  assert.equal(item.sessions, 2);
  assert.equal(item.errors, 1);
  assert.equal(Math.round(item.liveMs / HOUR), 3);
});

test('kecepatan kirim baru dinilai setelah jendela pengamatan terisi', () => {
  assert.equal(deliverySpeed([{ at: 0, mediaSeconds: 0 }, { at: 30_000, mediaSeconds: 10 }]), null);
  assert.equal(deliverySpeed([{ at: 0, mediaSeconds: 0 }, { at: 120_000, mediaSeconds: 60 }]), 0.5);
});

test('pengaturan yang tidak valid ditolak seluruhnya', () => {
  assert.throws(() => saveOperations({ watchdog: false, reportTime: '25:00' }), { status: 400 });
  assert.equal(getOperations().watchdog, true);
});

test('bot hanya melayani chat yang terdaftar dan meminta konfirmasi', async () => {
  const calls = [];
  const context = { chatId: '55', call: async (method, body) => { calls.push({ method, body }); } };
  const tap = (chat, data) => ({ callback_query: { id: '1', data, message: { message_id: 1, chat: { id: chat } } } });

  await handleUpdate({ message: { chat: { id: 66 }, text: '/status' } }, context);
  await handleUpdate(tap(66, 'stop:1'), context);
  assert.equal(calls.length, 0);

  await handleUpdate(tap(55, 'ask-stop:1'), context);
  const { body } = calls.at(-1);
  assert.match(body.text, /Hujan &lt;malam&gt;/);
  assert.equal(body.reply_markup.inline_keyboard[0][0].callback_data, 'stop:1');
});
