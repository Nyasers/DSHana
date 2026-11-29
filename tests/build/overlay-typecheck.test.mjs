// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// tests/build/overlay-typecheck.test.mjs — 覆盖层类型检查的解析与选文件（scripts/check/overlay.mts）
// 重点：诊断必须按"是不是我们的文件"分流——上游诊断只计数，我们的诊断必须拦。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  overlayTsconfig,
  overlayTsFiles,
  parseOverlayDiagnostics,
} from "../../scripts/check/overlay.mts";

test("overlayTsFiles：只挑 ts/tsx/mts/cts，容忍字符串与 {path} 两种形态", () => {
  assert.deepEqual(
    overlayTsFiles([
      { path: "src/client/AppFrame.tsx" },
      { path: "src/client/index.ts" },
      { path: "src/client/styles.css" },
      { path: "src/client/notes.md" },
      "src/client/extra.mts",
      null,
      {},
    ]),
    ["src/client/AppFrame.tsx", "src/client/index.ts", "src/client/extra.mts"],
  );
  assert.deepEqual(overlayTsFiles(undefined), []);
});

test("parseOverlayDiagnostics：四分流——我们的错/其它（计入不拦）/上游/配置级", () => {
  const out = [
    "src/client/AppFrame.tsx(139,42): error TS2304: Cannot find name 'role'.",
    "src/client/AppFrame.tsx(29,18): error TS2344: Type '\"root\"' does not satisfy the constraint.",
    "src/client/columns.ts(12,5): warning TS6133: 'x' is declared but its value is never read.",
    "src/slots.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.",
    ".\\src\\client\\index.ts(7,9): error TS2552: Cannot find name 'sesion'. Did you mean 'session'?",
    "tsconfig.overlay.json(22,5): error TS5102: Option 'baseUrl' has been removed.",
    "  ",
    "some noise line without location",
  ].join("\n");
  const { mine, other, upstream, config } = parseOverlayDiagnostics(out, ["src/client/AppFrame.tsx", "src/client/index.ts"]);
  assert.deepEqual(mine.map((d) => d.code), ["TS2304", "TS2552"], "只有失败清单里的码判失败");
  assert.deepEqual(mine[0], {
    file: "src/client/AppFrame.tsx",
    line: 139,
    col: 42,
    severity: "error",
    code: "TS2304",
    message: "Cannot find name 'role'.",
  });
  assert.deepEqual(other.map((d) => d.code), ["TS2344"], "跨包契约类算计入不拦");
  assert.deepEqual(upstream.map((d) => d.file), ["src/client/columns.ts", "src/slots.ts"]);
  assert.equal(config.length, 1, "落不到源码文件里的诊断算配置级（检查器没真跑）");
  assert.equal(config[0].code, "TS5102");
});

test("parseOverlayDiagnostics：按 delta 行归因——上游原文行只计数，我们的行判失败", () => {
  const out = [
    "src/commands.ts(180,42): error TS2304: Cannot find name 'role'.",
    "src/commands.ts(305,67): error TS2551: Property 'persistedEventCount' does not exist on type 'SessionObservation'.",
  ].join("\n");
  // overlay 行 164-200 是我们的 delta（applyRequestSelection），305 是上游原文
  const hunks = new Map([["src/commands.ts", [{ start: 164, end: 200 }]]]);
  const { mine, upstream } = parseOverlayDiagnostics(out, ["src/commands.ts"], hunks);
  assert.deepEqual(mine.map((d) => d.code), ["TS2304"], "delta 区间内的非豁免码必须判失败");
  assert.deepEqual(upstream.map((d) => d.line), [305], "上游原文行只计数");
  // 算不出 delta 区间（缺 tag/upstreamDir）时退回「整份文件都是我们的」：宁可严，不可静默放过
  const fallback = parseOverlayDiagnostics(out, ["src/commands.ts"]);
  assert.deepEqual(fallback.mine.map((d) => d.code), ["TS2304", "TS2551"]);
});

test("parseOverlayDiagnostics：类型当值用不因行号而赦免（上游行也判失败）", () => {
  const out = [
    "src/x.ts(9,15): error TS1361: 'Y' cannot be used as a value because it was imported using 'import type'.",
    "src/x.ts(305,67): error TS2693: 'T' only refers to a type, but is being used as a value here.",
    "src/x.ts(305,72): error TS1005: ';' expected.",
    "src/x.ts(305,67): error TS2551: Property 'nope' does not exist on type 'S'.",
  ].join("\n");
  // 空区间 = 这份文件与上游逐字相同：上游行只计数，但 intrinsic 码（类型当值用 / 语法错）仍算我们的
  const verbatim = parseOverlayDiagnostics(out, ["src/x.ts"], new Map([["src/x.ts", []]]));
  assert.deepEqual(verbatim.mine.map((d) => d.code), ["TS1361", "TS2693", "TS1005"]);
  assert.deepEqual(verbatim.upstream.map((d) => d.code), ["TS2551"]);
  // 单份 null（上游没这份文件，整份是我们新写的）与 Map 里没这个文件：整份都算我们的
  for (const hunks of [new Map([["src/x.ts", null]]), new Map()]) {
    const all = parseOverlayDiagnostics(out, ["src/x.ts"], hunks);
    assert.deepEqual(all.mine.map((d) => d.code), ["TS1361", "TS2693", "TS1005", "TS2551"]);
    assert.deepEqual(all.upstream, []);
  }
});

test("parseOverlayDiagnostics：空输出/非字符串不炸", () => {
  assert.deepEqual(parseOverlayDiagnostics("", ["a.ts"]), { mine: [], other: [], upstream: [], config: [] });
  assert.deepEqual(parseOverlayDiagnostics(null, []), { mine: [], other: [], upstream: [], config: [] });
});

test("overlayTsconfig：noEmit + bundler 解析 + react-jsx（覆盖层要能在暂存树里被查）", () => {
  const cfg = overlayTsconfig();
  assert.equal(cfg.compilerOptions.noEmit, true);
  assert.equal(cfg.compilerOptions.moduleResolution, "bundler");
  assert.equal(cfg.compilerOptions.jsx, "react-jsx");
  assert.equal(cfg.compilerOptions.skipLibCheck, true);
  assert.deepEqual(cfg.include, ["src/**/*.ts", "src/**/*.tsx"]);
});
