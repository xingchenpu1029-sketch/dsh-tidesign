// embed-client.mjs —— 通用本地 / 兼容 OpenAI 协议的向量服务客户端（支持 Ollama / 任意 /v1/embeddings）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getRuntimeConfig } from './runtime-config.mjs';

export const DEFAULT_MODEL = process.env.TIDESIGN_EMBED_MODEL || process.env.MG_EMBED_MODEL || 'bge-m3';

function discoveryPaths() {
  const cfg = getRuntimeConfig();
  const list = [];
  if (process.env.TIDESIGN_EMBED_JSON) list.push(process.env.TIDESIGN_EMBED_JSON);
  if (process.env.SURFCORE_EMBEDDING_JSON) list.push(process.env.SURFCORE_EMBEDDING_JSON);
  list.push(path.join(cfg.home, 'embedding-service.json'));
  for (const home of [os.homedir(), process.env.USERPROFILE]) {
    if (home) {
      list.push(path.join(home, '.dsh', 'memory-galaxy', 'embedding-service.json'));
      list.push(path.join(home, '.dsh', 'surfcore', 'embedding-service.json'));
    }
  }
  return [...new Set(list)];
}

function normalizeEndpoint(url) {
  const clean = String(url || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/v1\/embeddings$/i.test(clean) || /\/api\/embed$/i.test(clean)) return clean;
  return clean + '/v1/embeddings';
}

export function loadEmbedConf() {
  const cfg = getRuntimeConfig();
  if (cfg.embedding.url) {
    return {
      url: normalizeEndpoint(cfg.embedding.url),
      token: cfg.embedding.token || '',
      model: cfg.embedding.model || DEFAULT_MODEL,
      from: 'runtime-config',
    };
  }
  for (const p of discoveryPaths()) {
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (j && (j.url || j.port)) {
        const base = j.url ? String(j.url) : `http://127.0.0.1:${j.port}`;
        return {
          url: normalizeEndpoint(base),
          token: String(j.token || ''),
          model: String(j.model || cfg.embedding.model || DEFAULT_MODEL),
          from: p,
        };
      }
    } catch { /* try next */ }
  }
  // 默认指向本机标准 Ollama OpenAI 兼容端点；未启动时自动优雅降级为纯词面 + 图谱检索
  return {
    url: 'http://127.0.0.1:11434/v1/embeddings',
    token: cfg.embedding.token || '',
    model: cfg.embedding.model || DEFAULT_MODEL,
    from: 'ollama-default',
  };
}

let _conf = null;
let _confAt = 0;
const CONF_TTL_MS = 60_000;

export function currentConf({ fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && _conf && now - _confAt < CONF_TTL_MS) return _conf;
  _conf = loadEmbedConf();
  _confAt = now;
  return _conf;
}

export const CONF = loadEmbedConf();

export const DEFAULT_KEEP_ALIVE = process.env.TIDESIGN_EMBED_KEEP_ALIVE || '60m';

export async function embedTexts(texts, { model = null, conf = null, timeout = 30000, retryOn401 = true, keepAlive = DEFAULT_KEEP_ALIVE } = {}) {
  const c = conf || currentConf();
  const useModel = model || c.model || DEFAULT_MODEL;
  const headers = { 'content-type': 'application/json' };
  if (c.token) headers.authorization = 'Bearer ' + c.token;
  const payload = { model: useModel, input: texts };
  // 原生 Ollama /api/embed 支持 keep_alive 常驻保活（默认 60m），避免 5 分钟闲置冷重载
  if (/\/api\/embed$/i.test(c.url) && keepAlive) payload.keep_alive = keepAlive;
  const res = await fetch(c.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeout),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.ok === false) {
    if (res.status === 401 && retryOn401) {
      return embedTexts(texts, { model: useModel, conf: currentConf({ fresh: true }), timeout, retryOn401: false });
    }
    throw new Error('embedding ' + res.status + ': ' + (j.error?.message || j.error || res.statusText || ''));
  }
  if (Array.isArray(j.embeddings)) {
    const vectors = j.embeddings.map((v) => Float32Array.from(v));
    return { vectors, dim: vectors[0]?.length || 0, model: j.model || useModel };
  }
  const rows = (j.data || []).slice().sort((a, b) => (a.index || 0) - (b.index || 0));
  return {
    vectors: rows.map((r) => Float32Array.from(r.embedding)),
    dim: j.dimension || rows[0]?.embedding?.length || 0,
    model: j.model || useModel,
  };
}
