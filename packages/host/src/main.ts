// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/host/src/main.ts — dshana 受管 Node runtime 入口主体
//
// 打包产物：dist/bin/dsh.mjs（rolldown ESM bundle，与 app 主体同一次构建、共享 chunk）。
// 宿主以 ctx.runtime.start({ runtime: "node", entry: "bin/dsh.mjs", ... }) 拉起，本进程自持生命周期，
// 不回宿主进程。
//
// 职责：
//   1. 解析 App 自有配置（唯一 argv = 私有运行时配置文件路径，0600，启动即删；schema 见
//      options.js）——字段与 App 主进程 packages/runtime/src/managed-runtime.ts buildRuntimeConfig() 对偶一致
//      （凭据/端口不经 argv、环境变量、日志）；
//   2. connectAppRuntime() 连宿主（tasks/models/network.fetch/close）；无父 IPC fd 时给可
//      操作报错 + 退出码 3，绝不假装能跑；
//   3. 设本进程自有 env（DSH_HOME / DSHANA_*，不污染宿主进程环境）；
//   4. 依赖就位（随包物化在 <installRoot>/node_modules，无运行时安装）；
//   5. 产物在位（@dshana 子插件与组合层包在 <installRoot>/node_modules/@dshana）与自有 profile
//      就位（<DSH_HOME>/profiles/dshana，壳自己建并维护；层列表口径见 profile-bundles.ts）；boot 前把
//      已启用的官方按需 bundle 依赖对齐到当前 runtime 版本，并补 profile 插件的 peer 原生解析链接
//      （见 profile-align.ts / profile-peers.ts，失败只告警）；
//   6. 子进程内 boot DSH（locateDsh → appBoot.loadLayeredEnv → loadProfileDirectory →
//      profileBoot.runProfile；resolvedProfile = 自有 profile，patchFiles 传空数组——组合全在我们
//      那一层里，启动期不叠 overlay），webserver 监听配置中的 dshPort；
//   7. 真实监听成功（webServer 服务端口 === 期望端口 + HTTP 探测）才向 stdout 打印约定
//      readyMarker（独占一行、无前缀）——任何失败路径绝不打印 READY；
//   8. SIGTERM/SIGINT/父进程 disconnect → 优雅释放：先关 DSH fiber（含 webserver），再
//      hana.close()。顺序纪律：拿到流式 Response 后不能立刻 close()——hana.close() 只在退出前
//      调用；接活动流后需先结束/取消流再关闭。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { PROFILE_BUNDLES, migrateProfileBundles } from "./profile-bundles.ts";
import { alignProfileDependencies, loadOfficialBundleLists } from "./profile-align.ts";
import { ensureProfilePeerLinks } from "./profile-peers.ts";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { parseRuntimeConfig, UsageError } from "./options.ts";
import { startDshBridge } from "./bridge.ts";
import { checkCwd } from "./cwd-check.ts";
import { info, warn, err } from "./log.ts";
import { runtimeErrorState } from "@dshana/shared/runtime-error.ts";
// @hana/app-sdk 为 devDependencies（file:vendor/hana-app-sdk/hana-app-sdk.tgz，版本随宿主
// 0.946.2 App 契约）；connectAppRuntime 运行时实现经构建时静态内联进本 bundle（只
// 依赖 node:crypto，无运行时包解析——见 packages/app/src/rolldown.config.mts 的打包纪律注释）。升级 = 换 vendor
// 里的 sdk tgz + pnpm install + 重建。
import { connectAppRuntime } from "@hana/app-sdk";
import { startTaskBridge } from "./task-bridge.ts"; // DSH 事件 → Hana task 回投
import { startApprovalBridge } from "./approval-bridge.ts"; // DSH 审批 → Hana requestApproval / watch 对账
import { createTaskBindingIndex, publishTaskBindingIndex } from "@dshana/shared/task-binding.ts"; // 绑定事实源 = 宿主任务记录
import { PROVIDER_RELOAD_GLOBAL_KEY } from "./provider-hooks.ts"; // 目录重载钩子键（provider 插件装）
import { resolveInstallRoot, locateDsh } from "./locate.ts";

/** 退出码约定（App 主进程 managed-runtime.js classify 读 exitCode 归类；勿随意改）。 */
export const EXIT = {
  OK: 0,
  INTERNAL: 1,
  USAGE: 2,
  IPC_UNAVAILABLE: 3,
  DEPS: 4,
  SEED: 5,
  BOOT: 6,
  PORT: 7,
  DISCONNECT: 8,
};

