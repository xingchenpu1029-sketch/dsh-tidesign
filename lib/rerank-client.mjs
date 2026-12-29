// rerank-client.mjs —— 本地 0-VRAM CPU ONNX Cross-Encoder Reranker 客户端（mmarco-mMiniLMv2-L12-H384-qint8）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { getRuntimeConfig } from './runtime-config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_RERANK_PORT = Number(process.env.TIDESIGN_RERANK_PORT || 18766);
export const DEFAULT_RERANK_MODEL = process.env.TIDESIGN_RERANK_MODEL || 'mmarco-mMiniLMv2-L12-H384-qint8';
export const DEFAULT_RUNTIME_DIR = path.resolve(HERE, '..', 'optional', 'reranker');

const CONF_TTL_MS = 30_000;
const SPAWN_COOLDOWN_MS = 15_000;

let _conf = null;
let _confAt = 0;
let _confEnvKey = '';
const _lastSpawnByServer = new Map();

function discoveryPaths() {
  const cfg = getRuntimeConfig();
  const list = [];
  if (process.env.TIDESIGN_RERANK_JSON) {
    list.push(process.env.TIDESIGN_RERANK_JSON);
  }
  list.push(path.join(cfg.home, 'reranker-service.json'));
  const homes = [process.env.USERPROFILE, os.homedir()].filter(Boolean);
  for (const home of homes) {
    list.push(path.join(home, '.dsh', 'memory-galaxy', 'reranker-service.json'));
  }
  return [...new Set(list)];
}

export function loadRerankConf() {
  const cfg = getRuntimeConfig();
  if (cfg.reranker.url) {
    return {
      url: cfg.reranker.url,
      port: null,
      token: cfg.reranker.token || '',
      model: cfg.reranker.model || DEFAULT_RERANK_MODEL,
      pid: null,
      updatedAt: null,
      from: 'runtime-config',
    };
  }
  for (const filePath of discoveryPaths()) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const data = JSON.parse(raw);
      if (data && Number(data.port) > 0) {
        const port = Number(data.port);
        return {
          url: `http://127.0.0.1:${port}`,
          port,
          token: String(data.token || ''),
          model: String(data.model || DEFAULT_RERANK_MODEL),
          pid: data.pid != null ? Number(data.pid) : null,
          updatedAt: data.updatedAt || null,
          from: filePath,
        };
      }
    } catch {
      // Try next discovery candidate.
    }
  }

  const fallbackPort = Number(process.env.TIDESIGN_RERANK_PORT || DEFAULT_RERANK_PORT);
  return {
    url: `http://127.0.0.1:${fallbackPort}`,
    port: fallbackPort,
    token: String(process.env.TIDESIGN_RERANK_TOKEN || ''),
    model: String(process.env.TIDESIGN_RERANK_MODEL || DEFAULT_RERANK_MODEL),
    pid: null,
    updatedAt: null,
    from: null,
  };
}

export function currentRerankConf({ fresh = false } = {}) {
  const now = Date.now();
  const envKey = process.env.TIDESIGN_RERANK_JSON || '';
  if (!fresh && _conf && _confEnvKey === envKey && now - _confAt < CONF_TTL_MS) {
    return _conf;
  }
  _conf = loadRerankConf();
  _confAt = now;
  _confEnvKey = envKey;
  return _conf;
}

async function fetchHealth(conf, timeout) {
  const t0 = Date.now();
  const res = await fetch(`${conf.url}/health`, {
    method: 'GET',
    signal: AbortSignal.timeout(timeout),
  });
  const data = await res.json().catch(() => ({}));
  const lastMs = Date.now() - t0;
  if (res.ok && data && data.ok !== false && data.ready !== false) {
    return {
      up: true,
      lastMs,
      model: String(data.model || conf.model || DEFAULT_RERANK_MODEL),
      port: conf.port,
      provider: String(data.provider || 'CPUExecutionProvider'),
    };
  }
  return {
    up: false,
    lastMs,
    model: conf.model || DEFAULT_RERANK_MODEL,
    port: conf.port,
    provider: null,
  };
}

export async function probeReranker({ timeout = 800, conf = null, fresh = false } = {}) {
  const activeConf = conf || currentRerankConf({ fresh });
  const t0 = Date.now();
  try {
    return await fetchHealth(activeConf, timeout);
  } catch {
    if (!conf && !fresh) {
      const reloaded = currentRerankConf({ fresh: true });
      if (reloaded.url !== activeConf.url) {
        try {
          return await fetchHealth(reloaded, timeout);
        } catch {
          return {
            up: false,
            lastMs: Date.now() - t0,
            model: reloaded.model || DEFAULT_RERANK_MODEL,
            port: reloaded.port,
            provider: null,
          };
        }
      }
    }
    return {
      up: false,
      lastMs: Date.now() - t0,
      model: activeConf.model || DEFAULT_RERANK_MODEL,
      port: activeConf.port,
      provider: null,
    };
  }
}

