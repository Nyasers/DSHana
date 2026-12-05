// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/app/src/cordis/service-config.mts — cordis 子插件服务端半共享 preset（rolldown / oxc）
// 学官方 dsh 组织：每包自持构建描述（packages/<pkg>/cordis.config.mjs），
// 共享 preset 层消费描述生成实际打包配置：单包逻辑的参数化抽取（两源两产物：
// src → 插件本体；packages/<pkg> → 子插件包）。
//
// 服务端半（service 半）：包 index.js 为 entry 打 ESM bundle（cordis loader 按
// package.json main=index.js 原生 import，具名导出 name/inject/provide/apply 保留
// 即无感知——入口签名靠 preserveEntrySignatures: "strict" 兜住，其余模块照摇）；
// 内部模块合并；assets/ 独立资源（浏览器注入脚本等）由 assetSourcePlugin 压成字符串
// 内联；node 内建靠 platform: "node" 外部；provider 运行时原生 import 的对象在
// external 里（`@deepseek-ai/` 整族 + 变量基座），打包器不解析、产物保留原生 import()。
//
// preset 签名：serviceBundle({ name, pkgDir, outDir }) 返回 rolldown 配置对象（纯数据，
// 不含 rolldown import；rolldown 本体由编排侧 packages/app/src/cordis.ts 解析）。
import path from "node:path";
import fs from "node:fs";

import { minifyCss, minifyJs } from "../../../../scripts/build/minify-assets.mts";

/** 服务半入口：优先 index.ts（TS 源），否则 index.js。产物名始终是 index.js。 */
export function serviceEntry(pkgDir) {
  const ts = path.join(pkgDir, "index.ts");
  return fs.existsSync(ts) ? ts : path.join(pkgDir, "index.js");
}

/**
 * assets/ 下的独立资源以字符串进 bundle（浏览器注入脚本/桥脚本）：
 *   *.js  → oxc-minify；*.css → lightningcss；其余（*.html 等）→ 原样放行。
 * 与旧 webpack 链的 minify-loader + asset/source 等价，换成 load 钩子直接出 `export default`。
 */
function assetSourcePlugin(assetsDir) {
  return {
    name: "dshana:asset-source",
    async load(id) {
      if (!id.startsWith(assetsDir)) return null;
      const read = () => fs.readFileSync(id, "utf8");
      if (id.endsWith(".css")) return `export default ${JSON.stringify(minifyCss(read(), id))};`;
      if (id.endsWith(".js")) return `export default ${JSON.stringify(minifyJs(read(), id))};`;
      return null;
    },
  };
}

export function serviceBundle({ name, pkgDir, outDir }) {
  return {
    input: serviceEntry(pkgDir),
    platform: "node",
    // cordis loader 依赖入口的具名导出（name/inject/provide/apply）；只保入口签名，其余模块照摇。
    preserveEntrySignatures: "strict",
    // 运行时原生 import：`@deepseek-ai/` 整族（cordis 子插件在安装树里与它们做邻居，
    // 运行时可解析）以及 provider 的变量基座 import(href) 都交给 Node 自己解。
    external: [/^@deepseek-ai\//],
    plugins: [assetSourcePlugin(path.join(pkgDir, "assets"))],
    output: {
      dir: outDir,
      format: "esm",
      entryFileNames: "index.js",
      minify: true,
    },
  };
}
