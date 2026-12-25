// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/host/src/profile-align.ts — boot 前对齐自有 profile 的官方按需 bundle 版本。
//
// 按需安装的官方 bundle 以精确版本写进 profile 的 dependencies（pnpm --save-exact），内核升级后
// pin 仍停在旧版本。旧包的 @deepseek-ai/dsh-* peers 拒绝新 runtime，boot 时 bundle 被跳过或
// 插件行被禁，插件页只能逐卡点「更新」。本模块在 boot 前把「已启用」的官方按需依赖改到当前
// runtime 版本，沿用插件管理器自己的安装路径（runPluginCommand → runProfilePnpm）：写锁、
// expected 校验、失败恢复 package.json / pnpm-lock.yaml 都由上游负责。
//
// 只动四条件同时成立的依赖：在 dependencies 里、在 dsh.profile.bundles 里（已启用）、在官方按需
// 名单里（运行时从安装树的 @deepseek-ai/dsh-official-bundles 读）、精确 semver 且不等于当前
// runtime 版本。link:/file:/git+ 等非精确规格、第三方插件、RETIRED_BUNDLES 一律跳过。
// 任何失败都只告警，不阻断 boot（与上游对不兼容 bundle 的容错一致）。
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { errText } from "@dshana/shared/err-text.ts";

/** 精确 semver（含预发布与 build metadata；不含范围、协议与 dist-tag）。 */
const EXACT_SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * 是否为精确 semver 版本串。
 * @param value 依赖规格或版本号
 */
export function isExactSemver(value: unknown): value is string {
  return typeof value === "string" && EXACT_SEMVER.test(value);
}

/**
 * 规划对齐：列出需要改到 runtime 版本的依赖。
 * @param manifest profile 的 package.json 解析结果
 * @param options.runtimeVersion 当前 DSH 运行时版本（精确 semver）
 * @param options.officialOnDemand 官方按需 bundle 包名（OPTIONAL_BUNDLES ∪ catalog）
 * @param options.retired 退役 bundle 包名
 * @returns [{ name, from, to }]，按 dependencies 里的顺序
 */
export function planProfileAlign(manifest, options) {
  const runtimeVersion = options?.runtimeVersion;
  if (!isExactSemver(runtimeVersion)) return [];
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) return [];
  const dependencies = manifest.dependencies;
  if (dependencies === null || typeof dependencies !== "object" || Array.isArray(dependencies)) return [];
  const bundles = manifest.dsh?.profile?.bundles;
  const enabled = new Set(Array.isArray(bundles) ? bundles.filter((n) => typeof n === "string") : []);
  const official = new Set([...(options.officialOnDemand ?? [])].filter((n) => typeof n === "string"));
  const retired = new Set([...(options.retired ?? [])].filter((n) => typeof n === "string"));
  const plan: { name: string; from: string; to: string }[] = [];
  for (const [name, spec] of Object.entries(dependencies)) {
    if (!official.has(name) || retired.has(name) || !enabled.has(name)) continue;
    if (!isExactSemver(spec) || spec === runtimeVersion) continue;
    plan.push({ name, from: spec, to: runtimeVersion });
  }
  return plan;
}

/**
 * 从安装树解析一个包的入口。
 *
 * createRequire 对软链路径不会自动跟到真实路径（dev 的 pnpm 虚拟存储里，dsh 的依赖只挂在包目录
 * 旁的 node_modules），所以先按 installAnchor 的真实路径解析，再退回原路径（打包树的 hoisted 布局）。
 * @param installAnchor 内核包 @deepseek-ai/dsh 的 package.json 绝对路径
 * @param specifier 包名（可带子路径导出）
 */
