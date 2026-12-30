// 潮信 0.8.0 SQLite FTS5 + Intl.Segmenter 真实 BM25 词法索引
// 无硬编码测试词；支持 episode / note / thread / chunk / session 全类型与群聊说话人检索。

const FTS_VERSION = '0.8.0';
const DEFAULT_KINDS = ['thread', 'note', 'chunk', 'session', 'episode'];

const ZH_SEGMENTER = (() => {
  try {
    return new Intl.Segmenter('zh-CN', { granularity: 'word' });
  } catch {
    return null;
  }
})();

// 纯语法虚词/代词（用于切分 1-char OOV 连续串及过滤查询停用词）
const SINGLE_FILLER_CHARS = new Set([
  '的', '了', '呢', '吧', '啊', '呀', '哦', '嘛', '么', '吗',
  '是', '在', '有', '和', '就', '都', '而', '及', '与', '着', '或',
  '一', '个', '这', '那', '我', '你', '您', '他', '她', '它', '咱', '俺',
  '谁', '哪', '几', '过', '里', '也', '还', '很', '太', '把', '被', '让', '给',
]);

// 查询侧常见对话框架单字动词（仅在查询端用于断开人名后的“说了什么/叫什么”粘连）
const QUERY_FRAME_BREAK_CHARS = new Set([
  '说', '讲', '聊', '问', '叫', '喊', '提', '写', '发', '看', '去', '来', '做', '弄', '搞',
]);

// 多字语法停用词（不含任何实词/业务词）
const MULTI_FILLER_WORDS = new Set([
  '一个', '这个', '那个', '这些', '那些', '什么', '怎么', '怎样', '怎么样',
  '为啥', '为什么', '如何', '是否', '可以', '能够', '能不能', '可不可以',
  '有没有', '是不是', '请问', '帮我', '一下', '一些', '一点', '一直',
  '今天', '明天', '昨天', '刚才', '之前', '应该', '需要', '可能',
  '不要', '不用', '不会', '没有', '不是', '就是', '还是', '然后',
  '但是', '因为', '所以', '如果', '已经', '我们', '你们', '他们',
  '她们', '咱们', '自己', '知道', '告诉', '觉得', '时候', '现在',
  '哪里', '哪儿', '哪个', '哪些', '多少', '多久', '哪天', '哪一天',
]);

const ASCII_STOP_WORDS = new Set([
  'the', 'and', 'is', 'are', 'was', 'were', 'do', 'does', 'did',
  'of', 'to', 'in', 'on', 'for', 'an', 'it', 'be', 'as', 'at', 'by',
  'or', 'if', 'my', 'me', 'we', 'he', 'she', 'you', 'your',
  'what', 'who', 'how', 'when', 'where', 'can', 'could', 'please',
]);

import { getRuntimeConfig } from './runtime-config.mjs';

function getOwnerSpeakerTokens() {
  return getRuntimeConfig().ownerAliases.join(' ');
}
function getSelfSpeakerTokens() {
  return getRuntimeConfig().assistantAliases.join(' ');
}

function tableExists(db, name) {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
    );
  } catch {
    return false;
  }
}

function tableColumns(db, name) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map((c) => c.name));
  } catch {
    return new Set();
  }
}

function getMetaValue(db, key) {
  try {
    return db.prepare('SELECT v FROM v7_meta WHERE k = ?').get(key)?.v ?? null;
  } catch {
    return null;
  }
}

function setMetaValue(db, key, val) {
  try {
    if (!tableExists(db, 'v7_meta')) return;
    db.prepare(
      'INSERT INTO v7_meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
    ).run(key, String(val));
  } catch {
    // best effort
  }
}

function safeParseJson(val) {
  if (val == null) return null;
  if (typeof val === 'object') return val;
  const s = String(val).trim();
  if (!s || (s[0] !== '{' && s[0] !== '[')) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function cleanTextForTokenization(text) {
  let s = String(text || '').toLowerCase();
  s = s
    .replace(/https?:\/\/[^\s\]）】>]+/gi, ' ')
    .replace(/www\.[^\s\]）】>]+/gi, ' ')
    .replace(/\[(?:图片|表情|语音|视频|文件|拍一拍|动画表情|转发聊天记录|合并转发)\]/g, ' ')
    .replace(/\[(?:表情包|引用|回复|at|@)[^\]]*\]/gi, ' ');
  return s.replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();
}

