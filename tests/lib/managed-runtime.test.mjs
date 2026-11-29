// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// tests/lib/managed-runtime.test.mjs — packages/runtime/src/managed-runtime.ts 纯函数单测（node --test）
// 覆盖：端口选取（区间随机 + 两端口不相等）、就绪标记（opaque）、子进程配置构造（与
// packages/host/src/options.ts 对偶）、runtime 终态错误归类（退出码契约 → 用户可读分类）。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  choosePort,
  chooseBridgePort,
  parsePortRange,
  readPortRange,
  FALLBACK_PORT_RANGE,
  makeReadyMarker,
  buildRuntimeConfig,
  buildRuntimeStartInput,
  classifyRuntimeFailure,
  READY_MARKER,
  RUNTIME_ENTRY,
  RUNTIME_HANDOFF_DIR,
  writeRuntimeConfigFile,
} from "@dshana/runtime/managed-runtime.ts";

import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

test("choosePort: 缺省区间 = 回落区间（宿主 service 端口契约 1024..65535）", () => {
  assert.ok(FALLBACK_PORT_RANGE.min >= 1024 && FALLBACK_PORT_RANGE.max <= 65536);
  assert.equal(choosePort(() => FALLBACK_PORT_RANGE.min), FALLBACK_PORT_RANGE.min);
  assert.equal(choosePort(() => FALLBACK_PORT_RANGE.max - 1), FALLBACK_PORT_RANGE.max - 1);
  for (let i = 0; i < 200; i++) {
    const p = choosePort();
    assert.ok(Number.isInteger(p) && p >= FALLBACK_PORT_RANGE.min && p < FALLBACK_PORT_RANGE.max, "port=" + p);
  }
});

test("chooseBridgePort: 只选中继端口（DSH 内部端口已交给系统，不再配对避让）", () => {
  assert.equal(chooseBridgePort(() => 40000, { min: 40000, max: 50000 }), 40000);
  for (let n = 0; n < 100; n++) {
    const p = chooseBridgePort();
    assert.ok(p >= FALLBACK_PORT_RANGE.min && p < FALLBACK_PORT_RANGE.max, "port=" + p);
  }
});

test("parsePortRange: Windows（netsh 的 Start Port / Number of Ports）", () => {
  const out = "\r\nProtocol tcp Dynamic Port Range\r\n---\r\nStart Port      : 49152\r\nNumber of Ports : 16384\r\n";
  const r = parsePortRange("win32", () => { throw new Error("不该读文件") }, () => out);
  assert.deepEqual(r, { min: 49152, max: 65536 });
});

test("parsePortRange: Linux（ip_local_port_range 两个数）", () => {
  const r = parsePortRange("linux", () => "32768\t60999\n", () => { throw new Error("不该 spawn") });
  assert.deepEqual(r, { min: 32768, max: 61000 });
});

test("parsePortRange: macOS（sysctl 两行两个数）", () => {
  const r = parsePortRange("darwin", () => { throw new Error("不该读文件") }, () => "49152\n65535\n");
  assert.deepEqual(r, { min: 49152, max: 65536 });
});

test("parsePortRange: 输出认不出时返回 null（由调用方回落）", () => {
  assert.equal(parsePortRange("win32", () => "", () => "乱入的文本"), null);
  assert.equal(parsePortRange("linux", () => "nonsense", () => ""), null);
  assert.equal(parsePortRange("darwin", () => "", () => "1"), null);
});

test("parsePortRange: spawn 抛错时不外泄，返回 null", () => {
  const r = parsePortRange("win32", () => "", () => { throw new Error("netsh 不存在") });
  assert.equal(r, null);
});

test("readPortRange: 本机读出来是一个合法区间（读不到则是回落值）", () => {
  const r = readPortRange();
  assert.ok(Number.isInteger(r.min) && Number.isInteger(r.max), JSON.stringify(r));
  assert.ok(r.min >= 1024 && r.max <= 65536 && r.min < r.max, JSON.stringify(r));
});

test("choosePort: 可注入区间（不再写死常量）", () => {
  assert.equal(choosePort((a) => a, { min: 40000, max: 50000 }), 40000);
});

