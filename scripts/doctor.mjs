#!/usr/bin/env node
/**
 * 潮信 TideSign 一键体检脚本（支持人类可读输出与 --json 机器输出，方便 AI 安装器自检）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getRuntimeConfig } from '../lib/runtime-config.mjs';
import { openV7 } from '../lib/store.mjs';
import { uiStats } from '../lib/compat.mjs';
import { loadEmbedConf, embedTexts } from '../lib/embed-client.mjs';
import { probeReranker } from '../lib/rerank-client.mjs';
import { TIDESIGN_VERSION } from '../lib/utils.mjs';

const JSON_MODE = process.argv.includes('--json');

function checkNode() {
  const [maj, min] = process.versions.node.split('.').map(Number);
  const ok = maj > 22 || (maj === 22 && min >= 5);
  return { ok, version: process.versions.node, requirement: '>=22.5.0 (built-in node:sqlite)' };
}

function checkDb(dbPath) {
  try {
    const db = openV7(dbPath);
    const qc = db.prepare('PRAGMA quick_check').get()?.quick_check || 'unknown';
    const fts = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='v7_fts'").get());
    const stats = uiStats(db);
    db.close();
    return { ok: qc === 'ok', path: dbPath, quickCheck: qc, fts5: fts, total: stats.total, notes: stats.kinds.note, threads: stats.kinds.thread, episodes: stats.vectors };
  } catch (e) {
    return { ok: false, path: dbPath, error: String(e?.message || e) };
  }
}

function checkDshMount() {
  const home = process.env.USERPROFILE || os.homedir();
  const profilePkg = path.join(home, '.dsh', 'profiles', 'desktop', 'package.json');
  const pluginDir = path.join(home, '.dsh', 'plugins', 'dsh-tidesign');
  const modDir = path.join(home, '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-tidesign');
  if (!fs.existsSync(profilePkg)) {
    return { installedInDsh: false, reason: 'dsh_desktop_profile_not_found', hint: '未检测到 DSH 桌面端配置；你也可以直接用 npm start + MCP 独立运行！' };
  }
  let registered = false;
  try {
    const pkg = JSON.parse(fs.readFileSync(profilePkg, 'utf8'));
    registered = Boolean(pkg?.dependencies?.['dsh-tidesign'])
      && Array.isArray(pkg?.dsh?.profile?.bundles)
      && pkg.dsh.profile.bundles.includes('dsh-tidesign');
  } catch { /* ignore */ }
  return {
    installedInDsh: fs.existsSync(modDir) && registered,
    pluginDirExists: fs.existsSync(pluginDir),
    nodeModulesExists: fs.existsSync(modDir),
    packageRegistered: registered,
    profilePkg,
  };
}

async function checkEmbedding() {
  const conf = loadEmbedConf();
  const t0 = Date.now();
  try {
    const r = await embedTexts(['tidesign doctor probe'], { conf, timeout: 2500 });
    return { up: true, optional: true, url: conf.url, model: r.model || conf.model, dim: r.dim, ms: Date.now() - t0 };
  } catch (e) {
    return {
      up: false,
      optional: true,
      url: conf.url,
      model: conf.model,
      hint: '未检测到本地语义向量服务，当前自动运行在「纯词面 FTS5 + 实体图谱」模式（完全可用）。如需语义搜索，安装 Ollama 后执行 ollama pull bge-m3 即可。',
      detail: String(e?.message || e).slice(0, 120),
    };
  }
}

async function checkReranker() {
  const r = await probeReranker({ timeout: 1500, fresh: true }).catch(() => ({ up: false }));
  return {
    up: Boolean(r?.up),
    optional: true,
    model: r?.model || 'mmarco-mMiniLMv2-L12-H384-v1',
    ms: r?.lastMs ?? null,
    hint: r?.up ? '0 显存 CPU 交叉精排已在线' : '未启用可选 CPU 精排（不影响正常使用；如需进阶精排见 optional/reranker/README.md）',
  };
}

async function main() {
  const cfg = getRuntimeConfig({ fresh: true });
  const nodeRes = checkNode();
  const dbRes = checkDb(cfg.dbPath);
  const dshRes = checkDshMount();
  const [embRes, rrRes] = await Promise.all([checkEmbedding(), checkReranker()]);

  const report = {
    ok: nodeRes.ok && dbRes.ok,
    version: TIDESIGN_VERSION,
    platform: process.platform,
    config: {
      home: cfg.home,
      configFileExists: fs.existsSync(cfg.configPath),
      defaultKey: cfg.defaultKey,
      personaName: cfg.personaName,
      ownerName: cfg.ownerName,
    },
    node: nodeRes,
    database: dbRes,
    dsh: dshRes,
    embedding: embRes,
    reranker: rrRes,
  };

  if (JSON_MODE) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  }

  console.log(`\n=== 潮信 TideSign v${TIDESIGN_VERSION} 环境体检 ===\n`);
  console.log(`[${nodeRes.ok ? 'OK  ' : 'FAIL'}] Node.js       : v${nodeRes.version}（要求 ${nodeRes.requirement}）`);
  console.log(`[${dbRes.ok ? 'OK  ' : 'FAIL'}] SQLite 记忆库 : ${dbRes.ok ? `quick_check=${dbRes.quickCheck} · FTS5=${dbRes.fts5 ? '开启' : '降级'} · 共 ${dbRes.total} 条` : dbRes.error}`);
  console.log(`       路径          : ${cfg.dbPath}`);
  console.log(`[${dshRes.installedInDsh ? 'OK  ' : 'INFO'}] DSH 插件挂载  : ${dshRes.installedInDsh ? '已挂载到桌面端' : (dshRes.hint || '尚未安装到 DSH（可运行 install.ps1 / install.sh）')}`);
  console.log(`[${embRes.up ? 'OK  ' : 'OPT '}] 语义向量服务  : ${embRes.up ? `${embRes.model} (${embRes.dim}d · ${embRes.ms}ms)` : embRes.hint}`);
  console.log(`[${rrRes.up ? 'OK  ' : 'OPT '}] CPU 交叉精排  : ${rrRes.up ? `${rrRes.model} (${rrRes.ms}ms)` : rrRes.hint}`);
  console.log(`\n总体结果：${report.ok ? '✅ 核心能力全部就绪！' : '❌ 核心检查未通过，请查看上方 FAIL 项。'}\n`);
  process.exit(report.ok ? 0 : 1);
}

main();
