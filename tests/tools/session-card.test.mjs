// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// tests/tools/session-card.test.mjs — 会话卡字面量（packages/tools/src/shared/card.ts）与工具回执的形状。
//
// open 挂一张会话卡（route = ui/stream.html：聊天流里画一行入口，取出到黑板 / 拆窗后同一页
// 注入完整 DSH 现场），reply 与插话（reply mode=steer）挂同一张卡，靠 route 的 act= 区分卡内
// 状态字样。卡字面量的字段规则由宿主定：pluginId 必填且等于归属 App id、route 走 ui/ 静态树、
// aspectRatio 是 "宽:高" 字符串。
// 提交链用 deps.submitDshTask / deps.submitDshSteer 注入 fake，不触真 runtime、不碰宿主任务面。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { doExecute } from "@dshana/tools/index.ts";
import { SESSION_CARD_ROUTE, sessionCard } from "@dshana/tools/shared/card.ts";

const SID = "session-0f0e0d0c-0b0a-4009-0807-060504030201";
const here = dirname(fileURLToPath(import.meta.url));

function fakeSubmit(loc) {
  const calls = [];
  return {
    calls,
    submitDshTask: (args) => {
      calls.push(args);
      return { ready: Promise.resolve(loc), promise: Promise.resolve() };
    },
  };
}

async function run(action, loc, input = {}) {
  const fake = fakeSubmit(loc);
  const out = await doExecute({ action, ...input }, { log: { info() {}, warn() {}, error() {} } }, {
    submitDshTask: fake.submitDshTask,
  });
  return { out, fake };
}

/** 卡 route 的查询串（宿主把 route 拼在 App ui 静态树路径后面，查询串是卡页的数据源） */
function cardQuery(card) {
  assert.match(card.route, /^\/stream\.html\?/, "App 卡的 route 走 ui/ 静态树，不是 /routes/ 命名空间");
  return new URLSearchParams(card.route.slice(card.route.indexOf("?") + 1));
}

