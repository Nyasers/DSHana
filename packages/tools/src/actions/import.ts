// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/tools/src/actions/import.ts — dshana import：把官网导出的 deepseek_data-*.zip 送进受管 runtime
//
// 为什么不让宿主代传 body：宿主的两道门都过不去一个导出包——`/_control` 的控制面 body 上限
// 256 KB（packages/host/src/bridge.ts 的 CONTROL_BODY_MAX_BYTES），`ctx.network.fetch` 走 RPC、
// 一条消息上限 32 MiB（`App RPC message exceeds the 32 MiB limit`），而壳页那条 relay 更早就把
// 带 body 的 POST 拒了（1 MB 502、146 MB 404）。所以换一种交法：App 把压缩包拷进 DSH 的 staging
// 目录（`<DSH_HOME>/cache/deepseek-chat-import`，与组合层 cordis.patch.yml 里那条配置同一个位置），
// 再 POST 一个只含路径的 JSON 到 `/api/deepseek-chat-import/from-path`（overlay 新增的 route，见
// integrations/deepseek-chat-import）。DSH 自己 open 那个文件，字节一步不过网络。
//
// 落点与 get 一致：App 侧不直接访问 DSH HTTP，凭据只存在于 runtime 进程内（见 packages/runtime/
// src/controller.ts 的说明）。导入本身由 DSH 的 deepseek-chat-import 插件完成：它按
// chat_session_index.json 取最近的会话、逐个还原成工作区里的会话。
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import { ensureManagedRuntime, bridgeAccess } from "@dshana/runtime/managed-runtime.ts";
import { appDataDir } from "@dshana/runtime/app-runtime.ts";
import { PRIVATE_HOME_NAME } from "@dshana/runtime/data-source.ts";
import { timeout } from "../shared/fields.ts";
import type { ToolCtx } from "@dshana/shared/host.ts";
import type { ToolInputBase } from "../shared/types.ts";
import type { ToolResult } from "@dshana/session/tool-result.ts";

export const command = "import";
export const summary = "import a DeepSeek chat export ZIP into a workspace";
export const readOnly = false;

export const fields = {
  zipPath: z.string().describe("Absolute path to the deepseek_data-*.zip exported from chat.deepseek.com"),
  workspaceId: z.string().optional().describe("Target workspace id; omit to use the first workspace"),
  timeout,
};

/** 导入路由（overlay 在 DSH 侧注册：导入已经在 staging 目录里的压缩包）。 */
const FROM_PATH = "/api/deepseek-chat-import/from-path";

/** 导入状态路由（同一份 overlay：DSH 自己能汇报上一次现在的进度与结果）。 */
export const STATUS_PATH = "/api/deepseek-chat-import/status";

/** 一条 NDJSON 应答行。 */
type AnswerLine =
  | { type: "progress"; done: number; total: number }
  | { type: "export"; state: string }
  | { type: "download"; received: number; total: number | null }
  | { type: "outcome"; outcome: unknown };

/**
 * 解析 NDJSON 应答：只留最后一条 outcome 与最后一条 progress。
 * @param text - 应答全文（可能有进度行）。
 * @returns 末条 outcome（可能为 undefined）与末条进度。
 */
export function parseAnswer(text: string): { outcome: any; progress: { done: number; total: number } | null } {
  let outcome: any = undefined;
  let progress: { done: number; total: number } | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let parsed: AnswerLine;
    try { parsed = JSON.parse(line) as AnswerLine } catch { continue }
    if (parsed.type === "progress") progress = { done: parsed.done, total: parsed.total };
    else if (parsed.type === "outcome") outcome = parsed.outcome;
  }
  return { outcome, progress };
}

/**
 * 取第一个工作区的 id（没传 workspaceId 时的回落）。
 *
 * 上游的 workspace 只有流方法 `@Remote({ mode: 'stream' })`（packages/api/workspace-controller），
 * 一元 RPC 打不到它，所以这里读它的持久化表 `<DSH_HOME>/storages/workspace.json`：
 * `global.workspaceIds` 是注册顺序，第一个即首建工作区。结构变了就退回「请显式传 workspaceId」。
 * @param dshHome - 当前数据源的 DSH_HOME。
 * @returns 第一个工作区 id。
 */
export function firstWorkspaceId(dshHome: string): string {
  const file = join(dshHome, "storages", "workspace.json");
  let parsed: any;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error("读不到工作区清单（" + file + "）：请显式传 workspaceId");
  }
  const ids: unknown = parsed?.global?.workspaceIds;
  const id = Array.isArray(ids) ? ids.find((v) => typeof v === "string" && v.length > 0) : undefined;
  if (typeof id !== "string") throw new Error("工作区清单里没有 id：请显式传 workspaceId");
  return id;
}

