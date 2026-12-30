// 潮信 0.8.0 双通道原文接入：
//   1. ingestLiveEpisode  — 桥接毫秒级实时直推（POST /api/next/ingest），消除 10.5 分钟写入延迟
//   2. syncVectorMemory   — vector-memory.jsonl 30s 增量兜底对账（与直推 100% 幂等去重）
// 写路径统一双层 L4/NSFW 防护（强化正则 + bge-m3 原型质心向量），实时维护 FTS5 与常驻内存向量矩阵。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isL4Text, isSensitiveText, loadL4Centroids, isL4ByPrototype } from './privacy-l4.mjs';
import { embedEpisode, upsertVec } from './vectors.mjs';
import { embedOne } from './embed.mjs';
import { upsertFtsDoc, deleteFtsDoc } from './fts-index.mjs';
import { removeVecInMemory } from './vec-index.mjs';
import { runWithBudget } from './stage-budget.mjs';
import { getRuntimeConfig } from './runtime-config.mjs';
import { sha, sha1 } from './utils.mjs';

export const DEFAULT_VM_PATH = '';

const fixText = (s) => String(s || '')
  .replace(/^\uFEFF/, '')
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
  .replace(/\r\n?/g, '\n')
  .trim();

export function getSyncState(db) {
  try {
    const r = db.prepare("SELECT v FROM v7_meta WHERE k='vector_sync_state'").get();
    if (!r) return { offset: 0, lines: 0 };
    const s = JSON.parse(r.v || '{}');
    return s && typeof s === 'object' ? s : { offset: 0, lines: 0 };
  } catch {
    return { offset: 0, lines: 0 };
  }
}

function setSyncState(db, st) {
  db.prepare('INSERT INTO v7_meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v')
    .run('vector_sync_state', JSON.stringify(st));
}

function speakerTokensForEpisode(speaker, speakerName) {
  const cfg = getRuntimeConfig();
  const parts = [];
  if (speaker === 'owner') parts.push(cfg.ownerAliases.join(' '));
  else if (speaker === 'self') parts.push(cfg.assistantAliases.join(' '));
  if (speakerName) parts.push(String(speakerName).slice(0, 60));
  return parts.join(' ').trim();
}

function mapRecord(o, now) {
  const id = String(o.id || '');
  if (!id || id.startsWith('botmem_') || id.startsWith('profile_')) return null;
  const text = fixText(o.text);
  if (!text) return null;
  const tags = Array.isArray(o.tags) ? o.tags.map(String) : [];
  const l4 = isL4Text(text) || tags.includes('*L4') || o.l4 === true || Number(o.l4) === 1;
  const sens = l4 || isSensitiveText(text) || o.sensitive === true || Number(o.sensitive) === 1;
  const isPublicFeed = o.platform === 'feed' || o.platform === 'web' || o.platform === 'bili' || String(o.source || '').startsWith('web_') || String(o.source || '').startsWith('bili-');
  let conv = String(o.conversationKey || o.key || '');
  if (isPublicFeed) conv = '';
  else if (!conv) conv = getRuntimeConfig().defaultKey;
  const source = String(o.source || 'vector_memory').slice(0, 40);
  const platform = String(o.platform || (isPublicFeed ? 'web' : 'chat')).slice(0, 20);
  const speaker = o.speaker === 'self' || o.isSelf === true
    ? 'self'
    : (o.speaker === 'owner' || o.isOwner === true ? 'owner' : 'member');
  const privacy = sens ? 'sensitive' : (conv.startsWith('group:') ? 'group' : (isPublicFeed ? 'public' : 'private'));
  const speakerName = String(o.speakerName || (typeof o.speaker === 'string' && !['owner', 'self', 'member'].includes(o.speaker) ? o.speaker : '')).slice(0, 80);
  const meta = {
    legacyRaw: true,
    rawFrom: o.rawFrom || 'live_vector_sync',
    oldId: id,
    oldSource: source,
    tags: tags.slice(0, 20),
    speakerName,
    senderId: String(o.senderId || ''),
    groupId: String(o.groupId || ''),
    seq: String(o.seq || ''),
    messageId: String(o.messageId || ''),
    isOwner: speaker === 'owner' || o.isOwner === true,
    isSelf: speaker === 'self' || o.isSelf === true,
    importance: Number(o.importance) || null,
  };
  return {
    id,
    text,
    created_at: String(o.createdAt || o.at || new Date(now).toISOString()),
    conv_key: conv || null,
    speaker,
    speakerName,
    source,
    platform,
    privacy,
    sensitive: sens ? 1 : 0,
    l4: l4 ? 1 : 0,
    meta,
  };
}

/**
 * 毫秒级实时直推写入（由外部桥接、智能体或 MCP 工具在收发消息时异步调用）。
 * 与外部 JSONL 对账使用相同的确定性 vm_* ID，完全幂等，避免重复入库。
 */
