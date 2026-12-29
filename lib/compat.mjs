// 潮信 0.9.1 前端与桥接兼容层：统一 UI / 星图契约与离线做梦整理状态诊断
import { recallNext, logRecallNext } from './retrieve.mjs';
import { searchHybrid } from './search.mjs';
import { v7Stats } from './store.mjs';
import { vecIndexStats } from './vec-index.mjs';
import { CLARITY, getMaintenanceConfig, saveMaintenanceConfig, getMaintenanceMeta } from './decay.mjs';
import { displaySpeaker } from './automaton.mjs';
import { getDreamStatus } from './dreamer.mjs';
import { getRuntimeConfig } from './runtime-config.mjs';

const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
const safeJson = (s, fb) => { try { const v = JSON.parse(s); return v == null ? fb : v; } catch { return fb; } };
const short = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const daysAgo = (iso) => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? Math.max(0, (Date.now() - t) / 86400000) : 3650; };

function safeCount(db, sql, ...p) {
  try { return Number(db.prepare(sql).get(...p)?.n || 0); } catch { return 0; }
}

export function uiStats(db) {
  const notes = safeCount(db, "SELECT COUNT(*) AS n FROM v7_notes WHERE status='active' AND sensitive=0 AND l4=0");
  const threads = safeCount(db, "SELECT COUNT(*) AS n FROM v7_threads WHERE status='open' AND sensitive=0 AND l4=0");
  const eps = safeCount(db, 'SELECT COUNT(*) AS n FROM v7_episodes WHERE sensitive=0 AND l4=0');
  const sessions = safeCount(db, "SELECT COUNT(*) AS n FROM v7_sessions WHERE status='active'");
  const chunks = safeCount(db, 'SELECT COUNT(*) AS n FROM v7_chunks');
  const cards = notes + threads;
  const total = cards + eps;
  const recent = safeCount(db, "SELECT COUNT(*) AS n FROM v7_episodes WHERE sensitive=0 AND l4=0 AND created_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now','-7 days')");
  const span = db.prepare('SELECT MIN(created_at) AS oldest, MAX(created_at) AS newest FROM v7_episodes WHERE sensitive=0 AND l4=0').get() || {};
  const tiers = { transient: 0, short: Math.min(recent, eps), grace: 0, long: Math.max(0, total - Math.min(recent, eps)) };
  const clarity = Object.fromEntries(CLARITY.map((k) => [k, 0]));
  for (const [t, w] of [['v7_notes', "status='active' AND sensitive=0 AND l4=0"], ['v7_threads', "status='open' AND sensitive=0 AND l4=0"], ['v7_episodes', 'sensitive=0 AND l4=0']]) {
    for (const r of db.prepare(`SELECT COALESCE(clarity,'vivid') AS c, COUNT(*) AS n FROM ${t} WHERE ${w} GROUP BY c`).all()) {
      if (clarity[r.c] !== undefined) clarity[r.c] += Number(r.n) || 0;
    }
  }
  return {
    ok: true,
    total,
    cards,
    vectors: eps,
    sessions,
    chunks,
    tiers,
    clarity,
    sources: { native: total },
    kinds: { note: notes, thread: threads, episode: eps, session: sessions },
    span: { oldest: span.oldest || null, newest: span.newest || null },
    db: 'tidesign-next.sqlite',
    sourceLabel: `潮信 0.9.1 · 本地认知记忆引擎（${total} 项 / ${sessions} 会话）`,
    replaceable: '本地认知记忆与离线做梦整理引擎（SQLite FTS5 + 常驻向量矩阵 + 本地 CPU ONNX 精排 + 定时 / 开机补跑）',
  };
}

export function uiHealth(db) {
  const t0 = Date.now();
  const s = uiStats(db);
  return { ok: true, version: '0.9.1', db: s.db, total: s.total, took: Date.now() - t0 };
}

