// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/tools/src/actions/import-status.ts — dshana import-status：回看上一次导入的结果
//
// 为什么要它：导入本身在 import 动作里是后台跑的（宿主工具通道 30 秒就掐，而 146 MB 的导出包
// 解索引 + 写上千个会话要几分钟），结果留在 DSH 里。所以顺序是：
//   · 先问 DSH 的 `/api/deepseek-chat-import/status`（overlay 注册的那条 route）——它记着当前进度
//     与终态，导入在自己进程里跑，不受任何请求生灭影响；
//   · DSH 答不上（runtime 没起、route 没注册）时退回 App 数据目录里的 `.import-status.json`。
import { appDataDir } from "@dshana/runtime/app-runtime.ts";
import { bridgeAccess, ensureManagedRuntime } from "@dshana/runtime/managed-runtime.ts";
import { STATUS_PATH, readStatus } from "./import.ts";
import type { ToolCtx } from "@dshana/shared/host.ts";
import type { ToolInputBase } from "../shared/types.ts";
import type { ToolResult } from "@dshana/session/tool-result.ts";

export const command = "import-status";
export const summary = "read the last import's state and result";
export const readOnly = true;

export const fields = {};

/** DSH 侧 status route 的应答形状（与 overlay 的 ImportRunState 同源）。 */
interface DshImportState {
  readonly state?: "idle" | "running" | "ok" | "failed";
  readonly at?: string;
  readonly text?: string;
  readonly progress?: { readonly done: number; readonly total: number } | null;
}

/**
 * 把一份状态折成一句话。
 * @param state - 状态快照。
 * @returns 给模型看的正文。
 */
function describeState(state: DshImportState): string {
  const done = state.progress ? "（" + state.progress.done + "/" + state.progress.total + "）" : "";
  if (state.state === "running") return "导入进行中" + done + "。" + (state.text ?? "");
  if (state.state === "ok") return (state.text ?? "导入完成") + done;
  if (state.state === "failed") return "导入失败：" + (state.text ?? "未知原因");
  return "还没有导入记录。";
}

/**
 * 动作入口：先问 DSH 的 status route，问不到再看本地状态文件。
 * @param input - 无字段。
 * @param ctx - 工具上下文（受控网络门）。
 * @returns 状态、结果与进度。
 */
export async function run(input: ToolInputBase, ctx: ToolCtx): Promise<ToolResult> {
  const dataDir = appDataDir();
  if (!dataDir) {
    const text = "取不到 App 数据目录：无法读取导入状态。";
    return { ok: false, error: text, content: [{ type: "text", text }] };
  }

  try {
    await ensureManagedRuntime();
    const access = bridgeAccess();
    if (access && ctx?.network && typeof ctx.network.fetch === "function") {
      const response = await ctx.network.fetch(access.base + STATUS_PATH, {
        method: "GET",
        headers: access.headers as Record<string, string>,
        timeoutMs: 15000,
      } as any);
      if (response.ok) {
        const state = (await response.json().catch(() => null)) as DshImportState | null;
        if (state && state.state && state.state !== "idle") {
          const text = describeState(state);
          return {
            ok: state.state !== "failed",
            ...(state.state === "failed" ? { error: text } : {}),
            content: [{ type: "text", text }],
            details: { ...state, running: state.state === "running", source: "dsh" },
          };
        }
      }
    }
  } catch { /* 回落本地状态文件（runtime 没起或 route 不可达） */ }

  const status = readStatus(dataDir);
  if (!status) {
    const text = "还没有导入记录。";
    return { ok: true, content: [{ type: "text", text }] };
  }
  const local: DshImportState = { state: status.state, at: status.at, text: status.text, progress: status.progress ?? null };
  const text = describeState(local);
  return {
    ok: status.state !== "failed",
    ...(status.state === "failed" ? { error: text } : {}),
    content: [{ type: "text", text }],
    details: { ...status, running: status.state === "running", source: "app" },
  };
}
