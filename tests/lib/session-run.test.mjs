// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// tests/lib/session-run.test.mjs — open 的 cwd 契约与 steer（插话）的准入（packages/session/src/session-run.ts）
//
// 三段各钉各的：cwd 从哪儿来（显式入参 → 调用会话的工作区目录）、App 侧只判「绝对」（纯字符串，
// 按平台语义）、「存在 / 是目录 / 有但用不了」是受管 runtime 的 cwd-check 回执，在
// sessionCwdRejection 里翻成拒绝理由。errno 决定文案——「不存在」与「看不到」必须给不同的话，
// 否则排查只能靠猜。回落的来处是宿主注入的 context.workspace.cwd：脏形状一律当没有，绝不用
// folders 顶替（那是候选目录，不是默认值）。
//
// steer 那半全是纯函数：字段准入（只收 task + 目标，其余显式拒）与可行性（在跑，或句柄那条任务还没终态）。
// 真投递要 runtime，由 tests/tools/session-card.test.mjs 用 fake 盖回执形状。
//
// 样本路径按平台取：「绝对」的判据是运行平台给的，拿 Windows 盘符路径去跑 Linux 会得到一个
// 失败的单测，而不是一条有价值的断言。
import { test } from "node:test";
import assert from "node:assert/strict";

import { assertAbsoluteSessionCwd, normalizeCreateSend, readWorkspaceCwd, sessionCwdRejection, normalizeSteer, steerRefusal, steerRuntimeRefusalText, queuedCancelReason, cancelOrphanQueuedReplies } from "@dshana/session/session-run.ts";

// 路径的「绝对」是平台语义：/srv/work 在两边都算绝对，盘符路径只在 Windows 上算。
test("绝对路径放过", () => {
  assert.equal(assertAbsoluteSessionCwd("/srv/work"), undefined);
  if (process.platform === "win32") {
    assert.equal(assertAbsoluteSessionCwd("E:\\Hanako\\workspace"), undefined);
  }
});

test("相对路径被拒（App 与受管 runtime 的解析基准不同）", () => {
  assert.throws(() => assertAbsoluteSessionCwd("workspace"), /must be an absolute path/);
  assert.throws(() => assertAbsoluteSessionCwd(".\\workspace"), /must be an absolute path/);
});

test("runtime 报可用 → 不拒", () => {
  assert.equal(sessionCwdRejection({ ok: true, isDirectory: true }, "/srv/work"), null);
});

test("runtime 报是文件 → 拒，文案指向「不是目录」", () => {
  const bad = sessionCwdRejection({ ok: true, isDirectory: false }, "/srv/work/file.txt");
  assert.ok(bad);
  assert.match(bad.message, /is not a directory/);
});

test("ENOENT → 拒，文案说「不存在」", () => {
  const bad = sessionCwdRejection(
    { ok: false, code: "ENOENT", message: "ENOENT: no such file or directory, stat '/srv/gone'" },
    "/srv/gone",
  );
  assert.ok(bad);
  assert.match(bad.message, /cwd does not exist/);
});

test("拿不到权限 → 拒，但与「不存在」分开，且 errno 必须露出来", () => {
  const bad = sessionCwdRejection(
    { ok: false, code: "EACCES", message: "EACCES: permission denied, stat '/srv/x'" },
    "/srv/x",
  );
  assert.ok(bad);
  assert.match(bad.message, /cwd is unusable/);
  assert.match(bad.message, /EACCES/);
  assert.doesNotMatch(bad.message, /does not exist/);
});

test("回执形状意外（没有 ok）→ 也拒，且不谎称不存在", () => {
  const bad = sessionCwdRejection({ message: "boom" }, "/srv/x");
  assert.ok(bad);
  assert.match(bad.message, /cwd is unusable/);
  assert.doesNotMatch(bad.message, /does not exist/);
});

// ---- cwd 的来源：显式入参 → 调用会话的工作区目录 ----