function hitOf(kind, row, score, key, bestSnippet = '') {
  const text = kind === 'note' ? (bestSnippet || row.statement) : kind === 'session' ? row.digest : row.text;
  const at = row.created_at || row.end_at || null;
  const layer = kind === 'episode' ? 'vector' : 'card';
  const aspects = kind === 'note' ? safeJson(row.aspects, []) : kind === 'session' ? ['event'] : [];
  const evidence_ids = safeJson(row.evidence_ids || row.episode_ids, []);
  const source = kind === 'note' || kind === 'session'
    ? 'model_inferred'
    : kind === 'thread'
      ? (row.owner === 'self' ? 'self_utterance' : (row.owner === 'other' || row.owner === 'third_party') ? 'third_party' : 'owner_chat')
      : (row.speaker === 'self' ? 'self_utterance' : (row.speaker === 'owner' || row.speaker === 'owner_chat') ? 'owner_chat' : 'third_party');
  return {
    id: row.id,
    text,
    kind,
    aspects,
    evidence_ids,
    layer,
    importance: kind === 'note' ? Number(row.importance) || 60 : kind === 'thread' ? 80 : 50,
    clarity: row.clarity || 'vivid',
    createdAt: at,
    created_at: at,
    source,
    speaker: kind === 'episode' ? displaySpeaker(row) : null,
    score: Math.round(score * 1000) / 1000,
    tier: 'long',
    conv_key: row.conv_key || key || null,
    extra: {},
    recallCount: Number(safeJson(row.meta, {}).recallCount) || 0,
    feedback: null,
  };
}

export async function uiSearch(db, { q = '', limit = 20, key = null } = {}) {
  const t0 = Date.now();
  const lim = clamp(Number(limit) || 20, 1, 60);
  if (!String(q || '').trim()) {
    return { ok: true, query: String(q || ''), hits: [], took: 0, total: 0, embedMs: 0, rerankMs: 0, scanned: 0, lexical: 0, semantic: 0, abstained: true, gate: { abstained: true, reason: 'empty-query' } };
  }
  const res = await searchHybrid(db, { q, key, limit: lim, useVector: true, useRerank: true });
  const hits = res.items.map((it) => {
    const h = hitOf(it.kind, it.row, it.score, key, it.bestSnippet || '');
    if (it.lexRank) h.lexRank = it.lexRank;
    if (it.semRank) h.semRank = it.semRank;
    h.lexScore = Math.round((it.lexScore || 0) * 100) / 100;
    h.vecScore = Math.round((it.vecScore || 0) * 1000) / 1000;
    if (it.rerankScore != null) h.rerankScore = Math.round(it.rerankScore * 10000) / 10000;
    h.matchReasons = it.reasons || [];
    return h;
  });
  return {
    ok: true,
    query: String(q || ''),
    hits,
    total: res.total,
    took: Date.now() - t0,
    embedMs: res.stats.embedMs || 0,
    rerankMs: res.stats.rerankMs || 0,
    reranked: Boolean(res.stats.reranked),
    scanned: res.stats.scanned || 0,
    lexical: res.stats.lexical || 0,
    semantic: res.stats.semantic || 0,
    abstained: Boolean(res.abstained),
    gate: res.gate || null,
    engine: 'next',
    mode: res.stats.reranked ? 'fts5-matrix-graph-rrf-rerank' : 'fts5-matrix-graph-rrf',
  };
}

export function uiRecent(db, { limit = 20 } = {}) {
  const lim = clamp(Number(limit) || 20, 1, 200);
  const rows = db.prepare("SELECT id, text, created_at, conv_key, clarity, speaker, meta FROM v7_episodes WHERE sensitive=0 AND l4=0 AND COALESCE(clarity,'vivid') <> 'forgotten' ORDER BY created_at DESC LIMIT ?").all(lim);
  const mapped = rows.map((r) => {
    const m = safeJson(r.meta, {});
    const imp = clamp(Number(m.oldImportance || m.importance) || (r.speaker === 'owner' ? 75 : r.speaker === 'self' ? 40 : 55), 5, 100);
    return {
      id: r.id,
      text: r.text,
      createdAt: r.created_at,
      created_at: r.created_at,
      importance: imp,
      key: r.conv_key,
      conv_key: r.conv_key,
      speaker: displaySpeaker(r),
      source: 'native',
      kind: 'episode',
      layer: 'vector',
      clarity: r.clarity || 'vivid',
    };
  });
  // 同时返回 items 与 hits，完整兼容旧 UI 与 vector.html！
  return { ok: true, items: mapped, hits: mapped };
}

