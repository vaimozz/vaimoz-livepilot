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
import { resetInterruptedVariants, stopConversions } from './services/videoPlaylist.js';
import { suspendAllStreams } from './services/ffmpegRunner.js';
import { resumeInterruptedStreams, takeInterruptedStreams } from './services/streamRecovery.js';
import { getOperations } from './services/operationsConfig.js';
import { startStreamGuard } from './services/streamGuard.js';
import { applyReportSchedule } from './services/dailyReport.js';
import { applyTelegramControl, stopTelegramControl } from './services/telegramControl.js';
import { errorHandler, notFound } from './middleware/errorHandler.js';
import { spawnSync } from 'node:child_process';

function verifyFfmpegBinary() {
  const check = spawnSync(config.ffmpegPath, ['-version'], { stdio: 'ignore' });
  if (check.error || check.status !== 0) {
    const msg = `FFmpeg tidak bisa dijalankan dari "${config.ffmpegPath}" (${check.error?.code || `exit ${check.status}`}). Live streaming akan gagal sampai FFMPEG_PATH diperbaiki.`;
    console.error(`[FFmpeg] ${msg}`);
    logEvent('ERROR', 'Server', msg);
  }
}

initDatabase();
function isFfmpegProcess(pid) {
  // Setelah reboot PID bisa dipakai proses lain: pastikan benar-benar ffmpeg sebelum dibunuh.
  try {
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    return cmdline.split('\0')[0].toLowerCase().includes('ffmpeg');
  } catch {
    return false; // non-Linux atau proses sudah tidak ada
  }
}

let interruptedStreams = [];
try {
  interruptedStreams = takeInterruptedStreams();
  const activeStreams = db.prepare(`SELECT id, pid FROM streams WHERE status IN ('Online', 'Starting', 'Reconnecting', 'Stopping')`).all();
  for (const stream of activeStreams) {
    if (stream.pid && isFfmpegProcess(stream.pid)) {
      try {
        process.kill(stream.pid, 'SIGTERM');
        logEvent('INFO', 'Server', `Menghentikan stream yatim (orphan) PID ${stream.pid} saat startup.`);
      } catch { /* proses sudah mati */ }
    }
  }

  const result = db.prepare(`UPDATE streams SET status = 'Error', stopped_at = ? WHERE status IN ('Online', 'Starting', 'Reconnecting', 'Stopping')`).run(new Date().toISOString());

  // Hanya kampanye berulang yang sedang LIVE saat server mati yang dikembalikan ke jadwal.
  // Kampanye yang sengaja di-unschedule (Draft) tidak boleh hidup lagi setelah restart.
  const campResult = db.prepare(`UPDATE campaigns SET status = 'Scheduled' WHERE status = 'Aktif' AND recurring_enabled = 1 AND recurring_type != 'once'`).run();
  const campDraft = db.prepare(`UPDATE campaigns SET status = 'Draft' WHERE status = 'Aktif'`).run();

  // Job produksi yang terputus karena restart tidak akan pernah selesai
  db.prepare(`UPDATE production_jobs SET status = 'Gagal', error_message = 'Terhenti karena server restart', updated_at = CURRENT_TIMESTAMP WHERE status IN ('Memproses', 'Menunggu')`).run();

  resetInterruptedVariants();

  if (result.changes > 0 || campResult.changes > 0 || campDraft.changes > 0) {
    logEvent('INFO', 'Server', `Memperbaiki ${result.changes} stream yatim, merestore ${campResult.changes} kampanye ke Scheduled dan ${campDraft.changes} ke Draft saat startup.`);
  }
} catch (e) {
  console.error("Gagal membersihkan orphan streams:", e);
}
fs.mkdirSync(config.uploadDir, { recursive: true });

const app = express();

// Aplikasi berjalan di belakang Nginx: pakai IP klien asli dari X-Forwarded-For (1 hop).
app.set('trust proxy', 1);

app.use(cors({ origin: config.clientOrigin, credentials: true }));
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true }));

// File upload dilayani dari origin yang sama dengan dashboard. Hanya tipe media yang boleh
// tampil inline; semua tipe lain dipaksa download agar tidak bisa dipakai untuk XSS.
const INLINE_MEDIA_EXT = new Set([
  '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm', '.m4v', '.ts',
  '.mp3', '.wav', '.aac', '.flac', '.ogg', '.m4a',
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tiff',
]);
const uploadStaticOptions = {
  dotfiles: 'deny',
  index: false,
  setHeaders(res, filePath) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox");
    if (!INLINE_MEDIA_EXT.has(path.extname(filePath).toLowerCase())) {
      res.setHeader('Content-Disposition', 'attachment');
      res.setHeader('Content-Type', 'application/octet-stream');
    }
  },
};
app.use('/uploads', express.static(config.uploadDir, uploadStaticOptions));
app.use('/public/uploads', express.static(config.uploadDir, uploadStaticOptions));
app.use('/public', (req, res, next) => (req.path.startsWith('/uploads') ? res.status(404).end() : next()), express.static(path.resolve(process.cwd(), 'public'), { dotfiles: 'deny' }));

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
  verifyFfmpegBinary();
  const scheduled = loadScheduledCampaigns();
  setupAutoCleanup();
  startStreamGuard();
  applyReportSchedule();
  applyTelegramControl();
  // Jeda singkat memberi waktu server tujuan melepas koneksi lama dengan stream key yang sama
  setTimeout(() => {
    resumeInterruptedStreams(interruptedStreams).catch((e) => logEvent('ERROR', 'Lanjut Otomatis', e.message));
  }, 5_000);
  logEvent('SERVER', 'Server', `Vaimoz LivePilot backend online pada port ${config.port}`);
  console.log(`Vaimoz LivePilot backend: http://localhost:${config.port}`);
  if (scheduled.length) console.log(`Loaded ${scheduled.length} scheduled campaign(s).`);
});

// Graceful shutdown — hentikan semua FFmpeg process saat Docker stop (SIGTERM)
async function gracefulShutdown(signal) {
  logEvent('INFO', 'Server', `Menerima signal ${signal}. Memulai graceful shutdown...`);
  console.log(`[Shutdown] Menerima ${signal}, menutup server...`);

  stopTelegramControl();

  // Stop semua stream aktif
  try {
    // Dengan lanjut otomatis, live hanya dijeda dan dihidupkan lagi saat server menyala
    if (getOperations().autoResume) suspendAllStreams();
    const { listRunningStreams, stopFfmpegStream } = await import('./services/ffmpegRunner.js');
    const running = getOperations().autoResume ? [] : listRunningStreams();
    for (const s of running) {
      stopFfmpegStream(s.streamId);
      logEvent('INFO', 'Server', `Menghentikan stream #${s.streamId} (PID ${s.pid}) saat shutdown.`);
    }
  } catch (e) {
    console.error('[Shutdown] Gagal menghentikan stream:', e.message);
  }

  stopConversions();

  // Tutup HTTP server
  server.close(() => {
    logEvent('INFO', 'Server', 'HTTP server ditutup. Goodbye!');
    console.log('[Shutdown] HTTP server ditutup. Selesai.');
    process.exit(0);
  });

  // Koneksi yang menganggur (dashboard, monitor realtime) tidak boleh menahan restart 10 detik
  setTimeout(() => server.closeAllConnections(), 2_000);

  // Force exit setelah 10 detik jika server tidak mau tutup
  setTimeout(() => {
    console.error('[Shutdown] Force exit setelah timeout 10 detik.');
    process.exit(1);
  }, 10_000);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));
