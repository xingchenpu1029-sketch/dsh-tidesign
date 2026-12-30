// dreamer.mjs —— 潮信 0.9.1 离线做梦整理引擎（定时 Nightly + 夜间关机自动补跑 Catch-Up）
// 核心约束：
//   1. 适配夜间关机作息：默认 catchup 模式在 nightlyHour 定时触发，关机错过后次日启动满 180s 自动补跑（ageHours >= 20）。
//   2. 白天对话 0 VRAM / ¥0 外部 LLM API 花销，步间 setImmediate 让出事件循环确保线上聊天低延迟。
//   3. 严格无损（purged 恒为 0，绝不物理删除任何 v7_episodes / v7_notes / v7_threads，绝不自动标记 forgotten）。
//   4. 可选本地 Ollama 小模型反思插槽（默认关闭；启用前检测本地生图队列防显存碰撞，且强制 keep_alive: 0 用完即卸）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getMeta, setMeta } from './schema.mjs';
import { decayV7, autoPinCoreNotes, getMaintenanceConfig } from './decay.mjs';
import {
  sliceLongNotes,
  buildSessions,
  autoDistillRecent,
  buildAssociativeLinks,
  auditLeakedL4,
  buildL4Centroids,
} from './automaton.mjs';
import { embedOne } from './embed.mjs';
import { upsertVec } from './vectors.mjs';
import { ensureVecIndex, getVecFromMemory, removeVecInMemory, searchVecMatrix } from './vec-index.mjs';
import { upsertFtsDoc, deleteFtsDoc } from './fts-index.mjs';
import { isSensitiveText } from './privacy-l4.mjs';
import { getRuntimeConfig } from './runtime-config.mjs';

export const DREAMER_VERSION = '0.9.2';
export const REVERSAL_CUE_RE = /(改了|换了|不再|现在改|以后不|其实不是|搬家|毕业了|弃坑|退游|改叫|不爱吃了|不喜欢了|已经换)/;

const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const BOOT_GRACE_SEC = 180;
const CATCHUP_AGE_HOURS = 20;
const DEFAULT_LOG_DIR = process.env.TIDESIGN_LOG_DIR || path.join(os.homedir(), '.dsh', 'memory-galaxy');
const VALID_ASPECTS = new Set(['identity', 'preference', 'emotion', 'promise', 'plan', 'opinion', 'fact', 'event']);

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const yieldTick = () => new Promise((r) => setImmediate(r));

function safeJson(raw, fb) {
  if (raw && typeof raw === 'object') return raw;
  try {
    const v = JSON.parse(raw || '');
    return v == null ? fb : v;
  } catch {
    return fb;
  }
}

function isPinnedMeta(meta) {
  return Boolean(meta && (meta.pinned === true || Number(meta.pinned) === 1));
}

function localDateKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function tableExists(db, name) {
  try {
    return Boolean(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get(name));
  } catch {
    return false;
  }
}

function safeCount(db, sql, ...params) {
  try {
    return Number(db.prepare(sql).get(...params)?.n || 0);
  } catch {
    return 0;
  }
}

// =============================================================================
// 0. 定时与关机补跑调度器（定时 Nightly + 自动补跑 Catch-Up）
// =============================================================================
export function shouldRunDream(db, { now = Date.now(), bootUptimeSec = 999 } = {}) {
  const nowMs = Number(now) || Date.now();
  const uptime = Number.isFinite(Number(bootUptimeSec)) ? Number(bootUptimeSec) : 999;
  const conf = getMaintenanceConfig(db);
  const mode = conf.mode;
  const nightlyHour = conf.nightlyHour;

  const lastIso = getMeta(db, 'last_dream_at') || getMeta(db, 'last_decay_at') || null;
  const lastMs = lastIso ? (Date.parse(lastIso) || 0) : 0;
  const ageHours = lastMs > 0
    ? Math.max(0, Math.round(((nowMs - lastMs) / HOUR_MS) * 10) / 10)
    : null;
  const effectiveAgeHours = lastMs > 0 ? Math.max(0, (nowMs - lastMs) / HOUR_MS) : Infinity;

  const localHour = new Date(nowMs).getHours();
  const ranToday = lastMs > 0 && localDateKey(lastMs) === localDateKey(nowMs);

  if (mode === 'off') {
    return { shouldRun: false, reason: 'mode=off', mode, nightlyHour, localHour, lastDreamAt: lastIso, ageHours };
  }

  if (uptime < BOOT_GRACE_SEC) {
    return {
      shouldRun: false,
      reason: 'boot_grace_180s',
      mode,
      nightlyHour,
      localHour,
      bootUptimeSec: Math.round(uptime),
      lastDreamAt: lastIso,
      ageHours,
    };
  }

  if (mode === 'nightly') {
    const hourDiff = (localHour - nightlyHour + 24) % 24;
    const inWindow = hourDiff >= 0 && hourDiff <= 3;
    if (inWindow && !ranToday) {
      return {
        shouldRun: true,
        trigger: 'nightly_window',
        reason: 'nightly_window',
        mode,
        nightlyHour,
        localHour,
        lastDreamAt: lastIso,
        ageHours,
      };
    }
    return {
      shouldRun: false,
      reason: ranToday ? 'already_ran_today' : 'outside_nightly_window',
      mode,
      nightlyHour,
      localHour,
      lastDreamAt: lastIso,
      ageHours,
    };
  }

  // mode === 'catchup'（夜间关机默认补跑策略）
  if (localHour === nightlyHour && !ranToday) {
    return {
      shouldRun: true,
      trigger: 'nightly_window',
      reason: 'nightly_window',
      mode,
      nightlyHour,
      localHour,
      lastDreamAt: lastIso,
      ageHours,
    };
  }

  if (effectiveAgeHours >= CATCHUP_AGE_HOURS) {
    return {
      shouldRun: true,
      trigger: 'poweroff_catchup',
      reason: 'poweroff_catchup',
      mode,
      nightlyHour,
      localHour,
      lastDreamAt: lastIso,
      ageHours,
    };
  }

  return {
    shouldRun: false,
    reason: 'fresh_within_20h',
    mode,
    nightlyHour,
    localHour,
    lastDreamAt: lastIso,
    ageHours,
  };
}

