// decay.mjs —— 潮信 0.8.0 记忆衰减与 ACT-R 认知激活（无损保底 + 一点就醒）
// 清晰度档位保留五档兼容：vivid → clear → fuzzy → trace → forgotten；
// 0.8.0 关键安全原则：
// 1. 严禁物理 DELETE 任何 v7_episodes / v7_notes / v7_threads（purged 恒为 0）。
// 2. 自动衰减封顶在 'trace'（索引 3），永不自动标记历史记忆为 'forgotten'，确保原文证据"一点就醒"。
// 3. 提供 restoreForgottenRecords / autoPinCoreNotes / activationScore 支持 0.8.0 检索排序与修复。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getMeta, setMeta } from './schema.mjs';

export const CLARITY = ['vivid', 'clear', 'fuzzy', 'trace', 'forgotten'];
export const DECAY_GRACE_DAYS = 30;
export const VALID_MAINT_MODES = ['catchup', 'nightly', 'off'];
export const DEFAULT_MAINTENANCE = { mode: 'catchup', nightlyHour: 4 };

const DAY_MS = 86400000;
const MAX_AUTO_DECAY_IDX = 3; // 'trace' — automatic decay never crosses into 'forgotten'
const CORE_PIN_ASPECTS = new Set(['identity', 'promise']);
const ACTIVATION_MAX = 0.35;
const PINNED_ACTIVATION_FLOOR = 0.22;
const CLARITY_WEIGHT = Object.freeze({
  vivid: 1.0,
  clear: 0.85,
  fuzzy: 0.65,
  trace: 0.35,
  forgotten: 0.1,
});

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

export function decayDays(importance) {
  const imp = Number(importance) || 0;
  return imp >= 85 ? 7 : imp >= 60 ? 3 : imp >= 40 ? 2 : 1;
}

