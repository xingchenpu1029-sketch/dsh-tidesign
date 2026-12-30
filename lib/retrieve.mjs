// 潮信 0.8.0 检索/注入组装器：
//   - MMR 向量语义去重（消除同义或高度重复的候选条目）
//   - 长笔记精准段落提取（千字长小记优先注入命中段落，不再盲目截断前 150 字）
//   - 短原文 ±2 轮情景窗口展开（带真实群友/私聊说话人昵称，还原完整因果）
//   - 整行安全预算打包（绝不半句腰斩或留悬挂 "- ["）
//   - 情景回放接口 getEpisodeContext（供 MCP tidesign_memory_context 主动展开记忆）
import { searchHybrid, searchLexical, queryInfo, rowToSection, selectCoherentNeighbors } from './search.mjs';
import { markRecalled } from './decay.mjs';
import { embedOne } from './embed.mjs';
import { getVecFromMemory } from './vec-index.mjs';
import { displaySpeaker, isNoiseEpisodeText } from './automaton.mjs';

function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }
function short(s, n) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}
function normDedupe(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/…+$/g, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}
function normTemplate(norm) {
  return String(norm || '').replace(/\d+/g, '#');
}
function charBigramJaccard(a, b) {
  if (!a || !b || a.length < 6 || b.length < 6) return 0;
  const sa = new Set();
  for (let i = 0; i + 1 < a.length; i += 1) sa.add(a.slice(i, i + 2));
  const sb = new Set();
  for (let i = 0; i + 1 < b.length; i += 1) sb.add(b.slice(i, i + 2));
  let inter = 0;
  for (const bg of sa) if (sb.has(bg)) inter += 1;
  const uni = sa.size + sb.size - inter;
  return uni > 0 ? inter / uni : 0;
}
function unitDot(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let d = 0;
  for (let i = 0; i < a.length; i += 1) d += a[i] * b[i];
  return d;
}

export function queryTerms(q) { return queryInfo(q).terms || []; }

/**
 * 语义 + 模板多维去重：利用常驻内存 Float32Array 向量 O(1) 计算候选间相似度，
 * 并在无向量模式下补充数字模板折叠与字符二元组 Jaccard 去重，防止仅差数字的重复条目霸屏。
 */
function selectDiverse(db, candidates, { maxCount = 3, maxCos = 0.85, seenNorms = new Set(), seenVecs = [] } = {}) {
  const picked = [];
  const seenTemplates = new Set();
  for (const prev of seenNorms) {
    const tpl = normTemplate(prev);
    if (tpl.length >= 8) seenTemplates.add(tpl);
  }
  for (const c of candidates) {
    if (picked.length >= maxCount) break;
    const rawTxt = c.bestSnippet || c.row?.statement || c.row?.digest || c.row?.text || '';
    const norm = normDedupe(rawTxt);
    if (!norm) continue;
    if (seenNorms.has(norm)) continue;

    const tpl = normTemplate(norm);
    if (tpl.length >= 8 && seenTemplates.has(tpl)) continue;

    // 检查子串级文本重复与高二元组重合（防短句完全包含或仅差少量字/数字的模板刷屏）
    let textDup = false;
    for (const prev of seenNorms) {
      if (norm.length >= 8 && prev.length >= 8 && (prev.includes(norm) || norm.includes(prev))) {
        textDup = true;
        break;
      }
      if (charBigramJaccard(norm, prev) >= 0.80) {
        textDup = true;
        break;
      }
    }
    if (textDup) continue;

    const vec = getVecFromMemory(db, c.kind, c.row.id);
    if (vec) {
      let tooClose = false;
      for (const pv of seenVecs) {
        if (unitDot(vec, pv) >= maxCos) { tooClose = true; break; }
      }
      if (tooClose) continue;
    }

    picked.push(c);
    seenNorms.add(norm);
    if (tpl.length >= 8) seenTemplates.add(tpl);
    if (vec) seenVecs.push(vec);
  }
  return picked;
}

/**
 * 若长笔记没有命中 chunk（或 chunk 缺失），按查询词定位最相关句子窗口，不再盲目截断前 150 字。
 */