// =============================================================================
// Stage 1 — 语义近重复小记无损融合（cos >= 0.90，绝不物理删除，purged 恒 0）
// =============================================================================
function pickDuplicateWinner(a, b, pinA, pinB) {
  if (pinA !== pinB) return pinA ? [a, b] : [b, a];
  const impA = Number(a.importance) || 50;
  const impB = Number(b.importance) || 50;
  if (impA !== impB) return impA > impB ? [a, b] : [b, a];
  const lenA = String(a.statement || '').trim().length;
  const lenB = String(b.statement || '').trim().length;
  if (lenA !== lenB) return lenA > lenB ? [a, b] : [b, a];
  const tsA = Date.parse(a.created_at || '') || 0;
  const tsB = Date.parse(b.created_at || '') || 0;
  if (tsA !== tsB) return tsA > tsB ? [a, b] : [b, a];
  return String(a.id) < String(b.id) ? [a, b] : [b, a];
}

export function consolidateDuplicateNotes(db, {
  cosThreshold = 0.90,
  maxMerges = 25,
  dryRun = false,
  now = Date.now(),
} = {}) {
  const nowIso = new Date(Number(now) || Date.now()).toISOString();
  try { ensureVecIndex(db, { kinds: ['note'] }); } catch { /* ignore */ }

  const notes = db.prepare(`
    SELECT id, statement, aspects, subjects, topics, evidence_ids, conv_key,
           importance, confidence, created_at, updated_at, supersedes, clarity, meta
    FROM v7_notes
    WHERE status = 'active' AND sensitive = 0 AND l4 = 0
      AND conv_key IS NOT NULL AND conv_key <> ''
    ORDER BY importance DESC, created_at DESC
  `).all();

  if (notes.length < 2) {
    return { ok: true, dryRun: !!dryRun, scanned: notes.length, merged: 0, maxMerges, cosThreshold, purged: 0, sample: [] };
  }

  // 加载已存在的同事件 / 替代边，避免重复处理；不排斥 related 边（automaton 0.78 已连过）
  const linkedPairs = new Set();
  try {
    const existingLinks = db.prepare("SELECT from_id, to_id FROM v7_links WHERE relation IN ('same_event', 'supersedes')").all();
    for (const l of existingLinks) {
      const pk = l.from_id < l.to_id ? `${l.from_id}|${l.to_id}` : `${l.to_id}|${l.from_id}`;
      linkedPairs.add(pk);
    }
  } catch { /* ignore */ }

  const noteMap = new Map();
  for (const n of notes) {
    noteMap.set(n.id, {
      ...n,
      _meta: safeJson(n.meta, {}),
      _ev: safeJson(n.evidence_ids, []),
    });
  }

  const consumed = new Set();
  const seenPairs = new Set();
  const plan = [];

  for (const rawA of notes) {
    if (plan.length >= maxMerges) break;
    if (consumed.has(rawA.id)) continue;
    const a = noteMap.get(rawA.id);
    const vec = getVecFromMemory(db, 'note', a.id);
    if (!vec) continue;

    const hits = searchVecMatrix(db, {
      kind: 'note',
      key: a.conv_key,
      queryVec: vec,
      limit: 8,
      minScore: cosThreshold,
    });

    for (const h of hits) {
      if (plan.length >= maxMerges) break;
      if (h.id === a.id || h.score < cosThreshold) continue;
      if (consumed.has(h.id) || consumed.has(a.id)) continue;

      const b = noteMap.get(h.id);
      if (!b || b.conv_key !== a.conv_key) continue;

      const pk = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
      if (seenPairs.has(pk) || linkedPairs.has(pk)) continue;
      seenPairs.add(pk);

      const pinA = isPinnedMeta(a._meta);
      const pinB = isPinnedMeta(b._meta);
      // 两条均已置顶的核心记忆不自动融合
      if (pinA && pinB) continue;

      const [winner, loser] = pickDuplicateWinner(a, b, pinA, pinB);
      consumed.add(loser.id);

      const cos = Number(h.score.toFixed(4));
      const unionEv = [...new Set([
        ...(Array.isArray(winner._ev) ? winner._ev : []),
        ...(Array.isArray(loser._ev) ? loser._ev : []),
      ].map(String).filter(Boolean))];

      const prevImp = Number(winner.importance) || 50;
      const nextImp = Math.max(prevImp, Math.min(92, prevImp + 3));
      const nextSupersedes = winner.supersedes || loser.id;

      const mergedFrom = Array.isArray(winner._meta.mergedFrom) ? [...winner._meta.mergedFrom] : [];
      if (!mergedFrom.includes(loser.id)) mergedFrom.push(loser.id);
      const mergedNotes = Array.isArray(winner._meta.mergedNotes) ? [...winner._meta.mergedNotes] : [];
      if (!mergedNotes.some((x) => x && x.id === loser.id)) {
        mergedNotes.push({
          id: loser.id,
          statement: String(loser.statement || '').slice(0, 220),
          cos,
          at: nowIso,
        });
      }

      const nextWinnerMeta = {
        ...winner._meta,
        mergedFrom,
        mergedNotes: mergedNotes.slice(-8),
        lastMergedAt: nowIso,
      };
      const nextLoserMeta = {
        ...loser._meta,
        supersededBy: winner.id,
        mergedInto: winner.id,
        mergedAt: nowIso,
        mergedCos: cos,
        mergedBy: 'dreamer-0.9.0',
      };

      // 更新内存快照，支持单轮内同一 winner 融合多条重复项
      winner._ev = unionEv;
      winner.importance = nextImp;
      winner.supersedes = nextSupersedes;
      winner._meta = nextWinnerMeta;

      plan.push({
        winnerId: winner.id,
        loserId: loser.id,
        convKey: winner.conv_key,
        cos,
        prevImp,
        nextImp,
        evidenceIds: unionEv,
        winnerSupersedes: nextSupersedes,
        winnerMeta: nextWinnerMeta,
        loserMeta: nextLoserMeta,
      });

      if (loser.id === a.id) break;
    }
  }

  if (!dryRun && plan.length) {
    const updWinner = db.prepare(`
      UPDATE v7_notes
      SET evidence_ids = ?, importance = ?, supersedes = ?, updated_at = ?, meta = ?
      WHERE id = ? AND status = 'active'
    `);
    const updLoser = db.prepare(`
      UPDATE v7_notes
      SET status = 'superseded', valid_to = ?, updated_at = ?, meta = ?
      WHERE id = ? AND status = 'active'
    `);
    const insLink = db.prepare(`
      INSERT OR IGNORE INTO v7_links(id, from_id, to_id, relation, weight, evidence_ids, created_by, model, created_at, meta)
      VALUES (?, ?, ?, 'same_event', ?, ?, 'dreamer', 'bge-m3', ?, ?)
    `);
    const delVec = db.prepare("DELETE FROM v7_vecs WHERE kind = 'note' AND target_id = ?");
    const getChunks = tableExists(db, 'v7_chunks')
      ? db.prepare('SELECT id FROM v7_chunks WHERE note_id = ?')
      : null;
    const delChunkVec = db.prepare("DELETE FROM v7_vecs WHERE kind = 'chunk' AND target_id = ?");

    const loserChunkIds = [];
    db.exec('BEGIN');
    try {
      for (const m of plan) {
        updWinner.run(
          JSON.stringify(m.evidenceIds),
          m.nextImp,
          m.winnerSupersedes,
          nowIso,
          JSON.stringify(m.winnerMeta),
          m.winnerId,
        );
        updLoser.run(nowIso, nowIso, JSON.stringify(m.loserMeta), m.loserId);
        const lid = 'ln_' + sha(`${m.winnerId}|${m.loserId}|same_event`).slice(0, 24);
        insLink.run(
          lid,
          m.winnerId,
          m.loserId,
          m.cos,
          JSON.stringify(m.evidenceIds),
          nowIso,
          JSON.stringify({ cos: m.cos, action: 'dream_dedupe_merge', version: DREAMER_VERSION }),
        );
        delVec.run(m.loserId);
        if (getChunks) {
          for (const ch of getChunks.all(m.loserId)) {
            delChunkVec.run(ch.id);
            loserChunkIds.push(ch.id);
          }
        }
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }

    // 事务提交后再同步剔除内存向量与 FTS5 索引（保留 v7_notes 原记录无损）
    for (const m of plan) {
      removeVecInMemory(db, 'note', m.loserId);
      try { deleteFtsDoc(db, m.loserId); } catch { /* ignore */ }
    }
    for (const cid of loserChunkIds) {
      removeVecInMemory(db, 'chunk', cid);
      try { deleteFtsDoc(db, cid); } catch { /* ignore */ }
    }
  }

  return {
    ok: true,
    dryRun: !!dryRun,
    scanned: notes.length,
    merged: plan.length,
    maxMerges,
    cosThreshold,
    purged: 0,
    sample: plan.slice(0, 5).map((m) => ({
      winnerId: m.winnerId,
      loserId: m.loserId,
      cos: m.cos,
      impDelta: m.nextImp - m.prevImp,
      evidenceCount: m.evidenceIds.length,
    })),
  };
}

// =============================================================================
// Stage 2 — 矛盾/改口事实检测 & 过期未完事体检（无损柔化，绝不悄悄关闭待办）
// =============================================================================
export function detectContradictionsAndStaleThreads(db, {
  minCos = 0.76,
  maxCos = 0.90,
  minAgeDiffDays = 1,
  maxContradictions = 15,
  staleThreadDays = 30,
  dryRun = false,
  now = Date.now(),
} = {}) {
  const nowMs = Number(now) || Date.now();
  const nowIso = new Date(nowMs).toISOString();
  try { ensureVecIndex(db, { kinds: ['note'] }); } catch { /* ignore */ }

  const notes = db.prepare(`
    SELECT id, statement, evidence_ids, conv_key, created_at, clarity, meta
    FROM v7_notes
    WHERE status = 'active' AND sensitive = 0 AND l4 = 0
      AND conv_key IS NOT NULL AND conv_key <> ''
    ORDER BY created_at DESC
  `).all();

  const noteMap = new Map();
  const reversalNotes = [];
  for (const n of notes) {
    const wrapped = { ...n, _meta: safeJson(n.meta, {}), _ms: Date.parse(n.created_at || '') || 0 };
    noteMap.set(n.id, wrapped);
    const m = REVERSAL_CUE_RE.exec(String(n.statement || ''));
    if (m) {
      wrapped._cue = m[1] || m[0];
      reversalNotes.push(wrapped);
    }
  }

  const existingSupersedes = new Set();
  try {
    for (const l of db.prepare("SELECT from_id, to_id FROM v7_links WHERE relation = 'supersedes'").all()) {
      existingSupersedes.add(`${l.from_id}|${l.to_id}`);
    }
  } catch { /* ignore */ }

  const flaggedOlder = new Set();
  const contradictions = [];

  for (const newer of reversalNotes) {
    if (contradictions.length >= maxContradictions) break;
    if (!(newer._ms > 0)) continue;
    const vec = getVecFromMemory(db, 'note', newer.id);
    if (!vec) continue;

    const hits = searchVecMatrix(db, {
      kind: 'note',
      key: newer.conv_key,
      queryVec: vec,
      limit: 15,
      minScore: minCos,
    });

    for (const h of hits) {
      if (contradictions.length >= maxContradictions) break;
      if (h.id === newer.id) continue;
      if (h.score < minCos || h.score >= maxCos) continue;
      if (flaggedOlder.has(h.id)) continue;

      const older = noteMap.get(h.id);
      if (!older || older.conv_key !== newer.conv_key) continue;
      if (!(older._ms > 0) || (newer._ms - older._ms) < minAgeDiffDays * DAY_MS) continue;
      if (isPinnedMeta(older._meta)) continue;
      if (older._meta.possiblySupersededBy === newer.id) continue;
      if (existingSupersedes.has(`${newer.id}|${older.id}`)) continue;

      flaggedOlder.add(older.id);
      contradictions.push({
        newerId: newer.id,
        olderId: older.id,
        convKey: newer.conv_key,
        cos: Number(h.score.toFixed(4)),
        cue: newer._cue,
        ageDiffDays: Math.round(((newer._ms - older._ms) / DAY_MS) * 10) / 10,
        evidenceIds: safeJson(newer.evidence_ids, []),
        nextOlderMeta: {
          ...older._meta,
          possiblySupersededBy: newer.id,
          possiblySupersededAt: nowIso,
          possiblySupersededCos: Number(h.score.toFixed(4)),
          possiblySupersededCue: newer._cue,
        },
      });
    }
  }

  // 扫描过期未完事（status='open'、非 pinned、创建超过 30 天且最近 30 天无召回）
  const openThreads = db.prepare(`
    SELECT id, conv_key, created_at, updated_at, clarity, meta
    FROM v7_threads
    WHERE status = 'open' AND sensitive = 0 AND l4 = 0
  `).all();

  let staleThreadsTotal = 0;
  const staleNewlyFlagged = [];

  for (const th of openThreads) {
    const meta = safeJson(th.meta, {});
    if (isPinnedMeta(meta)) continue;
    const createdMs = Date.parse(th.created_at || '') || 0;
    if (!(createdMs > 0) || (nowMs - createdMs) < staleThreadDays * DAY_MS) continue;
    const lastRecalledMs = Date.parse(meta.lastRecalledAt || '') || 0;
    if (lastRecalledMs > 0 && (nowMs - lastRecalledMs) < staleThreadDays * DAY_MS) continue;

    staleThreadsTotal += 1;
    if (meta.staleHint !== true) {
      staleNewlyFlagged.push({
        id: th.id,
        ageDays: Math.round((nowMs - createdMs) / DAY_MS),
        nextMeta: { ...meta, staleHint: true, staleHintAt: nowIso },
      });
    }
  }

  if (!dryRun && (contradictions.length || staleNewlyFlagged.length)) {
    const insLink = db.prepare(`
      INSERT OR IGNORE INTO v7_links(id, from_id, to_id, relation, weight, evidence_ids, created_by, model, created_at, meta)
      VALUES (?, ?, ?, 'supersedes', ?, ?, 'dreamer', 'bge-m3', ?, ?)
    `);
    const softenNote = db.prepare(`
      UPDATE v7_notes SET clarity = 'trace', updated_at = ?, meta = ? WHERE id = ? AND status = 'active'
    `);
    const flagThread = db.prepare(`
      UPDATE v7_threads SET meta = ? WHERE id = ? AND status = 'open'
    `);

    db.exec('BEGIN');
    try {
      for (const c of contradictions) {
        const lid = 'ln_' + sha(`${c.newerId}|${c.olderId}|supersedes`).slice(0, 24);
        insLink.run(
          lid,
          c.newerId,
          c.olderId,
          c.cos,
          JSON.stringify(c.evidenceIds),
          nowIso,
          JSON.stringify({ cos: c.cos, cue: c.cue, ageDiffDays: c.ageDiffDays, action: 'dream_reversal_soften' }),
        );
        softenNote.run(nowIso, JSON.stringify(c.nextOlderMeta), c.olderId);
      }
      for (const s of staleNewlyFlagged) {
        flagThread.run(JSON.stringify(s.nextMeta), s.id);
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }

  return {
    ok: true,
    dryRun: !!dryRun,
    reversalCandidates: reversalNotes.length,
    contradictionsFound: contradictions.length,
    contradictionsApplied: dryRun ? 0 : contradictions.length,
    openThreadsScanned: openThreads.length,
    staleThreadsTotal,
    staleThreadsNewlyFlagged: staleNewlyFlagged.length,
    sampleContradictions: contradictions.slice(0, 5).map((c) => ({
      newerId: c.newerId,
      olderId: c.olderId,
      cos: c.cos,
      cue: c.cue,
      ageDiffDays: c.ageDiffDays,
    })),
    sampleStaleThreads: staleNewlyFlagged.slice(0, 5).map((s) => ({ id: s.id, ageDays: s.ageDays })),
  };
}

// =============================================================================
// Stage 3 — 全量深度自动化串联 + 实体与主题演化全景图
// =============================================================================
function bumpCounter(map, key, inc = 1) {
  const k = String(key || '').trim();
  if (!k || k.length > 40) return;
  map.set(k, (map.get(k) || 0) + inc);
}

function topEntries(map, limit = 10) {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([name, count]) => ({ name, count }));
}

export function summarizeMemoryLandscape(db, { now = Date.now(), save = false } = {}) {
  const nowMs = Number(now) || Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const cut7d = new Date(nowMs - 7 * DAY_MS).toISOString();
  const cut14d = new Date(nowMs - 14 * DAY_MS).toISOString();

  const aspectCounts = new Map();
  const subjectCounts = new Map();
  const topicCounts = new Map();
  const recentAspectCounts = new Map();
  const recentTopicCounts = new Map();

  const activeNotes = db.prepare(`
    SELECT aspects, subjects, topics, created_at
    FROM v7_notes
    WHERE status = 'active' AND sensitive = 0 AND l4 = 0
  `).all();

  let notes7d = 0;
  for (const n of activeNotes) {
    const isRecent = String(n.created_at || '') >= cut7d;
    if (isRecent) notes7d += 1;
    for (const a of safeJson(n.aspects, [])) {
      bumpCounter(aspectCounts, a);
      if (isRecent) bumpCounter(recentAspectCounts, a);
    }
    for (const s of safeJson(n.subjects, [])) bumpCounter(subjectCounts, s);
    for (const t of safeJson(n.topics, [])) {
      bumpCounter(topicCounts, t);
      if (isRecent) bumpCounter(recentTopicCounts, t);
    }
  }

  let topEntities = [];
  if (tableExists(db, 'v7_entities')) {
    try {
      topEntities = db.prepare(`
        SELECT canonical, kind, mention_count
        FROM v7_entities
        ORDER BY mention_count DESC, updated_at DESC
        LIMIT 12
      `).all().map((e) => ({
        name: String(e.canonical || '').slice(0, 32),
        kind: String(e.kind || 'topic'),
        mentions: Number(e.mention_count) || 0,
      }));
    } catch { topEntities = []; }
  }

  const episodes7d = safeCount(db, 'SELECT COUNT(*) AS n FROM v7_episodes WHERE sensitive = 0 AND l4 = 0 AND created_at >= ?', cut7d);
  const episodesPrev7d = safeCount(db, 'SELECT COUNT(*) AS n FROM v7_episodes WHERE sensitive = 0 AND l4 = 0 AND created_at >= ? AND created_at < ?', cut14d, cut7d);
  const sessions7d = tableExists(db, 'v7_sessions')
    ? safeCount(db, "SELECT COUNT(*) AS n FROM v7_sessions WHERE status = 'active' AND end_at >= ?", cut7d)
    : 0;
  const openThreads = safeCount(db, "SELECT COUNT(*) AS n FROM v7_threads WHERE status = 'open' AND sensitive = 0 AND l4 = 0");
  const staleThreads = safeCount(db, "SELECT COUNT(*) AS n FROM v7_threads WHERE status = 'open' AND sensitive = 0 AND l4 = 0 AND meta LIKE '%\"staleHint\":true%'");

  const landscape = {
    updatedAt: nowIso,
    totals: {
      activeNotes: activeNotes.length,
      openThreads,
      staleThreads,
    },
    topAspects: topEntries(aspectCounts, 8),
    topSubjects: topEntries(subjectCounts, 8),
    topTopics: topEntries(topicCounts, 10),
    topEntities,
    recent7d: {
      episodes: episodes7d,
      episodesPrev7d,
      episodesDelta: episodes7d - episodesPrev7d,
      notes: notes7d,
      sessions: sessions7d,
      aspects: topEntries(recentAspectCounts, 6),
      topics: topEntries(recentTopicCounts, 8),
    },
  };

  if (save) {
    try { setMeta(db, 'dream_landscape', JSON.stringify(landscape)); } catch { /* ignore */ }
  }
  return landscape;
}

export async function deepAutomatonPass(db, { embedFn = embedOne, dryRun = false, now = Date.now() } = {}) {
  if (dryRun) {
    const pendingLongNotes = tableExists(db, 'v7_chunks')
      ? safeCount(db, `
          SELECT COUNT(*) AS n FROM v7_notes n
          WHERE n.status = 'active' AND n.sensitive = 0 AND n.l4 = 0 AND length(n.statement) > 220
            AND NOT EXISTS (SELECT 1 FROM v7_chunks c WHERE c.note_id = n.id)
        `)
      : 0;
    const watermark = getMeta(db, 'automaton_distill_watermark') || '';
    const pendingDistillEpisodes = watermark
      ? safeCount(db, "SELECT COUNT(*) AS n FROM v7_episodes WHERE conv_key LIKE 'private:%' AND sensitive = 0 AND l4 = 0 AND created_at > ?", watermark)
      : 0;
    const landscape = summarizeMemoryLandscape(db, { now, save: false });
    return {
      ok: true,
      dryRun: true,
      chunks: { ok: true, dryRun: true, pendingLongNotes, notesSliced: 0, chunksCreated: 0, embedded: 0 },
      sessions: { ok: true, dryRun: true, sessionsCreated: 0, embedded: 0 },
      distill: { ok: true, dryRun: true, pendingEpisodes: pendingDistillEpisodes, distilledNotes: 0, distilledThreads: 0, closedThreads: 0 },
      links: { ok: true, dryRun: true, checked: 0, added: 0 },
      landscape,
    };
  }

  const chunks = await sliceLongNotes(db, { embedFn, maxEmbed: 24 })
    .catch((e) => ({ ok: false, error: String(e?.message || e).slice(0, 160) }));
  await yieldTick();

  const sessions = await buildSessions(db, { embedFn, maxNewSessions: 40, maxEmbed: 24, now })
    .catch((e) => ({ ok: false, error: String(e?.message || e).slice(0, 160) }));
  await yieldTick();

  const distill = await autoDistillRecent(db, { embedFn, maxCandidates: 40 })
    .catch((e) => ({ ok: false, error: String(e?.message || e).slice(0, 160) }));
  await yieldTick();

  let links;
  try {
    links = buildAssociativeLinks(db, { maxNodes: 1000 });
  } catch (e) {
    links = { ok: false, error: String(e?.message || e).slice(0, 160) };
  }
  await yieldTick();

  const landscape = summarizeMemoryLandscape(db, { now, save: true });
  return { ok: true, dryRun: false, chunks, sessions, distill, links, landscape };
}

// =============================================================================
// Stage 5 — 可选本地小模型深度反思插槽（默认关闭 0 VRAM；启用前检查 ComfyUI 防显存冲突 + keep_alive: 0）
// =============================================================================
function loadLocalLlmConfig(db) {
  const raw = getMeta(db, 'dream_local_llm');
  const metaCfg = raw ? safeJson(raw, null) : null;
  if (metaCfg && metaCfg.enabled === false) return null;

  const url = String(metaCfg?.url || process.env.TIDESIGN_DREAM_LLM_URL || '').trim();
  const model = String(metaCfg?.model || process.env.TIDESIGN_DREAM_LLM_MODEL || '').trim();
  if (!url || !model) return null;

  const comfyUrl = String(metaCfg?.comfyUrl || process.env.TIDESIGN_COMFYUI_URL || 'http://127.0.0.1:8188').trim();
  return { url: url.replace(/\/+$/, ''), model, comfyUrl: comfyUrl.replace(/\/+$/, '') };
}

async function fetchJsonWithTimeout(fetchImpl, url, options = {}, timeoutMs = 1500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...options, signal: ctrl.signal });
    if (!res.ok) return { ok: false, status: res.status, data: null };
    const data = await res.json().catch(() => null);
    return { ok: true, status: res.status, data };
  } catch (e) {
    return { ok: false, status: 0, error: String(e?.message || e).slice(0, 120), data: null };
  } finally {
    clearTimeout(timer);
  }
}