test("readWorkspaceCwd：只认非空字符串，脏形状当没有", () => {
  assert.equal(readWorkspaceCwd({ context: { workspace: { cwd: "  /srv/work  " } } }), "/srv/work");
  assert.equal(readWorkspaceCwd({ context: { workspace: { cwd: null } } }), "");
  assert.equal(readWorkspaceCwd({ context: { workspace: { cwd: 42 } } }), "");
  assert.equal(readWorkspaceCwd({ context: { workspace: { folders: ["/srv/work"] } } }), "", "folders 不顶替 cwd");
  assert.equal(readWorkspaceCwd({ context: {} }), "");
  assert.equal(readWorkspaceCwd({}), "");
  assert.equal(readWorkspaceCwd(null), "");
});

test("open 的 cwd 缺省取调用会话的工作区目录", () => {
  const parsed = normalizeCreateSend({
    action: "create",
    input: { task: "干活", context: { workspace: { cwd: "/srv/work", folders: ["/srv/work"] } } },
  });
  assert.equal(parsed.cwd, "/srv/work");
});

test("显式 cwd 胜过工作区目录", () => {
  const parsed = normalizeCreateSend({
    action: "create",
    input: { task: "干活", cwd: "/srv/other", context: { workspace: { cwd: "/srv/work" } } },
  });
  assert.equal(parsed.cwd, "/srv/other");
});

test("两处都没 cwd：open 拒绝，且说清缺的是哪一处", () => {
  assert.throws(
    () => normalizeCreateSend({ action: "create", input: { task: "干活", context: { workspace: { cwd: null } } } }),
    /open has no cwd/,
  );
  assert.throws(() => normalizeCreateSend({ action: "create", input: { task: "干活" } }), /open has no cwd/);
});

test("reply 不吃工作区回落（cwd 沿用会话记录值）", () => {
  const parsed = normalizeCreateSend({
    action: "send",
    input: { task: "继续", sessionId: SID, context: { workspace: { cwd: "/srv/work" } } },
  });
  assert.equal(parsed.cwd, "", "send 阶段不该因为回落而写出一个不会被任何请求使用的目录");
});

// 回落来的路径同样要过「绝对」这一关：工作区目录若不是绝对路径，拒在提交前，不建半条死会话。
test("回落值仍是相对路径时同样被拒", () => {
  assert.throws(() => assertAbsoluteSessionCwd("work/sub"), /must be an absolute path/);
});

// ---- steer（插话）的准入：只收 task + 目标，只认「这一轮真的在跑」 ----
const SID = "session-0f0e0d0c-0b0a-4009-0807-060504030201";

test("steer 只取 task/sessionId：其它字段一律拒，不静默丢掉", () => {
  assert.deepEqual(normalizeSteer({ input: { task: " 改成先跑测试 ", sessionId: SID } }), {
    action: "steer",
    taskText: "改成先跑测试",
    sessionId: SID,
  });

  const cases = [
    [{ label: "插话" }, /label/],
    [{ timeout: 30 }, /timeout/],
    [{ reasoningEffort: "high" }, /reasoningEffort/],
    [{ provider: "p", model: "m" }, /provider, model/],
  ];
  for (const [extra, re] of cases) {
    assert.throws(
      () => normalizeSteer({ input: { task: "t", sessionId: SID, ...extra } }),
      re,
      "字段只有任务/新轮次才用得上，插话里必须显式拒：" + JSON.stringify(extra),
    );
  }
  // 预设同属「钉在会话上」的东西：send 那条拒绝（reply 也不能改）同样适用于插话。
  assert.throws(() => normalizeSteer({ input: { task: "t", sessionId: SID, agentPreset: "dshana" } }), /preset/);
  assert.throws(() => normalizeSteer({ input: { task: "t" } }), /sessionId/);
  assert.throws(() => normalizeSteer({ input: { sessionId: SID } }), /requires task/);
});