function segmentCjkSpan(span) {
  if (!span) return [];
  if (ZH_SEGMENTER) {
    try {
      const out = [];
      for (const seg of ZH_SEGMENTER.segment(span)) {
        if (seg.isWordLike && seg.segment) out.push(seg.segment);
      }
      if (out.length) return out;
    } catch {
      // fallback below
    }
  }
  if (span.length <= 2) return [span];
  const out = [];
  for (let i = 0; i + 2 <= span.length; i += 1) {
    out.push(span.slice(i, i + 2));
  }
  return out;
}

function flushOneCharRun(run, emit, { emitJoined = true } = {}) {
  if (run.length < 2) {
    run.length = 0;
    return;
  }
  if (emitJoined && run.length >= 3 && run.length <= 4) {
    emit(run.join(''));
  }
  for (let i = 0; i + 1 < run.length; i += 1) {
    emit(run[i] + run[i + 1]);
  }
  run.length = 0;
}

/**
 * 文档侧 FTS5 分词：返回以空格分隔的词元串。
 * - 小写化、剔除媒体占位符/URL/标点
 * - Intl.Segmenter 真实中文分词；长词(>=4)额外切分 2-char 子二元组；
 *   连续单字未登录词（人名/昵称/新词）自动合并 2-char 二元组及 3-4 字整词
 * - 保留长度 >= 2 的 ASCII/数字词及紧邻单字母+汉字词（如 b站）
 */
export function tokenizeForFts(text) {
  const cleaned = cleanTextForTokenization(text);
  if (!cleaned) return '';

  const tokens = [];
  const emit = (tok) => {
    if (tok && tok.length <= 32) tokens.push(tok);
  };

  // 紧邻单 ASCII + 汉字复合词（如 b站、q群、u盘）
  for (const m of cleaned.matchAll(/(?:^|[^a-z0-9])([a-z0-9][\u4e00-\u9fff])/g)) {
    emit(m[1]);
  }

  // ASCII / 数字词元（长度 >= 2，如 2048、comfyui、lora、dsh、gpt、kimi）
  for (const m of cleaned.matchAll(/[a-z0-9]{2,}/g)) {
    emit(m[0]);
  }

  // 中文连续段分词
  for (const m of cleaned.matchAll(/[\u4e00-\u9fff]+/g)) {
    const words = segmentCjkSpan(m[0]);
    const oneCharRun = [];
    for (const w of words) {
      emit(w);
      if (w.length >= 4) {
        for (let i = 0; i + 2 <= w.length; i += 1) {
          emit(w.slice(i, i + 2));
        }
      } else if (w.length === 3) {
        emit(w.slice(0, 2));
        emit(w.slice(1, 3));
      }

      if (w.length === 1 && !SINGLE_FILLER_CHARS.has(w)) {
        oneCharRun.push(w);
      } else {
        flushOneCharRun(oneCharRun, emit);
      }
    }
    flushOneCharRun(oneCharRun, emit);
  }

  return tokens.join(' ');
}

/**
 * 查询侧 FTS5 分词：剔除纯语法停用词，返回去重后的干净检索词数组（最多 16 个）。
 */
