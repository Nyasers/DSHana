// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// tests/lib/session-serialize.test.mjs — packages/session/src/session-serialize.ts 同会话串行化单测
// 覆盖：同 session 后到任务等前任务退出、不同 session 并行、create 槽位先占后放，
// 以及 isSessionTurnBusy（锁兼作 send 的「会不会等」判据）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { withSessionTurn, enterSessionTurn, isSessionTurnBusy } from "@dshana/session/session-serialize.ts";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

test("同 session：任务严格串行（后到不重叠）", async () => {
  const order = [];
  const p1 = withSessionTurn("s1", async () => {
    order.push("a-start");
    await sleep(30);
    order.push("a-end");
    return "a";
  });
  const p2 = withSessionTurn("s1", async () => {
    order.push("b-start");
    return "b";
  });
  const results = await Promise.all([p1, p2]);
  assert.deepEqual(results, ["a", "b"]);
  assert.deepEqual(order, ["a-start", "a-end", "b-start"]); // b 必须等 a 完全退出
});

test("不同 session：互不阻塞（并发执行）", async () => {
  let done = 0;
  const mk = (sid, label) => withSessionTurn(sid, async () => {
    await sleep(20);
    done += 1;
    return label;
  });
  const ps = [mk("x1", "1"), mk("x2", "2"), mk("x3", "3")];
  await Promise.all(ps);
  assert.equal(done, 3);
});

test("enterSessionTurn：create 槽位先占，run 内并发 send 等待", async () => {
  const order = [];
  const release = enterSessionTurn("new1");
  const send = withSessionTurn("new1", async () => {
    order.push("send");
    return "ok";
  });
  await sleep(10);
  assert.deepEqual(order, []); // create 槽位未放，send 未启动
  release();
  assert.equal(await send, "ok");
  assert.deepEqual(order, ["send"]);
});

test("enterSessionTurn：重复占位抛错（防 create/send 重叠）", () => {
  const release = enterSessionTurn("dup");
  assert.throws(() => enterSessionTurn("dup"), /已有排队提交/);
  // 释放后可再占
  release();
  const release2 = enterSessionTurn("dup");
  assert.equal(typeof release2, "function");
});

// 这张 Map 兼作 send 的准入判据：有活 ⇒ 现在提交只能等 ⇒ 必须在取锁前拒。
test("isSessionTurnBusy：占位/排队期间为真，释放后为假", async () => {
  assert.equal(isSessionTurnBusy("busy1"), false, "干净会话不该判忙");

  const release = enterSessionTurn("busy1");
  assert.equal(isSessionTurnBusy("busy1"), true, "create 槽位占着 = 忙");
  release();
  assert.equal(isSessionTurnBusy("busy1"), false, "释放后不忙");

  // 关键点：withSessionTurn 在 **进入时**（还没轮到自己跑）就注册，所以后到的提交一问就知道要等。
  let open = null;
  const first = withSessionTurn("busy2", () => new Promise((r) => { open = r; }));
  assert.equal(isSessionTurnBusy("busy2"), true, "前一条没退出时，后到的一问就是忙");
  const second = withSessionTurn("busy2", async () => "b");
  await sleep(5);
  assert.equal(isSessionTurnBusy("busy2"), true, "后到的那条也注册了，但同样等前一条退出");
  open();
  await Promise.all([first, second]);
  assert.equal(isSessionTurnBusy("busy2"), false, "两条都退出后队列清干净");
});