export async function ingestLiveEpisode(db, payload = {}, { embedFn = embedOne, embedBudgetMs = 2500, now = Date.now() } = {}) {
  const text = fixText(payload.text || payload.content || '');
  if (!text) return { ok: false, error: 'text required' };
  const createdAt = String(payload.at || payload.createdAt || new Date(now).toISOString());
  const platform = String(payload.platform || 'chat').slice(0, 20);
  const senderId = String(payload.senderId || (payload.isSelf ? 'self' : '') || '');
  const dateOnly = createdAt.slice(0, 10);
  const id = String(payload.id || '').trim() || ('vm_' + sha1(`${platform}|${senderId}|${dateOnly}|${text}`).slice(0, 20));

  const m = mapRecord({
    ...payload,
    id,
    text,
    createdAt,
    platform,
    conversationKey: payload.key || payload.conversationKey || '',
    rawFrom: 'bridge_realtime_ingest',
  }, now);
  if (!m) return { ok: false, error: 'ignored_record' };

  const exists = db.prepare('SELECT 1 AS x FROM v7_episodes WHERE id = ? LIMIT 1').get(m.id);
  if (exists) {
    return { ok: true, id: m.id, inserted: false, deduped: true, sensitive: Boolean(m.sensitive), l4: Boolean(m.l4), embedded: false };
  }

  // 防短时间内同会话同文本重复直推（如桥接与 JSONL 毫秒级 ID 差异）
  if (m.conv_key) {
    const recentSame = db.prepare("SELECT id FROM v7_episodes WHERE conv_key = ? AND text = ? AND created_at >= ? LIMIT 1")
      .get(m.conv_key, m.text, new Date(now - 5 * 60_000).toISOString());
    if (recentSame) {
      return { ok: true, id: recentSame.id, inserted: false, deduped: true, sensitive: Boolean(m.sensitive), l4: Boolean(m.l4), embedded: false };
    }
  }

  const nowIso = new Date(now).toISOString();
  const res = db.prepare(`
    INSERT OR IGNORE INTO v7_episodes(id, old_id, text, created_at, conv_key, speaker, source, platform, privacy, sensitive, l4, clarity, meta, source_hash, ingested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'vivid', ?, ?, ?)
  `).run(
    m.id, m.id, m.text, m.created_at, m.conv_key, m.speaker, m.source, m.platform,
    m.privacy, m.sensitive, m.l4, JSON.stringify(m.meta), sha('rt|' + m.id + '|' + m.text), nowIso
  );
  const inserted = Number(res.changes) > 0;
  if (!inserted) {
    return { ok: true, id: m.id, inserted: false, deduped: true, sensitive: Boolean(m.sensitive), l4: Boolean(m.l4), embedded: false };
  }

  let embedded = false;
  let flaggedByProto = false;
  if (!m.sensitive && !m.l4) {
    if (embedFn) {
      try {
        const r = await runWithBudget(() => embedFn(m.text, { timeout: embedBudgetMs }), embedBudgetMs);
        const vec = (!r.timedOut && !r.error) ? r.value : null;
        if (vec && vec.length) {
          // 双层 L4 向量原型守卫：命中高阈值时直接隐藏，不存向量也不进 FTS
          const centroids = loadL4Centroids(db);
          const proto = centroids.length ? isL4ByPrototype(vec, centroids, 0.84) : { hit: false, maxSim: 0 };
          if (proto.hit) {
            flaggedByProto = true;
            m.sensitive = 1;
            m.l4 = 1;
            db.prepare("UPDATE v7_episodes SET sensitive = 1, l4 = 1, privacy = 'sensitive' WHERE id = ?").run(m.id);
            removeVecInMemory(db, 'episode', m.id);
            try { deleteFtsDoc(db, m.id); } catch { /* ignore */ }
          } else {
            upsertVec(db, { kind: 'episode', targetId: m.id, key: m.conv_key, vec, now: nowIso });
            embedded = true;
          }
        }
      } catch { /* repair timer will backfill */ }
    }
    if (!flaggedByProto) {
      try {
        upsertFtsDoc(db, {
          docId: m.id,
          kind: 'episode',
          convKey: m.conv_key || '',
          speakerText: speakerTokensForEpisode(m.speaker, m.speakerName),
          bodyText: m.text,
        });
      } catch { /* best effort */ }
    }
  }

  return { ok: true, id: m.id, inserted: true, sensitive: Boolean(m.sensitive), l4: Boolean(m.l4), flaggedByProto, embedded };
}