/** 把导入结果折成一句给模型看的话。 */
function describe(outcome: any, progress: { done: number; total: number } | null): string {
  if (!outcome || typeof outcome !== "object") return "导入没有返回结果行（应答被截断？）";
  if (outcome.ok === true) {
    const value = outcome.value ?? {};
    const imported = value.imported ?? progress?.done ?? 0;
    const skipped = Array.isArray(value.skipped) ? value.skipped.length : 0;
    const tooOld = value.tooOld ?? 0;
    return "导入完成：" + imported + " 个会话" + (skipped ? "，" + skipped + " 个跳过" : "") +
      (tooOld ? "，" + tooOld + " 个超出上限" : "");
  }
  const error = outcome.error ?? {};
  return "导入失败：" + String(error.reason ?? "unknown") + (error.message ? "（" + error.message + "）" : "");
}

/** 后台导入的状态文件（App 数据目录下，import-status 读它）。 */
export const STATUS_FILE = ".import-status.json";

/** 一次导入的状态快照。 */
export interface ImportStatus {
  /** 开始时间（ISO）。 */
  readonly at: string;
  /** `running` 未出结果；`ok` 与 `failed` 是终态。 */
  readonly state: "running" | "ok" | "failed";
  /** 一句话结果（与工具返回值同一口径）。 */
  readonly text: string;
  readonly zipPath: string;
  readonly workspaceId: string;
  readonly bytes: number;
  /** 最后一条 progress 行（导入器每写一个会话报一次）。 */
  readonly progress?: { done: number; total: number } | null;
}

/** 写状态文件（失败不抛：它只服务于回查）。 */
function writeStatus(dataDir: string, status: ImportStatus): void {
  try {
    writeFileSync(join(dataDir, STATUS_FILE), JSON.stringify(status, null, 2), "utf8");
  } catch { /* 状态文件写不进去时，工具返回值与日志仍是凭据 */ }
}

/** 读上一次导入的状态（没跑过返回 null）。 */
export function readStatus(dataDir: string): ImportStatus | null {
  try {
    return JSON.parse(readFileSync(join(dataDir, STATUS_FILE), "utf8")) as ImportStatus;
  } catch {
    return null;
  }
}

/** 暂存目录（与组合层 cordis.patch.yml 里 deepseek-chat-import 的 stagingDirectory 同一个）。 */
export function stagingDir(dataDir: string): string {
  return join(dataDir, PRIVATE_HOME_NAME, "cache", "deepseek-chat-import");
}

/**
 * 把一份压缩包送进 DSH：异步拷到 staging，再 POST 只含路径的 JSON 给 `from-path` 路由。
 *
 * DSH 收到就回 202，导入在它自己的进程里跑完，不随这条请求的生灭。调用方决定结果写哪里：
 * 工具写 `.import-status.json`，App 的 HTTP 路由直接把应答转给页面。
 * @param ctx - 工具或路由上下文（要 `ctx.network.fetch`）。
 * @param input.zipPath - 源压缩包（App 可读的绝对路径）。
 * @param input.workspaceId - 目标工作区 id。
 * @param input.timeoutMs - 单次请求超时。
 * @returns `status` 是 DSH 的 HTTP 状态（202 表示已接单），`text` 是一句话结果。
 */
