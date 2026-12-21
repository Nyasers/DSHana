// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// scripts/shared/cli-args.mts — 脚本读命令行的唯一实现。
//
// 为什么抽出来：`--flag value` 的扫描原来在四个脚本里各写了一份，其中一份已经漂移
// （只认空格分隔，`--flag=value` 静默返回 null）。交给 node:util.parseArgs 之后两种写法
// 由解析器负责，本仓不再维护第三、第四份。
//
// 每次调用只声明自己那一个键、其余按未知项放过（strict: false）：各脚本的 flag 是分散取的，
// 与其逼每个脚本先写一份完整 options 清单，不如让取值点自带定义。一次运行里调用不到十次，
// 重复解析的代价可以忽略。
import { parseArgs } from "node:util";

/** 取 `--name value` / `--name=value` 的值；缺省或空串都算没给。 */
export function argValue(name: string): string | null {
  const key = name.replace(/^--/, "");
  const values = read({ [key]: { type: "string" } });
  const value = values?.[key];
  return typeof value === "string" && value !== "" ? value : null;
}

/** 是否带了某个开关（开关本身不带值）。 */
export function hasFlag(name: string): boolean {
  const key = name.replace(/^--/, "");
  return read({ [key]: { type: "boolean" } })?.[key] === true;
}

function read(options: Record<string, { type: "string" | "boolean" }>): Record<string, unknown> | null {
  // pnpm 会把 `pnpm run <script> -- --flag v` 的 `--` 原样传给脚本；parseArgs 遇到前导 `--`
  // 就停止选项解析，后面的旗标全落进 positionals（v1.4.0 发布条目的 publisher 因此静默
  // 回落到包名）。只剥前导的那一个 `--`，其余参数语义不变。
  const argv = process.argv.slice(2);
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  try {
    const { values } = parseArgs({ args, options, allowPositionals: true, strict: false });
    return values as Record<string, unknown>;
  } catch {
    return null;
  }
}