export async function optionalLocalLlmDream(db, {
  dryRun = false,
  embedFn = embedOne,
  now = Date.now(),
  fetchImpl = globalThis.fetch,
} = {}) {
  const cfg = loadLocalLlmConfig(db);
  if (!cfg) {
    return { ok: true, used: false, tier: 'zero-llm-deep', reason: 'not_configured', insightsCreated: 0 };
  }

  if (dryRun) {
    return { ok: true, used: false, dryRun: true, tier: 'local-llm-configured', model: cfg.model, reason: 'dry_run', insightsCreated: 0 };
  }

  if (typeof fetchImpl !== 'function') {
    return { ok: true, used: false, tier: 'zero-llm-deep', reason: 'fetch_unavailable', insightsCreated: 0 };
  }

  // 防 GPU 冲突：先探 ComfyUI 队列；若有生图任务运行或排队则立刻跳过
  const comfy = await fetchJsonWithTimeout(fetchImpl, `${cfg.comfyUrl}/queue`, { method: 'GET' }, 1500);
  if (comfy.ok && comfy.data) {
    const running = Array.isArray(comfy.data.queue_running) ? comfy.data.queue_running.length : 0;
    const pending = Array.isArray(comfy.data.queue_pending) ? comfy.data.queue_pending.length : 0;
    if (running > 0 || pending > 0) {
      return {
        ok: true,
        used: false,
        skipped: true,
        tier: 'zero-llm-deep',
        reason: 'comfyui_gpu_busy',
        running,
        pending,
        insightsCreated: 0,
      };
    }
  }

  // 采样近期私聊非敏感高价值小记（最多 20 条）
  const notes = db.prepare(`
    SELECT id, statement, aspects, conv_key, evidence_ids, created_at
    FROM v7_notes
    WHERE status = 'active' AND sensitive = 0 AND l4 = 0 AND conv_key LIKE 'private:%'
    ORDER BY created_at DESC
    LIMIT 20
  `).all();

  if (notes.length < 3) {
    return { ok: true, used: false, skipped: true, tier: 'zero-llm-deep', reason: 'insufficient_notes', insightsCreated: 0 };
  }

  const convKey = notes[0].conv_key;
  const scopedNotes = notes.filter((n) => n.conv_key === convKey).slice(0, 18);
  const validNoteIds = new Set(scopedNotes.map((n) => n.id));
  const noteEvMap = new Map(scopedNotes.map((n) => [n.id, safeJson(n.evidence_ids, [])]));

  const lines = scopedNotes.map((n) => `- [${n.id}] (${String(n.created_at || '').slice(0, 10)}) ${String(n.statement || '').slice(0, 160)}`);
  const prompt = [
    '你是个人记忆整理助手。请根据下列已有记忆，归纳出最多 3 条跨事件的高层稳定洞察（长期偏好、规律、关系脉络）。',
    '严禁编造未出现的事实，严禁包含任何隐私/色情内容。',
    '仅输出严格 JSON：{"insights":[{"statement":"20-120字中文洞察","aspect":"fact|preference|identity|emotion|plan","source_ids":["对应上方id"]}]}',
    '',
    ...lines,
  ].join('\n');

  // 强制 keep_alive: 0，确保推理完成后立刻卸载显存归零
  const gen = await fetchJsonWithTimeout(
    fetchImpl,
    `${cfg.url}/api/generate`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: cfg.model,
        prompt,
        stream: false,
        keep_alive: 0,
        format: 'json',
        options: { temperature: 0.2, num_predict: 512 },
      }),
    },
    45_000,
  );

  if (!gen.ok || !gen.data || typeof gen.data.response !== 'string') {
    return {
      ok: true,
      used: false,
      tier: 'zero-llm-deep',
      reason: 'ollama_unavailable',
      error: gen.error || `http_${gen.status}`,
      insightsCreated: 0,
    };
  }

  const parsed = safeJson(gen.data.response, null);
  const rawList = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.insights) ? parsed.insights : []);
  if (!rawList.length) {
    return { ok: true, used: true, tier: 'local-llm-deep', model: cfg.model, insightsCreated: 0, ids: [] };
  }

  try { ensureVecIndex(db, { kinds: ['note'] }); } catch { /* ignore */ }
  const nowIso = new Date(Number(now) || Date.now()).toISOString();
  const createdIds = [];

  for (const item of rawList.slice(0, 5)) {
    if (createdIds.length >= 3) break;
    const stmt = String(item?.statement || '').replace(/\s+/g, ' ').trim().slice(0, 240);
    if (stmt.length < 10 || isSensitiveText(stmt)) continue;

    const srcIds = Array.isArray(item?.source_ids)
      ? item.source_ids.map(String).filter((id) => validNoteIds.has(id))
      : [];
    const evIds = [...new Set(srcIds.flatMap((id) => noteEvMap.get(id) || []))].slice(0, 8);
    // 严禁无有效 source_ids 时拿首条小记证据兜底，杜绝给 LLM 产物挂假证据
    if (!evIds.length) continue;

    let vec = null;
    if (embedFn) {
      try { vec = await embedFn(stmt); } catch { vec = null; }
      if (vec && vec.length) {
        const near = searchVecMatrix(db, { kind: 'note', key: convKey, queryVec: vec, limit: 2, minScore: 0.86 });
        if (near.length) continue;
      }
    }

    const aspect = VALID_ASPECTS.has(String(item?.aspect || '')) ? String(item.aspect) : 'fact';
    const nid = 'dream_n_' + sha(`${convKey}|${stmt}|${cfg.model}`).slice(0, 18);
    const meta = JSON.stringify({
      source: 'local_dream_llm',
      model: cfg.model,
      sourceNoteIds: srcIds,
      version: DREAMER_VERSION,
    });

    const rtCfg = getRuntimeConfig();
    const subjJson = JSON.stringify([rtCfg.personaName, rtCfg.ownerName]);
    const spkText = `${rtCfg.personaName} ${rtCfg.ownerName}`;
    const r = db.prepare(`
      INSERT OR IGNORE INTO v7_notes(
        id, statement, aspects, subjects, topics, evidence_ids, conv_key, sensitive, l4,
        confidence, importance, valid_from, valid_to, status, supersedes, created_by, model,
        prompt_version, created_at, updated_at, legacy_kind, clarity, meta
      ) VALUES (?, ?, ?, ?, '[]', ?, ?, 0, 0, 0.72, 68, ?, NULL, 'active', NULL, 'local_dream_llm', ?, 'dream-0.9.2', ?, ?, NULL, 'vivid', ?)
    `).run(nid, stmt, JSON.stringify([aspect]), subjJson, JSON.stringify(evIds), convKey, nowIso, cfg.model, nowIso, nowIso, meta);

    if (Number(r.changes) > 0) {
      createdIds.push(nid);
      for (const sid of srcIds) {
        db.prepare("INSERT OR IGNORE INTO v7_links(id, from_id, to_id, relation, weight, evidence_ids, created_by, model, created_at, meta) VALUES (?, ?, ?, 'derived_from', 0.8, ?, 'local_dream_llm', ?, ?, NULL)")
          .run('ln_' + sha(`${nid}|${sid}|derived_from`).slice(0, 24), nid, sid, JSON.stringify(evIds), cfg.model, nowIso);
      }
      try { upsertFtsDoc(db, { docId: nid, kind: 'note', convKey, speakerText: spkText, bodyText: stmt }); } catch { /* ignore */ }
      if (vec && vec.length) {
        try { upsertVec(db, { kind: 'note', targetId: nid, key: convKey, vec, now: nowIso }); } catch { /* ignore */ }
      }
    }
  }

  return {
    ok: true,
    used: true,
    tier: 'local-llm-deep',
    model: cfg.model,
    insightsCreated: createdIds.length,
    ids: createdIds,
  };
}

