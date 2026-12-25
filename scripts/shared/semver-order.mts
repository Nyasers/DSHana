// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// scripts/shared/semver-order.mts — 版本号降序比较（semver 语义）
//
// 调用点分两类：比对上游 tag 与本地 pin、挑 artifacts/server 下最新的宿主版本目录。
// 预发布段（alpha < rc、数字段按数值比）与 build metadata 都由 semver 保证。
// 非法版本号不抛：排到合法版本之后，两个都非法时按字符串降序，保证比较器自洽
// （目录名里出现过非版本号的名字，抛错会让整段扫描中断）。
import semver from "semver";

/**
 * 语义化版本降序比较器。
 * @param a - 版本号
 * @param b - 版本号
 * @returns a 比 b 新返回负值，相同返回 0
 */
export function compareSemverDesc(a: string, b: string): number {
  const x = semver.valid(a);
  const y = semver.valid(b);
  if (x === null && y === null) return a === b ? 0 : a < b ? 1 : -1;
  if (x === null) return 1;
  if (y === null) return -1;
  return semver.rcompare(x, y);
}
