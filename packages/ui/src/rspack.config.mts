// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/ui/src/rspack.config.mts — 页面脚本 bundle 构建配置（ui 域）
// 产物：.cache/ui/app.js（main / default / sidebar 壳页，ESM，
// `<script type="module" src="./app.js">`）、.cache/ui/stream.js（会话卡轻半，
// stream.html 引它）、.cache/ui/settings.js（App 自己的设置页脚本），
// 以及被 import 的样式 .cache/ui/<name>.css（页面用 <link> 引入）。
// App 域的构建（packages/app/src/build.ts）把 .cache/ui 整树拷进交付目录的 ui/，缺件即拒。
//
// 会话卡的重型半（stream-stage.tsx：React + DSH 注入）是 stream-entry.ts 里**动态 import()** 的
// 结果，rspack 按需切出独立 chunk（output.chunkFilename）——聊天流态的卡只解析 stream.js，
// 永远不取这个 chunk。chunk 名走相对路径（页面在 /api/apps/<id>/ui/stream.html，静态树同层），
// 所以页面内不出现根绝对 URL。
//
// 打包纪律：
//   - 浏览器 SDK @hana/plugin-sdk 与组件库 @hana/plugin-components 从仓库根 devDependencies
//     解析（file:vendor/hana-app-sdk/*.tgz），由 rspack 静态打进产物。浏览器 ESM 不解析裸包名
//     （宿主不注入 importmap），故不由页面裸 import、也不在 .cache/ui 另放一份 vendored
//     拷贝——依赖来源单一（包管理器），产物自包含。
//   - target: "web"（无 node 内置、无 node polyfill）；源码是纯浏览器 ESM（无 node 依赖）。
//   - .ts/.tsx 交给内置 swc 转译，JSX 走 automatic runtime（源码不需要 import React）。
//   - 样式走 rspack 内置 css 支持，按入口产出同名 .css。
//   - 入口无导出（自执行脚本）：不设 library，产物只做副作用执行。
import path from "node:path";

import { ROOT, UI_DIR } from "../../../scripts/shared/paths.mts";

const ui = (f) => path.join(ROOT, "packages", "ui", "src", f);

export default {
  name: "dshana-ui",
  mode: "production",
  target: "web",
  entry: {
    "app": ui("app.ts"),
    // 会话卡轻半：stream.html 引 ./stream.js。重型半（stream-stage.tsx）不在入口里——它是
    // 这个模块动态 import() 出来的 chunk，只有 fixed 态（黑板 / 拆窗）才取。
    stream: ui("stream-entry.ts"),
    settings: ui("settings.tsx"),
  },
  output: {
    path: UI_DIR,
    filename: "[name].js",
    // 动态 import() 的 chunk 与页面同层（.cache/ui/），相对 stream.js 解析；module 产物里
    // 由浏览器按相对 URL 取，不经 publicPath。
    chunkFilename: "[name].js",
    cssFilename: "[name].css",
    module: true,
    // 本域自持 .cache/ui：先清再写（静态页由 packages/ui/src/build.ts 随后拷进来）。
    clean: true,
  },
  module: {
    rules: [
      {
        test: /\.tsx?$/,
        use: {
          loader: "builtin:swc-loader",
          options: {
            jsc: {
              parser: { syntax: "typescript", tsx: true },
              transform: { react: { runtime: "automatic", development: false } },
              target: "es2022",
            },
          },
        },
      },
      // 样式按入口抽出同名 .css（outputModule 下不注入 style，必须抽文件）。
      { test: /\.css$/, type: "css" },
    ],
  },
  experiments: { outputModule: true },
  optimization: {
    minimize: true,
    // 打开后 ui 域 JS 1313.5 → 1281.2 KB（省 32.3 KB），基本都来自 stream.js（121.4 → 91.0 KB）。
    // 早期注释说开关只差 0.6KB、且会把组件的类名映射削掉；以当前产物重测不是这样：
    // 抽取出的 settings.css 仍在且大小不变（52.0 KB），说明样式表与类名映射都还在。
    usedExports: true,
    // 关掉按 package.json sideEffects 做的裁剪：样式 import 是副作用，
    // 不因为包没声明 sideEffects 就被整棵摇掉。
    sideEffects: false,
  },
  // 体积预算：宿主组件库（React + react-dom + settings 组件）与宿主自己的设置样式表
  // 就是这一页的体积构成，两者之和就是合理上限。默认的 300KiB/500KiB 是给走网络的
  // 页面定的，对本地 WebView 页没有指导意义；写明上限后，"真的超了"仍然是信号。
  performance: {
    maxAssetSize: 900 * 1024,
    maxEntrypointSize: 1600 * 1024,
  },
  devtool: false,
  stats: "errors-warnings",
};
