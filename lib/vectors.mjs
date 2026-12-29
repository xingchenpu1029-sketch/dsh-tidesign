// 新记忆引擎自有向量表 v7_vecs（episode / note / thread / chunk / session）
// 0.8.0 升级：upsertVec 与向量清理实时同步内存连续矩阵 vec-index.mjs，新增 chunk/session 增量向量化。

import {
  upsertVecInMemory,
  removeVecInMemory,
  searchVecMatrix,
} from './vec-index.mjs';

const VECTOR_MIN_COSINE = Number(process.env.NEXT_VECTOR_MIN_COSINE || 0.58);

function tableExists(db, name) {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
    );
  } catch {
    return false;
  }
}

function tableColumns(db, name) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map((c) => c.name));
  } catch {
    return new Set();
  }
}

export function toBlob(vec) {
  const f = Float32Array.from(vec);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength);
}

export function fromBlob(buf) {
  if (!buf) return null;
  const b = Buffer.from(buf);
  const out = new Float32Array(Math.floor(b.length / 4));
  for (let i = 0; i < out.length; i += 1) {
    out[i] = b.readFloatLE(i * 4);
  }
  return out;
}

export function upsertVec(
  db,
  { kind, targetId, key, vec, model = 'bge-m3', now = new Date().toISOString() },
) {
  if (!vec || !vec.length) return false;
  db.prepare(
    `INSERT OR REPLACE INTO v7_vecs(kind, target_id, conv_key, model, dim, vec, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(kind, targetId, key ?? null, model, vec.length, toBlob(vec), now);

  try {
    upsertVecInMemory(db, { kind, targetId, key: key ?? null, vec });
  } catch {
    // best effort in-memory sync
  }
  return true;
}

export function deleteVec(db, kind, targetId) {
  if (!db || !kind || targetId == null) return false;
  try {
    db.prepare('DELETE FROM v7_vecs WHERE kind = ? AND target_id = ?').run(kind, String(targetId));
  } catch {
    // ignore if table absent
  }
  try {
    removeVecInMemory(db, kind, targetId);
  } catch {
    // best effort in-memory sync
  }
  return true;
}

export function searchVectors(
  db,
  { kind, key, queryVec, limit = 20, minScore = VECTOR_MIN_COSINE } = {},
) {
  if (!queryVec || !key) return [];
  return searchVecMatrix(db, {
    kind,
    key: String(key),
    includeNullKey: false,
    queryVec,
    limit,
    minScore,
  }).map(({ id, score }) => ({ id, score }));
}

export async function embedEpisode(db, id, embedFn) {
  const row = db
    .prepare('SELECT id, conv_key, text, sensitive, l4, clarity FROM v7_episodes WHERE id = ?')
    .get(id);
  if (!row || row.sensitive || row.l4 || row.clarity === 'forgotten') return false;
  const v = await embedFn(row.text);
  if (!v) return false;
  return upsertVec(db, { kind: 'episode', targetId: row.id, key: row.conv_key, vec: v });
}

export async function embedOpenThreads(db, { key = null, embedFn, limit = null } = {}) {
  try {
    const stale = db
      .prepare(
        "SELECT target_id FROM v7_vecs WHERE kind = 'thread' AND target_id NOT IN (SELECT id FROM v7_threads WHERE status = 'open')",
      )
      .all();
    if (stale.length) {
      db.prepare(
        "DELETE FROM v7_vecs WHERE kind = 'thread' AND target_id NOT IN (SELECT id FROM v7_threads WHERE status = 'open')",
      ).run();
      for (const s of stale) {
        removeVecInMemory(db, 'thread', s.target_id);
      }
    }
  } catch {
    // ignore
  }

  let sql = `
    SELECT t.id, t.conv_key, t.text, t.cue
    FROM v7_threads t
    LEFT JOIN v7_vecs v ON v.kind = 'thread' AND v.target_id = t.id
    WHERE t.status = 'open'
      AND t.sensitive = 0
      AND t.l4 = 0
      AND COALESCE(t.clarity, 'vivid') <> 'forgotten'
      AND v.target_id IS NULL
  `;
  const params = [];
  if (key) {
    sql += ' AND t.conv_key = ?';
    params.push(String(key));
  }
  sql += ' ORDER BY t.created_at ASC';
  if (limit) {
    sql += ' LIMIT ?';
    params.push(Number(limit));
  }

  const rows = db.prepare(sql).all(...params);
  let n = 0;
  let fails = 0;
  for (const r of rows) {
    try {
      const v = await embedFn(`${String(r.text || '')} ${String(r.cue || '')}`.trim());
      if (v) {
        upsertVec(db, { kind: 'thread', targetId: r.id, key: r.conv_key, vec: v });
        n += 1;
        fails = 0;
      }
    } catch {
      fails += 1;
      if (fails >= 2) break;
    }
  }
  return n;
}

export async function embedActiveNotes(db, { key = null, embedFn, limit = null } = {}) {
  let sql = `
    SELECT n.id, n.conv_key, n.statement
    FROM v7_notes n
    LEFT JOIN v7_vecs v ON v.kind = 'note' AND v.target_id = n.id
    WHERE n.status = 'active'
      AND n.sensitive = 0
      AND n.l4 = 0
      AND COALESCE(n.clarity, 'vivid') <> 'forgotten'
      AND v.target_id IS NULL
  `;
  const params = [];
  if (key) {
    sql += ' AND n.conv_key = ?';
    params.push(String(key));
  }
  sql += ' ORDER BY n.created_at ASC';
  if (limit) {
    sql += ' LIMIT ?';
    params.push(Number(limit));
  }

  const rows = db.prepare(sql).all(...params);
  let n = 0;
  let fails = 0;
  for (const r of rows) {
    try {
      const v = await embedFn(r.statement);
      if (v) {
        upsertVec(db, { kind: 'note', targetId: r.id, key: r.conv_key, vec: v });
        n += 1;
        fails = 0;
      }
    } catch {
      fails += 1;
      if (fails >= 2) break;
    }
  }
  return n;
}

export async function embedMissingEpisodes(db, { key = null, embedFn, limit = 64 } = {}) {
  let sql = `
    SELECT e.id, e.conv_key, e.text
    FROM v7_episodes e
    LEFT JOIN v7_vecs v ON v.kind = 'episode' AND v.target_id = e.id
    WHERE e.sensitive = 0
      AND e.l4 = 0
      AND COALESCE(e.clarity, 'vivid') <> 'forgotten'
      AND v.target_id IS NULL
  `;
  const params = [];
  if (key) {
    sql += ' AND e.conv_key = ?';
    params.push(String(key));
  }
  sql += ' ORDER BY e.created_at ASC LIMIT ?';
  params.push(Math.max(1, Number(limit) || 64));

  const rows = db.prepare(sql).all(...params);
  let n = 0;
  let fails = 0;
  for (const r of rows) {
    try {
      const v = await embedFn(r.text);
      if (v) {
        upsertVec(db, { kind: 'episode', targetId: r.id, key: r.conv_key, vec: v });
        n += 1;
        fails = 0;
      }
    } catch {
      fails += 1;
      if (fails >= 2) break;
    }
  }
  return n;
}

export async function embedMissingChunks(db, { key = null, embedFn, limit = 64 } = {}) {
  if (!embedFn || !tableExists(db, 'v7_chunks') || !tableExists(db, 'v7_notes')) {
    return 0;
  }

  const chunkCols = tableColumns(db, 'v7_chunks');
  const textCol = chunkCols.has('text') ? 'c.text' : chunkCols.has('content') ? 'c.content' : null;
  if (!textCol) return 0;

  const keyExpr = chunkCols.has('conv_key') ? 'COALESCE(c.conv_key, n.conv_key)' : 'n.conv_key';
  const orderCol = chunkCols.has('created_at') ? 'c.created_at' : 'c.rowid';

  let sql = `
    SELECT c.id, ${keyExpr} AS conv_key, ${textCol} AS text
    FROM v7_chunks c
    JOIN v7_notes n ON n.id = c.note_id
    LEFT JOIN v7_vecs v ON v.kind = 'chunk' AND v.target_id = c.id
    WHERE n.status = 'active'
      AND n.sensitive = 0
      AND n.l4 = 0
      AND COALESCE(n.clarity, 'vivid') <> 'forgotten'
      AND v.target_id IS NULL
  `;
  const params = [];
  if (key) {
    sql += ` AND ${keyExpr} = ?`;
    params.push(String(key));
  }
  sql += ` ORDER BY ${orderCol} ASC LIMIT ?`;
  params.push(Math.max(1, Number(limit) || 64));

  const rows = db.prepare(sql).all(...params);
  let n = 0;
  let fails = 0;
  for (const r of rows) {
    if (!r.text || !String(r.text).trim()) continue;
    try {
      const v = await embedFn(String(r.text));
      if (v) {
        upsertVec(db, { kind: 'chunk', targetId: r.id, key: r.conv_key, vec: v });
        n += 1;
        fails = 0;
      }
    } catch {
      fails += 1;
      if (fails >= 2) break;
    }
  }
  return n;
}

export async function embedMissingSessions(db, { key = null, embedFn, limit = 64 } = {}) {
  if (!embedFn || !tableExists(db, 'v7_sessions')) {
    return 0;
  }

  const sCols = tableColumns(db, 'v7_sessions');
  const conds = ['v.target_id IS NULL'];
  if (sCols.has('status')) conds.push("s.status = 'active'");
  if (sCols.has('sensitive')) conds.push('s.sensitive = 0');
  if (sCols.has('l4')) conds.push('s.l4 = 0');
  if (sCols.has('clarity')) conds.push("COALESCE(s.clarity, 'vivid') <> 'forgotten'");

  const selectCols = ['s.id'];
  for (const col of ['conv_key', 'title', 'digest', 'summary', 'text', 'transcript']) {
    if (sCols.has(col)) selectCols.push(`s.${col}`);
  }
  const orderCol = sCols.has('end_at')
    ? 's.end_at'
    : sCols.has('created_at')
      ? 's.created_at'
      : 's.rowid';

  const params = [];
  if (key && sCols.has('conv_key')) {
    conds.push('s.conv_key = ?');
    params.push(String(key));
  }
  params.push(Math.max(1, Number(limit) || 64));

  const sql = `
    SELECT ${selectCols.join(', ')}
    FROM v7_sessions s
    LEFT JOIN v7_vecs v ON v.kind = 'session' AND v.target_id = s.id
    WHERE ${conds.join(' AND ')}
    ORDER BY ${orderCol} ASC
    LIMIT ?
  `;

  const rows = db.prepare(sql).all(...params);
  let n = 0;
  let fails = 0;
  for (const r of rows) {
    const parts = [r.title, r.digest, r.summary, r.text]
      .filter(Boolean)
      .map((x) => String(x).trim());
    if (!parts.length && r.transcript) {
      parts.push(String(r.transcript).slice(0, 1500));
    }
    const inputText = parts.join(' ').trim();
    if (!inputText) continue;

    try {
      const v = await embedFn(inputText);
      if (v) {
        upsertVec(db, { kind: 'session', targetId: r.id, key: r.conv_key ?? null, vec: v });
        n += 1;
        fails = 0;
      }
    } catch {
      fails += 1;
      if (fails >= 2) break;
    }
  }
  return n;
}
