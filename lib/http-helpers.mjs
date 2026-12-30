// http-helpers.mjs —— HTTP 安全守卫、路由注册、静态资产缓存与本地模型探活
import fs from 'node:fs';
import path from 'node:path';
import { embedOne } from './embed.mjs';
import { runWithBudget } from './stage-budget.mjs';
import { probeReranker } from './rerank-client.mjs';

export function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

export function readBody(req, max = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0;
    const chunks = [];
    req.on('data', (x) => {
      n += x.length;
      if (n > max) {
        reject(Object.assign(new Error('body too large'), { statusCode: 413 }));
        req.destroy();
      } else {
        chunks.push(x);
      }
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(Object.assign(new Error('invalid json'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export function isLoopback(req) {
  const a = String(req.socket?.remoteAddress || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

export function isAllowedHost(req) {
  const h = String(req.headers?.host || '').toLowerCase();
  return !h || /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(h);
}

export function isSafeWrite(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return true;
  if (!/^application\/json\b/i.test(String(req.headers?.['content-type'] || ''))) return false;
  const o = String(req.headers?.origin || '');
  return !o || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(o);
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

export function readStaticCached(absPath) {
  const st = fs.statSync(absPath);
  const c = STATIC_BUF_CACHE.get(absPath);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.buf;
  const buf = fs.readFileSync(absPath);
  STATIC_BUF_CACHE.set(absPath, { mtimeMs: st.mtimeMs, size: st.size, buf });
  return buf;
}

export function createRouter(ctx, defaultPrefixes) {
  return function route(suffix, handler, { prefixes = defaultPrefixes, raw = false } = {}) {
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
  };
}

export function registerStaticAssets(route, assetDir, hereDir) {
  const walk = (dir, rel = '') => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const p = path.join(dir, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(p, r);
      } else {
        const mime = MIME[path.extname(ent.name).toLowerCase()] || 'application/octet-stream';
        for (const suffix of [`static/${r}`, `static/${ent.name}`]) {
          route(suffix, async (_req, res) => {
            const buf = readStaticCached(p);
            res.writeHead(200, { 'content-type': mime, 'cache-control': 'public, max-age=3600' });
            res.end(buf);
          }, { raw: true });
        }
      }
    }
  };
  walk(assetDir);

  for (const file of ['vector.html', 'three.module.js']) {
    route(`static/${file}`, async (_req, res) => {
      const abs = path.join(hereDir, 'static', file);
      const buf = readStaticCached(abs);
      const mime = file.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/javascript; charset=utf-8';
      res.writeHead(200, { 'content-type': mime, 'cache-control': 'public, max-age=300' });
      res.end(buf);
    }, { raw: true });
  }
}

const WRITE_EMBED_BUDGET_MS = Number(process.env.NEXT_WRITE_EMBED_BUDGET_MS || 2800);
let embProbe = { at: 0, up: false, lastMs: null };
let rerankProbe = { at: 0, up: false, lastMs: null, model: 'mmarco-mMiniLMv2-L12-H384-v1', provider: 'CPUExecutionProvider' };

export async function probeEmbedding() {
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

export async function probeRerankCached() {
  const now = Date.now();
  if (now - rerankProbe.at < 15000) return rerankProbe;
  try {
    const r = await probeReranker({ timeout: 2500 });
    rerankProbe = {
      at: now,
      up: Boolean(r?.up),
      lastMs: r?.lastMs ?? null,
      model: r?.model || 'mmarco-mMiniLMv2-L12-H384-v1',
      provider: r?.provider || 'CPUExecutionProvider',
    };
  } catch {
    rerankProbe = { at: now, up: false, lastMs: null, model: 'mmarco-mMiniLMv2-L12-H384-v1', provider: 'CPUExecutionProvider' };
  }
  return rerankProbe;
}

export function getRerankProbeSnapshot() {
  return rerankProbe;
}

export async function embedOneShort(text) {
  const r = await runWithBudget(() => embedOne(text, { timeout: Math.min(5000, WRITE_EMBED_BUDGET_MS) }), WRITE_EMBED_BUDGET_MS);
  if (r.timedOut) throw new Error('write_embedding_timeout');
  if (r.error) throw r.error;
  return r.value;
}