/** 就绪等待上限（v1 PORT_READY_TIMEOUT_MS 同量级；boot 已完成后的监听/探测窗口）。 */
export const READY_TIMEOUT_MS = 60000;
/** 优雅释放时 ctx.fiber.dispose 的最长等待（超时强退；dsh 自身 shutdown 5s 兜底）。 */
const DISPOSE_TIMEOUT_MS = 4000;
/**
 * 自有 profile 名（目录落在 <DSH_HOME>/profiles/<这个名字>）。
 * 用 app 自己的名字，与上游 desktop 的 `profiles/desktop` 同一规矩。目录里已有别的文件时
 * `initProfile` 不覆盖：那份 `cordis.patch.yml`（用户层，DSH 设置面在写）照旧参与层序。
 */
const PROFILE_NAME = "dshana";
/** 取错误的可读文本。catch 到的值类型未知，字段访问一律经这里。 */
const errText = (e: unknown): string => ((e as any)?.message as string) || String(e);

/** 中继句柄（startDshBridge 的产物）。 */
type BridgeHandle = Awaited<ReturnType<typeof startDshBridge>>;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** webServer service 的实际监听端口读回（listen 显式端口后 service.port = 实际端口）。 */
function resolveSvcPort(svc) {
  try {
    if (svc && typeof svc.port === "number" && svc.port > 0) return svc.port;
    const srv = svc && (svc._server || (svc.server && svc.server._server));
    if (srv && typeof srv.address === "function") {
      const a = srv.address();
      if (a && typeof a === "object" && a.port) return a.port;
    }
  } catch {
    /* 读端口失败 */
  }
  return 0;
}

/** HTTP 探测：任意 HTTP 应答（2xx/3xx/4xx/5xx）即视为「有服务在监听」；连接错误返回 false。 */
function probeHttp(port, timeoutMs) {
  return new Promise((resolveProbe) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: "/", timeout: timeoutMs, headers: { connection: "close" } },
      (res) => {
        res.resume();
        resolveProbe(true);
      },
    );
    req.on("timeout", () => {
      try { req.destroy(); } catch { /* 已断 */ }
      resolveProbe(false);
    });
    req.on("error", () => resolveProbe(false));
  });
}

/**
 * 等 webServer 真实就绪：① DSH 侧 webServer 服务声称绑定了期望端口（防「别的进程占
 * 端口、探测撞到别人」的虚假 READY——若 DSH bind 失败，其服务端口不会等于期望值）；
 * ② 对 127.0.0.1:<port>/ 的 HTTP 探测成功。任一不满足即继续等至超时抛错。
 *
 * `expectedPort === 0` 表示交给系统选号（DSH webserver 的 `port: 0` 语义）：此时不比对
 * 具体号，只要求 `webServer.port` 报出非零值且能应答，并把**实际号**返回。
 * @returns 实际监听端口（自选号时就是系统给的号）。
 */
async function waitWebReady({ ctx, expectedPort, log }) {
  const autoPort = expectedPort === 0;
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let lastPort = 0;
  for (;;) {
    let port = 0;
    try {
      const svc = typeof ctx.get === "function" ? ctx.get("webServer") : null;
      if (svc) port = resolveSvcPort(svc);
    } catch {
      /* 服务未暴露：继续等 */
    }
    lastPort = port;
    const matched = autoPort ? port > 0 : port === expectedPort;
    if (matched && (await probeHttp(port, 1200))) return port;
    if (Date.now() >= deadline) {
      throw new Error(
        `DSH webserver 未在期望端口 ${autoPort ? "（系统分配）" : expectedPort} 就绪（webServer 服务端口=${lastPort || "未暴露"}，HTTP 探测失败）。完整运行日志见宿主 runtime 日志。`,
      );
    }
    await sleep(250);
  }
}

/**
 * 有序释放：ctx.fiber.dispose（关 webserver/loader/插件树）→ hana.close()。幂等。
 * 不 await 超过 DISPOSE_TIMEOUT_MS（dsh profile-boot 的 shutdown 控制器还有 5s force
 * exit 兜底，见 locate/profile-boot 注释）。
 */
