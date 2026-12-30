#!/usr/bin/env node
/**
 * 潮信 TideSign 标准 Stdio MCP Server（零外部依赖，兼容 DSH / Claude Desktop / Cursor / Antigravity / 任意 MCP 智能体）
 *
 * 自动双模式运行：
 *   1. 若配置了 TIDESIGN_URL 或本机已有运行中的 TideSign HTTP 服务（自动读取 <TIDESIGN_HOME>/endpoint.json），优先走 HTTP 实时协同；
 *   2. 若未启动 HTTP 服务，自动直连本地 SQLite（WAL 模式，与 DSH 插件共享同一份 tidesign-next.sqlite），开箱即用无需常驻后台！
 */
import fs from 'node:fs';
import path from 'node:path';
import { openV7 } from '../lib/store.mjs';
import { getRuntimeConfig } from '../lib/runtime-config.mjs';
import { ingestLiveEpisode } from '../lib/live.mjs';
import { recallNext, getEpisodeContext, logRecallNext } from '../lib/retrieve.mjs';
import { writeAgentMemory, resolveAgentThread } from '../lib/selfwrite.mjs';
import { embedOne } from '../lib/embed.mjs';
import { TIDESIGN_VERSION } from '../lib/utils.mjs';

const SERVER_INFO = { name: 'dsh-tidesign-mcp', version: TIDESIGN_VERSION };
const PROTOCOL_VERSION = '2024-11-05';

let _db = null;
function getDb() {
  if (_db) return _db;
  const cfg = getRuntimeConfig();
  _db = openV7(cfg.dbPath);
  return _db;
}

function discoverHttpBase() {
  const explicit = String(process.env.TIDESIGN_URL || '').trim().replace(/\/+$/, '');
  if (explicit) return explicit;
  if (process.env.TIDESIGN_MCP_DIRECT === '1') return null;
  const cfg = getRuntimeConfig();
  try {
    const epPath = path.join(cfg.home, 'endpoint.json');
    if (fs.existsSync(epPath)) {
      const ep = JSON.parse(fs.readFileSync(epPath, 'utf8'));
      if (ep && ep.port) {
        const host = ep.host || '127.0.0.1';
        return `http://${host}:${ep.port}`;
      }
    }
  } catch { /* ignore */ }
  return null;
}

async function tryHttp(method, pathname, body = null) {
  const base = discoverHttpBase();
  if (!base) return null;
  try {
    const headers = {};
    if (body !== null) headers['content-type'] = 'application/json';
    const res = await fetch(base + pathname, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 401 || res.status === 403) return null; // DSH auth-protected port -> fall back to direct SQLite cleanly
    const json = await res.json().catch(() => null);
    if (!json || typeof json !== 'object') return null;
    return { status: res.status, data: json };
  } catch {
    return null;
  }
}

async function embedBestEffort(text) {
  try {
    return await embedOne(text, { timeout: 2500 });
  } catch {
    return null;
  }
}

const TOOLS = [
  {
    name: 'tidesign_memory_recall',
    description: '按查询语句检索潮信本地认知记忆（FTS5 BM25 + 向量矩阵 + 实体图谱 + 拒答门控），返回可直接注入提示词的记忆片段与证据 ID。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要回忆的问题或关键词，例如“薄荷要换盆吗”或“上次约好的时间”' },
        key: { type: 'string', description: '会话隔离键（可选，默认使用配置中的 defaultKey，如 private:default 或 group:xxx）' },
        context: { type: 'string', description: '最近 1-2 轮对话上下文（可选，用于辅助短句指代消解）' },
      },
      required: ['query'],
    },
  },
  {
    name: 'tidesign_memory_context',
    description: '情景回放：根据一条记忆的 episode_id（或 note_id / thread_id），展开同会话前后若干轮完整对话上下文。',
    inputSchema: {
      type: 'object',
      properties: {
        episode_id: { type: 'string', description: '原始记忆 ID（例如 vm_xxx）或 note/thread ID' },
        key: { type: 'string', description: '会话隔离键（可选，默认使用配置中的 defaultKey）' },
        window: { type: 'number', description: '前后展开轮数（1-8，默认 3）' },
      },
      required: ['episode_id'],
    },
  },
  {
    name: 'tidesign_memory_ingest',
    description: '将一条对话原文实时写入潮信原文层（幂等去重、自动做 L4 隐私防护并同步索引）。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '对话原文内容' },
        speaker: { type: 'string', enum: ['owner', 'self', 'member'], description: '说话人角色：owner(用户) / self(智能体) / member(群友/其他)' },
        speakerName: { type: 'string', description: '可选：说话人显示昵称' },
        key: { type: 'string', description: '可选：会话键（默认 private:default）' },
      },
      required: ['text'],
    },
  },
  {
    name: 'tidesign_memory_write',
    description: '由智能体主动沉淀一条结构化长期小记（note）或未完成约定/待办（thread），自动校验原文证据链。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['note', 'thread'], description: '记忆类型：note（偏好/事实/经历小记）或 thread（待办/约定）' },
        text: { type: 'string', description: '简洁明确的第三人称陈述或待办内容' },
        quote: { type: 'string', description: '对应的原文片段（用于自动匹配同会话原文证据）' },
        evidence_ids: { type: 'array', items: { type: 'string' }, description: '可选：明确的原文 episode_id 列表' },
        aspects: {
          type: 'array',
          items: { type: 'string', enum: ['identity', 'preference', 'emotion', 'promise', 'plan', 'opinion', 'fact', 'event'] },
          description: '可选：语义标签',
        },
        key: { type: 'string', description: '可选：会话键' },
        importance: { type: 'number', description: '可选：重要度 1-100（默认 65）' },
        due_at: { type: 'string', description: '可选：ISO 日期时间（thread 截止/约定时间）' },
        supersedes_id: { type: 'string', description: '可选：覆盖更新某条旧小记 ID' },
      },
      required: ['text'],
    },
  },
  {
    name: 'tidesign_memory_resolve',
    description: '关闭或更新一条已完成的未完成待办/约定（thread）。',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string', description: '待办 ID（如 ag_t_xxx）' },
        key: { type: 'string', description: '可选：会话键（默认使用配置中的 defaultKey）' },
        status: { type: 'string', enum: ['done', 'cancelled', 'rescheduled'], description: '目标状态' },
        note: { type: 'string', description: '可选：结案或改期说明' },
        due_at: { type: 'string', description: '可选：改期后的新时间' },
      },
      required: ['thread_id'],
    },
  },
];