export function tokenizeQueryForFts(query) {
  const cleaned = cleanTextForTokenization(query);
  if (!cleaned) return [];

  const multiTerms = [];
  const multiSeen = new Set();
  const standaloneSingles = [];
  const singleSeen = new Set();

  const addMulti = (tok) => {
    if (!tok || tok.length < 2 || tok.length > 32) return;
    if (MULTI_FILLER_WORDS.has(tok) || ASCII_STOP_WORDS.has(tok)) return;
    if (!multiSeen.has(tok)) {
      multiSeen.add(tok);
      multiTerms.push(tok);
    }
  };

  // 紧邻单 ASCII + 汉字复合词（如 b站）
  for (const m of cleaned.matchAll(/(?:^|[^a-z0-9])([a-z0-9][\u4e00-\u9fff])/g)) {
    const tok = m[1];
    if (!SINGLE_FILLER_CHARS.has(tok[1])) addMulti(tok);
  }

  // ASCII / 数字词元（长度 >= 2）
  for (const m of cleaned.matchAll(/[a-z0-9]{2,}/g)) {
    addMulti(m[0]);
  }

  // 中文分词
  for (const m of cleaned.matchAll(/[\u4e00-\u9fff]+/g)) {
    const words = segmentCjkSpan(m[0]);
    const oneCharRun = [];
    for (const w of words) {
      if (w.length >= 2) {
        flushOneCharRun(oneCharRun, addMulti);
        addMulti(w);
        if (w.length >= 4) {
          for (let i = 0; i + 2 <= w.length; i += 1) {
            addMulti(w.slice(i, i + 2));
          }
        }
      } else if (w.length === 1) {
        if (SINGLE_FILLER_CHARS.has(w) || QUERY_FRAME_BREAK_CHARS.has(w)) {
          flushOneCharRun(oneCharRun, addMulti);
        } else {
          oneCharRun.push(w);
          if (!singleSeen.has(w)) {
            singleSeen.add(w);
            standaloneSingles.push(w);
          }
        }
      }
    }
    flushOneCharRun(oneCharRun, addMulti);
  }

  // 仅保留未被已有双字及以上词元覆盖的独立有意义单字（如“我的猫怎么了”里的“猫”）
  const out = [...multiTerms];
  for (const ch of standaloneSingles) {
    if (out.length >= 16) break;
    let covered = false;
    for (const mt of multiTerms) {
      if (mt.includes(ch)) {
        covered = true;
        break;
      }
    }
    if (!covered) out.push(ch);
  }

  return out.slice(0, 16);
}

function cleanSpeakerFragment(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, ' ')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim();
}

function addSpeakerTokens(raw, outSet) {
  if (!raw) return;
  const str = String(raw).trim();
  if (!str) return;

  // 拆分括号内的归属/别名部分（如“昵称（备注）”）
  const parenMatch = str.match(/^(.+?)[（(]([^）)]+)[）)]\s*$/);
  const candidates = parenMatch ? [parenMatch[1], parenMatch[2]] : [str];
  if (parenMatch && parenMatch[2].trim().startsWith('所属')) {
    candidates.push(parenMatch[2].trim().slice(2));
  }

  for (const cand of candidates) {
    const cleaned = cleanSpeakerFragment(cand);
    if (!cleaned) continue;
    for (const part of cleaned.split(/\s+/)) {
      if (!part) continue;
      // 过滤纯 6 位及以上 QQ 号，保留人名/短号
      if (/^\d{6,}$/.test(part)) continue;
      if (part.length >= 2 && part.length <= 24) {
        outSet.add(part);
      }
    }
    const seg = tokenizeForFts(cleaned);
    if (seg) {
      for (const tok of seg.split(' ')) {
        if (tok && tok.length >= 2 && !/^\d{6,}$/.test(tok)) {
          outSet.add(tok);
        }
      }
    }
  }
}

function addRawSpaceTokens(str, outSet) {
  for (const tok of String(str || '').split(/\s+/)) {
    if (tok) outSet.add(tok);
  }
}

function addArrayOrStringTokens(val, outSet) {
  if (val == null) return;
  const parsed = safeParseJson(val);
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item == null) continue;
      const s = String(item).trim();
      if (!s) continue;
      if (s === 'owner') addRawSpaceTokens(getOwnerSpeakerTokens(), outSet);
      else if (s === 'self') addRawSpaceTokens(getSelfSpeakerTokens(), outSet);
      else addSpeakerTokens(s, outSet);
    }
    return;
  }
  const s = String(val).trim();
  if (!s) return;
  if (s === 'owner') addRawSpaceTokens(getOwnerSpeakerTokens(), outSet);
  else if (s === 'self') addRawSpaceTokens(getSelfSpeakerTokens(), outSet);
  else addSpeakerTokens(s, outSet);
}

/**
 * 为各类记录生成说话人 / 主体 / 主题检索词（写入 FTS5 的 speaker_tok 列）。
 */
