// schedulers.mjs —— 后台常驻调度器（均受 ctx.effect 生命周期管理且 unref）
import { embedOne } from './embed.mjs';
import { prewarmSearchCaches } from './search.mjs';
import { embedActiveNotes, embedOpenThreads, embedMissingEpisodes, embedMissingChunks, embedMissingSessions } from './vectors.mjs';
import { restoreForgottenRecords, autoPinCoreNotes } from './decay.mjs';
import { shouldRunDream, runDreamConsolidation } from './dreamer.mjs';
import { syncVectorMemory } from './live.mjs';
import { ensureRerankerRunning } from './rerank-client.mjs';
import { runAutomatonTick } from './automaton.mjs';
import { checkForUpdate } from './updater.mjs';
import { TIDESIGN_VERSION } from './utils.mjs';

function registerPeriodicEffect(ctx, enabled, { firstDelayMs, intervalMs, run }) {
  try {
    ctx.effect(() => {
      if (!enabled) return () => {};
      let stopped = false;
      let busy = false;
      const wrapped = async () => {
        if (stopped || busy) return;
        busy = true;
        try {
          await run(() => stopped);
        } finally {
          busy = false;
        }
      };
      const first = setTimeout(wrapped, firstDelayMs);
      const timer = intervalMs > 0 ? setInterval(wrapped, intervalMs) : null;
      if (first && first.unref) first.unref();
      if (timer && timer.unref) timer.unref();
      return () => {
        stopped = true;
        clearTimeout(first);
        if (timer) clearInterval(timer);
      };
    });
  } catch { /* optional */ }
}

export function startBackgroundSchedulers(ctx, { getDb, state, testMode }) {
  // 1. 启动引导预热（1s）：确保 0-VRAM Reranker 在线 + 恢复误忘原文 + 自动 pin 核心小记 + 常驻索引预热
  registerPeriodicEffect(ctx, !testMode && process.env.TIDESIGN_PREWARM !== '0', {
    firstDelayMs: 1000,
    intervalMs: 0,
    async run(isStopped) {
      if (isStopped()) return;
      try {
        await ensureRerankerRunning().catch(() => null);
        const d = getDb();
        try { restoreForgottenRecords(d); } catch { /* ignore */ }
        try { autoPinCoreNotes(d); } catch { /* ignore */ }
        const pw = await prewarmSearchCaches(d, { warmEmbed: true, warmRerank: true });
        state.prewarm = { at: new Date().toISOString(), ...pw };
      } catch (e) {
        state.prewarm = { at: new Date().toISOString(), ok: false, error: String(e?.message || e).slice(0, 140) };
      }
    },
  });

  // 2. 离线做梦整理引擎调度（180s 后首次检查关机补跑，此后每 30 分钟检查窗口；对话活跃 30s 内避让）
  registerPeriodicEffect(ctx, !testMode && process.env.TIDESIGN_DREAMER !== '0', {
    firstDelayMs: 180_000,
    intervalMs: 30 * 60_000,
    async run(isStopped) {
      if (isStopped() || state.dreamBusy) return;
      let d;
      try { d = getDb(); } catch { return; }
      const sched = shouldRunDream(d, { bootUptimeSec: Math.round(process.uptime()) });
      if (!sched.shouldRun) return;
      try {
        const latest = d.prepare('SELECT at FROM v7_recalls ORDER BY id DESC LIMIT 1').get();
        const lastRecallMs = latest?.at ? (Date.parse(latest.at) || 0) : 0;
        if (lastRecallMs > 0 && Date.now() - lastRecallMs < 30_000) return;
      } catch { /* ignore */ }
      state.dreamBusy = true;
      try {
        const dream = await runDreamConsolidation(d, {
          trigger: sched.trigger || 'scheduled',
          dryRun: false,
          embedFn: embedOne,
        });
        state.dream = { at: dream.now, trigger: dream.trigger, summary: dream.summary };
        try {
          console.log(`[tidesign] dream(${dream.trigger}) 完成: 融合${dream.summary.mergedNotes}/改口${dream.summary.contradictions}/会话${dream.summary.sessionsCreated}/衰减${dream.summary.decayChanged} (${dream.took_ms}ms)`);
        } catch { /* ignore */ }
      } catch (e) {
        state.dream = { at: new Date().toISOString(), ok: false, error: String(e?.message || e).slice(0, 160) };
        try { console.warn('[tidesign] 离线做梦整理失败: ' + String(e?.message || e).slice(0, 160)); } catch { /* ignore */ }
      } finally {
        state.dreamBusy = false;
      }
    },
  });

  // 3. 每日静默检更新（每 24h 最多扫一次 GitHub Latest Release，3s 超时，断网静默，可在系统页关闭）
  registerPeriodicEffect(ctx, !testMode && process.env.TIDESIGN_AUTO_UPDATE_CHECK !== '0', {
    firstDelayMs: 90_000,
    intervalMs: 6 * 60 * 60_000,
    async run(isStopped) {
      if (isStopped()) return;
      try {
        await checkForUpdate(getDb(), { currentVersion: TIDESIGN_VERSION, force: false });
      } catch { /* silent */ }
    },
  });

  // 4. vector-memory.jsonl 30s 兜底增量对账
  registerPeriodicEffect(ctx, !testMode && process.env.TIDESIGN_LIVE !== '0', {
    firstDelayMs: 20_000,
    intervalMs: 30_000,
    async run(isStopped) {
      if (isStopped()) return;
      try {
        const r = await syncVectorMemory(getDb(), {});
        if (r && Number(r.inserted) > 0) {
          try { console.log('[tidesign] live sync ' + JSON.stringify(r)); } catch { /* ignore */ }
        }
      } catch (e) {
        try { console.warn('[tidesign] live sync failed: ' + String(e?.message || e).slice(0, 160)); } catch { /* ignore */ }
      }
    },
  });

  // 5. 本地向量补漏（40s 后首次，每 60s 小批次平滑补齐，避免启动期抢占 CPU）
  registerPeriodicEffect(
    ctx,
    !testMode && process.env.TIDESIGN_WORKER !== '0' && String(process.env.TIDESIGN_REPAIR || '1') !== '0',
    {
      firstDelayMs: 40_000,
      intervalMs: 60_000,
      async run(isStopped) {
        if (isStopped()) return;
        try {
          const d = getDb();
          await embedMissingEpisodes(d, { embedFn: embedOne, limit: 4 });
          await embedActiveNotes(d, { embedFn: embedOne, limit: 2 });
          await embedOpenThreads(d, { embedFn: embedOne, limit: 2 });
          await embedMissingChunks(d, { embedFn: embedOne, limit: 4 });
          await embedMissingSessions(d, { embedFn: embedOne, limit: 4 });
        } catch { /* best effort */ }
      },
    }
  );

  // 6. 零外部 LLM 全自动记忆沉淀器（90s 后首次，每 5 分钟微批增量运行，$0 API 花销）
  registerPeriodicEffect(ctx, !testMode && process.env.TIDESIGN_AUTOMATON !== '0', {
    firstDelayMs: 90_000,
    intervalMs: 5 * 60_000,
    async run(isStopped) {
      if (isStopped()) return;
      try {
        const out = await runAutomatonTick(getDb(), { buildLinks: false });
        state.automaton = { at: new Date().toISOString(), ...out };
      } catch (e) {
        state.automaton = { at: new Date().toISOString(), ok: false, error: String(e?.message || e).slice(0, 140) };
      }
    },
  });
}