function readMeta(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { ...raw };
  try {
    const o = JSON.parse(raw || '{}');
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch {
    return {};
  }
}

function readAspects(raw) {
  if (Array.isArray(raw)) return raw;
  try {
    const arr = JSON.parse(raw || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function normMode(v) {
  const s = String(v || '').trim();
  return VALID_MAINT_MODES.includes(s) ? s : DEFAULT_MAINTENANCE.mode;
}

export function getMaintenanceConfig(db) {
  const mode = normMode(getMeta(db, 'ui_maintenance_mode'));
  const rawNh = getMeta(db, 'ui_maintenance_nightly_hour');
  const nh = rawNh === null || rawNh === undefined || rawNh === '' ? NaN : Number(rawNh);
  return {
    mode,
    nightlyHour: Number.isFinite(nh) && nh >= 0 && nh <= 23 ? Math.round(nh) : DEFAULT_MAINTENANCE.nightlyHour,
  };
}

export function saveMaintenanceConfig(db, patch = {}) {
  const cur = getMaintenanceConfig(db);
  const rawMode = patch && typeof patch === 'object'
    ? (patch.maintenance && typeof patch.maintenance === 'object'
      ? patch.maintenance.mode
      : (patch.mode !== undefined ? patch.mode : undefined))
    : undefined;
  const rawHour = patch && typeof patch === 'object'
    ? (patch.maintenance && typeof patch.maintenance === 'object'
      ? patch.maintenance.nightlyHour
      : patch.nightlyHour)
    : undefined;
  const mode = rawMode === undefined ? cur.mode : normMode(rawMode);
  const h = rawHour === undefined ? cur.nightlyHour : Number(rawHour);
  const nightlyHour = Number.isFinite(h) && h >= 0 && h <= 23 ? Math.round(h) : cur.nightlyHour;
  setMeta(db, 'ui_maintenance_mode', mode);
  setMeta(db, 'ui_maintenance_nightly_hour', String(nightlyHour));
  return { mode, maintenance: { mode, nightlyHour } };
}

export function getMaintenanceMeta(db) {
  const conf = getMaintenanceConfig(db);
  const lastDecayAt = getMeta(db, 'last_decay_at') || null;
  const lastDreamAt = getMeta(db, 'last_dream_at') || null;
  const refIso = lastDreamAt || lastDecayAt;
  const refMs = refIso ? (Date.parse(refIso) || 0) : 0;
  const nowMs = Date.now();
  const dNow = new Date(nowMs);
  const localHour = dNow.getHours();
  const dRef = refMs > 0 ? new Date(refMs) : null;
  const ranToday = Boolean(
    dRef
    && dRef.getFullYear() === dNow.getFullYear()
    && dRef.getMonth() === dNow.getMonth()
    && dRef.getDate() === dNow.getDate(),
  );
  const effectiveAgeHours = refMs > 0 ? Math.max(0, (nowMs - refMs) / 3600000) : Infinity;
  let dreamDue = false;
  if (conf.mode === 'nightly') {
    const hourDiff = (localHour - conf.nightlyHour + 24) % 24;
    dreamDue = hourDiff >= 0 && hourDiff <= 3 && !ranToday;
  } else if (conf.mode === 'catchup') {
    dreamDue = (localHour === conf.nightlyHour && !ranToday) || effectiveAgeHours >= 20;
  }
  return {
    lastDecayAt,
    lastDreamAt,
    dreamDue,
    mode: conf.mode,
    nightlyHour: conf.nightlyHour,
    baselineResetAt: getMeta(db, 'baseline_reset_at') || null,
  };
}

function rowImportance(kind, row) {
  if (kind === 'note') return Number(row.importance) || 50;
  const meta = readMeta(row.meta);
  if (meta.importance !== undefined && Number.isFinite(Number(meta.importance))) {
    return Number(meta.importance);
  }
  return kind === 'thread' ? 80 : 50;
}

const SPECS = [
  { kind: 'note', table: 'v7_notes', select: "SELECT id, clarity, importance, created_at, meta FROM v7_notes WHERE status = 'active'" },
  { kind: 'thread', table: 'v7_threads', select: "SELECT id, clarity, created_at, meta FROM v7_threads WHERE status = 'open'" },
  { kind: 'episode', table: 'v7_episodes', select: 'SELECT id, clarity, created_at, meta FROM v7_episodes' },
];

export function decayV7(db, { dryRun = false, now = Date.now(), graceDays = null } = {}) {
  const nowMs = Number(now) || Date.now();
  const rawGrace = graceDays !== null && graceDays !== undefined
    ? Number(graceDays)
    : Number(process.env.NEXT_FORGET_PURGE_DAYS || DECAY_GRACE_DAYS);
  const grace = Number.isFinite(rawGrace) && rawGrace >= 0 ? rawGrace : DECAY_GRACE_DAYS;
  const nowIso = new Date(nowMs).toISOString();
  const counts = { total: 0, down: 0, up: 0, waiting: 0, protected: 0, changed: 0, purged: 0 };
  const byClarity = Object.fromEntries(CLARITY.map((k) => [k, 0]));
  const plan = [];

  for (const spec of SPECS) {
    const rows = db.prepare(spec.select).all();
    for (const r of rows) {
      counts.total += 1;
      const meta = readMeta(r.meta);
      const clarity = CLARITY.includes(r.clarity) ? r.clarity : 'vivid';
      const idx = CLARITY.indexOf(clarity);

      if (meta.pinned === true || Number(meta.pinned) === 1) {
        counts.protected += 1;
        byClarity[clarity] += 1;
        continue;
      }

      if (meta.recalled === true) {
        delete meta.recalled;
        const nextIdx = Math.max(0, idx - 1);
        const next = CLARITY[nextIdx];
        meta.lastShrinkAt = nowIso;
        if (nextIdx < 4) delete meta.forgottenAt;
        plan.push({ table: spec.table, id: r.id, clarity: next, meta });
        counts.up += 1;
        counts.changed += 1;
        byClarity[next] += 1;
        continue;
      }

      // Automatic decay is capped at 'trace' (index 3); never auto-forget and never physically delete.
      if (idx >= MAX_AUTO_DECAY_IDX) {
        counts.waiting += 1;
        byClarity[clarity] += 1;
        continue;
      }

      const interval = decayDays(rowImportance(spec.kind, r)) * DAY_MS;
      const lastShrink = Date.parse(meta.lastShrinkAt || r.created_at || '') || 0;
      if (!lastShrink) {
        meta.lastShrinkAt = nowIso;
        plan.push({ table: spec.table, id: r.id, clarity, meta });
        counts.waiting += 1;
        byClarity[clarity] += 1;
        continue;
      }

      if (nowMs - lastShrink < interval) {
        counts.waiting += 1;
        byClarity[clarity] += 1;
        continue;
      }

      const nextIdx = Math.min(MAX_AUTO_DECAY_IDX, idx + 1);
      const next = CLARITY[nextIdx];
      meta.lastShrinkAt = nowIso;
      plan.push({ table: spec.table, id: r.id, clarity: next, meta });
      counts.down += 1;
      counts.changed += 1;
      byClarity[next] += 1;
    }
  }

  if (!dryRun && plan.length) {
    db.exec('BEGIN');
    try {
      for (const p of plan) {
        db.prepare(`UPDATE ${p.table} SET clarity = ?, meta = ? WHERE id = ?`)
          .run(p.clarity, JSON.stringify(p.meta), p.id);
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }

  if (!dryRun) setMeta(db, 'last_decay_at', nowIso);

  return {
    ok: true,
    dryRun: !!dryRun,
    now: nowIso,
    total: counts.total,
    down: counts.down,
    up: counts.up,
    waiting: counts.waiting,
    protected: counts.protected,
    changed: counts.changed,
    purged: 0,
    byClarity,
    graceDays: grace,
  };
}

/** 将非敏感的 forgotten 历史记录恢复为 trace（完整保留原时间戳与 meta） */
export function restoreForgottenRecords(db) {
  let restoredEpisodes = 0;
  let restoredNotes = 0;
  let restoredThreads = 0;

  db.exec('BEGIN');
  try {
    restoredEpisodes = Number(
      db.prepare(
        "UPDATE v7_episodes SET clarity = 'trace' WHERE clarity = 'forgotten' AND COALESCE(sensitive, 0) = 0 AND COALESCE(l4, 0) = 0"
      ).run().changes
    ) || 0;
    restoredNotes = Number(
      db.prepare(
        "UPDATE v7_notes SET clarity = 'trace' WHERE clarity = 'forgotten' AND COALESCE(sensitive, 0) = 0 AND COALESCE(l4, 0) = 0"
      ).run().changes
    ) || 0;
    restoredThreads = Number(
      db.prepare(
        "UPDATE v7_threads SET clarity = 'trace' WHERE clarity = 'forgotten' AND COALESCE(sensitive, 0) = 0 AND COALESCE(l4, 0) = 0"
      ).run().changes
    ) || 0;
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }

  return { restoredEpisodes, restoredNotes, restoredThreads };
}

/** 为高重要度（>=80）或核心方面（identity / promise）的活跃小记自动置顶（尊重显式 meta.pinned === false） */
export function autoPinCoreNotes(db) {
  const rows = db.prepare("SELECT id, importance, aspects, meta FROM v7_notes WHERE status = 'active'").all();
  const updates = [];

  for (const r of rows) {
    const meta = readMeta(r.meta);
    if (meta.pinned === false) continue;
    if (meta.pinned === true || Number(meta.pinned) === 1) continue;

    const importance = Number(r.importance) || 0;
    const aspects = readAspects(r.aspects);
    const primary = (meta.classification && typeof meta.classification.primary === 'string' && meta.classification.primary)
      ? meta.classification.primary
      : (typeof aspects[0] === 'string' ? aspects[0] : '');

    if (importance >= 80 || CORE_PIN_ASPECTS.has(primary)) {
      meta.pinned = true;
      updates.push({ id: r.id, meta: JSON.stringify(meta) });
    }
  }

  if (updates.length) {
    const stmt = db.prepare('UPDATE v7_notes SET meta = ? WHERE id = ?');
    db.exec('BEGIN');
    try {
      for (const u of updates) {
        stmt.run(u.meta, u.id);
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }

  return { pinned: updates.length };
}

function inferRowKind(row) {
  if (!row || typeof row !== 'object') return 'episode';
  const k = String(row.kind || row.type || '').toLowerCase();
  if (k === 'note' || k === 'episode' || k === 'thread') return k;
  if (row.statement !== undefined || row.aspects !== undefined) return 'note';
  if (row.due_at !== undefined || row.owner !== undefined || row.cue !== undefined) return 'thread';
  return 'episode';
}

/**
 * ACT-R 启发式认知激活分（返回 [0, 0.35]）：
 * - 综合 meta.pinned、importance、meta.recallCount、meta.lastRecalledAt 与 created_at 经过天数
 * - 平滑半衰期：小记/未完事约 180 天，原文片段约 90 天
 * - 置顶记忆保底 ~0.22，避免核心身份与承诺随时间沉底
 */
export function activationScore(row, now = Date.now()) {
  if (!row || typeof row !== 'object') return 0;
  const nowMs = Number(now) || Date.now();
  const kind = inferRowKind(row);
  const meta = readMeta(row.meta);

  const halfLifeDays = kind === 'episode' ? 90 : 180;
  const createdMs = Date.parse(row.created_at || row.createdAt || '') || 0;
  const ageDays = createdMs > 0 ? Math.max(0, (nowMs - createdMs) / DAY_MS) : halfLifeDays;
  const recencyDecay = Math.pow(2, -ageDays / halfLifeDays);

  const rawImp = row.importance !== undefined && row.importance !== null
    ? Number(row.importance)
    : (meta.importance !== undefined && meta.importance !== null
      ? Number(meta.importance)
      : (kind === 'thread' ? 75 : 50));
  const impNorm = clamp((Number.isFinite(rawImp) ? rawImp : 50) / 100, 0, 1);

  const rawRecallCount = Number(meta.recallCount ?? row.recallCount ?? 0);
  const recallCount = Number.isFinite(rawRecallCount) && rawRecallCount > 0 ? rawRecallCount : 0;
  const lastRecalledMs = Date.parse(meta.lastRecalledAt || row.lastRecalledAt || '') || 0;
  const effectiveRecalls = Math.max(recallCount, lastRecalledMs > 0 ? 1 : 0);

  let recallBoost = 0;
  if (effectiveRecalls > 0) {
    const freqFactor = clamp(Math.log(1 + effectiveRecalls) / Math.log(11), 0, 1);
    const recallAgeDays = lastRecalledMs > 0
      ? Math.max(0, (nowMs - lastRecalledMs) / DAY_MS)
      : ageDays;
    const recallRecency = Math.pow(2, -recallAgeDays / (halfLifeDays * 0.5));
    recallBoost = 0.06 * freqFactor + 0.06 * recallRecency * clamp(freqFactor + 0.35, 0, 1);
  }

  let score = 0.13 * recencyDecay + 0.10 * impNorm + recallBoost;

  const clarityKey = typeof row.clarity === 'string' && Object.prototype.hasOwnProperty.call(CLARITY_WEIGHT, row.clarity)
    ? row.clarity
    : 'vivid';
  score *= CLARITY_WEIGHT[clarityKey];

  const isPinned = meta.pinned === true || Number(meta.pinned) === 1 || row.pinned === true || Number(row.pinned) === 1;
  if (isPinned) {
    score = Math.max(PINNED_ACTIVATION_FLOOR, score + 0.03);
  }

  return Number.isFinite(score) ? clamp(score, 0, ACTIVATION_MAX) : 0;
}

export function markRecalled(db, items, { now = Date.now() } = {}) {
  if (!Array.isArray(items) || !items.length) return { ok: true, marked: 0 };
  const at = new Date(Number(now) || Date.now()).toISOString();
  const tables = { note: 'v7_notes', thread: 'v7_threads', episode: 'v7_episodes' };
  let marked = 0;
  try {
    for (const it of items.slice(0, 12)) {
      const table = tables[it?.type];
      if (!table || !it?.id) continue;
      const row = db.prepare(`SELECT id, clarity, meta FROM ${table} WHERE id = ?`).get(String(it.id));
      if (!row) continue;
      const meta = readMeta(row.meta);
      meta.recalled = true;
      meta.recallCount = Number(meta.recallCount || 0) + 1;
      meta.lastRecalledAt = at;
      db.prepare(`UPDATE ${table} SET meta = ? WHERE id = ?`).run(JSON.stringify(meta), row.id);
      marked += 1;
    }
  } catch { /* recall marking is best-effort and must never break injection */ }
  return { ok: true, marked };
}

export function runMaintenance(db, { dryRun = false, force = false, now = Date.now(), writeLog = true } = {}) {
  const conf = getMaintenanceConfig(db);
  const mode = conf.mode;
  const nowMs = Number(now) || Date.now();
  if (!dryRun && !force && mode === 'off') {
    return { ok: true, skipped: true, mode, reason: 'mode=off' };
  }
  const last = Date.parse(getMeta(db, 'last_decay_at') || '') || 0;
  const ageHours = Math.round(((nowMs - last) / 3600000) * 10) / 10;
  if (!dryRun && !force) {
    if (mode === 'nightly') {
      const hour = new Date(nowMs).getHours();
      const sameDay = last > 0 && new Date(last).toDateString() === new Date(nowMs).toDateString();
      if (hour < conf.nightlyHour || sameDay) {
        return { ok: true, skipped: true, mode, reason: 'nightly 未到点或今天已跑', hour, sameDay, ageHours };
      }
    } else if (ageHours < 24) {
      return { ok: true, skipped: true, mode, reason: '未满 24h', ageHours };
    }
  }
  const decay = decayV7(db, { dryRun, now: nowMs });
  if (!dryRun) {
    setMeta(db, 'last_decay_at', new Date(nowMs).toISOString());
    if (writeLog) {
      try {
        const dir = path.join(os.homedir(), '.dsh', 'memory-galaxy');
        fs.mkdirSync(dir, { recursive: true });
        const line = `${new Date(nowMs).toISOString()} · [${mode}] 衰减 降${decay.down}/升${decay.up}/等待${decay.waiting}/保护${decay.protected}/清理${decay.purged}/变更${decay.changed}`;
        fs.appendFileSync(path.join(dir, 'maintenance.log'), line + '\n', 'utf8');
      } catch { /* maintenance log is best-effort */ }
    }
  }
  return { ok: true, skipped: false, mode, ageHours, decay };
}
