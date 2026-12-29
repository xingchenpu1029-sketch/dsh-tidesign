#!/usr/bin/env node
/**
 * 潮信 TideSign 独立运行启动器（无需安装 DSH 也能 5 秒开箱体验！）
 *
 * 启动后自动提供：
 *   - 完整 5 页 Web 界面（星图 / 检索 / 注入历史 / 系统 / 架构）：http://127.0.0.1:18790/
 *   - 纯本地零联网 3D 记忆星图直达：http://127.0.0.1:18790/tidesign/static/vector.html
 *   - 全套 REST API（/tidesign/api/* 与 /tidesign/api/next/*）
 *   - 自动写入 <TIDESIGN_HOME>/endpoint.json，供 mcp/tidesign-mcp.mjs 自动发现
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply, TIDESIGN_VERSION } from '../lib/index.js';
import { getRuntimeConfig } from '../lib/runtime-config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CLIENT_JS_PATH = path.join(ROOT, 'lib', 'client.js');

const argPortIdx = process.argv.indexOf('--port');
const PORT = Number(
  (argPortIdx >= 0 && process.argv[argPortIdx + 1])
  || process.env.TIDESIGN_PORT
  || process.env.PORT
  || 18790,
);
const HOST = process.env.TIDESIGN_HOST || '127.0.0.1';

const routes = new Map();
const cleanups = [];

const ctx = {
  webServer: {
    register({ path: routePath, handler }) {
      routes.set(routePath, handler);
      return () => routes.delete(routePath);
    },
  },
  effect(fn) {
    try {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
    } catch (e) {
      console.warn('[tidesign-standalone] effect error:', e?.message || e);
    }
  },
};

apply(ctx);

const SHELL_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>潮信 TideSign ${TIDESIGN_VERSION} · 本地认知记忆与 3D 星图</title>
  <style>
    html, body, #root { margin: 0; padding: 0; width: 100%; height: 100%; background: #080a16; color: #d8dcf0; font-family: 'Microsoft YaHei', system-ui, sans-serif; overflow: hidden; }
    .fallback { max-width: 560px; margin: 12vh auto; padding: 28px; border-radius: 18px; background: rgba(18, 22, 42, 0.92); border: 1px solid rgba(154,143,255,0.28); line-height: 1.75; }
    .fallback a { color: #67e8f9; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script crossorigin src="https://unpkg.com/react@18/umd/react.production.min.js"></script>
  <script crossorigin src="https://unpkg.com/react-dom@18/umd/react-dom.production.min.js"></script>
  <script>
    (function () {
      if (!window.React || !window.ReactDOM) {
        document.getElementById('root').innerHTML =
          '<div class="fallback"><h2>潮信 TideSign ${TIDESIGN_VERSION} 已启动（离线模式）</h2>' +
          '<p>未加载在线 React 脚本，但全部后端 API 与 3D 记忆星图已完全就绪：</p>' +
          '<ul><li><a href="/tidesign/static/vector.html">打开纯本地 3D 记忆星图</a></li>' +
          '<li><a href="/tidesign/api/health">检查后端健康状态 (/tidesign/api/health)</a></li>' +
          '<li><a href="/tidesign/api/status">查看系统实时状态 (/tidesign/api/status)</a></li></ul></div>';
        return;
      }
      var exported = null;
      window.__ModuleLoader__ = {
        load: function (def) {
          exported = def.factory(function (name) {
            if (name === 'react') return window.React;
            throw new Error('Unsupported module in standalone shell: ' + name);
          });
        }
      };
      var s = document.createElement('script');
      s.src = '/client.js';
      s.onload = function () {
        if (!exported || !exported.MemoryGalaxyPage) return;
        var root = window.ReactDOM.createRoot(document.getElementById('root'));
        root.render(window.React.createElement(exported.MemoryGalaxyPage));
      };
      document.body.appendChild(s);
    })();
  </script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const p = url.pathname;

  if (p === '/' || p === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(SHELL_HTML);
    return;
  }
  if (p === '/client.js') {
    const buf = fs.readFileSync(CLIENT_JS_PATH);
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    res.end(buf);
    return;
  }

  const handler = routes.get(p);
  if (handler) {
    await handler(req, res);
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, error: 'not found', path: p }));
});

const cfg = getRuntimeConfig();
const endpointFile = path.join(cfg.home, 'endpoint.json');

function writeEndpoint(actualPort) {
  try {
    fs.mkdirSync(cfg.home, { recursive: true });
    const tmp = endpointFile + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify({
      host: HOST,
      port: actualPort,
      base: '/tidesign/api',
      pid: process.pid,
      mode: 'standalone',
      updatedAt: new Date().toISOString(),
    }, null, 2), 'utf8');
    fs.renameSync(tmp, endpointFile);
  } catch { /* ignore */ }
}

function cleanupEndpoint() {
  try {
    if (fs.existsSync(endpointFile)) {
      const cur = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
      if (cur && cur.pid === process.pid) fs.unlinkSync(endpointFile);
    }
  } catch { /* ignore */ }
}

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
  writeEndpoint(actualPort);
  console.log('');
  console.log(`  ✦ 潮信 TideSign v${TIDESIGN_VERSION}（独立运行模式）已启动`);
  console.log(`  • 完整五页界面 : http://${HOST}:${actualPort}/`);
  console.log(`  • 离线 3D 星图 : http://${HOST}:${actualPort}/tidesign/static/vector.html`);
  console.log(`  • 健康检查接口 : http://${HOST}:${actualPort}/tidesign/api/health`);
  console.log(`  • 数据目录     : ${cfg.home}`);
  console.log('  • 按 Ctrl+C 退出');
  console.log('');
});

function shutdown() {
  cleanupEndpoint();
  for (const fn of cleanups) { try { fn(); } catch {} }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