// =============================================================================
// 5 阶段离线做梦主流程 + 做梦日志与状态查询
// =============================================================================
export async function runDreamConsolidation(db, {
  trigger = 'manual',
  dryRun = false,
  embedFn = embedOne,
  now = Date.now(),
  writeLog = true,
  logDir = DEFAULT_LOG_DIR,
  fetchImpl = globalThis.fetch,
} = {}) {
  const t0 = Date.now();
  const nowMs = Number(now) || Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const conf = getMaintenanceConfig(db);
  const lastIso = getMeta(db, 'last_dream_at') || getMeta(db, 'last_decay_at') || null;
  const lastMs = lastIso ? (Date.parse(lastIso) || 0) : 0;
  const ageHours = lastMs > 0 ? Math.max(0, Math.round(((nowMs - lastMs) / HOUR_MS) * 10) / 10) : null;

  // Stage 1: 语义近重复小记无损融合
  const dedupe = consolidateDuplicateNotes(db, { dryRun, now: nowMs });
  await yieldTick();

  // Stage 2: 矛盾/改口检测 & 过期未完事体检
  const coherence = detectContradictionsAndStaleThreads(db, { dryRun, now: nowMs });
  await yieldTick();

  // Stage 3: 全量深度自动化串联 + 记忆全景演化
  const automaton = await deepAutomatonPass(db, { embedFn: dryRun ? null : embedFn, dryRun, now: nowMs });
  await yieldTick();

  // Stage 4: L4 全库审计 + 质心防线 + 非破坏性 ACT-R 衰减 + 自动置顶 + SQLite 自维护
  const l4Audit = auditLeakedL4(db, { apply: !dryRun });
  await yieldTick();

  const l4SampleCount = safeCount(db, 'SELECT COUNT(*) AS n FROM v7_episodes WHERE l4 = 1 AND length(text) >= 10');
  let l4Centroids = { ok: true, skipped: true, reason: dryRun ? 'dry_run' : 'insufficient_l4_samples', count: l4SampleCount };
  if (!dryRun && l4SampleCount >= 8) {
    if (embedFn) {
      const batchEmbed = embedFn === embedOne
        ? undefined
        : async (batch) => Promise.all(batch.map((t) => embedFn(t)));
      l4Centroids = await buildL4Centroids(db, batchEmbed ? { embedFn: batchEmbed } : {})
        .catch((e) => ({ ok: false, error: String(e?.message || e).slice(0, 140) }));
    } else {
      l4Centroids = { ok: true, skipped: true, reason: 'no_embed_fn', count: l4SampleCount };
    }
  }
  await yieldTick();

  const forgottenBefore =
    safeCount(db, "SELECT COUNT(*) AS n FROM v7_notes WHERE status = 'active' AND clarity = 'forgotten'")
    + safeCount(db, "SELECT COUNT(*) AS n FROM v7_threads WHERE status = 'open' AND clarity = 'forgotten'")
    + safeCount(db, "SELECT COUNT(*) AS n FROM v7_episodes WHERE clarity = 'forgotten'");

  const decay = decayV7(db, { dryRun, now: nowMs });
  const autoPin = dryRun
    ? { ok: true, skipped: true, dryRun: true, pinned: 0 }
    : autoPinCoreNotes(db);

  let sqliteMaintenance = { skipped: true, dryRun: !!dryRun };
  if (!dryRun) {
    let optimized = false;
    let wal = null;
    try { db.exec('PRAGMA optimize'); optimized = true; } catch { /* ignore */ }
    try { wal = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() || null; } catch { /* ignore */ }
    sqliteMaintenance = { skipped: false, optimized, walCheckpoint: wal };
  }
  await yieldTick();

  // Stage 5: 可选本地小模型深度反思（默认 0 VRAM 跳过）
  const localLlm = await optionalLocalLlmDream(db, { dryRun, embedFn: dryRun ? null : embedFn, now: nowMs, fetchImpl })
    .catch((e) => ({ ok: false, used: false, tier: 'zero-llm-deep', error: String(e?.message || e).slice(0, 140), insightsCreated: 0 }));

  const tookMs = Date.now() - t0;
  const forgottenAfter = Number(decay?.byClarity?.forgotten) || 0;
  const newlyForgotten = Math.max(0, forgottenAfter - forgottenBefore);

  const summary = {
    version: DREAMER_VERSION,
    at: nowIso,
    trigger,
    mode: conf.mode,
    dryRun: !!dryRun,
    tookMs,
    tier: localLlm.tier || 'zero-llm-deep',
    mergedNotes: dedupe.merged,
    contradictions: coherence.contradictionsFound,
    staleThreads: coherence.staleThreadsTotal,
    staleThreadsFlagged: coherence.staleThreadsNewlyFlagged,
    chunksCreated: Number(automaton?.chunks?.chunksCreated) || 0,
    sessionsCreated: Number(automaton?.sessions?.sessionsCreated) || 0,
    distilledNotes: Number(automaton?.distill?.distilledNotes) || 0,
    distilledThreads: Number(automaton?.distill?.distilledThreads) || 0,
    closedThreads: Number(automaton?.distill?.closedThreads) || 0,
    linksAdded: Number(automaton?.links?.added) || 0,
    l4Leaked: Number(l4Audit?.leaked) || 0,
    l4CentroidsUpdated: Boolean(l4Centroids && !l4Centroids.skipped && l4Centroids.ok),
    autoPinned: Number(autoPin?.pinned) || 0,
    llmInsights: Number(localLlm?.insightsCreated) || 0,
    decayDown: Number(decay?.down) || 0,
    decayUp: Number(decay?.up) || 0,
    decayWaiting: Number(decay?.waiting) || 0,
    decayProtected: Number(decay?.protected) || 0,
    decayChanged: Number(decay?.changed) || 0,
    purged: Number(decay?.purged) || 0,
    forgotten: newlyForgotten,
    preExistingForgotten: forgottenBefore,
  };

  if (!dryRun) {
    setMeta(db, 'last_dream_at', nowIso);
    setMeta(db, 'last_dream_report', JSON.stringify(summary));

    if (writeLog && logDir) {
      try {
        fs.mkdirSync(logDir, { recursive: true });
        const line = `${nowIso} · [dream/${conf.mode}/${trigger}] 整理 融合${summary.mergedNotes}/改口${summary.contradictions}/过期事${summary.staleThreads}/切块${summary.chunksCreated}/会话${summary.sessionsCreated}/提炼${summary.distilledNotes + summary.distilledThreads}/关联${summary.linksAdded}/L4漏${summary.l4Leaked} · 衰减 降${summary.decayDown}/升${summary.decayUp}/等待${summary.decayWaiting}/保护${summary.decayProtected}/清理0/变更${summary.decayChanged} (${tookMs}ms)`;
        fs.appendFileSync(path.join(logDir, 'maintenance.log'), line + '\n', 'utf8');
        fs.appendFileSync(path.join(logDir, 'dream-log.jsonl'), JSON.stringify(summary) + '\n', 'utf8');
      } catch { /* log write is best-effort */ }
    }
  }

  return {
    ok: true,
    version: DREAMER_VERSION,
    trigger,
    mode: conf.mode,
    dryRun: !!dryRun,
    now: nowIso,
    ageHours,
    took_ms: tookMs,
    purged: Number(decay?.purged) || 0,
    forgotten: newlyForgotten,
    decay,
    summary,
    stages: {
      dedupe,
      coherence,
      automaton,
      privacyAndDecay: {
        l4Audit,
        l4Centroids,
        decay,
        autoPin,
        sqliteMaintenance,
      },
      localLlm,
    },
  };
}

export function getDreamStatus(db, { now = Date.now(), bootUptimeSec = Math.round(process.uptime()) } = {}) {
  const conf = getMaintenanceConfig(db);
  const sched = shouldRunDream(db, { now, bootUptimeSec });
  const lastDreamAt = getMeta(db, 'last_dream_at') || null;
  const lastReport = safeJson(getMeta(db, 'last_dream_report'), null);
  const landscape = safeJson(getMeta(db, 'dream_landscape'), null);

  return {
    version: DREAMER_VERSION,
    mode: conf.mode,
    nightlyHour: conf.nightlyHour,
    lastDreamAt,
    ageHours: sched.ageHours,
    dueNow: Boolean(sched.shouldRun),
    nextTrigger: sched.trigger || null,
    nextReason: sched.reason || null,
    lastReport,
    landscape,
  };
}
