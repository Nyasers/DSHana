// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// scripts/build/minify-assets.mts — 资源压缩共享逻辑（单一事实源，全 RS 工具链）
// 两个消费方，压缩参数只维护一份：
//   packages/app/src/cordis/service-config.mts 的 assetSourcePlugin（assets/ 资源内联前压缩）
//   build/common.mts 的 extraMinify（交付面二次压缩：JS / CSS / HTML / JSON）
// 三个压缩器都走 Rust：oxc-minify 压 JS、lightningcss 压 CSS、@swc/html 压文档。
import { minifySync as oxcMinify } from "oxc-minify";
import { transform as transformCss } from "lightningcss";
import { minify as swcHtml } from "@swc/html";
import { parse } from "parse5";

/**
 * JS 压缩：oxc-minify（module 语义）。
 * filename 只用于错误定位，可省；出错即抛，不返回半成品。
 */
export function minifyJs(content, filename = "anonymous.js") {
  const r = oxcMinify(filename, content);
  if (r.errors && r.errors.length) {
    throw new Error("oxc-minify: " + r.errors.map((e) => e.message || String(e)).join("; "));
  }
  return r.code;
}

/**
 * CSS 压缩：lightningcss（minify）。不传 targets —— 这一层是交付面的兜底压缩，
 * 按目标浏览器裁剪前缀的权力属于 ui 域自己的构建（packages/ui/src/build.ts 有明确 targets）。
 * 出错即抛（fail-closed）。
 */
export function minifyCss(content, filename = "anonymous.css") {
  const r = transformCss({ filename, code: Buffer.from(content, "utf8"), minify: true });
  return Buffer.from(r.code).toString("utf8");
}

/** JSON 压缩：解析后重排版（去缩进换行）。交付面的 .json（manifest / 包清单）是机器读的契约，格式无意义。 */
export function minifyJson(content) {
  return JSON.stringify(JSON.parse(content));
}

/**
 * 文档的标签名序列（用于压缩前后结构比对）。用 parse5（规范级 HTML 解析器）解析后遍历取
 * 标签名：<script>/<style> 的内容由解析器当**文本**，不会被误认成标签。
 * 手写正则做不到这点——JS 里的比较符、字符串里的 HTML 片段会冒充标签名，
 * 一压行内块就误判成「改了结构」。
 */
function tagsOf(html) {
  const out: string[] = [];
  const walk = (node) => {
    if (typeof node.tagName === "string") out.push(node.tagName);
    if (node.content) walk(node.content); // <template> 的内容挂在 content 上
    for (const child of node.childNodes || []) walk(child);
  };
  walk(parse(html));
  return out.join(",");
}

/**
 * HTML 压缩：@swc/html。去注释、收空白、压行内 <style>/<script>（内联 CSS 交给 lightningcss，
 * 内联 JS 交给它自带的 swc minifier——两者都在 Rust 侧）。
 *
 * 不省略标签（tagOmission: false）：壳页里跑的是 DSH 的 UI，少一个标签就是另一个页面。
 * 同理，压缩前后标签名序列必须一致，变了当场失败。
 */
export async function minifyHtml(content, filename = "anonymous.html") {
  const r = await swcHtml(Buffer.from(content, "utf8"), {
    filename,
    collapseWhitespaces: "all",
    removeComments: true,
    removeEmptyAttributes: false,
    removeRedundantAttributes: "none",
    forceSetHtml5Doctype: true,
    // 属性引号能省则省（对应 html-minifier 的 removeAttributeQuotes）
    quotes: false,
    minifyCss: { lib: "lightningcss" },
    minifyJs: true,
    sortAttributes: false,
    tagOmission: false,
  });
  if (r.errors && r.errors.length) {
    throw new Error("@swc/html: " + r.errors.map((e) => e.message || String(e)).join("; "));
  }
  const before = tagsOf(content);
  const after = tagsOf(r.code);
  if (before !== after) throw new Error("@swc/html 改了标签结构（压缩前后标签序列不一致），拒绝写出");
  return r.code;
}
