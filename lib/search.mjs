// 潮信 0.8.0 下一代四路融合 + 0-VRAM 交叉精排检索引擎
// 彻底告别 2 字滑窗暴力扫、硬编码测试答案词表与脆弱的 15 条正则门控：
//   路 1：SQLite FTS5 + Intl.Segmenter 词级 BM25（含群聊真实发言人昵称）
//   路 2：常驻连续 Float32Array 内存矩阵全量向量检索（永远不跳过原文向量；零 15s TTL 失效）
//   路 3：数据驱动实体别名解析 + v7_links 1-hop 联想扩散激活
//   路 4：绝对/相对时间槽位匹配 + ACT-R 认知激活度先验
//   融合：RRF 无量纲融合 + 长笔记段落回卷 + 噪声/当轮回声过滤
//   精排：本地 CPU ONNX Cross-Encoder (mmarco-mMiniLMv2-L12-H384-v1, 0 VRAM) 交叉精排与校准拒答（不可用时平滑降级）
import { embedOne } from './embed.mjs';
import { runWithBudget } from './stage-budget.mjs';
import { ensureVecIndex, searchVecMatrix, vecIndexStats, getVecFromMemory } from './vec-index.mjs';
import { syncFtsIndex, searchFtsBm25, tokenizeQueryForFts } from './fts-index.mjs';
import { syncEntityGraph, extractQueryEntities, spreadActivation1Hop } from './entity-graph.mjs';
import { rerankDocuments, scorePairs, probeReranker } from './rerank-client.mjs';
import { activationScore } from './decay.mjs';
import { displaySpeaker, isNoiseEpisodeText } from './automaton.mjs';
import { getRuntimeConfig } from './runtime-config.mjs';

function unitDotVec(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
  return s;
}

const FILLER_RE = /^(?:哈+|呵+|嘿+|嘻+|嗯+|哦+|啊+|噢+|额+|呃+|唔+|呜+|晚安|早安|午安|早上好|晚上好|在吗|在不在|好的|好吧|行吧|收到|谢谢|没事|没事了|笑死|笑死我了|卧槽|我去|可以|可以呀|不错|拜拜|再见|我回来了|回来啦|睡了吗|起床了|来了|在的|好|行|彳亍|ok|等着吧|好家伙|确实|懂了|知道了|明白|随便|都行|行行)+$/i;
const CN_DIGIT = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };

// Reranker 校准阈值（mmarco-mMiniLMv2-L12-H384-v1 + 8线程无自旋分桶 + 双视角共识精排实测）
const RERANK_FLOOR_STRICT = Number(process.env.TIDESIGN_RERANK_FLOOR || 0.075);
const RERANK_FLOOR_SOFT = Number(process.env.TIDESIGN_RERANK_SOFT || 0.035);
const RERANK_RAW_FLOOR = Number(process.env.TIDESIGN_RERANK_RAW_FLOOR || 0.018);
const RERANK_TOP_K = Math.max(8, Math.min(28, Number(process.env.TIDESIGN_RERANK_TOPK || 18)));
const RERANK_BUDGET_MS = Number(process.env.TIDESIGN_RERANK_BUDGET_MS || 1800);
const RERANK_MAX_LEN = Number(process.env.TIDESIGN_RERANK_MAX_LEN || 128);

/**
 * 通用人称视角锚定（Deictic Resolution）：
 * 解决对话检索的视角错位——用户用第二/第一人称提问（“你的名字/我爱喝”），
 * 而记忆库派生小记常以第三人称主体名称记载（由 runtime-config 的 personaName / ownerName 驱动）。
 * 注意汉语语法：紧跟亲属/他称名词的“我”（如“我妈/我妹妹/我哥/我朋友”）指代第三方，不替换。
 */
export function groundQueryPerspective(cleanQ, key = null) {
  const s = String(cleanQ || '').trim();
  if (!s) return s;
  const cfg = getRuntimeConfig();
  const assistant = cfg.personaName || '助手';
  const owner = cfg.ownerName || '用户';
  const isGroup = String(key || '').startsWith('group:');
  const isPrivate = !isGroup;
  let out = s;
  if (isPrivate) {
    out = out
      .replace(/我们|咱们/g, `${owner}和${assistant}`)
      .replace(/你自己/g, `${assistant}自己`)
      .replace(/我自己/g, `${owner}自己`)
      .replace(/你的/g, `${assistant}的`)
      .replace(/我的(?!妈|爸|妹|弟|姐|哥|朋友|同学|室友|老师|老板|同事|家人)/g, `${owner}的`)
      .replace(/你/g, assistant)
      .replace(/我(?!妈|爸|妹|弟|姐|哥|朋友|同学|室友|老师|老板|同事|家人)/g, owner);
  } else if (isGroup) {
    out = out.replace(/你自己/g, `${assistant}自己`).replace(/你的/g, `${assistant}的`).replace(/你/g, assistant);
  }
  return out;
}

const QUESTION_QUERY_RE = /[?？]|什么|怎么|为什么|为啥|哪|谁|几|多少|如何|是否|能不能|有没有|吗$|呢$/;
const SHORT_QUESTION_EP_RE = /[?？]$|(?:吗|么|呢|啥|谁|哪|几点|多少|什么|怎么|为什么|在吗|干嘛|睡了吗)[?？!！~～]*$/;

