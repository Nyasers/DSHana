// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/app/src/rolldown.config.mts — dshana 主 bundle 构建配置（app 域：随源码，见布局原则
// 「领域专用脚本随各自源码」；.mts 不被 collectSource 收集，不随 bundle 打包）
//   - 三入口一次构建：
//       · 主体 packages/app/src/app.ts → bin/app.mjs（manifest.entry 直接指它）
//       · 受管 runtime 入口 packages/host/src/main.ts → bin/dsh.mjs（宿主以 node 执行）
//       · 端口探针 packages/app/src/bin/port-probe.ts → bin/port-probe.mjs（自包含）
//     多入口共享的模块由打包器抽成 bin/ 下的 chunk，两边不各打一份；chunk 名带 hash，
//     只有入口名固定（宿主按入口路径缓存，chunk 由 import 语句引用，名字无需稳定）。
//   - 入口签名用 preserveEntrySignatures: "strict" 保：apply 与 default 真 emit 成 ESM export，
//     宿主直接 import；其余模块照摇（不像 rspack 那样靠 output.library + usedExports 组合）。
//   - platform: "node" —— node 内建保持外部 import，产物零运行时依赖；不注入浏览器 polyfill。
//   - .ts 由内置 oxc transform 剥类型到 es2022（与 tsconfig.app.json 对齐）；本域无 JSX。
//   - App 图标在 packages/app/src/icon.webp（由 build.ts 原样 copy 到交付根，不进 bundle）。
// rolldown 解析路径走 packages/app/src/build.ts 的 resolvePkgEntry（RSPACK_ENV 或本地 node_modules）
import path from "node:path";

import { ROOT, DIST_DIR } from "../../../scripts/shared/paths.mts";

export default {
  input: {
    // App 主体（宿主在隔离进程内加载）
    "bin/app": path.join(ROOT, "packages", "app", "src", "app.ts"),
    // 受管 runtime 入口（宿主以 node 执行 bin/dsh.mjs）
    "bin/dsh": path.join(ROOT, "packages", "host", "src", "main.ts"),
    // 端口探针（App 主进程用 execFileSync 拉起它拿一个可绑的回环端口）：
    // 独立入口而非静态拷贝——它得经同一条构建链，否则源码与产物会静默脱钩。
    "bin/port-probe": path.join(ROOT, "packages", "app", "src", "bin", "port-probe.ts"),
  },
  platform: "node",
  preserveEntrySignatures: "strict",
  output: {
    dir: DIST_DIR,
    format: "esm",
    entryFileNames: "[name].mjs",
    chunkFileNames: "bin/[name]-[hash].mjs",
    // 一次压缩交给 oxc；交付前 extraMinify 还会再压一轮（对全部 JS 统一口径）。
    minify: true,
  },
};
