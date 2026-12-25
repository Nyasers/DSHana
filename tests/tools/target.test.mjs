// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// tests/tools/target.test.mjs — packages/tools/src/shared/target.ts 的句柄解析
//
// 守的是排队（queued）这一格：排队中的 reply 只有 metadata.dsh.queuedFor、没有 sessionId，
// 句柄路径仍要能解出会话（get/close 靠它），但必须带上 queued 标记——否则 get 会把**前一轮**的
// 结论当成这条的。三种记录形状各一条：
//   · 已绑定（只有 sessionId）   → queued=false
//   · 排队中（只有 queuedFor）   → queued=true，sessionId 取排队坐标
//   · 排队中且已终态             → queued=true，taskStatus 带出来（get/close 据此换文案）
import test from "node:test";
import assert from "node:assert/strict";
import { resolveTarget } from "@dshana/tools/shared/target.ts";

const SID = "session-0f0e0d0c-0b0a-4009-0807-060504030201";

/** 只带 tasks.get 的 ctx（句柄路径只读这一面；归属校验在无 sessionPath 时放行）。 */
function ctxWith(record) {
  return { tasks: { get: async (id) => (id === record.taskId ? record : null) } };
}

test("句柄路径：已绑定记录 → queued=false，坐标来自 sessionId", async () => {
  const rec = { taskId: "t-bound", status: "running", metadata: { dsh: { sessionId: SID, rpcId: "r_1" } } };
  const target = await resolveTarget({ taskId: "t-bound" }, ctxWith(rec));
  assert.equal(target.sessionId, SID);
  assert.equal(target.queued, false);
  assert.equal(target.taskStatus, "running");
});

test("句柄路径：排队记录 → queued=true，坐标来自 queuedFor", async () => {
  const rec = { taskId: "t-queued", status: "running", metadata: { dsh: { queuedFor: SID, rpcId: "r_2" } } };
  const target = await resolveTarget({ taskId: "t-queued" }, ctxWith(rec));
  assert.equal(target.sessionId, SID, "排队坐标也要能解出会话，否则 get/close 用不了这个句柄");
  assert.equal(target.queued, true, "DSH 里还没有它的轮次");
  assert.equal(target.taskStatus, "running");
});

test("句柄路径：排队记录已终态 → queued 仍为 true，状态带出来（文案据此区分“还在等”与“已作废”）", async () => {
  const rec = { taskId: "t-dead", status: "canceled", metadata: { dsh: { queuedFor: SID } } };
  const target = await resolveTarget({ taskId: "t-dead" }, ctxWith(rec));
  assert.equal(target.queued, true);
  assert.equal(target.taskStatus, "canceled");
});

test("凭证路径：显式 sessionId 不看任务记录，queued=false、taskId=null", async () => {
  const target = await resolveTarget({ sessionId: SID }, { tasks: { get: async () => null } });
  assert.equal(target.sessionId, SID);
  assert.equal(target.taskId, null);
  assert.equal(target.queued, false);
  assert.equal(target.taskStatus, "");
});
