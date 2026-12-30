// 潮信 0.8.0 零外部 LLM 全自动记忆沉淀引擎（$0 API 花销 · 0 VRAM）
// 五大本地自动化能力：
//   1. sliceLongNotes      — 长笔记/千字自述按句切块（v7_chunks + FTS5 + bge-m3 向量），注入精准命中段落不再腰斩
//   2. buildSessions       — 原始对话按 15min 静默自动切分为完整情景会话（v7_sessions）+ 质心 MMR 抽取式摘要（零幻觉）
//   3. buildAssociativeLinks — 基于内存向量矩阵构建稀疏语义关联边（v7_links.related），支撑 1-hop 联想召回与星图脉冲
//   4. auditLeakedL4 / buildL4Centroids — 强化规则 + bge-m3 L4 原型向量质心双层隐私防线（零原文泄露）
//   5. autoDistillRecent   — 基于本地 bge-m3 语义原型对比 + 结构线索，自动沉淀高价值小记/约定并谨慎检测待办闭环
import crypto from 'node:crypto';
import { getMeta, setMeta } from './schema.mjs';
import { isSensitiveText, isL4Text, saveL4Centroids } from './privacy-l4.mjs';
import { embedOne, embedMany } from './embed.mjs';
import { upsertVec } from './vectors.mjs';
import { ensureVecIndex, getVecFromMemory, removeVecInMemory, searchVecMatrix } from './vec-index.mjs';
import { upsertFtsDoc, deleteFtsDoc } from './fts-index.mjs';
import { getRuntimeConfig } from './runtime-config.mjs';

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const safeJson = (s, fb) => { try { const v = JSON.parse(s); return v == null ? fb : v; } catch { return fb; } };

const NOISE_EXACT = new Set([
  'image', 'evidence_candidate', 'ok', '好', '好的', '嗯', '嗯嗯', '哦', '啊', '哈哈', '哈哈哈',
  '行', '彳亍', '?', '？', '。', '...', '……', '晚安', '早安', '在吗', '收到', '没事',
]);
const NOISE_RE = /^(?:%[^\s]+|\/[^\s]+|(?:\[(?:图片|表情|表情包|语音|文件|拍一拍|转发消息)[^\]]*\]\s*)+|在\s*B\s*站看了《（未取到标题的视频）》|用户本轮图片视.*)$/i;

export function isNoiseEpisodeText(text) {
  const t = String(text || '').trim();
  if (!t || t.length <= 2) return true;
  if (NOISE_EXACT.has(t.toLowerCase())) return true;
  if (NOISE_RE.test(t)) return true;
  return false;
}

export function displaySpeaker(row) {
  const cfg = getRuntimeConfig();
  const sp = String(row?.speaker || 'member');
  const isGroup = String(row?.conv_key || '').startsWith('group:');
  if (sp === 'self') return cfg.personaName;
  const meta = safeJson(row?.meta, {});
  const rawName = String(meta?.speakerName || '').trim();
  const cleanName = rawName
    .replace(/[（(][^）)]{2,}[）)]/g, '')
    .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, '')
    .trim();
  if (sp === 'owner') {
    if (!isGroup) return cfg.ownerName;
    return (cleanName || rawName || cfg.ownerName).slice(0, 14);
  }
  if (cleanName || rawName) {
    return (cleanName || rawName).slice(0, 14);
  }
  return isGroup ? '群友' : '对方';
}

function cleanSnippet(s, maxLen = 220) {
  return String(s || '')
    .replace(/\[(?:图片|表情包:[^\]]*|表情\d*|表情:[^\]]*|语音|文件|转发消息)\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

// =============================================================================
// 1. 长笔记按句切块（支持任意千字长小记精准段落命中）
// =============================================================================
function splitSentences(text, targetChars = 185, overlapChars = 35) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const sentences = [];
  let cursor = 0;
  for (const m of raw.matchAll(/[^。！？；\n]+[。！？；\n]*/g)) {
    const seg = m[0].trim();
    if (!seg) continue;
    const start = m.index;
    const end = start + m[0].length;
    sentences.push({ text: seg, start, end });
    cursor = end;
  }
  if (!sentences.length) return [{ text: raw, start: 0, end: raw.length }];

  const chunks = [];
  let i = 0;
  while (i < sentences.length) {
    let buf = '';
    const startChar = sentences[i].start;
    let endChar = sentences[i].end;
    let j = i;
    while (j < sentences.length) {
      const next = buf ? `${buf} ${sentences[j].text}` : sentences[j].text;
      if (buf && next.length > targetChars && buf.length >= 90) break;
      buf = next;
      endChar = sentences[j].end;
      j += 1;
      if (buf.length >= targetChars) break;
    }
    if (buf.length > 280) {
      // 超长无标点单句兜底切分
      for (let off = 0; off < buf.length; off += targetChars - overlapChars) {
        const sub = buf.slice(off, off + targetChars).trim();
        if (sub.length >= 24) {
          chunks.push({ text: sub, start: startChar + off, end: Math.min(endChar, startChar + off + sub.length) });
        }
        if (off + targetChars >= buf.length) break;
      }
    } else {
      chunks.push({ text: buf, start: startChar, end: endChar });
    }
    if (j >= sentences.length) break;
    // 回退 1 句形成自然语义重叠
    let back = j - 1;
    if (back > i && sentences[back].text.length <= overlapChars + 40) i = back;
    else i = j;
  }
  return chunks;
}

