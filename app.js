import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import { config } from './utils/config.js';
import { db, initDatabase, logEvent } from './db/database.js';
import { authRouter } from './services/http/auth.routes.js';
import { assetsRouter } from './services/http/assets.routes.js';
import { playlistsRouter } from './services/http/playlists.routes.js';
import { campaignsRouter } from './services/http/campaigns.routes.js';
import { streamsRouter } from './services/http/streams.routes.js';
import { youtubeRouter } from './services/http/youtube.routes.js';
import { monitorRouter } from './services/http/monitor.routes.js';
import { schedulerRouter } from './services/http/scheduler.routes.js';
import { settingsRouter } from './services/http/settings.routes.js';
import { analyticsRouter } from './services/http/analytics.routes.js';
import { productionRouter } from './services/http/production.routes.js';
import { healthRouter } from './services/http/health.routes.js';
import { backupRouter } from './services/http/backup.routes.js';
import { templatesRouter } from './services/http/templates.routes.js';
import { notificationsRouter } from './services/http/notifications.routes.js';
import { webhooksRouter } from './services/http/webhooks.routes.js';
import { apikeysRouter } from './services/http/apikeys.routes.js';
import { facebookRouter } from './services/http/facebook.routes.js';
import { loadScheduledCampaigns, setupAutoCleanup } from './services/scheduler.js';
import { errorHandler, notFound } from './middleware/errorHandler.js';

// Simple in-memory rate limiter untuk endpoint login (tanpa dependensi eksternal)
const loginAttempts = new Map();
function loginRateLimiter(req, res, next) {
  const ip = req.ip || req.connection.remoteAddress || 'unknown';
  const now = Date.now();
  const windowMs = 15 * 60 * 1000; // 15 menit
  const maxAttempts = 20;
  const entry = loginAttempts.get(ip) || { count: 0, resetAt: now + windowMs };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + windowMs;
  }
  entry.count++;
  loginAttempts.set(ip, entry);
  if (entry.count > maxAttempts) {
    return res.status(429).json({ error: 'Terlalu banyak percobaan login. Coba lagi dalam 15 menit.' });
  }
  next();
}
// Bersihkan entry lama setiap 30 menit agar tidak memory leak
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of loginAttempts.entries()) {
    if (now > entry.resetAt) loginAttempts.delete(ip);
  }
}, 30 * 60 * 1000);

initDatabase();
try {
  // Kill orphaned FFmpeg processes to prevent zombie streams
  const activeStreams = db.prepare(`SELECT id, pid FROM streams WHERE status IN ('Online', 'Starting')`).all();
  for (const stream of activeStreams) {
    if (stream.pid) {
      try {
        process.kill(stream.pid, 'SIGTERM');
        logEvent('INFO', 'Server', `Menghentikan stream yatim (orphan) PID ${stream.pid} saat startup.`);
      } catch (e) {
        // Process might already be dead
      }
    }
  }

  const result = db.prepare(`UPDATE streams SET status = 'Error', stopped_at = CURRENT_TIMESTAMP WHERE status IN ('Online', 'Starting')`).run();
  
  // Restore campaign statuses so scheduled campaigns survive restarts
  const campResult = db.prepare(`UPDATE campaigns SET status = 'Scheduled' WHERE recurring_enabled = 1 AND recurring_type != 'once' AND status NOT IN ('Paused', 'Completed')`).run();
  
  if (result.changes > 0 || campResult.changes > 0) {
    logEvent('INFO', 'Server', `Memperbaiki ${result.changes} stream yatim dan merestore ${campResult.changes} kampanye ke status Scheduled saat startup.`);
  }
} catch (e) {
  console.error("Gagal membersihkan orphan streams:", e);
}
fs.mkdirSync(config.uploadDir, { recursive: true });

const app = express();

app.use(cors({ origin: config.clientOrigin, credentials: true }));
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true }));
app.use('/uploads', express.static(config.uploadDir));
app.use('/public', express.static(path.resolve(process.cwd(), 'public')));

app.use('/api/auth/login', loginRateLimiter);
app.use('/api/auth', authRouter);
app.use('/api/assets', assetsRouter);
app.use('/api/playlists', playlistsRouter);
app.use('/api/campaigns', campaignsRouter);
app.use('/api/streams', streamsRouter);
app.use('/api/youtube', youtubeRouter);
app.use('/api/monitor', monitorRouter);
app.use('/api/scheduler', schedulerRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/analytics', analyticsRouter);
app.use('/api/production', productionRouter);
app.use('/api/health', healthRouter);
app.use('/api/backup', backupRouter);
app.use('/api/templates', templatesRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/webhooks', webhooksRouter);
app.use('/api/apikeys', apikeysRouter);
app.use('/api/facebook', facebookRouter);

const frontendDir = path.resolve(process.cwd(), 'public/frontend');
if (fs.existsSync(path.join(frontendDir, 'index.html'))) {
  app.use(express.static(frontendDir));
  app.get('/{*splat}', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.sendFile(path.join(frontendDir, 'index.html'));
  });
}

app.use(notFound);
app.use(errorHandler);

const server = app.listen(config.port, () => {
  const scheduled = loadScheduledCampaigns();
  setupAutoCleanup();
  logEvent('SERVER', 'Server', `Vaimoz LivePilot backend online pada port ${config.port}`);
  console.log(`Vaimoz LivePilot backend: http://localhost:${config.port}`);
  if (scheduled.length) console.log(`Loaded ${scheduled.length} scheduled campaign(s).`);
});

// Graceful shutdown — hentikan semua FFmpeg process saat Docker stop (SIGTERM)
async function gracefulShutdown(signal) {
  logEvent('INFO', 'Server', `Menerima signal ${signal}. Memulai graceful shutdown...`);
  console.log(`[Shutdown] Menerima ${signal}, menutup server...`);

  // Stop semua stream aktif
  try {
    const { listRunningStreams, stopFfmpegStream } = await import('./services/ffmpegRunner.js');
    const running = listRunningStreams();
    for (const s of running) {
      stopFfmpegStream(s.streamId);
      logEvent('INFO', 'Server', `Menghentikan stream #${s.streamId} (PID ${s.pid}) saat shutdown.`);
    }
  } catch (e) {
    console.error('[Shutdown] Gagal menghentikan stream:', e.message);
  }

  // Tutup HTTP server
  server.close(() => {
    logEvent('INFO', 'Server', 'HTTP server ditutup. Goodbye!');
    console.log('[Shutdown] HTTP server ditutup. Selesai.');
    process.exit(0);
  });

  // Force exit setelah 10 detik jika server tidak mau tutup
  setTimeout(() => {
    console.error('[Shutdown] Force exit setelah timeout 10 detik.');
    process.exit(1);
  }, 10_000);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));
