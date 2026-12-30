// 潮信 0.9.2 插件主入口：本地认知记忆与离线做梦整理引擎
// 提供 /tidesign/* 与 /memory-galaxy/* HTTP 路由、3D 星图与五页前端；支持 FTS5 + 常驻向量矩阵 + 可选本地 CPU 交叉精排 + 离线做梦整理。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openV7, v7Stats } from './store.mjs';
import { writeNativeEpisode } from './native.mjs';
import { writeAgentMemory, resolveAgentThread } from './selfwrite.mjs';
import { upsertFtsDoc } from './fts-index.mjs';
import { isL4Text, isSensitiveText } from './privacy-l4.mjs';
import { getUpdateStatus, checkForUpdate, saveUpdateConfig, applySafeUpdate } from './updater.mjs';
import { embedOne } from './embed.mjs';
import { prewarmSearchCaches, searchHybrid } from './search.mjs';
import { runWithBudget } from './stage-budget.mjs';
import { embedEpisode, embedActiveNotes, embedOpenThreads, embedMissingEpisodes, embedMissingChunks, embedMissingSessions } from './vectors.mjs';
import { recallNext, buildBootNext, logRecallNext, searchNotesKeyword, searchThreadsNext, getEpisodeContext } from './retrieve.mjs';
import { restoreForgottenRecords, autoPinCoreNotes } from './decay.mjs';
import { shouldRunDream, runDreamConsolidation, getDreamStatus } from './dreamer.mjs';
import { syncVectorMemory, ingestLiveEpisode } from './live.mjs';
import { probeReranker, ensureRerankerRunning } from './rerank-client.mjs';
import { runAutomatonTick, auditLeakedL4, buildL4Centroids, buildAssociativeLinks } from './automaton.mjs';
import { uiHealth, uiStats, uiSearch, uiRecent, uiInjectCompat, uiInjections, uiFeedbackSummary, uiRecordFeedback, uiStatus, uiArch, uiConfigLoad, uiConfigSave, uiDiagnostic, uiGraph, uiEvidence } from './compat.mjs';
import { getRuntimeConfig, publicRuntimeSummary, resolveDbPath } from './runtime-config.mjs';

export const name = 'dsh-tidesign';
export const inject = ['webServer'];
export const TIDESIGN_VERSION = '0.9.2';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSET_DIR = path.join(HERE, '..', 'assets');
const DB = resolveDbPath();
const TEST_MODE = process.env.NEXT_TEST_MODE === '1';
const PREFIXES = ['/tidesign', '/memory-galaxy'];

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function readBody(req, max = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0;
    const c = [];
    req.on('data', (x) => {
      n += x.length;
      if (n > max) { reject(Object.assign(new Error('body too large'), { statusCode: 413 })); req.destroy(); }
      else c.push(x);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(c).toString('utf8') || '{}')); }
      catch { reject(Object.assign(new Error('invalid json'), { statusCode: 400 })); }
    });
    req.on('error', reject);
  });
}

