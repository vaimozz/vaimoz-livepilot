/**
 * Playlist video dalam satu live.
 *
 * FFmpeg memutar beberapa file lewat concat demuxer tanpa memutus koneksi RTMP. Itu hanya
 * mulus bila semua file punya format yang sama (codec, resolusi, FPS, timebase, audio), jadi:
 * - format setiap video dibaca dengan ffprobe dan diringkas menjadi "signature";
 * - satu format acuan dipilih dari video yang dipilih user (kelompok terbanyak);
 * - video lain memakai salinan yang sudah disamakan (tabel video_variants), dan dilewati
 *   bila salinannya belum ada, supaya live tidak rusak di tengah jalan.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { config } from '../utils/config.js';
import { db, logEvent } from '../db/database.js';
import { pickCampaignVideo, idList } from '../utils/campaignAssets.js';
import { createNotification } from './notificationService.js';

const execFileAsync = promisify(execFile);

const VARIANT_DIR = path.join(config.uploadDir, 'playlist-cache');
// Playlist acak ditulis sebagai banyak putaran yang masing-masing dikocok ulang.
const SHUFFLE_MIN_ENTRIES = 1000;
const MIN_FREE_BYTES = 1024 ** 3;
const PROBE_CONCURRENCY = 4;

// ── Format video ─────────────────────────────────────────────────────────────

const probeCache = new Map(); // path -> { stamp, format }

function ffprobePath() {
  if (process.env.FFPROBE_PATH) return process.env.FFPROBE_PATH;
  const { dir, base } = path.parse(config.ffmpegPath);
  return path.join(dir, base.replace(/ffmpeg/i, 'ffprobe'));
}

function parseRate(value) {
  const [num, den = 1] = String(value || '').split('/').map(Number);
  return num > 0 && den > 0 ? num / den : 0;
}

/** Rapikan FPS hasil ukur (mis. 29.87 dari rekaman HP) ke nilai standar terdekat. */
function standardFps(raw) {
  const standards = [['24000/1001', 23.976], ['24', 24], ['25', 25], ['30000/1001', 29.97], ['30', 30], ['50', 50], ['60000/1001', 59.94], ['60', 60]];
  const [best] = standards.map(([rate, fps]) => ({ rate, diff: Math.abs(fps - raw) })).sort((a, b) => a.diff - b.diff);
  if (best.diff <= 0.5) return best.rate;
  return raw > 60 ? '60' : raw < 15 ? '30' : String(Math.round(raw));
}

function signatureOf(f) {
  const audio = f.audio ? [f.audio.codec, f.audio.profile, f.audio.sampleRate, f.audio.channels, f.audio.timeBase].join(',') : 'tanpa-audio';
  return [f.codec, `${f.width}x${f.height}`, `rot${f.rotation}`, Math.round(f.fps), f.timeBase, f.pixFmt, audio].join('|');
}

