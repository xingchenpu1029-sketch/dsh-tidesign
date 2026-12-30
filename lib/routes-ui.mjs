// routes-ui.mjs —— 前端 UI 兼容路由、星图脉冲接口与每日安全检更新路由
import { json, readBody } from './http-helpers.mjs';
import { embedOne } from './embed.mjs';
import { runDreamConsolidation } from './dreamer.mjs';
import { syncVectorMemory, ingestLiveEpisode } from './live.mjs';
import { buildAssociativeLinks } from './automaton.mjs';
import { getUpdateStatus, checkForUpdate, saveUpdateConfig, applySafeUpdate } from './updater.mjs';
import {
  uiHealth, uiStats, uiSearch, uiRecent, uiInjectCompat, uiInjections,
  uiFeedbackSummary, uiRecordFeedback, uiStatus, uiArch, uiConfigLoad,
  uiConfigSave, uiDiagnostic, uiGraph, uiEvidence,
} from './compat.mjs';
import { getRuntimeConfig, publicRuntimeSummary } from './runtime-config.mjs';
import { TIDESIGN_VERSION, safeJson } from './utils.mjs';

export function registerUiRoutes(route, {
  getDb,
  state,
  embedOneShort,
  probeEmbedding,
  probeRerankCached,
  getRerankProbeSnapshot,
}) {
  route('api/health', async (_req, res) => json(res, 200, uiHealth(getDb())));
  route('api/stats', async (_req, res) => json(res, 200, uiStats(getDb())));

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

  route('api/status', async (_req, res) => {
    const [p, rr] = await Promise.all([probeEmbedding(), probeRerankCached()]);
    const s = uiStatus(getDb(), { reranker: rr, prewarm: state.prewarm, automaton: state.automaton });
    s.embedding = {
      up: p.up,
      lastMs: p.lastMs,
      downUntil: p.up ? null : Date.now() + 15000,
      model: getRuntimeConfig().embedding.model || 'bge-m3',
      probed: true,
    };
    return json(res, 200, s);
  });

  route('api/arch', async (_req, res) => json(res, 200, uiArch()));

  route('api/config', async (req, res) => {
    const d = getDb();
    if (req.method === 'POST') {
      const body = await readBody(req);
      const config = uiConfigSave(d, body || {});
      return json(res, 200, { ok: true, config });
    }
    return json(res, 200, { ok: true, config: uiConfigLoad(d), runtime: publicRuntimeSummary() });
  });

  route('api/config/runtime', async (_req, res) => json(res, 200, { ok: true, runtime: publicRuntimeSummary() }));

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
    if (state.dreamBusy) {
      return json(res, 200, { ok: true, skipped: true, busy: true, reason: 'dream_in_progress' });
    }
    state.dreamBusy = true;
    try {
      const dream = await runDreamConsolidation(getDb(), {
        trigger: force ? 'ui_manual' : 'api_maintenance',
        dryRun: false,
        embedFn: embedOne,
      });
      state.dream = { at: dream.now, trigger: dream.trigger, summary: dream.summary };
      return json(res, 200, { ok: true, skipped: false, dryRun: false, mode: dream.mode, ageHours: dream.ageHours, decay: dream.decay, dream });
    } finally {
      state.dreamBusy = false;
    }
  });

  route('api/diagnostic', async (req, res) => {
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'use GET' });
    const body = JSON.stringify(uiDiagnostic(getDb(), {
      prewarm: state.prewarm,
      automaton: state.automaton,
      reranker: getRerankProbeSnapshot(),
    }), null, 2);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="tidesign-diagnostic-${stamp}.json"`,
      'cache-control': 'no-store',
    });
    res.end(body);
  });

  route('api/graph', async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    return json(res, 200, uiGraph(getDb(), {
      limit: Number(u.searchParams.get('limit') || 6000),
      seg: Number(u.searchParams.get('seg') || 60),
    }));
  });

  route('api/events', async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const since = Number(u.searchParams.get('since') || 0);
    const lim = Math.min(2000, Math.max(1, Number(u.searchParams.get('limit')) || 200));
    const rows = since > 0
      ? getDb().prepare('SELECT id, query, conv_key, chars, took_ms, at, kind, selected FROM v7_recalls WHERE id > ? ORDER BY id ASC LIMIT ?').all(since, lim)
      : getDb().prepare('SELECT id, query, conv_key, chars, took_ms, at, kind, selected FROM v7_recalls ORDER BY id DESC LIMIT ?').all(lim);
    const mapped = rows.map((r) => {
      const sel = safeJson(r.selected, []);
      const ids = Array.isArray(sel) ? sel.map((x) => x && x.id).filter(Boolean) : [];
      return { id: Number(r.id), at: r.at, query: r.query, key: r.conv_key, chars: r.chars, took_ms: r.took_ms, source: r.kind, ids };
    });
    return json(res, 200, { ok: true, items: mapped, events: mapped, total: mapped.length });
  });

  route('api/edges/status', async (_req, res) => {
    const d = getDb();
    let edges = 0;
    try { edges = Number(d.prepare('SELECT COUNT(*) AS n FROM v7_links').get().n) || 0; } catch { edges = 0; }
    return json(res, 200, { ok: true, exists: edges > 0, edges, note: `${TIDESIGN_VERSION} 关联边表（v7_links）` });
  });

  route('api/edges/rebuild', async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
    const out = buildAssociativeLinks(getDb(), { maxNodes: 800 });
    return json(res, 200, out);
  });

  // 每日自动检更新 + 安全一键更新（SHA-256 校验 + 备份旧代码 + 绝不碰记忆库）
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
}
