// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/ui/src/rolldown.config.mts — ui 域打包配置（rolldown / oxc）
//
// 与 app 域的 rspack 分属两条链：那一边是 webpack 语义 + swc，这一边是 rollup 语义 + oxc。
// 分开的理由是 ui 域的产物只给宿主 WebView 用，不吃 loader 生态，换来的是更彻底的
// scope hoisting 与 tree-shaking（实测 JS 1281.2 → 899.8 KB）。
//
//   - 三个入口自执行、无导出：不设 library，产物只做副作用执行。
//   - .ts/.tsx 由 rolldown 内建 oxc transform 剥类型；JSX 走 react-jsx（automatic runtime，
//     源码不需要 import React）。
//   - 样式不进 JS：.css 由 build.ts 的 lightningcss 插件处理并单独落盘（对应 rspack 时代的
//     cssFilename），页面用同名的 <link> 引用。
//   - target 是浏览器：platform "browser"，不注入 node 内置与 polyfill。
import path from "node:path";

import { ROOT, UI_DIR } from "../../../scripts/shared/paths.mts";

const ui = (f) => path.join(ROOT, "packages", "ui", "src", f);

export default {
  input: {
    app: ui("app.ts"),
    // 会话卡轻半：stream.html 引 ./stream.js。重型半（stream-stage.tsx）不在入口里——它是
    // 这个模块动态 import() 出来的 chunk，只有 fixed 态（黑板 / 拆窗）才取。
    stream: ui("stream-entry.ts"),
    settings: ui("settings.tsx"),
  },
  platform: "browser",
  transform: { jsx: "react-jsx" },
  output: {
    dir: UI_DIR,
    format: "esm",
    entryFileNames: "[name].js",
    // 动态 import 切出的 chunk 与页面同层；带 hash 免同名互踩（页面不直接引它们）。
    chunkFileNames: "[name]-[hash].js",
    minify: true,
  },
};
