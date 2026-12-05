// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// scripts/vendor/sdk.mts — 把本机宿主的 App SDK 快照同步进 vendor/hana-app-sdk。
//
// 快照由 4 个 tgz 加 source-manifest.json 构成，是「宿主打包产出」在仓库内的一份副本：
//   · 4 个 tgz 是 package.json / pnpm-workspace.yaml 里 `file:` 依赖的真身，构建期由打包器内联；
//   · source-manifest.json 的 packedVersion 是 THIRD_PARTY_NOTICES.md 的版本来源（derive:thirdparty）。
// 宿主升级后这份副本会漂，人肉拷贝既容易漏文件，也说不清同步到了哪个宿主版本，故有此脚本。
//
// 源的位置（按序探测，第一个命中的赢）：
//   1. --source <dir>
//   2. <HANA_HOME>/artifacts/server/<最新版本>/skills2set/hana-app-creator/assets/sdk（随宿主版本分发，权威）
//   3. <HANA_HOME>/skills/hana-app-creator/assets/sdk（已安装 skill 的资产，兜底）
//
// 同步按整文件 sha256 比对，只写变化的那几个；--check 只报漂移并 exit 1。源是本机宿主，
// CI 上没有，所以 CI 门禁（derive --check）不含本脚本。
//
// 同步后 SDK 内容变了，两处衍生要跟着走：
//   · 锁文件与依赖树：pnpm install 重解析；没跟上时按包名点名 pnpm update <包名>
//   · THIRD_PARTY_NOTICES.md 的版本号：pnpm run derive thirdparty
//
// 锁文件会不会重算，取决于 tarball 里变了什么：`file:` 依赖的 resolution 按 specifier 的路径判定，
// 路径没变时锁文件通常仍被判为有效；但 tarball 里的包版本变了会触发重解析——实测 pnpm 11.28.5
// 在包版本 1.6.20-beta→1.6.22-beta 时，裸 pnpm install 就重算了两份 tgz 的 integrity 与 version，
// 随后按包名点名的 pnpm update 反而成了 no-op。反过来只换内容、版本号不变的 tgz，install 可能不重算。
// pnpm update 在 Windows 上会把 package.json 与锁文件里的 `file:` 路径写成反斜杠，提交前改回正斜杠。
//
// 因此锁文件检查不放在同步里：同步那一刻 install 还没跑，报出来的必然是旧状态。检查由 postsync 的
// install 之后那一步做（--verify-lock），有派生文件（manifest#minAppVersion、第三方声明）也跟着刷。
//
// 用法：
//   pnpm run sync:vendor:sdk                          # 本脚本（sync:vendor 聚合入口会带上它）
//   node scripts/vendor/sdk.mts                  # 同步（源自动探测）
//   node scripts/vendor/sdk.mts --check          # 只校验
//   node scripts/vendor/sdk.mts --source <dir>   # 指定源目录
//   node scripts/vendor/sdk.mts --verify-lock    # 只查锁文件里的 tgz integrity（postsync 钩子调用）
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { argValue, hasFlag } from "../shared/cli-args.mts";
import { ROOT } from "../shared/root.mts";
import { compareSemverDesc } from "../shared/semver-order.mts";
const DEST = path.join(ROOT, "vendor", "hana-app-sdk");
const HANA_HOME =
  process.env.HANA_HOME || path.join(process.env.USERPROFILE || process.env.HOME || os.homedir(), ".hanako");

/** 快照的全部构成，缺一即半份——宁可报错，不写进去一个残份。宿主新增包时同步补进本表。 */
const FILES = [
  "hana-app-sdk.tgz",
  "hana-plugin-components-0.0.0.tgz",
  "hana-plugin-protocol-0.0.0.tgz",
  "hana-plugin-sdk-0.0.0.tgz",
  "source-manifest.json",
];

/** tgz → 包名。锁文件重解析按包名点名（pnpm 认路径不认文件内容，见文件头）。 */
const TGZ_PACKAGES: Record<string, string> = {
  "hana-app-sdk.tgz": "@hana/app-sdk",
  "hana-plugin-components-0.0.0.tgz": "@hana/plugin-components",
  "hana-plugin-protocol-0.0.0.tgz": "@hana/plugin-protocol",
  "hana-plugin-sdk-0.0.0.tgz": "@hana/plugin-sdk",
};

const SKILL_SDK = path.join("skills", "hana-app-creator", "assets", "sdk");
const SERVER_SKILL_SDK = path.join("skills2set", "hana-app-creator", "assets", "sdk");

const sha256 = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const head = (h: string) => h.slice(0, 12);
const rel = (p: string) => path.relative(ROOT, p).replace(/\\/g, "/") || ".";

/** packedVersion：宿主打包时写入的 SDK 版本，同步的对错以此为准。 */
function packedVersion(dir: string): string | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, "source-manifest.json"), "utf8"));
    return typeof j?.packedVersion === "string" ? j.packedVersion : null;
  } catch {
    return null;
  }
}

/** server 目录名形如 `0.999.2-win32-x64-<hash>`；只看版本段，其余由 semver 判。 */
function byVersionDesc(a: string, b: string): number {
  return compareSemverDesc(a.split("-")[0], b.split("-")[0]);
}

function findSource(): string {
  const explicit = argValue("--source");
  if (explicit) return path.resolve(explicit);

  const serverRoot = path.join(HANA_HOME, "artifacts", "server");
  if (fs.existsSync(serverRoot)) {
    const newest = fs
      .readdirSync(serverRoot)
      .filter((v) => fs.existsSync(path.join(serverRoot, v, SERVER_SKILL_SDK)))
      .sort(byVersionDesc)[0];
    if (newest) return path.join(serverRoot, newest, SERVER_SKILL_SDK);
  }
  return path.join(HANA_HOME, SKILL_SDK);
}