export async function uiInjectCompat(db, { q = '', key = null, context = '', excludeRecentSec = 0, wake = '', mode = '' } = {}) {
  const k = key || getRuntimeConfig().defaultKey;
  const out = await recallNext(db, { q, key: k, context, excludeRecentSec: Number(excludeRecentSec) || 0 });
  const rec = logRecallNext(db, { q, key: k, budget: 1150, out, kind: mode || 'ui_inject', wake, mode });
  const counts = {
    ...out.counts,
    // 兼容旧 Bench UI 计数卡片
    promise: out.counts.threads,
    recent: out.counts.notes,
    recall: out.counts.episodes,
    view: 0,
    digests: 0,
  };
  return {
    ok: true,
    query: String(q || ''),
    block: out.block,
    sections: out.sections || null,
    chars: out.chars,
    counts,
    ids: out.items.map((x) => x.id),
    key: k,
    took: out.took_ms,
    tookMs: out.took_ms,
    embedMs: out.embedMs || 0,
    rerankMs: out.rerankMs || 0,
    reranked: Boolean(out.reranked),
    items: out.items,
    abstained: Boolean(out.abstained),
    gate: out.gate || null,
    recallId: rec?.id || null,
    engine: 'next',
    version: '0.9.1',
  };
}

export function uiInjections(db, { limit = 50, id = null } = {}) {
  const map = (r) => {
    const meta = safeJson(r.meta, {});
    const counts = safeJson(r.counts, {});
    const selected = safeJson(r.selected, []);
    return {
      id: Number(r.id),
      at: r.at,
      created_at: r.at,
      query: r.query,
      key: r.conv_key,
      conv_key: r.conv_key,
      chars: Number(r.chars) || 0,
      took_ms: Number(r.took_ms) || 0,
      counts,
      selected,
      ids: selected.map((x) => x && x.id).filter(Boolean),
      block: meta.block || '',
      source: r.kind || '',
      mode: meta.source || r.kind || '',
      wake: meta.wake || null,
      reranked: Boolean(meta.reranked),
      abstained: Boolean(meta.abstained),
    };
  };
  if (id) {
    const r = db.prepare('SELECT * FROM v7_recalls WHERE id = ?').get(Number(id));
    return r ? { ok: true, item: map(r) } : { ok: false, error: 'not found' };
  }
  const lim = clamp(Number(limit) || 50, 1, 200);
  const rows = db.prepare('SELECT * FROM v7_recalls ORDER BY id DESC LIMIT ?').all(lim);
  return { ok: true, items: rows.map(map), total: rows.length };
}

export function uiFeedbackSummary(db) {
  try {
    const rows = db.prepare('SELECT rating, COUNT(*) AS n, MAX(created_at) AS last FROM v7_feedback GROUP BY rating').all();
    let up = 0, down = 0, lastAt = null;
    for (const r of rows) {
      if (r.rating === 'down') down = Number(r.n) || 0;
      else up += Number(r.n) || 0;
      if (r.last && (!lastAt || r.last > lastAt)) lastAt = r.last;
    }
    return { up, down, total: up + down, lastAt };
  } catch {
    return { up: 0, down: 0, total: 0, lastAt: null };
  }
}