function makeShutdown(state, exitCodeLog) {
  let done = false;
  return async function shutdown(reason, code) {
    if (done) return;
    done = true;
    info(`shutdown：${reason}（exit ${code}）`);
    const ctx = state.ctx;
    const hana = state.hana;
    // 先停任务桥与审批桥（退订 ctx 事件，防关闭中再触发回投/流消费）再 dispose；
    // 最后撤掉绑定索引的 globalThis 暴露（provider 若仍在跑会得到 BINDING_UNAVAILABLE）。
    for (const key of ["stopBridge", "stopApproval", "stopBindings"]) {
      const fn = state[key];
      if (typeof fn === "function") {
        try {
          fn();
        } catch (e) {
          warn(key + " 退订异常（继续退出）：" + errText(e));
        }
        state[key] = null;
      }
    }
    // 中继关闭（异步；释放监听与在途连接）
    if (state.bridge && typeof state.bridge.close === "function") {
      try {
        await state.bridge.close();
      } catch (e) {
        warn("中继关闭异常（继续退出）：" + errText(e));
      }
      state.bridge = null;
    }
    try {
      // @dshana/dsh-provider 等子插件经该句柄取 hana client（见本文件上方子插件钩子说明）
      if (globalThis.__dshanaHana === hana) globalThis.__dshanaHana = null;
    } catch { /* 忽略 */ }
    try {
      if (ctx && ctx.fiber && typeof ctx.fiber.dispose === "function") {
        await Promise.race([
          Promise.resolve().then(() => ctx.fiber.dispose()),
          sleep(DISPOSE_TIMEOUT_MS),
        ]);
      }
    } catch (e) {
      warn("ctx dispose 异常（继续退出）：" + errText(e));
    }
    // 流纪律：拿到流式 Response 后不能立刻 close。本步不消费宿主流；
    // 接入模型/任务流后，此处必须先结束/取消活动流再 close。
    try {
      if (hana && typeof hana.close === "function") hana.close();
    } catch {
      /* close 幂等 */
    }
    state.hana = null;
    state.ctx = null;
    process.exit(code);
  };
}

/**
 * 产物在位检查（fail-closed）：三个 @dshana/dsh-* 子插件与组合层包（@dshana/dsh-app）都得在。
 * 缺了就在这里报清楚，而不是等 DSH 自己把「bundle/插件找不到」抛上来。
 * @returns 缺失项（空数组 = 齐备）。
 */
function missingArtifacts(depsRoot: string): string[] {
  const missing: string[] = [];
  for (const name of ["dsh-provider", "dsh-session", "dsh-theme"]) {
    const dir = join(depsRoot, "@dshana", name);
    if (!existsSync(join(dir, "index.js"))) missing.push(dir);
  }
  const bundle = join(depsRoot, "@dshana", "dsh-app");
  if (!existsSync(join(bundle, "lib", "index.js"))) missing.push(bundle);
  return missing;
}

/**
 * 自有 profile 的就位（对齐上游 desktop：壳自己建并维护那本目录，再把它交给 runProfile）。
 *
 * 目录落在 <DSH_HOME>/profiles/<名>。**init-and-forget**：`initProfile` 只在建目录那一刻写初始
 * 层列（它不覆盖已存在的文件），之后的 `dsh.profile.bundles` 归用户与插件管理面。唯一的例外是
 * 退役元组（早期版本钉过 `[dsh-base, dsh-web-app]`）——清单精确等于它时迁到当前初始层列，
 * 见 profile-bundles.ts。
 * @returns profile 目录绝对路径
 */
function ensureOwnProfile(appBoot, dshHome: string): string {
  const dir = appBoot.resolveProfileDir(PROFILE_NAME, dshHome);
  appBoot.initProfile(dir, PROFILE_BUNDLES);
  // profile 初始化用 initProfile，并就地清链接投影：.dsh-module-fallback 会把包投到 profile 的
  // node_modules，悬空链接会挡住安装树的真包，故 removeLinkProjections 必须跟着 initProfile。
  appBoot.removeLinkProjections(dir);
  const manifest = appBoot.readProfileManifest("dsh", dir);
  const current = manifest?.dsh?.profile?.bundles;
  const migrated = migrateProfileBundles(current);
  if (migrated !== undefined) {
    appBoot.writeProfileManifest(dir, {
      ...manifest,
      dsh: { ...manifest?.dsh, profile: { ...manifest?.dsh?.profile, bundles: migrated } },
    });
    info(`profile 层列表迁移（退役元组）：${(current as string[]).join(" → ")} → ${migrated.join(" → ")}`);
  }
  return dir;
}

/**
 * boot 前对齐自有 profile 的官方按需 bundle 依赖版本（见 profile-align.ts）。
 *
 * 不抛出：读不到运行时版本、读不到官方名单、pnpm 缺失、超时或安装被拒都只告警，随后照常
 * loadProfileDirectory / boot（旧 pin 的不兼容 bundle 由上游按原行为跳过）。
 */