test("buildRuntimeConfig: dshPort 允许 0（系统分配）", () => {
  const c = buildRuntimeConfig({ dataDir: "/x", dshPort: 0, bridgePort: 40000, bridgeKey: "k".repeat(32), controlKey: "c".repeat(32) });
  assert.equal(c.dshPort, 0);
});

test("makeReadyMarker: 前缀 + 随机 opaque；不含换行；两次不同", () => {
  const a = makeReadyMarker();
  const b = makeReadyMarker();
  assert.ok(a.startsWith(READY_MARKER + ":"));
  assert.ok(a.length > READY_MARKER.length + 16);
  assert.ok(!/[\r\n]/.test(a));
  assert.notEqual(a, b);
});

test("buildRuntimeStartInput: local-machine 只带认得的入参 + scope:\"app\"", () => {
  const input = buildRuntimeStartInput({
    dataDir: "/hana/app-data/dshana",
    configPath: "/hana/app-data/dshana/.runtime-tmp/runtime-abc.json",
    bridgePort: 4317,
    readyMarker: "DSH_READY:opaque",
  });
  assert.deepEqual(input, {
    runtime: "node",
    entry: RUNTIME_ENTRY,
    profile: "local-machine",
    network: "external",
    cwd: "/hana/app-data/dshana",
    args: ["/hana/app-data/dshana/.runtime-tmp/runtime-abc.json"],
    service: { port: 4317, readyMarker: "DSH_READY:opaque" },
    scope: "app",
  });
  // 宿主对 local-machine 是「键在就拒」（每个字段都是 !== undefined 判断），所以这四个键
  // 连 undefined 都不能出现；scope:"app" 是退出 AppHost 的 callToken 补丁（否则工具调用栈里的
  // callToken 会被补进来，与 local-machine 互斥）。
  for (const key of ["readRoots", "writeRoots", "callToken", "taskId"]) {
    assert.ok(!Object.hasOwn(input, key), key + " 不得出现在 local-machine 启动入参里");
  }
  assert.equal(input.scope, "app");
});

test("buildRuntimeConfig: 基础形态（与 options.js normalizeRuntimeConfig 对偶）", () => {
  const c = buildRuntimeConfig({ dataDir: "/hana/app-data/dshana", dshPort: 47120, bridgePort: 4317, bridgeKey: "k".repeat(32), controlKey: "c".repeat(32) });
  assert.deepEqual(c, {
    dataDir: "/hana/app-data/dshana",
    dshPort: 47120,
    bridgePort: 4317,
    bridgeKey: "k".repeat(32),
    controlKey: "c".repeat(32),
    readyMarker: READY_MARKER,
  });
});

test("buildRuntimeConfig: 覆盖项 depsRoot 只在显式传时出现", () => {
  const base = buildRuntimeConfig({ dataDir: "/x", dshPort: 1, bridgePort: 2, bridgeKey: "k".repeat(32), controlKey: "c".repeat(32) });
  assert.ok(!("depsRoot" in base));
  const full = buildRuntimeConfig({
    dataDir: "/x",
    dshPort: 8080,
    bridgePort: 8081,
    bridgeKey: "k".repeat(32),
    controlKey: "c".repeat(32),
    depsRoot: "/deps/node_modules",
    readyMarker: "MY_READY",
  });
  assert.deepEqual(full, {
    dataDir: "/x",
    dshPort: 8080,
    bridgePort: 8081,
    bridgeKey: "k".repeat(32),
    controlKey: "c".repeat(32),
    depsRoot: "/deps/node_modules",
    readyMarker: "MY_READY",
  });
});

