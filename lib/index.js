// 潮信 TideSign 插件主入口：本地认知记忆与离线做梦整理引擎
// 提供 /tidesign/* 与 /memory-galaxy/* HTTP 路由、3D 星图与五页前端；
// 支持 FTS5 + 常驻 Float32 向量矩阵 + 尺度不变 RRF 融合 + 可选本地 CPU 交叉精排 + 离线做梦整理。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openV7 } from './store.mjs';
import { resolveDbPath } from './runtime-config.mjs';
import { TIDESIGN_VERSION } from './utils.mjs';
import {
  createRouter,
  registerStaticAssets,
  probeEmbedding,
  probeRerankCached,
  getRerankProbeSnapshot,
  embedOneShort,
} from './http-helpers.mjs';
import { registerUiRoutes } from './routes-ui.mjs';
import { registerNextRoutes } from './routes-next.mjs';
import { startBackgroundSchedulers } from './schedulers.mjs';

export const name = 'dsh-tidesign';
export const inject = ['webServer'];
export { TIDESIGN_VERSION };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSET_DIR = path.join(HERE, '..', 'assets');
const DB = resolveDbPath();
const TEST_MODE = process.env.NEXT_TEST_MODE === '1';
const PREFIXES = ['/tidesign', '/memory-galaxy'];

export function apply(ctx) {
  let db = null;
  const state = {
    prewarm: null,
    automaton: null,
    dreamBusy: false,
    dream: null,
  };

  function getDb() {
    if (db) return db;
    if (path.basename(DB).toLowerCase() === 'mem.sqlite') {
      throw new Error('refuse to open legacy mem.sqlite; new engine uses tidesign-next.sqlite');
    }
    db = openV7(DB);
    return db;
  }

  try {
    ctx.effect(() => () => { try { db?.close(); } catch { /* ignore */ } db = null; });
  } catch { /* ignore */ }

  const route = createRouter(ctx, PREFIXES);
  registerStaticAssets(route, ASSET_DIR, HERE);
  registerUiRoutes(route, {
    getDb,
    state,
    embedOneShort,
    probeEmbedding,
    probeRerankCached,
    getRerankProbeSnapshot,
  });
  registerNextRoutes(route, { getDb, state, embedOneShort, dbPath: DB, testMode: TEST_MODE });
  startBackgroundSchedulers(ctx, { getDb, state, testMode: TEST_MODE });
}
