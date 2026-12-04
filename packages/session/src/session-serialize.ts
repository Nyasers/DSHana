// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/session/src/session-serialize.ts — 同 DSH session 提交串行化
//
// 背景：DSH 的 queue 模式接受并发 prompt 并把后到
// 的排队到当前 turn 之后；但任务回投/终态判定按「每 send = 一个新 Hana task」工作单元
// 推进，两个同时运行的同一 session 提交会互相消费对方的事件与终态。因此对同一 DSH
// session 的 create/send 做 App 进程内串行化：后到任务等前一个任务提交链路完全退出后
// 再执行，保留「同一会话顺序续跑」语义。
//
// 模块级 Map 键 = dshSessionId
// （create 在 session.create 返回前按新 sessionId 同步占位，防 create 返回后立即 send
// 重叠）。不同 session 互不共享队列。
//
// **插话（reply mode=steer）不进这条队列**：锁要拿到任务终态才放，而插话必须落到「正在跑的
// 那一轮」的下一步，排队等于让它永远插不进去。它不产生新的工作单元（消息并进别人那一轮，
// 终态与结果都归已有任务），所以绕开没有任何并发代价；准入由 running 判定把关，见
// session-run.ts 的 steerRefusal。
//
// 同一张 Map 又是 queue（send）的准入判据：问一句 isSessionTurnBusy，有活就立即拒。
// 有活还硬发只能等，而工具回调 30s 上限会先把那条消息丢掉（实机验过：掐断后连任务记录都
// 没建出来），所以“会不会等”必须在这里问，不能等它真的等。
const sessionTurnQueues = new Map();

export async function withSessionTurn(sessionKey, run) {
  const previous = sessionTurnQueues.get(sessionKey) || Promise.resolve();
  /** 闸门释放（executor 同步赋值；未赋值前是 noop，故非 null 型）。 */
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = () => resolve();
  });
  const next = previous.then(() => gate);
  sessionTurnQueues.set(sessionKey, next);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (sessionTurnQueues.get(sessionKey) === next) {
      sessionTurnQueues.delete(sessionKey);
    }
  }
}

/**
 * 这条会话是否已有提交占着队列（= 队列里那条链还没放）。
 *
 * 它不是“会话在不在跑”的全部事实（DSH 自己也可能有一轮在跑，比如用户在卡里直接打的字），
 * 而是“再发一条 send 会不会被我们自己的串行化卡住”的**精确**判据：锁就是这条会话的工作
 * 单元占位，存在即代表着“前一条还没到终态，现在提交只能等”。send 用它做准入，
 * 把“卡 30 秒再静默丢消息”换成一句立刻可执行的错误。
 */
export function isSessionTurnBusy(sessionKey: string): boolean {
  return sessionTurnQueues.has(sessionKey);
}

/**
 * create 路径在拿到新 sessionId 前同步占住该 session 队列槽位（尾部链；任务提交链路
 * 完全退出后释放），与 withSessionTurn 同尾链格式。
 * @returns 释放函数（幂等）
 */
export function enterSessionTurn(sessionKey: string): () => void {
  if (sessionTurnQueues.has(sessionKey)) {
    throw new Error("dshana 内部错误：新会话 " + sessionKey + " 已有排队提交");
  }
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = () => resolve();
  });
  const next = Promise.resolve().then(() => gate);
  sessionTurnQueues.set(sessionKey, next);
  return () => {
    release();
    if (sessionTurnQueues.get(sessionKey) === next) {
      sessionTurnQueues.delete(sessionKey);
    }
  };
}
