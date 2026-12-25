// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// tests/host/profile-align.test.mjs — boot 前官方按需 bundle 依赖对齐（packages/host/src/profile-align.ts）
//
// 规划器只认四条件同时成立的依赖：在 dependencies、在 dsh.profile.bundles（已启用）、在官方按需
// 名单、精确 semver 且不等于当前 runtime 版本。执行器复用插件管理器的安装接口；这里用注入的
// runner 钉住调用形状与失败放行，不真跑 pnpm。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  alignProfileDependencies,
  isExactSemver,
  loadOfficialBundleLists,
  planProfileAlign,
  resolveInstallModule,
} from "../../packages/host/src/profile-align.ts";

const RUNTIME = "0.4.0-alpha.1";
const TIMELINE = "@deepseek-ai/dsh-timeline";
const TERMINAL = "@deepseek-ai/dsh-experimental-terminal-bundle";
const AUTO_REVIEW = "@deepseek-ai/dsh-experimental-auto-review";
const TITLES = "@deepseek-ai/dsh-experimental-session-titles-bundle";
const MARKET = "@deepseek-ai/dsh-experimental-plugin-market-bundle";
const THIRD_PARTY = "dsh-context";

function manifestOf({ bundles, dependencies }) {
  return { name: "dsh-profile-dshana", private: true, dsh: { profile: { bundles } }, dependencies };
}

