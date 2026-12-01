// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// tests/build/integrations.test.mjs — 集成层漂移闸（scripts/integrations/index.mts）单测
// 重点：闸必须在「上游变了」时响，且报错要指名该 rebase 哪个文件、哈希改成什么。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import postcss from "postcss";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  dshVersionOf,
  sha256,
  tagForVersion,
  verifyIntegrations,
} from "../../scripts/integrations/verify.mts";
import { deltaOf, describeDelta } from "../../scripts/integrations/delta.mts";
import {
  REPO_ROOT,
  loadIntegrations,
  stageIntegrations,
} from "../../scripts/integrations/mirror.mts";
import { dshPin } from "../../scripts/shared/version.mts";
import { extractRequires, duplicateCssClasses, patchGeneratedRequestModel, readPlatformWords, sourceSpecifiers } from "../../scripts/integrations/build.mts";
import { MIRROR } from "../../scripts/integrations/mirror.mts";
import { cssScopeOf, scopedClassName, scopeSelector } from "../../packages/app/src/cordis/client-config.mts";

const upstreamFile = "packages/client/ui-layout/src/client/index.ts";

test("CLI: 未知子命令 exit 2（不再落进默认分支白跑一次 verify）", () => {
  const r = spawnSync(process.execPath, ["scripts/integrations/index.mts", "buid"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(r.status, 2);
  assert.match(`${r.stdout}${r.stderr}`, /未知子命令/);
});

test("tagForVersion: pin 的版本 → 上游 tag", () => {
  assert.equal(tagForVersion("0.1.5-rc.2"), "dsh-v0.1.5-rc.2");
  assert.equal(tagForVersion(" 0.1.2-rc.1 "), "dsh-v0.1.2-rc.1");
});

test("dshVersionOf: 取 pin 版本，缺失返回 null", () => {
  assert.equal(dshVersionOf({ dependencies: { "@deepseek-ai/dsh": "0.1.5-rc.2" } }), "0.1.5-rc.2");
  assert.equal(dshVersionOf({ dependencies: {} }), null);
  assert.equal(dshVersionOf(null), null);
});

test("sha256: 缓冲与字符串一致、可复现", () => {
  assert.equal(sha256("abc"), sha256(Buffer.from("abc", "utf8")));
  assert.equal(sha256("abc").length, 64);
});

test("闸通过：哈希与上游一致时计数正确", () => {
  const content = "export const inject = ['slots']\n";
  const integrations = [
    {
      dir: "ui-layout",
      package: "@deepseek-ai/dsh-client-ui-layout",
      upstreamDir: "packages/client/ui-layout",
      files: [{ path: "src/client/index.ts", upstreamSha256: sha256(content) }],
    },
  ];
  const r = verifyIntegrations(integrations, (rel) => (rel === upstreamFile ? Buffer.from(content) : null));
  assert.equal(r.packages, 1);
  assert.equal(r.files, 1);
  assert.deepEqual(r.empty, []);
});

test("闸会响：上游变了 → 抛错并指名 rebase 的文件与新哈希", () => {
  const recorded = sha256("旧的上游内容");
  const integrations = [
    {
      dir: "ui-layout",
      package: "@deepseek-ai/dsh-client-ui-layout",
      upstreamDir: "packages/client/ui-layout",
      files: [{ path: "src/client/index.ts", upstreamSha256: recorded }],
    },
  ];
  const now = "上游改过了";
  assert.throws(
    () => verifyIntegrations(integrations, () => Buffer.from(now)),
    (e) => {
      assert.match(e.message, /已过期/);
      assert.match(e.message, /integrations\/ui-layout\/files\/src\/client\/index\.ts/);
      assert.ok(e.message.includes(sha256(now)), "报错里要给出新哈希，便于直接更新清单");
      assert.equal(e.problems.length, 1);
      return true;
    },
  );
});

test("闸会响：上游文件不存在（路径被移动）", () => {
  const integrations = [
    {
      dir: "ui-sidebar",
      package: "@deepseek-ai/dsh-client-ui-sidebar",
      upstreamDir: "packages/client/ui-sidebar",
      files: [{ path: "src/client/index.ts", upstreamSha256: sha256("x") }],
    },
  ];
  assert.throws(() => verifyIntegrations(integrations, () => null), /上游不存在/);
});

test("闸会响：清单自身不合法（缺 upstreamSha256 / 缺 path / 缺 upstreamDir）", () => {
  const bad = [
    { dir: "a", package: "p", upstreamDir: "d", files: [{ path: "f.ts" }] },
    { dir: "b", package: "p", upstreamDir: "d", files: [{ upstreamSha256: sha256("x") }] },
    { dir: "c", package: "p", files: [] },
  ];
  assert.throws(() => verifyIntegrations(bad, () => Buffer.from("x")), (e) => {
    assert.match(e.message, /未记录合法的 upstreamSha256/);
    assert.match(e.message, /缺少 path/);
    assert.match(e.message, /缺少 upstreamDir/);
    return true;
  });
});

test("尚无 overlay 的集成被记为 empty（允许，但会被提示）", () => {
  const integrations = [
    { dir: "ui-layout", package: "p", upstreamDir: "d", files: [] },
    { dir: "ui-sidebar", package: "p", upstreamDir: "d", files: [] },
  ];
  const r = verifyIntegrations(integrations, () => null);
  assert.equal(r.files, 0);
  assert.deepEqual(r.empty, ["ui-layout", "ui-sidebar"]);
});

test("闸会响：delta 弄丢了（上游哈希对得上，但 delta 指纹不对）", () => {
  const upstream = "a\nb\nc\n";
  // 我们的 overlay 曾经在上游 b 的位置加了一行；rebase 时被整份上游覆盖，delta 没了。
  const integrations = [
    {
      dir: "ui-layout",
      package: "p",
      upstreamDir: "d",
      files: [{ path: "src/x.ts", upstreamSha256: sha256(upstream), deltaSha256: sha256("原 delta") }],
    },
  ];
  assert.throws(
    () => verifyIntegrations(integrations, () => Buffer.from(upstream), {
      readOverlay: () => upstream, // overlay 与上游逐字相同 = delta 被冲掉了
    }),
    (e) => {
      assert.match(e.message, /delta 漂了/);
      assert.match(e.message, /上游哈希对得上/);
      return true;
    },
  );
});

test("delta 指纹对得上时通过，并计入 deltaChecked", () => {
  const upstream = "a\nb\nc\n";
  const overlay = "a\nb\nB\nc\n";
  const integrations = [
    {
      dir: "ui-layout",
      package: "p",
      upstreamDir: "d",
      files: [{ path: "src/x.ts", upstreamSha256: sha256(upstream), deltaSha256: "__placeholder__" }],
    },
  ];
  // 先用真 delta 算出指纹，再拿它当记录值（纯函数，不碰文件系统）
  const fingerprint = deltaOf(upstream, overlay).sha256;
  integrations[0].files[0].deltaSha256 = fingerprint;
  const r = verifyIntegrations(integrations, () => Buffer.from(upstream), { readOverlay: () => overlay });
  assert.equal(r.files, 1);
  assert.equal(r.deltaChecked, 1);
});

test("清单没写 deltaSha256 时跳过第二道闸（向后兼容）", () => {
  const upstream = "a\n";
  const integrations = [
    { dir: "a", package: "p", upstreamDir: "d", files: [{ path: "x.ts", upstreamSha256: sha256(upstream) }] },
  ];
  const r = verifyIntegrations(integrations, () => Buffer.from(upstream), { readOverlay: () => "a\nb\n" });
  assert.equal(r.files, 1);
  assert.equal(r.deltaChecked, 0);
});

test("deltaOf：无 delta 时区间为空、计数为 0", () => {
  const r = deltaOf("a\nb\n", "a\nb\n");
  assert.deepEqual(r.hunks, []);
  assert.equal(r.added, 0);
  assert.equal(r.removed, 0);
  assert.match(describeDelta(r), /无 delta/);
});

test("deltaOf：区间是 overlay 侧行号、连续改动折叠成一段", () => {
  const upstream = "a\nb\nc\nd\ne\n";
  const overlay = "a\nb\nX\nY\nd\ne\n";
  const r = deltaOf(upstream, overlay);
  assert.equal(r.added, 2);
  assert.equal(r.removed, 1);
  assert.deepEqual(r.hunks, [{ start: 3, end: 4 }]);
});

test("deltaOf：指纹只跟内容走，上游其他行改动不影响同一份 delta", () => {
  // 同一处改动放在不同位置：内容一样，指纹应当一样（行号不进指纹）
  const a = deltaOf("a\nb\nc\n", "a\nb\nX\nc\n");
  const b = deltaOf("d\ne\nf\n", "d\ne\nX\nf\n");
  assert.equal(a.sha256, b.sha256);
  // 改动内容变了，指纹必变
  const c = deltaOf("a\nb\nc\n", "a\nb\nY\nc\n");
  assert.notEqual(a.sha256, c.sha256);
});

test("仓库真实清单：能解析、字段齐", () => {
  const list = loadIntegrations(REPO_ROOT);
  assert.ok(list.length >= 2, "至少登记 ui-layout / ui-sidebar");
  for (const it of list) {
    assert.ok(it.package && it.upstreamDir && Array.isArray(it.files), `${it.dir} 字段应齐`);
    // 版本戳段不写在清单里：它只从主 package.json 派生（手写字段会被 loadIntegrations 拒）。
    assert.equal(it.hana, undefined);
    assert.equal(it.revision, undefined);
    // 上游版本同样不写在清单里：loadIntegrations 从 pin 派生挂上（dshPin 是全链唯一那处声明）。
    assert.equal(it.upstreamVersion, dshPin(), `${it.dir} 的上游版本应由 pin 派生`);
    assert.ok(Array.isArray(it.files));
  }
  const names = list.map((x) => x.dir);
  assert.ok(names.includes("ui-layout") && names.includes("ui-sidebar"));
});

test("闸会响：清单手写 upstreamVersion（上游版本由 pin 派生）", () => {
  const root = mkdtempSync(join(tmpdir(), "hana-int-"));
  try {
    const itRoot = join(root, "integrations", "demo");
    mkdirSync(itRoot, { recursive: true });
    writeFileSync(
      join(itRoot, "integration.json"),
      JSON.stringify({ package: "p", upstreamDir: "d", upstreamVersion: "0.1.7-rc.1", files: [] }),
    );
    assert.throws(() => loadIntegrations(root), /不得带 upstreamVersion 字段/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("patchVersion：补丁包版本戳只从主 package.json 派生（无手写修订号）", async () => {
  const { patchVersion, readPkg } = await import("../../scripts/shared/version.mts");
  const clean = String(readPkg("package.json").version).split("+")[0];
  assert.equal(patchVersion("0.1.5-rc.2"), `0.1.5-rc.2+dshana-${clean}`);
  assert.equal(patchVersion("0.1.5-rc.2+whatever"), `0.1.5-rc.2+dshana-${clean}`);
});

test("extractRequires：认未压缩产物的字面 require()", () => {
  const bundle = 'window.__ModuleLoader__.load({ id: "pkg", factory: (require) => { const a = require("react"); const b = require("react/jsx-runtime"); const c = require("react"); return module.exports; } });';
  assert.deepEqual(extractRequires(bundle), ["react", "react/jsx-runtime"]);
});

test("extractRequires：也认我们压缩过的产物（factory 参数被改名、引号含反引号）", () => {
  const bundle = "window.__ModuleLoader__.load({id:`@deepseek-ai/dsh-client-ui-layout`,factory:e=>{var t={exports:{}};let r=e(\"react\"),i=e(`react/jsx-runtime`),a=e('@deepseek-ai/dsh-client-store');return t.exports}});";
  assert.deepEqual(extractRequires(bundle), ["react", "react/jsx-runtime", "@deepseek-ai/dsh-client-store"]);
});

test("extractRequires：无 factory banner 时不炸、空输入得空表", () => {
  assert.deepEqual(extractRequires('const x = require("zustand")'), ["zustand"]);
  assert.deepEqual(extractRequires(""), []);
  assert.deepEqual(extractRequires(null), []);
});

test("extractRequires：字符串与注释里的同形文本不算依赖", () => {
  const bundle = `window.__ModuleLoader__.load({ id: "pkg", factory: (r) => { const a = r("react"); const fake = 'r("clsx")'; // r("zustand")
  return a; } });`;
  assert.deepEqual(extractRequires(bundle), ["react"]);
});

test("extractRequires：嵌套函数里同名参数的调用不算依赖", () => {
  const bundle = 'window.__ModuleLoader__.load({ id: "pkg", factory: (e) => { var a = e("react"); function inner(e) { return e("hidden") } return { a, inner }; } });';
  assert.deepEqual(extractRequires(bundle), ["react"]);
});

test("sourceSpecifiers：值导入与 `import type` 分开记，同词以值为准", () => {
  const root = mkdtempSync(join(tmpdir(), "hana-specs-"));
  try {
    const src = join(root, "src");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "a.ts"),
      [
        "import type { Context } from '@deepseek-ai/cordis'",
        "import { EventSourceParserStream } from 'eventsource-parser/stream'",
        "import './local.css'",
        "import { readFileSync } from 'node:fs'",
      ].join("\n"),
    );
    writeFileSync(
      join(src, "b.ts"),
      ["import { Context } from '@deepseek-ai/cordis'", "export * from 'clsx'"].join("\n"),
    );
    const r = sourceSpecifiers(src);
    // 类型导入不进 values（它不发 require）
    assert.ok(!r.values.has("eventsource-parser/stream") === false, "值导入应在 values 里");
    assert.ok(r.values.has("node:fs"));
    assert.ok(r.values.has("clsx"));
    // cordis 在 a.ts 是类型、在 b.ts 是值 → 以值为准，只出现在 values
    assert.ok(r.values.has("@deepseek-ai/cordis"));
    assert.ok(!r.types.has("@deepseek-ai/cordis"));
    // 相对导入一条都不收
    for (const s of r.values) assert.ok(!s.startsWith("."), `不该收相对导入 ${s}`);
    for (const s of r.types) assert.ok(!s.startsWith("."), `不该收相对导入 ${s}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sourceSpecifiers：仅类型导入的词进 types、不进 values", () => {
  const root = mkdtempSync(join(tmpdir(), "hana-specs2-"));
  try {
    const src = join(root, "src");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "only.ts"), "import type { Context } from '@deepseek-ai/cordis'\n");
    const r = sourceSpecifiers(src);
    assert.deepEqual([...r.values], []);
    assert.ok(r.types.has("@deepseek-ai/cordis"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sourceSpecifiers：同一文件里同模块既有类型又有值导入，算值（按语句而非按文件）", () => {
  const root = mkdtempSync(join(tmpdir(), "hana-specs3-"));
  try {
    const src = join(root, "src");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "mixed.ts"),
      [
        "import type { A } from 'react'",
        "import { b } from 'react'",
        "import type { C } from 'zod'",
      ].join("\n"),
    );
    const r = sourceSpecifiers(src);
    // 按文件归类的话 react 会落到 types 里，values 丢掉它 → externals 与两道闸全失明
    assert.ok(r.values.has("react"), "同文件有值导入就必须进 values");
    assert.ok(!r.types.has("react"), "不能因为另有一条 type 导入就整词算类型");
    // 只有类型导入的词仍然只进 types
    assert.deepEqual([...r.types], ["zod"]);
    assert.ok(!r.values.has("zod"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sourceSpecifiers：`import type from \"x\"`是默认导入名叫 type，算值", () => {
  const root = mkdtempSync(join(tmpdir(), "hana-specs4-"));
  try {
    const src = join(root, "src");
    mkdirSync(src, { recursive: true });
    // 这里 type 是默认导入的绑定名，不是 type 修饰符
    writeFileSync(join(src, "d.ts"), "import type from 'lodash'\n");
    const r = sourceSpecifiers(src);
    assert.ok(r.values.has("lodash"), "默认导入名叫 type 也不能误判成仅类型");
    assert.ok(!r.types.has("lodash"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sourceSpecifiers：注释里的 import 字样不算，紧随其后的 import type 仍算类型", () => {
  const root = mkdtempSync(join(tmpdir(), "hana-specs5-"));
  try {
    const src = join(root, "src");
    mkdirSync(src, { recursive: true });
    // 真实现场（client-hmr 的 index.ts）：块注释里以单词 imports 开头的那行紧跟着真实 import
    writeFileSync(
      join(src, "a.ts"),
      [
        "/**",
        " * imports carry the clientModules/webServer Context merges.",
        " */",
        "import type { ClientArtifactBaseline } from '@deepseek-ai/dsh-client-modules'",
      ].join("\n"),
    );
    const r = sourceSpecifiers(src);
    assert.ok(r.types.has("@deepseek-ai/dsh-client-modules"), "注释里的字样不能被当成声明");
    assert.ok(!r.values.has("@deepseek-ai/dsh-client-modules"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sourceSpecifiers：多行 import 的 specifier 不会漏", () => {
  const root = mkdtempSync(join(tmpdir(), "hana-specs6-"));
  try {
    const src = join(root, "src");
    mkdirSync(src, { recursive: true });
    // 真实现场（ui-plugin-manager 的 plugin-reference.ts）：跨行写的 import 被漏掉后会留成外部 require
    writeFileSync(
      join(src, "b.ts"),
      [
        "import {",
        "  readPluginReference,",
        "  writePluginReference,",
        "} from '@deepseek-ai/dsh-plugin-manager/grammar'",
        "import { type Mixin } from 'type-only-multiline'",
      ].join("\n"),
    );
    const r = sourceSpecifiers(src);
    assert.ok(r.values.has("@deepseek-ai/dsh-plugin-manager/grammar"), "多行值导入必须进 values");
    assert.ok(r.types.has("type-only-multiline"), "多行全类型导入进 types");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readPlatformWords：从镜像的上游 platform.ts 读出两个词表", () => {
  // 参数是镜像 tag（dsh-v<版本>），不是裸版本号
  const words = readPlatformWords(tagForVersion(dshPin()), MIRROR);
  assert.ok(words, "当前镜像应能读到 platform.ts");
  assert.ok(words.platform.has("react"));
  assert.ok(words.platform.has("@deepseek-ai/cordis"));
  // 本包产物可能内联的第三方词绝不能出现在词表里（出现就意味着它该保持外部）
  assert.ok(!words.platform.has("eventsource-parser/stream"));
  assert.ok(!words.preloaded.has("eventsource-parser/stream"));
});

test("readPlatformWords：裸版本号（非 tag）读不到，返回 null 而不是猜", () => {
  assert.equal(readPlatformWords(dshPin(), MIRROR), null);
});

test("stage：把 overlay 落进 .tmp/integrations/<短名>/ 并保内容", () => {
  const root = mkdtempSync(join(tmpdir(), "hana-int-"));
  try {
    const itRoot = join(root, "integrations", "demo");
    mkdirSync(join(itRoot, "files", "src"), { recursive: true });
    writeFileSync(join(itRoot, "files", "src", "x.ts"), "delta\n");
    const integrations = [{ dir: "demo", package: "p", upstreamDir: "d", root: itRoot, files: [{ path: "src/x.ts", upstreamSha256: sha256("d") }] }];
    const staged = stageIntegrations(integrations, root);
    assert.deepEqual(staged, [join(".tmp", "integrations", "demo", "src", "x.ts")]);
    const dst = join(root, ".tmp", "integrations", "demo", "src", "x.ts");
    assert.ok(existsSync(dst));
    assert.equal(readFileSync(dst, "utf8"), "delta\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stage：overlay 文件缺失时明确报错", () => {
  const root = mkdtempSync(join(tmpdir(), "hana-int-"));
  try {
    const itRoot = join(root, "integrations", "demo");
    mkdirSync(itRoot, { recursive: true });
    const integrations = [{ dir: "demo", package: "p", upstreamDir: "d", root: itRoot, files: [{ path: "src/missing.ts", upstreamSha256: sha256("d") }] }];
    assert.throws(() => stageIntegrations(integrations, root), /overlay 文件缺失/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cssScopeOf：包身份进命名空间，且现有集成两两不同", () => {
  assert.equal(cssScopeOf("@deepseek-ai/dsh-client-ui-chat"), "chat");
  assert.equal(cssScopeOf("@deepseek-ai/dsh-client-ui-settings-general"), "settings_general");
  assert.equal(cssScopeOf("@deepseek-ai/dsh-client-hmr"), "hmr");
  assert.equal(cssScopeOf("@dshana/view"), "view");
  assert.equal(cssScopeOf("@dshana/"), "pkg");
  // 命名空间本身撞车就等于类名前缀失效（同名前缀下 local 重名会重新变成同一个 class）
  const scopes = loadIntegrations().map((it) => cssScopeOf(it.package));
  assert.equal(new Set(scopes).size, scopes.length, `命名空间重复：${scopes.join(", ")}`);
});

test("scopedClassName：同包内两个模块的同一个 local 名不撞，且与构建机路径无关", () => {
  const id = "@deepseek-ai/dsh-client-ui-chat";
  const a = scopedClassName(id, "/m1/repo/.cache/integrations-src/ui-chat/src/client/chat/ChatView.module.css", "root");
  const b = scopedClassName(id, "/m1/repo/.cache/integrations-src/ui-chat/src/client/chat/StatsPills.module.css", "root");
  assert.notEqual(a, b);
  // 同一个模块在另一台机器（前缀不同）上仍得到同一个名字
  const aElsewhere = scopedClassName(id, "D:/build/.cache/integrations-src/ui-chat/src/client/chat/ChatView.module.css", "root");
  assert.equal(a, aElsewhere);
  assert.match(a, /^dv_chat_[0-9a-f]{6}_root$/);
  // 跨包同一模块相对路径也不撞
  assert.notEqual(a, scopedClassName("@deepseek-ai/dsh-client-ui-layout", "/m1/repo/.cache/integrations-src/ui-layout/src/client/chat/ChatView.module.css", "root"));
});

test("scopedClassName：无 /src/ 时按 pkgDir 取相对路径，不同子树的同名模块不共享身份", () => {
  const id = "@dshana/view";
  const pkgDir = "E:/repo/packages/view";
  const a = scopedClassName(id, "E:/repo/packages/view/views/a/shared.module.css", "root", pkgDir);
  const b = scopedClassName(id, "E:/repo/packages/view/widgets/a/shared.module.css", "root", pkgDir);
  assert.notEqual(a, b);
  // 同一 pkgDir 相对路径在不同机器上（盘符与 pkgDir 前缀都变）仍是同一个名字
  assert.equal(
    a,
    scopedClassName(id, "D:/elsewhere/packages/view/views/a/shared.module.css", "root", "D:/elsewhere/packages/view"),
  );
});

// ---- CSS Modules 穿透语法：:global(...) / :local(...) ----

const scopeAs = (local) => `dv_x_${local}`;

test("scopeSelector：:global(...) 剥掉括号，括号外的 local 照常作用域化", () => {
  // 真实选择器形状取自被重建的 ui-chat（宿主滚动容器的滚动归属就写在这里）
  assert.equal(
    scopeSelector(":global([data-conversation-scroll]) .toBottomSlot", scopeAs),
    "[data-conversation-scroll] .dv_x_toBottomSlot",
  );
  assert.equal(
    scopeSelector(":global([data-conversation-scroll]):has(.root[data-chat-following-tail])", scopeAs),
    "[data-conversation-scroll]:has(.dv_x_root[data-chat-following-tail])",
  );
  assert.equal(
    scopeSelector(":global(html[data-platform='darwin'][data-fullscreen]) .frame[data-sidebar-collapsed]", scopeAs),
    "html[data-platform='darwin'][data-fullscreen] .dv_x_frame[data-sidebar-collapsed]",
  );
  assert.equal(
    scopeSelector(":global([data-windows-titlebar]) .frame::before", scopeAs),
    "[data-windows-titlebar] .dv_x_frame::before",
  );
});

test("scopeSelector：:global(...) 里的类名是宿主的，不换名", () => {
  assert.equal(
    scopeSelector(".body :global(.md-table-wide) > table", scopeAs),
    ".dv_x_body .md-table-wide > table",
  );
  assert.equal(
    scopeSelector(":global([data-platform='darwin']) :global([data-ds-dark-theme]) .sidebarCol", scopeAs),
    "[data-platform='darwin'] [data-ds-dark-theme] .dv_x_sidebarCol",
  );
});

test("scopeSelector：:local(...) 剥括号且内容照常作用域化，裸伪类当场抛", () => {
  assert.equal(scopeSelector(":local(.root)", scopeAs), ".dv_x_root");
  // 裸伪类（无括号）的作用范围要按 CSS Modules 语义单独对账：不静默当成没看见
  assert.throws(() => scopeSelector(":global .root", scopeAs), /没有括号/);
  assert.throws(() => scopeSelector(":local .root", scopeAs), /没有括号/);
});

test("仓库自有 overlay 样式：全部只走括号形态，转换后不留 :global/:local", () => {
  const files = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (p.endsWith(".module.css")) files.push(p);
    }
  };
  walk(join(REPO_ROOT, "integrations"));
  assert.ok(files.length >= 2, "至少 ui-layout 与 ui-sidebar 各一份样式");
  for (const file of files) {
    const root = postcss.parse(readFileSync(file, "utf8"), { from: file });
    root.walkRules((rule) => {
      const next = scopeSelector(rule.selector, scopeAs);
      assert.ok(!/:(?:global|local)\b/.test(next), `${file}: ${rule.selector} → ${next}`);
    });
  }
});

test("duplicateCssClasses：跨包重名报错、唯一时静默", () => {
  const one = (short, file, ...names) => ({ short, cssClasses: names.map((className) => ({ className, file })) });
  assert.deepEqual(
    duplicateCssClasses([
      one("ui-chat", "ChatView.module.css", "dv_chat_frame"),
      one("ui-layout", "AppFrame.module.css", "dv_layout_frame"),
    ]),
    [],
  );
  const clash = duplicateCssClasses([
    one("ui-chat", "ChatView.module.css", "dv_frame"),
    one("ui-layout", "AppFrame.module.css", "dv_frame"),
  ]);
  assert.equal(clash.length, 1);
  assert.match(clash[0], /dv_frame/);
  assert.match(clash[0], /ui-chat/);
  assert.match(clash[0], /ui-layout/);
});

test("duplicateCssClasses：同包内两个模块重名同样报错", () => {
  const clash = duplicateCssClasses([
    {
      short: "ui-chat",
      cssClasses: [
        { className: "dv_chat_root", file: "ChatView.module.css" },
        { className: "dv_chat_root", file: "TurnNavigator.module.css" },
      ],
    },
  ]);
  assert.equal(clash.length, 1);
  assert.match(clash[0], /ChatView\.module\.css/);
  assert.match(clash[0], /TurnNavigator\.module\.css/);
});

// ---- 生成物补丁：RPC 校验表（lib/typert.host.js）里的请求级字段 ----

/** 生成物的缩小版：两个 schema，形状与 dsh-typert-generator 的产出一致。 */
const TYPERT_FIXTURE = [
  "/* Generated by @deepseek-ai/dsh-typert-generator from FaceModel — do not edit. */",
  "let _pkg_session_create_parameter_0$schema$value",
  "const _pkg_session_create_parameter_0$schema = () => (_pkg_session_create_parameter_0$schema$value ??= z.object({",
  "  'workspaceId': z.string().readonly().optional(),",
  "  'cwd': z.string().readonly().optional(),",
  "}))",
  "let _pkg_session_prompt_parameter_0$schema$value",
  "const _pkg_session_prompt_parameter_0$schema = () => (_pkg_session_prompt_parameter_0$schema$value ??= z.object({",
  "  'sessionId': z.string().readonly(),",
  "  'mode': z.union([z.literal('queue'), z.literal('steer')]).readonly(),",
  "}))",
].join("\n") + "\n";

/** 取某个 schema 的对象体（从 z.object({ 到它的 }))）。 */
function schemaBodyOf(text, name) {
  const start = text.indexOf(`const _pkg_${name}$schema = `);
  const open = text.indexOf("z.object({", start);
  return text.slice(open, text.indexOf("\n}))", open));
}

test("patchGeneratedRequestModel：两份 schema 各被补上 model，别的字逐字不动", () => {
  const patched = patchGeneratedRequestModel(TYPERT_FIXTURE, [
    "session_create_parameter_0",
    "session_prompt_parameter_0",
  ]);
  // 各补一次，且补在各自的 schema 里（不是全堆到第一份上）
  assert.equal(patched.split("'model': z.object({").length - 1, 2);
  for (const name of ["session_create_parameter_0", "session_prompt_parameter_0"]) {
    const body = schemaBodyOf(patched, name);
    assert.match(body, /'model': z\.object\(\{/);
    assert.match(body, /'reasoningEffort': z\.string\(\)\.readonly\(\)\.optional\(\),/);
  }
  // 原有字段与另一份 schema 的顺序不受影响
  assert.match(schemaBodyOf(patched, "session_create_parameter_0"), /'cwd': z\.string\(\)\.readonly\(\)\.optional\(\),/);
  assert.ok(patched.includes("  'sessionId': z.string().readonly(),"));
  // 补完的行数 = 原行数 + 每个 schema 五行
  assert.equal(patched.split("\n").length, TYPERT_FIXTURE.split("\n").length + 10);
});

test("patchGeneratedRequestModel：锚点找不到就抛（上游换了生成物形状）", () => {
  assert.throws(
    () => patchGeneratedRequestModel("const foo = 1;\n", ["session_prompt_parameter_0"]),
    /找不到 session_prompt_parameter_0 的 schema 锚点/,
  );
});

test("patchGeneratedRequestModel：schema 里已有 model 就抛（上游把字段做进协议了，补丁该撤）", () => {
  const already = TYPERT_FIXTURE.replace(
    "  'sessionId': z.string().readonly(),",
    "  'sessionId': z.string().readonly(),\n  'model': z.string().readonly().optional(),",
  );
  assert.throws(
    () => patchGeneratedRequestModel(already, ["session_prompt_parameter_0"]),
    /已经有 model 字段/,
  );
});
