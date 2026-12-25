// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// scripts/release/pack/minify.mts — cordis 子插件静态件的语法级压缩，覆盖写回。
//
// cordis 插件（.cache/cordis/*/index.js，由 build 从 packages/ 下的子插件包组装）被 dsh 运行时 import()
// 加载、client.js 被浏览器 ModuleLoader 按 window.__ModuleLoader__.load 注册；均只做语法级压缩（oxc-minify）。
import fs from "fs-extra";
import { join } from "node:path";

import { minifyJs } from "../../build/minify-assets.mts";
import { errText } from "../../shared/err-text.mts";

function collectStaticFiles(dir, recursive = true, ext = ".js") {
  const files: string[] = [];
  if (!fs.pathExistsSync(dir)) return files;
  for (const name of fs.readdirSync(dir)) {
    const p = join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      if (recursive) files.push(...collectStaticFiles(p, true, ext));
    } else if (name.endsWith(ext)) {
      files.push(p);
    }
  }
  return files;
}

/** 压缩 cordis 子插件产物下的静态 JS（oxc-minify 纯语法级），原地覆盖。 */
export async function minifyCordisStatics(cordisDir) {
  const staticJs = [...collectStaticFiles(cordisDir)];
  console.log(`[pack] minify static js (${staticJs.length} files)...`);
  for (const file of staticJs) {
    const code = fs.readFileSync(file, "utf8");
    const before = Buffer.byteLength(code, "utf8");
    let out;
    try {
      out = minifyJs(code, file);
    } catch (err) { throw new Error(`oxc-minify 压缩失败（${file}）：${errText(err)}`); }
    if (!out) throw new Error(`oxc-minify 压缩失败（${file}）：无输出`);
    fs.writeFileSync(file, out, "utf8");
    console.log(`[pack]   ${file}: ${before} -> ${Buffer.byteLength(out, "utf8")} bytes`);
  }
}
