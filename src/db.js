const path = require('path');
const Database = require('better-sqlite3');

const config = require('./config');
const fs = require('fs');

const dbPath = path.isAbsolute(config.databasePath)
  ? config.databasePath
  : path.join(process.cwd(), config.databasePath);

fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);
console.log(`[DB] SQLite path: ${dbPath}`);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Keep a one-time copy of an existing database before applying additive migrations.
const hasExistingModsTable = db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mods'"
).get();
const migrationBackupPath = `${dbPath}.before-continuous-activity.bak`;
if (hasExistingModsTable && fs.existsSync(dbPath) && !fs.existsSync(migrationBackupPath)) {
  const checkpoint = db.pragma('wal_checkpoint(TRUNCATE)');
  if (Array.isArray(checkpoint) && checkpoint[0]?.busy) {
    throw new Error('Could not checkpoint SQLite before migration backup. Stop other bot instances and retry.');
  }
  fs.copyFileSync(dbPath, migrationBackupPath);
  console.log(`[DB] Pre-migration backup created: ${migrationBackupPath}`);
}

db.exec(`
CREATE TABLE IF NOT EXISTS mods (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  discord_id TEXT NOT NULL UNIQUE,
  kick_user_id TEXT UNIQUE,
  kick_username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  active INTEGER NOT NULL DEFAULT 1,
  last_activity_at TEXT,
  last_activity_type TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS active_kick_sanctions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_user_id TEXT,
  target_username TEXT NOT NULL COLLATE NOCASE,
  sanction_type TEXT NOT NULL CHECK (sanction_type IN ('timeout','ban')),
  moderator_user_id TEXT,
  moderator_username TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  removed_at TEXT,
  removal_event_id TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_active_sanctions_target ON active_kick_sanctions(target_user_id, target_username, active);

CREATE TABLE IF NOT EXISTS stream_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  is_live INTEGER NOT NULL DEFAULT 0,
  title TEXT,
  started_at TEXT,
  ended_at TEXT,
  last_event_at TEXT,
  panel_message_id TEXT,
  panel_channel_id TEXT,
  panel_created_at TEXT
);

INSERT OR IGNORE INTO stream_state (id, is_live) VALUES (1, 0);

CREATE TABLE IF NOT EXISTS shifts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mod_id INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  last_activity_at TEXT NOT NULL,
  warnings INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open',
  close_reason TEXT,
  total_minutes INTEGER NOT NULL DEFAULT 0,
  active_minutes INTEGER NOT NULL DEFAULT 0,
  idle_minutes INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (mod_id) REFERENCES mods(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_shifts_open ON shifts(status, mod_id);
CREATE INDEX IF NOT EXISTS idx_shifts_started ON shifts(started_at);

CREATE TABLE IF NOT EXISTS mod_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shift_id INTEGER NOT NULL,
  mod_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  content TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (shift_id) REFERENCES shifts(id) ON DELETE CASCADE,
  FOREIGN KEY (mod_id) REFERENCES mods(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_activity_mod_created ON mod_activity(mod_id, created_at);

CREATE TABLE IF NOT EXISTS shift_warnings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shift_id INTEGER NOT NULL,
  mod_id INTEGER NOT NULL,
  warning_number INTEGER NOT NULL,
  last_activity_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (shift_id) REFERENCES shifts(id) ON DELETE CASCADE,
  FOREIGN KEY (mod_id) REFERENCES mods(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS processed_events (
  message_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

function addColumnIfMissing(table, column, definition) {
  const exists = db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
  if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

addColumnIfMissing('mods', 'last_activity_at', 'TEXT');
addColumnIfMissing('mods', 'last_activity_type', 'TEXT');
addColumnIfMissing('stream_state', 'panel_message_id', 'TEXT');
addColumnIfMissing('stream_state', 'panel_channel_id', 'TEXT');
addColumnIfMissing('stream_state', 'panel_created_at', 'TEXT');



db.exec(`
CREATE TABLE IF NOT EXISTS mod_scores (
  mod_id INTEGER PRIMARY KEY,
  points INTEGER NOT NULL DEFAULT 0,
  active_minutes INTEGER NOT NULL DEFAULT 0,
  active_seconds INTEGER NOT NULL DEFAULT 0,
  messages_count INTEGER NOT NULL DEFAULT 0,
  moderation_count INTEGER NOT NULL DEFAULT 0,
  ban_count INTEGER NOT NULL DEFAULT 0,
  timeout_count INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (mod_id) REFERENCES mods(id) ON DELETE CASCADE
);

-- Automatic presence sessions are separate from legacy manual shifts.
-- Keeping the old shifts/mod_activity tables untouched preserves existing data.
CREATE TABLE IF NOT EXISTS presence_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mod_id INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  last_activity_at TEXT NOT NULL,
  ended_at TEXT,
  active_seconds INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open',
  close_reason TEXT,
  FOREIGN KEY (mod_id) REFERENCES mods(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_one_open_presence_session
  ON presence_sessions(mod_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_presence_sessions_mod_started
  ON presence_sessions(mod_id, started_at);

CREATE TABLE IF NOT EXISTS activity_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mod_id INTEGER NOT NULL,
  session_id INTEGER,
  event_type TEXT NOT NULL,
  content TEXT,
  moderation_kind TEXT,
  target_username TEXT,
  created_at TEXT NOT NULL,
  credited_seconds INTEGER NOT NULL DEFAULT 0,
  points_awarded INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT,
  FOREIGN KEY (mod_id) REFERENCES mods(id) ON DELETE CASCADE,
  FOREIGN KEY (session_id) REFERENCES presence_sessions(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_events_mod_created
  ON activity_events(mod_id, created_at);
CREATE INDEX IF NOT EXISTS idx_activity_events_created
  ON activity_events(created_at);

-- Recent chat history is used to show the target's last message in moderation logs.
CREATE TABLE IF NOT EXISTS kick_recent_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kick_user_id TEXT NOT NULL,
  kick_username TEXT,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kick_recent_messages_user_created
  ON kick_recent_messages(kick_user_id, created_at DESC);

-- Pending moderator reason replies are persisted so a restart does not lose the request.
CREATE TABLE IF NOT EXISTS pending_moderation_reasons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  moderator_discord_id TEXT NOT NULL,
  target_username TEXT,
  action_text TEXT NOT NULL,
  duration_text TEXT,
  action_time TEXT NOT NULL,
  log_channel_id TEXT,
  log_message_id TEXT,
  dm_channel_id TEXT,
  dm_prompt_message_id TEXT UNIQUE,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  answered_at TEXT,
  request_mode TEXT,
  private_channel_id TEXT,
  private_message_id TEXT,
  expires_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_pending_moderation_user_status
  ON pending_moderation_reasons(moderator_discord_id, status);
`);

// Additive migration for button/modal-based reason collection and temporary private channels.
addColumnIfMissing('pending_moderation_reasons', 'request_mode', 'TEXT');
addColumnIfMissing('pending_moderation_reasons', 'private_channel_id', 'TEXT');
addColumnIfMissing('pending_moderation_reasons', 'private_message_id', 'TEXT');
addColumnIfMissing('pending_moderation_reasons', 'expires_at', 'TEXT');

// Backward-compatible migration: old active_minutes remain the starting balance.
const scoreColumns = db.prepare('PRAGMA table_info(mod_scores)').all().map((row) => row.name);
if (!scoreColumns.includes('active_seconds')) {
  db.exec('ALTER TABLE mod_scores ADD COLUMN active_seconds INTEGER NOT NULL DEFAULT 0');
  db.exec('UPDATE mod_scores SET active_seconds = active_minutes * 60');
}
if (!scoreColumns.includes('moderation_count')) {
  db.exec('ALTER TABLE mod_scores ADD COLUMN moderation_count INTEGER NOT NULL DEFAULT 0');
}
if (!scoreColumns.includes('ban_count')) {
  db.exec('ALTER TABLE mod_scores ADD COLUMN ban_count INTEGER NOT NULL DEFAULT 0');
}
if (!scoreColumns.includes('timeout_count')) {
  db.exec('ALTER TABLE mod_scores ADD COLUMN timeout_count INTEGER NOT NULL DEFAULT 0');
}

module.exports = db;