export async function sliceLongNotes(db, { minChars = 220, chunkChars = 185, overlapChars = 35, embedFn = embedOne, maxEmbed = 64 } = {}) {
  const notes = db.prepare(`
    SELECT n.id, n.statement, n.conv_key, n.subjects, n.topics, n.created_at
    FROM v7_notes n
    WHERE n.status = 'active' AND n.sensitive = 0 AND n.l4 = 0 AND length(n.statement) > ?
      AND NOT EXISTS (SELECT 1 FROM v7_chunks c WHERE c.note_id = n.id)
  `).all(minChars);

  let created = 0;
  const newChunks = [];
  const ins = db.prepare(`
    INSERT OR IGNORE INTO v7_chunks(id, note_id, conv_key, seq, text, start_char, end_char, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  if (notes.length) {
    db.exec('BEGIN');
    try {
      for (const n of notes) {
        const parts = splitSentences(n.statement, chunkChars, overlapChars);
        const speakerMeta = [...safeJson(n.subjects, []), ...safeJson(n.topics, [])].join(' ');
        for (let seq = 0; seq < parts.length; seq += 1) {
          const p = parts[seq];
          const cid = 'chk_' + sha(`${n.id}:${seq}:${p.start}`).slice(0, 18);
          const r = ins.run(cid, n.id, n.conv_key || null, seq, p.text, p.start, p.end, n.created_at || new Date().toISOString());
          if (Number(r.changes) > 0) {
            created += 1;
            newChunks.push({ id: cid, conv_key: n.conv_key || null, text: p.text });
            try {
              upsertFtsDoc(db, { docId: cid, kind: 'chunk', convKey: n.conv_key || '', speakerText: speakerMeta, bodyText: p.text });
            } catch { /* best effort */ }
          }
        }
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }

  // 增量补全缺失向量
  let embedded = 0;
  if (embedFn) {
    const missing = db.prepare(`
      SELECT c.id, c.conv_key, c.text
      FROM v7_chunks c
      JOIN v7_notes n ON n.id = c.note_id AND n.status = 'active' AND n.sensitive = 0 AND n.l4 = 0
      LEFT JOIN v7_vecs v ON v.kind = 'chunk' AND v.target_id = c.id
      WHERE v.target_id IS NULL
      ORDER BY c.created_at DESC
      LIMIT ?
    `).all(maxEmbed);

    if (missing.length) {
      const texts = missing.map((r) => r.text);
      let vecs = null;
      if (embedFn === embedOne) {
        try { vecs = await embedMany(texts); } catch { vecs = null; }
      }
      for (let i = 0; i < missing.length; i += 1) {
        try {
          const v = vecs && vecs[i] ? vecs[i] : await embedFn(missing[i].text);
          if (v && v.length) {
            upsertVec(db, { kind: 'chunk', targetId: missing[i].id, key: missing[i].conv_key, vec: v });
            embedded += 1;
          }
        } catch { /* skip one */ }
      }
    }
  }

  return { ok: true, notesSliced: notes.length, chunksCreated: created, embedded };
}

// =============================================================================
// 2. 自动情景会话切分 + 质心 MMR 抽取式摘要（零幻觉、零 API 花销）
// =============================================================================
function unitDot(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let d = 0;
  for (let i = 0; i < a.length; i += 1) d += a[i] * b[i];
  return d;
}

function extractiveSessionDigest(db, turns) {
  const substantive = turns
    .map((t) => ({ row: t, sp: displaySpeaker(t), clean: cleanSnippet(t.text, 120) }))
    .filter((x) => x.clean.length >= 5 && !isNoiseEpisodeText(x.clean));

  if (!substantive.length) {
    return turns.slice(0, 2).map((t) => `${displaySpeaker(t)}：${cleanSnippet(t.text, 90)}`).join(' / ').slice(0, 240);
  }
  if (substantive.length <= 3) {
    return substantive.map((x) => `${x.sp}：${x.clean}`).join(' / ').slice(0, 260);
  }

  // 计算会话语义质心（利用常驻内存 Float32Array 向量，O(1) 查找）
  let dim = 0;
  const withVec = [];
  for (const x of substantive) {
    const v = getVecFromMemory(db, 'episode', x.row.id);
    if (v && v.length) { dim = v.length; withVec.push({ ...x, v }); }
    else withVec.push({ ...x, v: null });
  }

  let centroid = null;
  if (dim > 0) {
    centroid = new Float32Array(dim);
    let n = 0;
    for (const x of withVec) {
      if (!x.v) continue;
      for (let i = 0; i < dim; i += 1) centroid[i] += x.v[i];
      n += 1;
    }
    if (n > 0) {
      let norm = 0;
      for (let i = 0; i < dim; i += 1) norm += centroid[i] * centroid[i];
      norm = Math.sqrt(norm) || 1;
      for (let i = 0; i < dim; i += 1) centroid[i] /= norm;
    } else centroid = null;
  }

  // MMR 挑 3 条信息量最高且不重复的代表句
  const scored = withVec.map((x, idx) => {
    const sim = centroid && x.v ? Math.max(0, unitDot(x.v, centroid)) : 0.5;
    const lenBonus = Math.min(0.25, Math.log1p(x.clean.length) * 0.06);
    const spBonus = x.row.speaker === 'owner' ? 0.08 : 0.03;
    return { ...x, idx, baseScore: sim + lenBonus + spBonus };
  });

  const picked = [];
  for (let k = 0; k < 3 && scored.length; k += 1) {
    let bestI = -1;
    let bestVal = -Infinity;
    for (let i = 0; i < scored.length; i += 1) {
      const cand = scored[i];
      if (picked.some((p) => p.idx === cand.idx)) continue;
      let maxRedund = 0;
      for (const p of picked) {
        if (cand.v && p.v) maxRedund = Math.max(maxRedund, unitDot(cand.v, p.v));
        else if (cand.clean === p.clean) maxRedund = 1;
      }
      const mmr = 0.72 * cand.baseScore - 0.28 * maxRedund;
      if (mmr > bestVal) { bestVal = mmr; bestI = i; }
    }
    if (bestI >= 0) picked.push(scored[bestI]);
  }

  picked.sort((a, b) => a.idx - b.idx);
  return picked.map((x) => `${x.sp}：${x.clean}`).join(' / ').slice(0, 260);
}

export async function buildSessions(db, { gapMs = 15 * 60 * 1000, settleMs = 10 * 60 * 1000, maxTurns = 20, minTurns = 3, maxNewSessions = 120, embedFn = embedOne, maxEmbed = 64, now = Date.now() } = {}) {
  try { ensureVecIndex(db, { kinds: ['episode'] }); } catch { /* optional */ }

  const keys = db.prepare(`
    SELECT DISTINCT conv_key FROM v7_episodes
    WHERE conv_key IS NOT NULL AND conv_key <> '' AND sensitive = 0 AND l4 = 0
  `).all().map((r) => r.conv_key);

  const ins = db.prepare(`
    INSERT OR IGNORE INTO v7_sessions(id, conv_key, start_at, end_at, turn_count, speakers, episode_ids, digest, transcript, status, created_at, updated_at, meta)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
  `);

  let created = 0;
  const nowIso = new Date(now).toISOString();

  for (const key of keys) {
    if (created >= maxNewSessions) break;
    const lastEnd = db.prepare("SELECT MAX(end_at) AS mx FROM v7_sessions WHERE conv_key = ?").get(key)?.mx || '';
    const rows = lastEnd
      ? db.prepare("SELECT id, text, created_at, speaker, conv_key, meta FROM v7_episodes WHERE conv_key = ? AND sensitive = 0 AND l4 = 0 AND created_at > ? ORDER BY created_at ASC LIMIT 2400").all(key, lastEnd)
      : db.prepare("SELECT id, text, created_at, speaker, conv_key, meta FROM v7_episodes WHERE conv_key = ? AND sensitive = 0 AND l4 = 0 ORDER BY created_at ASC LIMIT 2400").all(key);

    if (!rows.length) continue;

    // 切分会话段（忽略纯噪声行，保持时间连续）
    const segments = [];
    let cur = [];
    let prevMs = 0;
    for (const r of rows) {
      if (isNoiseEpisodeText(r.text)) continue;
      const ms = Date.parse(r.created_at || '') || 0;
      if (cur.length && ((ms - prevMs > gapMs) || cur.length >= maxTurns)) {
        segments.push(cur);
        cur = [];
      }
      cur.push(r);
      prevMs = ms;
    }
    if (cur.length) segments.push(cur);

    db.exec('BEGIN');
    try {
      for (const seg of segments) {
        if (created >= maxNewSessions) break;
        if (seg.length < minTurns) continue;
        const endAt = seg[seg.length - 1].created_at || nowIso;
        const endMs = Date.parse(endAt) || 0;
        // 最后一段若还在活跃聊天中（距现在 < settleMs 且未满 maxTurns），等静默后再封存
        if (seg.length < maxTurns && now - endMs < settleMs) continue;

        const startAt = seg[0].created_at || endAt;
        const epIds = seg.map((r) => r.id);
        const sid = 'sess_' + sha(`${key}|${epIds[0]}|${epIds[epIds.length - 1]}`).slice(0, 18);
        const speakers = [...new Set(seg.map((r) => displaySpeaker(r)))];
        const digest = extractiveSessionDigest(db, seg);
        if (!digest || digest.length < 12) continue;

        const transcript = seg
          .map((r) => `[${String(r.created_at || '').slice(11, 16)}] ${displaySpeaker(r)}：${cleanSnippet(r.text, 100)}`)
          .join('\n')
          .slice(0, 1600);

        const res = ins.run(
          sid, key, startAt, endAt, seg.length,
          JSON.stringify(speakers), JSON.stringify(epIds),
          digest, transcript, endAt, nowIso,
          JSON.stringify({ method: 'centroid-mmr-extractive', version: '0.8.0' })
        );
        if (Number(res.changes) > 0) {
          created += 1;
          try {
            upsertFtsDoc(db, { docId: sid, kind: 'session', convKey: key, speakerText: speakers.join(' '), bodyText: digest });
          } catch { /* best effort */ }
        }
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }

  // 增量补全缺失会话向量（支持批量 embedMany 加速）
  let embedded = 0;
  if (embedFn) {
    const missing = db.prepare(`
      SELECT s.id, s.conv_key, s.digest
      FROM v7_sessions s
      LEFT JOIN v7_vecs v ON v.kind = 'session' AND v.target_id = s.id
      WHERE s.status = 'active' AND v.target_id IS NULL
      ORDER BY s.end_at DESC
      LIMIT ?
    `).all(maxEmbed);

    if (missing.length) {
      let vecs = null;
      if (embedFn === embedOne) {
        try { vecs = await embedMany(missing.map((r) => r.digest)); } catch { vecs = null; }
      }
      for (let i = 0; i < missing.length; i += 1) {
        try {
          const v = vecs && vecs[i] ? vecs[i] : await embedFn(missing[i].digest);
          if (v && v.length) {
            upsertVec(db, { kind: 'session', targetId: missing[i].id, key: missing[i].conv_key, vec: v });
            embedded += 1;
          }
        } catch { /* skip */ }
      }
    }
  }

  return { ok: true, sessionsCreated: created, embedded };
}

// =============================================================================
// 3. 稀疏语义联想图谱（v7_links.related，内存矩阵秒级构建）
// =============================================================================
export function buildAssociativeLinks(db, { minCos = 0.78, maxPerNode = 3, maxNodes = 800 } = {}) {
  ensureVecIndex(db, { kinds: ['note'] });
  const notes = db.prepare("SELECT id, conv_key FROM v7_notes WHERE status='active' AND sensitive=0 AND l4=0 ORDER BY importance DESC, created_at DESC LIMIT ?").all(maxNodes);
  if (!notes.length) return { ok: true, checked: 0, added: 0 };

  const ins = db.prepare(`
    INSERT OR IGNORE INTO v7_links(id, from_id, to_id, relation, weight, evidence_ids, created_by, model, created_at, meta)
    VALUES (?, ?, ?, 'related', ?, '[]', 'local_automaton', 'bge-m3', ?, ?)
  `);
  const nowIso = new Date().toISOString();
  let added = 0;

  db.exec('BEGIN');
  try {
    for (const n of notes) {
      const vec = getVecFromMemory(db, 'note', n.id);
      if (!vec) continue;
      const hits = searchVecMatrix(db, { kind: 'note', key: n.conv_key, queryVec: vec, limit: maxPerNode + 2, minScore: minCos });
      let linked = 0;
      for (const h of hits) {
        if (h.id === n.id) continue;
        const pair = [n.id, h.id].sort();
        const lid = 'ln_' + sha(`${pair[0]}|${pair[1]}|related`).slice(0, 24);
        const r = ins.run(lid, pair[0], pair[1], Number(h.score.toFixed(3)), nowIso, JSON.stringify({ cos: Number(h.score.toFixed(4)) }));
        if (Number(r.changes) > 0) added += 1;
        linked += 1;
        if (linked >= maxPerNode) break;
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }

  return { ok: true, checked: notes.length, added };
}

// =============================================================================
// 4. L4 漏网审计与原型质心向量防线（不把 L4 原文向量存盘，只存抽象质心）
// =============================================================================
export function auditLeakedL4(db, { apply = false } = {}) {
  const rows = db.prepare("SELECT id, text, conv_key, created_at FROM v7_episodes WHERE sensitive = 0 AND l4 = 0").all();
  const hits = [];
  for (const r of rows) {
    if (isSensitiveText(r.text)) {
      hits.push({ id: r.id, conv_key: r.conv_key, at: r.created_at, isL4: isL4Text(r.text) });
    }
  }
  if (apply && hits.length) {
    db.exec('BEGIN');
    try {
      const upd = db.prepare("UPDATE v7_episodes SET sensitive = 1, l4 = CASE WHEN ? = 1 THEN 1 ELSE l4 END, privacy = 'sensitive' WHERE id = ?");
      const delVec = db.prepare("DELETE FROM v7_vecs WHERE kind = 'episode' AND target_id = ?");
      for (const h of hits) {
        upd.run(h.isL4 ? 1 : 0, h.id);
        delVec.run(h.id);
        removeVecInMemory(db, 'episode', h.id);
        try { deleteFtsDoc(db, h.id); } catch { /* ignore */ }
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }
  return { ok: true, scanned: rows.length, leaked: hits.length, applied: Boolean(apply), ids: hits.map((x) => x.id) };
}

export async function buildL4Centroids(db, { embedFn = embedMany, maxSamples = 64, k = 8 } = {}) {
  const rows = db.prepare("SELECT text FROM v7_episodes WHERE l4 = 1 AND length(text) >= 10 ORDER BY created_at DESC LIMIT ?").all(maxSamples);
  if (rows.length < k) return { ok: true, skipped: true, reason: 'insufficient_l4_samples', count: rows.length };

  const vecs = [];
  for (let i = 0; i < rows.length; i += 16) {
    const batch = rows.slice(i, i + 16).map((r) => String(r.text || '').slice(0, 400));
    try {
      const out = await embedFn(batch);
      for (const v of out || []) if (v && v.length) vecs.push(Float32Array.from(v));
    } catch { break; }
  }
  if (vecs.length < k) return { ok: false, error: 'embed_failed', embedded: vecs.length };

  const dim = vecs[0].length;
  // 简单确定性 k-means++（8 轮迭代，纯 CPU < 5ms）
  const normVec = (v) => {
    let n = 0; for (let i = 0; i < dim; i += 1) n += v[i] * v[i];
    n = Math.sqrt(n) || 1;
    const o = new Float32Array(dim);
    for (let i = 0; i < dim; i += 1) o[i] = v[i] / n;
    return o;
  };
  const normData = vecs.map(normVec);
  const centroids = [normData[0]];
  while (centroids.length < k) {
    let bestIdx = 0, bestDist = -1;
    for (let i = 0; i < normData.length; i += 1) {
      let maxSim = -1;
      for (const c of centroids) maxSim = Math.max(maxSim, unitDot(normData[i], c));
      const dist = 1 - maxSim;
      if (dist > bestDist) { bestDist = dist; bestIdx = i; }
    }
    centroids.push(normData[bestIdx]);
  }

  for (let iter = 0; iter < 8; iter += 1) {
    const sums = Array.from({ length: k }, () => new Float32Array(dim));
    const cnts = new Int32Array(k);
    for (const v of normData) {
      let bi = 0, bs = -2;
      for (let c = 0; c < k; c += 1) {
        const s = unitDot(v, centroids[c]);
        if (s > bs) { bs = s; bi = c; }
      }
      for (let d = 0; d < dim; d += 1) sums[bi][d] += v[d];
      cnts[bi] += 1;
    }
    for (let c = 0; c < k; c += 1) {
      if (cnts[c] > 0) centroids[c] = normVec(sums[c]);
    }
  }

  saveL4Centroids(db, centroids);
  return { ok: true, samples: normData.length, centroids: centroids.length, dim };
}

// =============================================================================
// 5. 零外部 LLM 自动记忆提炼器（基于本地 CPU bge-m3 语义原型对比 + 结构线索，0 API 费用 / 0 VRAM）
// =============================================================================
const ASPECT_RUBRICS = [
  { aspect: 'promise', kind: 'thread', text: '约定 承诺 提醒 计划 待办 以后 下次 别忘了 答应 预约 截止' },
  { aspect: 'preference', kind: 'note', text: '长期喜好 口味偏好 爱吃 爱喝 讨厌 受不了 不吃 不要加 习惯 偏好' },
  { aspect: 'identity', kind: 'note', text: '称呼 名字 设定 规矩 底线 原则 身份 生日 大学 住址 规则' },
  { aspect: 'fact', kind: 'note', text: '重要近况 身体 生病 医院 检查 诊断 学习 工作 决定 买了 换了' },
];
const TRIVIAL_RUBRIC = '哈哈 笑死 斗嘴 吐槽 打招呼 早安 晚安 闲聊 玩笑 表情包 斗图';
const FUTURE_CUE_RE = /以后|下次|明天|后天|周[一二三四五六日天]|下周|下个月|记得|提醒|别忘|答应|约好|说好|计划|打算|准备去|要交|截止|到点/;
const LONG_TERM_CUE_RE = /以后|下次|不要|别加|不喜欢|喜欢吃|喜欢喝|爱吃|爱喝|讨厌|受不了|过敏|习惯|约定|说好|答应|记得|提醒|别忘|叫我|称呼|规矩|底线|原则|医院|医生|生病|检查|诊断|开药|吃药|买了|换了|决定|计划|搬家|开学|放假|生日|住在|学校|宿舍|上班|工作/;
const CLOSURE_CUE_RE = /已经(?:做完|完成|买好|办好|搞定|去了|交了|弄好|解决)|做完了|完成了|买好了|办好了|搞定了|取消了|不去了|不用提醒|改期|推迟到/;
const CLOSURE_NEG_RE = /还没|没做完|没完成|没买好|没办好|没搞定|没去|如果|要是|打算|准备|快要/;

function hasSharedTopicTerm(a, b) {
  const extract = (s) => {
    const clean = String(s || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();
    const out = new Set();
    for (const m of clean.matchAll(/[a-z0-9]{2,}/g)) out.add(m[0]);
    for (const m of clean.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
      const seg = m[0];
      for (let i = 0; i + 2 <= seg.length; i += 1) {
        const bg = seg.slice(i, i + 2);
        if (!/^(?:已经|完成|做完|搞定|取消|不用|提醒|我们|你们|今天|明天|昨天|记得|这个|那个)$/.test(bg)) {
          out.add(bg);
        }
      }
    }
    return out;
  };
  const sa = extract(a);
  if (!sa.size) return false;
  for (const t of extract(b)) if (sa.has(t)) return true;
  return false;
}

let _rubricVecsCache = null;

async function getRubricVecs(embedFn) {
  if (_rubricVecsCache) return _rubricVecsCache;
  const texts = [...ASPECT_RUBRICS.map((r) => r.text), TRIVIAL_RUBRIC];
  let vecs = null;
  if (embedFn === embedOne) {
    try { vecs = await embedMany(texts); } catch { vecs = null; }
  }
  if (!vecs || vecs.length !== texts.length) {
    vecs = [];
    for (const t of texts) {
      const v = await embedFn(t);
      if (!v || !v.length) return null;
      vecs.push(v);
    }
  }
  _rubricVecsCache = {
    aspects: vecs.slice(0, ASPECT_RUBRICS.length).map((v) => Float32Array.from(v)),
    trivial: Float32Array.from(vecs[ASPECT_RUBRICS.length]),
  };
  return _rubricVecsCache;
}

export async function autoDistillRecent(db, {
  maxCandidates = 16,
  minScore = 0.58,
  minMargin = 0.095,
  dedupeCos = 0.84,
  embedFn = embedOne,
} = {}) {
  // 默认水位从已有活跃小记最新时间起算（全新库从 1970 起算），避免重复提炼历史
  let watermark = getMeta(db, 'automaton_distill_watermark');
  if (!watermark) {
    watermark = db.prepare("SELECT MAX(created_at) AS mx FROM v7_notes WHERE status='active'").get()?.mx || '1970-01-01T00:00:00.000Z';
    setMeta(db, 'automaton_distill_watermark', watermark);
  }

  // 只对私聊做自动提炼（群聊先保留原文+会话+实体，不自动写 notes）
  const rows = db.prepare(`
    SELECT id, text, created_at, speaker, conv_key, meta
    FROM v7_episodes
    WHERE conv_key LIKE 'private:%' AND sensitive = 0 AND l4 = 0 AND created_at > ?
    ORDER BY created_at ASC
    LIMIT ?
  `).all(watermark, maxCandidates * 3);

  if (!rows.length) return { ok: true, scanned: 0, distilledNotes: 0, distilledThreads: 0, closedThreads: 0, watermark };

  // 组装相邻 2 轮上下文对，过滤短噪声
  const candidates = [];
  let maxSeenAt = watermark;
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    if (r.created_at > maxSeenAt) maxSeenAt = r.created_at;
    const clean = cleanSnippet(r.text, 220);
    if (clean.length < 12 || isNoiseEpisodeText(clean)) continue;
    let paired = null;
    if (i + 1 < rows.length && rows[i + 1].conv_key === r.conv_key && displaySpeaker(rows[i + 1]) !== displaySpeaker(r)) {
      const gap = Math.abs((Date.parse(rows[i + 1].created_at) || 0) - (Date.parse(r.created_at) || 0));
      const nextClean = cleanSnippet(rows[i + 1].text, 160);
      if (gap <= 120_000 && nextClean.length >= 6 && !isNoiseEpisodeText(nextClean)) {
        paired = { row: rows[i + 1], clean: nextClean };
      }
    }
    const text = paired
      ? `${displaySpeaker(r)}：${clean} / ${displaySpeaker(paired.row)}：${paired.clean}`
      : `${displaySpeaker(r)}：${clean}`;
    const evIds = paired ? [r.id, paired.row.id] : [r.id];
    const at = paired ? paired.row.created_at : r.created_at;
    candidates.push({ convKey: r.conv_key, text: text.slice(0, 260), evIds, at, speaker: r.speaker });
    if (paired) {
      if (paired.row.created_at > maxSeenAt) maxSeenAt = paired.row.created_at;
      i += 1;
    }
    if (candidates.length >= maxCandidates) break;
  }

  if (!candidates.length) {
    setMeta(db, 'automaton_distill_watermark', maxSeenAt);
    return { ok: true, scanned: rows.length, candidates: 0, distilledNotes: 0, distilledThreads: 0, closedThreads: 0, watermark: maxSeenAt };
  }

  if (!embedFn) {
    return { ok: false, skipped: true, reason: 'embed_unavailable' };
  }

  const rubVecs = await getRubricVecs(embedFn).catch(() => null);
  if (!rubVecs) {
    return { ok: false, skipped: true, reason: 'embed_unavailable' };
  }

  // 一次批量向量化所有候选（同时用于原型分类、向量去重与落库，零冗余计算！）
  let candVecs = null;
  if (embedFn === embedOne) {
    try { candVecs = await embedMany(candidates.map((c) => c.text)); } catch { candVecs = null; }
  }
  if (!candVecs || candVecs.length !== candidates.length) {
    candVecs = [];
    for (const c of candidates) {
      try { candVecs.push(await embedFn(c.text)); } catch { candVecs.push(null); }
    }
  }

  ensureVecIndex(db, { kinds: ['note', 'thread'] });

  let distilledNotes = 0;
  let distilledThreads = 0;
  let closedThreads = 0;
  const nowIso = new Date().toISOString();

  for (let ci = 0; ci < candidates.length; ci += 1) {
    const c = candidates[ci];
    const rawVec = candVecs[ci];
    if (!rawVec || !rawVec.length) continue;
    const vec = Float32Array.from(rawVec);

    const trivialScore = unitDot(vec, rubVecs.trivial);
    let bestRub = null;
    let bestScore = -1;
    for (let ri = 0; ri < ASPECT_RUBRICS.length; ri += 1) {
      const s = unitDot(vec, rubVecs.aspects[ri]);
      if (s > bestScore) { bestScore = s; bestRub = ASPECT_RUBRICS[ri]; }
    }

    // 先检查是否触发已有 open thread 的自然闭环（排除否定/假设句，要求高语义相似度 >=0.72 且共享主题词，或 >=0.80 极高相似度，防止正则误结案）
    try {
      if (CLOSURE_CUE_RE.test(c.text) && !CLOSURE_NEG_RE.test(c.text)) {
        const openThreads = db.prepare("SELECT id, text, created_at, meta FROM v7_threads WHERE conv_key = ? AND status = 'open' AND sensitive = 0 AND l4 = 0").all(c.convKey);
        for (const th of openThreads) {
          if (String(th.created_at || '') >= String(c.at || '')) continue;
          const thMeta = safeJson(th.meta, {});
          if (thMeta.pinned === true) continue;
          const tVec = getVecFromMemory(db, 'thread', th.id);
          const sim = tVec ? unitDot(vec, tVec) : 0;
          const topicMatched = sim >= 0.80 || (sim >= 0.72 && hasSharedTopicTerm(th.text, c.text));
          if (topicMatched) {
            db.prepare("UPDATE v7_threads SET status = 'done', updated_at = ?, meta = ? WHERE id = ? AND status = 'open'").run(
              nowIso,
              JSON.stringify({ ...thMeta, closedByAutomaton: true, closedAt: nowIso, closureEvidence: c.evIds, closureSim: Number(sim.toFixed(3)) }),
              th.id
            );
            removeVecInMemory(db, 'thread', th.id);
            try { deleteFtsDoc(db, th.id); } catch { /* ignore */ }
            closedThreads += 1;
          }
        }
      }
    } catch { /* closure best effort */ }

    const margin = bestScore - trivialScore;
    if (!bestRub || bestScore < minScore || margin < minMargin) continue;
    // 防逗嘴误沉淀：必须具备明确长期记忆结构线索，且不单独沉淀纯自言自语的 self 斗嘴
    const hasCue = bestRub.kind === 'thread' ? FUTURE_CUE_RE.test(c.text) : LONG_TERM_CUE_RE.test(c.text);
    if (!hasCue) continue;
    if (c.speaker === 'self' && c.evIds.length < 2) continue;

    // 向量查重（防重复沉淀）
    const targetKind = (bestRub.kind === 'thread' && FUTURE_CUE_RE.test(c.text)) ? 'thread' : 'note';
    const near = searchVecMatrix(db, { kind: targetKind, key: c.convKey, queryVec: vec, limit: 2, minScore: dedupeCos });
    if (near.length) continue;

    const meta = JSON.stringify({
      source: 'local_automaton',
      aspect: bestRub.aspect,
      rubricCos: Number(bestScore.toFixed(4)),
      trivialCos: Number(trivialScore.toFixed(4)),
      margin: Number(margin.toFixed(4)),
    });

    if (targetKind === 'thread') {
      const tid = 'auto_t_' + sha(`${c.convKey}|${c.text}|${c.evIds.join(',')}`).slice(0, 18);
      const r = db.prepare(`
        INSERT OR IGNORE INTO v7_threads(id, text, owner, cue, due_at, conv_key, sensitive, l4, status, evidence_ids, created_by, model, created_at, updated_at, clarity, meta)
        VALUES (?, ?, ?, NULL, NULL, ?, 0, 0, 'open', ?, 'local_automaton', 'bge-m3-local', ?, ?, 'vivid', ?)
      `).run(tid, c.text, c.speaker === 'owner' ? 'owner' : 'self', c.convKey, JSON.stringify(c.evIds), c.at, nowIso, meta);
      if (Number(r.changes) > 0) {
        distilledThreads += 1;
        for (const eid of c.evIds) {
          db.prepare("INSERT OR IGNORE INTO v7_links(id, from_id, to_id, relation, weight, evidence_ids, created_by, model, created_at, meta) VALUES (?, ?, ?, 'derived_from', 1, ?, 'local_automaton', 'bge-m3-local', ?, NULL)")
            .run('ln_' + sha(`${tid}|${eid}|derived`).slice(0, 24), tid, eid, JSON.stringify([eid]), nowIso);
        }
        upsertVec(db, { kind: 'thread', targetId: tid, key: c.convKey, vec, now: nowIso });
        try { upsertFtsDoc(db, { docId: tid, kind: 'thread', convKey: c.convKey, speakerText: c.speaker, bodyText: c.text }); } catch { /* ignore */ }
      }
    } else {
      const nid = 'auto_n_' + sha(`${c.convKey}|${c.text}|${c.evIds.join(',')}`).slice(0, 18);
      const imp = Math.min(86, Math.round(56 + Math.max(0, bestScore - 0.5) * 90));
      const cfg = getRuntimeConfig();
      const subjJson = JSON.stringify([cfg.personaName, cfg.ownerName]);
      const spkText = `${cfg.personaName} ${cfg.ownerName}`;
      const r = db.prepare(`
        INSERT OR IGNORE INTO v7_notes(id, statement, aspects, subjects, topics, evidence_ids, conv_key, sensitive, l4, confidence, importance, valid_from, valid_to, status, supersedes, created_by, model, prompt_version, created_at, updated_at, legacy_kind, clarity, meta)
        VALUES (?, ?, ?, ?, '[]', ?, ?, 0, 0, ?, ?, ?, NULL, 'active', NULL, 'local_automaton', 'bge-m3-local', 'auto-0.9.2', ?, ?, NULL, 'vivid', ?)
      `).run(nid, c.text, JSON.stringify([bestRub.aspect]), subjJson, JSON.stringify(c.evIds), c.convKey, Number(bestScore.toFixed(3)), imp, c.at, c.at, nowIso, meta);
      if (Number(r.changes) > 0) {
        distilledNotes += 1;
        for (const eid of c.evIds) {
          db.prepare("INSERT OR IGNORE INTO v7_links(id, from_id, to_id, relation, weight, evidence_ids, created_by, model, created_at, meta) VALUES (?, ?, ?, 'derived_from', 1, ?, 'local_automaton', 'bge-m3-local', ?, NULL)")
            .run('ln_' + sha(`${nid}|${eid}|derived`).slice(0, 24), nid, eid, JSON.stringify([eid]), nowIso);
        }
        upsertVec(db, { kind: 'note', targetId: nid, key: c.convKey, vec, now: nowIso });
        try { upsertFtsDoc(db, { docId: nid, kind: 'note', convKey: c.convKey, speakerText: spkText, bodyText: c.text }); } catch { /* ignore */ }
      }
    }
  }

  setMeta(db, 'automaton_distill_watermark', maxSeenAt);
  return { ok: true, scanned: rows.length, candidates: candidates.length, distilledNotes, distilledThreads, closedThreads, watermark: maxSeenAt };
}

export async function runAutomatonTick(db, { embedFn = embedOne, buildLinks = false } = {}) {
  const t0 = Date.now();
  const yieldTick = () => new Promise((r) => setImmediate(r));
  // 极轻量微批（最多 6 段会话 / 4 条补嵌），并步间让出事件循环，绝不与线上聊天抢占 CPU/Ollama
  const chunks = await sliceLongNotes(db, { embedFn, maxEmbed: 4 }).catch((e) => ({ ok: false, error: String(e?.message || e) }));
  await yieldTick();
  const sessions = await buildSessions(db, { embedFn, maxNewSessions: 6, maxEmbed: 4 }).catch((e) => ({ ok: false, error: String(e?.message || e) }));
  await yieldTick();
  const distill = await autoDistillRecent(db, { embedFn, maxCandidates: 8 }).catch((e) => ({ ok: false, error: String(e?.message || e) }));
  await yieldTick();
  const links = buildLinks ? buildAssociativeLinks(db, { maxNodes: 800 }) : null;
  return { ok: true, took_ms: Date.now() - t0, chunks, sessions, distill, links };
}