test("buildRuntimeConfig: 必填缺失/非法抛错", () => {
  assert.throws(() => buildRuntimeConfig({ dshPort: 1, bridgePort: 2, bridgeKey: "k".repeat(32), controlKey: "c".repeat(32) }), /dataDir/);
  assert.throws(() => buildRuntimeConfig({ dataDir: "/x", bridgePort: 2, bridgeKey: "k".repeat(32), controlKey: "c".repeat(32) }), /dshPort/);
  assert.throws(() => buildRuntimeConfig({ dataDir: "/x", dshPort: 1, bridgeKey: "k".repeat(32), controlKey: "c".repeat(32) }), /bridgePort/);
  assert.throws(() => buildRuntimeConfig({ dataDir: "/x", dshPort: 1, bridgePort: 2, controlKey: "c".repeat(32) }), /bridgeKey/);
  assert.throws(() => buildRuntimeConfig({ dataDir: "/x", dshPort: 1, bridgePort: 2, bridgeKey: "k".repeat(32) }), /controlKey/);
});

test("buildRuntimeConfig: dshHome（当前数据源 W3）只在显式传时出现", () => {
  const base = buildRuntimeConfig({ dataDir: "/x", dshPort: 1, bridgePort: 2, bridgeKey: "k".repeat(32), controlKey: "c".repeat(32) });
  assert.ok(!("dshHome" in base), "未传时不出现（子进程自回落 <dataDir>/dsh-home）");
  const withHome = buildRuntimeConfig({ dataDir: "/x", dshHome: "/x/dsh-home", dshPort: 1, bridgePort: 2, bridgeKey: "k".repeat(32), controlKey: "c".repeat(32) });
  assert.equal(withHome.dshHome, "/x/dsh-home");
});

test("buildRuntimeConfig: 覆盖项 fatalPath 只在显式传时出现", () => {
  const base = buildRuntimeConfig({ dataDir: "/x", dshPort: 1, bridgePort: 2, bridgeKey: "k".repeat(32), controlKey: "c".repeat(32) });
  assert.ok(!("fatalPath" in base));
  const withFatal = buildRuntimeConfig({ dataDir: "/x", dshPort: 1, bridgePort: 2, bridgeKey: "k".repeat(32), controlKey: "c".repeat(32), fatalPath: "/x/runtime-fatal.json" });
  assert.equal(withFatal.fatalPath, "/x/runtime-fatal.json");
});

test("classifyRuntimeFailure: 退出码契约归类（packages/host/src/main.ts EXIT 同步）", () => {
  assert.equal(classifyRuntimeFailure({ exitCode: 7 }).kind, "port-busy");
  assert.equal(classifyRuntimeFailure({ exitCode: 4 }).kind, "deps");
  assert.equal(classifyRuntimeFailure({ exitCode: 5 }).kind, "seed");
  assert.equal(classifyRuntimeFailure({ exitCode: 6 }).kind, "boot-failed");
  assert.equal(classifyRuntimeFailure({ state: "failed" }).kind, "boot-failed");
  assert.equal(classifyRuntimeFailure({ state: "exited", exitCode: 1 }).kind, "boot-failed");
  assert.equal(classifyRuntimeFailure(null).kind, "unknown");
  assert.equal(classifyRuntimeFailure({}).kind, "unknown");
  // userText 非空且含指引
  for (const info of [{ exitCode: 7 }, { exitCode: 4 }, { state: "failed" }, null]) {
    const c = classifyRuntimeFailure(info);
    assert.ok(c.userText && c.userText.length > 10, "userText " + c.kind);
  }
});

test("常量契约：entry 相对安装根 / marker 前缀 / 端口区间", () => {
  assert.equal(RUNTIME_ENTRY, "bin/dsh.mjs");
  assert.equal(READY_MARKER, "DSH_READY");
});

test("私有运行时配置落在宿主临时目录 .runtime-tmp，不另开目录", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "dshana-handoff-"));
  try {
    const path = writeRuntimeConfigFile(dataDir, { dataDir, dshPort: 1, bridgePort: 2, bridgeKey: "k".repeat(16), controlKey: "c".repeat(16), readyMarker: "m" });
    assert.equal(dirname(path), join(dataDir, RUNTIME_HANDOFF_DIR));
    assert.ok(existsSync(path));
    assert.equal(JSON.parse(readFileSync(path, "utf8")).dataDir, dataDir);
    assert.equal(existsSync(join(dataDir, "integration")), false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
