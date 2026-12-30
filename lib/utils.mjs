// utils.mjs —— 潮信 TideSign 单一版本真相源与共享无依赖工具库
import crypto from 'node:crypto';

export const TIDESIGN_VERSION = '0.9.3';
export const TIDESIGN_SCHEMA_VERSION = '8.0';

const DEBUG_ENABLED = process.env.TIDESIGN_DEBUG === '1' || process.env.TIDESIGN_DEBUG === 'true';

export function debugSwallow(scope, err) {
  if (!DEBUG_ENABLED) return;
  try {
    console.warn(`[tidesign:debug:${scope}]`, err?.message || err);
  } catch { /* ignore */ }
}

export function sha(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

export function sha1(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex');
}

export function safeJson(raw, fallback = null) {
  if (raw == null) return fallback;
  if (typeof raw === 'object') return raw;
  const s = String(raw).trim();
  if (!s) return fallback;
  try {
    const v = JSON.parse(s);
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

export function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

export function short(s, maxLen) {
  const txt = String(s || '').replace(/\s+/g, ' ').trim();
  return txt.length > maxLen ? `${txt.slice(0, maxLen - 1)}…` : txt;
}

export function unitDot(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

export function daysAgo(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  return Number.isFinite(t) ? Math.max(0, (now - t) / 86400000) : 3650;
}

export function tableExists(db, name) {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
    );
  } catch {
    return false;
  }
}

export function tableColumns(db, name) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map((c) => c.name));
  } catch {
    return new Set();
  }
}

export function safeCount(db, sql, ...params) {
  try {
    return Number(db.prepare(sql).get(...params)?.n || 0);
  } catch {
    return 0;
  }
}

export function readDataVersion(db) {
  try {
    const r = db.prepare('PRAGMA data_version').get();
    const v = Number(r?.data_version);
    return Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}
