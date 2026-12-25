// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// tests/build/cli-args.test.mjs — 命令行取值的边界（scripts/shared/cli-args.mts）
// 重点：pnpm 把 `pnpm run <script> -- --flag v` 的 `--` 原样传给脚本时，旗标不能被吞掉。
import { test } from "node:test";
import assert from "node:assert/strict";

import { argValue, hasFlag } from "../../scripts/shared/cli-args.mts";

function withArgv(args, fn) {
  const saved = process.argv;
  process.argv = [process.execPath, "script.mts", ...args];
  try {
    return fn();
  } finally {
    process.argv = saved;
  }
}

test("前导 `--`（pnpm run 的透传形态）不吞掉后面的旗标", () => {
  withArgv(["--", "--target", "universal", "--publisher", "Nyasers"], () => {
    assert.equal(argValue("--publisher"), "Nyasers");
    assert.equal(argValue("--target"), "universal");
  });
});

test("没有前导 `--` 时取值行为不变", () => {
  withArgv(["--target", "universal", "--publisher=Nyasers", "--no-wait"], () => {
    assert.equal(argValue("--publisher"), "Nyasers");
    assert.equal(argValue("--target"), "universal");
    assert.equal(hasFlag("--no-wait"), true);
    assert.equal(hasFlag("--missing"), false);
  });
});

test("只剥前导的那一个 `--`，中间出现的 `--` 仍是 parseArgs 的终止符", () => {
  withArgv(["--", "--target", "universal", "--", "--publisher", "Nyasers"], () => {
    assert.equal(argValue("--target"), "universal");
    assert.equal(argValue("--publisher"), null);
  });
});
