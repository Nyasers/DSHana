// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/tools/src/actions/import.ts — dshana import：把官网导出的 deepseek_data-*.zip 送进受管 runtime
//
// 为什么不经浏览器：壳页到 DSH 的那条 relay 只支持不带请求体的请求（GET 与 WS 都行；带 body 的 POST
// 在 1 MB 就 502、146 MB 直接 404，宿主日志里 slow-request 记的是
// `POST /api/apps/:appId/routes/_runtime/:runtimeId/* → 404`）。所以由 App 进程读本地文件，经
// `ctx.runtime.fetch(runtimeId, …)` 让宿主代发到 DSH 的导入路由——这是内部通道，不经过浏览器
// relay，也就没有那条 body 限制。
//
// 落点与 get 一致：App 侧不直接访问 DSH HTTP，凭据只存在于 runtime 进程内（见 packages/runtime/
// src/controller.ts 的说明）。导入本身由 DSH 的 deepseek-chat-import 插件完成：它把压缩包写进
// stagingDirectory、按 chat_session_index.json 取最近的会话、逐个还原成工作区里的会话。
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import { ensureManagedRuntime, bridgeAccess } from "@dshana/runtime/managed-runtime.ts";
import { rpcViaControl } from "@dshana/runtime/controller.ts";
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

/** 导入路由（DSH 侧 deepseek-chat-import 注册的精确路由）。 */
const ARCHIVE_PATH = "/api/deepseek-chat-import/archive";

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

/** 取第一个工作区的 id（没传 workspaceId 时的回落）。 */
async function firstWorkspaceId(ctx: ToolCtx): Promise<string> {
  const value: any = await rpcViaControl(ctx, { method: "workspace/list", payload: {}, timeoutMs: 30000 });
  const items: any[] = value && Array.isArray(value.items) ? value.items : [];
  const id = items.map((it) => it && (it.id ?? it.workspaceId)).find((v) => typeof v === "string" && v.length > 0);
  if (typeof id !== "string") throw new Error("读不到工作区清单：请显式传 workspaceId");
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

/** 动作入口：读本地 zip → 经宿主代发到 DSH 导入路由 → 折出结果。 */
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
  if (!ctx || !ctx.runtime || typeof ctx.runtime.fetch !== "function") {
    const text = "宿主不支持 ctx.runtime.fetch（需要 Hana 0.944+），无法代发导入请求。";
    return { ok: false, error: text, content: [{ type: "text", text }] };
  }

  let workspaceId = (input as any).workspaceId ? String((input as any).workspaceId) : "";
  try {
    if (!workspaceId) workspaceId = await firstWorkspaceId(ctx);
  } catch (e) {
    const text = "解析目标工作区失败：" + ((e as any)?.message || e);
    return { ok: false, error: text, content: [{ type: "text", text }] };
  }

  const timeoutSec = Number((input as any).timeout);
  const timeoutMs = timeoutSec > 0 ? Math.round(timeoutSec * 1000) : 30 * 60 * 1000;
  const url = ARCHIVE_PATH + "?workspaceId=" + encodeURIComponent(workspaceId);

  let response: Response;
  try {
    response = await ctx.runtime.fetch(access.runtimeId, url, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: readFileSync(zipPath),
      timeoutMs,
    });
  } catch (e) {
    const text = "导入请求失败（" + basename(zipPath) + "，" + Math.round(size / 1048576) + " MB）：" +
      ((e as any)?.message || e);
    return { ok: false, error: text, content: [{ type: "text", text }] };
  }

  const text = await response.text().catch(() => "");
  const { outcome, progress } = parseAnswer(text);
  if (!response.ok && outcome === undefined) {
    const failure = "导入路由返回 HTTP " + response.status + "：" + (text.slice(0, 200) || "（空应答）");
    return { ok: false, error: failure, content: [{ type: "text", text: failure }] };
  }
  const summaryText = describe(outcome, progress);
  const ok = Boolean(outcome && outcome.ok === true);
  return {
    ok,
    ...(ok ? {} : { error: summaryText }),
    content: [{ type: "text", text: summaryText }],
    details: { zipPath, workspaceId, bytes: size, progress, outcome },
  };
}
