// updater.mjs —— 潮信 TideSign 插件内每日自动检更新 + 安全一键更新引擎（零外部依赖）
// 安全红线：
//   1. 每 24 小时最多静默探测一次 GitHub Latest Release（3s 超时，断网静默，支持关闭开关）；
//   2. 一键更新必须先完整备份旧插件目录、下载 Release zip 并严格校验 64 位 SHA-256；
//   3. 仅覆盖白名单插件代码文件，绝不触碰 ~/.dsh/memory-galaxy/ 数据库或用户配置文件；
//   4. 始终附带「复制给 AI 帮我升级」兜底指令。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getMeta, setMeta } from './schema.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PLUGIN_ROOT = path.resolve(HERE, '..');
export const DEFAULT_UPDATE_REPO = process.env.TIDESIGN_UPDATE_REPO || 'xingchenpu1029-sketch/dsh-tidesign';
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_CHECK_TIMEOUT_MS = 3000;

const ALLOWED_DOWNLOAD_HOST_RE = /^https:\/\/(?:github\.com|objects\.githubusercontent\.com|release-assets\.githubusercontent\.com|codeload\.github\.com)\//i;
const SAFE_PLUGIN_ENTRIES = [
  'package.json',
  'cordis.patch.yml',
  'LICENSE',
  'README.md',
  'CHANGELOG.md',
  'INSTALL-FOR-AI.md',
  'install.ps1',
  'install.sh',
  'tidesign.config.example.json',
  'lib',
  'assets',
  'mcp',
  'scripts',
  'optional',
  'test',
];

function safeJson(raw, fallback) {
  try {
    const v = JSON.parse(String(raw || ''));
    return v && typeof v === 'object' ? v : fallback;
  } catch {
    return fallback;
  }
}

export function normalizeVersion(v) {
  return String(v || '').trim().replace(/^v/i, '');
}

