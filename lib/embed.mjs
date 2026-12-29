// 新记忆引擎的本地 bge-m3 向量入口（复用 embed-client 服务，带 256 条 LRU 查询向量缓存）
import { embedTexts } from './embed-client.mjs';
const DEFAULT_EMBED_TIMEOUT_MS = Number(process.env.NEXT_EMBED_TIMEOUT_MS || 5000);
const QUERY_VEC_CACHE_MAX = 256;
const QUERY_VEC_CACHE_TTL_MS = 5 * 60_000;
const _queryVecCache = new Map();

export async function embedOne(text, { timeout = DEFAULT_EMBED_TIMEOUT_MS, useCache = true } = {}) {
  const t = String(text || '').slice(0, 2000).trim();
  if (!t) return null;
  if (useCache && t.length <= 400) {
    const hit = _queryVecCache.get(t);
    if (hit && Date.now() - hit.at < QUERY_VEC_CACHE_TTL_MS) {
      _queryVecCache.delete(t);
      _queryVecCache.set(t, hit);
      return hit.vec;
    }
  }
  const r = await embedTexts([t], { timeout });
  const vec = r.vectors[0] || null;
  if (vec && useCache && t.length <= 400) {
    _queryVecCache.set(t, { vec, at: Date.now() });
    if (_queryVecCache.size > QUERY_VEC_CACHE_MAX) {
      const oldest = _queryVecCache.keys().next().value;
      if (oldest !== undefined) _queryVecCache.delete(oldest);
    }
  }
  return vec;
}
export async function embedMany(texts, { timeout = DEFAULT_EMBED_TIMEOUT_MS } = {}) { const arr = (texts || []).map((t) => String(t || '').slice(0, 2000)).filter((t) => t.trim()); if (!arr.length) return []; const r = await embedTexts(arr, { timeout }); return r.vectors || []; }