export function uiRecordFeedback(db, body = {}) {
  const rating = String(body.rating || body.feedback || body.vote || 'up').toLowerCase() === 'down' ? 'down' : 'up';
  const target = String(body.id || body.targetId || body.target_id || '').slice(0, 120);
  const reason = String(body.reason || '').slice(0, 80);
  const note = String(body.note || body.comment || '').slice(0, 300);
  const query = String(body.query || '').replace(/\d{7,}/g, '[号码]').slice(0, 200);
  const key = body.key || body.conv_key || null;
  db.prepare('INSERT INTO v7_feedback(kind,target_id,rating,reason,note,query,conv_key,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(String(body.kind || 'memory').slice(0, 30), target, rating, reason, note, query, key, new Date().toISOString());
  return { ok: true, feedback: uiFeedbackSummary(db) };
}

export function uiStatus(db, extra = {}) {
  const s = uiStats(db);
  let sizeMB = null;
  try {
    const pc = Number(Object.values(db.prepare('PRAGMA page_count').get() || {})[0]) || 0;
    const ps = Number(Object.values(db.prepare('PRAGMA page_size').get() || {})[0]) || 0;
    if (pc && ps) sizeMB = Number(((pc * ps) / 1048576).toFixed(1));
  } catch { /* ignore */ }
  const fb = uiFeedbackSummary(db);
  return {
    ok: true,
    version: '0.9.1',
    db: { total: s.total, cards: s.cards, vectors: s.vectors, sessions: s.sessions, chunks: s.chunks, clarity: s.clarity, sources: s.sources, kinds: s.kinds, sizeMB, oldest: s.span.oldest, newest: s.span.newest },
    sync: (() => {
      try {
        const row = db.prepare("SELECT v FROM v7_meta WHERE k='vector_sync_state'").get();
        const st = row ? safeJson(row.v, {}) : {};
        return { at: st.at || null, line: Number(st.lines) || 0, totalLines: Number(st.totalLines ?? st.lines) || 0, offset: Number(st.offset) || 0, lagLines: 0, mode: 'realtime-ingest+jsonl-sync' };
      } catch { return { at: null, line: 0, totalLines: 0, lagLines: 0 }; }
    })(),
    maintenance: getMaintenanceMeta(db),
    dream: getDreamStatus(db),
    embedding: { up: null, lastMs: null, downUntil: null, model: 'bge-m3', probed: false },
    reranker: extra.reranker || { up: null, lastMs: null, model: 'mmarco-mMiniLMv2-L12-H384-qint8', provider: 'CPUExecutionProvider' },
    vecIndex: vecIndexStats(db),
    prewarm: extra.prewarm || null,
    automaton: extra.automaton || null,
    quality: { engine: 'next', version: '0.9.1' },
    feedback: fb,
    process: { pid: process.pid, uptimeSec: Math.round(process.uptime()), memMB: Math.round(process.memoryUsage().rss / 1048576) },
    engine: 'next',
    mode: getMaintenanceConfig(db).mode,
  };
}

export function uiArch() {
  return {
    ok: true,
    tree: {
      name: 'dsh-tidesign 0.9.1',
      desc: '本地认知记忆与离线做梦整理引擎 · SQLite FTS5 + 常驻 Float32 向量矩阵 + 本地 CPU ONNX 精排 + 定时 / 开机补跑巩固',
      children: [
        {
          name: '实时接入与隐私防护',
          desc: '毫秒级直推 POST /api/next/ingest + vector-memory.jsonl 增量对账',
          children: [
            { name: 'live.mjs', desc: '幂等 ID 原文入库，保留群聊说话人昵称，实时同步 FTS5 与常驻向量矩阵' },
            { name: 'privacy-l4.mjs', desc: '规则匹配 + bge-m3 质心向量双层隐私防护，默认隔离敏感与 L4 记忆' },
            { name: 'decay.mjs', desc: '无损 ACT-R 认知激活度分层（vivid → clear → fuzzy → trace），核心记忆置顶保护，原文永久保留' },
          ],
        },
        {
          name: '四路融合与交叉精排检索',
          desc: 'FTS5 词级 BM25 + 全库连续向量矩阵 + 实体联想图谱 + 时序槽位，经 RRF 融合与本地精排校准',
          children: [
            { name: 'fts-index.mjs', desc: 'SQLite FTS5 + Intl.Segmenter 中文分词 BM25，同步索引说话人昵称与正文词元' },
            { name: 'vec-index.mjs', desc: '常驻连续 Float32Array 向量矩阵 + WASM SIMD 点积，覆盖原文、小记、切块与会话四层' },
            { name: 'entity-graph.mjs', desc: '数据驱动实体别名表 + v7_links 一跳联想扩散激活（derived_from / same_event / related / supersedes）' },
            { name: 'rerank-client.mjs', desc: '本地 CPU ONNX INT8 Cross-Encoder 精排（mmarco-mMiniLMv2-L12-H384-qint8，0 显存占用）' },
            { name: 'retrieve.mjs', desc: '双视角贝叶斯拒答门控、MMR 语义去重、长笔记最佳段落提取与短原文微对话情景展开' },
          ],
        },
        {
          name: '自动沉淀与离线做梦整理',
          desc: '定时 Nightly / 开机自动补跑 Catch-Up 离线巩固 + 四项主动 MCP 认知工具',
          children: [
            { name: 'automaton.mjs', desc: '长文本切块（v7_chunks）、静默会话切分与质心 MMR 摘要（v7_sessions）、实体图谱与本地原型提炼' },
            { name: 'dreamer.mjs', desc: '五阶段离线做梦整理：近重复无损融合、偏好变更检测、全量深度沉淀、L4 隐私审计与激活度维护（支持可选本地 Ollama 反思插槽）' },
            { name: 'selfwrite.mjs + MCP', desc: '提供 recall / context / write / resolve 四项主动记忆工具，支持证据校验写回、情景回放与待办结案' },
          ],
        },
        {
          name: '星图、路由与五页前端',
          desc: '统一提供 /tidesign/api/* 与 /api/next/* 接口，驱动 3D 星图、检索、注入历史、系统与架构五页',
          children: [
            { name: 'compat.mjs + index.js', desc: '路由鉴权、星图关联边与实时脉冲（/api/events）、维护预览与脱敏诊断包导出' },
            { name: 'client.js', desc: '五页交互界面、记忆指挥台（Alt+K）、多套质感主题、调色工坊与动态壁纸支持' },
          ],
        },
      ],
    },
  };
}

const GRAPH_KINDS = new Set(['identity', 'emotion', 'fact', 'opinion', 'promise', 'preference', 'plan', 'event']);
const GRAPH_CORES = [
  { text: '身份 · 你与我', layer: '身份层' },
  { text: '性格 · 风格与温度', layer: '性格层' },
  { text: '价值 · 真诚与边界', layer: '价值层' },
  { text: '记忆 · 共同经历', layer: '记忆层' },
  { text: '情感 · 牵挂与共鸣', layer: '情感层' },
  { text: '成长 · 持续演化', layer: '成长层' },
];
function graphSourceOf(speaker, source) {
  if (source === 'web_crawl' || String(source || '').startsWith('web_')) return 'web_crawl';
  return speaker === 'owner' ? 'owner_chat' : speaker === 'self' ? 'self_utterance' : 'third_party';
}
function graphTier(imp) { return imp >= 75 ? 'hot' : imp >= 55 ? 'warm' : imp >= 35 ? 'cold' : 'deep'; }

export function uiGraph(db, { limit = 6000, seg = 60 } = {}) {
  const lim = clamp(Number(limit) || 6000, 1, 6000);
  const segN = clamp(Number(seg) || 60, 10, 200);
  const notes = db.prepare("SELECT id, statement, aspects, evidence_ids, importance, clarity, created_at FROM v7_notes WHERE status='active' AND sensitive=0 AND l4=0 AND COALESCE(clarity,'vivid') <> 'forgotten'").all();
  const threads = db.prepare("SELECT id, text, evidence_ids, created_at FROM v7_threads WHERE status='open' AND sensitive=0 AND l4=0 AND COALESCE(clarity,'vivid') <> 'forgotten'").all();
  const totalEps = safeCount(db, 'SELECT COUNT(*) AS n FROM v7_episodes WHERE sensitive=0 AND l4=0');
  const total = notes.length + threads.length + totalEps;
  const remain = Math.max(1, lim - notes.length - threads.length);
  const eps = db.prepare("SELECT id, text, created_at, conv_key, speaker, source, platform, clarity, meta FROM v7_episodes WHERE sensitive=0 AND l4=0 AND COALESCE(clarity,'vivid') <> 'forgotten' ORDER BY created_at DESC LIMIT ?").all(remain);

  const all = [];
  for (const n of notes) {
    const tags = safeJson(n.aspects, []);
    const k = GRAPH_KINDS.has(tags[0]) ? tags[0] : 'fact';
    const imp = clamp(Number(n.importance) || 55, 5, 100);
    const ts = n.created_at || '';
    all.push({ id: n.id, t: short(n.statement, 90), k, imp, ts, c: n.clarity || 'vivid', l: 'long', r: clamp(1 - daysAgo(ts) / 365, 0, 1), n: 0, s: 0, tier: graphTier(imp), source: 'model_inferred', f: 0.05, lr: null, ev: safeJson(n.evidence_ids, []).slice(0, 2) });
  }
  for (const t of threads) {
    const imp = 80;
    const ts = t.created_at || '';
    all.push({ id: t.id, t: short(t.text, 90), k: 'promise', imp, ts, c: 'vivid', l: 'short', r: clamp(1 - daysAgo(ts) / 365, 0, 1), n: 0, s: 0, tier: graphTier(imp), source: 'model_inferred', f: 0.02, lr: null, ev: safeJson(t.evidence_ids, []).slice(0, 2) });
  }
  for (const e of eps) {
    const m = safeJson(e.meta, {});
    const k = GRAPH_KINDS.has(m.oldKind) ? m.oldKind : 'event';
    const spk = e.speaker || 'member';
    const imp = clamp(Number(m.oldImportance) || (spk === 'owner' ? 75 : spk === 'self' ? 35 : 55), 5, 100);
    const ts = e.created_at || '';
    all.push({ id: e.id, t: short(e.text, 90), k, imp, ts, c: e.clarity || 'vivid', l: 'working', r: clamp(1 - daysAgo(ts) / 365, 0, 1), n: 0, s: 0, tier: graphTier(imp), source: graphSourceOf(spk, e.source), f: 0.05, lr: null, ev: [e.id] });
  }
  all.sort((a, b) => String(a.ts).localeCompare(String(b.ts)) || String(a.id).localeCompare(String(b.id)));
  const capped = all.length <= lim ? all : Array.from({ length: lim }, (_, i) => all[Math.floor((i * all.length) / lim)]);
  const rows = capped.map((r, i) => Object.assign({}, r, { s: Math.floor(i / segN), source: r.source }));
  const rowIdSet = new Set(rows.map((r) => r.id));

  // 输出落入当前采样节点的真实语义/派生边供星图连线展示
  let links = [];
  try {
    const rawLinks = db.prepare("SELECT from_id, to_id, relation, weight FROM v7_links WHERE relation IN ('related','same_event','derived_from') LIMIT 3000").all();
    links = rawLinks
      .filter((l) => rowIdSet.has(l.from_id) && rowIdSet.has(l.to_id))
      .slice(0, 1200)
      .map((l) => ({ source: l.from_id, target: l.to_id, relation: l.relation, weight: Number(l.weight) || 0.6 }));
  } catch { links = []; }

  const segCount = Math.max(1, Math.ceil(rows.length / segN));
  const sysSpots = [];
  for (let i = 0; i < segCount; i += 1) {
    const u = (i + 0.5) / segCount;
    const phi = Math.acos(Math.max(-1, Math.min(1, 1 - 2 * u)));
    const theta = i * 2.399963229728653;
    const rad = 440 + 260 * ((i * 0.61803398875) % 1);
    sysSpots.push({ x: Math.round(Math.sin(phi) * Math.cos(theta) * rad), y: Math.round(Math.cos(phi) * rad * 0.46), z: Math.round(Math.sin(phi) * Math.sin(theta) * rad) });
  }
  const misc = eps.slice(-20).map((e) => short(e.text, 24));
  const dbSpan = db.prepare('SELECT MIN(created_at) AS oldest, MAX(created_at) AS newest FROM v7_episodes WHERE sensitive=0 AND l4=0').get() || {};
  const rowTs = rows.map((r) => r.ts).filter(Boolean).sort();
  const spanFrom = [dbSpan.oldest, rowTs[0]].filter(Boolean).sort()[0] || null;
  const spanTo = [dbSpan.newest, rowTs[rowTs.length - 1]].filter(Boolean).sort().slice(-1)[0] || null;
  const span = (spanFrom && spanTo) ? { from: spanFrom, to: spanTo, oldest: spanFrom, newest: spanTo } : null;
  const generatedAt = new Date().toISOString();
  return {
    ok: true,
    rows,
    nodes: [],
    links,
    seg: segN,
    sysSpots,
    misc: misc.length ? misc : ['记忆团'],
    persona: { heart: getRuntimeConfig().heartTitle || '潮信 · 记忆内核', cores: GRAPH_CORES },
    recent: [],
    stats: { total, sampled: rows.length, links: links.length, span },
    generatedAt,
    empty: rows.length === 0,
    sourceEngine: 'next',
  };
}

export function uiEvidence(db, { ids = [] } = {}) {
  const want = Array.from(new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean))).slice(0, 100);
  if (!want.length) return { ok: true, items: [], requested: 0, found: 0 };
  const ph = want.map(() => '?').join(',');
  const rows = db.prepare(`SELECT id, text, created_at, conv_key, speaker, source, platform, meta FROM v7_episodes WHERE id IN (${ph}) AND sensitive=0 AND COALESCE(l4,0)=0`).all(...want);
  const map = new Map(rows.map((r) => [r.id, r]));
  const items = want.map((id) => map.get(id)).filter(Boolean).map((r) => ({
    id: r.id,
    text: r.text,
    created_at: r.created_at,
    conv_key: r.conv_key,
    speaker: r.speaker,
    speakerName: displaySpeaker(r),
    source: r.source,
    platform: r.platform,
  }));
  return { ok: true, items, requested: want.length, found: items.length };
}

