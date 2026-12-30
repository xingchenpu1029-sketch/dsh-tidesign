// routes-next.mjs —— 潮信下一代认知记忆接口（/api/next/*）
import path from 'node:path';
import { json, readBody } from './http-helpers.mjs';
import { v7Stats } from './store.mjs';
import { writeNativeEpisode } from './native.mjs';
import { writeAgentMemory, resolveAgentThread } from './selfwrite.mjs';
import { upsertFtsDoc } from './fts-index.mjs';
import { isL4Text, isSensitiveText } from './privacy-l4.mjs';
import { embedOne } from './embed.mjs';
import { searchHybrid } from './search.mjs';
import { embedEpisode } from './vectors.mjs';
import { recallNext, buildBootNext, logRecallNext, searchNotesKeyword, searchThreadsNext, getEpisodeContext } from './retrieve.mjs';
import { runDreamConsolidation, getDreamStatus } from './dreamer.mjs';
import { ingestLiveEpisode } from './live.mjs';
import { runAutomatonTick, auditLeakedL4, buildL4Centroids } from './automaton.mjs';
import { uiStats } from './compat.mjs';
import { getRuntimeConfig } from './runtime-config.mjs';
import { TIDESIGN_VERSION, TIDESIGN_SCHEMA_VERSION } from './utils.mjs';

export function registerNextRoutes(route, { getDb, state, embedOneShort, dbPath, testMode }) {
  route('api/next/health', async (_req, res) => {
    let ok = true;
    let error = null;
    try { getDb(); } catch (e) { ok = false; error = String(e?.message || e).slice(0, 160); }
    return json(res, ok ? 200 : 500, {
      ok,
      version: TIDESIGN_VERSION,
      engine: 'next',
      package: 'dsh-tidesign',
      schema: `next-${TIDESIGN_SCHEMA_VERSION}`,
      db: path.basename(dbPath),
      testMode,
      error,
    });
  });

  route('api/next/stats', async (_req, res) => {
    const d = getDb();
    return json(res, 200, {
      ok: true,
      version: TIDESIGN_VERSION,
      engine: 'next',
      ...uiStats(d),
      v7: v7Stats(d),
      automaton: state.automaton,
      testMode,
    });
  });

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
    const out = writeNativeEpisode(d, {
      key: body.key,
      speaker,
      text: rawText,
      source: body.source || 'native',
      platform: body.platform || 'next',
      at: body.at || new Date().toISOString(),
      sensitive: autoSens,
      l4: autoL4,
      meta: body.meta || null,
    });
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
    let embedded = false;
    let embedError = null;
    try {
      if (!autoSens && !autoL4) embedded = await embedEpisode(d, out.id, embedOneShort);
    } catch (e) {
      embedError = String(e?.message || e).slice(0, 120);
    }
    return json(res, 200, { ok: true, ...out, sensitive: Boolean(autoSens), l4: Boolean(autoL4), ftsIndexed, embedded, embedError, queued: 0, jobs: [] });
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
      const sr = await searchHybrid(getDb(), {
        q, key: key || null, context, limit: limitParam, kinds, includeNullKey: includeNull, useVector: true, useRerank: true,
      });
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
    const out = await recallNext(d, {
      q: body.q || '',
      key: body.key || '',
      context: body.context || '',
      budget: body.budget || 1150,
      excludeRecentSec: Number(body.excludeRecentSec || 0),
    });
    const rec = logRecallNext(d, { q: body.q || '', key: body.key || '', budget: body.budget || 1150, out, kind: 'next_inject', wake: body.wake || '' });
    return json(res, 200, { ok: true, ...out, recallId: rec?.id || null });
  });

  route('api/next/boot', async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    return json(res, 200, {
      ok: true,
      ...buildBootNext(getDb(), { key: u.searchParams.get('key') || '', maxChars: Number(u.searchParams.get('maxChars') || 1150) }),
    });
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
    state.automaton = { at: new Date().toISOString(), ...out };
    return json(res, 200, out);
  });

  route('api/next/dream/status', async (req, res) => {
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'use GET' });
    const st = getDreamStatus(getDb());
    return json(res, 200, { ok: true, busy: state.dreamBusy, ...st, runtime: state.dream });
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
    if (state.dreamBusy) {
      return json(res, 200, { ok: true, skipped: true, busy: true, reason: 'dream_in_progress' });
    }
    state.dreamBusy = true;
    try {
      const dream = await runDreamConsolidation(getDb(), { trigger, dryRun: false, embedFn: embedOne });
      state.dream = { at: dream.now, trigger: dream.trigger, summary: dream.summary };
      return json(res, 200, dream);
    } finally {
      state.dreamBusy = false;
    }
  });

  // 历史废弃接口显式返回 410
  route('api/next/compile', async (_req, res) => json(res, 410, { ok: false, error: 'removed: uses zero-LLM local automaton + agent self-memory tools' }));
  route('api/next/promote', async (_req, res) => json(res, 410, { ok: false, error: 'removed: uses zero-LLM local automaton + agent self-memory tools' }));
  route('api/next/review/pending', async (_req, res) => json(res, 410, { ok: false, error: 'removed in 0.7.3+' }));
  route('api/next/review/rejected', async (_req, res) => json(res, 410, { ok: false, error: 'removed in 0.7.3+' }));
  route('api/next/review/decision', async (_req, res) => json(res, 410, { ok: false, error: 'removed in 0.7.3+' }));
}