function bestPassageForNote(statement, terms, maxLen = 175) {
  const text = String(statement || '').replace(/\s+/g, ' ').trim();
  if (text.length <= maxLen) return text;
  const sents = text.match(/[^。！？；\n]+[。！？；\n]*/g) || [text];
  if (sents.length <= 1 || !terms?.length) return short(text, maxLen);

  let bestIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < sents.length; i += 1) {
    const low = sents[i].toLowerCase();
    let sc = 0;
    for (const t of terms) if (low.includes(t)) sc += (t.length >= 2 ? 2 : 1);
    if (sc > bestScore) { bestScore = sc; bestIdx = i; }
  }
  if (bestScore <= 0) return short(text, maxLen);

  let out = sents[bestIdx].trim();
  if (out.length < maxLen - 30 && bestIdx + 1 < sents.length) {
    const nxt = `${out} ${sents[bestIdx + 1].trim()}`;
    if (nxt.length <= maxLen + 20) out = nxt;
  }
  if (out.length < maxLen - 30 && bestIdx - 1 >= 0) {
    const prv = `${sents[bestIdx - 1].trim()} ${out}`;
    if (prv.length <= maxLen + 20) out = prv;
  }
  return short(out, maxLen);
}

/**
 * 为短原文自动展开同会话语义连贯微对话上下文（群聊自动过滤无关并行话题线，保留同人连发与真正互回）。
 */
function expandEpisodeSnippet(db, row, maxLen = 175) {
  const baseText = String(row.text || '').replace(/\s+/g, ' ').trim();
  const sp = displaySpeaker(row);
  const isGroup = String(row?.conv_key || '').startsWith('group:');
  const expandLimit = isGroup ? 100 : 85;
  if (baseText.length >= expandLimit || !row.conv_key || !row.created_at) {
    return `${sp}：${short(baseText, maxLen)}`;
  }
  const { prev, next } = selectCoherentNeighbors(db, row);
  const parts = [];
  if (prev) {
    parts.push(`${displaySpeaker(prev)}：${short(prev.text, 60)}`);
  }
  parts.push(`${sp}：${short(baseText, 95)}`);
  if (next) {
    const nextPart = `${displaySpeaker(next)}：${short(next.text, 60)}`;
    if ([...parts, nextPart].join(' / ').length <= maxLen + 20) parts.push(nextPart);
  }
  return short(parts.join(' / '), maxLen);
}

function recentSections(db, key, now, limit = { threads: 3, notes: 3, episodes: 4 }) {
  const threads = db.prepare("SELECT id, text, owner, due_at, created_at, conv_key FROM v7_threads WHERE conv_key=? AND status='open' AND sensitive=0 AND l4=0 AND COALESCE(clarity,'vivid') <> 'forgotten' ORDER BY created_at DESC LIMIT 6").all(String(key)).slice(0, limit.threads);
  const notes = db.prepare("SELECT id, statement, importance, created_at, conv_key, legacy_kind FROM v7_notes WHERE conv_key=? AND status='active' AND sensitive=0 AND l4=0 AND COALESCE(clarity,'vivid') <> 'forgotten' ORDER BY importance DESC, created_at DESC LIMIT 6").all(String(key)).slice(0, limit.notes);
  const episodes = db.prepare("SELECT id, text, created_at, speaker, conv_key, meta FROM v7_episodes WHERE conv_key=? AND sensitive=0 AND l4=0 AND COALESCE(clarity,'vivid') <> 'forgotten' ORDER BY created_at DESC LIMIT ?").all(String(key), limit.episodes * 3);
  const cleanEps = episodes.filter((e) => !isNoiseEpisodeText(e.text)).slice(0, limit.episodes);
  return {
    threads: threads.map((r) => rowToSection('thread', r)),
    notes: notes.map((r) => rowToSection('note', r)),
    episodes: cleanEps.map((r) => rowToSection('episode', r)),
  };
}

/**
 * 整行安全拼接：只在整行能放进 max 预算内时才追加，绝不出现半句腰斩或孤立标题。
 */
function packSectionLines(lines, header, entries, max) {
  if (!entries.length) return [];
  const baseLen = lines.length ? lines.join('\n').length + 1 : 0;
  if (baseLen + header.length + 1 + entries[0].line.length > max) return [];
  lines.push(header);
  const accepted = [];
  for (const e of entries) {
    const nextLen = lines.join('\n').length + 1 + e.line.length;
    if (nextLen > max) break;
    lines.push(e.line);
    accepted.push(e);
  }
  return accepted;
}