export function resolveInstallModule(installAnchor, specifier) {
  const anchors: string[] = [];
  try {
    const real = realpathSync(installAnchor);
    anchors.push(real);
    if (real !== installAnchor) anchors.push(installAnchor);
  } catch {
    anchors.push(installAnchor);
  }
  let lastError: unknown = null;
  for (const anchor of anchors) {
    try {
      return createRequire(anchor).resolve(specifier);
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(`无法从安装树解析 ${specifier}（installAnchor=${installAnchor}）：${errText(lastError)}`);
}

/**
 * 读官方按需名单与退役名单：运行时从安装树的 @deepseek-ai/dsh-official-bundles 读，名单随
 * 打包注入的 catalog 走，不另维护第二份。
 * @param installAnchor 内核包 @deepseek-ai/dsh 的 package.json 绝对路径
 * @returns {{ officialOnDemand: string[], retired: string[] }}
 */
export async function loadOfficialBundleLists(installAnchor) {
  const entry = resolveInstallModule(installAnchor, "@deepseek-ai/dsh-official-bundles");
  const mod = await import(/* webpackIgnore: true */ pathToFileURL(entry).href);
  const names = new Set<string>();
  const add = (list) => {
    if (list === null || list === undefined) return;
    for (const item of list) {
      const name = typeof item === "string" ? item : item?.packageName;
      if (typeof name === "string" && name !== "") names.add(name);
    }
  };
  add(mod.OPTIONAL_BUNDLES);
  add(mod.OFFICIAL_ON_DEMAND_CATALOG);
  const retired: string[] = [];
  for (const item of mod.RETIRED_BUNDLES ?? []) {
    if (typeof item === "string") retired.push(item);
  }
  return { officialOnDemand: [...names], retired };
}

/** 对齐前把 profile 清单与锁文件复制到 .plugin-manager/align-backup（尽力而为，失败只告警）。 */
function backupProfileFiles(profileDir, warn) {
  const backupDir = join(profileDir, ".plugin-manager", "align-backup");
  try {
    mkdirSync(backupDir, { recursive: true });
    for (const name of ["package.json", "pnpm-lock.yaml"]) {
      const source = join(profileDir, name);
      if (existsSync(source)) copyFileSync(source, join(backupDir, name));
    }
  } catch (e) {
    warn(`对齐前备份失败（继续）：${errText(e)}`);
  }
}

/** 一次 pnpm 运行的超时信号（结束即清定时器）。 */
function createTimeoutSignal(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`profile align timed out after ${ms}ms`)), ms);
  timer.unref?.();
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

/** 把一次失败的 pnpm 运行结果压成一行原因。 */
function summarizeFailure(result) {
  if (result === null || typeof result !== "object") return "没有返回结果";
  if (result.timedOut === true) return "超时";
  const details: string[] = [];
  if (typeof result.unmet === "string") details.push(`unmet=${result.unmet}`);
  if (typeof result.output === "string" && result.output.trim() !== "") {
    const tail = result.output.trim().split(/\r?\n/).slice(-3).join(" | ");
    details.push(tail);
  }
  return `exitCode=${String(result.exitCode ?? "null")}${details.length > 0 ? "：" + details.join("；") : ""}`;
}

/**
 * 执行对齐：读 profile 清单 → 规划 → 逐包走插件管理器的 runPluginCommand
 * （`pnpm add <name>@<runtime> --save-exact`，activateNewBundles:false、expected、超时）。
 * 失败只告警并继续下一个；本函数不抛出。
 * @param options.profileDir profile 目录绝对路径
 * @param options.installAnchor 内核包 package.json 绝对路径
 * @param options.runtimeVersion 当前 DSH 运行时版本
 * @param options.officialOnDemand 官方按需 bundle 包名
 * @param options.retired 退役 bundle 包名
 * @param options.profileName profile 名（默认 dshana）
 * @param options.cwd pnpm 调用的 cwd（默认 process.cwd()）
 * @param options.home DSH_HOME（可选）
 * @param options.command pnpm 可执行文件（可选，默认交给上游取 pnpm）
 * @param options.idleTimeoutMs 输出静默上限（默认 60000）
 * @param options.timeoutMs 单包总时限（默认 90000）
 * @param options.totalTimeoutMs 整轮对齐总时限（默认 120000；耗尽后跳过剩余候选，保住 boot 预算）
 * @param options.runner 测试注入的安装执行器（默认加载 @deepseek-ai/dsh-plugin-manager/operations）
 * @param options.log { info?, warn? } 日志回调
 * @returns {{ status: "noop" | "done" | "partial" | "failed" | "skipped", aligned: object[], failed: object[] }}
 */
