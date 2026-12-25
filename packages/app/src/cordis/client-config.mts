// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/app/src/cordis/client-config.mts — cordis 子插件 client 半共享 preset（rolldown）
// 学官方 dsh（packages/client/tsdown.client.ts clientBundle 预设）：每包自持构建描述
// （packages/<pkg>/cordis.config.mjs 的 client 字段），本 preset 生成并执行
// rolldown 打包。输出 closure-factory 自注册 client bundle：
//   format cjs + outputOptions intro/banner/footer →
//     intro:  var module = { exports: {} }; var exports = module.exports;
//     banner: window.__ModuleLoader__.load({ id: "<pkg>", factory: (require) => {
//     footer: return module.exports; } });
//   产物 = client bundle（__ModuleLoader__ 按包名注册，exports 落 module.exports）；
//   externals（react / react/jsx-runtime 等）保持外部 → 编译为对 factory 参数
//   require 的调用（loader 模块表注入，不内联不全局化）。
//
// 资源/编译面（client 描述可选字段，见各包 cordis.config.mjs）：
//   externals: loader 模块表 require 解析清单（默认 react 系；集成层编译 ui-layout 时另加
//     @deepseek-ai/dsh-client-store——平台 seed，与官方 ui-layout bundle 同款外部）
//   defines:   rolldown define（编译期常量替换；各包自声明）
// 资源内联："./x.css?inline" / "./x.svg?inline" 文本内联虚拟模块（通用文本 loader，
//   虚拟 id 不以 .css 结尾，避免被打包器当样式模块）；
//   "./x.module.css"（官方 TSX 组件 CSS Modules 语义，集成层编译官方
//   ui-layout AppFrame 等源码需要）→ css-modules 虚拟模块（默认导出 local→带包命名空间
//   前缀的 class 映射 + 模块执行时注入 <style data-plugin-css>，纯运行时无 React 路径）。
//   :global(...)/:local(...)（官方 CSS Modules 的穿透语法，官方链由 lightningcss 剥掉）在
//   虚拟模块里同样剥掉包装后落进产物：浏览器不认识这两个伪类，留着会让整条规则被丢弃
//   （宿主条件样式静默失效，见 scopeSelector 与 MODULE_PSEUDO_NAMES）。
// 环境常量：浏览器产物无 process 全局——define 把 process.env 整体替换为空对象、
// NODE_ENV=production（store 引擎 devFreeze 等按 production 走），官方
// tsdown.client.ts 同款 define 姿势；产物无源码内嵌内容字符串（全部走正常构建）。
//
// 消费方：packages/app/src/cordis.ts（package.json build:cordis）编排。
// rolldown 为 devDep（构建工具不进运行时依赖）。
import { rolldown } from "rolldown";
import { dirname, extname, join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import postcss from "postcss";
import selectorParser from "postcss-selector-parser";
import valueParser from "postcss-value-parser";

import { minifyCss } from "../../../../scripts/build/minify-assets.mts";

/** 仓库包版本：浏览器产物里 `process.env.DSH_CLIENT_VERSION` 的取值。 */
const CLIENT_BUILD_VERSION = JSON.parse(readFileSync(new URL("../../../../package.json", import.meta.url), "utf8")).version as string;

/** client 半入口解析：调用方给了具体文件就用它；否则 client.ts 优先，退到 client.js。
 * 产物名始终是 client.js（__ModuleLoader__ 按包名注册的那个文件）。 */
function clientEntry(pkgDir, entry) {
  const given = join(pkgDir, entry);
  if (existsSync(given)) return given;
  const ts = join(pkgDir, "client.ts");
  return existsSync(ts) ? ts : join(pkgDir, "client.js");
}

const INLINE_QUERY = "?inline";
const TEXT_PREFIX = "\0hanako-text:";
const CSS_PREFIX = "\0hanako-css:";
// 全局样式（无 ?inline、非 .module.css）：0.2.3 起上游 ui-theme 改成直写 `import '../styles/x.css'`，
// 官方链在自己的 tsdown preset 里用 global-css 虚拟模块收下并注入；本链没有那层，
// 不接管就会整份样式消失（圆角、色板、滚动条全没）。
const GLOBAL_CSS_PREFIX = "\0hanako-global-css:";
const VIRTUAL_SUFFIX = ".mjs"; // 虚拟 id 不以 .css 结尾，避免被打包器当样式模块

// 通用文本内联虚拟模块："./x.css?inline" / "./x.svg?inline" → export default 文本
const textInlinePlugin = {
  name: "hanako-text-inline",
  resolveId(source, importer) {
    if (!source.endsWith(INLINE_QUERY)) return null;
    if (!importer) return null;
    const abs = resolve(dirname(importer), source.slice(0, -INLINE_QUERY.length));
    return TEXT_PREFIX + abs + VIRTUAL_SUFFIX;
  },
  load(virtualId) {
    if (!virtualId.startsWith(TEXT_PREFIX)) return null;
    const file = virtualId.slice(TEXT_PREFIX.length, -VIRTUAL_SUFFIX.length);
    const text = readFileSync(file, "utf8");
    // .css 的内联文本就地压一次：它同样是手写文本，terser 只压 JS、不会碰字符串里的 CSS。
    const out = file.endsWith(".css") ? minifyCss(text) : text;
    return "export default " + JSON.stringify(out) + ";";
  },
};

/** 包 id → 类名命名空间：去 scope 与 dsh-client-* 公共前缀，非字母数字归一成下划线。
 * 负责类名里可读的那一段（dv_<包名>_…，排查时一眼看出归属）；唯一性由模块短哈希与
 * 构建期的类名唯一性闸（scripts/integrations/build.mts 的 duplicateCssClasses）共同保证。 */
export function cssScopeOf(id) {
  const scope = String(id)
    .replace(/^@[^/]+\//, "")
    .replace(/^(dsh-client-ui-|dsh-client-|dsh-)/, "")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return scope || "pkg";
}

/** 包 id + 包内相对路径 → 模块身份短哈希。相对路径分三档取，越靠前越稳定：
 *   ① /src/ 之后那一段（集成 stage 树里该段之前是构建机相关的临时目录）；
 *   ② 相对 pkgDir 的路径（自有 cordis 包的源码树）；
 *   ③ 归一化后的完整路径（兜底：牺牲跨机器稳定，换取不同子树下的同名模块不共享身份）。
 * 三档都不做“只取末几段”的截断：views/a/x.module.css 与 widgets/a/x.module.css 同 local 时，
 * 截断会让两者得到同一个 class 名，闸会把它当重名报错。 */
function moduleHash(id, file, pkgDir) {
  const rel = String(file).replace(/\\/g, "/");
  const marker = rel.lastIndexOf("/src/");
  const root = pkgDir ? String(pkgDir).replace(/\\/g, "/").replace(/\/+$/, "") + "/" : "";
  const key = marker >= 0 ? rel.slice(marker + 5) : root && rel.startsWith(root) ? rel.slice(root.length) : rel;
  return createHash("sha256").update(id + "|" + key).digest("hex").slice(0, 6);
}

/** 一个 local 名的最终 class 名：dv_ + 包命名空间 + 模块短哈希 + local。
 * 三段都要：local 名在同一包的多个模块之间本来就不唯一（官方 chat 包里有十个模块各自写
 * root），只带包身份仍会撞；带模块身份才和官方 [hash]_[local] 的语义对齐。
 * pkgDir 供 moduleHash 取包内相对路径（可省略，省略时退到 /src/ 或完整路径）。 */
export function scopedClassName(id, file, local, pkgDir) {
  return "dv_" + cssScopeOf(id) + "_" + moduleHash(id, file, pkgDir) + "_" + local;
}

/** CSS Modules 的转义伪类名单。`:global(...)` 里的选择器穿透到宿主（不作用域化），
 * `:local(...)` 只是把默认语义写明（内容照常作用域化）；两者的括号包装都不属于 CSS，
 * 必须在产物里剥掉。 */
const MODULE_PSEUDO_NAMES = ["global", "local"] as const;
/** 名单里透传（不作用域化）的那一个。 */
const PIERCING_PSEUDO = "global";

/**
 * 一条选择器的作用域化：剥掉 `:global(...)`/`:local(...)` 的括号包装，`:global(...)` 里的
 * 类名保持原样，其余 local 类名交给 scope。
 *
 * 为何必须剥：`:global(...)` 是 CSS Modules 的语法，浏览器把它当未知伪类，整条选择器因此无效、
 * 整条规则被丢弃（不是只失效那一段）。上游的宿主条件样式全靠它表达（[data-conversation-scroll]
 * 下的滚动归属、[data-windows-titlebar] 下的标题栏几何），官方链由 lightningcss 剥掉——
 * 本链不剥，这些规则在产物里就是死的。
 * @param selector - 源选择器
 * @param scope - local 类名 → 最终类名
 * @returns 剥掉包装并换名后的选择器
 */
export function scopeSelector(selector: string, scope: (local: string) => string): string {
  return selectorParser((selectors) => {
    // 穿透区内的 class 节点（含 :has()/is() 等伪类参数里的）：换名时跳过。
    const pierced = new Set<unknown>();
    // 先收集再替换：边遍历边改结构会让 walkPseudos 的游标错位。
    const wrappers: Array<{ nodes: unknown[]; replaceWith: (...nodes: any[]) => unknown }> = [];
    selectors.walkPseudos((pseudo) => {
      const name = String(pseudo.value || "").replace(/^::?/, "");
      if (!(MODULE_PSEUDO_NAMES as readonly string[]).includes(name)) return;
      const inner = (pseudo as any).nodes as unknown[] | undefined;
      if (!inner || inner.length === 0) {
        throw new Error(
          `选择器里的 :${name} 没有括号（${selector}）——本链只实现 :${name}(...) 形态；` +
            "裸伪类的作用范围要按 CSS Modules 语义重新对账后再支持",
        );
      }
      wrappers.push(pseudo as any);
      if (name !== PIERCING_PSEUDO) return;
      for (const part of inner) {
        if ((part as any).type === "class") pierced.add(part);
        (part as any).walkClasses?.((cls: unknown) => pierced.add(cls));
      }
    });
    for (const wrapper of wrappers) wrapper.replaceWith(...(wrapper.nodes as any[]));
    selectors.walkClasses((cls) => {
      if (pierced.has(cls)) return;
      cls.value = scope(cls.value);
    });
  }).processSync(selector);
}

/** 一条 class 名的记账（class 名 → 生成它的源文件）：构建期的类名唯一性闸读它。 */
type CssClassRecord = { className: string; local: string; scope: string; file: string };

// 可内联资产的扩展名 → MIME。只列会出现在样式里的图/字。
const ASSET_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

/**
 * 把一条 url(...) 转成可直接用的 data URI。
 * @param {string} full - 整段 url(...) 文本。
 * @param {string} quote - 原引号（无引号则是空串）。
 * @param {string} raw - 载荷。
 * @param {string} cssFile - 该样式文件的绝对路径（相对载荷的解析基准）。
 * @returns {string} 可用的 url(...)；外部/绝对/data/锚点、或文件缺失时原样返回。
 */
function inlineAssetUrl(full, quote, raw, cssFile) {
  const url = String(raw).trim();
  // 外部与绝对引用不属本地资产；空载荷（@supports 的能力探测写法 url('')）也原样留。
  if (url === "" || /^(?:data:|https?:|\/\/|#|\/)/i.test(url)) return full;
  const mime = ASSET_MIME[extname(url).toLowerCase()];
  if (mime === undefined) return full;
  const abs = resolve(dirname(cssFile), url);
  if (!existsSync(abs)) {
    // 宁可留一条看得见的坏引用也不静默改坏（rc.2 的 running-whale 就是这么整只消失的）。
    console.warn(`[hanako-css-modules] ${cssFile}: 资产缺失，样式里留一条取不到的引用 —— ${url}`);
    return full;
  }
  return "url(" + quote + "data:" + mime + ";base64," + readFileSync(abs).toString("base64") + quote + ")";
}

// css-modules 虚拟模块源码：class 名映射（默认导出）+ 样式文本注入 style 标签（幂等）。
// 类名与官方产物等价：官方是 lightningcss 的 [hash]_[local]，本链没有哈希，就用包身份 +
// 模块身份自己造一段唯一的键（见 scopedClassName）。关键是唯一性：多个被重建的包共用一条
// 编译链，一个平坦前缀会让两个包的 local 落到同一个 class 上（ui-chat 有 frame/column、
// ui-layout 有 frame/centerCol，这类同名 local 会互相顶掉样式）。残余情况由构建期的
// 类名唯一性闸兜底。
// 注入点 = 模块 materialization（factory 执行）——官方 css-modules 同款时机
// （claimStyles 记账 style[data-plugin]）。
function cssModuleSource(id, fileId, css, emitted: CssClassRecord[] = [], pkgDir) {
  const classMap: Record<string, string> = {};
  const prefixed: Record<string, string> = {};
  // 一条 local class 的作用域化（幂等）：首次遇见时算名并记账。
  const scope = (local: string): string => {
    if (prefixed[local] === undefined) {
      const pname = scopedClassName(id, fileId, local, pkgDir);
      prefixed[local] = pname;
      classMap[local] = pname;
      // 记账（class 名 → 生成它的源文件）：闸据此判重名，不去扫产物文本，免掉压缩后的假阳性。
      emitted.push({ className: pname, local, scope: cssScopeOf(id), file: fileId });
    }
    return prefixed[local];
  };

  // 走 postcss 解析，不再用正则扫文本：正则看不懂 CSS 语义（伪类伪元素、属性选择器、
  // 字符串/url() 里的「.x」都会被一起改坏——旧实现就吃过 mask: url('./xxx@2x.png')
  // 把「.png」当类名改写的亏，只能靠先把 url() 整段摘出来绕开）。
  const root = postcss.parse(css, { from: fileId });

  // 值里的 url(...)：本地资产内联成 data URI。注入的是 <style> 文本，相对 URL 按**页面**解析，
  // 而资源既没随包发也没在页面根上提供，不内联必然取不到。
  root.walkDecls((decl) => {
    if (!decl.value || !decl.value.includes("url(")) return;
    const parsed = valueParser(decl.value);
    let touched = false;
    parsed.walk((node) => {
      if (node.type !== "function" || node.value.toLowerCase() !== "url") return;
      const inner = node.nodes && node.nodes[0];
      const raw = inner ? inner.value : "";
      const quote = inner && inner.type === "string" ? inner.quote || "" : "";
      const full = valueParser.stringify(node);
      const inlined = inlineAssetUrl(full, quote, raw, fileId);
      if (inlined === full) return;
      const innerText = /^url\(([\s\S]*)\)$/.exec(inlined);
      if (innerText) {
        (node as any).nodes = [{ type: "word", value: innerText[1] }];
        touched = true;
      }
    });
    if (touched) decl.value = parsed.toString();
  });

  // 选择器：先剥掉 :global(...)/:local(...) 包装，再给 local class 换名。只动真正的
  // class 节点（postcss-selector-parser），属性选择器里的值、字符串、别的选择器功能一概不碰。
  root.walkRules((rule) => {
    rule.selector = scopeSelector(rule.selector, scope);
    // 闸：这两个伪类留在选择器里就是死规则（浏览器按无效选择器整条丢弃），表现只有
    // 「某条条件样式莫名没生效」。scopeSelector 已覆盖括号形态，还有残留就是它漏了写法。
    // 检在选择器上而不是整份产物文本上：声明值里的 local(...)（@font-face 的 src）会误伤。
    const leftover = MODULE_PSEUDO_NAMES.find((name) => rule.selector.includes(":" + name));
    if (leftover !== undefined) {
      throw new Error(
        `${fileId}: 选择器里仍有 :${leftover}（${rule.selector}）——浏览器不认这个伪类，整条规则会被丢弃`,
      );
    }
  });

  // 注入的 CSS 是手写文本、不经任何打包器：terser 只压 JS，不会碰字符串里的 CSS，
  // 所以在这里就地压一次（与 minify-assets 的 minifyCss 同一份参数）。
  const cssText = minifyCss(root.toString());
  const tagId = styleTagId(id, fileId);
  return [
    "const css = " + JSON.stringify(cssText) + ";",
    "const tagId = " + JSON.stringify(tagId) + ";",
    "if (typeof document !== 'undefined' && document.querySelector('style[data-plugin-css=' + JSON.stringify(tagId) + ']') === null) {",
    "  const tag = document.createElement('style');",
    "  tag.dataset.plugin = " + JSON.stringify(id) + ";",
    "  tag.dataset.pluginCss = tagId;",
    "  tag.textContent = css;",
    "  document.head.appendChild(tag);",
    "}",
    "export default " + JSON.stringify(classMap) + ";",
  ].join("\n");
}

// style 注入去重键（data-plugin-css）：插件 id + 源文件 basename
function styleTagId(id, file) {
  const base = file.split(/[\\/]/).pop() || file;
  return id + "/" + base;
}

// css-modules 虚拟 loader："./x.module.css" → 样式注入 + class 映射（见 cssModuleSource）。
// 插件按包实例化（closure 带包 id）——style 注入的 data-plugin/data-plugin-css 标记需要
// 归属当前 client bundle 的包名（claimStyles/HMR 记账按 data-plugin 认领）。
function createCssModulePlugin(id, emitted: CssClassRecord[] = [], pkgDir) {
  return {
    name: "hanako-css-modules",
    resolveId(source, importer) {
      if (!source.endsWith(".module.css")) return null;
      if (!importer) return null;
      const abs = resolve(dirname(importer), source);
      return CSS_PREFIX + abs + VIRTUAL_SUFFIX;
    },
    load(virtualId) {
      if (!virtualId.startsWith(CSS_PREFIX)) return null;
      const file = virtualId.slice(CSS_PREFIX.length, -VIRTUAL_SUFFIX.length);
      const css = readFileSync(file, "utf8");
      return cssModuleSource(id, file, css, emitted, pkgDir);
    },
  };
}

// 全局 CSS 虚拟 loader："./x.css"（非 module、非 ?inline）→ 样式文本注入 style 标签（幂等）。
// 与 css-modules 的差别：选择器原样保留（全局语义），只内联本地资产与压一遍文本。
function createGlobalCssPlugin(id) {
  return {
    name: "hanako-global-css",
    resolveId(source, importer) {
      if (!source.endsWith(".css")) return null;
      if (source.includes("?")) return null;
      if (source.endsWith(".module.css")) return null;
      if (!importer) return null;
      const abs = resolve(dirname(importer), source);
      return GLOBAL_CSS_PREFIX + abs + VIRTUAL_SUFFIX;
    },
    load(virtualId) {
      if (!virtualId.startsWith(GLOBAL_CSS_PREFIX)) return null;
      const file = virtualId.slice(GLOBAL_CSS_PREFIX.length, -VIRTUAL_SUFFIX.length);
      const css = readFileSync(file, "utf8");
      return globalCssSource(id, file, css);
    },
  };
}

// 全局样式虚拟模块源码：文本注入 <style>（去重键与 css-modules 同一套）。
function globalCssSource(id, fileId, css) {
  let text = css;
  // 本地资产内联：注入的是 <style> 文本，相对 URL 按页面解析，不内联必然取不到。
  const root = postcss.parse(css, { from: fileId });
  root.walkDecls((decl) => {
    if (!decl.value || !decl.value.includes("url(")) return;
    const parsed = valueParser(decl.value);
    let touched = false;
    parsed.walk((node) => {
      if (node.type !== "function" || node.value.toLowerCase() !== "url") return;
      const inner = node.nodes && node.nodes[0];
      const raw = inner ? inner.value : "";
      const quote = inner && inner.type === "string" ? inner.quote || "" : "";
      const full = valueParser.stringify(node);
      const inlined = inlineAssetUrl(full, quote, raw, fileId);
      if (inlined === full) return;
      const innerText = /^url\(([\s\S]*)\)$/.exec(inlined);
      if (innerText) {
        (node as any).nodes = [{ type: "word", value: innerText[1] }];
        touched = true;
      }
    });
    if (touched) decl.value = parsed.toString();
  });
  text = minifyCss(root.toString());
  const tagId = styleTagId(id, fileId);
  return [
    "const css = " + JSON.stringify(text) + ";",
    "const tagId = " + JSON.stringify(tagId) + ";",
    "if (typeof document !== 'undefined' && document.querySelector('style[data-plugin-css=' + JSON.stringify(tagId) + ']') === null) {",
    "  const tag = document.createElement('style');",
    "  tag.dataset.plugin = " + JSON.stringify(id) + ";",
    "  tag.dataset.pluginCss = tagId;",
    "  tag.textContent = css;",
    "  document.head.appendChild(tag);",
    "}",
    "export default css;",
  ].join("\n");
}

/**
 * 打一个包的 client 半（closure-factory 自注册 bundle）。
 * @param {object} opts - { id, pkgDir, outDir, externals, defines }：id = 包名（注册与
 *   注入 style 标记用）；pkgDir = 包源码目录（entry = pkgDir/client.js）；outDir = 产物目录
 *   目标（与服务端半同目录共存，只写 client.js）；externals = loader 模块表
 *   require 解析清单（默认 react 系）；defines = 包级 define 常量（合并进环境
 *   默认 define）。
 */
export async function buildClientBundle({ id, pkgDir, outDir, externals = ["react", "react/jsx-runtime"], defines = {}, entry = "client.js", alias = {} }) {
  // 环境常量默认（官方 tsdown.client.ts clientBuildEnvironmentDefines 同款姿势：
  // 空 process.env 兜底 + 显式 NODE_ENV；浏览器无 process 全局，静态读取落到空对象即
  // undefined 不抛 ReferenceError）
  const envDefines = {
    "process.env": "{}",
    "process.env.NODE_ENV": JSON.stringify("production"),
    // 官方链由 scripts/client-build-environment.ts 注入仓库版本，本链没有那一层：不给值
    // 时 `process.env.DSH_CLIENT_VERSION` 落在空对象上恒 undefined，读它的行整行消失
    // （设置页「版本与更新」只剩标题就是这个）。取值与官方同一个事实源：仓库 package.json。
    "process.env.DSH_CLIENT_VERSION": JSON.stringify(CLIENT_BUILD_VERSION),
  };
  // 本次构建生成的全部 class 名（→ 源文件）：构建期的类名唯一性闸读它。
  const cssClasses: CssClassRecord[] = [];
  const bundle = await rolldown({
    input: { client: clientEntry(pkgDir, entry) },
    platform: "browser",
    // 只有 loader 模块表答得上的那几个保持外部（编译成对 factory 参数 require 的调用），其余内联。
    external: (spec) => externals.includes(spec),
    transform: { define: { ...envDefines, ...defines } }, // 包级 defines 覆盖环境默认（如 DSH_CLIENT_TITLE）
    // 待内联库的解析别名（specifier → 绝对文件路径）。为什么需要：pnpm 在 Windows 长路径
    // 下把实体放进带哈希的 .pnpm 目录，而根级链接指向一个不存在的名字（dangling）——
    // 从 stages 目录向上走到的 <repo>/node_modules/<pkg> 因此解不开。调用侧（integrations.mts）
    // 对**待内联**的 specifier 用 .pnpm/node_modules/<name> 解析后传进来。
    resolve: { alias },
    plugins: [textInlinePlugin, createCssModulePlugin(id, cssClasses, pkgDir), createGlobalCssPlugin(id)],
    logLevel: "warn",
  });
  try {
    await bundle.write({
      dir: outDir,
      format: "cjs",
      entryFileNames: "client.js",
      // 产物即时压缩（pack 里的二次压缩兜底）。
      minify: true,
      sourcemap: false,
      banner: "window.__ModuleLoader__.load({ id: " + JSON.stringify(id) + ", factory: (require) => {",
      footer: "return module.exports; } });",
      intro: "var module = { exports: {} }; var exports = module.exports;",
    });
  } finally {
    await bundle.close();
  }
  return { id, out: join(outDir, "client.js"), cssClasses };
}