test("steer 可行性：在跑、或句柄那条任务还活着，两条证据满足任一条就放行", () => {
  assert.equal(steerRefusal({ row: { sessionId: SID, running: true } }), null, "运行时说在跑");
  // prompt 已被接受、turn 还没开跑的那个窗口：running 还是 false，但任务的轮次已排队，
  // 插话会在那一轮的第一个步骤之后被 claim。拿这个窗口当「没在跑」会逼调用方改用 queue，
  // 而 queue 在那一刻必然排队等那一轮跑完（工具回调 30s 上限先到）。
  assert.equal(
    steerRefusal({ row: { sessionId: SID, running: false }, taskLive: true }),
    null,
    "任务未终态 = 轮次已排队/正在启动，插话照样有落脚处",
  );

  const idle = steerRefusal({ row: { sessionId: SID, running: false } });
  assert.ok(idle, "真的没有在飞的东西就不能插话");
  assert.match(idle.message, /cannot steer/);
  assert.match(idle.message, /plain reply/, "拒绝理由要指出下一步");
  assert.match(idle.message, /new turn under a new task/, "下一步是按语义说的（另起一轮 = 新任务），不是按快慢");
  assert.doesNotMatch(idle.message, /at once|immediately/, "queue 是次序，不是「立即提交」那条捷径");
  assert.doesNotMatch(idle.message, /mode=queue/, "不要把 queue 写成方向词：它是同一个缺省行为");

  const missing = steerRefusal({ row: null });
  assert.ok(missing, "列表里没这个会话 = 没有可插话的轮次");
  assert.match(missing.message, /not found/);
});

test("steer 可行性：runtime 不在跑就直接拒（不为了拒一句插话去 boot DSH）", () => {
  const msg = steerRuntimeRefusalText("idle");
  assert.match(msg, /cannot steer/);
  assert.match(msg, /idle/, "要把当前阶段写出来，否则排查只能猜");
  assert.match(msg, /plain reply/, "runtime 不在跑 = 没有可以并进去的轮次，剩下的就是另起一轮");
});

// ---- 排队中的 reply：轮到自己之前要能作废 ----
// 提交发生在锁后面，工具回调早就返回了；取消的唯一落脚点是提交前那一下快照。
test("queuedCancelReason：取消标记或宿主已终结 ⇒ 不再提交", () => {
  const rec = (dsh, status = "running") => ({ taskId: "t1", status, metadata: { dsh } });

  assert.equal(queuedCancelReason(null), "record-missing", "记录不见了 = 不能再提交");
  assert.equal(
    queuedCancelReason(rec({ queuedFor: SID, rpcId: "r1" }, "canceled")),
    "task-canceled",
    "用户在任务 chip 上按了停止 = 已终结",
  );
  assert.equal(
    queuedCancelReason(rec({ queuedFor: SID, rpcId: "r1", cancel: { at: 7, reason: "user" } })),
    "cancel-mark",
    "close 写的标记 = 不发了",
  );
  assert.equal(queuedCancelReason(rec({ queuedFor: SID, rpcId: "r1" })), null, "还该发就返回 null");
});

// ---- 开机对账：上一个进程留下的排队任务是孤儿 ----
test("cancelOrphanQueuedReplies：只收「只有 queuedFor、非终态」的那几条", async () => {
  const rows = [
    { taskId: "bound", status: "running", metadata: { dsh: { sessionId: SID } } },
    { taskId: "queued-live", status: "running", metadata: { dsh: { queuedFor: SID } } },
    { taskId: "queued-dead", status: "canceled", metadata: { dsh: { queuedFor: SID } } },
    { taskId: "no-dsh", status: "running", metadata: {} },
  ];
  const cancelled = [];
  const ctx = { tasks: { list: async () => rows, cancel: async (id) => { cancelled.push(id); return {}; } } };
  const n = await cancelOrphanQueuedReplies(ctx, { info() {}, warn() {} });
  assert.equal(n, 1, "只有那条孤儿被结算");
  assert.deepEqual(cancelled, ["queued-live"], "已绑定的、已终态的、没有 dsh 的都不动");
});

test("cancelOrphanQueuedReplies：任务列表读不到就跳过（fail-open，不拖垮开机）", async () => {
  const ctx = {
    tasks: {
      list: async () => { throw new Error("host down"); },
      cancel: async () => { throw new Error("不该走到这里"); },
    },
  };
  const n = await cancelOrphanQueuedReplies(ctx, { info() {}, warn() {} });
  assert.equal(n, 0);
});
