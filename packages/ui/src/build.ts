// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/ui/src/build.ts — ui 域构建入口（壳的文档侧）
// 产物：.cache/ui/，即交付目录里 ui/ 那一棵树的完整内容——页面脚本 bundle（app / stream /
// settings 与它们的 css、动态 chunk）加上静态面（*.html 与图片、样式等）。
// App 域的构建（packages/app/src/build.ts）把它拷进交付目录的 ui/，缺件即拒。
// 用法：node packages/ui/src/build.ts
//
// 打包器是 rolldown（rollup 语义 + oxc），不是 app 域那条 rspack 链。样式不进 JS：.css 由
// 下面的 lightningcss 插件压一遍后单独落盘，页面用同名 <link> 引用（与 rspack 时代的
// cssFilename 同一口径）。
import { fileURLToPath } from "node:url";
import { basename, dirname, join, relative } from "node:path";
import { readFileSync } from "node:fs";

import fs from "fs-extra";
import { browserslistToTargets, transform as transformCss } from "lightningcss";
import { rolldown } from "rolldown";

import config from "./rolldown.config.mts";
import { collectSource, makeUrlRewriter, assertNoStaticFileUrl } from "../../../scripts/build/common.mts";
// 产物目录常量（.cache/ui）与 Node 版本断言（本入口以 TypeScript 直跑，依赖原生类型剥离）
import { UI_DIR } from "../../../scripts/shared/paths.mts";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url)); // packages/ui/src/

/**
 * 样式压缩的目标浏览器。
 *
 * 页面只跑在宿主的 WebView（Chromium 系）里，不是公网页面。给 targets 是为了让 lightningcss
 * 敢删掉用不上的旧前缀与降级写法；写死一组保守下限而不是读 browserslist，是因为这一页
 * 根本没有跨浏览器的分发面，多一份配置只会多一处漂移。
 */
const CSS_TARGETS = browserslistToTargets(["chrome 120", "safari 17", "firefox 120"]);

/** 抽出的样式：文件名 → 压好的字节。一个入口一个文件，命名沿用被 import 的 css 自己。 */
const cssAssets = new Map<string, Buffer>();

const cssPlugin = {
  name: "dshana-css",
  /** .css 不进图：压好后单独落盘，JS 侧只留一个空模块（与 rspack 的 css 抽取同形态）。 */
  load(id: string) {
    if (!id.endsWith(".css")) return null;
    const { code } = transformCss({
      filename: id,
      code: readFileSync(id),
      minify: true,
      targets: CSS_TARGETS,
    });
    cssAssets.set(basename(id), Buffer.from(code));
    return { code: "export default {};", moduleType: "js" as const };
  },
};

// 本域自持 .cache/ui：先清再写（静态页由下面 copyStatic 随后拷进来）。
fs.removeSync(UI_DIR);
fs.ensureDirSync(UI_DIR);

const bundle = await rolldown({ ...config, plugins: [...(config.plugins ?? []), cssPlugin] });
await bundle.write(config.output);
await bundle.close();

for (const [name, bytes] of cssAssets) {
  fs.writeFileSync(join(UI_DIR, name), bytes);
  console.log("ui/ 样式 -> " + name + "（" + bytes.length + " B，lightningcss）");
}

// 静态面拷贝（白名单：只放行已知的静态类型，其余一律不拷）。
// 为何不用黑名单逐个数脚本扩展名：改名那天 .mts 就是没被列上的那个，于是旧配置与 build.ts
// 直接漏进了产物。白名单没有这种缺口，以后多出什么类型都不会漏出源码。
// 逐文件拷（不整棵拷目录）：非静态子目录（例如只放 .d.ts 的 types/）整棵带过来会落一个
// 空目录进交付面，逐文件写就不会——空目录没有代表文件，自然不出现。
const STATIC_EXT = [".html", ".css", ".png", ".jpg", ".jpeg", ".svg", ".webp", ".gif", ".ico", ".woff", ".woff2", ".json", ".map"];
let staticCount = 0;
const copyStatic = (dir) => {
  for (const name of fs.readdirSync(dir)) {
    const src = join(dir, name);
    if (fs.statSync(src).isDirectory()) {
      copyStatic(src);
      continue;
    }
    if (!STATIC_EXT.some((ext) => name.endsWith(ext))) continue;
    fs.copySync(src, join(UI_DIR, relative(SRC_ROOT, src)));
    staticCount += 1;
  }
};
copyStatic(SRC_ROOT);
console.log("ui/ 静态面 -> " + UI_DIR + "（" + staticCount + " 个文件，白名单 " + STATIC_EXT.join(" ") + "；脚本由 ui bundle 产出）");

// 完整性断言：cards route 的页面与三个入口脚本缺一即拒（产物不完整不交给 App 域）。
// 页面脚本名与 rolldown.config.mts 的 input 同名，页面文件名与 manifest 的 route 同名。
const REQUIRED = [
  "main.html", "default.html", "sidebar.html", "settings.html", "stream.html",
  "app.js", "stream.js", "settings.js",
  // settings.html 用 <link> 引它，缺了设置页就是无样式白版
  "settings.css",
];
const missing = REQUIRED.filter((rel) => !fs.pathExistsSync(join(UI_DIR, rel)));
if (missing.length) {
  throw new Error("ui 产物不完整（缺 " + missing.join(" / ") + "）：页面或入口 bundle 未产出");
}

const rewriter = makeUrlRewriter(collectSource(SRC_ROOT));
rewriter(UI_DIR);
assertNoStaticFileUrl(UI_DIR);
console.log("build:ui done ->", UI_DIR);