export async function recallNext(db, {
  q = '',
  key,
  context = '',
  budget = 1150,
  excludeRecentSec = 0,
  now = Date.now(),
  embedFn = embedOne,
  useVector = true,
  useRerank = true,
} = {}) {
  const t0 = Date.now();
  if (!key) throw Object.assign(new Error('key is required for v7 scope'), { statusCode: 400 });
  const max = clamp(Number(budget) || 1150, 200, 1200);
  const qinfo = queryInfo(q, now);

  let searchStats = null;
  let embedMs = 0;
  let rerankMs = 0;
  let reranked = false;
  let abstained = false;
  let gate = null;
  let pickedAll = [];

  if (qinfo.intent === 'empty' || qinfo.intent === 'filler') {
    abstained = true;
    gate = { abstained: true, reason: qinfo.intent };
  } else {
    const res = await searchHybrid(db, {
      q,
      key,
      context,
      limit: 20,
      useVector,
      useRerank,
      excludeRecentSec,
      embedFn,
      now,
    });
    pickedAll = res.items || [];
    searchStats = res.stats;
    embedMs = res.stats?.embedMs || 0;
    rerankMs = res.stats?.rerankMs || 0;
    reranked = Boolean(res.stats?.reranked);
    abstained = Boolean(res.abstained) || !pickedAll.length;
    gate = res.gate || null;
  }

  const lines = [];
  const items = [];
  const sectionsOut = { threads: [], notes: [], episodes: [] };

  if (!abstained) {
    const seenNorms = new Set();
    const seenVecs = [];

    const threadCands = selectDiverse(db, pickedAll.filter((x) => x.kind === 'thread'), { maxCount: 2, maxCos: 0.88, seenNorms, seenVecs });
    const noteCands = selectDiverse(db, pickedAll.filter((x) => x.kind === 'note'), { maxCount: 3, maxCos: 0.90, seenNorms, seenVecs });
    // 会话摘要与原文共享“相关经历”区，按精排总分择优混排（最多 4 条，且 MMR 互不重复）
    const epAndSessCands = selectDiverse(
      db,
      pickedAll.filter((x) => x.kind === 'episode' || x.kind === 'session'),
      { maxCount: 4, maxCos: 0.88, seenNorms, seenVecs }
    );

    const threadEntries = threadCands.map((c) => {
      const s = rowToSection('thread', c.row);
      return {
        section: s,
        item: { type: 'thread', id: s.id, date: s.date, score: Number(c.score.toFixed(3)), rerankScore: c.rerankScore },
        line: `- [${s.date}] ${short(s.text, 160)}${s.due ? '（约 ' + s.due + '）' : ''}`,
      };
    });

    const noteEntries = noteCands.map((c) => {
      const snippet = c.bestSnippet
        ? short(c.bestSnippet, 260)
        : bestPassageForNote(c.row.statement, qinfo.terms, 260);
      const s = rowToSection('note', c.row, { bestSnippet: snippet });
      return {
        section: s,
        item: { type: 'note', id: s.id, date: s.date, score: Number(c.score.toFixed(3)), rerankScore: c.rerankScore },
        line: `- [${s.date}] ${snippet}`,
      };
    });

    const seenExpanded = [];
    const isExpandedDup = (nk) => {
      if (!nk) return false;
      for (const prev of seenExpanded) {
        if (prev === nk) return true;
        if (nk.length >= 12 && prev.length >= 12 && (prev.includes(nk) || nk.includes(prev))) return true;
      }
      return false;
    };
    const epEntries = [];
    for (const c of epAndSessCands) {
      if (c.kind === 'session') {
        const s = rowToSection('session', c.row);
        const nk = normDedupe(s.text);
        if (isExpandedDup(nk)) continue;
        if (nk) seenExpanded.push(nk);
        epEntries.push({
          section: s,
          item: { type: 'session', id: s.id, date: s.date, score: Number(c.score.toFixed(3)), rerankScore: c.rerankScore },
          line: `- [${s.date}] 对话摘要：${short(s.text, 165)}`,
        });
      } else {
        const expanded = expandEpisodeSnippet(db, c.row, 175);
        const nk = normDedupe(expanded);
        if (isExpandedDup(nk)) continue;
        if (nk) seenExpanded.push(nk);
        const s = rowToSection('episode', c.row, { expandedText: expanded });
        epEntries.push({
          section: { ...s, text: expanded.replace(/^[^：]{1,16}：/, '') },
          item: { type: 'episode', id: s.id, date: s.date, score: Number(c.score.toFixed(3)), rerankScore: c.rerankScore },
          line: `- [${s.date}] ${expanded}`,
        });
      }
    }

    for (const a of packSectionLines(lines, '## 未完成的事', threadEntries, max)) {
      sectionsOut.threads.push(a.section);
      items.push(a.item);
    }
    for (const a of packSectionLines(lines, '## 她的小记', noteEntries, max)) {
      sectionsOut.notes.push(a.section);
      items.push(a.item);
    }
    for (const a of packSectionLines(lines, '## 相关经历', epEntries, max)) {
      sectionsOut.episodes.push(a.section);
      items.push(a.item);
    }
  }

  const total = sectionsOut.threads.length + sectionsOut.notes.length + sectionsOut.episodes.length;
  const block = total ? lines.join('\n') : '';
  const counts = {
    threads: sectionsOut.threads.length,
    notes: sectionsOut.notes.length,
    episodes: sectionsOut.episodes.length,
    total,
  };

  return {
    version: '0.8.0',
    engine: 'next',
    key: String(key),
    block,
    sections: sectionsOut,
    q: String(q || ''),
    items,
    hits: pickedAll.slice(0, 10).map((c) => ({
      id: c.row.id,
      kind: c.kind,
      date: String(c.row.created_at || c.row.end_at || '').slice(0, 10),
      speaker: c.kind === 'episode' ? displaySpeaker(c.row) : (c.kind === 'note' ? '小记' : c.kind),
      text: short(c.bestSnippet || c.row.statement || c.row.digest || c.row.text, 260),
      score: Number(c.score.toFixed(3)),
      rerankScore: c.rerankScore != null ? Number(c.rerankScore.toFixed(4)) : null,
      vecScore: Number((c.vecScore || 0).toFixed(3)),
      evidence_ids: (() => { try { return JSON.parse(c.row.evidence_ids || '[]'); } catch { return []; } })(),
    })),
    counts,
    chars: block.length,
    took_ms: Date.now() - t0,
    embedMs,
    rerankMs,
    reranked,
    lexical: searchStats?.lexical ?? 0,
    semantic: searchStats?.semantic ?? 0,
    scanned: searchStats?.scanned ?? 0,
    abstained: abstained || total === 0,
    gate,
  };
}