async function probeFormat(filePath) {
  const stat = await fs.promises.stat(filePath);
  const stamp = `${stat.size}:${stat.mtimeMs}`;
  const cached = probeCache.get(filePath);
  if (cached?.stamp === stamp) return cached.format;

  const { stdout } = await execFileAsync(ffprobePath(), [
    '-v', 'error', '-show_streams', '-show_format', '-of', 'json', filePath,
  ], { timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
  const data = JSON.parse(stdout);
  const v = (data.streams || []).find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const a = (data.streams || []).find((s) => s.codec_type === 'audio');
  if (!v) throw new Error('File tidak berisi gambar video.');

  const format = {
    codec: v.codec_name,
    width: v.width,
    height: v.height,
    rotation: Math.abs(Number((v.side_data_list || []).find((d) => d.rotation !== undefined)?.rotation || 0)) % 360,
    fps: parseRate(v.avg_frame_rate) || parseRate(v.r_frame_rate),
    timeBase: v.time_base,
    pixFmt: v.pix_fmt,
    audio: a ? { codec: a.codec_name, profile: a.profile || '', sampleRate: Number(a.sample_rate), channels: a.channels, timeBase: a.time_base } : null,
    duration: Number(data.format?.duration) || Number(v.duration) || 0,
  };
  format.signature = signatureOf(format);
  probeCache.set(filePath, { stamp, format });
  return format;
}

/** Format yang diterima YouTube/Facebook dan bisa ditiru persis oleh encoder kita. */
function canBeReference(f) {
  return f.codec === 'h264' && f.pixFmt === 'yuv420p' && f.rotation === 0
    && f.width % 2 === 0 && f.height % 2 === 0 && /^1\/\d+$/.test(f.timeBase)
    && f.audio?.codec === 'aac' && f.audio.profile === 'LC' && f.audio.timeBase === `1/${f.audio.sampleRate}`
    && f.audio.channels <= 2;
}

/** Bila tidak ada video yang layak jadi acuan, pakai format umum seukuran video pertama. */
function defaultReference(first) {
  const sideways = first.rotation % 180 === 90;
  const w = sideways ? first.height : first.width;
  const h = sideways ? first.width : first.height;
  const shrink = Math.min(1, 1920 / Math.max(w, h));
  const even = (n) => Math.max(2, Math.round((n * shrink) / 2) * 2);
  const fpsRate = standardFps(first.fps);
  const format = {
    codec: 'h264', width: even(w), height: even(h), rotation: 0,
    fps: parseRate(fpsRate), timeBase: '1/90000', pixFmt: 'yuv420p',
    audio: { codec: 'aac', profile: 'LC', sampleRate: 44100, channels: 2, timeBase: '1/44100' },
  };
  return { ...format, signature: signatureOf(format) };
}

/** Kelompok format terbanyak menang; bila seri, yang lebih dulu di urutan user. */
function chooseReference(formats) {
  if (formats.length === 0) return null;
  if (formats.every((f) => f.signature === formats[0].signature)) return formats[0];
  const groups = new Map();
  for (const f of formats.filter(canBeReference)) {
    const group = groups.get(f.signature) || { format: f, count: 0 };
    group.count += 1;
    groups.set(f.signature, group);
  }
  let best = null;
  for (const group of groups.values()) if (!best || group.count > best.count) best = group;
  return best ? best.format : defaultReference(formats[0]);
}

// ── Salinan seragam (video_variants) ─────────────────────────────────────────

function variantPath(row) {
  return path.join(VARIANT_DIR, row.file_name);
}

function findVariant(assetId, signature) {
  return db.prepare('SELECT * FROM video_variants WHERE asset_id = ? AND signature = ?').get(assetId, signature) || null;
}

function isVariantReady(variant) {
  return variant?.status === 'Selesai' && fs.existsSync(variantPath(variant));
}

/**
 * Periksa daftar video sesuai urutan user.
 * status item: ready | needs | queued | processing | failed | broken
 */
async function inspect(assetIds) {
  const ids = [...new Set(idList(assetIds))];
  const items = new Array(ids.length);
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const i = next++;
      const asset = db.prepare("SELECT id, name, path FROM assets WHERE id = ? AND type = 'Video'").get(ids[i]);
      const item = { id: ids[i], name: asset?.name || `Video #${ids[i]}`, path: asset?.path || null, format: null, error: null };
      try {
        if (!asset?.path) throw new Error('Video sudah tidak ada di Pustaka Aset.');
        item.format = await probeFormat(asset.path);
      } catch (error) {
        if (error.code === 'ENOENT' && error.syscall?.startsWith('spawn')) {
          throw Object.assign(new Error('ffprobe tidak ditemukan di server. Pasang paket ffmpeg lengkap atau isi FFPROBE_PATH.'), { status: 500, ffprobeMissing: true });
        }
        item.error = error.code === 'ENOENT' ? 'File video tidak ditemukan di disk.' : asset?.path ? 'File video tidak bisa dibaca.' : error.message;
      }
      items[i] = item;
    }
  };
  await Promise.all(Array.from({ length: PROBE_CONCURRENCY }, worker));

  const reference = chooseReference(items.filter((i) => i.format).map((i) => i.format));
  for (const item of items) {
    if (!item.format) { item.status = 'broken'; continue; }
    if (item.format.signature === reference.signature) { item.status = 'ready'; continue; }
    const variant = findVariant(item.id, reference.signature);
    item.progress = variant?.progress ?? 0;
    if (isVariantReady(variant)) {
      item.status = 'ready';
      item.path = variantPath(variant);
      item.isVariant = true;
    } else if (variant?.status === 'Menunggu') item.status = 'queued';
    else if (variant?.status === 'Memproses') item.status = 'processing';
    else if (variant?.status === 'Gagal') { item.status = 'failed'; item.error = variant.error_message; }
    else item.status = 'needs';
  }
  return { reference, items };
}

function describeFormat(f) {
  if (!f) return '';
  const fps = Number(f.fps.toFixed(2));
  return `${f.width}x${f.height}, ${fps} FPS${f.audio ? '' : ', tanpa audio'}`;
}

