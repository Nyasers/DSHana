// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/tools/src/actions/reply.ts — dshana reply：往同一个 DSH 子代理续发消息
//
// 语义对齐 subagent_reply（用句柄续同一个实例）：task 必填；目标二选一——taskId 句柄
// （open/reply 返回，工具自己解析会话并校验归属）或 sessionId 凭证（显式 = 我要跨对话）。
// 同会话多次 queue 的 reply 由 App 侧串行化（packages/session/src/session-serialize.ts），按提交顺序排队；
// steer 不走那条队列（理由见下面的 mode 说明）。
//
// 两种投递方式（mode）：
//   · queue（缺省）＝ 排到当前那一轮之后，另起一轮 = 另起一个宿主任务（走 submitDshTask）；
//   · steer ＝ 插话：并进**正在跑**的那一轮的下一个步骤，不建任务、不进串行队列（走 submitDshSteer，
//     见 packages/session/src/session-run.ts）。没有任何东西在飞（运行时没说在跑、句柄那条任务也已终态）
//     就明确拒绝，不降级成 queue——那会悄悄换掉交付形状。
import { z } from "zod";
import { submitDshTask, submitDshSteer } from "@dshana/session/session-run.ts";
import { resolveTarget } from "../shared/target.ts";
import { sessionCard } from "../shared/card.ts";
import { timeout, reasoningEffort, provider, model, taskId, sessionId } from "../shared/fields.ts";
import type { ToolCtx } from "@dshana/shared/host.ts";
import type { ToolInputBase, ToolResult } from "../shared/types.ts";
import type { DshSteerLoc } from "@dshana/session/session-run.ts";

/** 投递方式：排队另起一轮 / 插进正在跑的那一轮。 */
export const MODE_QUEUE = "queue";
export const MODE_STEER = "steer";

/** reply 入参：task 必填；目标二选一（taskId 句柄 / sessionId 凭证，均在 ToolInputBase）。 */
export interface ReplyInput extends ToolInputBase {
  task: string;
  mode?: "queue" | "steer";
  timeout?: number;
  reasoningEffort?: string;
  provider?: string;
  model?: string;
}

/** 提交链注入面（仅单测用；线上为 undefined）。 */
export interface SubmitDeps {
  submitDshTask?: typeof submitDshTask;
  submitDshSteer?: typeof submitDshSteer;
}

export const command = "reply";
export const summary = "continue it";
export const readOnly = false;

export const fields = {
  task: z.string().describe("Message to send"),
  mode: z
    .enum([MODE_QUEUE, MODE_STEER])
    .optional()
    .describe(
      "queue (default) = a new turn under a new task; steer = join the turn that is running (accepts task/target only; no new task, no model change)",
    ),
  timeout,
  reasoningEffort,
  provider,
  model,
  taskId,
  sessionId,
};

