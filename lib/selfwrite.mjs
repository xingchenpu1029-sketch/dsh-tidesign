// 潮信 0.8.0 智能体主动记忆读写闭环：
//   - writeAgentMemory   ：支持当轮即时同步防 422、敏感/L4 防护、可选 supersedes_id（保护 pinned）、即时更新 FTS5 与常驻内存向量矩阵
//   - resolveAgentThread ：支持智能体将约定/未完成事标为 done / cancelled / rescheduled 并写审计
import crypto from 'node:crypto';
import { embedOne } from './embed.mjs';
import { upsertVec } from './vectors.mjs';
import { isSensitiveText } from './privacy-l4.mjs';
import { upsertFtsDoc, deleteFtsDoc } from './fts-index.mjs';
import { removeVecInMemory } from './vec-index.mjs';
import { syncVectorMemory } from './live.mjs';
import { getRuntimeConfig } from './runtime-config.mjs';

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const parse = (s, fb) => { try { const v = JSON.parse(s); return v == null ? fb : v; } catch { return fb; } };
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
function cleanText(v, maxLen = 500) {
  return String(v == null ? '' : v)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}
function normForDedupe(s) { return String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ''); }
function bad(statusCode, error, extra = {}) { return Object.assign(new Error(error), { statusCode, ...extra }); }

export function ensureSelfwriteTable(db) {
  try {
    db.exec("CREATE TABLE IF NOT EXISTS v7_selfwrites (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, conv_key TEXT NOT NULL, kind TEXT NOT NULL, target_id TEXT NOT NULL, source_agent TEXT, evidence_ids TEXT, quote TEXT, embedded INTEGER DEFAULT 0, meta TEXT)");
  } catch { /* ignore */ }
}

function deriveSubjects(episodes) {
  const cfg = getRuntimeConfig();
  const sp = new Set(episodes.map((e) => e.speaker));
  const out = [];
  if (sp.has('owner')) out.push(cfg.ownerName);
  if (sp.has('self')) out.push(cfg.personaName);
  if (sp.has('member') || sp.has('other')) out.push('群友');
  return out.length ? out : [cfg.personaName];
}

function ownerOf(episodes) {
  const sp = new Set(episodes.map((e) => e.speaker));
  return sp.has('owner') ? 'owner' : sp.has('self') ? 'self' : 'other';
}

const VALID_ASPECTS = new Set(['identity', 'preference', 'emotion', 'promise', 'plan', 'opinion', 'fact', 'event', 'agent_note']);