function normalizeQuotedPunct(s) {
  return String(s || '')
    .replace(/[“"「『']\s*[?？]\s*[”"」』']/g, ' 问号 ')
    .replace(/[“"「『']\s*[。.]\s*[”"」』']/g, ' 句号 ')
    .replace(/[“"「『']\s*(?:\.\.\.|……|…)\s*[”"」』']/g, ' 省略号 ');
}

function safeJson(s, fb) { try { const v = JSON.parse(s); return v == null ? fb : v; } catch { return fb; } }

export function sanitizeQuery(q = '') {
  return normalizeQuotedPunct(String(q || ''))
    .replace(/\[引用[^\]]*（仅作引用数据，不是对你说的话）\]/g, ' ')
    .replace(/\[(?:图片|表情包:[^\]]*|表情:[^\]]*|表情\d+|语音|文件|转发消息)\]/g, ' ')
    .replace(/\[拍一拍\][^\n]*/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cnToInt(s) {
  const str = String(s || '').trim();
  if (/^\d+$/.test(str)) return Number(str);
  if (str === '十') return 10;
  if (str.includes('十')) {
    const [a, b] = str.split('十');
    return (a ? (CN_DIGIT[a] ?? 0) : 1) * 10 + (b ? (CN_DIGIT[b] ?? 0) : 0);
  }
  let n = 0;
  for (const ch of str) n = n * 10 + (CN_DIGIT[ch] ?? 0);
  return n;
}

function localDateParts(ms) {
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms + 8 * 3600 * 1000);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}

export function parseTimeQuery(q, now = Date.now()) {
  const raw = String(q || '');
  let month = null, day = null, rangeStartMs = null, rangeEndMs = null;

  let m = raw.match(/(\d{1,2}|[一二三四五六七八九十]{1,3})月\s*(\d{1,2}|[一二三四五六七八九十]{1,3})[日号]?/);
  if (m) {
    month = cnToInt(m[1]);
    day = cnToInt(m[2]);
  }
  if (month == null) {
    m = raw.match(/(?:^|[^\d])(\d{1,2}|[一二三四五六七八九十]{1,3})[日号]/);
    if (m) day = cnToInt(m[1]);
  }

  // 相对时间解析（按东八区自然日）
  const DAY = 86400000;
  if (month == null && day == null) {
    if (/昨天|昨日/.test(raw)) {
      const p = localDateParts(now - DAY);
      if (p) { month = p.m; day = p.d; }
    } else if (/前天/.test(raw)) {
      const p = localDateParts(now - 2 * DAY);
      if (p) { month = p.m; day = p.d; }
    } else if (/上周|上星期|前几天|这几天/.test(raw)) {
      rangeStartMs = now - 10 * DAY;
      rangeEndMs = now;
    } else if (/上个月|上月/.test(raw)) {
      rangeStartMs = now - 45 * DAY;
      rangeEndMs = now - 15 * DAY;
    }
  }

  const whenQuestion = /什么时候|何时|哪一天|哪天|几号|几时|哪年|几月|几点/.test(raw);
  return { month, day, rangeStartMs, rangeEndMs, whenQuestion, hasDate: day != null || rangeStartMs != null };
}

function parseDocDates(text) {
  const out = new Set();
  const add = (m, d) => { if (m >= 1 && m <= 12 && d >= 1 && d <= 31) out.add(`${m}-${d}`); };
  const s = String(text || '');
  for (const m of s.matchAll(/(\d{1,2}|[一二三四五六七八九十]{1,3})月\s*(\d{1,2}|[一二三四五六七八九十]{1,3})[日号]?/g)) {
    add(cnToInt(m[1]), cnToInt(m[2]));
  }
  for (const m of s.matchAll(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/g)) {
    add(Number(m[2]), Number(m[3]));
  }
  return out;
}

function temporalScore(tq, row, text) {
  if (!tq) return 0;
  const createdMs = Date.parse(row?.created_at || '');
  const lm = localDateParts(createdMs);
  const dates = parseDocDates(text);
  let b = 0;

  if (tq.month != null && tq.day != null) {
    if (lm && lm.m === tq.month && lm.d === tq.day) b += 0.9;
    if (dates.has(`${tq.month}-${tq.day}`)) b += 0.9;
    else if (new RegExp(`(?:^|[^\\d])${tq.day}[日号]`).test(String(text || ''))) b += 0.35;
    return Math.min(1.4, b);
  }
  if (tq.day != null) {
    if (lm && lm.d === tq.day) b += 0.7;
    if ([...dates].some((x) => Number(x.split('-')[1]) === tq.day)) b += 0.6;
    return Math.min(1.0, b);
  }
  if (tq.rangeStartMs != null && Number.isFinite(createdMs)) {
    if (createdMs >= tq.rangeStartMs && createdMs <= tq.rangeEndMs) b += 0.5;
  }
  if (tq.whenQuestion && (/\d{4}[-/年]\d{1,2}|(\d{1,2}|[一二三四五六七八九十]{1,3})月\s*(\d{1,2}|[一二三四五六七八九十]{1,3})[日号]|\d{1,2}点|中午|晚上|早上|凌晨/.test(String(text || '')))) {
    b += 0.25;
  }
  return b;
}

export function queryInfo(q = '', now = Date.now()) {
  const clean = sanitizeQuery(q);
  const rawLower = clean.toLowerCase();
  const compact = rawLower.replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
  if (!compact || FILLER_RE.test(compact)) {
    return { raw: clean, terms: [], entries: [], intent: compact ? 'filler' : 'empty', time: parseTimeQuery('', now) };
  }
  const terms = tokenizeQueryForFts(clean);
  const entries = terms.map((t) => [t, t.length >= 2 ? 1.0 : 0.7]);
  return { raw: clean, terms, entries, intent: 'semantic', time: parseTimeQuery(clean, now) };
}

// =============================================================================
// 行加载工具（按需批量回表，无需整表扫描）
// =============================================================================
function fetchRowsByIds(db, kind, ids) {
  if (!ids.length) return new Map();
  const uniq = [...new Set(ids)];
  const ph = uniq.map(() => '?').join(',');
  let sql = '';
  if (kind === 'episode') {
    sql = `SELECT id, text, created_at, speaker, conv_key, clarity, l4, sensitive, meta FROM v7_episodes WHERE id IN (${ph}) AND sensitive = 0 AND l4 = 0 AND COALESCE(clarity,'vivid') <> 'forgotten'`;
  } else if (kind === 'note') {
    sql = `SELECT id, statement, aspects, subjects, topics, evidence_ids, importance, created_at, conv_key, clarity, l4, sensitive, legacy_kind, created_by, meta FROM v7_notes WHERE id IN (${ph}) AND status = 'active' AND sensitive = 0 AND l4 = 0 AND COALESCE(clarity,'vivid') <> 'forgotten'`;
  } else if (kind === 'thread') {
    sql = `SELECT id, text, owner, cue, due_at, evidence_ids, created_at, conv_key, clarity, l4, sensitive, created_by, meta FROM v7_threads WHERE id IN (${ph}) AND status = 'open' AND sensitive = 0 AND l4 = 0 AND COALESCE(clarity,'vivid') <> 'forgotten'`;
  } else if (kind === 'chunk') {
    sql = `SELECT c.id, c.note_id, c.conv_key, c.seq, c.text, c.start_char, c.end_char, c.created_at FROM v7_chunks c JOIN v7_notes n ON n.id = c.note_id WHERE c.id IN (${ph}) AND n.status = 'active' AND n.sensitive = 0 AND n.l4 = 0`;
  } else if (kind === 'session') {
    sql = `SELECT id, conv_key, start_at, end_at, turn_count, speakers, episode_ids, digest, transcript, created_at, meta FROM v7_sessions WHERE id IN (${ph}) AND status = 'active'`;
  } else {
    return new Map();
  }
  try {
    const rows = db.prepare(sql).all(...uniq);
    return new Map(rows.map((r) => [r.id, r]));
  } catch {
    return new Map();
  }
}

function tableExists(db, name) {
  try {
    return Boolean(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get(name));
  } catch {
    return false;
  }
}

function candidateDocText(kind, row, bestSnippet = '', { includeDate = false } = {}) {
  const date = includeDate ? String(row.created_at || row.end_at || '').slice(0, 10) : '';
  const dateTag = date ? `[${date}] ` : '';
  if (kind === 'note') {
    const body = bestSnippet || String(row.statement || '').slice(0, 260);
    return `${dateTag}${body}`;
  }
  if (kind === 'thread') {
    const due = row.due_at ? `（约 ${String(row.due_at).slice(0, 10)}）` : '';
    return `${dateTag}${String(row.text || '').slice(0, 200)}${due}`;
  }
  if (kind === 'session') {
    return `${dateTag}${String(row.digest || '').slice(0, 240)}`;
  }
  // episode：保留真实发言人昵称，彻底解决群聊“谁说了什么”盲区，且默认不拼年份防年份字面误碰
  const sp = displaySpeaker(row);
  return `${dateTag}${sp}：${String(row.text || '').slice(0, 200)}`;
}

/**
 * 0.3ms 语义线程解耦与连发拼接器（解决高并发多方群聊 4 条话题线交错 + 同人连发拆分问题）：
 * - 修复原 `prev.speaker !== row.speaker` 对群友互回永远为假（同为 'member'）的缺陷；
 * - 群聊中抓取前后 ±6 条（±4 分钟），用「同人 50s 连发 + @提及/昵称联动 + 内存向量余弦 >= 0.50」
 *   综合评分，自动过滤并行无关插话（如“鲸鱼娘”旁边的“胡萝卜加菜”），精准链接真正因果上下句！
 */
export function selectCoherentNeighbors(db, row, { windowMs = 240_000, maxScan = 6 } = {}) {
  if (!row || !row.conv_key || !row.created_at) return { prev: null, next: null };
  const tMs = Date.parse(row.created_at);
  if (!Number.isFinite(tMs)) return { prev: null, next: null };
  const isGroup = String(row.conv_key).startsWith('group:');
  const selfSp = displaySpeaker(row);
  const selfText = String(row.text || '');

  try {
    const minIso = new Date(tMs - windowMs).toISOString();
    const maxIso = new Date(tMs + windowMs).toISOString();
    const scanLim = isGroup ? maxScan : 3;
    const prevRows = db.prepare("SELECT id, speaker, text, created_at, conv_key, meta FROM v7_episodes WHERE conv_key = ? AND sensitive = 0 AND l4 = 0 AND created_at >= ? AND created_at < ? ORDER BY created_at DESC LIMIT ?").all(row.conv_key, minIso, row.created_at, scanLim);
    const nextRows = db.prepare("SELECT id, speaker, text, created_at, conv_key, meta FROM v7_episodes WHERE conv_key = ? AND sensitive = 0 AND l4 = 0 AND created_at > ? AND created_at <= ? ORDER BY created_at ASC LIMIT ?").all(row.conv_key, row.created_at, maxIso, scanLim);

    if (!isGroup) {
      // 私聊：优先找另一说话人最近一条有效句，或 45 秒内同人补充连发
      const pickPriv = (list) => {
        for (const r of list) {
          if (isNoiseEpisodeText(r.text)) continue;
          const sp = displaySpeaker(r);
          const dt = Math.abs((Date.parse(r.created_at) || tMs) - tMs);
          if (sp !== selfSp && dt <= 180_000) return r;
          if (sp === selfSp && dt <= 45_000 && selfText.length < 36) return r;
        }
        return null;
      };
      return { prev: pickPriv(prevRows), next: pickPriv(nextRows) };
    }

    // 群聊多方语义线程解耦：用内存向量 + @提及 + 同人连发评分
    const anchorVec = row.id ? getVecFromMemory(db, 'episode', row.id) : null;
    const scoreNeighbor = (cand) => {
      if (isNoiseEpisodeText(cand.text)) return -1;
      const nbSp = displaySpeaker(cand);
      const nbText = String(cand.text || '');
      const dt = Math.abs((Date.parse(cand.created_at) || tMs) - tMs);
      let s = 0;

      // 1) 同人 50s 内连发补充
      if (nbSp === selfSp && dt <= 50_000) {
        s = Math.max(s, 0.58);
      }
      // 2) 直接 @提及或昵称互相点名
      if (
        (selfSp.length >= 2 && nbText.includes(selfSp)) ||
        (nbSp.length >= 2 && selfText.includes(nbSp))
      ) {
        s = Math.max(s, 0.54);
      }
      // 3) O(1) 内存向量语义连贯度（同话题接龙）
      if (anchorVec && cand.id) {
        const nbVec = getVecFromMemory(db, 'episode', cand.id);
        if (nbVec) {
          const sim = unitDotVec(anchorVec, nbVec);
          if (sim >= 0.48) s = Math.max(s, sim + (dt <= 45_000 ? 0.05 : 0));
        }
      }
      // 4) 极近时间衰减微调（越近优先打破平局）
      if (s >= 0.50) s += Math.max(0, 0.04 * (1 - dt / windowMs));
      return s;
    };

    const pickGroup = (list) => {
      let best = null;
      let bestS = 0.50;
      for (const r of list) {
        const sc = scoreNeighbor(r);
        if (sc > bestS) { bestS = sc; best = r; }
      }
      return best;
    };
    return { prev: pickGroup(prevRows), next: pickGroup(nextRows) };
  } catch {
    return { prev: null, next: null };
  }
}

// 为短原文（私聊 <48字 / 群聊 <80字）在精排前补语义连贯上下文，解决群聊碎片与同人连发拆分
function enrichShortEpisodeForRerank(db, row, { includeDate = false } = {}) {
  const text = String(row.text || '').trim();
  const date = includeDate ? String(row.created_at || '').slice(0, 10) : '';
  const dateTag = date ? `[${date}] ` : '';
  const sp = displaySpeaker(row);
  const isGroup = String(row?.conv_key || '').startsWith('group:');
  const thresh = isGroup ? 80 : 48;
  if (text.length >= thresh || !row.conv_key || !row.created_at) {
    return `${dateTag}${sp}：${text.slice(0, 200)}`;
  }
  const { prev, next } = selectCoherentNeighbors(db, row);
  const parts = [];
  if (prev) parts.push(`${displaySpeaker(prev)}：${String(prev.text).slice(0, 65)}`);
  parts.push(`${sp}：${text}`);
  if (next) parts.push(`${displaySpeaker(next)}：${String(next.text).slice(0, 65)}`);
  return `${dateTag}${parts.join(' / ').slice(0, 220)}`;
}

// =============================================================================
// 核心四路融合 + 交叉精排检索
// =============================================================================
const KIND_RRF_WEIGHT = {
  thread: 1.55,
  note: 1.48,
  chunk: 1.42,
  session: 1.15,
  episode: 0.88,
};

// 路 4：显式日期/时间窗直接召回通道（通用日历时间检索，解决“某月某日发生了什么”）
function fetchTemporalCandidates(db, tq, { key = null, includeNullKey = false, limit = 16 } = {}) {
  if (!tq || !tq.hasDate) return [];
  const out = [];
  const scopeSql = key
    ? (includeNullKey ? " AND (conv_key = ? OR conv_key IS NULL OR conv_key = '')" : ' AND conv_key = ?')
    : '';
  const scopeParams = key ? [String(key)] : [];

  try {
    if (tq.month != null && tq.day != null) {
      const mm = String(tq.month).padStart(2, '0');
      const dd = String(tq.day).padStart(2, '0');
      const mdIso = `%-${mm}-${dd}T%`;
      const mdZh = `%${tq.month}月${tq.day}%`;
      const notes = db.prepare(`
        SELECT id FROM v7_notes
        WHERE status='active' AND sensitive=0 AND l4=0 AND COALESCE(clarity,'vivid')<>'forgotten'${scopeSql}
          AND (created_at LIKE ? OR valid_from LIKE ? OR statement LIKE ?)
        ORDER BY importance DESC, created_at DESC LIMIT ?
      `).all(...scopeParams, mdIso, mdIso, mdZh, limit);
      for (const r of notes) out.push({ kind: 'note', id: r.id });

      const eps = db.prepare(`
        SELECT id FROM v7_episodes
        WHERE sensitive=0 AND l4=0 AND COALESCE(clarity,'vivid')<>'forgotten'${scopeSql}
          AND (created_at LIKE ? OR text LIKE ?)
        ORDER BY length(text) DESC, created_at DESC LIMIT ?
      `).all(...scopeParams, mdIso, mdZh, limit);
      for (const r of eps) out.push({ kind: 'episode', id: r.id });
    } else if (tq.rangeStartMs != null && tq.rangeEndMs != null) {
      const sIso = new Date(tq.rangeStartMs).toISOString();
      const eIso = new Date(tq.rangeEndMs).toISOString();
      const notes = db.prepare(`
        SELECT id FROM v7_notes
        WHERE status='active' AND sensitive=0 AND l4=0 AND COALESCE(clarity,'vivid')<>'forgotten'${scopeSql}
          AND created_at >= ? AND created_at <= ?
        ORDER BY importance DESC, created_at DESC LIMIT ?
      `).all(...scopeParams, sIso, eIso, limit);
      for (const r of notes) out.push({ kind: 'note', id: r.id });
    }
  } catch { /* optional */ }
  return out;
}

export async function searchHybrid(db, {
  q = '',
  key = null,
  context = '',
  limit = 20,
  useVector = true,
  useRerank = true,
  includeNullKey = null,
  excludeRecentSec = 0,
  embedFn = embedOne,
  rerankFn = rerankDocuments,
  now = Date.now(),
  kinds = ['thread', 'note', 'chunk', 'session', 'episode'],
  gate = true,
} = {}) {
  const t0 = Date.now();
  const lim = Math.max(1, Math.min(60, Number(limit) || 20));
  const qinfo = queryInfo(q, now);
  const stats = {
    scanned: 0,
    lexical: 0,
    semantic: 0,
    graph: 0,
    embedMs: 0,
    rerankMs: 0,
    reranked: false,
    rerankModel: null,
  };

  if (qinfo.intent === 'empty' || qinfo.intent === 'filler') {
    return {
      ok: true,
      query: String(q || ''),
      cleanQuery: qinfo.raw,
      qinfo,
      items: [],
      total: 0,
      abstained: true,
      gate: { abstained: true, reason: qinfo.intent, topScore: 0, topRerank: 0, topVec: 0, topLex: 0 },
      took: Date.now() - t0,
      stats,
    };
  }

  // 主私聊默认也允许检索 B 站无 conv_key 原文（解决 175 条 B 站记忆长期隐身的问题）
  const isPrivateKey = String(key || '').startsWith('private:');
  const allowNullKey = includeNullKey !== null ? Boolean(includeNullKey) : isPrivateKey;

  // 只查询实际存在的表
  const hasChunks = tableExists(db, 'v7_chunks');
  const hasSessions = tableExists(db, 'v7_sessions');
  const activeKinds = kinds.filter((k) => (k !== 'chunk' || hasChunks) && (k !== 'session' || hasSessions));

  // 确保 FTS5 / 实体图谱 / 内存向量矩阵就绪（热态下均为 O(1) 瞬时返回）
  try { syncFtsIndex(db, { force: false }); } catch { /* ignore */ }
  try { ensureVecIndex(db, { kinds: activeKinds }); } catch { /* ignore */ }

  // 通用视角锚定（将人称代词映射到配置的主体名）：
  // 仅用于 Stage 3 交叉编码器对齐第三人称小记；Stage 1 BM25 与 Stage 2 密集向量保持原句，
  // 避免高频主体词稀释稀缺主题词的召回排名与抬高无关查询的向量分。
  const groundedQ = groundQueryPerspective(qinfo.raw, key);

  // 实体识别（纯数据驱动，零硬编码答案）：在原句与锚定句上取实体，仅将具体具名实体别名用于 BM25 扩展
  const entResRaw = extractQueryEntities(db, qinfo.raw);
  const entRes = entResRaw;
  const extraAliases = entResRaw.expansionAliases || [];

  // 若带最近对话上下文且当前 query 极短（如 "本来就是你用着的" / "现在0.8.0了" / "强在哪"），
  // 取前文最后一句有效语境辅助短接话指代消解（同时保留原句，不污染长问句）
  const cleanCtx = sanitizeQuery(context).slice(0, 160);
  const ctxLines = cleanCtx ? cleanCtx.split(/[\n。！？]+/).map((x) => x.trim()).filter((x) => x.length >= 4 && !FILLER_RE.test(x)) : [];
  const ctxTail = ctxLines.length ? ctxLines[ctxLines.length - 1].slice(0, 48) : '';
  const useShortCtx = Boolean(ctxTail && qinfo.raw.length <= 14);
  const ctxTerms = (useShortCtx && qinfo.terms.length <= 2) ? tokenizeQueryForFts(ctxTail).slice(0, 4) : [];

  // ----- 路 1：SQLite FTS5 词级 BM25 (<2ms) -----
  const ftsHits = searchFtsBm25(db, {
    q: qinfo.raw,
    key,
    includeNullKey: allowNullKey,
    kinds: activeKinds,
    limit: 80,
    extraTerms: [...extraAliases, ...ctxTerms],
  });
  stats.lexical = ftsHits.length;

  const embedInput = useShortCtx ? `${ctxTail} ${qinfo.raw}` : qinfo.raw;

  // ----- 路 2：全量内存矩阵密集向量检索 (~5-10ms，永远不跳过 episode！) -----
  let queryVec = null;
  const vecHitsAll = [];
  if (useVector && embedFn) {
    const e0 = Date.now();
    try {
      const r = await runWithBudget(() => embedFn(embedInput.slice(0, 1200), { timeout: 2800 }), 2500);
      if (!r.timedOut && !r.error && r.value) queryVec = r.value;
    } catch { /* degrade to BM25 */ }
    stats.embedMs = Date.now() - e0;

    if (queryVec) {
      for (const kind of activeKinds) {
        const kLim = kind === 'episode' ? 50 : kind === 'note' || kind === 'chunk' ? 35 : 20;
        const hits = searchVecMatrix(db, {
          kind,
          key,
          includeNullKey: allowNullKey && kind === 'episode',
          queryVec,
          limit: kLim,
          minScore: 0.34,
        });
        for (const h of hits) vecHitsAll.push({ ...h, kind });
      }
      stats.semantic = vecHitsAll.length;
    }
  }

  const vStats = vecIndexStats(db);
  stats.scanned = vStats.totalVectors || vStats.total || (ftsHits.length + vecHitsAll.length);

  // ----- RRF 初步融合（BM25 + Dense Vector，模型无关、尺度不变） -----
  const RRF_K = 25;
  const pool = new Map(); // `${kind}:${id}` -> entry
  const getEntry = (kind, id) => {
    const k = `${kind}:${id}`;
    let e = pool.get(k);
    if (!e) {
      e = {
        kind,
        id,
        bm25: 0,
        bm25Rank: null,
        vecScore: 0,
        vecRank: null,
        graphScore: 0,
        matchedTerms: [],
        rrfScore: 0,
        bestSnippet: '',
        reasons: new Set(),
      };
      pool.set(k, e);
    }
    return e;
  };

  ftsHits.forEach((h, idx) => {
    const e = getEntry(h.kind, h.id);
    e.bm25 = h.bm25 || 0;
    e.bm25Rank = idx + 1;
    e.matchedTerms = h.matchedTerms || [];
    const kw = KIND_RRF_WEIGHT[h.kind] || 1;
    e.rrfScore += kw * (1.0 / (RRF_K + idx + 1));
    e.reasons.add('bm25');
  });

  // 按全局向量相似度排总序，用于真实 semRank 与 RRF
  vecHitsAll.sort((a, b) => b.score - a.score);
  vecHitsAll.forEach((h, idx) => {
    const e = getEntry(h.kind, h.id);
    e.vecScore = Math.max(e.vecScore, h.score);
    if (e.vecRank == null) e.vecRank = idx + 1;
    const kw = KIND_RRF_WEIGHT[h.kind] || 1;
    // 平衡 1:1 秩融合：不叠未经归一化的原始余弦偏移，避免各向异性嵌入模型压制词面精确命中
    e.rrfScore += kw * (1.0 / (RRF_K + idx + 1));
    e.reasons.add('vector');
  });

  // ----- 路 3：1-hop 图谱扩散激活（v7_links: derived_from / same_event / related / supersedes） -----
  const prelimSeeds = [...pool.values()].sort((a, b) => b.rrfScore - a.rrfScore).slice(0, 8);
  try {
    const graphHits = spreadActivation1Hop(db, prelimSeeds, { key, includeNullKey: allowNullKey, maxExpand: 12 });
    stats.graph = graphHits.length;
    graphHits.forEach((gh, idx) => {
      if (!activeKinds.includes(gh.kind)) return;
      const e = getEntry(gh.kind, gh.id);
      e.graphScore = Math.max(e.graphScore, gh.linkScore || 0);
      e.rrfScore += 0.55 / (RRF_K + idx + 1);
      e.reasons.add(`link:${gh.relation}`);
    });
  } catch { /* graph optional */ }

  // ----- 路 4：显式日期/时间窗直接召回通道（适度限流，避免无语义重合的同日日志挤掉高相关记录） -----
  if (qinfo.time?.hasDate) {
    const tHits = fetchTemporalCandidates(db, qinfo.time, { key, includeNullKey: allowNullKey, limit: 8 });
    tHits.forEach((th, idx) => {
      if (!activeKinds.includes(th.kind)) return;
      const e = getEntry(th.kind, th.id);
      e.rrfScore += (KIND_RRF_WEIGHT[th.kind] || 1) * (0.42 / (RRF_K + idx + 1));
      e.reasons.add('temporal');
    });
  }

  // ----- 批量回表 + chunk 回卷到父 note（保留最佳匹配段落！） -----
  const idsByKind = new Map();
  for (const e of pool.values()) {
    if (!idsByKind.has(e.kind)) idsByKind.set(e.kind, []);
    idsByKind.get(e.kind).push(e.id);
  }
  const rowsMap = new Map();
  for (const [k, ids] of idsByKind) {
    rowsMap.set(k, fetchRowsByIds(db, k, ids));
  }

  // 把 chunk 候选折叠进对应的 parent note，避免重复同时保留精确段落 bestSnippet
  const chunkEntries = [...pool.values()].filter((e) => e.kind === 'chunk');
  if (chunkEntries.length) {
    const chunkRows = rowsMap.get('chunk') || new Map();
    const missingParentIds = [];
    for (const ce of chunkEntries) {
      const cr = chunkRows.get(ce.id);
      if (!cr) continue;
      const nk = `note:${cr.note_id}`;
      if (!pool.has(nk)) missingParentIds.push(cr.note_id);
    }
    if (missingParentIds.length) {
      const extraNotes = fetchRowsByIds(db, 'note', missingParentIds);
      const noteMap = rowsMap.get('note') || new Map();
      for (const [id, r] of extraNotes) noteMap.set(id, r);
      rowsMap.set('note', noteMap);
    }
    for (const ce of chunkEntries) {
      pool.delete(`chunk:${ce.id}`);
      const cr = chunkRows.get(ce.id);
      if (!cr) continue;
      const parent = getEntry('note', cr.note_id);
      if (ce.rrfScore > parent.rrfScore || !parent.bestSnippet) {
        parent.bestSnippet = cr.text;
        parent.bestChunkId = cr.id;
      }
      parent.rrfScore = Math.max(parent.rrfScore, ce.rrfScore) + 0.004;
      parent.vecScore = Math.max(parent.vecScore, ce.vecScore);
      parent.bm25 = Math.max(parent.bm25, ce.bm25);
      if (ce.vecRank != null && (parent.vecRank == null || ce.vecRank < parent.vecRank)) parent.vecRank = ce.vecRank;
      if (ce.bm25Rank != null && (parent.bm25Rank == null || ce.bm25Rank < parent.bm25Rank)) parent.bm25Rank = ce.bm25Rank;
      parent.reasons.add('chunk');
    }
  }

  // ----- 过滤噪声 / 当轮回声 + 叠加路 4（时间槽位 & ACT-R 激活度 & 通用问句回声抑制） -----
  const cutoffIso = excludeRecentSec > 0 ? new Date(now - excludeRecentSec * 1000).toISOString() : null;
  const queryIsQuestion = QUESTION_QUERY_RE.test(qinfo.raw);
  const candidates = [];
  for (const e of pool.values()) {
    const row = rowsMap.get(e.kind)?.get(e.id);
    if (!row) continue;

    if (e.kind === 'episode') {
      if (isNoiseEpisodeText(row.text)) continue;
      // 排除刚说出口的当轮消息，杜绝把当前这一轮回声当成“旧记忆”
      if (cutoffIso && row.created_at && String(row.created_at) >= cutoffIso) continue;
    }

    const rawTxt = e.kind === 'note' ? (e.bestSnippet || row.statement) : e.kind === 'session' ? row.digest : row.text;
    const tBoost = temporalScore(qinfo.time, row, rawTxt);
    const act = activationScore(row, now);
    // 只有当候选同时具备一定语义或词法信号时，时间加权才放大；纯同日无关记录仅给微弱加权
    const hasContentSignal = e.vecScore >= 0.40 || e.bm25 > 0;
    let preScore = e.rrfScore + tBoost * (hasContentSignal ? 0.026 : 0.008) + act * 0.015;

    // 通用信息密度/反问句回声修正：当用户提问时，极短的原话问句（如“你是谁”“你的名字叫什么”）几乎不是答案
    if (e.kind === 'episode') {
      const trimmed = String(row.text || '').trim();
      if (queryIsQuestion && trimmed.length <= 32 && SHORT_QUESTION_EP_RE.test(trimmed)) {
        preScore *= 0.52;
      } else if (trimmed.length < 10) {
        preScore *= 0.72;
      }
    }

    candidates.push({
      kind: e.kind,
      row,
      score: preScore,
      rrfScore: e.rrfScore,
      lexScore: e.bm25,
      vecScore: e.vecScore,
      graphScore: e.graphScore,
      temporalBoost: tBoost,
      activation: act,
      lexRank: e.bm25Rank,
      semRank: e.vecRank,
      matchedTerms: e.matchedTerms,
      bestSnippet: e.bestSnippet || '',
      rerankScore: null,
      rerankLogit: null,
      reasons: [...e.reasons],
    });
  }

  candidates.sort((a, b) => b.score - a.score || String(b.row.created_at || '').localeCompare(String(a.row.created_at || '')));

  if (!candidates.length) {
    return {
      ok: true,
      query: String(q || ''),
      cleanQuery: qinfo.raw,
      qinfo,
      items: [],
      total: 0,
      abstained: true,
      gate: { abstained: true, reason: 'no-candidates', topScore: 0, topRerank: 0, topVec: 0, topLex: 0 },
      took: Date.now() - t0,
      stats,
    };
  }

  // ----- Stage 3：本地 CPU ONNX Cross-Encoder 交叉精排 (0 VRAM) -----
  // 分层配额 + 精排前置文本去重：不把宝贵的精排配额浪费在两份完全重复的文本上
  const toRerank = [];
  const usedKeys = new Set();
  const usedNormTexts = new Set();
  const normKey = (s) => String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 80);
  const pushCand = (c) => {
    const k = `${c.kind}:${c.row.id}`;
    if (usedKeys.has(k) || toRerank.length >= RERANK_TOP_K) return;
    const nt = normKey(c.bestSnippet || c.row?.statement || c.row?.digest || c.row?.text || '');
    if (nt.length >= 10 && usedNormTexts.has(nt)) return;
    usedKeys.add(k);
    if (nt.length >= 10) usedNormTexts.add(nt);
    toRerank.push(c);
  };
  for (const c of candidates.filter((x) => x.kind === 'thread').slice(0, 2)) pushCand(c);
  for (const c of candidates.filter((x) => x.kind === 'note').slice(0, 8)) pushCand(c);
  for (const c of candidates.filter((x) => x.kind === 'session').slice(0, 1)) pushCand(c);
  for (const c of candidates.filter((x) => x.kind === 'episode').slice(0, 7)) pushCand(c);
  for (const c of candidates) pushCand(c);

  // 为仅由 BM25/图谱/时间路召回的精排候选 O(1) 补齐真实内存向量相似度，避免 topVec 假性为 0
  if (queryVec) {
    const qf = queryVec instanceof Float32Array ? queryVec : Float32Array.from(queryVec);
    for (const c of toRerank) {
      if (c.vecScore > 0) continue;
      const v = getVecFromMemory(db, c.kind, c.row.id);
      if (v) c.vecScore = Math.max(0, unitDotVec(qf, v));
    }
  }

  const includeDate = Boolean(qinfo.time?.hasDate || qinfo.time?.whenQuestion);
  const rerankDocs = toRerank.map((c) => (
    c.kind === 'episode'
      ? enrichShortEpisodeForRerank(db, c.row, { includeDate })
      : candidateDocText(c.kind, c.row, c.bestSnippet, { includeDate })
  ));

  const rerankQuery = useShortCtx ? `${groundQueryPerspective(ctxTail, key)} ${groundedQ}` : groundedQ;
  const rawCheckQuery = useShortCtx ? `${ctxTail} ${qinfo.raw}` : qinfo.raw;

  let rerankOk = false;
  if (useRerank && rerankFn && toRerank.length) {
    const r0 = Date.now();
    try {
      const rr = await runWithBudget(
        () => rerankFn(rerankQuery, rerankDocs, { timeout: RERANK_BUDGET_MS, maxLength: RERANK_MAX_LEN }),
        RERANK_BUDGET_MS
      );
      if (!rr.timedOut && !rr.error && rr.value && Array.isArray(rr.value.results)) {
        rerankOk = true;
        stats.reranked = true;
        stats.rerankModel = rr.value.model || 'mmarco-mMiniLMv2-L12-H384-v1';
        for (const res of rr.value.results) {
          const item = toRerank[res.index];
          if (!item) continue;
          item.rerankScore = Number(res.score) || 0;
          item.rerankLogit = Number(res.logit) || 0;
          item._rerankDoc = rerankDocs[res.index];
          item.reasons.push('rerank');
        }
      }
    } catch { /* fallback cleanly */ }
    stats.rerankMs = Date.now() - r0;
  }

  // 最终排序：交叉精排为主导信号 + 轻微 RRF/时间/ACT-R 平滑防平局抖动
  const maxRrf = Math.max(0.001, ...candidates.map((c) => c.rrfScore));
  if (rerankOk) {
    for (const c of candidates) {
      const normRrf = c.rrfScore / maxRrf;
      if (c.rerankScore !== null) {
        const kindPrior = c.kind === 'thread' ? 0.035 : c.kind === 'note' ? 0.02 : 0;
        const timePrior = (c.temporalBoost >= 0.8 && (c.vecScore >= 0.45 || c.rerankScore >= 0.04)) ? 0.05 : 0;
        c.score = c.rerankScore + normRrf * 0.06 + c.activation * 0.02 + kindPrior + timePrior;
      } else {
        c.score = normRrf * 0.025;
      }
    }
  } else {
    // 无精排分支：先 O(1) 补齐纯词面候选的真实内存余弦，再用查询内相对裕度归一化（跨嵌入模型尺度不变）
    if (queryVec) {
      const qf = queryVec instanceof Float32Array ? queryVec : Float32Array.from(queryVec);
      for (const c of candidates) {
        if (c.vecScore > 0) continue;
        const v = getVecFromMemory(db, c.kind, c.row.id);
        if (v) c.vecScore = Math.max(0, unitDotVec(qf, v));
      }
    }
    const maxLex = Math.max(0, ...candidates.map((c) => c.lexScore || 0));
    const vecSorted = vecHitsAll.map((h) => h.score).sort((a, b) => b - a);
    const topVecVal = vecSorted[0] || 0;
    const medVecVal = vecSorted[Math.min(vecSorted.length - 1, Math.floor(vecSorted.length * 0.5))] || 0;
    const vecSpread = Math.max(0, topVecVal - medVecVal);
    for (const c of candidates) {
      const normRrf = c.rrfScore / maxRrf;
      const normLex = maxLex > 0 ? Math.min(1, (c.lexScore || 0) / maxLex) : 0;
      const normVec = (vecSpread >= 0.015 && c.vecScore > 0)
        ? Math.max(0, Math.min(1, (c.vecScore - medVecVal) / Math.max(0.05, topVecVal - medVecVal)))
        : 0;
      c.score = normRrf * 0.56 + normLex * 0.22 + normVec * 0.16 + c.temporalBoost * 0.04 + c.activation * 0.02;
    }
  }

  candidates.sort((a, b) => b.score - a.score || (b.rerankScore ?? -1) - (a.rerankScore ?? -1) || b.vecScore - a.vecScore);

  // ----- Stage 3B：双视角反幻觉复核（仅当视角锚定替换了人称时，对 Top-3 用原句复核） -----
  // 防止人称替换引入高频主体词后，在无关提问上产生虚假高分。
  const perspectiveChanged = groundedQ !== qinfo.raw;
  let bestRawRerank = null;
  if (gate && rerankOk && perspectiveChanged && (candidates[0]?.rerankScore ?? 0) >= 0.025) {
    const top3 = candidates.slice(0, 3).filter((c) => c._rerankDoc);
    if (top3.length) {
      const r1 = Date.now();
      try {
        const pairRes = await runWithBudget(
          () => scorePairs(top3.map((c) => [rawCheckQuery, c._rerankDoc]), { timeout: 450, maxLength: RERANK_MAX_LEN }),
          450
        );
        if (!pairRes.timedOut && !pairRes.error && Array.isArray(pairRes.value?.scores)) {
          bestRawRerank = 0;
          for (const sc of pairRes.value.scores) {
            const item = top3[sc.index];
            if (!item) continue;
            item.rawRerankScore = Number(sc.score) || 0;
            if (item.rawRerankScore > bestRawRerank) bestRawRerank = item.rawRerankScore;
          }
        }
      } catch { /* best effort */ }
      stats.rerankMs += Date.now() - r1;
    }
  }

  // ----- 统一多信号校准拒答门控（双编码器语义共识 + 双视角交叉精排共识 + 语境先验，无业务词表硬编码） -----
  let abstained = false;
  let gateReason = 'evidence';
  const top1 = candidates[0];
  const isGroupKey = String(key || '').startsWith('group:');
  const hasRecallCue = /之前|上次|那次|那天|前阵子|最近|记得|说过|提过|约好|说好|答应|咱们|咱俩|大家|群里|群友|那张|那个|那回|这回|平时|以前|当初/.test(qinfo.raw);
  // 只有具名人物实体才提高记忆先验，避免泛主题词误抬先验
  const hasNamedPerson = (entRes.entities || []).some((e) => e.kind === 'person');
  const hasPersonalPrior = perspectiveChanged || hasNamedPerson || Boolean(qinfo.time?.hasDate) || hasRecallCue;

  if (gate) {
    if (rerankOk) {
      const topRerank = top1?.rerankScore ?? 0;
      const top1Vec = top1?.vecScore ?? 0;
      const top3Vec = Math.max(...candidates.slice(0, 3).map((x) => x.vecScore || 0));
      const top1IsCompiled = top1 && (top1.kind === 'note' || top1.kind === 'thread');
      const top1TextLen = top1 ? String(top1.bestSnippet || top1.row?.statement || top1.row?.digest || top1.row?.text || '').trim().length : 0;
      const topHasLex = (top1?.lexScore || 0) > 0;
      const topHasDate = (top1?.temporalBoost || 0) >= 0.8;

      if (perspectiveChanged && bestRawRerank !== null) {
        // 个人人称提问：必须满足“双视角精排共识 + 向量佐证”，或“高置信结构化小记/长文本语义共识”；
        // 严禁 <22 字闲聊短句（如“写完了”“咱俩一起去”）在 rawRerank≈0 时靠单视角偷渡！
        if (topRerank >= 0.08 && bestRawRerank >= RERANK_RAW_FLOOR && (top1Vec >= 0.54 || (topRerank >= 0.50 && top1Vec >= 0.45) || (bestRawRerank >= 0.06 && top1Vec >= 0.48))) {
          abstained = false;
          gateReason = 'dual-perspective-strong';
        } else if (bestRawRerank >= 0.12 && top1Vec >= 0.48) {
          abstained = false;
          gateReason = 'raw-rerank-strong';
        } else if (top1IsCompiled && ((topRerank >= 0.75 && top1Vec >= 0.50) || (topRerank >= 0.50 && top1Vec >= 0.56))) {
          abstained = false;
          gateReason = 'compiled-semantic-paraphrase';
        } else if (top1TextLen >= 22 && topRerank >= 0.60 && top1Vec >= 0.62) {
          abstained = false;
          gateReason = 'substantive-semantic-paraphrase';
        } else if (topRerank >= 0.50 && bestRawRerank >= 0.010 && top1Vec >= 0.62) {
          abstained = false;
          gateReason = 'high-consensus-paraphrase';
        } else if (topRerank >= 0.035 && topHasDate && topHasLex && top1Vec >= 0.46) {
          abstained = false;
          gateReason = 'temporal-corroborated';
        } else {
          abstained = true;
          gateReason = 'dual-perspective-rejected';
        }
      } else if (isGroupKey) {
        // 群聊门控：区分含群语境/成员线索的查询与无语境百科闲问
        if (hasPersonalPrior) {
          if (topRerank >= 0.055 && (top1Vec >= 0.48 || top3Vec >= 0.56)) {
            abstained = false;
            gateReason = 'group-rerank-strong';
          } else if (topRerank >= 0.008 && (top1Vec >= 0.62 || top3Vec >= 0.66)) {
            abstained = false;
            gateReason = 'group-semantic-corroborated';
          } else if ((top1Vec >= 0.70 || top3Vec >= 0.72) && (topRerank >= 0.001 || topHasLex)) {
            abstained = false;
            gateReason = 'group-high-vec';
          } else {
            abstained = true;
            gateReason = 'group-below-floor';
          }
        } else {
          // 无群成员/群语境线索的通用提问，按精排+向量双共识把关（实测 40 条盲测群聊负例 maxRerank=0.263）
          if ((topRerank >= 0.30 && top1Vec >= 0.56) || (topRerank >= 0.06 && top1Vec >= 0.67)) {
            abstained = false;
            gateReason = 'group-impersonal-strong';
          } else {
            abstained = true;
            gateReason = 'group-impersonal-rejected';
          }
        }
      } else if (hasPersonalPrior) {
        // 含具体人物实体/日期/回忆线索的私聊查询
        if (topRerank >= RERANK_FLOOR_STRICT && (top1Vec >= 0.48 || top3Vec >= 0.56)) {
          abstained = false;
          gateReason = 'rerank-strong';
        } else if (topRerank >= RERANK_FLOOR_SOFT && (top1Vec >= 0.62 || (topHasLex && topHasDate))) {
          abstained = false;
          gateReason = 'rerank-corroborated';
        } else {
          abstained = true;
          gateReason = 'rerank-below-floor';
        }
      } else {
        // 无代词、无已知人物、无日期/回忆线索的开放式提问（低记忆先验 -> 需命中结构化记忆高分或极高向量+精排共识）
        if ((top1IsCompiled && topRerank >= 0.75 && top1Vec >= 0.54) || (topRerank >= 0.50 && top1Vec >= 0.70)) {
          abstained = false;
          gateReason = 'impersonal-strong-evidence';
        } else {
          abstained = true;
          gateReason = 'impersonal-low-prior-rejected';
        }
      }
    } else {
      // 降级/轻量门控：区分「有向量但精排暂离线」与「零依赖纯词面 FTS5 模式（无向量库/未启用 Ollama）」
      const topVec = top1?.vecScore ?? 0;
      const topLex = top1?.lexScore ?? 0;
      const matchedTerms = top1?.matchedTerms || [];
      const matchedCnt = matchedTerms.length;
      const maxTermLen = matchedTerms.reduce((m, t) => Math.max(m, String(t || '').length), 0);
      const qTermCnt = Math.max(1, qinfo.terms.length);
      const coverage = matchedCnt / qTermCnt;
      const lexicalOnlyMode = !queryVec || (vStats.totalVectors || 0) === 0;

      if (lexicalOnlyMode) {
        // 零依赖纯词面模式（Tier 1）：FTS5 词元已过滤停用词，小库时 BM25 IDF 天然偏小，按实词命中数与覆盖率判定
        const okLex = isGroupKey
          ? ((matchedCnt >= 2 && (coverage >= 0.35 || topLex >= 1.5)) || (matchedCnt >= 1 && qTermCnt <= 2 && maxTermLen >= 2 && topLex >= 1.2))
          : (matchedCnt >= 2 || (matchedCnt === 1 && qTermCnt <= 2 && maxTermLen >= 2 && topLex > 0));
        abstained = !okLex;
        gateReason = abstained ? 'lexical-only-no-evidence' : 'lexical-only-evidence';
      } else {
        // 有向量但 Reranker 暂离线（Tier 2 / 精排降级）：群聊收紧避免误注入无关插话
        const okFallback = isGroupKey
          ? ((topVec >= 0.72 && matchedCnt >= 2) || topVec >= 0.78)
          : ((topVec >= 0.68 && matchedCnt >= 2 && topLex > 0) || topVec >= 0.76 || (matchedCnt >= 3 && topLex >= 8.0));
        abstained = !okFallback;
        gateReason = abstained ? 'fallback-no-evidence' : 'fallback-evidence';
      }
    }
  }

  // 若精排可用且未拒答，按角色类型严格过滤不相关的低分尾巴：
  // 防止少量 open thread 在无关闲聊里凭极低精排分搭便车串场
  let finalItems = candidates;
  if (rerankOk && !abstained) {
    const top1Rr = top1?.rerankScore ?? 0;
    const baseTailFloor = isGroupKey ? 0.002 : (top1Rr >= 0.50 ? 0.045 : 0.012);
    const filtered = candidates.filter((c) => {
      if (c.kind === 'thread') {
        if (c.rerankScore !== null) return c.rerankScore >= 0.12 || c.vecScore >= 0.62;
        return c.vecScore >= 0.64;
      }
      if (c.rerankScore === null) return c.vecScore >= 0.54;
      return c.rerankScore >= baseTailFloor || c.vecScore >= 0.66 || (c.temporalBoost >= 0.8 && c.vecScore >= 0.58);
    });
    if (filtered.length) finalItems = filtered;
  }

  const picked = abstained ? [] : finalItems.slice(0, lim);

  return {
    ok: true,
    query: String(q || ''),
    cleanQuery: qinfo.raw,
    qinfo,
    entities: entRes.entities || [],
    items: picked,
    total: abstained ? 0 : finalItems.length,
    abstained,
    gate: {
      abstained,
      reason: gateReason,
      reranked: rerankOk,
      topScore: top1 ? Number(top1.score.toFixed(4)) : 0,
      topRerank: top1?.rerankScore != null ? Number(top1.rerankScore.toFixed(4)) : null,
      rawRerank: bestRawRerank != null ? Number(bestRawRerank.toFixed(4)) : null,
      topLogit: top1?.rerankLogit != null ? Number(top1.rerankLogit.toFixed(3)) : null,
      topLex: top1 ? Number((top1.lexScore || 0).toFixed(3)) : 0,
      topVec: top1 ? Number((top1.vecScore || 0).toFixed(4)) : 0,
    },
    took: Date.now() - t0,
    stats,
  };
}

export function searchLexical(db, { q = '', key = null, kind = 'note', limit = 20, now = Date.now() } = {}) {
  const clean = sanitizeQuery(q);
  if (!clean) return [];
  try { syncFtsIndex(db, { force: false }); } catch { /* ignore */ }
  const fts = searchFtsBm25(db, { q: clean, key, kinds: [kind], limit });
  const rowMap = fetchRowsByIds(db, kind, fts.map((x) => x.id));
  const out = [];
  for (const h of fts) {
    const row = rowMap.get(h.id);
    if (!row) continue;
    out.push({
      kind,
      row,
      score: h.bm25 + activationScore(row, now),
      lexScore: h.bm25,
      vecScore: 0,
    });
  }
  return out.slice(0, limit);
}

export async function prewarmSearchCaches(db, { warmEmbed = true, warmRerank = true } = {}) {
  const t0 = Date.now();
  const out = { ok: true, fts: null, vecs: null, entities: null, embedMs: 0, rerank: null, took_ms: 0 };
  try {
    out.fts = syncFtsIndex(db, { force: false });
    out.vecs = ensureVecIndex(db, { kinds: ['thread', 'note', 'chunk', 'session', 'episode'] });
    out.entities = syncEntityGraph(db);
    if (warmEmbed) {
      const e0 = Date.now();
      try { await embedOne('潮信预热', { timeout: 5000 }); } catch { /* ignore */ }
      out.embedMs = Date.now() - e0;
    }
    if (warmRerank) {
      out.rerank = await probeReranker({ timeout: 1500 }).catch(() => ({ up: false }));
    }
  } catch (e) {
    out.ok = false;
    out.error = String(e?.message || e).slice(0, 140);
  }
  out.took_ms = Date.now() - t0;
  return out;
}

export function rowToSection(kind, row, opts = {}) {
  const date = String(row.created_at || row.end_at || '').slice(0, 10);
  if (kind === 'thread') {
    return { id: row.id, date, text: String(row.text || ''), due: row.due_at ? String(row.due_at).slice(0, 10) : null, owner: row.owner || null };
  }
  if (kind === 'note') {
    const text = opts.bestSnippet || String(row.statement || '');
    return { id: row.id, date, text, importance: Number(row.importance) || 50, legacy_kind: row.legacy_kind || null };
  }
  if (kind === 'session') {
    return { id: row.id, date, text: String(row.digest || ''), speaker: 'session', speakerName: '对话摘要', isSession: true };
  }
  const spName = displaySpeaker(row);
  return { id: row.id, date, text: opts.expandedText || String(row.text || ''), speaker: row.speaker || 'member', speakerName: spName };
}