/** Ringkasan untuk form kampanye. */
export async function checkPlaylist(assetIds) {
  const { reference, items } = await inspect(assetIds);
  return {
    target: describeFormat(reference),
    items: items.map((i) => ({ id: i.id, name: i.name, status: i.status, progress: i.progress ?? 0, error: i.error, format: describeFormat(i.format) })),
  };
}

// ── Antrean penyamaan format: satu per satu agar VPS kecil tidak kewalahan ────

const queue = []; // { variantId, reference }
let current = null; // { variantId, child }

/** Masukkan semua video yang belum seragam ke antrean. */
export async function preparePlaylist(assetIds) {
  const { reference, items } = await inspect(assetIds);
  const todo = items.filter((i) => i.status === 'needs' || i.status === 'failed');
  for (const item of todo) {
    db.prepare(`
      INSERT INTO video_variants (asset_id, signature, file_name, status, progress)
      VALUES (?, ?, ?, 'Menunggu', 0)
      ON CONFLICT(asset_id, signature) DO UPDATE SET
        status = 'Menunggu', progress = 0, error_message = NULL, updated_at = CURRENT_TIMESTAMP
    `).run(item.id, reference.signature, `${item.id}-${Date.now()}.mp4`);
    queue.push({ variantId: findVariant(item.id, reference.signature).id, reference });
  }
  if (todo.length > 0) {
    logEvent('INFO', 'Playlist', `${todo.length} video masuk antrean penyamaan format ke ${describeFormat(reference)}.`);
    runQueue();
  }
  return checkPlaylist(assetIds);
}