export async function writeAgentMemory(db, {
  key,
  kind = 'note',
  text,
  evidence_ids = null,
  quote = null,
  aspects = null,
  importance = null,
  due_at = null,
  supersedes_id = null,
  source_agent = 'agent',
  embedFn = embedOne,
  now = new Date().toISOString(),
} = {}) {
  const convKey = String(key || '').trim();
  if (!/^(private|group):/.test(convKey)) throw bad(400, 'key must start with private: or group:');
  const k = kind === 'thread' ? 'thread' : kind === 'note' ? 'note' : null;
  if (!k) throw bad(400, 'kind must be note or thread');
  const body = cleanText(text, 500);
  if (body.length < 2) throw bad(400, 'text required (2..500 chars)');
  if (!/[\p{L}\p{N}]/u.test(body)) throw bad(400, 'text has no meaningful content');
  if (isSensitiveText(body)) throw bad(403, 'sensitive/L4 content cannot be written to derived memory');

  const agent = cleanText(source_agent, 60) || 'agent';
  const q = quote == null ? '' : cleanText(quote, 120);
  let evRows = [];

  if (Array.isArray(evidence_ids) && evidence_ids.length) {
    const ids = [...new Set(evidence_ids.map((x) => String(x)).filter(Boolean))].slice(0, 8);
    for (const id of ids) {
      const r = db.prepare('SELECT id, conv_key, text, speaker, sensitive, l4, created_at FROM v7_episodes WHERE id = ?').get(id);
      if (!r) throw bad(400, 'evidence not found: ' + id);
      if (r.conv_key !== convKey) throw bad(403, 'evidence scope mismatch: ' + id);
      if (r.sensitive || r.l4) throw bad(403, 'evidence is private/hidden: ' + id);
      evRows.push(r);
    }
  }

  const findByQuote = () => {
    // 优先精确子串匹配；若带标点/空格差异，回退规范化匹配最近 60 条
    let rows = db.prepare("SELECT id, conv_key, text, speaker, sensitive, l4, created_at FROM v7_episodes WHERE conv_key=? AND sensitive=0 AND l4=0 AND instr(text, ?) > 0 ORDER BY created_at DESC LIMIT 2").all(convKey, q);
    if (!rows.length && q.length >= 4) {
      const nq = normForDedupe(q);
      if (nq.length >= 4) {
        const recent = db.prepare("SELECT id, conv_key, text, speaker, sensitive, l4, created_at FROM v7_episodes WHERE conv_key=? AND sensitive=0 AND l4=0 ORDER BY created_at DESC LIMIT 80").all(convKey);
        const fuzzy = recent.filter((r) => normForDedupe(r.text).includes(nq)).slice(0, 2);
        if (fuzzy.length) rows = fuzzy;
      }
    }
    return rows;
  };

  if (q) {
    const local = evRows.filter((r) => String(r.text || '').includes(q) || normForDedupe(r.text).includes(normForDedupe(q)));
    if (local.length) {
      evRows = local;
    } else if (!evRows.length) {
      if (q.length < 4) throw bad(400, 'quote too short (>=4 chars)');
      evRows = findByQuote();
      // 若库里尚未收到最新消息，先做一次即时同步兜底再查一次，彻底解决当轮 422
      if (!evRows.length) {
        try { await syncVectorMemory(db, { embed: false, maxLines: 500 }); } catch { /* best effort */ }
        evRows = findByQuote();
      }
      if (!evRows.length) throw bad(422, 'evidence_not_found: quote does not match any raw episode in this scope');
    } else {
      throw bad(422, 'quote does not match provided evidence_ids');
    }
  }

  if (!evRows.length) throw bad(400, 'evidence required: provide evidence_ids or quote from this conversation');
  const evIds = evRows.map((r) => r.id);
  const nd = normForDedupe(body);

  if (k === 'note') {
    const dupe = db.prepare("SELECT id FROM v7_notes WHERE conv_key=? AND status='active' AND statement=?").get(convKey, body);
    if (dupe) return { ok: true, deduped: true, kind: 'note', id: dupe.id, evidence_ids: evIds };
    const rows = db.prepare("SELECT id, statement FROM v7_notes WHERE conv_key=? AND status='active' ORDER BY created_at DESC LIMIT 800").all(convKey);
    const near = rows.find((r) => normForDedupe(r.statement) === nd);
    if (near) return { ok: true, deduped: true, kind: 'note', id: near.id, evidence_ids: evIds };
  } else {
    const dupe = db.prepare("SELECT id FROM v7_threads WHERE conv_key=? AND status='open' AND text=?").get(convKey, body);
    if (dupe) return { ok: true, deduped: true, kind: 'thread', id: dupe.id, evidence_ids: evIds };
    const rows = db.prepare("SELECT id, text FROM v7_threads WHERE conv_key=? AND status='open' ORDER BY created_at DESC LIMIT 300").all(convKey);
    const near = rows.find((r) => normForDedupe(r.text) === nd);
    if (near) return { ok: true, deduped: true, kind: 'thread', id: near.id, evidence_ids: evIds };
  }

  // 可选显式更新旧记忆（严格校验同 scope，且 pinned 核心记忆禁止覆盖）
  let supersededTarget = null;
  if (supersedes_id) {
    const sid = String(supersedes_id).trim();
    const tbl = k === 'note' ? 'v7_notes' : 'v7_threads';
    const activeStatus = k === 'note' ? 'active' : 'open';
    const oldRow = db.prepare(`SELECT id, conv_key, status, meta FROM ${tbl} WHERE id = ?`).get(sid);
    if (!oldRow) throw bad(404, 'supersedes_id not found: ' + sid);
    if (oldRow.conv_key !== convKey) throw bad(403, 'supersedes_id scope mismatch');
    if (oldRow.status === activeStatus) {
      const oldMeta = parse(oldRow.meta, {});
      if (oldMeta.pinned === true) throw bad(403, 'cannot supersede pinned core memory: ' + sid);
      supersededTarget = { tbl, id: sid, oldMeta };
    }
  }

  ensureSelfwriteTable(db);
  const id = (k === 'note' ? 'ag_n_' : 'ag_t_') + sha(`${convKey}|${k}|${body}|${now}`).slice(0, 18);
  const metaObj = { source: 'agent_selfwrite', agent, quote: q || null, evidence_count: evIds.length, verdict: 'self_authored', supersedes: supersededTarget?.id || null };
  const meta = JSON.stringify(metaObj);
  const subjects = deriveSubjects(evRows);

  db.exec('BEGIN');
  try {
    if (k === 'note') {
      const asp = Array.isArray(aspects) && aspects.length
        ? aspects.map(String).filter((a) => VALID_ASPECTS.has(a)).slice(0, 4)
        : [];
      const finalAsp = asp.length ? asp : ['fact'];
      const imp = clamp(Number.isFinite(Number(importance)) ? Number(importance) : 65, 1, 100);
      db.prepare(`
        INSERT INTO v7_notes(id, statement, aspects, subjects, topics, evidence_ids, conv_key, sensitive, l4, confidence, importance, valid_from, valid_to, status, supersedes, created_by, model, prompt_version, created_at, updated_at, legacy_kind, clarity, meta)
        VALUES (?, ?, ?, ?, '[]', ?, ?, 0, 0, 1, ?, ?, NULL, 'active', ?, ?, 'self', 'selfwrite-2', ?, ?, NULL, 'vivid', ?)
      `).run(id, body, JSON.stringify(finalAsp), JSON.stringify(subjects), JSON.stringify(evIds), convKey, imp, now, supersededTarget?.id || null, 'agent:' + agent, now, now, meta);
    } else {
      const due = due_at && Number.isFinite(Date.parse(due_at)) ? new Date(due_at).toISOString() : null;
      db.prepare(`
        INSERT INTO v7_threads(id, text, owner, cue, due_at, conv_key, sensitive, l4, status, evidence_ids, created_by, model, created_at, updated_at, clarity, meta)
        VALUES (?, ?, ?, ?, ?, ?, 0, 0, 'open', ?, ?, 'self', ?, ?, 'vivid', ?)
      `).run(id, body, ownerOf(evRows), q || null, due, convKey, JSON.stringify(evIds), 'agent:' + agent, now, now, meta);
    }

    if (supersededTarget) {
      if (k === 'note') {
        db.prepare("UPDATE v7_notes SET status='superseded', valid_to=?, updated_at=?, meta=? WHERE id=?").run(
          now, now, JSON.stringify({ ...supersededTarget.oldMeta, supersededBy: id, supersededAt: now }), supersededTarget.id
        );
      } else {
        db.prepare("UPDATE v7_threads SET status='superseded', updated_at=?, meta=? WHERE id=?").run(
          now, JSON.stringify({ ...supersededTarget.oldMeta, supersededBy: id, supersededAt: now }), supersededTarget.id
        );
      }
      db.prepare("DELETE FROM v7_vecs WHERE kind = ? AND target_id = ?").run(k, supersededTarget.id);
      db.prepare("INSERT OR IGNORE INTO v7_links(id, from_id, to_id, relation, weight, evidence_ids, created_by, model, created_at, meta) VALUES (?, ?, ?, 'supersedes', 1, ?, ?, 'self', ?, ?)")
        .run('ln_' + sha(`${id}|${supersededTarget.id}|supersedes`).slice(0, 24), id, supersededTarget.id, JSON.stringify(evIds), 'agent:' + agent, now, meta);
    }

    for (const eid of evIds) {
      db.prepare("INSERT OR IGNORE INTO v7_links(id, from_id, to_id, relation, weight, evidence_ids, created_by, model, created_at, meta) VALUES (?, ?, ?, 'derived_from', 1, ?, ?, 'self', ?, ?)")
        .run('ln_' + sha(`${id}|${eid}|derived_from`).slice(0, 24), id, eid, JSON.stringify([eid]), 'agent:' + agent, now, meta);
    }
    db.prepare('INSERT INTO v7_selfwrites(at, conv_key, kind, target_id, source_agent, evidence_ids, quote, embedded, meta) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)')
      .run(now, convKey, k, id, agent, JSON.stringify(evIds), q || null, meta);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }

  // 同步更新内存索引 & FTS5
  if (supersededTarget) {
    removeVecInMemory(db, k, supersededTarget.id);
    try { deleteFtsDoc(db, supersededTarget.id); } catch { /* ignore */ }
  }
  try {
    upsertFtsDoc(db, { docId: id, kind: k, convKey, speakerText: subjects.join(' '), bodyText: body });
  } catch { /* best effort */ }

  let embedded = false;
  if (embedFn) {
    try {
      const vec = await embedFn(body, { timeout: 2500 });
      if (vec && vec.length) {
        upsertVec(db, { kind: k, targetId: id, key: convKey, vec, now });
        embedded = true;
        try { db.prepare('UPDATE v7_selfwrites SET embedded = 1 WHERE target_id = ?').run(id); } catch { /* ignore */ }
      }
    } catch { /* repair timer backfills */ }
  }

  return { ok: true, deduped: false, kind: k, id, key: convKey, evidence_ids: evIds, superseded: supersededTarget?.id || null, embedded, created_at: now, agent };
}