export function uiConfigLoad(db) {
  const c = getMaintenanceConfig(db);
  return { mode: c.mode, maintenance: { mode: c.mode, nightlyHour: c.nightlyHour } };
}

export function uiConfigSave(db, patch = {}) {
  const c = saveMaintenanceConfig(db, patch || {});
  return { mode: c.mode, maintenance: c.maintenance };
}

export function uiDiagnostic(db, extra = {}) {
  const sw = safeCount(db, 'SELECT COUNT(*) AS n FROM v7_selfwrites');
  const sessions = safeCount(db, "SELECT COUNT(*) AS n FROM v7_sessions WHERE status='active'");
  const chunks = safeCount(db, 'SELECT COUNT(*) AS n FROM v7_chunks');
  const entities = safeCount(db, 'SELECT COUNT(*) AS n FROM v7_entities');
  const pinnedNotes = safeCount(db, "SELECT COUNT(*) AS n FROM v7_notes WHERE status='active' AND meta LIKE '%\"pinned\":true%'");
  const autoNotes = safeCount(db, "SELECT COUNT(*) AS n FROM v7_notes WHERE status='active' AND created_by='local_automaton'");
  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    version: '0.9.1',
    engine: 'next',
    db: 'tidesign-next.sqlite',
    counts: { ...v7Stats(db), sessions, chunks, entities, pinnedNotes, autoNotes },
    vecIndex: vecIndexStats(db),
    pipeline: {
      llmCompile: false,
      externalLlmCost: 0,
      localAutomaton: true,
      dreamerConsolidation: true,
      agentSelfWrite: true,
      retrieval: 'fts5-bm25 + float32-matrix + entity-graph-1hop + rrf + cpu-onnx-reranker + mmr',
    },
    selfwrites: sw,
    feedback: uiFeedbackSummary(db),
    dream: getDreamStatus(db),
    prewarm: extra.prewarm || null,
    automaton: extra.automaton || null,
    reranker: extra.reranker || null,
    security: { scopeIsolated: true, sensitiveExcluded: true, l4Excluded: true, nonDestructiveDecay: true, oldMemoryAccess: false },
    note: '潮信 0.9.1：本地认知记忆与离线做梦整理引擎；原文永久保留；支持毫秒级直推、情景回放与 0 显存本地交叉精排',
  };
}
