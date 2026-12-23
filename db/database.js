import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import { config } from '../utils/config.js';

fs.mkdirSync(path.dirname(config.databasePath), { recursive: true });
fs.mkdirSync(config.uploadDir, { recursive: true });

export const db = new Database(config.databasePath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

function run(sql) {
  db.exec(sql);
}

export function initDatabase() {
  run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS assets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      original_name TEXT,
      type TEXT NOT NULL,
      mime_type TEXT,
      source TEXT NOT NULL DEFAULT 'Lokal',
      path TEXT,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      used_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS playlists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id TEXT,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'Video',
      privacy TEXT NOT NULL DEFAULT 'Private',
      item_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS campaigns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Draft',
      config_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS streams (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER,
      platform TEXT NOT NULL DEFAULT 'Manual RTMP',
      status TEXT NOT NULL DEFAULT 'Offline',
      pid INTEGER,
      rtmp_url TEXT,
      youtube_broadcast_id TEXT,
      youtube_stream_id TEXT,
      youtube_watch_url TEXT,
      started_at TEXT,
      stopped_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS youtube_channels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      youtube_channel_id TEXT,
      title TEXT NOT NULL,
      access_token TEXT,
      refresh_token TEXT,
      expires_at INTEGER,
      avatar TEXT,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS youtube_quota_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id TEXT NOT NULL,
      date TEXT NOT NULL,
      quota_used INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(client_id, date)
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL DEFAULT 'INFO',
      source TEXT NOT NULL DEFAULT 'Aplikasi',
      message TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS production_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Menunggu',
      progress INTEGER NOT NULL DEFAULT 0,
      config_json TEXT NOT NULL DEFAULT '{}',
      error_message TEXT,
      result_asset_id INTEGER,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (result_asset_id) REFERENCES assets(id) ON DELETE SET NULL
    );
  `);

  seedAdmin();
  seedInitialData();
  runMigrations();
}

// BUG-M7 FIX: Bungkus semua ALTER TABLE dalam satu transaction agar migrasi parsial tidak terjadi
// ── Migrasi aman: tambahkan kolom baru tanpa merusak data lama ────────────────
function runMigrations() {
  const migrate = db.transaction(() => {
    const streamCols = db.prepare("PRAGMA table_info(streams)").all().map((c) => c.name);

    if (!streamCols.includes('chosen_video_id')) {
      db.exec('ALTER TABLE streams ADD COLUMN chosen_video_id INTEGER');
    }
    if (!streamCols.includes('chosen_thumbnail_id')) {
      db.exec('ALTER TABLE streams ADD COLUMN chosen_thumbnail_id INTEGER');
    }
    if (!streamCols.includes('chosen_title')) {
      db.exec('ALTER TABLE streams ADD COLUMN chosen_title TEXT');
    }
    if (!streamCols.includes('youtube_broadcast_id')) {
      db.exec('ALTER TABLE streams ADD COLUMN youtube_broadcast_id TEXT');
    }
    if (!streamCols.includes('youtube_stream_id')) {
      db.exec('ALTER TABLE streams ADD COLUMN youtube_stream_id TEXT');
    }
    if (!streamCols.includes('youtube_watch_url')) {
      db.exec('ALTER TABLE streams ADD COLUMN youtube_watch_url TEXT');
    }
    
    // Chatbot columns
    if (!streamCols.includes('youtube_live_chat_id')) {
      db.exec('ALTER TABLE streams ADD COLUMN youtube_live_chat_id TEXT');
    }
    if (!streamCols.includes('chatbot_status')) {
      db.exec("ALTER TABLE streams ADD COLUMN chatbot_status TEXT DEFAULT 'inactive'");
    }
    if (!streamCols.includes('chatbot_started_at')) {
      db.exec('ALTER TABLE streams ADD COLUMN chatbot_started_at TEXT');
    }
    if (!streamCols.includes('chatbot_stopped_at')) {
      db.exec('ALTER TABLE streams ADD COLUMN chatbot_stopped_at TEXT');
    }
    if (!streamCols.includes('chatbot_message_count')) {
      db.exec('ALTER TABLE streams ADD COLUMN chatbot_message_count INTEGER DEFAULT 0');
    }
    if (!streamCols.includes('chatbot_last_message')) {
      db.exec('ALTER TABLE streams ADD COLUMN chatbot_last_message TEXT');
    }
    
    // Analytics columns
    if (!streamCols.includes('youtube_concurrent_viewers')) {
      db.exec('ALTER TABLE streams ADD COLUMN youtube_concurrent_viewers INTEGER DEFAULT 0');
    }
    if (!streamCols.includes('youtube_total_views')) {
      db.exec('ALTER TABLE streams ADD COLUMN youtube_total_views INTEGER DEFAULT 0');
    }
    if (!streamCols.includes('youtube_likes')) {
      db.exec('ALTER TABLE streams ADD COLUMN youtube_likes INTEGER DEFAULT 0');
    }
    if (!streamCols.includes('youtube_comments')) {
      db.exec('ALTER TABLE streams ADD COLUMN youtube_comments INTEGER DEFAULT 0');
    }
    if (!streamCols.includes('youtube_stats_updated_at')) {
      db.exec('ALTER TABLE streams ADD COLUMN youtube_stats_updated_at TEXT');
    }
    
    // Smart stop columns
    if (!streamCols.includes('smart_stop_delayed_until')) {
      db.exec('ALTER TABLE streams ADD COLUMN smart_stop_delayed_until TEXT');
    }
    if (!streamCols.includes('smart_stop_reason')) {
      db.exec('ALTER TABLE streams ADD COLUMN smart_stop_reason TEXT');
    }
    // Rencana waktu stop (durasi) dipisah dari perpanjangan Smart Stop
    if (!streamCols.includes('planned_stop_at')) {
      db.exec('ALTER TABLE streams ADD COLUMN planned_stop_at TEXT');
    }

    // Token JWT yang diterbitkan sebelum password diganti dianggap tidak valid
    const userCols = db.prepare("PRAGMA table_info(users)").all().map((c) => c.name);
    if (!userCols.includes('password_changed_at')) {
      db.exec('ALTER TABLE users ADD COLUMN password_changed_at INTEGER');
    }

    // Recurring schedule columns for campaigns
    const campaignCols = db.prepare("PRAGMA table_info(campaigns)").all().map((c) => c.name);
    
    if (!campaignCols.includes('recurring_enabled')) {
      db.exec('ALTER TABLE campaigns ADD COLUMN recurring_enabled INTEGER DEFAULT 0');
    }
    if (!campaignCols.includes('recurring_type')) {
      db.exec("ALTER TABLE campaigns ADD COLUMN recurring_type TEXT DEFAULT 'once'");
    }
    if (!campaignCols.includes('recurring_days_json')) {
      db.exec("ALTER TABLE campaigns ADD COLUMN recurring_days_json TEXT DEFAULT '[]'");
    }
    if (!campaignCols.includes('recurring_time')) {
      db.exec('ALTER TABLE campaigns ADD COLUMN recurring_time TEXT');
    }
    if (!campaignCols.includes('recurring_duration_mode')) {
      db.exec("ALTER TABLE campaigns ADD COLUMN recurring_duration_mode TEXT DEFAULT 'fixed'");
    }
    if (!campaignCols.includes('recurring_duration_minutes')) {
      db.exec('ALTER TABLE campaigns ADD COLUMN recurring_duration_minutes INTEGER');
    }
    if (!campaignCols.includes('recurring_duration_min')) {
      db.exec('ALTER TABLE campaigns ADD COLUMN recurring_duration_min INTEGER');
    }
    if (!campaignCols.includes('recurring_duration_max')) {
      db.exec('ALTER TABLE campaigns ADD COLUMN recurring_duration_max INTEGER');
    }
    if (!campaignCols.includes('recurring_end_date')) {
      db.exec('ALTER TABLE campaigns ADD COLUMN recurring_end_date TEXT');
    }
    if (!campaignCols.includes('recurring_timezone')) {
      db.exec("ALTER TABLE campaigns ADD COLUMN recurring_timezone TEXT DEFAULT 'Asia/Jakarta'");
    }
    if (!campaignCols.includes('last_executed_at')) {
      db.exec('ALTER TABLE campaigns ADD COLUMN last_executed_at TEXT');
    }
    if (!campaignCols.includes('next_execution_at')) {
      db.exec('ALTER TABLE campaigns ADD COLUMN next_execution_at TEXT');
    }
    if (!campaignCols.includes('execution_count')) {
      db.exec('ALTER TABLE campaigns ADD COLUMN execution_count INTEGER DEFAULT 0');
    }

    // Create recurring_history table if not exists
    db.exec(`
      CREATE TABLE IF NOT EXISTS recurring_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL,
        executed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        status TEXT NOT NULL DEFAULT 'success',
        duration_minutes INTEGER,
        error_message TEXT,
        stream_id INTEGER,
        FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
      );
    `);

    // Create production_jobs table if not exists (for migration of existing dbs)
    db.exec(`
      CREATE TABLE IF NOT EXISTS production_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Menunggu',
        progress INTEGER NOT NULL DEFAULT 0,
        config_json TEXT NOT NULL DEFAULT '{}',
        error_message TEXT,
        result_asset_id INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (result_asset_id) REFERENCES assets(id) ON DELETE SET NULL
      );
    `);

    // ── FITUR 3: Simulcast — tambah kolom ke streams ──────────────────────────
    if (!streamCols.includes('simulcast_targets_json')) {
      db.exec('ALTER TABLE streams ADD COLUMN simulcast_targets_json TEXT');
    }

    // ── FITUR 4: Campaign Templates ───────────────────────────────────────────
    db.exec(`
      CREATE TABLE IF NOT EXISTS campaign_templates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT,
        mode TEXT NOT NULL,
        config_json TEXT NOT NULL DEFAULT '{}',
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // ── FITUR 5: Notifikasi In-App ────────────────────────────────────────────
    db.exec(`
      CREATE TABLE IF NOT EXISTS notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        data_json TEXT DEFAULT '{}',
        is_read INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // ── FITUR 7: Webhook Outbound ─────────────────────────────────────────────
    db.exec(`
      CREATE TABLE IF NOT EXISTS webhooks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        events_json TEXT NOT NULL DEFAULT '[]',
        secret TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        last_triggered_at TEXT,
        last_status INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // ── FITUR: YouTube API Quota & Fallback ──────────────────────────────────
    db.exec(`
      CREATE TABLE IF NOT EXISTS youtube_quota_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_id TEXT NOT NULL,
        date TEXT NOT NULL,
        quota_used INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(client_id, date)
      );
    `);
    
    const ytChannelCols = db.prepare("PRAGMA table_info(youtube_channels)").all().map((c) => c.name);
    if (!ytChannelCols.includes('fallback_tokens_json')) {
      db.exec("ALTER TABLE youtube_channels ADD COLUMN fallback_tokens_json TEXT DEFAULT '{}'");
    }

    // ── FITUR 10: API Key Management ──────────────────────────────────────────
    db.exec(`
      CREATE TABLE IF NOT EXISTS api_keys (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL,
        permissions_json TEXT NOT NULL DEFAULT '["read"]',
        last_used_at TEXT,
        expires_at TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // ── FITUR: Facebook Live Support ──────────────────────────────────────────
    db.exec(`
      CREATE TABLE IF NOT EXISTS facebook_pages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        page_id TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        access_token TEXT NOT NULL,
        avatar TEXT,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    if (!streamCols.includes('facebook_live_video_id')) {
      db.exec('ALTER TABLE streams ADD COLUMN facebook_live_video_id TEXT');
    }
    if (!streamCols.includes('facebook_watch_url')) {
      db.exec('ALTER TABLE streams ADD COLUMN facebook_watch_url TEXT');
    }

    // ── FITUR: Lanjut otomatis & penjaga live ─────────────────────────────────
    // resume_json: cara memulai lagi live ini bila server restart (NULL = tidak perlu dilanjutkan)
    if (!streamCols.includes('resume_json')) {
      db.exec('ALTER TABLE streams ADD COLUMN resume_json TEXT');
    }
    if (!streamCols.includes('last_alive_at')) {
      db.exec('ALTER TABLE streams ADD COLUMN last_alive_at TEXT');
    }
    if (!streamCols.includes('youtube_peak_viewers')) {
      db.exec('ALTER TABLE streams ADD COLUMN youtube_peak_viewers INTEGER DEFAULT 0');
    }

    // ── FITUR: Playlist video — salinan video yang formatnya sudah disamakan ──
    db.exec(`
      CREATE TABLE IF NOT EXISTS video_variants (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        asset_id INTEGER NOT NULL,
        signature TEXT NOT NULL,
        file_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Menunggu',
        progress INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(asset_id, signature),
        FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE
      );
    `);

    // ── OPTIMASI: Tambahkan index untuk query yang sering dipakai ─────────────
    db.exec('CREATE INDEX IF NOT EXISTS idx_streams_campaign_id ON streams(campaign_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_streams_status ON streams(status)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_campaigns_status ON campaigns(status)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_logs_created_at ON logs(created_at)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_notifications_is_read ON notifications(is_read)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_recurring_history_campaign_id ON recurring_history(campaign_id)');
  });

  // Jalankan seluruh migrasi dalam satu transaction atomik
  migrate();
}

