// stage-budget.mjs —— 给单个异步阶段套一个硬预算（2026-12-18）
// 起因：12-18 05:43 一条 proactive 注入 took 13.97s，其中 stages.sem（向量段）13.09s，
// 超过桥接客户端 4s 超时，那一轮新库块没进来（退回旧 vector 块）。正常 sem 30–50ms。
// 语义：到点不抛错，返回 { timedOut: true }；调用方把它当「本轮这一段没结果」继续（词面照常）。
// 计时器 unref（不拖进程退出）；正常完成/失败都会 clearTimeout；底层 promise 的拒绝也被吞成 { error }，
// 所以预算已到之后底层才失败也不会冒 unhandledRejection。
// 0.6.1：可选 { deadline }（绝对毫秒时间戳）；guard 用绝对截止时刻，避免前面耗时造成额外漂移。
// 无 deadline 的旧调用行为不变；底层取消由调用方/vectorSearch/vecPool 处理。
export function runWithBudget(factory, ms, { deadline = null } = {}) {
  let timer = null;
  const guard = new Promise((resolve) => {
    const budgetMs = Math.max(1, Number(ms) || 0);
    const until = Number.isFinite(deadline) ? Number(deadline) : Date.now() + budgetMs;
    timer = setTimeout(() => resolve({ timedOut: true }), Math.max(1, until - Date.now()));
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  const work = Promise.resolve().then(factory).then(
    (value) => ({ timedOut: false, value }),
    (error) => ({ timedOut: false, error }),
  );
  return Promise.race([work, guard]).finally(() => { if (timer) clearTimeout(timer); });
}