/** 锁文件里记的 tgz integrity 是否已跟上（pnpm 不会因本地 tarball 变化而自动重算）。 */
function lockBehind(): string[] {
  const lock = path.join(ROOT, "pnpm-lock.yaml");
  if (!fs.existsSync(lock)) return [];
  const text = fs.readFileSync(lock, "utf8");
  return FILES.filter((name) => name.endsWith(".tgz")).filter((name) => {
    const tgz = path.join(DEST, name);
    if (!fs.existsSync(tgz)) return false;
    const want = "sha512-" + crypto.createHash("sha512").update(fs.readFileSync(tgz)).digest("base64");
    return !text.includes(`integrity: ${want}`);
  });
}

/** integrity 没跟上时的修正提示（按包名点名，Windows 路径问题一并提醒）。 */
function lockHint(behind: string[]): string[] {
  const names = behind.map((f) => TGZ_PACKAGES[f]).filter((n): n is string => Boolean(n));
  const lines: string[] = [];
  if (names.length) lines.push(`  pnpm update ${names.join(" ")}`);
  lines.push("  （Windows 上 pnpm update 会把 file: 路径写成反斜杠，提交前改回正斜杠）");
  return lines;
}

/** 锁文件里的 tgz integrity 报告：同步当下与 postsync 之后各打一次，文案不同——同步时还没 install，
 *  只能预告交给 postsync；install 之后（--verify-lock）报的是落盘后的真实状态。 */
function reportLock(deferred: boolean): void {
  if (deferred) {
    console.log("[sync-vendor-sdk] 锁文件 integrity 与派生文件由 postsync 钩子在 install 之后刷新并校验");
    return;
  }
  const behind = lockBehind();
  if (!behind.length) {
    console.log("[sync-vendor-sdk] 锁文件 integrity 已匹配");
    return;
  }
  console.log(`[sync-vendor-sdk] 锁文件停在旧 tgz（${behind.length} 个 integrity 未更新）——install 没把它们带上来：`);
  for (const line of lockHint(behind)) console.log(line);
}

/** --verify-lock：postsync 钩子在 install 与 derive 之后调用，锁文件没跟上就红。 */
function verifyLock(): void {
  const behind = lockBehind();
  if (!behind.length) {
    console.log("[sync-vendor-sdk] 锁文件 integrity 已匹配");
    return;
  }
  console.error(`[sync-vendor-sdk] 锁文件停在旧 tgz（${behind.length} 个 integrity 未更新）`);
  for (const line of lockHint(behind)) console.error(line);
  process.exit(1);
}

function main(): void {
  if (hasFlag("--verify-lock")) {
    verifyLock();
    return;
  }
  const checkOnly = hasFlag("--check");
  const src = findSource();

  // 源的完整性：半份快照比没有更坏（写进去就成了"同步过了"的假象）。
  const missing = FILES.filter((f) => !fs.existsSync(path.join(src, f)));
  if (missing.length) {
    console.error(`[sync-vendor-sdk] 源不完整：${rel(src)} 缺 ${missing.join("、")}`);
    console.error("[sync-vendor-sdk] 宿主未安装到预期位置？用 --source <dir> 指定 App SDK 快照目录。");
    process.exit(2);
  }
  const empty = FILES.filter((f) => fs.statSync(path.join(src, f)).size === 0);
  if (empty.length) {
    console.error(`[sync-vendor-sdk] 源文件为空：${empty.join("、")}（在 ${rel(src)}）`);
    process.exit(2);
  }

  const srcVersion = packedVersion(src);
  if (!srcVersion) {
    console.error(`[sync-vendor-sdk] 源 manifest 无效：${rel(src)} 的 packedVersion 读不出（字段缺失或 JSON 损坏）`);
    process.exit(2);
  }
  const destVersion = packedVersion(DEST);
  console.log(`[sync-vendor-sdk] 源 ${rel(src)}（packedVersion ${srcVersion ?? "未知"}）`);
  console.log(`[sync-vendor-sdk] 目标 ${rel(DEST)}（packedVersion ${destVersion ?? "未知"}）`);

  const changed: string[] = [];
  for (const name of FILES) {
    const from = path.join(src, name);
    const to = path.join(DEST, name);
    const same = fs.existsSync(to) && sha256(to) === sha256(from);
    if (same) continue;
    changed.push(name);
    const size = fs.statSync(from).size;
    if (checkOnly) {
      console.log(`  - ${name}  ${fs.existsSync(to) ? head(sha256(to)) : "（缺）"} → ${head(sha256(from))}  ${size} B`);
      continue;
    }
    fs.mkdirSync(DEST, { recursive: true });
    fs.copyFileSync(from, to);
    console.log(`[sync-vendor-sdk] 写回 ${name}（${size} B）`);
  }

  if (checkOnly) {
    if (changed.length) {
      console.error(`[sync-vendor-sdk] 漂移 ${changed.length} 个文件——跑 node scripts/vendor/sdk.mts 写回后提交`);
      process.exit(1);
    }
    console.log("[sync-vendor-sdk] 一致（5 个文件）");
    reportLock(false);
    return;
  }

  if (!changed.length) {
    console.log(`[sync-vendor-sdk] 无需同步（已是 packedVersion ${destVersion ?? "未知"}）`);
    reportLock(true);
    return;
  }
  console.log(`[sync-vendor-sdk] 已同步 ${changed.length} 个文件：${changed.join("、")}`);
  reportLock(true);
}

main();