function withTempProfile(manifest, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "profile-align-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

function cleanup(dir) {
  rmSync(dir, { recursive: true, force: true });
}

test("isExactSemver 只认精确版本串", () => {
  for (const value of ["0.3.0-rc.4", "0.4.0-alpha.1", "1.2.3", "1.2.3+build.7"]) {
    assert.equal(isExactSemver(value), true, value);
  }
  for (const value of ["^0.3.0", "~0.3.0", ">=0.3.0", "0.3", "*", "latest", "link:../x", "file:../x", "git+https://x/y.git", "workspace:*", "", null, undefined]) {
    assert.equal(isExactSemver(value), false, String(value));
  }
});

test("规划：只选已启用、官方按需、精确且不等于运行时的依赖，顺序照 dependencies", () => {
  const manifest = manifestOf({
    bundles: ["@deepseek-ai/dsh-base", TIMELINE, TERMINAL, THIRD_PARTY, AUTO_REVIEW, TITLES],
    dependencies: {
      [TIMELINE]: "0.3.0-rc.4",
      [TERMINAL]: "0.3.0-rc.4",
      [THIRD_PARTY]: "0.100.0",
      [AUTO_REVIEW]: RUNTIME,
      [TITLES]: "link:../local",
      [MARKET]: "0.3.0-rc.4",
    },
  });
  const plan = planProfileAlign(manifest, {
    runtimeVersion: RUNTIME,
    officialOnDemand: [TIMELINE, TERMINAL, AUTO_REVIEW, TITLES, MARKET],
    retired: [],
  });
  assert.deepEqual(plan, [
    { name: TIMELINE, from: "0.3.0-rc.4", to: RUNTIME },
    { name: TERMINAL, from: "0.3.0-rc.4", to: RUNTIME },
  ]);
});

test("规划：未启用的官方旧 pin 不碰", () => {
  const manifest = manifestOf({ bundles: ["@deepseek-ai/dsh-base"], dependencies: { [MARKET]: "0.3.0-rc.4" } });
  assert.deepEqual(planProfileAlign(manifest, { runtimeVersion: RUNTIME, officialOnDemand: [MARKET] }), []);
});

test("规划：退役 bundle 跳过", () => {
  const manifest = manifestOf({ bundles: [TIMELINE], dependencies: { [TIMELINE]: "0.3.0-rc.4" } });
  assert.deepEqual(planProfileAlign(manifest, { runtimeVersion: RUNTIME, officialOnDemand: [TIMELINE], retired: [TIMELINE] }), []);
});

test("规划：第三方或不在官方名单的依赖不碰", () => {
  const manifest = manifestOf({ bundles: [THIRD_PARTY, TIMELINE], dependencies: { [THIRD_PARTY]: "0.100.0", [TIMELINE]: "0.3.0-rc.4" } });
  assert.deepEqual(planProfileAlign(manifest, { runtimeVersion: RUNTIME, officialOnDemand: [TIMELINE] }), [
    { name: TIMELINE, from: "0.3.0-rc.4", to: RUNTIME },
  ]);
});

test("规划：非精确规格全部跳过", () => {
  const specs = ["link:../x", "file:../x", "git+https://example/x.git#abc", "^0.3.0", "~0.3.0", "workspace:*", "0.3.0-rc.4 || 0.4.0-alpha.1"];
  for (const spec of specs) {
    const manifest = manifestOf({ bundles: [TIMELINE], dependencies: { [TIMELINE]: spec } });
    assert.deepEqual(planProfileAlign(manifest, { runtimeVersion: RUNTIME, officialOnDemand: [TIMELINE] }), [], spec);
  }
});

test("规划：清单、依赖、层列或运行时版本缺失/非法时返回空", () => {
  const ok = manifestOf({ bundles: [TIMELINE], dependencies: { [TIMELINE]: "0.3.0-rc.4" } });
  assert.deepEqual(planProfileAlign(null, { runtimeVersion: RUNTIME, officialOnDemand: [TIMELINE] }), []);
  assert.deepEqual(planProfileAlign([], { runtimeVersion: RUNTIME, officialOnDemand: [TIMELINE] }), []);
  assert.deepEqual(planProfileAlign(manifestOf({ bundles: [TIMELINE], dependencies: null }), { runtimeVersion: RUNTIME, officialOnDemand: [TIMELINE] }), []);
  assert.deepEqual(planProfileAlign({ dependencies: { [TIMELINE]: "0.3.0-rc.4" } }, { runtimeVersion: RUNTIME, officialOnDemand: [TIMELINE] }), []);
  assert.deepEqual(planProfileAlign(ok, { runtimeVersion: "latest", officialOnDemand: [TIMELINE] }), []);
  assert.deepEqual(planProfileAlign(ok, { runtimeVersion: undefined, officialOnDemand: [TIMELINE] }), []);
});

test("执行器：按候选逐包调用 runPluginCommand，带 expected / save-exact / activateNewBundles:false", async () => {
  const manifest = manifestOf({
    bundles: [TIMELINE, TERMINAL, AUTO_REVIEW],
    dependencies: { [TIMELINE]: "0.3.0-rc.4", [TERMINAL]: "0.3.0-rc.4", [AUTO_REVIEW]: RUNTIME },
  });
  const dir = withTempProfile(manifest, { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
  try {
    const calls = [];
    const infos = [];
    const result = await alignProfileDependencies({
      profileDir: dir,
      installAnchor: join(dir, "fake-install", "@deepseek-ai", "dsh", "package.json"),
      runtimeVersion: RUNTIME,
      officialOnDemand: [TIMELINE, TERMINAL, AUTO_REVIEW],
      profileName: "dshana",
      cwd: dir,
      home: dir,
      runner: async (context, args, options) => {
        calls.push({ context, args, options });
        return { exitCode: 0 };
      },
      log: { info: (m) => infos.push(m), warn: () => assert.fail("不应告警") },
    });
    assert.equal(result.status, "done");
    assert.equal(result.aligned.length, 2);
    assert.equal(result.failed.length, 0);
    assert.deepEqual(calls.map((c) => c.args), [
      ["add", `${TIMELINE}@${RUNTIME}`, "--save-exact"],
      ["add", `${TERMINAL}@${RUNTIME}`, "--save-exact"],
    ]);
    for (const [index, call] of calls.entries()) {
      const name = [TIMELINE, TERMINAL][index];
      assert.equal(call.context.profile, "dshana");
      assert.equal(call.context.dir, dir);
      assert.equal(call.context.cwd, dir);
      assert.equal(call.context.home, dir);
      assert.equal(call.options.execution, "service");
      assert.equal(call.options.activateNewBundles, false);
      assert.deepEqual(call.options.expected, { name, version: RUNTIME });
      assert.ok(call.options.signal instanceof AbortSignal);
      assert.equal(typeof call.options.idleTimeoutMs, "number");
    }
    assert.equal(infos.length, 2);
    const backup = join(dir, ".plugin-manager", "align-backup");
    assert.equal(readFileSync(join(backup, "package.json"), "utf8"), readFileSync(join(dir, "package.json"), "utf8"));
    assert.equal(readFileSync(join(backup, "pnpm-lock.yaml"), "utf8"), "lockfileVersion: '9.0'\n");
  } finally {
    cleanup(dir);
  }
});

test("执行器：单包失败只告警并继续下一个", async () => {
  const manifest = manifestOf({
    bundles: [TIMELINE, TERMINAL],
    dependencies: { [TIMELINE]: "0.3.0-rc.4", [TERMINAL]: "0.3.0-rc.4" },
  });
  const dir = withTempProfile(manifest);
  try {
    const calls = [];
    const warns = [];
    const result = await alignProfileDependencies({
      profileDir: dir,
      installAnchor: join(dir, "install", "package.json"),
      runtimeVersion: RUNTIME,
      officialOnDemand: [TIMELINE, TERMINAL],
      runner: async (_context, args) => {
        calls.push(args[1]);
        if (args[1].startsWith(TIMELINE)) return { exitCode: 1, output: "boom\nline2\nline3\n" };
        return { exitCode: 0 };
      },
      log: { warn: (m) => warns.push(m) },
    });
    assert.equal(calls.length, 2);
    assert.equal(result.status, "partial");
    assert.deepEqual(result.aligned.map((i) => i.name), [TERMINAL]);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].name, TIMELINE);
    assert.match(result.failed[0].reason, /exitCode=1/);
    assert.match(result.failed[0].reason, /line3/);
    assert.equal(warns.length, 1);
  } finally {
    cleanup(dir);
  }
});

test("执行器：总时限耗尽后跳过剩余候选并告警", async () => {
  const manifest = manifestOf({
    bundles: [TIMELINE, TERMINAL],
    dependencies: { [TIMELINE]: "0.3.0-rc.4", [TERMINAL]: "0.3.0-rc.4" },
  });
  const dir = withTempProfile(manifest);
  try {
    const calls = [];
    const warns = [];
    const result = await alignProfileDependencies({
      profileDir: dir,
      installAnchor: join(dir, "install", "package.json"),
      runtimeVersion: RUNTIME,
      officialOnDemand: [TIMELINE, TERMINAL],
      totalTimeoutMs: 20,
      timeoutMs: 1000,
      runner: async (_context, args) => {
        calls.push(args[1]);
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { exitCode: 0 };
      },
      log: { warn: (m) => warns.push(m) },
    });
    assert.equal(calls.length, 1);
    assert.equal(result.status, "partial");
    assert.equal(result.aligned.length, 1);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].name, TERMINAL);
    assert.match(result.failed[0].reason, /总时限/);
    assert.equal(warns.length, 1);
  } finally {
    cleanup(dir);
  }
});

