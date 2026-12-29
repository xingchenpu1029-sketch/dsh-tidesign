// v7 store —— 打开新库、只读导入旧 memories / group_digests、灌入试点影子小记
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ensureV7Schema, setMeta, getMeta, V7_VERSION, V7_SCHEMA_VERSION } from './schema.mjs';

function sha(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function parseJson(s, fallback) { try { const v = JSON.parse(s); return v == null ? fallback : v; } catch { return fallback; } }

export function openV7(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 8000');
  ensureV7Schema(db);
  return db;
}

export function openV7ReadOnly(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { db.exec('PRAGMA busy_timeout = 8000'); } catch { /* ignore */ }
  return db;
}

export function importLegacyEpisodes(db) {
  const has = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='memories'").get();
  if (!has) throw new Error('no old memories table');
  const rows = db.prepare(`SELECT id, text, created_at, source, platform, extra, layer, kind, importance, confidence, clarity, event_group FROM memories`).all();
  const ins = db.prepare(`INSERT OR IGNORE INTO v7_episodes
    (id, old_id, text, created_at, conv_key, speaker, source, platform, privacy, sensitive, l4, meta, source_hash, ingested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const now = new Date().toISOString(); const stats = { total: rows.length, inserted: 0, skipped: 0, missingKey: 0, sensitive: 0, l4: 0 };
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      const ex = parseJson(r.extra, {});
      const tags = Array.isArray(ex.tags) ? ex.tags.map(String) : [];
      const sensitive = ex.sensitive === true ? 1 : 0;
      const l4 = tags.some((t) => t.toLowerCase() === '*l4' || t.toLowerCase() === 'l4' || t.toLowerCase().includes('l4')) ? 1 : 0;
      const convKey = ex.conversationKey ? String(ex.conversationKey) : null;
      if (!convKey) stats.missingKey += 1;
      if (sensitive) stats.sensitive += 1;
      if (l4) stats.l4 += 1;
      const speaker = ex.speaker || (ex.isSelf === true ? 'self' : ex.isOwner === true ? 'owner' : 'member');
      const privacy = sensitive ? 'sensitive' : l4 ? 'l4' : ex.private === true ? 'private' : 'scope';
      const meta = { oldKind: r.kind, oldImportance: r.importance, oldConfidence: r.confidence, oldClarity: r.clarity, oldLayer: r.layer, oldEventGroup: r.event_group, oldPrivate: ex.private === true, oldOwner: ex.isOwner === true, oldSelf: ex.isSelf === true, tags, llmKind: ex.llmKind ?? null, ruleKind: ex.ruleKind ?? null, llmConf: ex.llmConf ?? null, layer_v2: ex.layer_v2 ?? null, source_norm: ex.source_norm ?? null };
      const res = ins.run(r.id, r.id, r.text, r.created_at, convKey, speaker, r.source, r.platform, privacy, sensitive, l4, JSON.stringify(meta), sha(r.id), now);
      if (Number(res.changes) > 0) stats.inserted += 1; else stats.skipped += 1;
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  setMeta(db, 'legacy_import', JSON.stringify(stats));
  return stats;
}

export function importLegacyDigests(db) {
  const has = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='group_digests'").get();
  if (!has) return { total: 0, inserted: 0, skipped: 0 };
  const rows = db.prepare(`SELECT id, event_group, source_group, kind, privacy, created_at, importance, text, evidence_ids, meta FROM group_digests`).all();
  const ins = db.prepare(`INSERT OR IGNORE INTO v7_notes
    (id, statement, aspects, subjects, topics, evidence_ids, conv_key, sensitive, l4, confidence, importance, status, created_by, model, prompt_version, created_at, updated_at, legacy_kind, meta)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const stats = { total: rows.length, inserted: 0, skipped: 0, noKey: 0 };
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      let convKey = r.source_group && /^(group|private):/.test(String(r.source_group)) ? String(r.source_group) : null;
      const ev = parseJson(r.evidence_ids, []);
      if (!convKey && Array.isArray(ev) && ev.length) {
        const first = db.prepare('SELECT conv_key FROM v7_episodes WHERE id = ?').get(String(ev[0]));
        convKey = first?.conv_key || null;
      }
      if (!convKey) { stats.noKey += 1; continue; }
      const privacy = String(r.privacy || 'clean');
      const sensitive = /sens|secret|private/i.test(privacy) ? 1 : 0;
      const l4 = /adult|nsfw/i.test(privacy) ? 1 : 0;
      const id = 'dg_' + r.id;
      const res = ins.run(id, r.text, JSON.stringify(['legacy_digest', r.kind || 'overview']), JSON.stringify([]), JSON.stringify([]), JSON.stringify(Array.isArray(ev) ? ev : []), convKey, sensitive, l4, 0.5, Number(r.importance) || 50, 'active', 'legacy_digest', null, null, r.created_at, r.created_at, r.kind, JSON.stringify({ legacy: true, event_group: r.event_group, privacy, source_group: r.source_group }));
      if (Number(res.changes) > 0) stats.inserted += 1; else stats.skipped += 1;
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  setMeta(db, 'legacy_digest_import', JSON.stringify(stats));
  return stats;
}

export function importPilotNotes(db, dir) {
  const samplePath = path.join(dir, 'sample.jsonl');
  const resPath = path.join(dir, 'shadow-results.jsonl');
  if (!fs.existsSync(samplePath) || !fs.existsSync(resPath)) return { inserted: 0, skipped: 0 };
  const sample = new Map();
  for (const line of fs.readFileSync(samplePath, 'utf8').split(/\r?\n/).filter(Boolean)) { try { const r = JSON.parse(line); sample.set(r.id, r); } catch {} }
  const latest = new Map();
  for (const line of fs.readFileSync(resPath, 'utf8').split(/\r?\n/).filter(Boolean)) { try { const r = JSON.parse(line); if (r.ok) latest.set(r.id, r); } catch {} }
  const ins = db.prepare(`INSERT OR IGNORE INTO v7_notes
    (id, statement, aspects, subjects, topics, evidence_ids, conv_key, sensitive, l4, confidence, importance, status, created_by, model, prompt_version, created_at, updated_at, legacy_kind, meta)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 'active', 'llm_pilot', ?, ?, ?, ?, NULL, ?)`);
  const stats = { inserted: 0, skipped: 0 }; const now = new Date().toISOString();
  db.exec('BEGIN');
  try {
    for (const [id, r] of latest) {
      const llm = r.llm || {}; const ep = db.prepare('SELECT conv_key, created_at FROM v7_episodes WHERE id = ?').get(id);
      if (!ep || !ep.conv_key) { stats.skipped += 1; continue; }
      const importance = Number.isFinite(Number(llm.importance)) ? Math.max(0, Math.min(100, Math.round(Number(llm.importance)))) : 50;
      const conf = Number.isFinite(Number(llm.confidence)) ? Math.max(0, Math.min(1, Number(llm.confidence))) : 0.5;
      const statement = String(llm.summary || llm.kind_sub || llm.kind || '').trim();
      if (!statement) { stats.skipped += 1; continue; }
      const res = ins.run('pilot:' + id, statement, JSON.stringify(llm.kind ? [llm.kind] : []), JSON.stringify([]), JSON.stringify(llm.kind_sub ? [llm.kind_sub] : []), JSON.stringify([id]), ep.conv_key, conf, importance, 'deepseek-v4.1-flash', 'pilot-20261226', ep.created_at || now, now, JSON.stringify({ pilot: true, kind: llm.kind, kind_sub: llm.kind_sub, long_term: llm.long_term === true, ruleKind: r.ruleKind }));
      if (Number(res.changes) > 0) stats.inserted += 1; else stats.skipped += 1;
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  setMeta(db, 'pilot_notes_import', JSON.stringify(stats));
  return stats;
}

export function v7Stats(db) {
  const count = (t) => { try { return Number(db.prepare('SELECT COUNT(*) AS n FROM ' + t).get().n); } catch { return 0; } };
  return { version: V7_VERSION, schemaVersion: V7_SCHEMA_VERSION, episodes: count('v7_episodes'), notes: count('v7_notes'), links: count('v7_links'), threads: count('v7_threads'), recalls: count('v7_recalls'), reviews: count('v7_reviews'), jobs: count('v7_jobs'), legacyImport: getMeta(db, 'legacy_import'), legacyDigestImport: getMeta(db, 'legacy_digest_import'), pilotNotesImport: getMeta(db, 'pilot_notes_import') };
}