export async function syncVectorMemory(db, { path: filePath = null, now = Date.now(), embed = true, embedFn = null, maxLines = 5000 } = {}) {
  const resolvedPath = filePath || getRuntimeConfig().sync.vectorJsonlPath || '';
  if (!resolvedPath) {
    return { ok: true, skipped: true, reason: 'no_jsonl_configured', scanned: 0, lines: 0, inserted: 0, updated: 0, sensitive: 0, embedded: 0 };
  }
  let stat;
  try { stat = fs.statSync(resolvedPath); } catch {
    return { ok: true, skipped: true, reason: 'missing_file', path: resolvedPath, scanned: 0, lines: 0, inserted: 0, updated: 0, sensitive: 0, embedded: 0 };
  }
  const prev = getSyncState(db);
  let offset = Number(prev.offset) || 0;
  if (offset < 0 || offset > stat.size || (prev.ino && stat.ino && prev.ino !== stat.ino)) offset = 0;

  const len = Math.max(0, stat.size - offset);
  let chunk = Buffer.alloc(0);
  if (len > 0) {
    const fd = fs.openSync(resolvedPath, 'r');
    try {
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, offset);
      chunk = buf.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
  }

  const lastNl = chunk.lastIndexOf(0x0a);
  if (lastNl < 0) {
    try {
      const rotated = offset === 0 && Number(prev.offset || 0) > stat.size;
      const st = Object.assign({}, prev, {
        offset,
        lines: rotated ? 0 : (Number(prev.lines) || 0),
        ino: stat.ino || prev.ino || null,
        at: new Date(now).toISOString(),
        size: stat.size,
        lastRun: { lines: 0, inserted: 0, sensitive: 0, skipped: 0, embedded: 0, embedErrors: 0, queued: 0 },
      });
      setSyncState(db, st);
    } catch { /* ignore */ }
    return { ok: true, scanned: 0, lines: 0, inserted: 0, updated: 0, sensitive: 0, skipped: 0, embedded: 0, embedErrors: 0, queued: 0, offset };
  }

  const complete = chunk.subarray(0, lastNl + 1);
  const text = complete.toString('utf8').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const exists = db.prepare('SELECT 1 AS x FROM v7_episodes WHERE id = ? LIMIT 1');
  const ins = db.prepare(`
    INSERT OR IGNORE INTO v7_episodes(id, old_id, text, created_at, conv_key, speaker, source, platform, privacy, sensitive, l4, clarity, meta, source_hash, ingested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'vivid', ?, ?, ?)
  `);

  let inserted = 0, sensitive = 0, skipped = 0, processed = 0;
  const newRows = [];
  const nowIso = new Date(now).toISOString();

  db.exec('BEGIN');
  try {
    for (const line of lines) {
      if (processed >= maxLines) break;
      processed += 1;
      let o;
      try { o = JSON.parse(line); } catch { skipped += 1; continue; }
      const m = mapRecord(o, now);
      if (!m) { skipped += 1; continue; }
      if (exists.get(m.id)) { skipped += 1; continue; }
      const res = ins.run(
        m.id, m.id, m.text, m.created_at, m.conv_key, m.speaker, m.source, m.platform,
        m.privacy, m.sensitive, m.l4, JSON.stringify(m.meta), sha('live|' + m.id + '|' + m.text), nowIso
      );
      if (Number(res.changes) > 0) {
        inserted += 1;
        if (m.sensitive) sensitive += 1;
        else newRows.push(m);
      } else {
        skipped += 1;
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }

  // FTS5 实时索引 + 嵌入向量 + L4 原型复核
  let embedded = 0, embedErrors = 0;
  const centroids = loadL4Centroids(db);
  for (const m of newRows) {
    let blocked = false;
    if (embed) {
      let ok = false;
      for (let attempt = 1; attempt <= 3 && !ok; attempt += 1) {
        try {
          const fn = embedFn || embedOne;
          const vec = await fn(m.text);
          if (vec && vec.length) {
            if (centroids.length && isL4ByPrototype(vec, centroids, 0.84).hit) {
              blocked = true;
              sensitive += 1;
              db.prepare("UPDATE v7_episodes SET sensitive = 1, l4 = 1, privacy = 'sensitive' WHERE id = ?").run(m.id);
              ok = true;
            } else {
              upsertVec(db, { kind: 'episode', targetId: m.id, key: m.conv_key, vec, now: nowIso });
              embedded += 1;
              ok = true;
            }
          } else if (attempt < 3) {
            await new Promise((res) => setTimeout(res, 400 * attempt));
          }
        } catch {
          if (attempt < 3) await new Promise((res) => setTimeout(res, 400 * attempt));
        }
      }
      if (!ok) embedErrors += 1;
    }
    if (!blocked) {
      try {
        upsertFtsDoc(db, {
          docId: m.id,
          kind: 'episode',
          convKey: m.conv_key || '',
          speakerText: speakerTokensForEpisode(m.speaker, m.speakerName),
          bodyText: m.text,
        });
      } catch { /* best effort */ }
    }
  }

  const newOffset = offset + complete.length;
  const st = Object.assign({}, prev, {
    offset: newOffset,
    lines: (Number(prev.lines) || 0) + processed,
    size: stat.size,
    at: nowIso,
    lastRun: { lines: processed, inserted, sensitive, skipped, embedded, embedErrors, queued: 0 },
  });
  try { setSyncState(db, st); } catch { /* ignore */ }
  return {
    ok: true,
    scanned: processed,
    lines: processed,
    inserted,
    updated: 0,
    sensitive,
    skipped,
    embedded,
    embedErrors,
    queued: 0,
    offset: newOffset,
    totalOffset: stat.size,
  };
}
