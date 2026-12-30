// v7/v8 schema —— 潮信底层表定义（单一版本真相源自 utils.mjs）
import { TIDESIGN_VERSION, TIDESIGN_SCHEMA_VERSION } from './utils.mjs';

export const V7_VERSION = TIDESIGN_VERSION;
export const V7_SCHEMA_VERSION = TIDESIGN_SCHEMA_VERSION;

export function ensureV7Schema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS v7_meta (k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE IF NOT EXISTS v7_selfwrites (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, conv_key TEXT NOT NULL, kind TEXT NOT NULL, target_id TEXT NOT NULL, source_agent TEXT, evidence_ids TEXT, quote TEXT, embedded INTEGER DEFAULT 0, meta TEXT);
    CREATE TABLE IF NOT EXISTS v7_episodes (
      id TEXT PRIMARY KEY,
      old_id TEXT,
      text TEXT NOT NULL,
      created_at TEXT,
      conv_key TEXT,
      speaker TEXT,
      source TEXT,
      platform TEXT,
      privacy TEXT,
      sensitive INTEGER NOT NULL DEFAULT 0,
      l4 INTEGER NOT NULL DEFAULT 0,
      clarity TEXT NOT NULL DEFAULT 'vivid',
      meta TEXT,
      source_hash TEXT,
      ingested_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_v7_ep_time ON v7_episodes(created_at);
    CREATE INDEX IF NOT EXISTS idx_v7_ep_key ON v7_episodes(conv_key);
    CREATE INDEX IF NOT EXISTS idx_v7_ep_conv_created ON v7_episodes(conv_key, created_at);
    CREATE INDEX IF NOT EXISTS idx_v7_ep_old ON v7_episodes(old_id);
    CREATE TABLE IF NOT EXISTS v7_notes (
      id TEXT PRIMARY KEY,
      statement TEXT NOT NULL,
      aspects TEXT,
      subjects TEXT,
      topics TEXT,
      evidence_ids TEXT NOT NULL,
      conv_key TEXT,
      sensitive INTEGER NOT NULL DEFAULT 0,
      l4 INTEGER NOT NULL DEFAULT 0,
      confidence REAL DEFAULT 0.5,
      importance INTEGER DEFAULT 50,
      valid_from TEXT,
      valid_to TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      supersedes TEXT,
      created_by TEXT,
      model TEXT,
      prompt_version TEXT,
      created_at TEXT,
      updated_at TEXT,
      legacy_kind TEXT,
      clarity TEXT NOT NULL DEFAULT 'vivid',
      meta TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_v7_notes_key ON v7_notes(conv_key);
    CREATE INDEX IF NOT EXISTS idx_v7_notes_status ON v7_notes(status);
    CREATE INDEX IF NOT EXISTS idx_v7_notes_created ON v7_notes(created_at);
    CREATE TABLE IF NOT EXISTS v7_links (
      id TEXT PRIMARY KEY,
      from_id TEXT NOT NULL,
      to_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      weight REAL DEFAULT 0.5,
      evidence_ids TEXT,
      created_by TEXT,
      model TEXT,
      created_at TEXT,
      meta TEXT,
      UNIQUE(from_id, to_id, relation)
    );
    CREATE INDEX IF NOT EXISTS idx_v7_links_from ON v7_links(from_id);
    CREATE INDEX IF NOT EXISTS idx_v7_links_to ON v7_links(to_id);
    CREATE TABLE IF NOT EXISTS v7_threads (
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      owner TEXT,
      cue TEXT,
      due_at TEXT,
      conv_key TEXT,
      sensitive INTEGER NOT NULL DEFAULT 0,
      l4 INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open',
      evidence_ids TEXT,
      created_by TEXT,
      model TEXT,
      created_at TEXT,
      updated_at TEXT,
      clarity TEXT NOT NULL DEFAULT 'vivid',
      meta TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_v7_threads_key ON v7_threads(conv_key);
    CREATE INDEX IF NOT EXISTS idx_v7_threads_status ON v7_threads(status);
    CREATE TABLE IF NOT EXISTS v7_recalls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      kind TEXT,
      query TEXT,
      conv_key TEXT,
      budget INTEGER,
      chars INTEGER,
      took_ms INTEGER,
      selected TEXT,
      counts TEXT,
      meta TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_v7_recalls_at ON v7_recalls(at DESC);
    CREATE TABLE IF NOT EXISTS v7_reviews (
      id TEXT PRIMARY KEY,
      kind TEXT,
      target_id TEXT,
      candidate TEXT,
      reason TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      decision_note TEXT,
      created_at TEXT,
      decided_at TEXT,
      meta TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_v7_reviews_status ON v7_reviews(status);
    CREATE TABLE IF NOT EXISTS v7_jobs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      target_hash TEXT NOT NULL,
      target_ids TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      model TEXT,
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      list_cost REAL NOT NULL DEFAULT 0,
      allowance_cost REAL NOT NULL DEFAULT 0,
      error TEXT,
      created_at TEXT,
      updated_at TEXT,
      result_summary TEXT,
      UNIQUE(kind, target_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_v7_jobs_status ON v7_jobs(status);
    CREATE TABLE IF NOT EXISTS v7_compiled (
      episode_id TEXT PRIMARY KEY,
      job_id TEXT,
      note_count INTEGER NOT NULL DEFAULT 0,
      thread_count INTEGER NOT NULL DEFAULT 0,
      compiled_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_v7_compiled_job ON v7_compiled(job_id);
    CREATE TABLE IF NOT EXISTS v7_vecs (
      kind TEXT NOT NULL,
      target_id TEXT NOT NULL,
      conv_key TEXT,
      model TEXT,
      dim INTEGER,
      vec BLOB,
      updated_at TEXT,
      PRIMARY KEY (kind, target_id)
    );
    CREATE INDEX IF NOT EXISTS idx_v7_vecs_kind_key ON v7_vecs(kind, conv_key);
    CREATE TABLE IF NOT EXISTS v7_feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT,
      target_id TEXT,
      rating TEXT,
      reason TEXT,
      note TEXT,
      query TEXT,
      conv_key TEXT,
      created_at TEXT
    );
    CREATE TABLE IF NOT EXISTS v7_sessions (
      id TEXT PRIMARY KEY,
      conv_key TEXT,
      start_at TEXT,
      end_at TEXT,
      turn_count INTEGER NOT NULL DEFAULT 0,
      speakers TEXT,
      episode_ids TEXT,
      digest TEXT,
      transcript TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT,
      updated_at TEXT,
      meta TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_v7_sessions_key_end ON v7_sessions(conv_key, end_at);
    CREATE TABLE IF NOT EXISTS v7_chunks (
      id TEXT PRIMARY KEY,
      note_id TEXT NOT NULL,
      conv_key TEXT,
      seq INTEGER NOT NULL,
      text TEXT NOT NULL,
      start_char INTEGER DEFAULT 0,
      end_char INTEGER DEFAULT 0,
      created_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_v7_chunks_note ON v7_chunks(note_id);
    CREATE INDEX IF NOT EXISTS idx_v7_chunks_key ON v7_chunks(conv_key);
    CREATE TABLE IF NOT EXISTS v7_entities (
      id TEXT PRIMARY KEY,
      canonical TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'topic',
      conv_key TEXT,
      aliases TEXT,
      mention_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT,
      meta TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_v7_entities_canon ON v7_entities(canonical);
  `);
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS v7_fts USING fts5(
        doc_id UNINDEXED,
        kind UNINDEXED,
        conv_key UNINDEXED,
        speaker_tok,
        body_tok,
        tokenize='unicode61'
      );
    `);
  } catch {
    // FTS5 unavailable in exotic SQLite builds; degrade gracefully
  }
  for (const t of ['v7_episodes', 'v7_notes', 'v7_threads']) {
    const cols = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    if (!cols.includes('clarity')) db.exec(`ALTER TABLE ${t} ADD COLUMN clarity TEXT NOT NULL DEFAULT 'vivid'`);
  }
  setMeta(db, 'schema_version', V7_SCHEMA_VERSION);
  setMeta(db, 'tide_version', V7_VERSION);
}

export function getMeta(db, k) {
  try { return db.prepare('SELECT v FROM v7_meta WHERE k = ?').get(k)?.v ?? null; } catch { return null; }
}
export function setMeta(db, k, v) {
  db.prepare('INSERT INTO v7_meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v));
}