export async function run(input: ReplyInput, ctx: ToolCtx, deps?: SubmitDeps): Promise<ToolResult> {
  const mode = String((input && input.mode) || "").trim() || MODE_QUEUE;
  if (mode === MODE_STEER) return runSteer(input, ctx, deps);

  // 目标解析：taskId 走句柄路径（反查 + 归属校验），sessionId 走凭证路径（原样使用）
  const target = await resolveTarget(input, ctx);
  const callToken = (input && input.context && input.context.callToken) || "";
  const submit = deps && typeof deps.submitDshTask === "function" ? deps.submitDshTask : submitDshTask;
  const { ready } = submit({
    action: "send",
    input: { ...input, sessionId: target.sessionId },
    callToken,
    log: ctx && ctx.log,
  });
  const loc = await ready;
  const sid = String(loc.sessionId || target.sessionId);
  const rpc = String(loc.rpcId || "");
  // 排队：任务已建、回执先回，提交在锁后面等。回执不能再说“任务在后台执行”——要告诉
  // 调用方它手上有哪个句柄、什么时候会真的跑起来、以及怎么把它拭掉。
  const queued = loc.status === "queued";
  const text = queued
    ? "已登记为排队（reply）：前面的提交还没跑完，这条消息先建成任务（taskId " + loc.taskId + "，sessionId " + sid + "，rpcId " + rpc +
      "），回执不等提交就返回——避免回调窗口把消息丢掉。前面的提交跑完后自动提交，结果仍按 " + loc.delivery +
      " 档投递回本会话；要看状态或结论用 dshana action=get（taskId " + loc.taskId + "），不想让它发了用 close（排队中被取消的在提交前作废）。"
    : "已向 DSH 子代理续发消息（reply）：taskId " + loc.taskId + "，sessionId " + sid + "，rpcId " + rpc +
      (loc.cwd ? "，cwd " + loc.cwd : "") +
      "。任务在后台执行，完成/失败按 " + loc.delivery + " 档投递回本会话（下一个输入点自动贴回，不必为等结果结束回合）；要看执行过程或最终结论用 dshana action=get（taskId " +
      loc.taskId + "）。";
  // 与 open 同一口径挂流内卡：卡面抬头是 DSHana，小标题行写动作，右边跟这段会话的跟踪态。
  return {
    content: [{ type: "text", text }],
    details: {
      dsh: {
        action: "reply",
        mode: MODE_QUEUE,
        sessionId: sid,
        rpcId: rpc,
        taskId: loc.taskId,
        status: queued ? "queued" : "running",
        delivery: loc.delivery,
        cwd: loc.cwd || undefined,
      },
      card: sessionCard({ action: "reply", sessionId: sid, taskId: loc.taskId, delivery: loc.delivery, cwd: loc.cwd }),
    },
  };
}

/**
 * steer 分支：把这条消息插进正在跑的那一轮。
 *
 * 回执不说"任务在后台执行"——它没有自己的任务。结果仍由那一轮原有的任务回投，所以回执把
 * 那个 taskId（句柄路径下已知）指出来，让调用方知道该用哪个句柄去 get。
 */
async function runSteer(input: ReplyInput, ctx: ToolCtx, deps?: SubmitDeps): Promise<ToolResult> {
  const target = await resolveTarget(input, ctx);
  const submit = deps && typeof deps.submitDshSteer === "function" ? deps.submitDshSteer : submitDshSteer;
  const loc: DshSteerLoc = await submit({
    input: { ...input, sessionId: target.sessionId },
    taskId: target.taskId || "",
    log: ctx && ctx.log,
  });
  const sid = String(loc.sessionId || target.sessionId);
  const rpc = String(loc.rpcId || "");
  const tid = target.taskId || "";
  const text =
    "已向 DSH 子代理插话（steer）：消息并进正在跑的那一轮（sessionId " + sid + "，rpcId " + rpc + "），本轮的下一个步骤就会看到它。" +
    "本次不新建任务，结果仍由那一轮自己的任务" + (tid ? "（taskId " + tid + "）" : "") + "按原档位投递回发起它的会话；" +
    "要看执行过程或最终结论用 dshana action=get" + (tid ? "（taskId " + tid + "）" : "（sessionId " + sid + "）") + "。" +
    "该轮被取消时，还没被消费的插话会随之丢弃。";
  return {
    content: [{ type: "text", text }],
    details: {
      dsh: {
        action: "reply",
        mode: MODE_STEER,
        sessionId: sid,
        rpcId: rpc,
        taskId: tid || undefined,
        status: "steered",
        cwd: loc.cwd || undefined,
      },
      // 卡还是那张会话卡：卡内状态字样按 act 取文案（插话 = act=steer）。没有自己的任务，
      // 所以 tid 只在那条运行中的轮次有句柄时带，delivery 不带（档位属于那一轮的任务）。
      card: sessionCard({ action: "steer", sessionId: sid, taskId: tid || null, cwd: loc.cwd }),
    },
  };
}
