// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/app/src/build.ts — 主 bundle（app 域）构建入口（App 交付形态）
// 布局：领域专用脚本随各自源码——rolldown.config.mts（本目录，配置源）与本入口放 packages/app/src/，
// 共享工具（collect/walk/terser/assert + minify/template loader）在 scripts/build/。
// 产物（dist = App 安装目录形态；宿主读该根 manifest.json + entry）：根下只放宿主读的契约件与
// 目录（manifest.json / icon.webp / skills / ui / node_modules / 声明文本），代码全在 bin/。
// 源码侧：App 契约件（manifest.json 与身份图标）在 packages/app/src/，随包 skills/ 在仓库根，
// 主体也在 packages/app/src/。manifest 里的路径是包根相对路径，源的落位按
// scripts/shared/contract-assets.mts 的映射取——两边不逐字同形，由下面的静态件组装负责摆位。
//   manifest.json       App v2 manifest（entry "bin/app.mjs" / icon "icon.webp"；源在 packages/app/src/manifest.json）
//   bin/app.mjs          App 主体（entry 直接指它；含它自己切出的 chunk）
//                       入口用 .mjs：Node 按扩展名就判 ESM，安装树不必再带一份 package.json 定 type
//   bin/dsh.mjs          受管 Node runtime 入口（宿主以 node 执行；与主体同一次构建、共享 chunk）
//   icon.webp           App 身份图标（manifest.icon 指向的包内真实图片；源在 packages/app/src/icon.webp）
//   skills/             App skills（dshana，SKILL.md 随包分发）
//   NOTICE              项目自身许可（MPL-2.0）；与 THIRD_PARTY_NOTICES.md 同批
//                         由本入口直写进 dist（落位规则见 paths.mts 的 DECLARATION_TEXTS）
//   ui/                   壳的文档侧（cards route 指向壳页，见 packages/ui/src/——相对资源路径，
//                         宿主以 /api/apps/<id>/ui<route> 服务；由 @dshana/ui 构建产出，本入口只拷贝，
//                         卡面图 face.webp 也随该整树落位）
// 路由：v2 走 ctx.routes.register（单个 route app），不生成 dist/routes/ 目录——宿主只认注册
// 的 route app，不扫 dist。
// 用法：node packages/app/src/build.ts [DSHANA_BUILD_ENV=<构建环境目录>]
// 注意：本文件是构建入口，不在 bundle 里（入口在 rolldown.config.mts 指定）；collectSource 会把
// app 与 host 两域的 .ts 一并收作 URL 回写与静态 URL 断言的扫描面。
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

import fs from "fs-extra";
import config from "./rolldown.config.mts"; // 同目录（app 域配置随源码）
import {
  collectSource,
  makeUrlRewriter,
  extraMinify,
  assertNoStaticFileUrl,
} from "../../../scripts/build/common.mts";
// 交付目录常量（dist、.cache/ui）与 Node 版本断言（本入口以 TypeScript 直跑，依赖原生类型剥离）
import { DIST_DIR, UI_DIR, ROOT, DECLARATION_TEXTS } from "../../../scripts/shared/paths.mts";
import { contractAssetSource, faceAssetSource, manifestPath } from "../../../scripts/shared/contract-assets.mts";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url)); // packages/app/src/

// rolldown 解析：DSHANA_BUILD_ENV 指向构建环境（推荐），否则本地 node_modules
function resolvePkgEntry(pkgDir) {
  const pkg = JSON.parse(fs.readFileSync(join(pkgDir, "package.json"), "utf8"));
  const dot = pkg.exports?.["."];
  let entry: string | null = null;
  if (typeof dot === "string") entry = dot;
  else if (dot && typeof dot === "object") entry = dot.default ?? dot.import ?? dot.require;
  if (!entry) entry = pkg.main ?? "dist/index.js";
  return join(pkgDir, entry as string);
}
const envDir = process.env.DSHANA_BUILD_ENV;
const rolldownMod = envDir
  ? await import(pathToFileURL(resolvePkgEntry(join(envDir, "node_modules", "rolldown"))).href)
  : await import("rolldown");
const rolldown = rolldownMod.rolldown ?? rolldownMod.default?.rolldown;

// 源码收集（供 URL 回写）：app 主体与 host runtime 同一次构建，两域的 .ts 都要收
// （runtime 入口用 import.meta.url 定位安装根，静态化的 file:// 字面量必须回写）。
const rewriter = makeUrlRewriter(
  new Map([
    ...collectSource(SRC_ROOT),
    ...collectSource(join(ROOT, "packages", "host", "src")),
    // runtime 域也进回写面：managed-runtime 用 import.meta.url 定位安装根（找 bin/port-probe.mjs），
    // 不回写就会被 swc 静态求值成构建机路径（交付断言会拒包）。
    ...collectSource(join(ROOT, "packages", "runtime", "src")),
  ]),
);

// 单 bundle 编译封装（rolldown 一次 build/close；bundle 必须 close，Rust 侧状态不靠 GC 回收）
async function compile(cfg, label) {
  const { output, ...input } = cfg;
  // clean 语义：只允许清交付目录本身，避免配置写错时误删仓库
  if (!output.dir.startsWith(DIST_DIR) || output.dir !== DIST_DIR) {
    throw new Error("output.dir 必须是交付目录（" + DIST_DIR + "），实际 " + output.dir);
  }
  fs.removeSync(output.dir);
  const bundle = await rolldown(input);
  try {
    const res = await bundle.write(output);
    for (const o of res.output) console.log("  " + o.fileName + (o.type === "chunk" ? "" : " (asset)"));
    console.log(label + " done");
  } finally {
    await bundle.close();
  }
}