export function speakerTokensForRow(kind, row) {
  if (!row) return '';
  const tokens = new Set();

  if (kind === 'episode') {
    const meta = safeParseJson(row.meta) || {};
    const speaker = String(row.speaker || '').toLowerCase();
    if (speaker === 'owner' || meta.isOwner === true) {
      addRawSpaceTokens(getOwnerSpeakerTokens(), tokens);
    } else if (speaker === 'self' || meta.isSelf === true) {
      addRawSpaceTokens(getSelfSpeakerTokens(), tokens);
    }
    if (meta.speakerName) {
      addSpeakerTokens(meta.speakerName, tokens);
    }
  } else if (kind === 'note' || kind === 'chunk') {
    addArrayOrStringTokens(row.subjects, tokens);
    addArrayOrStringTokens(row.topics, tokens);
  } else if (kind === 'thread') {
    addArrayOrStringTokens(row.owner, tokens);
    addArrayOrStringTokens(row.cue, tokens);
  } else if (kind === 'session') {
    addArrayOrStringTokens(row.speakers, tokens);
    if (row.topics) addArrayOrStringTokens(row.topics, tokens);
  }

  return [...tokens].join(' ');
}

function isTrivialEpisodeNoise(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  const low = t.toLowerCase();
  if (low === 'image' || low === 'evidence_candidate') return true;
  if (/^%(?:[a-z\u4e00-\u9fff]|cmd\b)/i.test(t)) return true;
  return false;
}