async function alignOwnProfileDependencies({ located, profileDir, installAnchor, dshHome }) {
  try {
    const runtimeVersion = typeof located.appBoot.getDshRuntimeVersion === "function"
      ? located.appBoot.getDshRuntimeVersion()
      : located.version;
    if (typeof runtimeVersion !== "string" || runtimeVersion === "") {
      warn("profile-align", "跳过依赖对齐：读不到当前运行时版本");
      return;
    }
    const { officialOnDemand, retired } = await loadOfficialBundleLists(installAnchor);
    await alignProfileDependencies({
      profileDir,
      installAnchor,
      runtimeVersion,
      officialOnDemand,
      retired,
      profileName: PROFILE_NAME,
      cwd: process.cwd(),
      home: dshHome,
      log: { info: (m) => info("profile-align", m), warn: (m) => warn("profile-align", m) },
    });
  } catch (e) {
    warn("profile-align", "依赖对齐失败（按原样启动）：" + errText(e));
  }
}

/**
 * 为 profile 已装依赖补 peer 的原生解析链接（见 profile-peers.ts）。不抛出。
 */
function ensureOwnProfilePeerLinks({ profileDir, installAnchor }) {
  try {
    ensureProfilePeerLinks({
      profileDir,
      installAnchor,
      log: { info: (m) => info("profile-peers", m), warn: (m) => warn("profile-peers", m) },
    });
  } catch (e) {
    warn("profile-peers", "peer 链接失败（按原样启动）：" + errText(e));
  }
}

/**
 * 预检模式：只验证「依赖就位 → 定位 DSH → 产物在位」能否在目标 DSH_HOME 上
 * 成立，不连宿主 IPC、不 boot DSH、不起中继，也不往目标 home 写任何东西（profile 由正式启动时
 * 的 ensureOwnProfile 建，预检不碰）。结果写 resultPath（{ok:true} 或 {ok:false,error}，0600）后立即退出。
 * 退出码对齐 classify：0 = 预检通过；4 = deps/locate；5 = 产物缺失。
 */
async function runPreflight({ opts, dataDir, dshHome, depsRoot }): Promise<never> {
  const write = (payload) => writeFileSync(opts.resultPath, JSON.stringify(payload), { mode: 0o600 });
  try {
    process.env.DSH_HOME = dshHome;
    process.env.DSHANA_HOME = dataDir;
    info(`预检开始：dshHome=${dshHome} depsRoot=${depsRoot}`);
    await locateDsh({ depsRoot, log: (s) => info("locate", s) });
    const missing = missingArtifacts(depsRoot);
    if (missing.length > 0) {
      err("preflight", "产物不在位：" + missing.join("、"));
      write({ ok: false, error: `目标环境缺产物（先跑 pnpm run build 再打包）：${missing.join("、")}` });
      process.exit(EXIT.SEED);
    }
    info("预检通过（deps + locate + 产物在位；未写目标 home）");
    write({ ok: true, dshHome });
    process.exit(EXIT.OK);
  } catch (e) {
    const text = errText(e);
    err("preflight", "预检失败：" + text);
    try {
      write({ ok: false, error: text });
    } catch (writeErr) {
      err("preflight", "结果文件写入失败（由父侧超时兜底）：" + errText(writeErr));
    }
    process.exit(EXIT.DEPS);
  }
}

/**
 * 主流程（导出便于宿主/测试以不同 argv 调用；正常由 bundle 顶部执行）。
 * @returns 退出码（成功就绪后由信号/断连驱动退出，本函数返回 EXIT.OK）
 */