export async function alignProfileDependencies(options) {
  const { profileDir, installAnchor, runtimeVersion } = options;
  const info = options.log?.info ?? (() => {});
  const warn = options.log?.warn ?? (() => {});
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(profileDir, "package.json"), "utf8"));
  } catch (e) {
    warn(`跳过依赖对齐：读不到 profile 清单（${errText(e)}）`);
    return { status: "skipped", aligned: [], failed: [] };
  }
  const plan = planProfileAlign(manifest, {
    runtimeVersion,
    officialOnDemand: options.officialOnDemand ?? [],
    retired: options.retired ?? [],
  });
  if (plan.length === 0) return { status: "noop", aligned: [], failed: [] };
  let runner = options.runner;
  if (typeof runner !== "function") {
    try {
      const entry = resolveInstallModule(installAnchor, "@deepseek-ai/dsh-plugin-manager/operations");
      const mod = await import(/* webpackIgnore: true */ pathToFileURL(entry).href);
      if (typeof mod.runPluginCommand !== "function") throw new Error("模块未导出 runPluginCommand");
      runner = mod.runPluginCommand;
    } catch (e) {
      warn(`跳过依赖对齐：加载插件管理器安装接口失败（${errText(e)}）`);
      return { status: "skipped", aligned: [], failed: [] };
    }
  }
  backupProfileFiles(profileDir, warn);
  const context = {
    profile: options.profileName ?? "dshana",
    dir: profileDir,
    installAnchor,
    cwd: options.cwd ?? process.cwd(),
    ...(options.home === undefined ? {} : { home: options.home }),
  };
  const idleTimeoutMs = options.idleTimeoutMs ?? 60000;
  const timeoutMs = options.timeoutMs ?? 90000;
  const totalTimeoutMs = typeof options.totalTimeoutMs === "number" && options.totalTimeoutMs > 0 ? options.totalTimeoutMs : 120000;
  const deadline = Date.now() + totalTimeoutMs;
  const aligned: { name: string; from: string; to: string }[] = [];
  const failed: { name: string; from: string; to: string; reason: string }[] = [];
  for (const item of plan) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const reason = `总时限 ${totalTimeoutMs}ms 已到，跳过`;
      failed.push({ ...item, reason });
      warn(`对齐跳过 ${item.name}（保持 ${item.from}）：${reason}`);
      continue;
    }
    const timeout = createTimeoutSignal(Math.min(timeoutMs, remaining));
    try {
      const result = await runner(
        context,
        ["add", `${item.name}@${item.to}`, "--save-exact"],
        {
          execution: "service",
          outputBytes: 8192,
          idleTimeoutMs,
          signal: timeout.signal,
          activateNewBundles: false,
          expected: { name: item.name, version: item.to },
          ...(options.command === undefined ? {} : { command: options.command }),
        },
      );
      if (result !== null && typeof result === "object" && result.exitCode === 0 && result.timedOut !== true) {
        aligned.push(item);
        info(`已对齐 ${item.name}：${item.from} → ${item.to}`);
      } else {
        const reason = summarizeFailure(result);
        failed.push({ ...item, reason });
        warn(`对齐失败 ${item.name}（保持 ${item.from}）：${reason}`);
      }
    } catch (e) {
      const reason = errText(e);
      failed.push({ ...item, reason });
      warn(`对齐异常 ${item.name}（保持 ${item.from}）：${reason}`);
    } finally {
      timeout.clear();
    }
  }
  return {
    status: failed.length === 0 ? "done" : aligned.length > 0 ? "partial" : "failed",
    aligned,
    failed,
  };
}
