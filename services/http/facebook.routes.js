/**
 * Facebook Pages & Live Routes — /api/facebook
 */

import { Router } from 'express';
import { db, logEvent } from '../../db/database.js';
import { requireAuth } from '../../middleware/auth.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { validateFacebookPageToken } from '../facebookLiveService.js';

export const facebookRouter = Router();
facebookRouter.use(requireAuth);

// ── GET /api/facebook/pages — Daftar Halaman Facebook yang tersambung ─────────
facebookRouter.get('/pages', asyncHandler(async (req, res) => {
  const pages = db.prepare('SELECT id, page_id, name, avatar, is_default, created_at FROM facebook_pages ORDER BY is_default DESC, name ASC').all();
  res.json({
    pages: pages.map(p => ({
      ...p,
      is_default: Boolean(p.is_default)
    }))
  });
}));

// ── POST /api/facebook/pages — Sambungkan Halaman Facebook baru ───────────────
facebookRouter.post('/pages', asyncHandler(async (req, res) => {
  const pageId = String(req.body.pageId || '').trim();
  const pageAccessToken = String(req.body.pageAccessToken || '').trim();

  if (!pageId || !pageAccessToken) {
    return res.status(400).json({ error: 'Page ID dan Page Access Token wajib diisi.' });
  }

  // Validasi ke Facebook Graph API
  const pageInfo = await validateFacebookPageToken(pageId, pageAccessToken);

  // Simpan atau update ke database
  const count = db.prepare('SELECT COUNT(*) as count FROM facebook_pages').get().count;
  const isDefault = count === 0 ? 1 : 0; // Jika pertama kali, jadikan default

  db.prepare(`
    INSERT INTO facebook_pages (page_id, name, access_token, avatar, is_default, updated_at)
    VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(page_id) DO UPDATE SET
      name = excluded.name,
      access_token = excluded.access_token,
      avatar = excluded.avatar,
      updated_at = CURRENT_TIMESTAMP
  `).run(pageInfo.id, pageInfo.name, pageAccessToken, pageInfo.avatar, isDefault);

  logEvent('INFO', 'Facebook Live', `Halaman Facebook "${pageInfo.name}" (${pageInfo.id}) berhasil disambungkan.`);

  res.status(201).json({
    ok: true,
    message: `Halaman Facebook "${pageInfo.name}" berhasil disambungkan!`,
    page: {
      id: pageInfo.id,
      name: pageInfo.name,
      avatar: pageInfo.avatar,
    }
  });
}));

// ── POST /api/facebook/test-token — Uji Page Access Token ─────────────────────
facebookRouter.post('/test-token', asyncHandler(async (req, res) => {
  const pageId = String(req.body.pageId || '').trim();
  const pageAccessToken = String(req.body.pageAccessToken || '').trim();

  if (!pageId || !pageAccessToken) {
    return res.status(400).json({ error: 'Page ID dan Page Access Token wajib diisi.' });
  }

  const pageInfo = await validateFacebookPageToken(pageId, pageAccessToken);
  res.json({
    ok: true,
    message: 'Token valid dan berhasil terhubung ke Facebook!',
    page: pageInfo
  });
}));

// ── POST /api/facebook/pages/:id/default — Jadikan halaman default ────────────
facebookRouter.post('/pages/:id/default', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  db.prepare('UPDATE facebook_pages SET is_default = 0').run();
  db.prepare('UPDATE facebook_pages SET is_default = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(id);
  res.json({ ok: true, message: 'Halaman default berhasil diperbarui.' });
}));

// ── DELETE /api/facebook/pages/:id — Hapus koneksi Halaman Facebook ───────────
facebookRouter.delete('/pages/:id', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const page = db.prepare('SELECT name FROM facebook_pages WHERE id = ?').get(id);
  if (!page) {
    return res.status(404).json({ error: 'Halaman Facebook tidak ditemukan.' });
  }

  db.prepare('DELETE FROM facebook_pages WHERE id = ?').run(id);
  logEvent('INFO', 'Facebook Live', `Koneksi Halaman Facebook "${page.name}" dihapus.`);
  res.json({ ok: true, message: `Halaman "${page.name}" berhasil dihapus.` });
}));
