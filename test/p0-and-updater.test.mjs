#!/usr/bin/env node
/**
 * 潮信 TideSign v0.9.3 回归与安全更新隔离测试套件（临时目录运行，零触碰用户真实记忆库）
 * 覆盖：
 *   1. ACT-R 五档清晰度权重接入 activationScore 排序
 *   2. POST /api/next/write 自动敏感拦截 + 实时 FTS5 索引（写入即可搜）
 *   3. 跨进程 SQLite PRAGMA data_version 变更感知（vec-index + fts-index）
 *   4. dreamer 空证据 LLM 反思丢弃 + winner.meta.mergedNotes 留痕
 *   5. automaton 待办结案排除否定/假设句 + 主题词与高相似度双门槛
 *   6. 凭证/密钥隐私防线（0 误杀）+ 无向量数字模板/二元组去重
 *   7. 每日自动检更新（24h 节流/离线静默/开关）+ 一键安全更新（SHA-256 强制校验/备份/绝不碰记忆库）
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tidesign-p0-upd-test-'));
process.env.TIDESIGN_HOME = tmpHome;
process.env.TIDESIGN_DB = path.join(tmpHome, 'tidesign-next.sqlite');
process.env.TIDESIGN_EMBED_URL = 'http://127.0.0.1:1';
process.env.TIDESIGN_RERANK_URL = 'http://127.0.0.1:1';
process.env.NEXT_TEST_MODE = '1';

const { openV7 } = await import('../lib/store.mjs');
const { activationScore } = await import('../lib/decay.mjs');
const { upsertVec } = await import('../lib/vectors.mjs');
const { ensureVecIndex, searchVecMatrix } = await import('../lib/vec-index.mjs');
const { syncFtsIndex, searchFtsBm25, upsertFtsDoc } = await import('../lib/fts-index.mjs');
const { isSecretCredentialText, isSensitiveText, isL4Text } = await import('../lib/privacy-l4.mjs');
const { recallNext } = await import('../lib/retrieve.mjs');
const { consolidateDuplicateNotes, optionalLocalLlmDream } = await import('../lib/dreamer.mjs');
const { autoDistillRecent } = await import('../lib/automaton.mjs');
const { apply, TIDESIGN_VERSION } = await import('../lib/index.js');
const { TIDESIGN_VERSION: UTIL_VERSION } = await import('../lib/utils.mjs');
const { groundQueryPerspective } = await import('../lib/search.mjs');
const { getRuntimeConfig } = await import('../lib/runtime-config.mjs');
const {
  compareSemver,
  parseExpectedSha256,
  checkForUpdate,
  saveUpdateConfig,
  getUpdateStatus,
  applySafeUpdate,
} = await import('../lib/updater.mjs');

function unitVec(arr) {
  const v = Float32Array.from(arr);
  let norm = 0;
  for (let i = 0; i < v.length; i += 1) norm += v[i] * v[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < v.length; i += 1) v[i] /= norm;
  return v;
}

// 1. ACT-R clarity weights in activationScore
{
  const now = Date.parse('2026-12-30T12:00:00.000Z');
  const base = { created_at: '2026-12-20T12:00:00.000Z', importance: 60, meta: '{}' };
  const sVivid = activationScore({ ...base, clarity: 'vivid' }, now);
  const sClear = activationScore({ ...base, clarity: 'clear' }, now);
  const sFuzzy = activationScore({ ...base, clarity: 'fuzzy' }, now);
  const sTrace = activationScore({ ...base, clarity: 'trace' }, now);
  const sForgotten = activationScore({ ...base, clarity: 'forgotten' }, now);
  assert.ok(sVivid > sClear && sClear > sFuzzy && sFuzzy > sTrace && sTrace > sForgotten,
    `clarity ordering failed: ${[sVivid, sClear, sFuzzy, sTrace, sForgotten].join(' > ')}`);
  console.log('[PASS] P0-1 ACT-R clarity weights strictly ordered');
}

// 2. Credential/secret shield + zero false positives
{
  assert.equal(isSecretCredentialText('my key is sk-proj-AbCdEfGhIjKlMnOpQrStUvWx123456'), true);
  assert.equal(isSecretCredentialText('github token ghp_1234567890abcdefghij1234567890'), true);
  assert.equal(isSecretCredentialText('门锁密码是 849201'), true);
  assert.equal(isSecretCredentialText('银行卡号 6222021234567890123'), true);
  // Valid GB 11643-1999 checksum synthetic ID (11010519491231002X -> valid synthetic demo from GB spec)
  assert.equal(isSecretCredentialText('证件号 11010519491231002X'), true);
  // Invalid checksum 18-digit order number must NOT trigger false positive
  assert.equal(isSecretCredentialText('快递单号 110105194912310029 已签收'), false);
  assert.equal(isSecretCredentialText('今天喝了乌龙奶茶，花了18块钱'), false);
  // Secret credential is sensitive, NOT L4 intimate
  assert.equal(isSensitiveText('API key sk-proj-AbCdEfGhIjKlMnOpQrStUvWx123456'), true);
  assert.equal(isL4Text('API key sk-proj-AbCdEfGhIjKlMnOpQrStUvWx123456'), false);
  console.log('[PASS] P0-5 Secret credential shield (GB checksum + 0 false positives)');
}

// 3. POST /api/next/write auto sensitive shield + immediate FTS5 indexing
{
  const routes = new Map();
  const cleanups = [];
  apply({
    webServer: { register({ path: p, handler }) { routes.set(p, handler); return () => routes.delete(p); } },
    effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d); },
  });
  const callRoute = (routePath, method, body = null) => new Promise((resolve, reject) => {
    const handler = routes.get(routePath);
    assert.ok(handler, `route missing: ${routePath}`);
    const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : Buffer.alloc(0);
    const req = {
      method,
      url: routePath,
      headers: { host: '127.0.0.1:18790', 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
      on(ev, cb) {
        if (ev === 'data' && payload.length) cb(payload);
        if (ev === 'end') cb();
      },
    };
    let statusCode = 200;
    const res = {
      writeHead(code) { statusCode = code; },
      end(str) {
        try { resolve({ statusCode, body: JSON.parse(String(str || '{}')) }); }
        catch (e) { reject(e); }
      },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });

  const wNorm = await callRoute('/tidesign/api/next/write', 'POST', {
    key: 'private:p0',
    speaker: 'owner',
    text: '周末去植物园拍蓝花楹和买松果挂件',
  });
  assert.equal(wNorm.statusCode, 200);
  assert.equal(wNorm.body.sensitive, false);
  assert.equal(wNorm.body.ftsIndexed, true);

  const wSec = await callRoute('/tidesign/api/next/write', 'POST', {
    key: 'private:p0',
    speaker: 'owner',
    text: '记住我的备用令牌 ghp_abcdefghijklmnopqrstuvwxyz123456',
  });
  assert.equal(wSec.statusCode, 200);
  assert.equal(wSec.body.sensitive, true);
  assert.equal(wSec.body.ftsIndexed, false);

  const dbCheck = openV7(process.env.TIDESIGN_DB);
  const ftsHits = searchFtsBm25(dbCheck, { q: '蓝花楹', key: 'private:p0', kinds: ['episode'] });
  assert.ok(ftsHits.some((h) => h.id === wNorm.body.id), 'written episode should be immediately searchable via FTS5');
  const secHits = searchFtsBm25(dbCheck, { q: '备用令牌', key: 'private:p0', kinds: ['episode'] });
  assert.equal(secHits.length, 0, 'secret episode must never enter FTS5');
  dbCheck.close();

  // Also test /api/update/status, /api/next/health & single-source version parity
  assert.equal(TIDESIGN_VERSION, '0.9.3');
  assert.equal(UTIL_VERSION, '0.9.3');
  const hlth = await callRoute('/tidesign/api/next/health', 'GET');
  assert.equal(hlth.statusCode, 200);
  assert.equal(hlth.body.version, '0.9.3');
  const updSt = await callRoute('/tidesign/api/update/status', 'GET');
  assert.equal(updSt.statusCode, 200);
  assert.equal(updSt.body.currentVersion, '0.9.3');
  assert.ok(updSt.body.aiUpgradePrompt.includes('memory-galaxy'));

  // Test optional ownerPronounName perspective grounding
  process.env.TIDESIGN_PERSONA_NAME = '小星';
  process.env.TIDESIGN_OWNER_NAME = '林默';
  process.env.TIDESIGN_OWNER_PRONOUN = '船长';
  getRuntimeConfig({ fresh: true });
  assert.equal(groundQueryPerspective('你记得我喜欢什么吗', 'private:p0'), '小星记得船长喜欢什么吗');
  delete process.env.TIDESIGN_OWNER_PRONOUN;
  getRuntimeConfig({ fresh: true });

  for (const c of cleanups) { try { c(); } catch {} }
  console.log('[PASS] P0-2 POST /api/next/write sensitive shield + FTS5 + /api/update routes');
}

// 4. Cross-process PRAGMA data_version auto-reload (vec-index + fts-index)
{
  const crossDbPath = path.join(tmpHome, 'cross.sqlite');
  const dbA = openV7(crossDbPath);
  const dbB = openV7(crossDbPath);
  const key = 'private:cross';

  // Warm connection A caches
  ensureVecIndex(dbA, { kinds: ['episode'], force: true });
  syncFtsIndex(dbA, { force: true });

  // Connection B simulates external MCP process writing directly to SQLite (without updating A's in-memory state or FTS)
  dbB.prepare(`INSERT INTO v7_episodes (id, text, created_at, conv_key, speaker, source, platform, privacy, sensitive, l4, clarity, meta, source_hash, ingested_at)
    VALUES ('ep_ext_1', '跨进程写入的木星探测计划文档', '2026-12-30T10:00:00.000Z', ?, 'owner', 'mcp', 'mcp', 'scope', 0, 0, 'vivid', '{}', 'h_ext_1', '2026-12-30T10:00:00.000Z')`).run(key);
  const vExt = unitVec([1, 0, 0, 0]);
  upsertVec(dbB, { kind: 'episode', targetId: 'ep_ext_1', key, vec: vExt, model: 'test' });

  // Connection A should detect data_version change automatically without force:true
  const vReload = ensureVecIndex(dbA, { kinds: ['episode'], force: false });
  assert.equal(vReload.externalReloaded, true, 'vec-index should auto-reload on external write');
  const vHits = searchVecMatrix(dbA, { kind: 'episode', key, queryVec: vExt, limit: 5, minScore: 0.5 });
  assert.ok(vHits.some((h) => h.id === 'ep_ext_1'), 'external vector must be searchable from A');

  const fReload = syncFtsIndex(dbA, { force: false });
  assert.equal(fReload.rebuilt, true, 'fts-index should auto-rebuild when external process wrote unindexed row');
  const fHits = searchFtsBm25(dbA, { q: '木星探测计划', key, kinds: ['episode'] });
  assert.ok(fHits.some((h) => h.id === 'ep_ext_1'), 'external episode must be searchable in FTS5 from A');

  dbA.close();
  dbB.close();
  console.log('[PASS] P0-3 Cross-process SQLite PRAGMA data_version auto-reload (vec + fts)');
}

// 5. Dreamer: mergedNotes audit trail + drop empty-evidence LLM reflections
{
  const drDb = openV7(path.join(tmpHome, 'dreamer.sqlite'));
  const key = 'private:dream';
  const nowIso = '2026-12-30T10:00:00.000Z';
  const v = unitVec([0.8, 0.6, 0, 0]);

  drDb.prepare(`INSERT INTO v7_episodes (id, text, created_at, conv_key, speaker, source, platform, privacy, sensitive, l4, clarity, meta, source_hash, ingested_at)
    VALUES ('ep_d1', '喜欢手冲耶加雪菲', ?, ?, 'owner', 'native', 'test', 'scope', 0, 0, 'vivid', '{}', 'hd1', ?)`).run(nowIso, key, nowIso);
  drDb.prepare(`INSERT INTO v7_notes (id, statement, aspects, subjects, topics, evidence_ids, conv_key, sensitive, l4, confidence, importance, status, created_by, created_at, updated_at, clarity, meta)
    VALUES ('n_win', '用户喜欢手冲耶加雪菲咖啡', '["preference"]', '[]', '[]', '["ep_d1"]', ?, 0, 0, 0.85, 78, 'active', 'test', ?, ?, 'vivid', '{}')`).run(key, nowIso, nowIso);
  drDb.prepare(`INSERT INTO v7_notes (id, statement, aspects, subjects, topics, evidence_ids, conv_key, sensitive, l4, confidence, importance, status, created_by, created_at, updated_at, clarity, meta)
    VALUES ('n_lose', '用户平时偏爱喝耶加雪菲手冲', '["preference"]', '[]', '[]', '["ep_d1"]', ?, 0, 0, 0.70, 62, 'active', 'test', ?, ?, 'vivid', '{}')`).run(key, nowIso, nowIso);
  upsertVec(drDb, { kind: 'note', targetId: 'n_win', key, vec: v, model: 'test' });
  upsertVec(drDb, { kind: 'note', targetId: 'n_lose', key, vec: v, model: 'test' });
  ensureVecIndex(drDb, { kinds: ['note'], force: true });

  const dupRes = consolidateDuplicateNotes(drDb, { dryRun: false, minCos: 0.90 });
  assert.equal(dupRes.merged, 1);
  const winRow = drDb.prepare("SELECT meta FROM v7_notes WHERE id = 'n_win'").get();
  const winMeta = JSON.parse(winRow.meta);
  assert.ok(Array.isArray(winMeta.mergedNotes) && winMeta.mergedNotes.length === 1 && winMeta.mergedNotes[0].id === 'n_lose',
    'winner.meta.mergedNotes must preserve loser summary');

  // optionalLocalLlmDream must drop items with empty/invalid source_ids (never attach fake fallback evidence)
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/queue')) return { ok: true, json: async () => ({ queue_running: [], queue_pending: [] }) };
    return {
      ok: true,
      json: async () => ({
        response: JSON.stringify([
          { statement: '一条没有有效来源的虚构反思结论', aspect: 'fact', source_ids: ['non_existent_note'] },
          { statement: '另一条缺少来源数组的虚构结论', aspect: 'fact', source_ids: [] },
        ]),
      }),
    };
  };
  try {
    // Seed >=3 notes so optionalLocalLlmDream runs
    for (let i = 1; i <= 3; i += 1) {
      drDb.prepare(`INSERT INTO v7_notes (id, statement, aspects, subjects, topics, evidence_ids, conv_key, sensitive, l4, confidence, importance, status, created_by, created_at, updated_at, clarity, meta)
        VALUES (?, ?, '["fact"]', '[]', '[]', '["ep_d1"]', ?, 0, 0, 0.8, 70, 'active', 'test', ?, ?, 'vivid', '{}')`).run(`n_pad_${i}`, `辅助事实记录第${i}条`, key, nowIso, nowIso);
    }
    const llmRes = await optionalLocalLlmDream(drDb, {
      config: { enabled: true, model: 'mock-llm', ollamaUrl: 'http://127.0.0.1:11434' },
      embedFn: async () => null,
    });
    assert.equal(llmRes.insightsCreated, 0, 'LLM insights without valid source_ids must be dropped');
    assert.equal(drDb.prepare("SELECT COUNT(*) AS n FROM v7_notes WHERE created_by='local_dream_llm'").get().n, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
  drDb.close();
  console.log('[PASS] P0-4a Dreamer mergedNotes留痕 + zero fake-evidence LLM fallback');
}

// 6. Automaton thread auto-closure tightening (negation/hypothetical rejected, matching closed)
{
  const auDb = openV7(path.join(tmpHome, 'automaton.sqlite'));
  const key = 'private:auto';
  const vThread = unitVec([1, 0, 0, 0]);
  const vNeg = unitVec([0.95, 0.31, 0, 0]);
  const vDone = unitVec([0.78, 0.62, 0, 0]); // cos=0.78 >= 0.72 + shared topic term

  auDb.prepare(`INSERT INTO v7_threads (id, text, owner, conv_key, sensitive, l4, status, evidence_ids, created_by, created_at, updated_at, clarity, meta)
    VALUES ('th_1', '周末记得把路由器固件升级一下', 'owner', ?, 0, 0, 'open', '[]', 'test', '2026-12-20T10:00:00.000Z', '2026-12-20T10:00:00.000Z', 'vivid', '{}')`).run(key);
  upsertVec(auDb, { kind: 'thread', targetId: 'th_1', key, vec: vThread, model: 'test' });
  ensureVecIndex(auDb, { kinds: ['thread'], force: true });

  // Negation sentence MUST NOT close thread
  auDb.prepare(`INSERT INTO v7_episodes (id, text, created_at, conv_key, speaker, source, platform, privacy, sensitive, l4, clarity, meta, source_hash, ingested_at)
    VALUES ('ep_neg', '路由器固件升级还没做完，等明天再弄', '2026-12-21T10:00:00.000Z', ?, 'owner', 'native', 'test', 'scope', 0, 0, 'vivid', '{}', 'h_neg', '2026-12-21T10:00:00.000Z')`).run(key);

  const mockEmbed = async (text) => {
    if (String(text).includes('还没做完')) return vNeg;
    if (String(text).includes('已经搞定')) return vDone;
    return unitVec([0, 0, 1, 0]);
  };
  await autoDistillRecent(auDb, { embedFn: mockEmbed, maxCandidates: 10 });
  assert.equal(auDb.prepare("SELECT status FROM v7_threads WHERE id='th_1'").get().status, 'open', 'negation must NOT close thread');

  // Genuine completion with shared topic term + sim >= 0.72 MUST close thread
  auDb.prepare(`INSERT INTO v7_episodes (id, text, created_at, conv_key, speaker, source, platform, privacy, sensitive, l4, clarity, meta, source_hash, ingested_at)
    VALUES ('ep_done', '路由器固件已经搞定了，网速稳多了', '2026-12-22T10:00:00.000Z', ?, 'owner', 'native', 'test', 'scope', 0, 0, 'vivid', '{}', 'h_done', '2026-12-22T10:00:00.000Z')`).run(key);
  await autoDistillRecent(auDb, { embedFn: mockEmbed, maxCandidates: 10 });
  assert.equal(auDb.prepare("SELECT status FROM v7_threads WHERE id='th_1'").get().status, 'done', 'genuine closure should close thread');
  auDb.close();
  console.log('[PASS] P0-4b Automaton thread closure rejects negation & closes verified match');
}

// 7. Vectorless digit-template & bigram Jaccard dedupe in recallNext
{
  const dedDb = openV7(path.join(tmpHome, 'dedupe.sqlite'));
  const key = 'private:ded';
  for (let i = 1; i <= 4; i += 1) {
    const id = `ep_tpl_${i}`;
    const txt = `今天跑步打卡第${i}天，绕操场跑了${i + 2}公里感觉状态很好`;
    dedDb.prepare(`INSERT INTO v7_episodes (id, text, created_at, conv_key, speaker, source, platform, privacy, sensitive, l4, clarity, meta, source_hash, ingested_at)
      VALUES (?, ?, ?, ?, 'owner', 'native', 'test', 'scope', 0, 0, 'vivid', '{}', ?, ?)`).run(
      id, txt, `2026-12-2${i}T10:00:00.000Z`, key, `htpl${i}`, `2026-12-2${i}T10:00:00.000Z`
    );
    upsertFtsDoc(dedDb, { docId: id, kind: 'episode', convKey: key, speakerText: 'owner', bodyText: txt });
  }
  const rec = await recallNext(dedDb, { q: '跑步打卡操场状态怎么样', key, useVector: false, useRerank: false, embedFn: async () => null });
  assert.equal(rec.abstained, false);
  assert.equal(rec.counts.episodes, 1, `digit-template duplicates should collapse to 1, got ${rec.counts.episodes}`);
  dedDb.close();
  console.log('[PASS] P0-5b Vectorless digit-template & bigram Jaccard dedupe');
}

// 8. Daily auto-update checker + safe one-click updater (SHA-256 + backup + zero data touch)
{
  assert.equal(compareSemver('0.9.4', '0.9.3'), 1);
  assert.equal(compareSemver('0.9.3', '0.9.3'), 0);
  assert.equal(compareSemver('0.9.1', '0.9.3'), -1);

  const sampleSha = 'a'.repeat(64);
  assert.equal(parseExpectedSha256(`${sampleSha}  dsh-tidesign-v0.9.4.zip`, 'dsh-tidesign-v0.9.4.zip'), sampleSha);
  assert.equal(parseExpectedSha256(`SHA-256: \`${sampleSha}\``, 'dsh-tidesign-v0.9.4.zip'), sampleSha);

  const updDb = openV7(path.join(tmpHome, 'updater.sqlite'));

  // 8a. Offline silent handling
  const offRes = await checkForUpdate(updDb, {
    currentVersion: '0.9.3',
    force: true,
    fetchFn: async () => { throw new Error('ENOTFOUND'); },
  });
  assert.equal(offRes.ok, true);
  assert.equal(offRes.offline, true);
  assert.equal(offRes.hasUpdate, false);

  // 8b. 24h rate limit + autoCheck toggle
  let fetchCalls = 0;
  const mockStageRoot = path.join(tmpHome, 'mock-release-src');
  fs.mkdirSync(path.join(mockStageRoot, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(mockStageRoot, 'package.json'), JSON.stringify({ name: 'dsh-tidesign', version: '0.9.4' }));
  fs.writeFileSync(path.join(mockStageRoot, 'lib', 'index.js'), '// updated v0.9.4\n');
  fs.writeFileSync(path.join(mockStageRoot, 'lib', 'client.js'), '// updated client v0.9.4\n');
  // Put a decoy sqlite file inside the mock zip to verify the updater NEVER overwrites sqlite files!
  fs.writeFileSync(path.join(mockStageRoot, 'lib', 'poison.sqlite'), 'POISON');

  const fakeZipBuf = Buffer.from('MOCK_ZIP_BINARY_CONTENT_V094');
  const validSha = crypto.createHash('sha256').update(fakeZipBuf).digest('hex');
  const badSha = 'f'.repeat(64);
  let serveBadSha = true;

  const mockFetch = async (url) => {
    fetchCalls += 1;
    if (String(url).includes('/releases/latest')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v0.9.4',
          name: 'v0.9.4',
          body: `Release notes\nSHA-256: ${serveBadSha ? badSha : validSha}`,
          html_url: 'https://github.com/xingchenpu1029-sketch/dsh-tidesign/releases/tag/v0.9.4',
          published_at: '2026-12-31T00:00:00Z',
          assets: [
            { name: 'dsh-tidesign-v0.9.4.zip', browser_download_url: 'https://github.com/xingchenpu1029-sketch/dsh-tidesign/releases/download/v0.9.4/dsh-tidesign-v0.9.4.zip', size: fakeZipBuf.length },
          ],
        }),
      };
    }
    return { ok: true, status: 200, arrayBuffer: async () => fakeZipBuf };
  };

  const t0 = Date.parse('2026-12-31T01:00:00Z');
  const firstCheck = await checkForUpdate(updDb, { currentVersion: '0.9.3', force: true, now: t0, fetchFn: mockFetch });
  assert.equal(firstCheck.hasUpdate, true);
  assert.equal(firstCheck.latestVersion, '0.9.4');
  assert.equal(firstCheck.canOneClick, true);
  const callsAfterFirst = fetchCalls;

  // Second non-forced check 1 hour later must hit 24h cache (0 network calls)
  const cachedCheck = await checkForUpdate(updDb, { currentVersion: '0.9.3', force: false, now: t0 + 3600_000, fetchFn: mockFetch });
  assert.equal(cachedCheck.cached, true);
  assert.equal(fetchCalls, callsAfterFirst, 'must not call GitHub more than once per 24h');

  // Toggle autoCheck off
  saveUpdateConfig(updDb, { autoCheck: false });
  const offCfg = await checkForUpdate(updDb, { currentVersion: '0.9.3', force: false, now: t0 + 48 * 3600_000, fetchFn: mockFetch });
  assert.equal(offCfg.skipped, 'auto-check-disabled');
  assert.equal(fetchCalls, callsAfterFirst);
  saveUpdateConfig(updDb, { autoCheck: true });

  // 8c. Safe apply: mock installed plugin dir + user data dir
  const fakePluginDir = path.join(tmpHome, 'installed', 'dsh-tidesign');
  const fakeDataFile = path.join(tmpHome, 'memory-galaxy', 'tidesign-next.sqlite');
  fs.mkdirSync(path.join(fakePluginDir, 'lib'), { recursive: true });
  fs.mkdirSync(path.dirname(fakeDataFile), { recursive: true });
  fs.writeFileSync(path.join(fakePluginDir, 'package.json'), JSON.stringify({ name: 'dsh-tidesign', version: '0.9.3' }));
  fs.writeFileSync(path.join(fakePluginDir, 'lib', 'index.js'), '// old v0.9.3\n');
  fs.writeFileSync(fakeDataFile, 'REAL_USER_MEMORY_DB_DO_NOT_TOUCH');

  // Must reject without confirm:true
  const noConf = await applySafeUpdate(updDb, { currentVersion: '0.9.3', pluginDir: fakePluginDir, confirm: false, fetchFn: mockFetch });
  assert.equal(noConf.ok, false);
  assert.equal(noConf.error, 'confirmation_required');

  // Must reject mismatched SHA-256 and leave old plugin untouched!
  const badRes = await applySafeUpdate(updDb, {
    currentVersion: '0.9.3',
    pluginDir: fakePluginDir,
    confirm: true,
    fetchFn: mockFetch,
    extractFn: (_z, dest) => fs.cpSync(mockStageRoot, dest, { recursive: true }),
  });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.error, 'sha256_mismatch');
  assert.equal(fs.readFileSync(path.join(fakePluginDir, 'lib', 'index.js'), 'utf8'), '// old v0.9.3\n');

  // Now serve valid SHA-256 -> must back up old plugin, update code, skip poison.sqlite, leave user DB untouched!
  serveBadSha = false;
  await checkForUpdate(updDb, { currentVersion: '0.9.3', force: true, now: t0 + 5000, fetchFn: mockFetch });
  const okRes = await applySafeUpdate(updDb, {
    currentVersion: '0.9.3',
    pluginDir: fakePluginDir,
    confirm: true,
    fetchFn: mockFetch,
    extractFn: (_z, dest) => fs.cpSync(mockStageRoot, dest, { recursive: true }),
  });
  assert.equal(okRes.ok, true, JSON.stringify(okRes));
  assert.equal(okRes.toVersion, '0.9.4');
  assert.equal(okRes.dataTouched, false);
  assert.equal(okRes.requiresRestart, true);
  assert.ok(fs.existsSync(path.join(okRes.backupDir, 'lib', 'index.js')), 'backup must exist');
  assert.equal(fs.readFileSync(path.join(okRes.backupDir, 'lib', 'index.js'), 'utf8'), '// old v0.9.3\n');
  assert.equal(fs.readFileSync(path.join(fakePluginDir, 'lib', 'index.js'), 'utf8'), '// updated v0.9.4\n');
  assert.equal(fs.existsSync(path.join(fakePluginDir, 'lib', 'poison.sqlite')), false, 'sqlite files must never be copied');
  assert.equal(fs.readFileSync(fakeDataFile, 'utf8'), 'REAL_USER_MEMORY_DB_DO_NOT_TOUCH', 'user memory DB must never be touched');

  const stFinal = getUpdateStatus(updDb, { currentVersion: '0.9.3' });
  assert.ok(stFinal.aiUpgradePrompt.includes(validSha));
  updDb.close();
  console.log('[PASS] P1-7 Daily auto-update checker + SHA-256 verified safe one-click updater');
}

try {
  fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
} catch {}
console.log('\nALL P0 & UPDATER TESTS PASSED!');
