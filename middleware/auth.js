import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../utils/config.js';
import { db } from '../db/database.js';

export function signToken(user) {
  return jwt.sign(
    { id: user.id, username: user.username, displayName: user.display_name || user.displayName },
    config.jwtSecret,
    { expiresIn: '7d', algorithm: 'HS256' }
  );
}

// Route yang tidak boleh diakses memakai API key (manajemen akun & kunci itu sendiri).
const API_KEY_FORBIDDEN_PREFIXES = ['/api/apikeys', '/api/auth', '/api/settings', '/api/backup'];
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function authenticateApiKey(req, res, next, apiKey) {
  const hash = crypto.createHash('sha256').update(String(apiKey)).digest('hex');
  let keyRow;
  try {
    keyRow = db.prepare('SELECT * FROM api_keys WHERE key_hash = ? AND is_active = 1').get(hash);
  } catch {
    keyRow = null;
  }
  if (!keyRow) return res.status(401).json({ error: 'API key tidak valid.' });
  if (keyRow.expires_at && new Date(keyRow.expires_at) < new Date()) {
    return res.status(401).json({ error: 'API key sudah kedaluwarsa.' });
  }

  const fullPath = `${req.baseUrl || ''}${req.path || ''}`;
  if (API_KEY_FORBIDDEN_PREFIXES.some((p) => fullPath.startsWith(p))) {
    return res.status(403).json({ error: 'Endpoint ini tidak bisa diakses dengan API key.' });
  }

  let permissions = ['read'];
  try { permissions = JSON.parse(keyRow.permissions_json); } catch { /* default read */ }
  const needed = READ_METHODS.has(req.method) ? 'read' : 'write';
  if (!Array.isArray(permissions) || !permissions.includes(needed)) {
    return res.status(403).json({ error: `API key tidak punya izin "${needed}".` });
  }

  try {
    db.prepare('UPDATE api_keys SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?').run(keyRow.id);
  } catch { /* abaikan */ }

  const owner = db.prepare('SELECT id, username, display_name FROM users ORDER BY id ASC LIMIT 1').get();
  if (!owner) return res.status(401).json({ error: 'User tidak valid.' });
  req.user = owner;
  req.apiKey = keyRow;
  return next();
}

/**
 * Autentikasi: JWT (header Authorization: Bearer) atau API key (header X-Api-Key).
 * API key lewat query string sengaja tidak didukung agar tidak tercatat di log akses.
 */
export function requireAuth(req, res, next) {
  const apiKey = req.headers['x-api-key'];
  if (apiKey) return authenticateApiKey(req, res, next, apiKey);

  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'Token tidak ditemukan.' });

  try {
    const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    const user = db.prepare('SELECT id, username, display_name, password_changed_at FROM users WHERE id = ?').get(payload.id);
    if (!user) return res.status(401).json({ error: 'User tidak valid.' });

    // Token yang terbit sebelum password diganti tidak berlaku lagi
    if (user.password_changed_at && payload.iat && payload.iat * 1000 < Number(user.password_changed_at) - 1000) {
      return res.status(401).json({ error: 'Sesi berakhir karena password telah diganti. Silakan login lagi.' });
    }

    req.user = { id: user.id, username: user.username, display_name: user.display_name };

    const msLeft = payload.exp * 1000 - Date.now();
    const hoursLeft = msLeft / (1000 * 60 * 60);
    if (hoursLeft < 24) {
      res.setHeader('X-Token-Expiring-Soon', 'true');
      res.setHeader('X-Token-Expires-In-Hours', Math.max(0, Math.floor(hoursLeft)).toString());
    }

    next();
  } catch {
    return res.status(401).json({ error: 'Token tidak valid atau sudah expired.' });
  }
}