/**
 * 情景回放：给定 episode_id（或 note_id，自动取其首条证据 episode），
 * 返回同会话前后 ±window 轮非敏感完整对话，供 MCP tidesign_memory_context 主动深挖。
 */
export function getEpisodeContext(db, { key, id, window = 4 } = {}) {
  const convKey = String(key || '').trim();
  const targetId = String(id || '').trim();
  if (!convKey || !targetId) throw Object.assign(new Error('key and id required'), { statusCode: 400 });
  const win = clamp(Number(window) || 4, 1, 10);

  let ep = db.prepare('SELECT id, text, created_at, speaker, conv_key, sensitive, l4, meta FROM v7_episodes WHERE id = ?').get(targetId);
  // 若传进来的是 note_id 或 thread_id，自动定位它的第一条证据原文
  if (!ep) {
    const n = db.prepare('SELECT evidence_ids, conv_key FROM v7_notes WHERE id = ?').get(targetId)
      || db.prepare('SELECT evidence_ids, conv_key FROM v7_threads WHERE id = ?').get(targetId);
    if (n && n.conv_key === convKey) {
      let ev = [];
      try { ev = JSON.parse(n.evidence_ids || '[]'); } catch { ev = []; }
      if (ev.length) {
        ep = db.prepare('SELECT id, text, created_at, speaker, conv_key, sensitive, l4, meta FROM v7_episodes WHERE id = ?').get(String(ev[0]));
      }
    }
  }
  if (!ep) throw Object.assign(new Error('episode not found: ' + targetId), { statusCode: 404 });
  if (ep.conv_key && ep.conv_key !== convKey) throw Object.assign(new Error('scope mismatch'), { statusCode: 403 });
  if (ep.sensitive || ep.l4) throw Object.assign(new Error('target episode is private/hidden'), { statusCode: 403 });

  const before = db.prepare(`
    SELECT id, text, created_at, speaker, conv_key, meta
    FROM v7_episodes
    WHERE conv_key = ? AND sensitive = 0 AND l4 = 0 AND created_at < ?
    ORDER BY created_at DESC LIMIT ?
  `).all(ep.conv_key, ep.created_at, win).reverse();

  const after = db.prepare(`
    SELECT id, text, created_at, speaker, conv_key, meta
    FROM v7_episodes
    WHERE conv_key = ? AND sensitive = 0 AND l4 = 0 AND created_at > ?
    ORDER BY created_at ASC LIMIT ?
  `).all(ep.conv_key, ep.created_at, win);

  const all = [...before, ep, ...after].map((r) => ({
    id: r.id,
    at: r.created_at,
    speaker: displaySpeaker(r),
    text: String(r.text || '').trim(),
    isTarget: r.id === ep.id,
  }));

  return { ok: true, key: convKey, targetId: ep.id, window: win, turns: all };
}