async function postRerankJson(endpointPath, payload, { timeout, conf = null, retryOn401 = true } = {}) {
  const activeConf = conf || currentRerankConf();
  const res = await fetch(`${activeConf.url}${endpointPath}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(activeConf.token ? { authorization: `Bearer ${activeConf.token}` } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeout),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    if (res.status === 401 && retryOn401) {
      const refreshed = currentRerankConf({ fresh: true });
      return postRerankJson(endpointPath, payload, {
        timeout,
        conf: refreshed,
        retryOn401: false,
      });
    }
    const detail = data.error || res.statusText || 'request failed';
    throw new Error(`reranker ${res.status}: ${detail}`);
  }

  return { data, conf: activeConf };
}

export async function rerankDocuments(
  query,
  documents,
  { timeout = 1200, maxLength = 256, topN = null, conf = null, retryOn401 = true } = {},
) {
  const activeConf = conf || currentRerankConf();
  if (!Array.isArray(documents) || documents.length === 0) {
    return {
      ok: true,
      results: [],
      took_ms: 0,
      model: activeConf.model || DEFAULT_RERANK_MODEL,
    };
  }

  const payload = {
    query: String(query ?? ''),
    documents: documents.map((doc) => String(doc ?? '')),
    max_length: Math.max(16, Math.min(512, Math.floor(Number(maxLength) || 256))),
  };
  if (topN != null && Number(topN) > 0) {
    payload.top_n = Math.floor(Number(topN));
  }

  const { data, conf: usedConf } = await postRerankJson('/v1/rerank', payload, {
    timeout,
    conf: activeConf,
    retryOn401,
  });

  return {
    ok: true,
    results: Array.isArray(data.results) ? data.results : [],
    took_ms: Number(data.took_ms) || 0,
    model: String(data.model || usedConf.model || DEFAULT_RERANK_MODEL),
  };
}

export async function scorePairs(
  pairs,
  { timeout = 3000, maxLength = 256, conf = null, retryOn401 = true } = {},
) {
  const activeConf = conf || currentRerankConf();
  if (!Array.isArray(pairs) || pairs.length === 0) {
    return {
      ok: true,
      scores: [],
      took_ms: 0,
      model: activeConf.model || DEFAULT_RERANK_MODEL,
    };
  }

  const normalizedPairs = pairs.map((pair) => [
    String(pair?.[0] ?? ''),
    String(pair?.[1] ?? ''),
  ]);
  const payload = {
    pairs: normalizedPairs,
    max_length: Math.max(16, Math.min(512, Math.floor(Number(maxLength) || 256))),
  };

  const { data, conf: usedConf } = await postRerankJson('/v1/score_pairs', payload, {
    timeout,
    conf: activeConf,
    retryOn401,
  });

  return {
    ok: true,
    scores: Array.isArray(data.scores) ? data.scores : [],
    took_ms: Number(data.took_ms) || 0,
    model: String(data.model || usedConf.model || DEFAULT_RERANK_MODEL),
  };
}

function resolveModelFile(runtimeDir, explicitModelPath) {
  if (explicitModelPath) {
    return fs.existsSync(explicitModelPath) ? explicitModelPath : null;
  }
  const candidates = [
    path.join(runtimeDir, 'model-minilm', 'model.onnx'),
    path.join(runtimeDir, 'model-minilm', 'model_int8.onnx'),
    path.join(runtimeDir, 'model', 'model_int8.onnx'),
    path.join(runtimeDir, 'model', 'onnx', 'model_int8.onnx'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export async function ensureRerankerRunning({
  pythonPath = null,
  serverPath = null,
  modelPath = null,
  timeout = 800,
} = {}) {
  const probe = await probeReranker({ timeout, fresh: true });
  if (probe.up) {
    return { up: true, started: false, reason: 'already_running', pid: null, probe };
  }

  const cfg = getRuntimeConfig();
  const runtimeDir = process.env.TIDESIGN_RERANK_DIR || cfg.reranker.runtimeDir || DEFAULT_RUNTIME_DIR;
  const pyCandidates = [
    path.join(runtimeDir, 'venv', 'Scripts', 'pythonw.exe'),
    path.join(runtimeDir, 'venv', 'Scripts', 'python.exe'),
    path.join(runtimeDir, 'venv', 'bin', 'python3'),
    path.join(runtimeDir, 'venv', 'bin', 'python'),
  ];
  const resolvedPython = pythonPath || pyCandidates.find((p) => fs.existsSync(p)) || pyCandidates[0];
  const resolvedServer = serverPath || path.join(runtimeDir, 'server.py');
  const modelBaseDir = serverPath ? path.dirname(resolvedServer) : runtimeDir;
  const resolvedModel =
    resolveModelFile(modelBaseDir, modelPath) ||
    (serverPath && !modelPath ? resolveModelFile(runtimeDir, null) : null);

  const missing = [];
  if (!fs.existsSync(resolvedPython)) missing.push(resolvedPython);
  if (!fs.existsSync(resolvedServer)) missing.push(resolvedServer);
  if (!resolvedModel) {
    missing.push(modelPath || path.join(runtimeDir, 'model', 'model_int8.onnx'));
  }

  if (missing.length > 0) {
    return { up: false, started: false, reason: 'missing_assets', missing, pid: null, probe };
  }

  const now = Date.now();
  const lastSpawn = _lastSpawnByServer.get(resolvedServer) || 0;
  if (now - lastSpawn < SPAWN_COOLDOWN_MS) {
    return { up: false, started: false, reason: 'spawn_cooldown', pid: null, probe };
  }
  _lastSpawnByServer.set(resolvedServer, now);

  try {
    const child = spawn(resolvedPython, [resolvedServer], {
      cwd: path.dirname(resolvedServer),
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: { ...process.env },
    });
    child.on('error', () => {});
    child.unref();
    return { up: false, started: true, reason: 'spawned', pid: child.pid ?? null, probe };
  } catch (err) {
    _lastSpawnByServer.delete(resolvedServer);
    return {
      up: false,
      started: false,
      reason: 'spawn_error',
      error: String(err?.message || err),
      pid: null,
      probe,
    };
  }
}