export function compareSemver(a, b) {
  const pa = normalizeVersion(a).split('-')[0].split('.').map((n) => Number(n) || 0);
  const pb = normalizeVersion(b).split('-')[0].split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < 3; i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export function getUpdateConfig(db) {
  const envOff = process.env.TIDESIGN_AUTO_UPDATE_CHECK === '0' || process.env.TIDESIGN_AUTO_UPDATE_CHECK === 'false';
  const saved = db ? safeJson(getMeta(db, 'update_config'), {}) : {};
  const autoCheck = envOff ? false : (saved.autoCheck !== false);
  return {
    autoCheck,
    repo: String(saved.repo || DEFAULT_UPDATE_REPO).trim() || DEFAULT_UPDATE_REPO,
    envDisabled: envOff,
  };
}

export function saveUpdateConfig(db, patch = {}) {
  const cur = getUpdateConfig(db);
  const next = {
    autoCheck: patch.autoCheck !== undefined ? Boolean(patch.autoCheck) : cur.autoCheck,
    repo: typeof patch.repo === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(patch.repo.trim())
      ? patch.repo.trim()
      : cur.repo,
    updatedAt: new Date().toISOString(),
  };
  if (db) setMeta(db, 'update_config', JSON.stringify(next));
  return getUpdateConfig(db);
}

export function getCachedRelease(db) {
  if (!db) return null;
  const c = safeJson(getMeta(db, 'update_cache'), null);
  return c && typeof c === 'object' ? c : null;
}

function saveCachedRelease(db, payload) {
  if (!db) return;
  setMeta(db, 'update_cache', JSON.stringify(payload));
}

export function parseExpectedSha256(text, assetName = '') {
  const src = String(text || '');
  if (!src) return null;
  const escaped = assetName ? assetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '';
  if (escaped) {
    const namedRe = new RegExp(`\\b([a-f0-9]{64})\\b\\s+\\*?${escaped}\\b`, 'i');
    const m1 = src.match(namedRe);
    if (m1) return m1[1].toLowerCase();
    const afterRe = new RegExp(`${escaped}[^a-f0-9]{0,60}\\b([a-f0-9]{64})\\b`, 'i');
    const m2 = src.match(afterRe);
    if (m2) return m2[1].toLowerCase();
  }
  const labeled = src.match(/sha-?256\s*[:：=]\s*`?([a-f0-9]{64})`?/i);
  if (labeled) return labeled[1].toLowerCase();
  const bareLine = src.match(/^\s*([a-f0-9]{64})\s+\*?dsh-tidesign-[^\s]+\.zip\s*$/im);
  if (bareLine) return bareLine[1].toLowerCase();
  return null;
}

export function buildAiUpgradePrompt({ currentVersion, latestVersion, repo = DEFAULT_UPDATE_REPO, zipUrl = '', expectedSha256 = '' } = {}) {
  const target = latestVersion ? `v${normalizeVersion(latestVersion)}` : '最新版';
  const lines = [
    `请帮我安全升级本机的「潮信 TideSign」插件（当前 v${normalizeVersion(currentVersion)} → ${target}，仓库 https://github.com/${repo}）：`,
    '1. 先备份现有插件代码目录（例如 dsh-tidesign.bak-日期），绝不要动 ~/.dsh/memory-galaxy/ 目录里的任何 .sqlite 数据库或 tidesign.config.json 配置；',
    zipUrl
      ? `2. 下载官方 Release 压缩包：${zipUrl}`
      : `2. 从 https://github.com/${repo}/releases/latest 下载免 Git 压缩包 dsh-tidesign-${target}.zip；`,
    expectedSha256
      ? `3. 严格校验压缩包 SHA-256 必须等于 ${expectedSha256}；`
      : '3. 严格比对 Release 页面公布的 SHA256SUMS.txt 校验和；',
    '4. 校验通过后仅覆盖插件代码文件（lib / assets / mcp / scripts / package.json 等），完成后提醒我重启 DSH 或独立服务生效。',
  ];
  return lines.join('\n');
}

export async function checkForUpdate(db, {
  currentVersion = '0.9.2',
  force = false,
  timeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
  now = Date.now(),
  fetchFn = globalThis.fetch,
} = {}) {
  const cfg = getUpdateConfig(db);
  const cached = getCachedRelease(db);

  if (!force) {
    if (!cfg.autoCheck) {
      return formatStatus(currentVersion, cfg, cached, { skipped: 'auto-check-disabled' });
    }
    const lastMs = cached?.checkedAt ? Date.parse(cached.checkedAt) : 0;
    if (Number.isFinite(lastMs) && lastMs > 0 && now - lastMs < CHECK_INTERVAL_MS) {
      return formatStatus(currentVersion, cfg, cached, { cached: true });
    }
  }

  const apiUrl = `https://api.github.com/repos/${cfg.repo}/releases/latest`;
  try {
    const res = await fetchFn(apiUrl, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': `dsh-tidesign/${normalizeVersion(currentVersion)}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res || !res.ok) {
      const nextCache = {
        ...(cached || {}),
        checkedAt: new Date(now).toISOString(),
        lastError: `HTTP ${res?.status || 'network'}`,
      };
      saveCachedRelease(db, nextCache);
      return formatStatus(currentVersion, cfg, nextCache, { offline: true });
    }

    const rel = await res.json();
    const tag = String(rel?.tag_name || '').trim();
    const latestVersion = normalizeVersion(tag);
    const assets = Array.isArray(rel?.assets) ? rel.assets : [];
    const zipAsset = assets.find((a) => /dsh-tidesign.*\.zip$/i.test(String(a?.name || '')))
      || assets.find((a) => /\.zip$/i.test(String(a?.name || '')));
    const shaAsset = assets.find((a) => /(?:sha256|checksum)/i.test(String(a?.name || '')));

    let expectedSha256 = parseExpectedSha256(rel?.body || '', zipAsset?.name || '');
    if (!expectedSha256 && shaAsset?.browser_download_url) {
      try {
        const sr = await fetchFn(shaAsset.browser_download_url, {
          headers: { 'user-agent': `dsh-tidesign/${normalizeVersion(currentVersion)}` },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (sr && sr.ok) {
          const shaText = await sr.text();
          expectedSha256 = parseExpectedSha256(shaText, zipAsset?.name || '');
        }
      } catch { /* best effort */ }
    }

    const nextCache = {
      checkedAt: new Date(now).toISOString(),
      repo: cfg.repo,
      tag,
      latestVersion,
      name: String(rel?.name || tag || '').slice(0, 120),
      notes: String(rel?.body || '').slice(0, 4000),
      htmlUrl: String(rel?.html_url || `https://github.com/${cfg.repo}/releases/latest`),
      publishedAt: rel?.published_at || null,
      zipName: zipAsset?.name || '',
      zipUrl: zipAsset?.browser_download_url || '',
      zipSize: Number(zipAsset?.size) || 0,
      expectedSha256: expectedSha256 || '',
      lastError: null,
    };
    saveCachedRelease(db, nextCache);
    return formatStatus(currentVersion, cfg, nextCache, { fresh: true });
  } catch (err) {
    const nextCache = {
      ...(cached || {}),
      checkedAt: new Date(now).toISOString(),
      lastError: String(err?.name === 'TimeoutError' ? 'timeout' : (err?.message || 'offline')).slice(0, 120),
    };
    saveCachedRelease(db, nextCache);
    return formatStatus(currentVersion, cfg, nextCache, { offline: true });
  }
}

function formatStatus(currentVersion, cfg, cached, extra = {}) {
  const cur = normalizeVersion(currentVersion);
  const latest = cached?.latestVersion ? normalizeVersion(cached.latestVersion) : null;
  const hasUpdate = Boolean(latest && compareSemver(latest, cur) > 0);
  const canOneClick = Boolean(hasUpdate && cached?.zipUrl && /^[a-f0-9]{64}$/i.test(String(cached?.expectedSha256 || '')));
  return {
    ok: true,
    currentVersion: cur,
    latestVersion: latest,
    hasUpdate,
    canOneClick,
    autoCheck: cfg.autoCheck,
    envDisabled: cfg.envDisabled,
    repo: cfg.repo,
    checkedAt: cached?.checkedAt || null,
    release: latest ? {
      tag: cached.tag || `v${latest}`,
      name: cached.name || `v${latest}`,
      notes: cached.notes || '',
      htmlUrl: cached.htmlUrl || `https://github.com/${cfg.repo}/releases/latest`,
      publishedAt: cached.publishedAt || null,
      zipName: cached.zipName || '',
      zipUrl: cached.zipUrl || '',
      zipSize: cached.zipSize || 0,
      expectedSha256: cached.expectedSha256 || '',
    } : null,
    lastError: cached?.lastError || null,
    aiUpgradePrompt: buildAiUpgradePrompt({
      currentVersion: cur,
      latestVersion: latest || cur,
      repo: cfg.repo,
      zipUrl: cached?.zipUrl || '',
      expectedSha256: cached?.expectedSha256 || '',
    }),
    ...extra,
  };
}

export function getUpdateStatus(db, { currentVersion = '0.9.2' } = {}) {
  return formatStatus(currentVersion, getUpdateConfig(db), getCachedRelease(db));
}

function copySafeEntries(srcDir, dstDir) {
  const copied = [];
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of SAFE_PLUGIN_ENTRIES) {
    const src = path.join(srcDir, entry);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(dstDir, entry);
    fs.cpSync(src, dst, {
      recursive: true,
      force: true,
      filter: (p) => {
        const base = path.basename(p).toLowerCase();
        if (base === 'node_modules' || base === '.git') return false;
        if (/\.sqlite(?:-wal|-shm)?$/i.test(base)) return false;
        if (base === 'tidesign.config.json') return false;
        return true;
      },
    });
    copied.push(entry);
  }
  return copied;
}

function defaultExtractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === 'win32') {
    const psZip = zipPath.replace(/'/g, "''");
    const psDst = destDir.replace(/'/g, "''");
    execFileSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Expand-Archive -LiteralPath '${psZip}' -DestinationPath '${psDst}' -Force`,
    ], { stdio: 'pipe', timeout: 60000, windowsHide: true });
  } else {
    try {
      execFileSync('unzip', ['-q', '-o', zipPath, '-d', destDir], { stdio: 'pipe', timeout: 60000 });
    } catch {
      execFileSync('tar', ['-xf', zipPath, '-C', destDir], { stdio: 'pipe', timeout: 60000 });
    }
  }
}

function locateExtractedRoot(stageDir) {
  if (fs.existsSync(path.join(stageDir, 'package.json'))) return stageDir;
  const entries = fs.readdirSync(stageDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  for (const d of entries) {
    const sub = path.join(stageDir, d.name);
    if (fs.existsSync(path.join(sub, 'package.json'))) return sub;
  }
  return null;
}

export async function applySafeUpdate(db, {
  currentVersion = '0.9.2',
  pluginDir = DEFAULT_PLUGIN_ROOT,
  confirm = false,
  allowSameVersion = false,
  allowCustomOrigin = false,
  timeoutMs = 30000,
  fetchFn = globalThis.fetch,
  extractFn = defaultExtractZip,
} = {}) {
  if (confirm !== true) {
    return { ok: false, error: 'confirmation_required', message: '请确认后再执行一键安全更新（confirm: true）' };
  }

  let status = getUpdateStatus(db, { currentVersion });
  if (!status.release?.zipUrl || !status.release?.expectedSha256) {
    status = await checkForUpdate(db, { currentVersion, force: true, fetchFn });
  }

  if (!status.release?.zipUrl) {
    return { ok: false, error: 'no_release_zip', message: '未找到可用的官方 Release 压缩包，请使用「复制给 AI 帮我升级」或手动下载。', status };
  }
  if (!allowSameVersion && !status.hasUpdate) {
    return { ok: false, error: 'already_up_to_date', message: `当前已是最新版本 v${status.currentVersion}`, status };
  }
  const expectedSha = String(status.release.expectedSha256 || '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
    return { ok: false, error: 'missing_sha256', message: '该 Release 未提供合法 SHA-256 校验值，为保证安全已拒绝自动覆盖。', status };
  }
  if (!allowCustomOrigin && !ALLOWED_DOWNLOAD_HOST_RE.test(status.release.zipUrl)) {
    return { ok: false, error: 'untrusted_download_host', message: '下载地址不属于受信任的 GitHub 官方域，已拦截。', status };
  }

  const resolvedPluginDir = path.resolve(pluginDir);
  if (!fs.existsSync(path.join(resolvedPluginDir, 'package.json'))) {
    return { ok: false, error: 'invalid_plugin_dir', message: '当前插件目录校验失败，未执行任何覆盖。' };
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidesign-update-'));
  try {
    const res = await fetchFn(status.release.zipUrl, {
      headers: { 'user-agent': `dsh-tidesign/${status.currentVersion}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res || !res.ok) {
      return { ok: false, error: 'download_failed', message: `下载更新包失败（HTTP ${res?.status || 'network'}）` };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const actualSha = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
    if (actualSha !== expectedSha) {
      return {
        ok: false,
        error: 'sha256_mismatch',
        message: '下载包 SHA-256 校验失败，已中止更新，原插件与记忆库均未改动。',
        expectedSha256: expectedSha,
        actualSha256: actualSha,
      };
    }

    const zipPath = path.join(workDir, 'release.zip');
    const stageDir = path.join(workDir, 'stage');
    fs.writeFileSync(zipPath, buf);
    extractFn(zipPath, stageDir);

    const extractedRoot = locateExtractedRoot(stageDir);
    if (!extractedRoot) {
      return { ok: false, error: 'invalid_archive', message: '解压后未找到 package.json，已中止更新。' };
    }
    const newPkg = safeJson(fs.readFileSync(path.join(extractedRoot, 'package.json'), 'utf8'), null);
    if (!newPkg || newPkg.name !== 'dsh-tidesign' || !fs.existsSync(path.join(extractedRoot, 'lib', 'index.js'))) {
      return { ok: false, error: 'invalid_package', message: '更新包结构校验不通过（非 dsh-tidesign 插件包），已中止更新。' };
    }

    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
    const backupDir = path.join(path.dirname(resolvedPluginDir), `${path.basename(resolvedPluginDir)}.bak-${stamp}`);
    copySafeEntries(resolvedPluginDir, backupDir);
    const updatedEntries = copySafeEntries(extractedRoot, resolvedPluginDir);

    return {
      ok: true,
      fromVersion: status.currentVersion,
      toVersion: normalizeVersion(newPkg.version || status.latestVersion),
      sha256: actualSha,
      backupDir,
      updatedEntries,
      dataTouched: false,
      requiresRestart: true,
      message: `已安全更新至 v${normalizeVersion(newPkg.version || status.latestVersion)}（原代码已备份至 ${path.basename(backupDir)}，记忆库零改动）。请重启 DSH 或独立服务生效。`,
    };
  } catch (err) {
    return {
      ok: false,
      error: 'update_exception',
      message: String(err?.message || err).slice(0, 240),
    };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); } catch {}
  }
}