async function handleToolCall(name, args = {}) {
  const cfg = getRuntimeConfig();
  const key = String(args.key || cfg.defaultKey);

  if (name === 'tidesign_memory_recall') {
    const q = String(args.query || '').trim();
    if (!q) return { ok: false, error: 'query is required' };
    const http = await tryHttp('POST', '/tidesign/api/next/recall', {
      q,
      key,
      context: String(args.context || ''),
      log: true,
      mode: 'mcp',
    });
    if (http && http.data) return http.data;
    const db = getDb();
    const out = await recallNext(db, { q, key, context: String(args.context || '') });
    try { logRecallNext(db, { q, key, budget: 1150, out, kind: 'mcp', mode: 'mcp' }); } catch { /* ignore */ }
    return { ok: true, mode: 'direct-sqlite', ...out };
  }

  if (name === 'tidesign_memory_context') {
    const epId = String(args.episode_id || '').trim();
    const win = Math.max(1, Math.min(8, Number(args.window) || 3));
    if (!epId) return { ok: false, error: 'episode_id is required' };
    const http = await tryHttp('GET', `/tidesign/api/next/context?key=${encodeURIComponent(key)}&id=${encodeURIComponent(epId)}&window=${win}`);
    if (http && http.data) return http.data;
    return getEpisodeContext(getDb(), { key, id: epId, window: win });
  }

  if (name === 'tidesign_memory_ingest') {
    const text = String(args.text || '').trim();
    if (!text) return { ok: false, error: 'text is required' };
    const payload = {
      text,
      key,
      speaker: args.speaker || 'owner',
      speakerName: args.speakerName || '',
      platform: 'mcp',
      source: 'mcp_ingest',
    };
    const http = await tryHttp('POST', '/tidesign/api/next/ingest', payload);
    if (http && http.data) return http.data;
    return ingestLiveEpisode(getDb(), payload, { embedFn: embedBestEffort });
  }

  if (name === 'tidesign_memory_write') {
    const text = String(args.text || '').trim();
    if (!text) return { ok: false, error: 'text is required' };
    const payload = {
      key,
      kind: args.kind === 'thread' ? 'thread' : 'note',
      text,
      quote: args.quote || null,
      evidence_ids: Array.isArray(args.evidence_ids) ? args.evidence_ids : null,
      aspects: Array.isArray(args.aspects) ? args.aspects : null,
      importance: args.importance ?? null,
      due_at: args.due_at || null,
      supersedes_id: args.supersedes_id || null,
      source_agent: 'mcp',
    };
    const http = await tryHttp('POST', '/tidesign/api/next/memory/write', payload);
    if (http && http.data) return http.data;
    return writeAgentMemory(getDb(), { ...payload, embedFn: embedBestEffort });
  }

  if (name === 'tidesign_memory_resolve') {
    const threadId = String(args.thread_id || '').trim();
    if (!threadId) return { ok: false, error: 'thread_id is required' };
    const payload = {
      key,
      thread_id: threadId,
      status: args.status || 'done',
      note: args.note || '',
      due_at: args.due_at || null,
      source_agent: 'mcp',
    };
    const http = await tryHttp('POST', '/tidesign/api/next/memory/resolve', payload);
    if (http && http.data) return http.data;
    return resolveAgentThread(getDb(), { ...payload, embedFn: embedBestEffort });
  }

  return { ok: false, error: `Unknown tool: ${name}` };
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function onRequest(msg) {
  const { id, method, params } = msg || {};
  if (!method) return;
  // Notifications (no id) require no response
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
    }
    if (method === 'ping') {
      return send({ jsonrpc: '2.0', id, result: {} });
    }
    if (method === 'tools/list') {
      return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    }
    if (method === 'tools/call') {
      const toolName = String(params?.name || '');
      const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const out = await handleToolCall(toolName, toolArgs);
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
          isError: out?.ok === false,
        },
      });
    }
    return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (e) {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(e?.message || e) }) }],
        isError: true,
      },
    });
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    onRequest(parsed).catch(() => {});
  }
});

process.on('SIGINT', () => { try { _db?.close(); } catch {} process.exit(0); });
process.on('SIGTERM', () => { try { _db?.close(); } catch {} process.exit(0); });