function isLoopback(req) {
  const a = String(req.socket?.remoteAddress || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}
function isAllowedHost(req) {
  const h = String(req.headers?.host || '').toLowerCase();
  return !h || /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(h);
}
function isSafeWrite(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return true;
  if (!/^application\/json\b/i.test(String(req.headers?.['content-type'] || ''))) return false;
  const o = String(req.headers?.origin || '');
  return !o || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(o);
}

const WRITE_EMBED_BUDGET_MS = Number(process.env.NEXT_WRITE_EMBED_BUDGET_MS || 2800);
let embProbe = { at: 0, up: false, lastMs: null };
let rerankProbe = { at: 0, up: false, lastMs: null, model: 'mmarco-mMiniLMv2-L12-H384-v1', provider: 'CPUExecutionProvider' };

async function probeEmbedding() {
  const now = Date.now();
  if (now - embProbe.at < 15000) return embProbe;
  const t0 = Date.now();
  try {
    const v = await runWithBudget(() => embedOne('embedding health probe', { timeout: 5000 }), 1500);
    embProbe = { at: now, up: !!(v && !v.timedOut && !v.error && v.value), lastMs: Date.now() - t0 };
  } catch {
    embProbe = { at: now, up: false, lastMs: null };
  }
  return embProbe;
}

async function probeRerankCached() {
  const now = Date.now();
  if (now - rerankProbe.at < 15000) return rerankProbe;
  try {
    const r = await probeReranker({ timeout: 2500 });
    rerankProbe = { at: now, up: Boolean(r?.up), lastMs: r?.lastMs ?? null, model: r?.model || 'mmarco-mMiniLMv2-L12-H384-v1', provider: r?.provider || 'CPUExecutionProvider' };
  } catch {
    rerankProbe = { at: now, up: false, lastMs: null, model: 'mmarco-mMiniLMv2-L12-H384-v1', provider: 'CPUExecutionProvider' };
  }
  return rerankProbe;
}

async function embedOneShort(text) {
  const r = await runWithBudget(() => embedOne(text, { timeout: Math.min(5000, WRITE_EMBED_BUDGET_MS) }), WRITE_EMBED_BUDGET_MS);
  if (r.timedOut) throw new Error('write_embedding_timeout');
  if (r.error) throw r.error;
  return r.value;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
};

const STATIC_BUF_CACHE = new Map();
function readStaticCached(absPath) {
  const st = fs.statSync(absPath);
  const c = STATIC_BUF_CACHE.get(absPath);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.buf;
  const buf = fs.readFileSync(absPath);
  STATIC_BUF_CACHE.set(absPath, { mtimeMs: st.mtimeMs, size: st.size, buf });
  return buf;
}

export function apply(ctx) {
  let db = null;
  let prewarmState = null;
  let automatonState = null;
  let dreamBusy = false;
  let dreamState = null;

  function getDb() {
    if (db) return db;
    if (path.basename(DB).toLowerCase() === 'mem.sqlite') {
      throw new Error('refuse to open legacy mem.sqlite; new engine uses tidesign-next.sqlite');
    }
    db = openV7(DB);
    return db;
  }

  try {
    ctx.effect(() => () => { try { db?.close(); } catch { /* ignore */ } db = null; });
  } catch { /* ignore */ }

  function route(suffix, handler, { prefixes = PREFIXES, raw = false } = {}) {
    for (const prefix of prefixes) {
      try {
        ctx.effect(() => {
          const dispose = ctx.webServer.register({
            kind: 'http',
            path: `${prefix}/${suffix}`,
            handler: async (req, res) => {
              if (!isLoopback(req)) return json(res, 403, { ok: false, error: 'only loopback' });
              if (!isAllowedHost(req)) return json(res, 403, { ok: false, error: 'bad host' });
              if (!isSafeWrite(req)) return json(res, 403, { ok: false, error: 'use application/json same-origin' });
              try {
                await handler(req, res);
              } catch (e) {
                try {
                  if (raw) {
                    res.writeHead(e?.statusCode || 500, { 'content-type': 'text/plain; charset=utf-8' });
                    res.end('error');
                  } else {
                    json(res, e?.statusCode || 500, { ok: false, engine: 'next', error: String(e?.message || e).slice(0, 240) });
                  }
                } catch { /* ignore */ }
              }
            },
          });
          return () => { try { dispose(); } catch { /* ignore */ } };
        }, `dsh-tidesign: ${prefix}/${suffix}`);
      } catch (e) {
        console.warn('[tidesign] route register failed ' + prefix + '/' + suffix + ': ' + String(e?.message || e).slice(0, 140));
      }
    }
  }

  // 静态主题资产
  function registerAssets() {
    const walk = (dir, rel = '') => {
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of ents) {
        const p = path.join(dir, ent.name);
        const r = rel ? rel + '/' + ent.name : ent.name;
        if (ent.isDirectory()) walk(p, r);
        else {
          const mime = MIME[path.extname(ent.name).toLowerCase()] || 'application/octet-stream';
          for (const suffix of [`static/${r}`, `static/${ent.name}`]) {
            route(suffix, async (req, res) => {
              const buf = readStaticCached(p);
              res.writeHead(200, { 'content-type': mime, 'cache-control': 'public, max-age=3600' });
              res.end(buf);
            }, { raw: true });
          }
        }
      }
    };
    walk(ASSET_DIR);
  }
  registerAssets();

  for (const file of ['vector.html', 'three.module.js']) {
    route('static/' + file, async (req, res) => {
      const abs = path.join(HERE, 'static', file);
      const buf = readStaticCached(abs);
      const mime = file.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/javascript; charset=utf-8';
      res.writeHead(200, { 'content-type': mime, 'cache-control': 'public, max-age=300' });
      res.end(buf);
    }, { raw: true });
  }

  // ===== 原潮信 UI / 桥接兼容接口 =====
  route('api/health', async (req, res) => json(res, 200, uiHealth(getDb())));
  route('api/stats', async (req, res) => json(res, 200, uiStats(getDb())));
  route('api/search', async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const body = req.method === 'POST' ? await readBody(req) : {};
    const q = String(body.q ?? body.query ?? u.searchParams.get('q') ?? '');
    const limit = Math.min(60, Math.max(1, Number(body.limit ?? body.topK ?? u.searchParams.get('limit')) || 20));
    const key = body.key ?? u.searchParams.get('key') ?? null;
    return json(res, 200, await uiSearch(getDb(), { q, limit, key }));
  });
  route('api/recent', async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    return json(res, 200, uiRecent(getDb(), { limit: Number(u.searchParams.get('limit') || 20) }));
  });
  route('api/evidence', async (req, res) => {
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'use GET' });
    const u = new URL(req.url, 'http://127.0.0.1');
    const raw = u.searchParams.get('ids') || u.searchParams.get('id') || '';
    const ids = raw.split(',').map((s) => s.trim()).filter(Boolean);
    if (ids.length > 100) return json(res, 400, { ok: false, error: 'too many ids (max 100)' });
    return json(res, 200, uiEvidence(getDb(), { ids }));
  });
  route('api/injections', async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const out = uiInjections(getDb(), { limit: Number(u.searchParams.get('limit') || 50), id: u.searchParams.get('id') || null });
    return json(res, out.ok ? 200 : 404, out);
  });
  route('api/inject', async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const out = await uiInjectCompat(getDb(), {
      q: u.searchParams.get('q') || '',
      key: u.searchParams.get('key') || null,
      context: u.searchParams.get('context') || '',
      excludeRecentSec: Number(u.searchParams.get('excludeRecentSec') || 0),
      wake: u.searchParams.get('wake') || '',
      mode: u.searchParams.get('mode') || '',
    });
    return json(res, 200, out);
  });
  route('api/write', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
    const body = await readBody(req);
    const d = getDb();
    const text = String(body.text || body.content || body.message || '').trim();
    if (!text) return json(res, 400, { ok: false, error: 'text required' });
    const key = String(body.key || body.conv_key || getRuntimeConfig().defaultKey);
    const speaker = body.speaker || (body.role === 'owner' || body.from === 'owner' ? 'owner' : (body.role === 'self' || body.from === 'self' ? 'self' : 'member'));
    const out = await ingestLiveEpisode(d, {
      id: body.id || '',
      key,
      speaker,
      speakerName: body.speakerName || '',
      text,
      source: String(body.source || 'web_write').slice(0, 40),
      platform: body.platform || 'web',
      at: body.at || body.createdAt || new Date().toISOString(),
      sensitive: body.sensitive ? 1 : 0,
      l4: body.l4 ? 1 : 0,
    }, { embedFn: embedOneShort });
    return json(res, 200, { ...out, key, queued: 0, jobs: [], engine: 'next' });
  });
  route('api/feedback', async (req, res) => {
    if (req.method === 'GET') return json(res, 200, { ok: true, ...uiFeedbackSummary(getDb()) });
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
    const body = await readBody(req, 64 * 1024);
    return json(res, 200, uiRecordFeedback(getDb(), body));
  });
  route('api/status', async (req, res) => {
    const [p, rr] = await Promise.all([probeEmbedding(), probeRerankCached()]);
    const s = uiStatus(getDb(), { reranker: rr, prewarm: prewarmState, automaton: automatonState });
    s.embedding = { up: p.up, lastMs: p.lastMs, downUntil: p.up ? null : Date.now() + 15000, model: 'bge-m3', probed: true };
    return json(res, 200, s);
  });
  route('api/arch', async (req, res) => json(res, 200, uiArch()));
  route('api/config', async (req, res) => {
    const d = getDb();
    if (req.method === 'POST') {
      const body = await readBody(req);
      const config = uiConfigSave(d, body || {});
      return json(res, 200, { ok: true, config });
    }
    return json(res, 200, { ok: true, config: uiConfigLoad(d), runtime: publicRuntimeSummary() });
  });
  route('api/config/runtime', async (req, res) => json(res, 200, { ok: true, runtime: publicRuntimeSummary() }));
  route('api/sync', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
    const body = await readBody(req);
    const out = await syncVectorMemory(getDb(), { embed: body.embed !== false });
    return json(res, 200, out);
  });
  route('api/maintenance', async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET') {
      if (u.searchParams.get('dry') !== '1') return json(res, 405, { ok: false, error: 'GET only dry=1; use POST to run maintenance' });
      const dream = await runDreamConsolidation(getDb(), { trigger: 'ui_dry', dryRun: true, embedFn: null });
      return json(res, 200, { ok: true, skipped: false, dryRun: true, mode: dream.mode, ageHours: dream.ageHours, decay: dream.decay, dream });
    }
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST (or GET dry=1)' });
    const dryRun = u.searchParams.get('dry') === '1';
    const force = u.searchParams.get('force') === '1';
    if (dryRun) {
      const dream = await runDreamConsolidation(getDb(), { trigger: 'ui_dry', dryRun: true, embedFn: null });
      return json(res, 200, { ok: true, skipped: false, dryRun: true, mode: dream.mode, ageHours: dream.ageHours, decay: dream.decay, dream });
    }
    if (dreamBusy) {
      return json(res, 200, { ok: true, skipped: true, busy: true, reason: 'dream_in_progress' });
    }
    dreamBusy = true;
    try {
      const dream = await runDreamConsolidation(getDb(), {
        trigger: force ? 'ui_manual' : 'api_maintenance',
        dryRun: false,
        embedFn: embedOne,
      });
      dreamState = { at: dream.now, trigger: dream.trigger, summary: dream.summary };
      return json(res, 200, { ok: true, skipped: false, dryRun: false, mode: dream.mode, ageHours: dream.ageHours, decay: dream.decay, dream });
    } finally {
      dreamBusy = false;
    }
  });
  route('api/diagnostic', async (req, res) => {
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'use GET' });
    const body = JSON.stringify(uiDiagnostic(getDb(), { prewarm: prewarmState, automaton: automatonState, reranker: rerankProbe }), null, 2);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="tidesign-diagnostic-${stamp}.json"`, 'cache-control': 'no-store' });
    res.end(body);
  });
  route('api/graph', async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    return json(res, 200, uiGraph(getDb(), { limit: Number(u.searchParams.get('limit') || 6000), seg: Number(u.searchParams.get('seg') || 60) }));
  });
  // 修复 vector.html 星图实时脉冲契约：支持 since + 返回 items(带 ids[]) 与 events
  route('api/events', async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const since = Number(u.searchParams.get('since') || 0);
    const lim = Math.min(2000, Math.max(1, Number(u.searchParams.get('limit')) || 200));
    const rows = since > 0
      ? getDb().prepare('SELECT id, query, conv_key, chars, took_ms, at, kind, selected FROM v7_recalls WHERE id > ? ORDER BY id ASC LIMIT ?').all(since, lim)
      : getDb().prepare('SELECT id, query, conv_key, chars, took_ms, at, kind, selected FROM v7_recalls ORDER BY id DESC LIMIT ?').all(lim);
    const mapped = rows.map((r) => {
      let ids = [];
      try { ids = JSON.parse(r.selected || '[]').map((x) => x && x.id).filter(Boolean); } catch { ids = []; }
      return { id: Number(r.id), at: r.at, query: r.query, key: r.conv_key, chars: r.chars, took_ms: r.took_ms, source: r.kind, ids };
    });
    return json(res, 200, { ok: true, items: mapped, events: mapped, total: mapped.length });
  });
  route('api/edges/status', async (req, res) => {
    const d = getDb();
    let edges = 0;
    try { edges = Number(d.prepare('SELECT COUNT(*) AS n FROM v7_links').get().n) || 0; } catch { edges = 0; }
    return json(res, 200, { ok: true, exists: edges > 0, edges, note: '0.9.2 关联边表（v7_links）' });
  });
  route('api/edges/rebuild', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
    const out = buildAssociativeLinks(getDb(), { maxNodes: 800 });
    return json(res, 200, out);
  });

  // ===== 新记忆引擎接口（/tidesign/api/next/*）=====
  route('api/next/health', async (req, res) => {
    let ok = true, error = null;
    try { getDb(); } catch (e) { ok = false; error = String(e?.message || e).slice(0, 160); }
    return json(res, ok ? 200 : 500, { ok, version: TIDESIGN_VERSION, engine: 'next', package: 'dsh-tidesign', schema: 'next-8.0', db: path.basename(DB), testMode: TEST_MODE, error });
  });
  route('api/next/stats', async (req, res) => {
    const d = getDb();
    return json(res, 200, { ok: true, version: TIDESIGN_VERSION, engine: 'next', ...uiStats(d), v7: v7Stats(d), automaton: automatonState, testMode: TEST_MODE });
  });
  // 0.8.0 新增：桥接毫秒级实时直推
  route('api/next/ingest', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
    const body = await readBody(req);
    const out = await ingestLiveEpisode(getDb(), body, { embedFn: embedOneShort });
    return json(res, out.ok ? 200 : 400, out);
  });
  route('api/next/write', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
    const body = await readBody(req);
    const d = getDb();
    const rawText = String(body.text || '');
    const autoL4 = body.l4 ? 1 : (isL4Text(rawText) ? 1 : 0);
    const autoSens = body.sensitive || autoL4 || isSensitiveText(rawText) ? 1 : 0;
    const speaker = body.speaker || 'member';
    const out = writeNativeEpisode(d, { key: body.key, speaker, text: rawText, source: body.source || 'native', platform: body.platform || 'next', at: body.at || new Date().toISOString(), sensitive: autoSens, l4: autoL4, meta: body.meta || null });
    let ftsIndexed = false;
    if (!autoSens && !autoL4 && out?.id) {
      try {
        const cfg = getRuntimeConfig();
        const spName = String(body.speakerName || body.meta?.speakerName || '');
        const spTokens = [
          speaker === 'owner' ? cfg.ownerAliases.join(' ') : (speaker === 'self' ? cfg.assistantAliases.join(' ') : ''),
          spName,
        ].filter(Boolean).join(' ');
        ftsIndexed = upsertFtsDoc(d, { docId: out.id, kind: 'episode', convKey: body.key || '', speakerText: spTokens, bodyText: rawText });
      } catch { /* best effort */ }
    }
    let embedded = false, embedError = null;
    try { if (!autoSens && !autoL4) embedded = await embedEpisode(d, out.id, embedOneShort); } catch (e) { embedError = String(e?.message || e).slice(0, 120); }
    return json(res, 200, { ok: true, ...out, sensitive: Boolean(autoSens), l4: Boolean(autoL4), ftsIndexed, embedded, embedError, queued: 0, jobs: [] });
  });
  // 0.9.2 新增：插件内每日自动检更新 + 安全一键更新（SHA-256 校验 + 备份旧代码 + 绝不碰记忆库）
  route('api/update/status', async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const d = getDb();
    if (u.searchParams.get('auto') === '1') {
      const out = await checkForUpdate(d, { currentVersion: TIDESIGN_VERSION, force: false });
      return json(res, 200, out);
    }
    return json(res, 200, getUpdateStatus(d, { currentVersion: TIDESIGN_VERSION }));
  });
  route('api/update/check', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
    const out = await checkForUpdate(getDb(), { currentVersion: TIDESIGN_VERSION, force: true });
    return json(res, 200, out);
  });
  route('api/update/config', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
    const body = await readBody(req);
    saveUpdateConfig(getDb(), body || {});
    return json(res, 200, getUpdateStatus(getDb(), { currentVersion: TIDESIGN_VERSION }));
  });
  route('api/update/apply', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
    const body = await readBody(req);
    const out = await applySafeUpdate(getDb(), {
      currentVersion: TIDESIGN_VERSION,
      confirm: body?.confirm === true,
    });
    return json(res, out.ok ? 200 : 400, out);
  });
  route('api/next/memory/write', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
    try {
      const body = await readBody(req);
      const out = await writeAgentMemory(getDb(), {
        key: body.key,
        kind: body.kind || 'note',
        text: body.text,
        evidence_ids: body.evidence_ids || null,
        quote: body.quote || null,
        aspects: body.aspects || null,
        importance: body.importance,
        due_at: body.due_at || null,
        supersedes_id: body.supersedes_id || null,
        source_agent: String(body.source_agent || body.agent || 'agent').slice(0, 60),
        embedFn: embedOneShort,
      });
      return json(res, 200, out);
    } catch (e) {
      const code = Number(e?.statusCode) || 400;
      return json(res, code >= 400 && code < 600 ? code : 400, { ok: false, error: String(e?.message || e).slice(0, 300) });
    }
  });
  // 0.8.0 新增：智能体结案/改期/取消未完成事
  route('api/next/memory/resolve', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
    try {
      const body = await readBody(req);
      const out = await resolveAgentThread(getDb(), {
        key: body.key,
        thread_id: body.thread_id || body.id,
        status: body.status || 'done',
        note: body.note || '',
        due_at: body.due_at || null,
        source_agent: String(body.source_agent || body.agent || 'agent').slice(0, 60),
        embedFn: embedOneShort,
      });
      return json(res, 200, out);
    } catch (e) {
      const code = Number(e?.statusCode) || 400;
      return json(res, code >= 400 && code < 600 ? code : 400, { ok: false, error: String(e?.message || e).slice(0, 300) });
    }
  });
  // 0.8.0 新增：情景回放 ±window 轮原文
  route('api/next/context', async (req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      const out = getEpisodeContext(getDb(), {
        key: u.searchParams.get('key') || '',
        id: u.searchParams.get('id') || '',
        window: Number(u.searchParams.get('window') || 4),
      });
      return json(res, 200, out);
    } catch (e) {
      const code = Number(e?.statusCode) || 400;
      return json(res, code >= 400 && code < 600 ? code : 400, { ok: false, error: String(e?.message || e).slice(0, 240) });
    }
  });
  // 0.8.0 升级：主动深度回忆（供 MCP tidesign_memory_recall 使用，同时支持 GET 查询与 POST JSON）
  route('api/next/recall', async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const body = req.method === 'POST' ? await readBody(req) : {};
    const key = String(body.key ?? u.searchParams.get('key') ?? '');
    const q = String(body.q ?? body.query ?? u.searchParams.get('q') ?? '');
    const context = String(body.context ?? u.searchParams.get('context') ?? '');
    const budget = Number(body.budget ?? u.searchParams.get('budget') ?? 1150);
    const kindParam = String(body.kind ?? u.searchParams.get('kind') ?? '').trim();
    const limitParam = Math.min(20, Math.max(1, Number(body.limit ?? u.searchParams.get('limit') ?? 10)));
    const includeNull = body.includeBili !== false && u.searchParams.get('includeBili') !== '0';
    if (kindParam && kindParam !== 'all') {
      const kinds = kindParam === 'note' ? ['note', 'chunk'] : [kindParam];
      const sr = await searchHybrid(getDb(), { q, key: key || null, context, limit: limitParam, kinds, includeNullKey: includeNull, useVector: true, useRerank: true });
      return json(res, 200, {
        ok: true,
        version: TIDESIGN_VERSION,
        abstained: sr.abstained,
        gate: sr.gate,
        hits: sr.items.map((c) => ({
          id: c.row.id,
          kind: c.kind,
          date: String(c.row.created_at || c.row.end_at || '').slice(0, 10),
          text: String(c.bestSnippet || c.row.statement || c.row.digest || c.row.text || '').slice(0, 200),
          score: Number(c.score.toFixed(3)),
          rerankScore: c.rerankScore,
        })),
        took_ms: sr.took,
      });
    }
    const d = getDb();
    const out = await recallNext(d, { q, key, context, budget });
    if (body.log === true) {
      try { logRecallNext(d, { q, key, budget, out, kind: String(body.mode || 'mcp'), mode: String(body.mode || 'mcp') }); } catch { /* ignore */ }
    }
    return json(res, 200, { ok: true, ...out });
  });
  route('api/next/inject', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
    const body = await readBody(req);
    const d = getDb();
    const out = await recallNext(d, { q: body.q || '', key: body.key || '', context: body.context || '', budget: body.budget || 1150, excludeRecentSec: Number(body.excludeRecentSec || 0) });
    const rec = logRecallNext(d, { q: body.q || '', key: body.key || '', budget: body.budget || 1150, out, kind: 'next_inject', wake: body.wake || '' });
    return json(res, 200, { ok: true, ...out, recallId: rec?.id || null });
  });
  route('api/next/boot', async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    return json(res, 200, { ok: true, ...buildBootNext(getDb(), { key: u.searchParams.get('key') || '', maxChars: Number(u.searchParams.get('maxChars') || 1150) }) });
  });
  route('api/next/notes', async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    return json(res, 200, { ok: true, notes: searchNotesKeyword(getDb(), { q: u.searchParams.get('q') || '', key: u.searchParams.get('key') || '', limit: 20 }) });
  });
  route('api/next/threads', async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    return json(res, 200, { ok: true, threads: searchThreadsNext(getDb(), { q: u.searchParams.get('q') || '', key: u.searchParams.get('key') || '', limit: 20 }) });
  });
  route('api/next/automaton/run', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
    const body = await readBody(req);
    const d = getDb();
    const out = await runAutomatonTick(d, { buildLinks: body.buildLinks === true });
    if (body.auditL4 === true) out.l4Audit = auditLeakedL4(d, { apply: body.applyL4 === true });
    if (body.buildCentroids === true) out.l4Centroids = await buildL4Centroids(d);
    automatonState = { at: new Date().toISOString(), ...out };
    return json(res, 200, out);
  });
  route('api/next/dream/status', async (req, res) => {
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'use GET' });
    const st = getDreamStatus(getDb());
    return json(res, 200, { ok: true, busy: dreamBusy, ...st, runtime: dreamState });
  });
  route('api/next/dream/run', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
    const body = await readBody(req);
    const dryRun = body.dryRun === true;
    const trigger = String(body.trigger || 'api_dream').slice(0, 48);
    if (dryRun) {
      const dream = await runDreamConsolidation(getDb(), { trigger, dryRun: true, embedFn: null });
      return json(res, 200, dream);
    }
    if (dreamBusy) {
      return json(res, 200, { ok: true, skipped: true, busy: true, reason: 'dream_in_progress' });
    }
    dreamBusy = true;
    try {
      const dream = await runDreamConsolidation(getDb(), { trigger, dryRun: false, embedFn: embedOne });
      dreamState = { at: dream.now, trigger: dream.trigger, summary: dream.summary };
      return json(res, 200, dream);
    } finally {
      dreamBusy = false;
    }
  });
  route('api/next/compile', async (req, res) => json(res, 410, { ok: false, error: 'removed: 0.8.0 uses zero-LLM local automaton + agent self-memory tools' }));
  route('api/next/promote', async (req, res) => json(res, 410, { ok: false, error: 'removed: 0.8.0 uses zero-LLM local automaton + agent self-memory tools' }));
  route('api/next/review/pending', async (req, res) => json(res, 410, { ok: false, error: 'removed in 0.7.3+' }));
  route('api/next/review/rejected', async (req, res) => json(res, 410, { ok: false, error: 'removed in 0.7.3+' }));
  route('api/next/review/decision', async (req, res) => json(res, 410, { ok: false, error: 'removed in 0.7.3+' }));

  // ===== 后台定时器（均受 ctx.effect 管理且 unref）=====
  // 1. 启动引导预热（1s）：确保 0-VRAM Reranker 在线 + 恢复误忘原文 + 自动 pin 核心小记 + 全量常驻索引预热（涵盖无 key UI 全局向量！）
  try {
    ctx.effect(() => {
      if (TEST_MODE || process.env.TIDESIGN_PREWARM === '0') return () => {};
      let stopped = false;
      const t = setTimeout(async () => {
        if (stopped) return;
        try {
          await ensureRerankerRunning().catch(() => null);
          const d = getDb();
          try { restoreForgottenRecords(d); } catch { /* ignore */ }
          try { autoPinCoreNotes(d); } catch { /* ignore */ }
          const pw = await prewarmSearchCaches(d, { warmEmbed: true, warmRerank: true });
          prewarmState = { at: new Date().toISOString(), ...pw };
        } catch (e) {
          prewarmState = { at: new Date().toISOString(), ok: false, error: String(e?.message || e).slice(0, 140) };
        }
      }, 1000);
      if (t && t.unref) t.unref();
      return () => { stopped = true; clearTimeout(t); };
    });
  } catch { /* optional */ }

  // 2. 离线做梦整理引擎调度（启动 180s 后首次检查关机补跑，此后每 30 分钟检查定时窗口；对话活跃 30s 内自动避让）
  try {
    ctx.effect(() => {
      if (TEST_MODE || process.env.TIDESIGN_DREAMER === '0') return () => {};
      let stopped = false;
      const tick = async () => {
        if (stopped || dreamBusy) return;
        let d;
        try { d = getDb(); } catch { return; }
        const sched = shouldRunDream(d, { bootUptimeSec: Math.round(process.uptime()) });
        if (!sched.shouldRun) return;
        // 避让正在进行的聊天：最近 30s 内发生过记忆召回则跳过本轮，下个周期再跑
        try {
          const latest = d.prepare('SELECT at FROM v7_recalls ORDER BY id DESC LIMIT 1').get();
          const lastRecallMs = latest?.at ? (Date.parse(latest.at) || 0) : 0;
          if (lastRecallMs > 0 && Date.now() - lastRecallMs < 30_000) return;
        } catch { /* ignore */ }
        dreamBusy = true;
        try {
          const dream = await runDreamConsolidation(d, {
            trigger: sched.trigger || 'scheduled',
            dryRun: false,
            embedFn: embedOne,
          });
          dreamState = { at: dream.now, trigger: dream.trigger, summary: dream.summary };
          try {
            console.log(`[tidesign] dream(${dream.trigger}) 完成: 融合${dream.summary.mergedNotes}/改口${dream.summary.contradictions}/会话${dream.summary.sessionsCreated}/衰减${dream.summary.decayChanged} (${dream.took_ms}ms)`);
          } catch { /* ignore */ }
        } catch (e) {
          dreamState = { at: new Date().toISOString(), ok: false, error: String(e?.message || e).slice(0, 160) };
          try { console.warn('[tidesign] 离线做梦整理失败: ' + String(e?.message || e).slice(0, 160)); } catch { /* ignore */ }
        } finally {
          dreamBusy = false;
        }
      };
      const first = setTimeout(tick, 180_000);
      const timer = setInterval(tick, 30 * 60_000);
      if (first && first.unref) first.unref();
      if (timer && timer.unref) timer.unref();
      return () => { stopped = true; clearTimeout(first); clearInterval(timer); };
    });
  } catch { /* optional */ }

  // 2b. 0.9.2 每日静默检更新（每 24h 最多扫一次 GitHub Latest Release，3s 超时，断网静默，可在系统页关闭）
  try {
    ctx.effect(() => {
      if (TEST_MODE || process.env.TIDESIGN_AUTO_UPDATE_CHECK === '0') return () => {};
      let stopped = false;
      const runCheck = async () => {
        if (stopped) return;
        try {
          await checkForUpdate(getDb(), { currentVersion: TIDESIGN_VERSION, force: false });
        } catch { /* silent */ }
      };
      const first = setTimeout(runCheck, 90_000);
      const timer = setInterval(runCheck, 6 * 60 * 60_000);
      if (first && first.unref) first.unref();
      if (timer && timer.unref) timer.unref();
      return () => { stopped = true; clearTimeout(first); clearInterval(timer); };
    });
  } catch { /* optional */ }

  // 3. vector-memory.jsonl 30s 兜底增量对账
  try {
    ctx.effect(() => {
      if (TEST_MODE || process.env.TIDESIGN_LIVE === '0') return () => {};
      let stopped = false, busy = false;
      const tick = async () => {
        if (stopped || busy) return;
        busy = true;
        try {
          const r = await syncVectorMemory(getDb(), {});
          if (r && Number(r.inserted) > 0) {
            try { console.log('[tidesign] live sync ' + JSON.stringify(r)); } catch { /* ignore */ }
          }
        } catch (e) {
          try { console.warn('[tidesign] live sync failed: ' + String(e?.message || e).slice(0, 160)); } catch { /* ignore */ }
        } finally { busy = false; }
      };
      const first = setTimeout(tick, 20_000);
      const timer = setInterval(tick, 30_000);
      if (first && first.unref) first.unref();
      if (timer && timer.unref) timer.unref();
      return () => { stopped = true; clearTimeout(first); clearInterval(timer); };
    });
  } catch { /* optional */ }

  // 4. 本地向量补漏（40s 后首次，每 60s 小批次平滑补齐，避免启动期抢占 CPU）
  try {
    ctx.effect(() => {
      if (TEST_MODE || process.env.TIDESIGN_WORKER === '0' || String(process.env.TIDESIGN_REPAIR || '1') === '0') return () => {};
      let stopped = false, busy = false;
      const tick = async () => {
        if (stopped || busy) return;
        busy = true;
        try {
          const d = getDb();
          await embedMissingEpisodes(d, { embedFn: embedOne, limit: 4 });
          await embedActiveNotes(d, { embedFn: embedOne, limit: 2 });
          await embedOpenThreads(d, { embedFn: embedOne, limit: 2 });
          await embedMissingChunks(d, { embedFn: embedOne, limit: 4 });
          await embedMissingSessions(d, { embedFn: embedOne, limit: 4 });
        } catch { /* best effort */ } finally { busy = false; }
      };
      const first = setTimeout(tick, 40_000);
      const timer = setInterval(tick, 60_000);
      if (first && first.unref) first.unref();
      if (timer && timer.unref) timer.unref();
      return () => { stopped = true; clearTimeout(first); clearInterval(timer); };
    });
  } catch { /* optional */ }

  // 5. 零外部 LLM 全自动记忆沉淀器（90s 后首次，每 5 分钟微批增量运行，$0 API 花销）
  try {
    ctx.effect(() => {
      if (TEST_MODE || process.env.TIDESIGN_AUTOMATON === '0') return () => {};
      let stopped = false, busy = false;
      const tick = async () => {
        if (stopped || busy) return;
        busy = true;
        try {
          const d = getDb();
          const out = await runAutomatonTick(d, { buildLinks: false });
          automatonState = { at: new Date().toISOString(), ...out };
        } catch (e) {
          automatonState = { at: new Date().toISOString(), ok: false, error: String(e?.message || e).slice(0, 140) };
        } finally { busy = false; }
      };
      const first = setTimeout(tick, 90_000);
      const timer = setInterval(tick, 5 * 60_000);
      if (first && first.unref) first.unref();
      if (timer && timer.unref) timer.unref();
      return () => { stopped = true; clearTimeout(first); clearInterval(timer); };
    });
  } catch { /* optional */ }
}