test("卡页存在：SESSION_CARD_ROUTE 指向 ui/ 里真实存在的页面", () => {
  assert.ok(
    existsSync(join(here, "..", "..", "packages", "ui", "src", SESSION_CARD_ROUTE.replace(/^\//, ""))),
    "常量指向的页面必须真的在 packages/ui/src 里（宿主按 ui 静态树取页）",
  );
});

test("open：回执带入口卡，details.dsh 形状不变", async () => {
  const cwd = "E:\\Hanako\\workspace";
  const loc = { action: "create", sessionId: SID, rpcId: "rpc-1", taskId: "task-1", delivery: "next-step", cwd };
  const { out, fake } = await run("open", loc, { task: "干活", cwd, context: { callToken: "tok" } });

  assert.deepEqual(out.details.dsh, {
    action: "open",
    sessionId: SID,
    rpcId: "rpc-1",
    taskId: "task-1",
    status: "running",
    delivery: "next-step",
    cwd,
  }, "dsh 是句柄契约的形状；delivery 陈述本任务实际的投递档位");
  assert.match(out.content[0].text, /next-step/, "回执要写出档位，模型不必猜结果什么时候回来");
  assert.equal(fake.calls.length, 1, "提交链仍被调一次");
  assert.equal(fake.calls[0].action, "create", "工具面是 open，提交链内部仍是 create");

  const card = out.details.card;
  assert.equal(card.pluginId, "dshana", "宿主要求 pluginId 等于工具归属 App id，缺了或不等一律丢卡");
  assert.match(card.aspectRatio, /^\d+:\d+$/, "aspectRatio 是 \"宽:高\" 字符串；给数字会被渲染端当非法值");
  assert.equal(card.cardForm, "flush", "聊天卡的 cardForm 会随取出复制到黑板绑定，形态要定在这里");
  assert.equal(card.title, "DSHana", "卡面抬头固定就是 DSHana；状态字样在卡内第一行");

  const q = cardQuery(card);
  assert.ok(Number(q.get("ts")) > 0, "?ts= 防缓存");
  assert.equal(q.get("act"), "open", "act 是卡内状态字样的依据（文案住在卡页里）");
  assert.equal(q.get("sid"), SID, "sid 是窗口里那段会话的唯一依据");
  assert.equal(q.get("tid"), "task-1", "tid 给入口行回显用");
  assert.equal(q.get("cwd"), cwd);
});

test("reply：回执也挂卡（act=reply 是卡内小标题行的依据）", async () => {
  const loc = { action: "send", sessionId: SID, rpcId: "rpc-2", taskId: "task-2", delivery: "next-step" };
  const { out, fake } = await run("reply", loc, { task: "接着跑", sessionId: SID });

  assert.deepEqual(out.details.dsh, {
    action: "reply",
    mode: "queue",
    sessionId: SID,
    rpcId: "rpc-2",
    taskId: "task-2",
    status: "running",
    delivery: "next-step",
    cwd: undefined,
  }, "回执要说清这条消息走的是哪条路（mode=queue：另起一轮 + 新任务）");
  assert.equal(fake.calls[0].action, "send", "工具面是 reply，提交链内部仍是 send");
  assert.equal(out.details.card.pluginId, "dshana", "reply 与 open 挂同一张会话卡（抬头是动作）");
  assert.equal(cardQuery(out.details.card).get("act"), "reply");
});

/** steer 的 fake：与 queue 那条不同，它不走 submitDshTask（那里会建任务），走另一条提交面。 */
async function runSteer(loc, input = {}) {
  const calls = [];
  // 句柄路径要反查宿主任务记录（metadata.dsh.sessionId 就是那段会话）。拿不到 context.sessionPath
  // （按钮/卡片通道）时归属校验放行，所以这条直接跑通句柄解析。
  const ctx = {
    log: { info() {}, warn() {}, error() {} },
    tasks: {
      get: async (id) =>
        id === "task-2" ? { taskId: id, metadata: { dsh: { sessionId: SID } } } : null,
    },
  };
  const out = await doExecute({ action: "reply", mode: "steer", ...input }, ctx, {
    submitDshTask: () => ({ ready: Promise.reject(new Error("steer 不该走 submitDshTask（那会建任务）")), promise: Promise.resolve() }),
    submitDshSteer: (args) => {
      calls.push(args);
      return Promise.resolve(loc);
    },
  });
  return { out, calls };
}

test("reply mode=steer：回执不报任务档位，卡也按 act=steer 出", async () => {
  const loc = { sessionId: SID, rpcId: "rpc-3", cwd: "E:\\Hanako\\workspace" };
  const task = "改成先跑测试";
  const { out, calls } = await runSteer(loc, { task, taskId: "task-2" });

  assert.deepEqual(out.details.dsh, {
    action: "reply",
    mode: "steer",
    sessionId: SID,
    rpcId: "rpc-3",
    taskId: "task-2",
    status: "steered",
    cwd: loc.cwd,
  }, "插话没有自己的任务与档位：status 是 steered，delivery 不出现");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.sessionId, SID, "句柄路径解出的会话 id 要带进提交面");
  assert.equal(calls[0].input.task, task, "消息原文原样交给提交面");
  assert.equal(calls[0].taskId, "task-2", "句柄也要交给提交面：它是「有没有东西在飞」的第二条证据");

  const q = cardQuery(out.details.card);
  assert.equal(q.get("act"), "steer", "卡内状态字样按 act 取文案（插话）");
  assert.equal(q.get("sid"), SID);
  assert.equal(q.get("tid"), "task-2", "插话不建任务，这一段只能指那一轮原有的任务");
  assert.equal(out.details.card.description.includes("档投递"), false, "档位属于那一轮的任务，不写在插话卡上");
});

test("reply mode=steer 走凭证路径：没有句柄就不塞 tid", async () => {
  const loc = { sessionId: SID, rpcId: "rpc-4", cwd: null };
  const { out, calls } = await runSteer(loc, { task: "补一句", sessionId: SID });

  assert.equal(out.details.dsh.taskId, undefined);
  assert.equal(calls[0].taskId, "", "凭证路径没有句柄：准入只剩 running 一条证据");
  assert.equal(cardQuery(out.details.card).get("tid"), null, "没有句柄时 tid 这一格整个不出现（入口行自己会收起空行）");
  assert.match(out.content[0].text, /sessionId/, "回执要给出可回看的坐标（get 用 sessionId）");
});

test("reply 排队：回执说“已登记”，status=queued，仍挂 act=reply 的卡", async () => {
  const loc = { action: "send", sessionId: SID, rpcId: "rpc-5", taskId: "task-5", delivery: "next-step", status: "queued" };
  const { out } = await run("reply", loc, { task: "等前一轮跑完再发", sessionId: SID });

  assert.equal(out.details.dsh.status, "queued", "排队与已提交是两回事，回执要分清");
  assert.match(out.content[0].text, /已登记为排队/, "排队回执不能说“任务在后台执行”");
  assert.match(out.content[0].text, /taskId/, "句柄从这一刻起就可用了");
  assert.match(out.content[0].text, /close/, "要告诉调用方怎么把这条拭掉");
  assert.equal(cardQuery(out.details.card).get("act"), "reply", "卡还是那张会话卡");
});

test("卡字面量：没有 cwd 就不塞这一格", () => {
  const card = sessionCard({ action: "open", sessionId: SID, taskId: "task-3" });
  assert.equal(card.pluginId, "dshana");
  assert.equal(cardQuery(card).get("cwd"), null);
});

test("卡字面量：taskId 可缺（插话的凭证路径没有句柄）", () => {
  const card = sessionCard({ action: "steer", sessionId: SID });
  assert.equal(cardQuery(card).get("tid"), null, "没有句柄就不写 tid");
  assert.equal(card.description.includes("taskId"), false, "描述里的那一段也跟着没有");
});