// 主 bundle 编译（rolldown 先清空 dist 再写入；入口产物 bin/app.mjs / bin/dsh.mjs / bin/port-probe.mjs）
await compile(config, "build:app 主 bundle");

// 受管 runtime 入口已随本次构建落到交付目录 bin/（三入口一次构建，见 rolldown.config.mts）
const runtimeEntry = join(DIST_DIR, "bin", "dsh.mjs");
if (!fs.pathExistsSync(runtimeEntry)) {
  throw new Error("受管 runtime 入口缺失（" + runtimeEntry + "）：拒绝出一份没有 runtime 的 App");
}
// 入口就是打包器出的主体（manifest.entry = bin/app.mjs）：不另写一层 re-export 壳。
if (!fs.pathExistsSync(join(DIST_DIR, "bin", "app.mjs"))) {
  throw new Error("App 主体缺失（bin/app.mjs）：拒绝出交付目录");
}

// 1) 静态化路径字面量回写（dist 主区）
rewriter(DIST_DIR);

// 2) App 交付目录组装（dist 根 = App 安装目录；根下是 manifest/icon/skills/ui/声明文本 这类契约件与目录，入口在 bin/）
fs.copySync(manifestPath(ROOT), join(DIST_DIR, "manifest.json"));
fs.copySync(join(ROOT, "skills"), join(DIST_DIR, "skills"));
// 声明文本（NOTICE / THIRD_PARTY_NOTICES.md）与 skills/ 同批直线出：它们住仓库根，落位规则只有
// DECLARATION_TEXTS 一处（pack 据此断言，不再自己往 dist 里补——那样源与产物会静默脱钩）。
for (const item of DECLARATION_TEXTS) {
  const src = join(ROOT, item);
  if (!fs.pathExistsSync(src)) throw new Error("声明文本缺失（" + item + "）：拒绝出一份没有合规件的交付目录");
  fs.copySync(src, join(DIST_DIR, item));
}
// 依赖部署（自包含打包）：DSH 依赖由 scripts/release/pack/index.mts 物化进安装目录 node_modules，
// dist = App 安装目录形态（含 cordis 产物）；依赖随包物化，dist 保持轻量壳。

// 壳的文档侧（ui/ 整树：页面脚本 bundle + 静态面）：由 @dshana/ui 先行构建产出 .cache/ui，
// 本入口只拷贝。缺件即拒（contributes.cards 的 route 指向 ui 内页面，缺了就是卡片 404 +
// manifest 校验失败）。
const uiSrc = UI_DIR;
if (!fs.pathExistsSync(uiSrc)) {
  throw new Error("壳的文档侧产物缺失（" + uiSrc + "）：先跑 pnpm run build:ui");
}
fs.copySync(uiSrc, join(DIST_DIR, "ui"));
console.log("ui/ -> dist/ui（壳的文档侧整树，来自 .cache/ui）");

// 契约件的落位（源 → 产物）：两个字段的基址不同，靠这里对齐，不靠人肉推导。
//   packages/app/src/icon.webp -> 产物根 icon.webp   （manifest.icon，包根相对；本入口拷）
//   packages/ui/src/face.webp  -> 产物 ui/face.webp  （contributes.cards[].face.image，ui/ 相对；
//                                                  随 @dshana/ui 的 ui 整树落位，本入口只断言）
// 源的取法统一在 scripts/shared/contract-assets.mts（投稿条目取图标走同一套映射，不各写一份）。
const pkgManifest = fs.readJsonSync(manifestPath(ROOT));
if (typeof pkgManifest.icon !== "string" || !pkgManifest.icon)
  throw new Error("manifest.icon 未声明：App v2 必须有身份图标（包内静态图片路径）");
const iconSrc = contractAssetSource(ROOT, pkgManifest.icon);
if (!fs.pathExistsSync(iconSrc))
  throw new Error(
    "App 图标缺失（" + iconSrc + "）：manifest.icon=" + pkgManifest.icon + " 指向的源不存在，需真实可解码图片",
  );
fs.copySync(iconSrc, join(DIST_DIR, pkgManifest.icon));
// 卡面图不由本入口补：它是 ui 域的文件，随 ui 整树产出。这里只断言它真落位——缺了就是
// "manifest 声明了卡面、产物里却没有"的静默缺口（宿主与市场都不报错，只是卡片没脸）。
for (const card of Array.isArray(pkgManifest.contributes?.cards) ? pkgManifest.contributes.cards : []) {
  const face = card?.face?.image;
  if (typeof face !== "string" || !face) continue;
  const faceOut = join(DIST_DIR, "ui", face);
  if (!fs.pathExistsSync(faceOut))
    throw new Error(
      "卡面图缺失（" + faceOut + "）：manifest 声明 face.image=" + face + "，源应为 " + faceAssetSource(ROOT, face),
    );
}
console.log("manifest.json + skills/ + icon -> dist/（App v2 安装目录形态；卡面随 ui 整树）");

// 3) 二次压缩（主区：JS + 静态壳页 HTML）+ 静态 URL 断言
await extraMinify(DIST_DIR);
assertNoStaticFileUrl(DIST_DIR);
console.log("build:app done ->", DIST_DIR);
