// runtime-config.mjs —— 潮信开源版统一跨平台配置中心
// 优先级：环境变量 (TIDESIGN_*) > <TIDESIGN_HOME>/tidesign.config.json > 零依赖开箱默认值
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CACHE_TTL_MS = 15_000;
let _cache = null;
let _cacheAt = 0;
let _cacheHome = '';

function splitList(raw, fallback = []) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((s) => String(s || '').trim()).filter(Boolean))];
  }
  if (typeof raw === 'string' && raw.trim()) {
    return [...new Set(raw.split(/[,，|]/).map((s) => s.trim()).filter(Boolean))];
  }
  return [...fallback];
}

export function resolveTidesignHome() {
  const fromEnv = String(process.env.TIDESIGN_HOME || process.env.MG_HOME || '').trim();
  if (fromEnv) return path.resolve(fromEnv);
  const home = process.env.USERPROFILE || os.homedir();
  return path.join(home, '.dsh', 'memory-galaxy');
}

export function resolveDbPath() {
  const explicit = String(process.env.TIDESIGN_DB || process.env.NEXT_DB || '').trim();
  if (explicit) return path.resolve(explicit);
  return path.join(resolveTidesignHome(), 'tidesign-next.sqlite');
}

export function resolveConfigFilePath() {
  const explicit = String(process.env.TIDESIGN_CONFIG || '').trim();
  if (explicit) return path.resolve(explicit);
  return path.join(resolveTidesignHome(), 'tidesign.config.json');
}

function readUserConfigFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function getRuntimeConfig({ fresh = false } = {}) {
  const home = resolveTidesignHome();
  const now = Date.now();
  if (!fresh && _cache && _cacheHome === home && now - _cacheAt < CACHE_TTL_MS) {
    return _cache;
  }
  const configPath = resolveConfigFilePath();
  const fileCfg = readUserConfigFile(configPath);

  const personaName = String(
    process.env.TIDESIGN_PERSONA_NAME
    || fileCfg?.persona?.name
    || '助手',
  ).trim() || '助手';

  const ownerName = String(
    process.env.TIDESIGN_OWNER_NAME
    || fileCfg?.owner?.name
    || '用户',
  ).trim() || '用户';

  const ownerPronounName = String(
    process.env.TIDESIGN_OWNER_PRONOUN
    || fileCfg?.owner?.pronounName
    || ownerName,
  ).trim() || ownerName;

  const ownerAliases = splitList(
    process.env.TIDESIGN_OWNER_ALIASES ?? fileCfg?.owner?.aliases,
    [ownerName, ownerPronounName, '用户', '主人', '管理员'],
  );
  if (!ownerAliases.includes(ownerPronounName)) ownerAliases.unshift(ownerPronounName);
  if (!ownerAliases.includes(ownerName)) ownerAliases.unshift(ownerName);

  const assistantAliases = splitList(
    process.env.TIDESIGN_ASSISTANT_ALIASES ?? fileCfg?.persona?.aliases,
    [personaName, '助手', 'AI', '潮信'],
  );
  if (!assistantAliases.includes(personaName)) assistantAliases.unshift(personaName);

  const extraEntities = Array.isArray(fileCfg?.extraEntities)
    ? fileCfg.extraEntities
      .filter((e) => e && typeof e.canonical === 'string' && e.canonical.trim())
      .map((e) => ({
        canonical: e.canonical.trim(),
        kind: String(e.kind || 'person').trim() || 'person',
        aliases: splitList(e.aliases, [e.canonical.trim()]),
      }))
    : [];

  const defaultKey = String(
    process.env.TIDESIGN_DEFAULT_KEY
    || fileCfg?.defaultKey
    || 'private:default',
  ).trim() || 'private:default';

  const heartTitle = String(
    process.env.TIDESIGN_HEART_TITLE
    || fileCfg?.persona?.heartTitle
    || `${personaName} · 记忆内核`,
  ).trim();

  const personaCores = Array.isArray(fileCfg?.persona?.cores)
    ? fileCfg.persona.cores
      .filter((c) => c && typeof c.text === 'string' && c.text.trim())
      .map((c) => ({ text: c.text.trim(), layer: String(c.layer || '').trim() || '核心层' }))
    : null;

  const embedUrl = String(
    process.env.TIDESIGN_EMBED_URL
    || fileCfg?.embedding?.url
    || '',
  ).trim().replace(/\/+$/, '');

  const embedModel = String(
    process.env.TIDESIGN_EMBED_MODEL
    || process.env.MG_EMBED_MODEL
    || fileCfg?.embedding?.model
    || 'bge-m3',
  ).trim();

  const embedToken = String(
    process.env.TIDESIGN_EMBED_TOKEN
    || process.env.TIDESIGN_EMBED_KEY
    || fileCfg?.embedding?.token
    || '',
  ).trim();

  const rerankUrl = String(
    process.env.TIDESIGN_RERANK_URL
    || fileCfg?.reranker?.url
    || '',
  ).trim().replace(/\/+$/, '');

  const rerankToken = String(
    process.env.TIDESIGN_RERANK_TOKEN
    || fileCfg?.reranker?.token
    || '',
  ).trim();

  const rerankModel = String(
    process.env.TIDESIGN_RERANK_MODEL
    || fileCfg?.reranker?.model
    || 'mmarco-mMiniLMv2-L12-H384-v1',
  ).trim();

  const rerankRuntimeDir = String(
    process.env.TIDESIGN_RERANK_DIR
    || fileCfg?.reranker?.runtimeDir
    || '',
  ).trim();

  const vectorJsonlPath = String(
    process.env.TIDESIGN_VECTOR_JSONL
    || fileCfg?.sync?.vectorJsonlPath
    || '',
  ).trim();

  _cache = {
    home,
    dbPath: resolveDbPath(),
    configPath,
    defaultKey,
    personaName,
    ownerName,
    ownerPronounName,
    ownerAliases,
    assistantAliases,
    extraEntities,
    heartTitle,
    personaCores,
    embedding: { url: embedUrl, model: embedModel, token: embedToken },
    reranker: { url: rerankUrl, token: rerankToken, model: rerankModel, runtimeDir: rerankRuntimeDir },
    sync: { vectorJsonlPath },
  };
  _cacheAt = now;
  _cacheHome = home;
  return _cache;
}

export function publicRuntimeSummary() {
  const c = getRuntimeConfig();
  return {
    home: c.home,
    dbFile: path.basename(c.dbPath),
    defaultKey: c.defaultKey,
    personaName: c.personaName,
    ownerName: c.ownerName,
    embeddingModel: c.embedding.model,
    embeddingConfigured: Boolean(c.embedding.url),
    rerankerModel: c.reranker.model,
    rerankerConfigured: Boolean(c.reranker.url || c.reranker.runtimeDir),
    syncJsonlConfigured: Boolean(c.sync.vectorJsonlPath),
  };
}
