import path from 'node:path';
import { db } from '../db/database.js';

function httpError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

export function idList(value) {
  return Array.isArray(value) ? value.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
}

function pickRandom(list) {
  return list[Math.floor(Math.random() * list.length)];
}

/**
 * Pilih video untuk kampanye HANYA dari video yang dipilih user.
 * Tidak ada fallback ke video acak dari seluruh pustaka: lebih baik gagal dengan pesan jelas
 * daripada menayangkan video yang tidak dimaksud.
 */
export function pickCampaignVideo(cfg = {}) {
  const ids = idList(cfg.videoAssetIds);
  if (ids.length > 0) {
    const pl = ids.map(() => '?').join(', ');
    const candidates = db.prepare(`SELECT * FROM assets WHERE id IN (${pl}) AND type = 'Video'`).all(...ids);
    if (candidates.length === 0) {
      throw httpError('Video yang dipilih di kampanye ini sudah tidak ada di Pustaka Aset. Pilih ulang video lalu simpan kampanye.');
    }
    const chosen = pickRandom(candidates);
    if (!chosen.path) throw httpError(`Path file tidak ditemukan untuk: ${chosen.name}`);
    return chosen;
  }
  if (cfg.inputPath) {
    return { id: null, name: path.basename(String(cfg.inputPath)), path: String(cfg.inputPath) };
  }
  throw httpError('Belum ada video yang dipilih untuk kampanye ini. Pilih video di bagian Aset Visual lalu simpan kampanye.');
}

/** Pilih thumbnail dari yang dipilih user (opsional, boleh null). */
export function pickCampaignThumbnail(cfg = {}) {
  const ids = idList(cfg.thumbnailAssetIds);
  if (ids.length === 0) return null;
  const pl = ids.map(() => '?').join(', ');
  const thumbs = db.prepare(`SELECT * FROM assets WHERE id IN (${pl}) AND type IN ('Thumbnail', 'Images')`).all(...ids);
  return thumbs.length > 0 ? pickRandom(thumbs) : null;
}

/** Pilih judul acak dari daftar judul (satu per baris). */
export function pickCampaignTitle(rawTitles, fallback) {
  const titles = String(rawTitles || '').split('\n').map((t) => t.trim()).filter(Boolean);
  return titles.length > 0 ? pickRandom(titles) : fallback;
}

/** Apakah kampanye ini sudah punya stream yang aktif/sedang reconnect. */
export function hasActiveStream(campaignId) {
  return db.prepare("SELECT COUNT(*) AS n FROM streams WHERE campaign_id = ? AND status IN ('Starting','Online','Reconnecting','Stopping')").get(campaignId).n > 0;
}
