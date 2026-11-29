// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// scripts/check/overlay.mts — 覆盖层类型检查（只查我们自己写进上游包里的那些文件）
//
// 为什么需要：我们的构建是**转译**（bundle 不做类型检查），所以覆盖层里的自由变量、
// 拼错的成员这类错能一路过构建、过单测，直到真机才炸——`role is not defined` 就是这么
// 漏出去的（清注释时连带删了一行代码，TS 只转译，构建和测试都没看见）。
//
// 为什么在**暂存树**里查：覆盖层是"盖进别人包里"才成立的（相对 import 指向上游文件），
// 在仓库树上单独查会一片解析失败。scripts/integrations/index.mts 摊好上游源、盖好覆盖之后调本模块，
// 用一份临时 tsconfig 在整个 src/ 上查。
//
// 严格度：strict 但不要求 implicit-any（本仓的覆盖层多为改写上游 JS 风格代码，先把
// "未定义的名字 / 不存在的成员 / 签名不符"这类真错拦住）。strict 全量迁移另算一刀。
//
// 归因按 delta 行：overlay 是「上游该文件 + 我们的 delta」的整文件拷贝，两种行混在一份文件里。
// 只有落在 delta 区间（scripts/integrations/delta.mts 的 overlay 侧 + 行）的诊断算我们的，
// 覆盖层里的上游原文行与域外源码一样只计数。两处例外都是 fail-closed：INTRINSIC_CODES
// （纯本文件形状/语法错）不看行号；上游没有这份文件（我们新增的）时整份算我们的。
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { TS_FILE, classifyDiagnostics, formatDiagnostics, parseTsDiagnostics } from "../shared/ts-diagnostics.mts";
import { mirrorPathEntries } from "../shared/mirror-paths.mts";
import { deltaOf } from "../integrations/delta.mts";
import { readUpstreamFromMirror } from "../integrations/mirror.mts";

const TSC_REL = ["node_modules", "typescript", "bin", "tsc"];

/** 覆盖层里需要类型检查的文件（暂存树相对路径）。 */
export function overlayTsFiles(files) {
  return (Array.isArray(files) ? files : [])
    .map((f) => String((f && f.path !== undefined ? f.path : f) ?? ""))
    .filter((p) => p && TS_FILE.test(p));
}

/** 临时 tsconfig（写进暂存树；noEmit + bundler 解析 + react-jsx）。 */
export function overlayTsconfig(repoRoot, mirrorDir) {
  return {
    compilerOptions: {
      noEmit: true,
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "bundler",
      jsx: "react-jsx",
      lib: ["ES2022", "DOM", "DOM.Iterable"],
      // 与域 tsconfig 同口径：上游 / 覆盖层代码普遍用 node 全局（process、node:*、
      // NodeJS 命名空间），不显式带上就一片 TS2591（假阳性）。typeRoots 指向本仓
      // .pnpm 的 @types（node 就在那里），不写 types 时 TS 不再自动全量加载。
      types: ["node"],
      skipLibCheck: true,
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
      resolveJsonModule: true,
      // 上游代码本就用 './x.ts' 结尾的 import（DSH 自己的 tsconfig 开着这个）；
      // 不开的话会把这种写法误报成我们的错。noEmit 下合法。
      allowImportingTsExtensions: true,
      strict: true,
      noImplicitAny: false,
      noUnusedLocals: false,
      noUnusedParameters: false,
      // 摊源树在 .cache/integrations-src/ 下，解析会一路走到仓库根 node_modules；pnpm 只在那里放了直接
      // 依赖的软链，react / @types/node / DSH 自己那批包都住在 .pnpm/node_modules。
      // 用 paths 通配兜住它们，避免把“本仓没装这个包”误报成我们的文件出错。
      // （不用 baseUrl：TS 7 已移除该选项，会直接报 TS5102。）
      ...(repoRoot
        ? {
            paths: {
              // 本仓装的包（含 react / @types/node）都在 pnpm 的隐藏目录里；
              // 直接依赖另有一份顶层软链（清环境里 hoist 未必有），两处都列。
              "*": [
                join(repoRoot, "node_modules", ".pnpm", "node_modules", "*"),
                join(repoRoot, "node_modules", "*"),
              ],
              // 再把镜像里那些“本仓没装”的 DSH 包补上（已装的不接管）。
              ...(mirrorDir
                ? mirrorPathEntries(mirrorDir, join(repoRoot, "node_modules", ".pnpm", "node_modules"))
                : {}),
            },
            // 两处都列：直接依赖的 @types（@types/node 等）在顶层，上游顺路带的在 hoist。
            // 只指 hoist 时，干净环境（CI）里 @types/node 找不到 → TS2688。
            typeRoots: [
              join(repoRoot, "node_modules", "@types"),
              join(repoRoot, "node_modules", ".pnpm", "node_modules", "@types"),
            ],
          }
        : {}),
    },
    include: ["src/**/*.ts", "src/**/*.tsx"],
  };
}

