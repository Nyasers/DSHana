// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/host/src/profile-peers.ts — 为 profile 里安装的插件补原生可解析的 peer 链接。
//
// 按需安装的官方 bundle 落在 profile 的 node_modules 里，pnpm 以 autoInstallPeers:false 安装，
// peerDependencies 不落盘。主线程里 DSH 的 runtime resolution 会把 @deepseek-ai/dsh-* 等解析到
// 安装树，但 Worker 入口的静态 import 在 bootstrap 装钩子之前就已解析，Node 走原生查找，从
// profile 的 node_modules 向上找不到安装树里的 peer（如 @deepseek-ai/dsh-error），插件加载失败。
//
// 在 <DSH_HOME>/profiles/node_modules 下为缺失的 peer 建指向安装树的目录链接（Windows junction，
// 其他平台目录 symlink）：Node 原生查找沿祖先目录命中它，realpath 仍指向安装树，与 runtime
// resolution 的安装条目是同一份模块，不产生重复实例；pnpm 管的 profile/node_modules 不碰。
// 任何失败只告警，不阻断 boot。
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { errText } from "@dshana/shared/err-text.ts";

/**
 * 在安装树里找一个包目录（按 createRequire 的查找路径，不要求包导出 package.json）。
 * @param installAnchor 内核包 @deepseek-ai/dsh 的 package.json 绝对路径
 * @param name 包名
 * @returns 包目录绝对路径；找不到返回 null
 */
export function findInstallationPackageDir(installAnchor, name) {
  const anchors: string[] = [];
  try {
    const real = realpathSync(installAnchor);
    anchors.push(real);
    if (real !== installAnchor) anchors.push(installAnchor);
  } catch {
    anchors.push(installAnchor);
  }
  for (const anchor of anchors) {
    let searchPaths: string[] = [];
    try {
      searchPaths = createRequire(anchor).resolve.paths(name) ?? [];
    } catch {
      continue;
    }
    for (const searchPath of searchPaths) {
      const candidate = join(searchPath, name);
      if (!existsSync(join(candidate, "package.json"))) continue;
      try {
        return realpathSync(candidate);
      } catch {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * 收集 profile 已装依赖闭包声明的全部 peerDependencies 包名。
 * @param profileDir profile 目录绝对路径
 * @returns 包名集合
 */
export function collectProfilePeerNames(profileDir) {
  const manifest = JSON.parse(readFileSync(join(profileDir, "package.json"), "utf8"));
  const queue: string[] = [
    ...Object.keys(manifest?.dependencies ?? {}),
    ...Object.keys(manifest?.optionalDependencies ?? {}),
  ];
  const visited = new Set<string>();
  const peers = new Set<string>();
  while (queue.length > 0) {
    const name = queue.shift();
    if (typeof name !== "string" || name === "" || visited.has(name)) continue;
    visited.add(name);
    let pkg: any;
    try {
      pkg = JSON.parse(readFileSync(join(profileDir, "node_modules", name, "package.json"), "utf8"));
    } catch {
      continue;
    }
    for (const peer of Object.keys(pkg?.peerDependencies ?? {})) {
      if (typeof peer === "string" && peer !== "") peers.add(peer);
    }
    for (const dep of Object.keys(pkg?.dependencies ?? {})) queue.push(dep);
    for (const dep of Object.keys(pkg?.optionalDependencies ?? {})) queue.push(dep);
  }
  return peers;
}

/** lstat 存在性（含悬空链接）。 */
function existsNoFollow(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * 为 profile 已装依赖闭包里缺失的 peer 建原生解析链接。
 *
 * 只补「profile 自己没有、安装树里有」的 peer；安装树也没有的（可选 peer 如 react）跳过。
 * 链接落在 <profiles>/node_modules/<name>，指向安装树的同一目录；已有的条目不覆盖。
 * @param options.profileDir profile 目录绝对路径
 * @param options.installAnchor 内核包 @deepseek-ai/dsh 的 package.json 绝对路径
 * @param options.log { info?, warn? } 日志回调
 * @returns {{ status: "noop" | "done" | "skipped", linked: { name: string, target: string }[] }}
 */
export function ensureProfilePeerLinks(options) {
  const { profileDir, installAnchor } = options;
  const info = options.log?.info ?? (() => {});
  const warn = options.log?.warn ?? (() => {});
  let peers: Set<string>;
  try {
    peers = collectProfilePeerNames(profileDir);
  } catch (e) {
    warn(`跳过 peer 链接：读不到 profile 依赖（${errText(e)}）`);
    return { status: "skipped", linked: [] };
  }
  if (peers.size === 0) return { status: "noop", linked: [] };
  const fallbackRoot = join(dirname(profileDir), "node_modules");
  const linked: { name: string; target: string }[] = [];
  for (const name of peers) {
    if (existsSync(join(profileDir, "node_modules", name, "package.json"))) continue;
    const linkPath = join(fallbackRoot, name);
    if (existsNoFollow(linkPath)) continue;
    const target = findInstallationPackageDir(installAnchor, name);
    if (target === null) continue;
    try {
      mkdirSync(dirname(linkPath), { recursive: true });
      symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
      linked.push({ name, target });
      info(`peer 链接 ${name} -> ${target}`);
    } catch (e) {
      warn(`peer 链接创建失败 ${name}（继续）：${errText(e)}`);
    }
  }
  return { status: linked.length > 0 ? "done" : "noop", linked };
}