export async function submitStaged(
  ctx: any,
  input: { zipPath: string; workspaceId: string; timeoutMs: number },
): Promise<{ ok: boolean; accepted: boolean; status: number; text: string }> {
  const access = bridgeAccess();
  if (!access || !access.runtimeId) return { ok: false, accepted: false, status: 0, text: "受管 runtime 未就绪：先启动 dshana 再导入。" };
  if (!ctx || !ctx.network || typeof ctx.network.fetch !== "function") {
    return { ok: false, accepted: false, status: 0, text: "宿主没有提供 ctx.network.fetch：无法经受控网络触发导入。" };
  }
  const dataDir = appDataDir();
  if (!dataDir) return { ok: false, accepted: false, status: 0, text: "取不到 App 数据目录：无法准备导入用的暂存位置。" };

  const staging = stagingDir(dataDir);
  const staged = join(staging, "import-" + Date.now().toString(36) + "-" + Math.random().toString(16).slice(2, 10) + ".zip");
  try {
    await mkdir(staging, { recursive: true });
    await copyFile(input.zipPath, staged);
  } catch (e) {
    return { ok: false, accepted: false, status: 0, text: "无法把压缩包暂存到 " + staging + "：" + ((e as any)?.message || e) };
  }

  try {
    // 走 ctx.network.fetch 而不是裸 fetch：App 进程开了 permission model，裸 fetch 与 node:http 都在
    // 连接层被拒（ERR_ACCESS_DENIED），只有宿主这道门能用；host 与 method 已在 manifest.network 声明。
    const response = await ctx.network.fetch(access.base + FROM_PATH, {
      method: "POST",
      headers: { ...(access.headers as Record<string, string>), "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: input.workspaceId, path: staged }),
      timeoutMs: input.timeoutMs,
    } as any);
    const body = await response.text().catch(() => "");
    if (response.status === 202) {
      return { ok: true, accepted: true, status: 202, text: "导入已交给 DSH，正在写会话。" };
    }
    const { outcome, progress } = parseAnswer(body);
    return { ok: false, accepted: false, status: response.status, text: describe(outcome, progress) };
  } catch (e) {
    const cause = (e as any)?.cause?.message;
    return {
      ok: false,
      accepted: false,
      status: 0,
      text: "导入请求失败（" + basename(input.zipPath) + "）：" + ((e as any)?.message || e) + (cause ? "（" + cause + "）" : ""),
    };
  }
}

/** 动作入口：拷包进 staging → POST 路径给 DSH → 折出结果。 */
export async function run(input: ToolInputBase, ctx: ToolCtx): Promise<ToolResult> {
  const zipPath = String((input as any).zipPath || "");
  if (!zipPath) {
    const text = "缺 zipPath：给官网导出的 deepseek_data-*.zip 的绝对路径。";
    return { ok: false, error: text, content: [{ type: "text", text }] };
  }
  let size: number;
  try {
    const st = statSync(zipPath);
    if (!st.isFile()) throw new Error("不是文件");
    size = st.size;
  } catch (e) {
    const text = "读不到压缩包 " + zipPath + "：" + ((e as any)?.message || e);
    return { ok: false, error: text, content: [{ type: "text", text }] };
  }

  await ensureManagedRuntime();
  const access = bridgeAccess();
  if (!access || !access.runtimeId) {
    const text = "受管 runtime 未就绪：先启动 dshana 再导入。";
    return { ok: false, error: text, content: [{ type: "text", text }] };
  }

  const dataDir = appDataDir();
  if (!dataDir) {
    const text = "取不到 App 数据目录：无法准备导入用的暂存位置。";
    return { ok: false, error: text, content: [{ type: "text", text }] };
  }

  let workspaceId = (input as any).workspaceId ? String((input as any).workspaceId) : "";
  try {
    if (!workspaceId) workspaceId = firstWorkspaceId(join(dataDir, PRIVATE_HOME_NAME));
  } catch (e) {
    const text = "解析目标工作区失败：" + ((e as any)?.message || e);
    return { ok: false, error: text, content: [{ type: "text", text }] };
  }

  const timeoutSec = Number((input as any).timeout);
  const timeoutMs = timeoutSec > 0 ? Math.round(timeoutSec * 1000) : 30 * 60 * 1000;

  // 暂存位置与组合层 cordis.patch.yml 里 deepseek-chat-import 的 stagingDirectory 同一个：
  // DSH 只接受该目录内的路径（overlay 的 openStaged 会校验），这里写入的文件由它读完后删除。
  const started: ImportStatus = { at: new Date().toISOString(), state: "running", text: "导入已开始。", zipPath, workspaceId, bytes: size, progress: null };
  writeStatus(dataDir, started);

  // 宿主工具通道 30 秒就掐（RPC callback.tools.execute timed out after 30000ms），而拷一个 146 MB 的包
  // （杀软扫描写入）加解索引与写上千个会话要几分钟，所以这里全不等：拷贝与请求都在后台跑完，
  // 结果落进状态文件。
  void (async () => {
    const result = await submitStaged(ctx, { zipPath, workspaceId, timeoutMs });
    writeStatus(dataDir, {
      ...started,
      state: result.ok ? "running" : "failed",
      text: result.text,
    });
  })();

  const summaryText = "导入已开始：" + basename(zipPath) + "（" + Math.round(size / 1048576) + " MB）→ 工作区 " +
    workspaceId + "。导出包大时要几分钟，结果用 action=import-status 回查。";
  return {
    ok: true,
    content: [{ type: "text", text: summaryText }],
    details: { zipPath, workspaceId, bytes: size, background: true },
  };
}
