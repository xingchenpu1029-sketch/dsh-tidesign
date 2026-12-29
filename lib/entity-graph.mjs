// 潮信 0.8.0 数据驱动实体别名图与 1-Hop 扩散激活
// 仅内置通用称谓/身份别名，所有群成员与高频主体/主题均从数据库自动挖掘，严禁硬编码测试答案词。

import { createHash } from 'node:crypto';
import { getRuntimeConfig } from './runtime-config.mjs';

const ENTITY_CACHE = new WeakMap();

function getBootstrapEntities() {
  const cfg = getRuntimeConfig();
  const base = [
    {
      canonical: cfg.ownerName,
      kind: 'person',
      aliases: cfg.ownerAliases,
    },
    {
      canonical: cfg.personaName,
      kind: 'person',
      aliases: cfg.assistantAliases,
    },
  ];
  for (const extra of cfg.extraEntities || []) {
    base.push(extra);
  }
  return base;
}

const IGNORED_NAMES = new Set([
  '用户', '对方', '群友', '大家', '其他人', '别人', '系统', '日常', '其他',
  '未知', '匿名', 'qq', 'bot', 'ai', 'owner', 'self', 'member', 'other',
]);

const PLATFORM_SPEAKER_NAMES = new Set([
  'b站', 'bilibili', 'qq', '微信', 'wechat', '微博', '抖音', '小红书',
]);

const ALLOWED_RELATIONS = new Set(['derived_from', 'same_event', 'related', 'supersedes']);
const RELATION_WEIGHTS = {
  same_event: 1.0,
  derived_from: 0.85,
  related: 0.70,
  supersedes: 0.65,
};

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

function entityIdFor(canonical) {
  const hash = createHash('sha1').update(String(canonical).toLowerCase()).digest('hex').slice(0, 16);
  return `ent_${hash}`;
}

function stripDecorators(raw) {
  return String(raw || '')
    .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, '')
    .replace(/[☆★♪♫•·~～!！?？,，。、:：;；"'“”‘’<>《》【】\[\]]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isUsableName(name) {
  if (!name) return false;
  const s = String(name).trim();
  if (s.length < 2 || s.length > 24) return false;
  if (/^\d{5,}$/.test(s)) return false;
  if (IGNORED_NAMES.has(s.toLowerCase())) return false;
  return true;
}

/**
 * 解析群名片/说话人名称，拆分括号中的所属或短昵称：
 * - 示例A（所属小王） -> { canonical: '示例A', aliases: ['小王'] }
 * - 示例B（小李的猫） -> { canonical: '示例B', aliases: [] }
 * - 示例C（昵称）     -> { canonical: '示例C', aliases: ['昵称'] }
 */
function parseSpeakerName(rawName) {
  const str = String(rawName || '').trim();
  if (!str) return null;

  const parenMatch = str.match(/^(.+?)[（(]([^）)]+)[）)]\s*$/);
  const rawBase = parenMatch ? parenMatch[1] : str;
  const rawInner = parenMatch ? parenMatch[2] : '';

  const canonical = stripDecorators(rawBase);
  if (!isUsableName(canonical)) return null;

  const aliases = [];
  if (rawInner) {
    const inner = stripDecorators(rawInner);
    if (inner) {
      if (inner.startsWith('所属')) {
        const ownerAlias = stripDecorators(inner.slice(2));
        if (isUsableName(ownerAlias) && ownerAlias.toLowerCase() !== canonical.toLowerCase()) {
          aliases.push(ownerAlias);
        }
      } else if (/^.+的(?:鱼|猫|狗|鼠|兔|小号|大号|bot|机器人|ai)$/i.test(inner)) {
        // 避免将括号内归属人名合并为当前实体的别名
      } else if (
        inner.length >= 1 &&
        inner.length <= 5 &&
        !/[的之很最第一]/.test(inner) &&
        !/^\d+$/.test(inner) &&
        inner.toLowerCase() !== canonical.toLowerCase()
      ) {
        aliases.push(inner);
      }
    }
  }

  return { canonical, aliases };
}

function ensureEntitiesTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS v7_entities (
      id TEXT PRIMARY KEY,
      canonical TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'topic',
      conv_key TEXT,
      aliases TEXT,
      mention_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT,
      meta TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_v7_entities_canon ON v7_entities(canonical);
  `);
}

function buildEntityCache(entities) {
  const aliasEntries = [];
  for (const ent of entities) {
    const seen = new Set();
    const allAliases = [ent.canonical, ...(ent.aliases || [])];
    for (const a of allAliases) {
      const trimmed = String(a || '').trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      aliasEntries.push({
        alias: trimmed,
        aliasLower: lower,
        isAscii: /^[a-z0-9_+#.-]+$/i.test(trimmed),
        entity: ent,
      });
    }
  }
  // 最长别名优先，避免短前缀抢先匹配更长实体名
  aliasEntries.sort((a, b) => {
    if (b.aliasLower.length !== a.aliasLower.length) {
      return b.aliasLower.length - a.aliasLower.length;
    }
    const ka = a.entity.kind === 'person' ? 0 : a.entity.kind === 'subject' ? 1 : 2;
    const kb = b.entity.kind === 'person' ? 0 : b.entity.kind === 'subject' ? 1 : 2;
    if (ka !== kb) return ka - kb;
    return (b.entity.mentionCount || 0) - (a.entity.mentionCount || 0);
  });
  return { entities, aliasEntries, loadedAt: Date.now() };
}

function loadEntityCacheFromDb(db) {
  if (!tableExists(db, 'v7_entities')) return null;
  const rows = db
    .prepare('SELECT id, canonical, kind, conv_key, aliases, mention_count, meta FROM v7_entities')
    .all();
  if (!rows.length) return null;

  const entities = [];
  for (const r of rows) {
    const canonical = String(r.canonical || '').trim();
    if (!canonical) continue;
    const parsedAliases = safeParseJson(r.aliases);
    const aliases = Array.isArray(parsedAliases)
      ? parsedAliases.map((x) => String(x || '').trim()).filter(Boolean)
      : [canonical];
    if (!aliases.some((a) => a.toLowerCase() === canonical.toLowerCase())) {
      aliases.unshift(canonical);
    }
    entities.push({
      id: r.id,
      canonical,
      kind: String(r.kind || 'topic'),
      convKey: r.conv_key || null,
      aliases,
      mentionCount: Number(r.mention_count) || 0,
    });
  }
  const cache = buildEntityCache(entities);
  ENTITY_CACHE.set(db, cache);
  return cache;
}

/**
 * 同步实体别名图：
 * 1. 基于运行时配置加载基础人物称谓与用户自定义实体
 * 2. 自动挖掘 active v7_notes 的 subjects (count >= 2) 与高频 topics (count >= 3)
 * 3. 自动挖掘 v7_episodes 的 meta.speakerName（含群成员名片拆分）
 */
export function syncEntityGraph(db) {
  const t0 = performance.now();
  ensureEntitiesTable(db);

  // Map<canonicalLower, EntityDraft>
  const byCanon = new Map();
  // Map<aliasLower, canonicalLower>
  const aliasToCanon = new Map();

  const registerEntity = ({ canonical, kind, aliases = [], count = 0, convKey = null, source = 'mined' }) => {
    const cleanCanon = String(canonical || '').trim();
    if (!cleanCanon) return null;
    const key = cleanCanon.toLowerCase();

    // 若该名称已注册为某个实体的别名，合并到目标实体
    const existingOwner = aliasToCanon.get(key);
    const targetKey = existingOwner || key;
    let draft = byCanon.get(targetKey);

    if (!draft) {
      draft = {
        canonical: cleanCanon,
        kind,
        aliases: [],
        aliasLowerSet: new Set(),
        mentionCount: 0,
        convKeys: new Map(),
        sources: new Set(),
      };
      byCanon.set(targetKey, draft);
    }

    // 人物实体优先级高于 topic/subject
    if (kind === 'person' && draft.kind !== 'person') {
      draft.kind = 'person';
    } else if (kind === 'subject' && draft.kind === 'topic') {
      draft.kind = 'subject';
    }

    draft.mentionCount += Number(count) || 0;
    draft.sources.add(source);
    if (convKey) {
      draft.convKeys.set(convKey, (draft.convKeys.get(convKey) || 0) + (Number(count) || 1));
    }

    const addAlias = (a) => {
      const s = String(a || '').trim();
      if (!s) return;
      const low = s.toLowerCase();
      if (!draft.aliasLowerSet.has(low)) {
        draft.aliasLowerSet.add(low);
        draft.aliases.push(s);
      }
      if (!aliasToCanon.has(low)) {
        aliasToCanon.set(low, targetKey);
      }
    };

    addAlias(cleanCanon);
    for (const a of aliases) addAlias(a);
    return draft;
  };

  // 1. 内置通用人物关系/身份别名（来自 runtime-config）
  const cfg = getRuntimeConfig();
  for (const b of getBootstrapEntities()) {
    registerEntity({
      canonical: b.canonical,
      kind: b.kind,
      aliases: b.aliases,
      count: 0,
      source: 'bootstrap',
    });
  }

  // 2. 自动挖掘 v7_episodes 的说话人名片（先按频次降序，确保带括号的规范名优先注册）
  if (tableExists(db, 'v7_episodes')) {
    const epRows = db
      .prepare(
        "SELECT speaker, conv_key, meta FROM v7_episodes WHERE sensitive = 0 AND l4 = 0 AND COALESCE(clarity, 'vivid') <> 'forgotten' AND meta IS NOT NULL",
      )
      .all();

    const speakerStats = new Map();
    for (const row of epRows) {
      const meta = safeParseJson(row.meta);
      if (!meta || !meta.speakerName) continue;
      const rawName = String(meta.speakerName).trim();
      if (!rawName) continue;
      const role = String(row.speaker || '').toLowerCase();
      const mapKey = `${role}|${rawName}`;
      let rec = speakerStats.get(mapKey);
      if (!rec) {
        rec = { role, rawName, count: 0, convKeys: new Map() };
        speakerStats.set(mapKey, rec);
      }
      rec.count += 1;
      if (row.conv_key) {
        rec.convKeys.set(row.conv_key, (rec.convKeys.get(row.conv_key) || 0) + 1);
      }
    }

    const sortedSpeakers = [...speakerStats.values()].sort((a, b) => b.count - a.count);
    for (const rec of sortedSpeakers) {
      const parsed = parseSpeakerName(rec.rawName);
      if (!parsed) continue;
      // 平台名（如 B站）不作为人物名片或 owner/self 别名，交由 notes topic 处理
      if (PLATFORM_SPEAKER_NAMES.has(parsed.canonical.toLowerCase())) continue;

      let primaryConvKey = null;
      let bestCkCount = 0;
      for (const [ck, c] of rec.convKeys.entries()) {
        if (c > bestCkCount) {
          bestCkCount = c;
          primaryConvKey = ck;
        }
      }

      if (rec.role === 'owner') {
        registerEntity({
          canonical: cfg.ownerName,
          kind: 'person',
          aliases: [parsed.canonical, ...parsed.aliases],
          count: rec.count,
          convKey: primaryConvKey,
          source: 'episode_speaker',
        });
      } else if (rec.role === 'self') {
        registerEntity({
          canonical: cfg.personaName,
          kind: 'person',
          aliases: [parsed.canonical, ...parsed.aliases],
          count: rec.count,
          convKey: primaryConvKey,
          source: 'episode_speaker',
        });
      } else {
        registerEntity({
          canonical: parsed.canonical,
          kind: 'person',
          aliases: parsed.aliases,
          count: rec.count,
          convKey: primaryConvKey,
          source: 'episode_speaker',
        });
      }
    }
  }

  // 3. 自动挖掘 active v7_notes 的 subjects (count >= 2) 和高频 topics (count >= 3)
  if (tableExists(db, 'v7_notes')) {
    const noteRows = db
      .prepare(
        "SELECT subjects, topics, conv_key FROM v7_notes WHERE status = 'active' AND sensitive = 0 AND l4 = 0 AND COALESCE(clarity, 'vivid') <> 'forgotten'",
      )
      .all();

    const subjCounts = new Map();
    const topicCounts = new Map();

    const bump = (map, raw, convKey) => {
      const clean = stripDecorators(raw);
      if (!isUsableName(clean)) return;
      const low = clean.toLowerCase();
      let entry = map.get(low);
      if (!entry) {
        entry = { label: clean, count: 0, convKey: convKey || null };
        map.set(low, entry);
      }
      entry.count += 1;
    };

    for (const row of noteRows) {
      const subjects = safeParseJson(row.subjects);
      if (Array.isArray(subjects)) {
        for (const s of subjects) bump(subjCounts, s, row.conv_key);
      }
      const topics = safeParseJson(row.topics);
      if (Array.isArray(topics)) {
        for (const t of topics) bump(topicCounts, t, row.conv_key);
      }
    }

    const sortedSubjects = [...subjCounts.values()]
      .filter((x) => x.count >= 2)
      .sort((a, b) => b.count - a.count);
    for (const s of sortedSubjects) {
      registerEntity({
        canonical: s.label,
        kind: 'subject',
        aliases: [s.label],
        count: s.count,
        convKey: s.convKey,
        source: 'note_subject',
      });
    }

    const sortedTopics = [...topicCounts.values()]
      .filter((x) => x.count >= 3)
      .sort((a, b) => b.count - a.count)
      .slice(0, 60);
    for (const t of sortedTopics) {
      registerEntity({
        canonical: t.label,
        kind: 'topic',
        aliases: [t.label],
        count: t.count,
        convKey: t.convKey,
        source: 'note_topic',
      });
    }
  }

  // 4. 持久化至 v7_entities 并刷新内存缓存
  const nowIso = new Date().toISOString();
  const entitiesOut = [];
  const cols = tableColumns(db, 'v7_entities');

  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM v7_entities');
    const insertCols = ['id', 'canonical', 'kind'];
    if (cols.has('conv_key')) insertCols.push('conv_key');
    if (cols.has('aliases')) insertCols.push('aliases');
    if (cols.has('mention_count')) insertCols.push('mention_count');
    if (cols.has('updated_at')) insertCols.push('updated_at');
    if (cols.has('meta')) insertCols.push('meta');

    const placeholders = insertCols.map(() => '?').join(', ');
    const insertStmt = db.prepare(
      `INSERT OR REPLACE INTO v7_entities(${insertCols.join(', ')}) VALUES (${placeholders})`,
    );

    for (const draft of byCanon.values()) {
      const id = entityIdFor(draft.canonical);
      let primaryConvKey = null;
      if (draft.convKeys.size === 1) {
        primaryConvKey = [...draft.convKeys.keys()][0];
      }
      const metaJson = JSON.stringify({ sources: [...draft.sources] });

      const vals = [id, draft.canonical, draft.kind];
      if (cols.has('conv_key')) vals.push(primaryConvKey);
      if (cols.has('aliases')) vals.push(JSON.stringify(draft.aliases));
      if (cols.has('mention_count')) vals.push(draft.mentionCount);
      if (cols.has('updated_at')) vals.push(nowIso);
      if (cols.has('meta')) vals.push(metaJson);

      insertStmt.run(...vals);
      entitiesOut.push({
        id,
        canonical: draft.canonical,
        kind: draft.kind,
        convKey: primaryConvKey,
        aliases: draft.aliases,
        mentionCount: draft.mentionCount,
      });
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }

  ENTITY_CACHE.set(db, buildEntityCache(entitiesOut));

  let persons = 0;
  let subjects = 0;
  let topics = 0;
  for (const e of entitiesOut) {
    if (e.kind === 'person') persons += 1;
    else if (e.kind === 'subject') subjects += 1;
    else topics += 1;
  }

  return {
    total: entitiesOut.length,
    persons,
    subjects,
    topics,
    ms: Number((performance.now() - t0).toFixed(2)),
  };
}

function getOrLoadEntityCache(db) {
  let cache = ENTITY_CACHE.get(db);
  if (cache) return cache;
  cache = loadEntityCacheFromDb(db);
  if (cache) return cache;
  syncEntityGraph(db);
  return ENTITY_CACHE.get(db) || buildEntityCache([]);
}

function isWordBoundaryChar(ch) {
  if (!ch) return true;
  return !/[a-z0-9]/i.test(ch);
}

function isOneCharBoundaryOk(str, start, end) {
  const prev = start > 0 ? str[start - 1] : '';
  const next = end < str.length ? str[end] : '';
  const cjk = /[\u4e00-\u9fff]/;
  const softParticles = /^[的了呢吧啊呀哦嘛么是在有和跟与说问叫喊]$/;
  const prevOk = !prev || !cjk.test(prev) || softParticles.test(prev);
  const nextOk = !next || !cjk.test(next) || softParticles.test(next);
  return prevOk && nextOk;
}

/**
 * 从查询中识别已建图实体，并返回：
 * - entities: [{ canonical, kind, aliases, matchedAlias }]
 * - expansionAliases: 最多 4 个高精度扩展别名（由实体别名表自动展开）
 */
export function extractQueryEntities(db, query) {
  const qStr = String(query || '').trim();
  if (!db || !qStr) return { entities: [], expansionAliases: [] };

  const cache = getOrLoadEntityCache(db);
  if (!cache.aliasEntries.length) return { entities: [], expansionAliases: [] };

  const qLower = qStr.toLowerCase();
  const consumed = new Uint8Array(qLower.length);
  const matchedByCanon = new Map();
  const matches = [];

  for (const item of cache.aliasEntries) {
    const al = item.aliasLower;
    if (!al) continue;
    let from = 0;
    while (from <= qLower.length - al.length) {
      const idx = qLower.indexOf(al, from);
      if (idx === -1) break;
      const end = idx + al.length;
      from = idx + 1;

      // 检查是否已被更长别名覆盖
      let overlaps = false;
      for (let p = idx; p < end; p += 1) {
        if (consumed[p]) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;

      if (item.isAscii) {
        const prev = idx > 0 ? qLower[idx - 1] : '';
        const next = end < qLower.length ? qLower[end] : '';
        if (!isWordBoundaryChar(prev) || !isWordBoundaryChar(next)) continue;
      } else if (al.length === 1) {
        if (!isOneCharBoundaryOk(qLower, idx, end)) continue;
      }

      for (let p = idx; p < end; p += 1) consumed[p] = 1;

      const canonKey = item.entity.canonical.toLowerCase();
      if (!matchedByCanon.has(canonKey)) {
        const entry = {
          canonical: item.entity.canonical,
          kind: item.entity.kind,
          aliases: [...item.entity.aliases],
          matchedAlias: item.alias,
          _pos: idx,
        };
        matchedByCanon.set(canonKey, entry);
        matches.push(entry);
      }
      break;
    }
  }

  // 人物实体优先，同类型按出现位置排序
  const kindRank = (k) => (k === 'person' ? 0 : k === 'subject' ? 1 : 2);
  matches.sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a._pos - b._pos);

  const entities = matches.map(({ canonical, kind, aliases, matchedAlias }) => ({
    canonical,
    kind,
    aliases,
    matchedAlias,
  }));

  // 计算最多 4 个高精度扩展别名
  const expansionAliases = [];
  const expSeen = new Set();
  const pushExp = (alias) => {
    if (expansionAliases.length >= 4) return;
    const s = String(alias || '').trim();
    if (!s || s.length < 2) return;
    const low = s.toLowerCase();
    if (expSeen.has(low)) return;
    expSeen.add(low);
    expansionAliases.push(s);
  };

  const perEntityLimit = entities.length <= 1 ? 4 : 2;
  for (const ent of entities) {
    if (expansionAliases.length >= 4) break;
    const matchedLow = ent.matchedAlias.toLowerCase();
    const otherHighPrec = ent.aliases.filter(
      (a) => a.length >= 2 && a.toLowerCase() !== matchedLow,
    );

    let added = 0;
    if (otherHighPrec.length > 0) {
      // 优先扩展 canonical 与其他高精度核心别名
      const ordered =
        matchedLow === ent.canonical.toLowerCase()
          ? [ent.canonical, ...otherHighPrec]
          : [
              ent.canonical,
              ...otherHighPrec.filter((a) => a.toLowerCase() !== ent.canonical.toLowerCase()),
            ];
      for (const a of ordered) {
        if (added >= perEntityLimit || expansionAliases.length >= 4) break;
        const before = expansionAliases.length;
        pushExp(a);
        if (expansionAliases.length > before) added += 1;
      }
    } else {
      // 无其他别名时保留实体自身
      pushExp(ent.canonical);
    }
  }

  return { entities, expansionAliases };
}

function normalizeScopeKey(key) {
  if (key === null || key === undefined || key === '') return null;
  return String(key);
}

function matchesScope(rowConvKey, targetKey, includeNullKey) {
  if (targetKey === null) return true;
  const rk = normalizeScopeKey(rowConvKey);
  if (rk === targetKey) return true;
  if (includeNullKey && rk === null) return true;
  return false;
}

function resolveCandidateMetadata(db, candidateIds, targetKey, includeNullKey) {
  const resolved = new Map();
  if (!candidateIds.length) return resolved;

  const placeholders = candidateIds.map(() => '?').join(', ');

  // 1. v7_notes (active, sensitive=0, l4=0, not forgotten)
  if (tableExists(db, 'v7_notes')) {
    const rows = db
      .prepare(
        `SELECT id, conv_key FROM v7_notes
         WHERE id IN (${placeholders})
           AND status = 'active'
           AND sensitive = 0
           AND l4 = 0
           AND COALESCE(clarity, 'vivid') <> 'forgotten'`,
      )
      .all(...candidateIds);
    for (const r of rows) {
      if (matchesScope(r.conv_key, targetKey, includeNullKey)) {
        resolved.set(String(r.id), { kind: 'note', convKey: normalizeScopeKey(r.conv_key) });
      }
    }
  }

  // 2. v7_episodes (sensitive=0, l4=0, not forgotten)
  const remainingAfterNotes = candidateIds.filter((id) => !resolved.has(id));
  if (remainingAfterNotes.length && tableExists(db, 'v7_episodes')) {
    const ph = remainingAfterNotes.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT id, conv_key FROM v7_episodes
         WHERE id IN (${ph})
           AND sensitive = 0
           AND l4 = 0
           AND COALESCE(clarity, 'vivid') <> 'forgotten'`,
      )
      .all(...remainingAfterNotes);
    for (const r of rows) {
      if (matchesScope(r.conv_key, targetKey, includeNullKey)) {
        resolved.set(String(r.id), { kind: 'episode', convKey: normalizeScopeKey(r.conv_key) });
      }
    }
  }

  // 3. v7_threads (open, sensitive=0, l4=0, not forgotten)
  const remainingAfterEp = remainingAfterNotes.filter((id) => !resolved.has(id));
  if (remainingAfterEp.length && tableExists(db, 'v7_threads')) {
    const ph = remainingAfterEp.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT id, conv_key FROM v7_threads
         WHERE id IN (${ph})
           AND status = 'open'
           AND sensitive = 0
           AND l4 = 0
           AND COALESCE(clarity, 'vivid') <> 'forgotten'`,
      )
      .all(...remainingAfterEp);
    for (const r of rows) {
      if (matchesScope(r.conv_key, targetKey, includeNullKey)) {
        resolved.set(String(r.id), { kind: 'thread', convKey: normalizeScopeKey(r.conv_key) });
      }
    }
  }

  // 4. v7_chunks (if exists)
  const remainingAfterThreads = remainingAfterEp.filter((id) => !resolved.has(id));
  if (remainingAfterThreads.length && tableExists(db, 'v7_chunks') && tableExists(db, 'v7_notes')) {
    const ph = remainingAfterThreads.map(() => '?').join(', ');
    const cCols = tableColumns(db, 'v7_chunks');
    const keyExpr = cCols.has('conv_key') ? 'COALESCE(c.conv_key, n.conv_key)' : 'n.conv_key';
    const rows = db
      .prepare(
        `SELECT c.id, ${keyExpr} AS conv_key
         FROM v7_chunks c
         JOIN v7_notes n ON n.id = c.note_id
         WHERE c.id IN (${ph})
           AND n.status = 'active'
           AND n.sensitive = 0
           AND n.l4 = 0
           AND COALESCE(n.clarity, 'vivid') <> 'forgotten'`,
      )
      .all(...remainingAfterThreads);
    for (const r of rows) {
      if (matchesScope(r.conv_key, targetKey, includeNullKey)) {
        resolved.set(String(r.id), { kind: 'chunk', convKey: normalizeScopeKey(r.conv_key) });
      }
    }
  }

  // 5. v7_sessions (if exists)
  const remainingAfterChunks = remainingAfterThreads.filter((id) => !resolved.has(id));
  if (remainingAfterChunks.length && tableExists(db, 'v7_sessions')) {
    const ph = remainingAfterChunks.map(() => '?').join(', ');
    const sCols = tableColumns(db, 'v7_sessions');
    const conds = [`id IN (${ph})`];
    if (sCols.has('status')) conds.push("status = 'active'");
    if (sCols.has('sensitive')) conds.push('sensitive = 0');
    if (sCols.has('l4')) conds.push('l4 = 0');
    if (sCols.has('clarity')) conds.push("COALESCE(clarity, 'vivid') <> 'forgotten'");
    const rows = db
      .prepare(`SELECT id, ${sCols.has('conv_key') ? 'conv_key' : 'NULL AS conv_key'} FROM v7_sessions WHERE ${conds.join(' AND ')}`)
      .all(...remainingAfterChunks);
    for (const r of rows) {
      if (matchesScope(r.conv_key, targetKey, includeNullKey)) {
        resolved.set(String(r.id), { kind: 'session', convKey: normalizeScopeKey(r.conv_key) });
      }
    }
  }

  return resolved;
}

/**
 * 基于 v7_links 的 1-Hop 扩散激活：
 * 对前 8 个种子查询 derived_from / same_event / related / supersedes 双向邻居，
 * 严格过滤 sensitive=0、l4=0、非 forgotten 以及 conv_key 作用域。
 * 返回 [{ id, kind, linkScore, relation, viaId }] 按 linkScore 降序排列。
 */
export function spreadActivation1Hop(
  db,
  seedItems,
  { key = null, includeNullKey = false, maxExpand = 12 } = {},
) {
  if (!db || !Array.isArray(seedItems) || !seedItems.length || !tableExists(db, 'v7_links')) {
    return [];
  }

  const topSeeds = [];
  const seedMap = new Map();
  for (let i = 0; i < seedItems.length && topSeeds.length < 8; i += 1) {
    const item = seedItems[i];
    const id =
      typeof item === 'string'
        ? item
        : item?.id ?? item?.target_id ?? item?.row?.id ?? null;
    if (!id) continue;
    const sid = String(id);
    if (seedMap.has(sid)) continue;
    const rawScore = Number(item?.score ?? item?.rrfScore ?? item?.bm25 ?? item?.vecScore);
    const score = Number.isFinite(rawScore) && rawScore > 0 ? rawScore : 1 / (1 + i * 0.15);
    const seed = { id: sid, score };
    seedMap.set(sid, seed);
    topSeeds.push(seed);
  }
  if (!topSeeds.length) return [];

  let maxSeedScore = 0;
  for (const s of topSeeds) {
    if (s.score > maxSeedScore) maxSeedScore = s.score;
  }
  if (!(maxSeedScore > 0)) maxSeedScore = 1;

  const seedIds = topSeeds.map((s) => s.id);
  const ph = seedIds.map(() => '?').join(', ');
  const linkRows = db
    .prepare(
      `SELECT from_id, to_id, relation, weight
       FROM v7_links
       WHERE relation IN ('derived_from', 'same_event', 'related', 'supersedes')
         AND (from_id IN (${ph}) OR to_id IN (${ph}))`,
    )
    .all(...seedIds, ...seedIds);

  if (!linkRows.length) return [];

  // Map<neighborId, { bestScore, totalExtra, relation, viaId }>
  const candidateScores = new Map();

  for (const link of linkRows) {
    const rel = String(link.relation || '');
    if (!ALLOWED_RELATIONS.has(rel)) continue;
    const fromId = String(link.from_id);
    const toId = String(link.to_id);
    const relWeight = RELATION_WEIGHTS[rel] ?? 0.6;
    const edgeWeight = Math.max(0.1, Math.min(1.5, Number(link.weight) || 0.5));

    const fromSeed = seedMap.get(fromId);
    const toSeed = seedMap.get(toId);

    const recordHop = (neighborId, viaSeed) => {
      if (seedMap.has(neighborId)) return;
      const seedNorm = viaSeed.score / maxSeedScore;
      const hopScore = relWeight * edgeWeight * seedNorm;
      const existing = candidateScores.get(neighborId);
      if (!existing) {
        candidateScores.set(neighborId, {
          bestScore: hopScore,
          extra: 0,
          relation: rel,
          viaId: viaSeed.id,
        });
      } else if (hopScore > existing.bestScore) {
        existing.extra += existing.bestScore * 0.2;
        existing.bestScore = hopScore;
        existing.relation = rel;
        existing.viaId = viaSeed.id;
      } else {
        existing.extra += hopScore * 0.2;
      }
    };

    if (fromSeed && !toSeed) recordHop(toId, fromSeed);
    else if (toSeed && !fromSeed) recordHop(fromId, toSeed);
  }

  if (!candidateScores.size) return [];

  const targetKey = normalizeScopeKey(key);
  const candidateIds = [...candidateScores.keys()];
  const validMeta = resolveCandidateMetadata(db, candidateIds, targetKey, Boolean(includeNullKey));

  const out = [];
  for (const [id, agg] of candidateScores.entries()) {
    const meta = validMeta.get(id);
    if (!meta) continue;
    const linkScore = Number((agg.bestScore + Math.min(0.35, agg.extra)).toFixed(4));
    out.push({
      id,
      kind: meta.kind,
      linkScore,
      relation: agg.relation,
      viaId: agg.viaId,
    });
  }

  out.sort((a, b) => b.linkScore - a.linkScore);
  const cap = Math.max(1, Number(maxExpand) || 12);
  return out.slice(0, cap);
}