function seedAdmin() {
  const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(config.adminUsername);
  if (exists) return;
  const passwordHash = bcrypt.hashSync(config.adminPassword, 10);
  db.prepare('INSERT INTO users (username, password_hash, display_name) VALUES (?, ?, ?)')
    .run(config.adminUsername, passwordHash, config.adminDisplayName);
}

function seedInitialData() {
  // Tidak ada seed data dummy untuk aset, playlist, channel, atau campaign.
  // Admin default tetap dibuat oleh seedAdmin(), sedangkan data aplikasi wajib berasal dari upload/OAuth/API nyata.
  // BUG-L3 FIX: Hanya jalankan cleanup jika belum pernah dijalankan (cek via settings table)
  try {
    const cleaned = db.prepare("SELECT value FROM settings WHERE key = 'legacy_data_cleaned'").get();
    if (!cleaned) {
      removeLegacySampleData();
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('legacy_data_cleaned', '1')").run();
    }
  } catch {
    // Settings table mungkin belum ada (database baru), jalankan saja
    removeLegacySampleData();
  }
}

function removeLegacySampleData() {
  const sampleAssetNames = [
    'rainy-night-thumb-01.png',
    'quran-live-thumb-04.jpg',
    'rainy-night-city-loop.mp4',
    'mulk-surah-loop.mp4',
  ];
  const samplePlaylistNames = [
    'Relaxing Live Collection',
    'Quran & Ambient Live',
    'Deep Night Confidence',
  ];

  const deleteSampleAsset = db.prepare("DELETE FROM assets WHERE name = ?");
  for (const name of sampleAssetNames) deleteSampleAsset.run(name);

  const deleteSamplePlaylist = db.prepare("DELETE FROM playlists WHERE name = ?");
  for (const name of samplePlaylistNames) deleteSamplePlaylist.run(name);

  const sampleCampaignNames = ['Quran Live Uzbekistan', 'Cinematic Rainy Night', 'Alba Soundscape Live'];
  const deleteSampleCampaign = db.prepare("DELETE FROM campaigns WHERE name = ?");
  for (const name of sampleCampaignNames) deleteSampleCampaign.run(name);

  db.prepare("DELETE FROM youtube_channels WHERE youtube_channel_id LIKE 'mock-%' OR title IN ('Safa Soundscape', 'INTIMATE BLISS STUDIO', 'ANC OldSoul', 'Vaimoz Channel 1')").run();
}

export function logEvent(level, source, message) {
  try {
    db.prepare('INSERT INTO logs (level, source, message) VALUES (?, ?, ?)').run(level, source, message);
  } catch (e) {
    // Fallback ke console jika database tidak tersedia / terkunci
    console.error(`[LOG FALLBACK] [${level}] [${source}] ${String(message).slice(0, 500)}`);
  }
}

export function readJson(value, fallback = {}) {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

export function writeJson(value) {
  return JSON.stringify(value ?? {});
}