async function runQueue() {
  if (current) return;
  while (queue.length > 0) {
    const job = queue.shift();
    current = { variantId: job.variantId, child: null };
    const row = db.prepare(`
      SELECT v.*, a.path AS source_path, a.name AS asset_name
      FROM video_variants v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?
    `).get(job.variantId);
    if (!row) continue; // aset dihapus saat menunggu
    try {
      await convert(row, job.reference);
      logEvent('INFO', 'Playlist', `Format "${row.asset_name}" selesai disamakan.`);
    } catch (error) {
      db.prepare("UPDATE video_variants SET status = 'Gagal', error_message = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(error.message, row.id);
      logEvent('ERROR', 'Playlist', `Gagal menyamakan format "${row.asset_name}": ${error.message}`);
    }
  }
  current = null;
}

function videoKbps({ width, height, fps }) {
  const side = Math.min(width, height);
  const base = side <= 480 ? 1500 : side <= 720 ? 3000 : side <= 1080 ? 4500 : side <= 1440 ? 9000 : 18000;
  return fps > 40 ? Math.round(base * 1.5) : base;
}

async function convert(row, ref) {
  const source = await probeFormat(row.source_path);
  if (!source.duration) throw new Error('Durasi video tidak terbaca.');
  fs.mkdirSync(VARIANT_DIR, { recursive: true });

  const kbps = videoKbps(ref);
  const needed = ((kbps * 1.1 + 128) * 1000 / 8) * source.duration;
  const disk = await fs.promises.statfs(VARIANT_DIR);
  if (disk.bavail * disk.bsize < needed + MIN_FREE_BYTES) {
    throw new Error(`Ruang disk tidak cukup. Butuh sekitar ${(needed / 1024 ** 3).toFixed(1)} GB ditambah cadangan 1 GB.`);
  }

  const finalPath = variantPath(row);
  const tempPath = `${finalPath}.tmp`;
  const fpsRate = standardFps(ref.fps);
  const audioIndex = source.audio ? 0 : 1;
  const args = ['-hide_banner', '-nostdin', '-y', '-i', row.source_path];
  // Video tanpa suara diberi audio hening: susunan stream harus sama di seluruh playlist
  if (ref.audio && !source.audio) {
    args.push('-f', 'lavfi', '-i', `anullsrc=r=${ref.audio.sampleRate}:cl=${ref.audio.channels === 1 ? 'mono' : 'stereo'}`);
  }
  args.push(
    '-t', String(source.duration),
    '-map', '0:v:0',
    '-vf', `scale=${ref.width}:${ref.height}:force_original_aspect_ratio=decrease,pad=${ref.width}:${ref.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fpsRate}`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    '-b:v', `${kbps}k`, '-maxrate', `${Math.round(kbps * 1.1)}k`, '-bufsize', `${kbps * 2}k`,
    '-g', String(Math.round(parseRate(fpsRate) * 2)),
    '-video_track_timescale', ref.timeBase.split('/')[1],
    '-map', `${audioIndex}:a:0`,
    '-c:a', 'aac', '-b:a', '128k', '-ar', String(ref.audio.sampleRate), '-ac', String(ref.audio.channels),
    '-map_metadata', '-1', '-f', 'mp4', tempPath,
  );

  try {
    db.prepare("UPDATE video_variants SET status = 'Memproses', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(row.id);
    await runFfmpeg(args, (seconds) => {
      const progress = Math.min(99, Math.floor((seconds / source.duration) * 100));
      db.prepare('UPDATE video_variants SET progress = ? WHERE id = ? AND progress <> ?').run(progress, row.id, progress);
    });
    const result = await probeFormat(tempPath);
    probeCache.delete(tempPath);
    if (result.signature !== ref.signature) throw new Error('Hasil konversi tidak sama dengan format acuan.');
    // Aset bisa saja dihapus selama konversi berjalan
    if (!db.prepare('SELECT id FROM video_variants WHERE id = ?').get(row.id)) throw new Error('Video sudah dihapus.');
    fs.renameSync(tempPath, finalPath);
    db.prepare("UPDATE video_variants SET status = 'Selesai', progress = 100, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(row.id);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

function runFfmpeg(args, onTime) {
  return new Promise((resolve, reject) => {
    const child = spawn(config.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    if (current) current.child = child;
    // Prioritas rendah supaya live yang sedang berjalan tidak tersendat
    try { if (child.pid) os.setPriority(child.pid, 15); } catch { /* tidak didukung */ }
    let tail = '';
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      tail = (tail + text).slice(-600);
      const time = text.match(/time=(\d+):(\d+):(\d+)/);
      if (time) onTime(Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]));
    });
    child.on('error', (err) => reject(new Error(`FFmpeg tidak bisa dijalankan (${err.code || err.message}).`)));
    child.on('close', (code) => {
      if (code === 0) return resolve();
      const reason = tail.trim().split(/[\r\n]+/).pop() || '';
      reject(new Error(`FFmpeg berhenti dengan kode ${code}. ${reason}`.slice(0, 300)));
    });
  });
}

/** Hapus salinan seragam milik aset yang dihapus. */
export function removeVariants(assetId) {
  const rows = db.prepare('SELECT * FROM video_variants WHERE asset_id = ?').all(assetId);
  db.prepare('DELETE FROM video_variants WHERE asset_id = ?').run(assetId);
  for (const row of rows) {
    if (current?.variantId === row.id) current.child?.kill('SIGKILL');
    fs.rmSync(variantPath(row), { force: true });
  }
}

/** Dipanggil saat server start/stop: konversi yang terputus tidak akan selesai sendiri. */
export function resetInterruptedVariants() {
  db.prepare("UPDATE video_variants SET status = 'Gagal', error_message = 'Terhenti karena server restart', updated_at = CURRENT_TIMESTAMP WHERE status IN ('Memproses', 'Menunggu')").run();
  if (!fs.existsSync(VARIANT_DIR)) return;
  for (const name of fs.readdirSync(VARIANT_DIR)) {
    // Sisa konversi yang terputus dan folder kerja live dari proses sebelumnya
    if (name.endsWith('.tmp') || name.startsWith('live-')) fs.rmSync(path.join(VARIANT_DIR, name), { recursive: true, force: true });
  }
}

export function stopConversions() {
  queue.length = 0;
  current?.child?.kill('SIGKILL');
}

// ── Memulai live ─────────────────────────────────────────────────────────────

function shuffled(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Banyak putaran acak; video yang sama tidak diputar dua kali berturut-turut antar putaran. */
export function shuffleRounds(items, minEntries = SHUFFLE_MIN_ENTRIES) {
  if (items.length < 2) return [...items];
  const out = [];
  while (out.length < minEntries) {
    const round = shuffled(items);
    if (out.length > 0 && round[0] === out[out.length - 1]) round.push(round.shift());
    out.push(...round);
  }
  return out;
}

/**
 * Tentukan video untuk satu live dari konfigurasi kampanye.
 * Mengembalikan { video, playlist, skipped }; playlist null berarti satu video diulang.
 */
export async function resolveCampaignVideos(cfg = {}, campaignName = '') {
  const ids = [...new Set(idList(cfg.videoAssetIds))];
  if (!['sequential', 'shuffle'].includes(cfg.videoPlayMode) || ids.length < 2) {
    return { video: pickCampaignVideo(cfg), playlist: null, skipped: [] };
  }

  let items;
  try {
    ({ items } = await inspect(ids));
  } catch (error) {
    if (!error.ffprobeMissing) throw error;
    // Jadwal live tidak boleh gagal total hanya karena ffprobe tidak terpasang
    logEvent('ERROR', 'Playlist', `${error.message} Live memakai satu video saja.`);
    return { video: pickCampaignVideo(cfg), playlist: null, skipped: [] };
  }

  let usable = items.filter((i) => i.status === 'ready');
  // Tidak ada yang siap (semua butuh salinan): tetap live dengan video pertama yang terbaca
  if (usable.length === 0) usable = items.filter((i) => i.format).slice(0, 1);
  if (usable.length === 0) {
    throw Object.assign(new Error('Semua video di playlist kampanye ini tidak ditemukan atau tidak bisa dibaca. Pilih ulang video lalu simpan kampanye.'), { status: 400 });
  }

  const skipped = items.filter((i) => !usable.includes(i)).map((i) => ({ id: i.id, name: i.name, reason: i.status === 'broken' ? i.error : 'Format belum disamakan.' }));
  if (skipped.length > 0) {
    const message = `${skipped.length} video dilewati dari playlist: ${skipped.map((s) => `${s.name} (${s.reason})`).join(', ')}`;
    logEvent('WARN', 'Playlist', `${campaignName ? `Kampanye "${campaignName}": ` : ''}${message}`);
    createNotification('playlist_skipped', 'Sebagian video dilewati', `${campaignName ? `Campaign "${campaignName}": ` : ''}${message}`, { campaignName, skipped });
  }

  const entries = usable.map((i) => ({ id: i.id, name: i.name, path: i.path, isVariant: Boolean(i.isVariant), duration: i.format.duration }));
  const ordered = cfg.videoPlayMode === 'shuffle' ? shuffleRounds(entries) : entries;
  const first = ordered[0];
  return {
    video: { id: first.id, name: first.name, path: first.path },
    playlist: entries.length > 1 ? { entries: ordered, count: entries.length, mode: cfg.videoPlayMode } : null,
    skipped,
  };
}

/** Ringkasan playlist untuk respons API. */
export function playlistSummary({ playlist, skipped }) {
  return { playlist: playlist ? { count: playlist.count, mode: playlist.mode } : null, skippedVideos: skipped };
}

/** Video yang sedang tayang setelah `seconds` detik sejak entri pertama. */
export function entryIndexAt(entries, seconds) {
  const total = entries.reduce((sum, e) => sum + e.duration, 0);
  if (!(total > 0) || !(seconds > 0)) return 0;
  let left = seconds % total;
  for (let i = 0; i < entries.length; i++) {
    if (left < entries[i].duration) return i;
    left -= entries[i].duration;
  }
  return 0;
}

/**
 * Siapkan folder kerja live berisi hard link ke setiap video. Link membuat siaran tidak
 * terganggu bila aset diganti nama atau dihapus dari Pustaka Aset saat live berjalan.
 */
export function openPlaylist(playlist) {
  fs.mkdirSync(VARIANT_DIR, { recursive: true });
  const dir = fs.mkdtempSync(path.join(VARIANT_DIR, 'live-'));
  const links = new Map();
  for (const { id, path: source } of playlist.entries) {
    if (links.has(id)) continue;
    const link = path.join(dir, `${id}${path.extname(source)}`);
    try {
      fs.linkSync(source, link);
      links.set(id, link);
    } catch {
      links.set(id, source); // filesystem tanpa hard link: pakai file aslinya
    }
  }
  return {
    ...playlist,
    entries: playlist.entries.map((e) => ({ ...e, path: links.get(e.id) })),
    dir,
    listPath: path.join(dir, 'daftar.txt'),
  };
}

/** Tulis daftar untuk concat demuxer, dimulai dari video yang tayang pada detik `playedSeconds`. */
export function writePlaylistFile(playlist, playedSeconds = 0) {
  const start = entryIndexAt(playlist.entries, playedSeconds);
  playlist.entries = [...playlist.entries.slice(start), ...playlist.entries.slice(0, start)].filter((e) => fs.existsSync(e.path));
  if (playlist.entries.length === 0) throw new Error('Semua video di playlist sudah tidak ada di disk.');
  const lines = playlist.entries.map((e) => `file '${e.path.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
  fs.writeFileSync(playlist.listPath, `ffconcat version 1.0\n${lines.join('\n')}\n`);
}

export function closePlaylist(playlist) {
  if (playlist?.dir) fs.rmSync(playlist.dir, { recursive: true, force: true });
}