/** 路径归一：诊断、overlay 清单与 hunks 的 key 用同一份口径，避免一边归一一边不归一。 */
const normPath = (p) => String(p ?? "").replace(/\\/g, "/").replace(/^\.\//, "");

/**
 * 每份覆盖层文件里「我们写的行」（overlay 侧行号，口径同 `integrations delta` 的 git diff -U0）。
 * 上游没有这份文件（我们新增的）时值为 null —— 只影响这一份，整份算我们的。
 */
function overlayDeltaHunks({ files, stage, tag, upstreamDir, mirrorDir, log }) {
  const hunks = new Map();
  for (const rel of overlayTsFiles(files)) {
    const upstream = readUpstreamFromMirror(`${upstreamDir}/${rel}`, tag, mirrorDir);
    if (upstream === null) {
      log(`${rel}: 上游没有对应文件（我们新增的），类型诊断按整份文件归因`);
      hunks.set(normPath(rel), null);
      continue;
    }
    const overlay = readFileSync(join(stage, rel), "utf8");
    hunks.set(normPath(rel), deltaOf(upstream.toString("utf8"), overlay).hunks);
  }
  return hunks;
}

/**
 * 不看行号就算我们的码：由本文件的语法或导入/声明形状决定，本地解析环境造不出假阳；
 * 它们一旦写错，转译后会直接变成产物里的语错或裸引用。
 * · 语法/重复声明（TS1005/1109/1128/1160/2451/2300/2393）：tsc 的错误恢复常把语法错报到
 *   后面某条上游原文行，而我们的新导入会与上游原文撞名——都是我们的改动、报错却不在我们的行上。
 * · 类型当值用（TS1361/2693）：TS1361 完全看本文件的 import 修饰符；TS2693 需要把符号解析成
 *   类型才报，理论上目标包把运行期值误声明为 type 也会造一次假阳，但 overlay 解析的是镜像
 *   源码而非残缺发布 d.ts，这个风险可以接受。
 * TS2304/2305/2551/2552 这类不进：它们在本地解析环境（types 不全、发布包 d.ts 残缺）会误报。
 */
const INTRINSIC_CODES = new Set([
  "TS1005", "TS1109", "TS1128", "TS1160", // 语法错
  "TS2451", "TS2300", "TS2393", // 重复声明 / 实现
  "TS1361", "TS2693", // 类型当值用
]);

/**
 * 把 tsc 输出按文件归成四份（纯函数；分类口径在 scripts/shared/ts-diagnostics.mts，与逐域检查共用）：
 * mine=我们的行+失败码 / other=我们的行+其它码 / upstream=其它源码或覆盖层里的上游原文行 /
 * config=非源码（检查器没跑）。
 *
 * 已知留白：INTRINSIC_CODES 以外的码落在上游原文行上只计数——我们改了导入、报错却报在别处
 * （如 TS2305/TS2551）时看不见，靠 delta 人工比对与真机冒烟兜底。
 * @param hunks - overlayDeltaHunks 的结果（Map，单份可为 null）；缺省 = 整份文件都算我们的
 */
export function parseOverlayDiagnostics(stdout, ours, hunks = null) {
  const wanted = new Set((Array.isArray(ours) ? ours : []).map(normPath));
  const ourLine = (d) => {
    if (!hunks || INTRINSIC_CODES.has(d.code)) return true;
    const spans = hunks.get(normPath(d.file));
    if (!Array.isArray(spans)) return true;
    return spans.some((h) => d.line >= h.start && d.line <= h.end);
  };
  return classifyDiagnostics(parseTsDiagnostics(stdout), (file) => wanted.has(file), ourLine);
}

/**
 * 跑一次覆盖层类型检查。有我们的诊断就抛（fail-closed：宁可不产出补丁包，也不出一个
 * 自己都讲不通的覆盖层）。返回 { checked, upstream } 供日志用。
 */
export function typecheckOverlay({ short, stage, files, repoRoot, mirrorDir, tag, upstreamDir, log = (_msg) => {} }) {
  const ours = overlayTsFiles(files);
  if (ours.length === 0) return { checked: 0, upstream: 0 };
  const cfgPath = join(stage, "tsconfig.overlay.json");
  writeFileSync(cfgPath, JSON.stringify(overlayTsconfig(repoRoot, mirrorDir), null, 2) + "\n", "utf8");
  const tscPath = join(repoRoot, ...TSC_REL);
  if (!existsSync(tscPath)) {
    throw new Error(`覆盖层类型检查无法运行：找不到 TypeScript（devDependency）${tscPath}`);
  }
  const r = spawnSync(process.execPath, [tscPath, "-p", cfgPath, "--pretty", "false"], {
    cwd: stage,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.error) throw new Error(`覆盖层类型检查无法运行（${short}）：${r.error.message}`);
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  const hunks = tag && upstreamDir
    ? overlayDeltaHunks({ files, stage, tag, upstreamDir, mirrorDir, log: (m) => log(`[integrations] ${short}: ${m}`) })
    : null;
  if (hunks === null) {
    log(`[integrations] ${short}: 算不出 delta 区间（缺 tag/upstreamDir），类型诊断按整份文件归因`);
  }
  const { mine, other, upstream, config } = parseOverlayDiagnostics(out, ours, hunks);
  // 配置级错误 = 检查器没真跑（选项被移除、tsconfig 写错…）：绝不当通过。
  if (config.length) {
    throw new Error(
      `覆盖层类型检查未能运行（${short}）：tsconfig/编译器报错 ${config.length} 条\n`
        + formatDiagnostics(config),
    );
  }
  // 非零退出但一条诊断都没解析出来：同样说明检查没真跑（输出格式变了之类），不静默通过。
  if (r.status !== 0 && mine.length === 0 && other.length === 0 && upstream.length === 0) {
    throw new Error(`覆盖层类型检查未能运行（${short}）：tsc 退出 ${r.status} 但无诊断可解析\n${out.slice(0, 800)}`);
  }
  if (upstream.length) {
    log(`[integrations] ${short}: 类型检查忽略 ${upstream.length} 条上游诊断（域外源码或覆盖层里的上游原文行）`);
  }
  if (other.length) {
    log(`[integrations] ${short}: 覆盖层另有 ${other.length} 条非失败诊断（计入不拦：${[...new Set(other.map((d) => d.code))].sort().join(", ")}）`);
  }
  if (mine.length) {
    throw new Error(
      `覆盖层类型检查未通过（${short}，${mine.length} 条）：\n`
        + formatDiagnostics(mine)
        + "\n（这些是我们写进上游包里的行；构建只转译不检查，所以在这一步拦。）",
    );
  }
  log(`[integrations] ${short}: 覆盖层类型检查通过（${ours.length} 个文件）`);
  return { checked: ours.length, upstream: upstream.length, other: other.length };
}
