#!/usr/bin/env node
/**
 * 潮信 TideSign 开源版端到端隔离测试（临时目录运行，零触碰用户真实记忆库）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tidesign-oss-test-'));

// Set isolated env BEFORE dynamically importing runtime modules
process.env.TIDESIGN_HOME = tmpHome;
process.env.TIDESIGN_DB = path.join(tmpHome, 'tidesign-next.sqlite');
process.env.TIDESIGN_EMBED_URL = 'http://127.0.0.1:1'; // force graceful offline lexical+graph mode
process.env.TIDESIGN_RERANK_URL = 'http://127.0.0.1:1';
process.env.TIDESIGN_PERSONA_NAME = '小潮';
process.env.TIDESIGN_OWNER_NAME = '阿明';

const { openV7 } = await import('../lib/store.mjs');
const { ingestLiveEpisode } = await import('../lib/live.mjs');
const { writeAgentMemory, resolveAgentThread } = await import('../lib/selfwrite.mjs');
const { recallNext, getEpisodeContext } = await import('../lib/retrieve.mjs');
const { runDreamConsolidation } = await import('../lib/dreamer.mjs');
const { uiStats, uiStatus, uiArch, uiDiagnostic, uiGraph, uiEvidence } = await import('../lib/compat.mjs');

async function runCoreTests() {
  const db = openV7(process.env.TIDESIGN_DB);
  const key = 'private:default';

  // 1. Ingest normal episodes + 1 sensitive L4 episode
  const e1 = await ingestLiveEpisode(db, {
    key,
    speaker: 'owner',
    text: '阳台上的薄荷长得太茂盛了，这周末记得给薄荷换个大一点的花盆。',
    at: '2026-12-20T10:00:00.000Z',
  }, { embedFn: async () => null });
  assert.equal(e1.ok, true);
  assert.equal(e1.inserted, true);
  assert.equal(e1.sensitive, false);

  const e2 = await ingestLiveEpisode(db, {
    key,
    speaker: 'self',
    text: '好的，记住这周末一起给阳台薄荷换盆，还要注意别浇太多水。',
    at: '2026-12-20T10:00:25.000Z',
  }, { embedFn: async () => null });
  assert.equal(e2.ok, true);

  const eL4 = await ingestLiveEpisode(db, {
    key,
    speaker: 'owner',
    text: '情趣内衣和高潮细节测试记录，这条必须被 L4 自动屏蔽',
    at: '2026-12-20T10:05:00.000Z',
  }, { embedFn: async () => null });
  assert.equal(eL4.ok, true);
  assert.equal(eL4.sensitive, true);
  assert.equal(eL4.l4, true);

  // 2. Agent self-write note & open thread with evidence verification
  const n1 = await writeAgentMemory(db, {
    key,
    kind: 'note',
    text: '阿明在阳台养了薄荷，喜欢晒太阳且不能浇太多水',
    quote: '阳台上的薄荷',
    aspects: ['fact', 'preference'],
    importance: 75,
    embedFn: async () => null,
  });
  assert.equal(n1.ok, true);
  assert.equal(n1.kind, 'note');

  const t1 = await writeAgentMemory(db, {
    key,
    kind: 'thread',
    text: '周末给阳台薄荷换大花盆',
    evidence_ids: [e1.id],
    embedFn: async () => null,
  });
  assert.equal(t1.ok, true);
  assert.equal(t1.kind, 'thread');

  // 3. Recall works cleanly even with 0 external embedding/reranker (graceful fallback)
  const rec = await recallNext(db, { q: '阳台薄荷换盆和浇水要注意什么？', key, embedFn: async () => null });
  assert.equal(rec.abstained, false);
  assert.ok(rec.block.includes('薄荷'), 'recall block should contain 薄荷');
  assert.ok(!rec.block.includes('情趣'), 'L4 sensitive episode must never leak into recall');

  // 3b. Unrelated query cleanly abstains (zero hallucinated injection)
  const recNeg = await recallNext(db, { q: '量子力学薛定谔方程怎么推导？', key, embedFn: async () => null });
  assert.equal(recNeg.abstained, true);
  assert.equal(recNeg.block, '');

  // 4. Context replay around episode
  const ctx = getEpisodeContext(db, { key, id: e1.id, window: 2 });
  assert.equal(ctx.ok, true);
  assert.equal(ctx.turns.length, 2);

  // 5. Evidence endpoint filters L4
  const ev = uiEvidence(db, { ids: [e1.id, eL4.id] });
  assert.equal(ev.ok, true);
  assert.equal(ev.found, 1);
  assert.equal(ev.items[0].id, e1.id);

  // 6. Resolve thread
  const resT = await resolveAgentThread(db, { key, thread_id: t1.id, status: 'done', note: '周末已换盆完成', embedFn: async () => null });
  assert.equal(resT.ok, true);
  assert.equal(resT.status, 'done');

  // 7. Offline dream consolidation (non-destructive, purged === 0)
  const dream = await runDreamConsolidation(db, { trigger: 'test', dryRun: false, embedFn: async () => null });
  assert.equal(dream.ok, true);
  assert.equal(dream.purged, 0);

  // 8. UI compat contracts
  const st = uiStats(db);
  assert.equal(st.ok, true);
  assert.ok(st.total >= 3);
  const status = uiStatus(db);
  assert.equal(status.version, '0.9.1');
  const arch = uiArch();
  assert.equal(arch.tree.name, 'dsh-tidesign 0.9.1');
  const graph = uiGraph(db, { limit: 100 });
  assert.equal(graph.ok, true);
  assert.ok(graph.persona.heart.includes('小潮'));
  assert.ok(!JSON.stringify(graph.rows).includes('情趣'));
  const diag = uiDiagnostic(db);
  assert.equal(diag.version, '0.9.1');

  db.close();
  console.log('[PASS] Core DB, ingest, L4 shield, self-write, recall, context, dream, and UI compat');
}

async function runMcpTest() {
  const mcpPath = path.join(ROOT, 'mcp', 'tidesign-mcp.mjs');
  const child = spawn(process.execPath, [mcpPath], {
    env: { ...process.env, TIDESIGN_MCP_DIRECT: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const call = (id, method, params = {}) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`MCP timeout: ${method}`)), 8000);
    pending.set(id, (msg) => { clearTimeout(t); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  try {
    const init = await call(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '1.0' } });
    assert.equal(init.result?.serverInfo?.name, 'dsh-tidesign-mcp');

    const list = await call(2, 'tools/list');
    assert.equal(list.result?.tools?.length, 5);

    const recall = await call(3, 'tools/call', { name: 'tidesign_memory_recall', arguments: { query: '阳台薄荷换盆和浇水要注意什么' } });
    const parsed = JSON.parse(recall.result.content[0].text);
    assert.equal(parsed.ok, true);
    assert.ok(parsed.block.includes('薄荷'));

    // Exercise remaining 4 MCP tools end-to-end: ingest -> write(thread) -> context -> resolve
    const ing = await call(4, 'tools/call', { name: 'tidesign_memory_ingest', arguments: { text: '下周三记得给书桌台灯换暖光灯泡', speaker: 'owner' } });
    const ingRes = JSON.parse(ing.result.content[0].text);
    assert.equal(ingRes.ok, true);
    assert.ok(ingRes.id);

    const wr = await call(5, 'tools/call', { name: 'tidesign_memory_write', arguments: { kind: 'thread', text: '下周三给书桌台灯换暖光灯泡', quote: '书桌台灯换暖光灯泡' } });
    const wrRes = JSON.parse(wr.result.content[0].text);
    assert.equal(wrRes.ok, true);
    assert.ok(wrRes.id);

    const ctxCall = await call(6, 'tools/call', { name: 'tidesign_memory_context', arguments: { episode_id: ingRes.id, window: 2 } });
    const ctxRes = JSON.parse(ctxCall.result.content[0].text);
    assert.equal(ctxRes.ok, true);
    assert.ok(Array.isArray(ctxRes.turns) && ctxRes.turns.length >= 1);

    const rs = await call(7, 'tools/call', { name: 'tidesign_memory_resolve', arguments: { thread_id: wrRes.id, status: 'done', note: '已更换' } });
    const rsRes = JSON.parse(rs.result.content[0].text);
    assert.equal(rsRes.ok, true);
    assert.equal(rsRes.status, 'done');

    console.log('[PASS] Stdio MCP server initialize, tools/list (5 tools), and all 5 MCP tools end-to-end');
  } finally {
    const exited = new Promise((r) => { child.once('exit', r); setTimeout(r, 1500); });
    child.kill();
    await exited;
  }
}

try {
  await runCoreTests();
  await runMcpTest();
  console.log('\nALL SMOKE TESTS PASSED!');
} finally {
  try { fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); } catch {}
}