test("执行器：runner 抛错被吞掉，返回 failed", async () => {
  const manifest = manifestOf({ bundles: [TIMELINE], dependencies: { [TIMELINE]: "0.3.0-rc.4" } });
  const dir = withTempProfile(manifest);
  try {
    const warns = [];
    const result = await alignProfileDependencies({
      profileDir: dir,
      installAnchor: join(dir, "install", "package.json"),
      runtimeVersion: RUNTIME,
      officialOnDemand: [TIMELINE],
      runner: async () => { throw new Error("spawn pnpm ENOENT"); },
      log: { warn: (m) => warns.push(m) },
    });
    assert.equal(result.status, "failed");
    assert.equal(result.failed[0].reason, "spawn pnpm ENOENT");
    assert.equal(warns.length, 1);
  } finally {
    cleanup(dir);
  }
});

test("执行器：没有候选时不加载 runner、不备份", async () => {
  const manifest = manifestOf({ bundles: [TIMELINE], dependencies: { [TIMELINE]: RUNTIME } });
  const dir = withTempProfile(manifest);
  try {
    const result = await alignProfileDependencies({
      profileDir: dir,
      installAnchor: join(dir, "install", "package.json"),
      runtimeVersion: RUNTIME,
      officialOnDemand: [TIMELINE],
      runner: async () => assert.fail("不应调用"),
    });
    assert.equal(result.status, "noop");
    assert.equal(existsSync(join(dir, ".plugin-manager", "align-backup")), false);
  } finally {
    cleanup(dir);
  }
});

test("执行器：读不到 profile 清单或解析不到安装接口时返回 skipped 而不抛", async () => {
  const missing = mkdtempSync(join(tmpdir(), "profile-align-empty-"));
  try {
    const noManifest = await alignProfileDependencies({
      profileDir: missing,
      installAnchor: join(missing, "install", "package.json"),
      runtimeVersion: RUNTIME,
      officialOnDemand: [TIMELINE],
    });
    assert.equal(noManifest.status, "skipped");
  } finally {
    cleanup(missing);
  }
  const manifest = manifestOf({ bundles: [TIMELINE], dependencies: { [TIMELINE]: "0.3.0-rc.4" } });
  const dir = withTempProfile(manifest);
  try {
    const warns = [];
    const result = await alignProfileDependencies({
      profileDir: dir,
      installAnchor: join(dir, "no-such-install", "package.json"),
      runtimeVersion: RUNTIME,
      officialOnDemand: [TIMELINE],
      log: { warn: (m) => warns.push(m) },
    });
    assert.equal(result.status, "skipped");
    assert.equal(result.aligned.length, 0);
    assert.equal(warns.length, 1);
  } finally {
    cleanup(dir);
  }
});

test("loadOfficialBundleLists：从安装树的官方包读按需名单与退役名单", async () => {
  const installAnchor = fileURLToPath(new URL("../../node_modules/@deepseek-ai/dsh/package.json", import.meta.url));
  assert.equal(existsSync(installAnchor), true, "devDependencies 未安装：先 pnpm install");
  const lists = await loadOfficialBundleLists(installAnchor);
  assert.ok(lists.officialOnDemand.includes(TIMELINE));
  assert.ok(lists.retired.includes("@deepseek-ai/dsh-experimental-schedule-bundle"));
});

test("resolveInstallModule：解析不到时给出可读错误", () => {
  assert.throws(
    () => resolveInstallModule(join(tmpdir(), "profile-align-no-install", "package.json"), "@deepseek-ai/dsh-official-bundles"),
    /无法从安装树解析 @deepseek-ai\/dsh-official-bundles/,
  );
});