export async function main(argv: string[]): Promise<number> {
  let opts;
  try {
    opts = parseRuntimeConfig(argv, (p) => readFileSync(p, "utf8"));
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(e.message + "\n");
      return EXIT.USAGE;
    }
    throw e;
  }
  /**
   * 致命路径统一出口：先把结构化失败报告写到 opts.fatalPath（App 据此把真实成因呈现给
   * 用户，而不是只报退出码（含嵌套 AggregateError 的每一层）），再由各分支继续 err/退出。
   * 报告写失败不影响退出。
   */
  const reportFatal = (kind, error) => {
    if (!opts.fatalPath) return;
    try {
      const message = runtimeErrorState(error).message || String(error);
      const causes = error instanceof AggregateError ? error.errors.map((e) => runtimeErrorState(e).message) : [];
      writeFileSync(opts.fatalPath, JSON.stringify({ ok: false, kind, message, causes, at: new Date().toISOString() }), { mode: 0o600 });
    } catch (e) {
      warn("fatal-report", "写失败报告失败（忽略）：" + errText(e));
    }
  };
  info(opts.preflight
    ? `dsh 启动（preflight 预检）：dshHome=${opts.dshHome} dataDir=${opts.dataDir}`
    : `dsh 启动（managed node runtime entry）：dshPort=${opts.dshPort} bridgePort=${opts.bridgePort} dataDir=${opts.dataDir}`);

  const entryFile = fileURLToPath(import.meta.url);
  let installRoot;
  try {
    installRoot = resolveInstallRoot(entryFile);
  } catch (e) {
    err("install-root", errText(e));
    reportFatal("install-root", e);
    return EXIT.INTERNAL;
  }
  const dataDir = resolve(opts.dataDir);
  // 依赖根默认指向 App 安装目录（随包物化的 node_modules）；--deps-root 可覆盖（调试）。
  // @dshana 插件、组合层包与 @deepseek-ai/* 同锚点住在这里（运行时解析模式从安装树算解析代，
  // 不建链接）。
  const depsRoot = resolve(opts.depsRoot || join(installRoot, "node_modules"));
  const dshHome = opts.dshHome ? resolve(opts.dshHome) : join(dataDir, ".dsh");
  // ---- 0) 预检模式：不连宿主 IPC、不起服务，只验证目标环境可用性 ----
  if (opts.preflight) {
    return await runPreflight({ opts, dataDir, dshHome, depsRoot });
  }
  const state: {
    hana: any;
    ctx: any;
    stopBridge: (() => void) | null;
    stopApproval: (() => void) | null;
    stopBindings: (() => void) | null;
    bridge: BridgeHandle | null;
  } = { hana: null, ctx: null, stopBridge: null, stopApproval: null, stopBindings: null, bridge: null };
  const shutdown = makeShutdown(state, info);

  // ---- 1) 宿主 IPC（先于一切：非受管运行时立刻给出可操作报错，不输出 READY）----
  let hana: ReturnType<typeof connectAppRuntime> | null = null;
  try {
    hana = connectAppRuntime();
  } catch (e) {
    err(
      "ipc",
      "connectAppRuntime() 失败：" + errText(e) +
      "。本入口只能由 Hana ctx.runtime.start({ runtime: \"node\" }) 启动——宿主在启动该" +
      " Node 进程时经父进程 IPC fd 注入受管通道。直接 node 运行无父 IPC，无法" +
      " 连接宿主 tasks/models/network，退出。",
    );
    reportFatal("ipc", e);
    return EXIT.IPC_UNAVAILABLE;
  }
  state.hana = hana;
  // 受管子进程内子插件经该句柄调用宿主
  // tasks/models/network（connectAppRuntime 的 client 对象；与插件同进程，globalThis
  // 共享——provider adapter 重建见 packages/dsh/provider/index.ts v2）。关闭顺序：
  // 先停 task-bridge/流，再 ctx dispose，最后 hana.close()（流纪律）。
  try {
    globalThis.__dshanaHana = hana;
  } catch { /* 忽略 */ }
  // 父进程退出（宿主 stop/卸载）：有序释放后退出
  process.on("disconnect", () => {
    void shutdown("parent-disconnect", EXIT.DISCONNECT);
  });
  // 信号（宿主 stop 语义）：SIGTERM 正常停（0）、SIGINT 用户中断（130）
  process.on("SIGTERM", () => void shutdown("SIGTERM", 0));
  process.on("SIGINT", () => void shutdown("SIGINT", 130));
  info("宿主 IPC 已连接（connectAppRuntime 已就绪）");

  // ---- 2) 进程级 env（自有受管进程内设置，不改宿主进程环境）----
  // DSH_HOME 已在上方定下（当前数据源 / 旧行为回落）。
  mkdirSync(dshHome, { recursive: true });
  process.env.DSH_HOME = dshHome;
  process.env.DSHANA_HOME = dataDir;
  if (!process.env.DSHANA_BUS_SECRET) process.env.DSHANA_BUS_SECRET = randomUUID();
  info(`env：DSH_HOME=${dshHome} DSHANA_HOME=${dataDir}`);

  // ---- 3) 依赖就位（自包含打包：依赖随包在 <installRoot>/node_modules，无运行时安装）----
  info(`依赖区：${depsRoot}（随包物化，无 ensure）`);

  // ---- 4) 定位 DSH + 产物在位检查 ----
  // profile 归我们：自有目录 + 钉住的层列（见 ensureOwnProfile），boot 前就位再交给 runProfile。
  let located;
  try {
    located = await locateDsh({ depsRoot, log: (s) => info("locate", s) });
  } catch (e) {
    err("locate", errText(e));
    err("exit", "exit=" + EXIT.DEPS + " kind=locate");
    reportFatal("deps", e);
    return EXIT.DEPS;
  }
  const missing = missingArtifacts(depsRoot);
  if (missing.length > 0) {
    err("artifacts", "产物不在位（先跑 pnpm run build 再打包/运行）：" + missing.join("、"));
    err("exit", "exit=" + EXIT.SEED + " kind=artifacts-missing");
    reportFatal("seed", new Error("产物不在位：" + missing.join("、")));
    return EXIT.SEED;
  }

  // ---- 5) 子进程内 boot DSH（自有 profile：层列钉住 = base → 我们的组合层；显式端口）----
  const environment = located.appBoot.loadLayeredEnv("dsh");
  const installAnchor = join(depsRoot, "@deepseek-ai", "dsh", "package.json");
  let profile;
  let profileDir;
  try {
    profileDir = ensureOwnProfile(located.appBoot, dshHome);
    await alignOwnProfileDependencies({ located, profileDir, installAnchor, dshHome });
    ensureOwnProfilePeerLinks({ profileDir, installAnchor });
    profile = located.appBoot.loadProfileDirectory("dsh", profileDir, installAnchor);
  } catch (e) {
    err("profile", "自有 profile 准备失败：" + errText(e));
    err("exit", "exit=" + EXIT.SEED + " kind=profile");
    reportFatal("profile", e);
    return EXIT.SEED;
  }
  // 层被 skip 不 fail-closed：官方两层缺一层时 webserver 就起不来，下面的就绪门会拦住。
  for (const skipped of profile.skippedBundles ?? []) {
    warn("profile", `bundle 被跳过：${skipped.packageName}（${skipped.reason}）`);
  }
  info(`runProfile({ profile: ${PROFILE_NAME}, bundles: [${PROFILE_BUNDLES.join(", ")}], port: ${opts.dshPort} }) …`);
  let boot;
  try {
    boot = await located.profileBoot.runProfile({
      environment,
      profile: PROFILE_NAME,
      resolvedProfile: { profile, installAnchor },
      // 空数组而不是缺字段：上游 composeProfile 对 patchFiles 无默认值（直接 flatMap），
      // 本形态的组合全在层里，启动期不叠 overlay。
      patchFiles: [],
      args: ["--port", String(opts.dshPort), "--no-open"],
    });
  } catch (e) {
    const text = errText(e);
    const kind = /EADDRINUSE|address already in use/i.test(text) ? "port-busy" : "boot-failed";
    err("boot", `runProfile 失败（${kind}）：${text}`);
    err("exit", "exit=" + EXIT.PORT + " kind=" + kind);
    reportFatal(kind, e);
    return EXIT.PORT;
  }
  state.ctx = boot.ctx;
  info(`DSH boot 完成（ctx=${!!boot.ctx}，shutdown=${typeof boot.shutdown}）——等待 webserver 真实监听`);

  // ---- 6) 就绪门：webServer 服务端口 === 期望端口 且 HTTP 探测成功，才打 readyMarker ----
  // 期望端口为 0 时交给系统选号，实际号由下面接住（后面的凭据交换与中继上游都用它）。
  let dshPort = opts.dshPort;
  try {
    dshPort = await waitWebReady({ ctx: boot.ctx, expectedPort: opts.dshPort, log: info });
  } catch (e) {
    const text = errText(e);
    const kind = /未在期望端口/.test(text) ? "port-unreachable" : "boot-failed";
    err("ready", `就绪等待失败（${kind}）：${text}`);
    err("exit", "exit=" + EXIT.PORT + " kind=" + kind);
    reportFatal(kind, e);
    await shutdown("ready-failed", EXIT.PORT);
    return EXIT.PORT;
  }
  info(`webserver 已在 127.0.0.1:${dshPort} 真实监听——准备凭据交换与中继`);
  // ---- 7) 桥挂载：订阅 DSH 事件 → Hana task/审批。
  // 先于 readyMarker（App 等到 ready 后才提交 session.create/prompt，事件在 prompt 之后
  // 才发生——先挂订阅无遗漏窗口）。失败不阻断就绪（桥不可用时任务将无终态/审批回投，
  // 由 App 侧日志与超时暴露）。----
  // ---- 6.5) DSH 凭据交换 + 中继（本 App 唯一服务面）----
  // 官方 connection（BrowserAuth）生效后，宿主 runtime 代理会剥 cookie，App 页/App 主进程都
  // 无法直接携带 DSH 凭据。交换得到 DSH cookie 后由中继统一注入——注册给宿主的 service.port
  // 是中继端口，DSH 真实端口只在中继上游出现（对齐官方样例 hana-dsh 的 bootstrap.mjs）。
  const upstreamOrigin = "http://127.0.0.1:" + dshPort;
  let dshCookie = "";
  try {
    // 0.2.3 起 BrowserAuth 的 `authenticatedUrl` 归认证提供者（host-authentication-token），
    // connection 服务只剩准入注册表；入口 URL 改由 `webserver/entry-url` 事件收集。
    // ≤0.2.2 仍把它挂在 connection 上，保留作回退。
    const connection = typeof boot.ctx.get === "function" ? boot.ctx.get("connection") : null;
    let launch: string | undefined;
    if (connection !== null && typeof connection.authenticatedUrl === "function") {
      launch = connection.authenticatedUrl(upstreamOrigin);
    } else {
      const webServer = typeof boot.ctx.get === "function" ? boot.ctx.get("webServer") : null;
      if (webServer === null || webServer === undefined) throw new Error("DSH 未提供 webServer 服务，无法收集入口 URL");
      const entries: Array<{ label?: string; url: string; open?: boolean }> = [];
      boot.ctx.emit(webServer, "webserver/entry-url", `${upstreamOrigin}/`, entries);
      launch = entries.map((entry) => entry.url).find((url) => typeof url === "string" && url.length > 0);
    }
    if (launch === undefined) {
      throw new Error("DSH 未给出带凭据的入口 URL（webserver/entry-url 收集为空）——检查 host-authentication-token 行是否存在");
    }
    const exchange = await fetch(launch, { redirect: "manual" });
    const setCookie = typeof exchange.headers.getSetCookie === "function"
      ? exchange.headers.getSetCookie()[0]
      : exchange.headers.get("set-cookie");
    await exchange.body?.cancel().catch(() => {});
    if (!setCookie) throw new Error("DSH 浏览器凭据交换失败（未返回 Set-Cookie）");
    dshCookie = String(setCookie).split(";", 1)[0];
    info("DSH 凭据已交换（BrowserAuth cookie 就绪）");
  } catch (e) {
    err("auth", "DSH 凭据交换失败（中继无法通过 DSH 鉴权）：" + errText(e));
    err("exit", "exit=" + EXIT.PORT + " kind=auth-exchange");
    reportFatal("auth-exchange", e);
    await shutdown("auth-failed", EXIT.PORT);
    return EXIT.PORT;
  }
  // 绑定事实源 = 宿主任务记录的 metadata.dsh：两桥共用这一个索引（各自进程内短 TTL
  // 缓存，模型请求热路径不至于每请求往返宿主）。读取失败在各自读点显式处理（fail-closed）。
  const bindings = createTaskBindingIndex(hana.tasks);

  try {
    state.bridge = await startDshBridge({
      port: opts.bridgePort,
      bridgeKey: opts.bridgeKey,
      controlKey: opts.controlKey,
      upstreamOrigin,
      upstreamCookie: dshCookie,
      // 控制面：App 工具（controller.invoke）经宿主 ctx.runtime.fetch(runtimeId, "/_control") 到达
      // 这里，由本进程带 cookie 转发到 DSH /api（App 侧不直接摸 DSH HTTP，也不需 network 到中继）。
      // 参数 = 客户端信封本身（buildClientRequest 产物，含 rpcId/method/payload）。
      onControl: async (action, args) => {
        if (action === "cwd-check") {
          // App 侧（packages/session/src/session-run.ts）在 create 之前问一次：cwd 是给本进程及其子进程用的，
          // 判定必须出自看得见用户路径的这一侧（宿主半的 fs 只覆盖应用自己的目录）。
          const result = await checkCwd(args && args.cwd);
          const target = String((args && args.cwd) || "");
          if (result.ok) info("cwd-check：可用 " + target);
          else info("cwd-check：不可用 code=" + String(result.code) + "（" + String(result.message) + "）：" + target);
          return result;
        }
        if (action === "models-refresh") {
          // 宿主模型/提供商变更：App 侧（packages/models/src/model-sync.ts）订阅 app_event/models-changed 后
          // 打进来，让 provider 子插件重拉目录并按差异重注册路由。两个 bundle 同进程不能互相
          // import，约定键名见 lib/provider-hooks.ts；插件不在场（未激活/已退场）就是空操作。
          const g = globalThis as unknown as Record<string, unknown>;
          const reload = g[PROVIDER_RELOAD_GLOBAL_KEY];
          if (typeof reload !== "function") {
            info("models-refresh：provider 未装重载钩子（未激活），跳过");
            return { changed: false };
          }
          const changed = await (reload as () => Promise<boolean>)();
          info("models-refresh：changed=" + String(changed === true));
          return { changed: changed === true };
        }
        if (action !== "rpc") throw new Error("未知控制动作：" + String(action));
        const body = args && args.body;
        if (!body || typeof body !== "object" || typeof body.method !== "string") {
          throw new Error("rpc 控制动作需要客户端信封 body（{ type, rpcId, method, payload }）");
        }
        invalidateBindings(body.method);
        const res = await fetch(upstreamOrigin + "/api/" + body.method, {
          method: "POST",
          headers: { "content-type": "application/json", cookie: dshCookie },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error("DSH /api/" + body.method + " HTTP " + res.status + (text ? "：" + text.slice(0, 300) : ""));
        }
        return await res.json();
      },
      log: (s) => info("dshbridge", s),
    });
  } catch (e) {
    err("dshbridge", "中继启动失败：" + errText(e));
    err("exit", "exit=" + EXIT.PORT + " kind=bridge-bind");
    reportFatal("bridge-bind", e);
    await shutdown("bridge-failed", EXIT.PORT);
    return EXIT.PORT;
  }
  // 反向 session.cancel 经中继（带 bridgeKey），不走免鉴权的 DSH 端口。
  const serviceBaseUrl = "http://127.0.0.1:" + opts.bridgePort;
  // provider 是 cordis 子插件 bundle，与本 runtime bundle 同进程但不能互相 import：
  // 绑定索引经 globalThis 约定交付（键名见 lib/task-binding.ts），供模型请求的身份判定读取。
  state.stopBindings = publishTaskBindingIndex(bindings);
  // 写点之后失效缓存：App 在 session/prompt 之前回写 metadata.dsh（session/cancel 之前写取消标记），
  // 那两个 RPC 到达即代表宿主记录刚被改过——不吃 3s TTL 里的陈旧快照（陈旧 = 新绑定读不到，
  // provider 会误判成 App 身份）。schedule 类只读 RPC 不失效，避免无谓的宿主往返。
  const invalidateOn = new Set(["session/prompt", "session/cancel"]);
  const invalidateBindings = (method: unknown) => {
    if (!invalidateOn.has(String(method))) return;
    try { bindings.invalidate(); } catch { /* 忽略 */ }
  };
  try {
    state.stopBridge = startTaskBridge({
      ctx: boot.ctx,
      hana,
      bindings,
      serviceBaseUrl, // 宿主任务取消反向触发 → 本进程 DSH session.cancel（只本会话，经中继）
      bridgeKey: opts.bridgeKey,
      log: (s) => info("bridge", s),
    });
  } catch (e) {
    err("bridge", "task-bridge 挂载失败（任务终态将无回投）：" + errText(e));
  }
  try {
    state.stopApproval = startApprovalBridge({
      ctx: boot.ctx,
      hana,
      bindings,
      log: (s) => info("approval", s),
    });
  } catch (e) {
    err("approval", "approval-bridge 挂载失败（DSH 越界审批将 fail-closed）：" + errText(e));
  }
  process.stdout.write(opts.readyMarker + "\n");
  return EXIT.OK;
}

// ---- bundle 自执行：受管 runtime 进程加载即跑（宿主只等 stdout readyMarker / 进程退出）----
const rawArgv = process.argv.slice(2);
/**
 * 失败必须**真正结束进程**：宿主父进程的 IPC 通道会保持事件循环活着，只设 process.exitCode
 * 不会退出——宿主侧就一直停在 starting，App 侧只能等到超时（真实成因也随之后置）。
 * 断开 IPC 通道再 exit，宿主按退出码归类，失败报告（reportFatal）已落盘。
 * 成功就绪（OK）不走这里：进程由信号/断连驱动 shutdown() 退出。
 */
const exitWith = (code) => {
  try { process.disconnect?.(); } catch { /* 无 IPC 通道（如直接 node 运行） */ }
  process.exit(code);
};
main(rawArgv).then((code) => {
  if (code !== EXIT.OK) exitWith(code);
}).catch((e) => {
  // main 自身抛出的意外错误（未被上述分支拦住的）：同样走 stderr + 退出码，不让它静默。
  err("fatal", "未预期的致命错误：" + errText(e));
  err("exit", "exit=" + EXIT.INTERNAL + " kind=internal");
  exitWith(EXIT.INTERNAL);
});