function ensureFtsTable(db) {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS v7_fts USING fts5(
      doc_id UNINDEXED,
      kind UNINDEXED,
      conv_key UNINDEXED,
      speaker_tok,
      body_tok,
      tokenize='unicode61'
    );
  `);
}

function countVisibleSourceRows(db) {
  let total = 0;
  if (tableExists(db, 'v7_episodes')) {
    total +=
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM v7_episodes WHERE sensitive = 0 AND l4 = 0 AND COALESCE(clarity, 'vivid') <> 'forgotten'",
        )
        .get()?.n || 0;
  }
  if (tableExists(db, 'v7_notes')) {
    total +=
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM v7_notes WHERE status = 'active' AND sensitive = 0 AND l4 = 0 AND COALESCE(clarity, 'vivid') <> 'forgotten'",
        )
        .get()?.n || 0;
  }
  if (tableExists(db, 'v7_threads')) {
    total +=
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM v7_threads WHERE status = 'open' AND sensitive = 0 AND l4 = 0 AND COALESCE(clarity, 'vivid') <> 'forgotten'",
        )
        .get()?.n || 0;
  }
  if (tableExists(db, 'v7_chunks') && tableExists(db, 'v7_notes')) {
    total +=
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM v7_chunks c JOIN v7_notes n ON n.id = c.note_id WHERE n.status = 'active' AND n.sensitive = 0 AND n.l4 = 0 AND COALESCE(n.clarity, 'vivid') <> 'forgotten'",
        )
        .get()?.n || 0;
  }
  if (tableExists(db, 'v7_sessions')) {
    const sCols = tableColumns(db, 'v7_sessions');
    const conds = [];
    if (sCols.has('status')) conds.push("status = 'active'");
    if (sCols.has('sensitive')) conds.push('sensitive = 0');
    if (sCols.has('l4')) conds.push('l4 = 0');
    if (sCols.has('clarity')) conds.push("COALESCE(clarity, 'vivid') <> 'forgotten'");
    const where = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
    total += db.prepare(`SELECT COUNT(*) AS n FROM v7_sessions${where}`).get()?.n || 0;
  }
  return total;
}

const FTS_SYNC_CHECK_TTL_MS = 5 * 60_000;
const _ftsSyncedAt = new WeakMap();

function readDataVersion(db) {
  try {
    const r = db.prepare('PRAGMA data_version').get();
    const v = Number(r?.data_version);
    return Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * 同步/重建 v7_fts 索引（单事务批量写入；热态下 5 分钟内 O(1) 跳过，且经 PRAGMA data_version 自动感知跨进程写入）。
 */
export function syncFtsIndex(db, { force = false } = {}) {
  const t0 = performance.now();
  const curVer = readDataVersion(db);
  const last = _ftsSyncedAt.get(db);
  const externalChanged = Boolean(last && curVer !== null && last.dataVersion !== null && last.dataVersion !== curVer);

  if (!force && !externalChanged) {
    if (last && Date.now() - last.at < FTS_SYNC_CHECK_TTL_MS) {
      return { rebuilt: false, total: last.total, ms: 0 };
    }
  }
  ensureFtsTable(db);

  const ftsCount = db.prepare('SELECT COUNT(*) AS n FROM v7_fts').get()?.n || 0;
  const sourceTotal = countVisibleSourceRows(db);
  const ftsVersion = getMetaValue(db, 'fts_version');
  const savedSourceRaw = getMetaValue(db, 'fts_source_count');
  const savedIndexedRaw = getMetaValue(db, 'fts_indexed_count');
  const savedSource = savedSourceRaw !== null ? Number(savedSourceRaw) : null;
  const savedIndexed = savedIndexedRaw !== null ? Number(savedIndexedRaw) : null;

  const sourceTolerance = Math.max(25, Math.floor(sourceTotal * 0.02));
  const indexedTolerance = Math.max(25, Math.floor(Math.max(1, savedIndexed || ftsCount) * 0.02));
  // 外部进程写了新行但未同步 FTS 时，源行增量与 FTS 行增量必然不等（差值容差 0）
  const externalDrift = externalChanged && savedSource !== null && savedIndexed !== null
    && (sourceTotal - savedSource) !== (ftsCount - savedIndexed);

  const needsRebuild =
    Boolean(force) ||
    externalDrift ||
    ftsVersion !== FTS_VERSION ||
    (sourceTotal > 0 && ftsCount === 0) ||
    savedSource === null ||
    Math.abs(sourceTotal - savedSource) > sourceTolerance ||
    savedIndexed === null ||
    Math.abs(ftsCount - savedIndexed) > indexedTolerance;

  if (!needsRebuild) {
    if (externalChanged && savedSource !== null && savedIndexed !== null && (sourceTotal !== savedSource || ftsCount !== savedIndexed)) {
      setMetaValue(db, 'fts_source_count', String(sourceTotal));
      setMetaValue(db, 'fts_indexed_count', String(ftsCount));
    }
    _ftsSyncedAt.set(db, { at: Date.now(), total: ftsCount, dataVersion: curVer });
    return {
      rebuilt: false,
      total: ftsCount,
      ms: Number((performance.now() - t0).toFixed(2)),
    };
  }

  let indexed = 0;
  const insertStmt = db.prepare(
    'INSERT INTO v7_fts(doc_id, kind, conv_key, speaker_tok, body_tok) VALUES (?, ?, ?, ?, ?)',
  );

  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM v7_fts');

    // 1. episodes
    if (tableExists(db, 'v7_episodes')) {
      const epRows = db
        .prepare(
          "SELECT id, text, conv_key, speaker, meta FROM v7_episodes WHERE sensitive = 0 AND l4 = 0 AND COALESCE(clarity, 'vivid') <> 'forgotten'",
        )
        .all();
      for (const row of epRows) {
        if (isTrivialEpisodeNoise(row.text)) continue;
        const bodyTok = tokenizeForFts(row.text);
        if (!bodyTok) continue;
        const speakerTok = speakerTokensForRow('episode', row);
        insertStmt.run(String(row.id), 'episode', row.conv_key ? String(row.conv_key) : '', speakerTok, bodyTok);
        indexed += 1;
      }
    }

    // 2. active notes
    if (tableExists(db, 'v7_notes')) {
      const noteRows = db
        .prepare(
          "SELECT id, statement, subjects, topics, conv_key FROM v7_notes WHERE status = 'active' AND sensitive = 0 AND l4 = 0 AND COALESCE(clarity, 'vivid') <> 'forgotten'",
        )
        .all();
      for (const row of noteRows) {
        const bodyTok = tokenizeForFts(row.statement);
        const speakerTok = speakerTokensForRow('note', row);
        if (!bodyTok && !speakerTok) continue;
        insertStmt.run(String(row.id), 'note', row.conv_key ? String(row.conv_key) : '', speakerTok, bodyTok);
        indexed += 1;
      }
    }

    // 3. open threads
    if (tableExists(db, 'v7_threads')) {
      const threadRows = db
        .prepare(
          "SELECT id, text, owner, cue, conv_key FROM v7_threads WHERE status = 'open' AND sensitive = 0 AND l4 = 0 AND COALESCE(clarity, 'vivid') <> 'forgotten'",
        )
        .all();
      for (const row of threadRows) {
        const bodyTok = tokenizeForFts(row.text);
        const speakerTok = speakerTokensForRow('thread', row);
        if (!bodyTok && !speakerTok) continue;
        insertStmt.run(String(row.id), 'thread', row.conv_key ? String(row.conv_key) : '', speakerTok, bodyTok);
        indexed += 1;
      }
    }

    // 4. chunks (linked to active non-sensitive notes)
    if (tableExists(db, 'v7_chunks') && tableExists(db, 'v7_notes')) {
      const chunkCols = tableColumns(db, 'v7_chunks');
      const textCol = chunkCols.has('text') ? 'c.text' : chunkCols.has('content') ? 'c.content' : null;
      if (textCol) {
        const keyExpr = chunkCols.has('conv_key') ? 'COALESCE(c.conv_key, n.conv_key)' : 'n.conv_key';
        const chunkRows = db
          .prepare(
            `SELECT c.id, ${keyExpr} AS conv_key, ${textCol} AS text, n.subjects, n.topics
             FROM v7_chunks c
             JOIN v7_notes n ON n.id = c.note_id
             WHERE n.status = 'active' AND n.sensitive = 0 AND n.l4 = 0 AND COALESCE(n.clarity, 'vivid') <> 'forgotten'`,
          )
          .all();
        for (const row of chunkRows) {
          const bodyTok = tokenizeForFts(row.text);
          const speakerTok = speakerTokensForRow('chunk', row);
          if (!bodyTok && !speakerTok) continue;
          insertStmt.run(String(row.id), 'chunk', row.conv_key ? String(row.conv_key) : '', speakerTok, bodyTok);
          indexed += 1;
        }
      }
    }

    // 5. sessions
    if (tableExists(db, 'v7_sessions')) {
      const sCols = tableColumns(db, 'v7_sessions');
      const conds = [];
      if (sCols.has('status')) conds.push("status = 'active'");
      if (sCols.has('sensitive')) conds.push('sensitive = 0');
      if (sCols.has('l4')) conds.push('l4 = 0');
      if (sCols.has('clarity')) conds.push("COALESCE(clarity, 'vivid') <> 'forgotten'");
      const where = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
      const selectCols = ['id'];
      for (const col of ['conv_key', 'speakers', 'topics', 'digest', 'transcript', 'summary', 'text', 'title']) {
        if (sCols.has(col)) selectCols.push(col);
      }
      const sessionRows = db.prepare(`SELECT ${selectCols.join(', ')} FROM v7_sessions${where}`).all();
      for (const row of sessionRows) {
        const bodyParts = [row.title, row.digest, row.summary, row.text]
          .filter(Boolean)
          .map((x) => String(x));
        if (row.transcript) bodyParts.push(String(row.transcript).slice(0, 4000));
        const bodyTok = tokenizeForFts(bodyParts.join(' '));
        const speakerTok = speakerTokensForRow('session', row);
        if (!bodyTok && !speakerTok) continue;
        insertStmt.run(String(row.id), 'session', row.conv_key ? String(row.conv_key) : '', speakerTok, bodyTok);
        indexed += 1;
      }
    }

    setMetaValue(db, 'fts_version', FTS_VERSION);
    setMetaValue(db, 'fts_source_count', String(sourceTotal));
    setMetaValue(db, 'fts_indexed_count', String(indexed));

    db.exec('COMMIT');
    _ftsSyncedAt.set(db, { at: Date.now(), total: indexed, dataVersion: readDataVersion(db) });
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw err;
  }

  return {
    rebuilt: true,
    total: indexed,
    ms: Number((performance.now() - t0).toFixed(2)),
  };
}

/**
 * 增量写入或更新单条 FTS5 文档（先删旧 doc_id 再插入）。
 */
export function upsertFtsDoc(db, { docId, kind, convKey = '', speakerText = '', bodyText = '' } = {}) {
  if (!db || docId == null || !kind) return false;
  ensureFtsTable(db);
  const id = String(docId);

  if (kind === 'episode' && isTrivialEpisodeNoise(bodyText)) {
    db.prepare('DELETE FROM v7_fts WHERE doc_id = ?').run(id);
    return false;
  }

  const bodyTok = tokenizeForFts(bodyText);
  const spSet = new Set();
  if (speakerText) addSpeakerTokens(speakerText, spSet);
  const speakerTok = [...spSet].join(' ');

  db.prepare('DELETE FROM v7_fts WHERE doc_id = ?').run(id);
  if (!bodyTok && !speakerTok) return false;

  db.prepare(
    'INSERT INTO v7_fts(doc_id, kind, conv_key, speaker_tok, body_tok) VALUES (?, ?, ?, ?, ?)',
  ).run(id, String(kind), convKey ? String(convKey) : '', speakerTok, bodyTok);
  return true;
}

/**
 * 从 FTS5 索引中删除指定文档。
 */
export function deleteFtsDoc(db, docId) {
  if (!db || docId == null || !tableExists(db, 'v7_fts')) return false;
  db.prepare('DELETE FROM v7_fts WHERE doc_id = ?').run(String(docId));
  return true;
}

function collectExtraTerms(extraTerms, termSet, outList) {
  if (!Array.isArray(extraTerms)) return;
  for (const raw of extraTerms) {
    const cleaned = cleanTextForTokenization(raw);
    if (!cleaned) continue;
    for (const part of cleaned.split(/\s+/)) {
      if (part.length >= 2 && part.length <= 32 && !termSet.has(part)) {
        termSet.add(part);
        outList.push(part);
      }
    }
    const sub = tokenizeQueryForFts(cleaned);
    for (const tok of sub) {
      if (tok.length >= 2 && !termSet.has(tok)) {
        termSet.add(tok);
        outList.push(tok);
      }
    }
  }
}

/**
 * 执行 SQLite FTS5 BM25 检索，speaker_tok 权重 1.5、body_tok 权重 1.0。
 * 返回按 bm25 降序排列的 [{ id, kind, convKey, bm25, matchedTerms }]。
 */
export function searchFtsBm25(
  db,
  {
    q = '',
    key = null,
    includeNullKey = false,
    kinds = DEFAULT_KINDS,
    limit = 60,
    extraTerms = [],
  } = {},
) {
  if (!db || !tableExists(db, 'v7_fts')) return [];
  const validKinds = Array.isArray(kinds) ? kinds.filter(Boolean) : DEFAULT_KINDS;
  if (!validKinds.length) return [];

  const baseTerms = tokenizeQueryForFts(q);
  const termSet = new Set(baseTerms);
  const terms = [...baseTerms];
  collectExtraTerms(extraTerms, termSet, terms);

  const safeTerms = terms
    .map((t) => t.replace(/[^a-z0-9\u4e00-\u9fff]/g, ''))
    .filter((t) => t.length >= 1)
    .slice(0, 24);
  if (!safeTerms.length) return [];

  const matchExpr = safeTerms.map((t) => `"${t}"`).join(' OR ');
  const lim = Math.max(1, Math.min(200, Number(limit) || 60));

  const kindPlaceholders = validKinds.map(() => '?').join(', ');
  const params = [matchExpr, ...validKinds];
  let scopeClause = '';
  if (key !== null && key !== undefined && key !== '') {
    if (includeNullKey) {
      scopeClause = " AND (conv_key = ? OR conv_key = '')";
      params.push(String(key));
    } else {
      scopeClause = ' AND conv_key = ?';
      params.push(String(key));
    }
  }
  params.push(lim);

  const sql = `
    SELECT
      doc_id AS id,
      kind,
      conv_key AS convKey,
      speaker_tok AS speakerTok,
      body_tok AS bodyTok,
      -bm25(v7_fts, 0, 0, 0, 1.5, 1.0) AS score
    FROM v7_fts
    WHERE v7_fts MATCH ?
      AND kind IN (${kindPlaceholders})${scopeClause}
    ORDER BY score DESC
    LIMIT ?
  `;

  let rows;
  try {
    rows = db.prepare(sql).all(...params);
  } catch {
    return [];
  }

  return rows.map((row) => {
    const docTokens = new Set();
    if (row.speakerTok) {
      for (const tok of row.speakerTok.split(' ')) {
        if (tok) docTokens.add(tok);
      }
    }
    if (row.bodyTok) {
      for (const tok of row.bodyTok.split(' ')) {
        if (tok) docTokens.add(tok);
      }
    }
    const matchedTerms = [];
    for (const t of safeTerms) {
      if (docTokens.has(t)) matchedTerms.push(t);
    }
    return {
      id: String(row.id),
      kind: String(row.kind),
      convKey: row.convKey ? String(row.convKey) : null,
      bm25: Number(row.score) || 0,
      matchedTerms,
    };
  });
}
