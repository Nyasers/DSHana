// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/tools/src/actions/close.ts — dshana close：取消这个子代理正在跑的任务
//
// 语义对齐 subagent_close 的「收工」，但只到「取消当前活动工作」为止：DSH 会话是持久的、
// 随时可 resume，没有实例槽位这回事，所以这里不假装释放实例。只停本工作，不影响共享
// runtime 上的其他会话。取消编排见 packages/session/src/cancel-chain.ts（写 cancel 标记 → DSH session.cancel
// → 终态结算放后台：等 DSH 真中止；超窗未确认就升级宿主 cancel）。
// **异步语义**：本动作只发请求就返回，不等确认窗口（15s 不进工具回调——占着回调等确认会
// 堵住宿主通道）；确认或升级的证据随后台任务通知（投递回本会话）与 App 日志落定。
import { requestCancel } from "@dshana/session/cancel-chain.ts";
import { createTaskBindingIndex, isTerminalTaskStatus } from "@dshana/shared/task-binding.ts";
import { isSessionTurnBusy } from "@dshana/session/session-serialize.ts";
import { resolveTarget } from "../shared/target.ts";
import { taskId, sessionId } from "../shared/fields.ts";
import type { ToolCtx } from "@dshana/shared/host.ts";
import type { ToolInputBase, ToolResult } from "../shared/types.ts";

export const command = "close";
export const summary = "cancel its running task";
export const readOnly = false;

export const fields = { taskId, sessionId };

export async function run(input: ToolInputBase, ctx: ToolCtx): Promise<ToolResult> {
  const target = await resolveTarget(input, ctx);
  const sessionId = target.sessionId;

  // 排队中的 reply：DSH 侧还没有它的轮次，所以没有可中止的东西——发 session.cancel 反而会停掉
  // **正在跑的那一轮**（那是别人的工作）。这里只写取消标记：轮到自己提交前会看到它，直接作废。
  if (target.queued && target.taskId) {
    // 已经作废的就不要再说“已标记取消”：那是已经落地的事实，谎称“刚标记”同样是在误导。
    if (isTerminalTaskStatus(target.taskStatus)) {
      const done =
        "这条 reply 已经是终态（taskId " + target.taskId + "，状态 " + target.taskStatus +
        "）：它一直在排队，从未提交，也就没有可取消的轮次了。";
      return {
        content: [{ type: "text", text: done }],
        details: { dsh: { action: "close", sessionId, taskId: target.taskId, status: "idle", reason: "user", queued: true, taskStatus: target.taskStatus } },
      };
    }
    const index = createTaskBindingIndex(ctx && ctx.tasks);
    await index.markCancel(target.taskId, "user", false);
    const text =
      "这条 reply 还在排队（taskId " + target.taskId + "）：已标记取消，轮到自己时不会再提交，任务会结算成 canceled。" +
      "DSH 侧没有可中止的轮次，所以没有发 session.cancel（发了会停掉正在跑的那一轮）。";
    return {
      content: [{ type: "text", text }],
      details: {
        dsh: {
          action: "close",
          sessionId,
          taskId: target.taskId,
          status: "cancelling",
          reason: "user",
          queued: true,
          dshAccepted: false,
        },
      },
    };
  }

  const out = await requestCancel({ sessionId, reason: "user", log: ctx && ctx.log });
  const sid = String(out.sessionId || sessionId);  let text;
  let status = "cancelling";
  if (out.status === "no-active-work") {
    status = "idle";
    text = "会话 " + sid.slice(0, 12) + "… 当前没有运行中的 DSH 任务（映射为空）；已发送幂等 session.cancel，无副作用";
  } else if (out.status === "already-requested") {
    // 标记已存在**且其 DSH 通知已被接受**：这是一次重复请求，不再重发。回执只陈述已发生的事实。
    text = "该会话的取消请求已发出并被 DSH 接受（reason=" + String(out.reason || "user") +
      "），本次不重复发送；宿主任务的终态随后台任务通知落定";
  } else if (out.status === "dsh-rpc-failed") {
    // RPC 未被接受：标记停在 rpcAccepted:false，结算与超窗升级照走（宿主 status 是唯一权威格）。
    status = "dsh-unreachable";
    text = "已请求取消（session " + sid.slice(0, 12) + "…），但 DSH 侧取消调用未被接受：" +
      String(out.dshError || "unknown") + "。任务已进入结算（超窗未获 DSH 确认时升级为宿主 cancel），终态以后台任务通知为准";
  } else {
    text = "已请求取消（session " + sid.slice(0, 12) +
      "…）：不等确认（窗口在后台走），终态随后台任务通知落定；若 DSH 超窗未停，宿主任务会被升级标记 canceled（App 日志有「升级宿主 cancel」）";
  }
  // 凭证路径歧义提示：这条会话还有提交在飞时，“close(sessionId)” 命中正在跑的那一轮，
  // 而排队中的 reply 只能用它的 taskId 撒（那条路径只写标记、不碰 DSH）。
  if (target.explicit && isSessionTurnBusy(sessionId)) {
    text += "（提示：这是按会话凭证发的，目标是该会话正在跑的那一轮；若想撒掉的是排队中的 reply，请用它的 taskId 调 close。）";
  }
  return {
    content: [{ type: "text", text }],
    details: {
      dsh: {
        action: "close",
        sessionId: sid,
        taskId: out.taskId || undefined,
        status,
        reason: out.reason || "user",
        dshAccepted: Boolean(out.dshAccepted),
      },
    },
  };
}