export function buildBootNext(db, { key, maxChars = 1150, now = Date.now() } = {}) {
  if (!key) throw Object.assign(new Error('key is required for v7 scope'), { statusCode: 400 });
  const max = clamp(Number(maxChars) || 1150, 200, 1200);
  const sections = recentSections(db, String(key), now, { threads: 3, notes: 3, episodes: 4 });
  const lines = ['【潮信 · 新记忆近况】'];
  packSectionLines(lines, '## 未完成的事', sections.threads.map((t) => ({ line: `- [${t.date}] ${short(t.text, 140)}${t.due ? '（约 ' + t.due + '）' : ''}` })), max);
  packSectionLines(lines, '## 她的小记', sections.notes.map((n) => ({ line: `- [${n.date}] ${short(n.text, 150)}` })), max);
  packSectionLines(lines, '## 最近经历', sections.episodes.map((e) => ({ line: `- [${e.date}] ${e.speakerName || e.speaker}：${short(e.text, 140)}` })), max);
  const hasContent = lines.length > 1;
  const block = hasContent ? lines.join('\n') : '';
  return {
    version: '0.8.0',
    engine: 'next',
    key: String(key),
    block,
    sections,
    chars: block.length,
    counts: { threads: sections.threads.length, notes: sections.notes.length, episodes: sections.episodes.length, total: sections.threads.length + sections.notes.length + sections.episodes.length },
  };
}

export function logRecallNext(db, { q, key, budget, out, kind = 'inject', wake = '', mode = '' } = {}) {
  if (!key || !out) return null;
  const safeQ = String(q || '').replace(/\d{7,}/g, '[号码]').slice(0, 200);
  const meta = {
    block: String(out.block || ''),
    source: mode || kind,
    wake: wake || null,
    reranked: Boolean(out.reranked),
    rerankMs: Number(out.rerankMs) || 0,
    abstained: Boolean(out.abstained),
    gate: out.gate || null,
  };
  const r = db.prepare(`
    INSERT INTO v7_recalls(at, kind, query, conv_key, budget, chars, took_ms, selected, counts, meta)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    new Date().toISOString(),
    kind,
    safeQ,
    String(key),
    Number(budget) || 0,
    Number(out.chars) || 0,
    Number(out.took_ms) || 0,
    JSON.stringify(out.items || []),
    JSON.stringify(out.counts || {}),
    JSON.stringify(meta)
  );
  const rid = Number(r.lastInsertRowid);
  try { markRecalled(db, out.items, { now: Date.now() }); } catch { /* best effort */ }
  return { id: rid };
}

export function searchNotesKeyword(db, { q = '', key = '', limit = 10, now = Date.now() } = {}) {
  return searchLexical(db, { q, key: key || null, kind: 'note', limit, now }).map((x) => ({ ...x.row, score: Number(x.score.toFixed(3)) }));
}

export function searchThreadsNext(db, { q = '', key = '', limit = 8, now = Date.now() } = {}) {
  return searchLexical(db, { q, key: key || null, kind: 'thread', limit, now }).map((x) => ({ ...x.row, score: Number(x.score.toFixed(3)) }));
}