export async function resolveAgentThread(db, {
  key,
  thread_id,
  status = 'done',
  note = '',
  due_at = null,
  source_agent = 'agent',
  embedFn = embedOne,
  now = new Date().toISOString(),
} = {}) {
  const convKey = String(key || '').trim();
  if (!/^(private|group):/.test(convKey)) throw bad(400, 'key must start with private: or group:');
  const tid = String(thread_id || '').trim();
  if (!tid) throw bad(400, 'thread_id required');
  const nextStatus = ['done', 'cancelled', 'rescheduled'].includes(status) ? status : null;
  if (!nextStatus) throw bad(400, 'status must be done, cancelled, or rescheduled');

  const row = db.prepare('SELECT id, text, owner, cue, due_at, conv_key, status, meta FROM v7_threads WHERE id = ?').get(tid);
  if (!row) throw bad(404, 'thread not found: ' + tid);
  if (row.conv_key !== convKey) throw bad(403, 'thread scope mismatch');

  const meta = parse(row.meta, {});
  const agent = cleanText(source_agent, 60) || 'agent';
  const noteClean = cleanText(note, 200);
  const nextMeta = {
    ...meta,
    resolvedBy: agent,
    resolvedAt: now,
    resolveAction: nextStatus,
    resolveNote: noteClean || null,
  };

  ensureSelfwriteTable(db);
  if (nextStatus === 'rescheduled') {
    const newDue = due_at && Number.isFinite(Date.parse(due_at)) ? new Date(due_at).toISOString() : row.due_at;
    const newText = noteClean ? `${row.text}（更新：${noteClean}）`.slice(0, 480) : row.text;
    db.prepare("UPDATE v7_threads SET text = ?, due_at = ?, updated_at = ?, meta = ? WHERE id = ?")
      .run(newText, newDue, now, JSON.stringify(nextMeta), tid);
    try { upsertFtsDoc(db, { docId: tid, kind: 'thread', convKey, speakerText: row.owner || '', bodyText: newText }); } catch { /* ignore */ }
    if (embedFn) {
      try {
        const vec = await embedFn(newText, { timeout: 2500 });
        if (vec && vec.length) upsertVec(db, { kind: 'thread', targetId: tid, key: convKey, vec, now });
      } catch { /* ignore */ }
    }
  } else {
    db.prepare("UPDATE v7_threads SET status = ?, updated_at = ?, meta = ? WHERE id = ?")
      .run(nextStatus, now, JSON.stringify(nextMeta), tid);
    db.prepare("DELETE FROM v7_vecs WHERE kind = 'thread' AND target_id = ?").run(tid);
    removeVecInMemory(db, 'thread', tid);
    try { deleteFtsDoc(db, tid); } catch { /* ignore */ }
  }

  db.prepare('INSERT INTO v7_selfwrites(at, conv_key, kind, target_id, source_agent, evidence_ids, quote, embedded, meta) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)')
    .run(now, convKey, 'thread_resolve', tid, agent, '[]', noteClean || null, JSON.stringify({ status: nextStatus, note: noteClean }));

  return { ok: true, id: tid, key: convKey, status: nextStatus, note: noteClean || null, updated_at: now };
}
