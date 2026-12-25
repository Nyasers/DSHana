// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// tests/host/byte-queue.test.mjs — 到达字节队列的取用语义
// 覆盖：单块内取用返回视图（零拷贝）、跨块取用拼一次且逐字相同、peek 不足返回 null、
// 空块被忽略、清零、越量取用抛错，以及「随机分块 vs 整段」的逐字等价。
import { test } from "node:test";
import assert from "node:assert/strict";

import { ByteQueue } from "../../packages/host/src/byte-queue.ts";

function body(n, seed = 7) {
  const out = Buffer.allocUnsafe(n);
  let x = seed;
  for (let i = 0; i < n; i += 1) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out[i] = x & 0xff;
  }
  return out;
}

test("单块内取用返回视图，内容与源一致", () => {
  const q = new ByteQueue();
  const src = body(64);
  q.push(src);
  const got = q.take(16);
  assert.equal(got.length, 16);
  assert.equal(got.buffer, src.buffer, "单块内取用不该新建缓冲");
  assert.deepEqual([...got], [...src.subarray(0, 16)]);
  assert.equal(q.length, 48);
});

test("跨块取用拼一次，逐字相同", () => {
  const q = new ByteQueue();
  const all = body(100);
  for (let at = 0; at < all.length; at += 7) q.push(all.subarray(at, Math.min(at + 7, all.length)));
  const got = q.take(100);
  assert.deepEqual([...got], [...all]);
  assert.equal(q.length, 0);
});

test("peek 不足返回 null，够了返回前 n 字节且不改队列", () => {
  const q = new ByteQueue();
  q.push(body(5));
  assert.equal(q.peek(6), null);
  const head = q.peek(5);
  assert.equal(head.length, 5);
  assert.equal(q.length, 5, "peek 不消费");
});

test("peek 跨块时拼出连续视图", () => {
  const q = new ByteQueue();
  const all = body(30);
  q.push(all.subarray(0, 3));
  q.push(all.subarray(3, 9));
  q.push(all.subarray(9));
  const head = q.peek(14);
  assert.deepEqual([...head], [...all.subarray(0, 14)]);
  assert.equal(q.length, 30);
});

test("连续小步取用与整段一致", () => {
  const q = new ByteQueue();
  const all = body(1013);
  for (let at = 0; at < all.length; at += 16) q.push(all.subarray(at, Math.min(at + 16, all.length)));
  const out = [];
  for (let left = 1013; left > 0;) {
    const n = Math.min(left, 13);
    out.push(q.take(n));
    left -= n;
  }
  assert.deepEqual([...Buffer.concat(out)], [...all]);
  assert.equal(q.length, 0);
});

test("空块不进队列", () => {
  const q = new ByteQueue();
  q.push(Buffer.alloc(0));
  assert.equal(q.length, 0);
  assert.equal(q.peek(1), null);
});

test("清零后长度归零、可取新数据", () => {
  const q = new ByteQueue();
  q.push(body(40));
  q.clear();
  assert.equal(q.length, 0);
  const fresh = body(9, 11);
  q.push(fresh);
  assert.deepEqual([...q.take(9)], [...fresh]);
});

test("越量取用抛错", () => {
  const q = new ByteQueue();
  q.push(body(3));
  assert.throws(() => q.take(4), RangeError);
});

test("随机分块与整段逐字等价（1000 轮固定种子）", () => {
  let x = 20261204;
  const rand = (n) => {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    return (x >>> 8) % n;
  };
  for (let round = 0; round < 1000; round += 1) {
    const all = body(1 + rand(400), round + 1);
    const q = new ByteQueue();
    const taken = [];
    let at = 0;
    while (at < all.length) {
      const step = 1 + rand(37);
      q.push(all.subarray(at, Math.min(at + step, all.length)));
      at += step;
      // 攒的过程中随时取一点：检验单块内与跨块两条路径的混合
      if (q.length > 0 && rand(3) === 0) taken.push(q.take(1 + rand(q.length)));
    }
    while (q.length > 0) taken.push(q.take(1 + Math.min(q.length - 1, rand(q.length))));
    assert.deepEqual([...Buffer.concat(taken)], [...all]);
  }
});
