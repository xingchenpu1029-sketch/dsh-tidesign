// v7 native 新记忆路径（0.7.1 预研）：直接写 v7_episodes，不依赖旧 memories 表；增量入编译队列
import crypto from 'node:crypto';
import { V7_VERSION } from './schema.mjs';
import { isL4Text } from './privacy-l4.mjs';
function sha(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
export function writeNativeEpisode(db, { key, speaker = 'member', text, source = 'v7_native', platform = 'v7', at = new Date().toISOString(), sensitive = 0, l4 = 0, meta = null } = {}) {
  if (!key) throw Object.assign(new Error('key is required for v7 native write'), { statusCode: 400 });
  if (!text || !String(text).trim()) throw Object.assign(new Error('text is required'), { statusCode: 400 });
  const body = String(text).trim();const id = 'v7n_' + sha(key + '|' + speaker + '|' + body + '|' + at).slice(0, 24); const now = new Date().toISOString();
  const l4Final = l4 ? 1 : (isL4Text(body) ? 1 : 0);
  const r = db.prepare(`INSERT OR IGNORE INTO v7_episodes(id, old_id, text, created_at, conv_key, speaker, source, platform, privacy, sensitive, l4, meta, source_hash, ingested_at) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 'native', ?, ?, ?, ?, ?)`).run(id, body, at, String(key), speaker, source, platform, sensitive ? 1 : 0, l4Final, JSON.stringify({ native: true, importedLegacy: false, ...(meta || {}) }), sha(body), now);
  return { ok: true, version: V7_VERSION, id, inserted: Number(r.changes) > 0, key: String(key), at, speaker, source, l4: l4Final }; 
}
export function enqueueNativeCompile(db, { ids = [], windowSize = 4 } = {}) {
  // 0.7.3：离线 LLM 编译流水线已移除；不再为原文入队任何 compile job。旧 v7_jobs 仅留审计。
  return { queued: 0, disabled: true, jobs: [], eligibleIds: [] };
}
