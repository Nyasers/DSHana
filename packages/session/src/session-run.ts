// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/session/src/session-run.ts — dshana open/reply 提交链（内部 action 词汇沿用 create/send）
//
// 职责：execute（工具执行，App 主进程）内完成：
//   ① ctx.tasks.create({ callToken, label, metadata }) —— callToken 只在这里消费，
//      不落盘、不落日志；
//   ② ensureManagedRuntime（未起则启动到 ready；单例，一个 runtime 服务多会话）；
//   ③ 经 loopback HTTP Unary RPC（同一信封协议，见 @dshana/shared/rpc-envelope.ts）把
//      session.create / prompt 提交给受管 runtime 内的 DSH web 服务（模型选择随这两个请求
//      一起下传，见集成 api-session-controller）；
//   ④ 把 DSH 坐标（metadata.dsh：action/cwd/sessionId/rpcId/timeoutSec/approvalTimeoutMs）
//      回写宿主任务记录（ctx.tasks.update）——绑定事实源就是这份记录，受管 runtime 的
//      task-bridge / approval-bridge（packages/host/src/*）与 provider 身份判定直接读它
//      （见 @dshana/shared/task-binding.ts），没有私有映射文件；
//   ⑤ 同 DSH session 串行化（packages/session/src/session-serialize.ts）：锁持有到任务终态，不同 session
//      互不干扰——否则同一 session 的两个任务会互相消费对方的终态事件。
//
// 提交是 fire-and-forget：submitDshTask 返回 { promise, ready }——ready 在 prompt 被 DSH
// 接受（{ accepted:true }）后 resolve 定位键，execute 随即返回；promise 在后台继续等到
// Hana task 终态（child task-bridge complete/fail 后，宿主投递到来源会话）并释放串行化锁。
// 本模块不把 DSH turn 的最终文本带回 execute——内容读取统一走 dshana action=get。
//
// 词汇映射：工具面动作是 open/reply（见 packages/tools/src/actions/open.ts、packages/tools/src/actions/reply.ts），本模块内部沿用
// create/send 描述「新建会话 / 续已有会话」这两个动作，映射在 packages/tools/src/actions/open.ts 与
// packages/tools/src/actions/reply.ts 的 submit 调用处完成。
//
// 插话（工具面 reply mode=steer）是另一条更短的路：submitDshSteer 不建宿主任务、不进
// 串行队列、不带模型选择，只做 session/list 判 running → session/prompt(mode:steer)。
// 理由与代价写在那个函数的注释里（一条：锁拿到终态才放，排队等锁就永远插不进正在跑的那一轮）。
//
// send 遇到同会话已有的提交时不再硬等（硬等会撞 30s 回调上限并把消息静默丢掉，实机验过）：
// 任务先建、回执先回（status=queued），prompt 在锁后面等，见 runQueuedSend。
import { isAbsolute } from "node:path";
import { appCtx, appDataDir } from "@dshana/runtime/app-runtime.ts";
import { ensureManagedRuntime, managedRuntimeState } from "@dshana/runtime/managed-runtime.ts";
import { nextRpcId } from "@dshana/shared/rpc-envelope.ts";
import { isValidSessionId, dshMetadataFor, isTerminalTaskStatus, taskBindingOf } from "@dshana/shared/task-binding.ts";
import { withSessionTurn, enterSessionTurn, isSessionTurnBusy } from "./session-serialize.ts";
import { callerPlanDeps, resolveCallerPlan } from "@dshana/models/caller-model.ts";
import { serviceBase } from "@dshana/runtime/service-base.ts";
import { rpcViaControl, invokeControl } from "@dshana/runtime/controller.ts";
import { resolveTaskTimeoutSec, resolveApprovalTimeoutMs, cancelSessionWork } from "./cancel-chain.ts";
import { readPresetRoster, findPreset, brokenReason, assertPresetInRoster, brokenPresetError } from "./preset-roster.ts";

/** 取错误的可读文本。catch 到的值类型未知，字段访问一律经这里。 */
const errText = (e: unknown): string => ((e as any)?.message as string) || String(e);

// ---- 归一/校验（纯函数面，便于单测）----

/**
 * 调用方会话的工作区目录（宿主随工具调用注入的 `context.workspace`）。
 *
 * 宿主从「这次调用所属会话」取 `{ cwd, folders }`：cwd 是该会话的工作目录，folders 是它挂在
 * 名下的目录列表。确认不了会话的入口收到 `{ cwd: null, folders: [] }`。这里只读 cwd——folders
 * 是「还可以从哪儿开工」的候选，不是默认值，用它替代会让模型以为自己在别的目录。
 *
 * 纯函数：脏形状（非字符串、空白串、context 缺失）一律当没有。
 */
export function readWorkspaceCwd(input: any): string {
  const cwd = input && input.context && input.context.workspace && input.context.workspace.cwd;
  return typeof cwd === "string" ? cwd.trim() : "";
}

export function normalizeCreateSend({ action, input }: { action?: unknown; input?: any } = {}) {
  const act = action === "send" ? "send" : action === "create" ? "create" : "";
  if (!act) throw new Error("session-run: action must be create / send");
  const taskText = String((input && input.task) || "").trim();
  if (!taskText) {
    throw new Error((act === "create" ? "open" : "reply") + " requires task (task description / message text)");
  }
  // cwd 只有 create 需要：显式给的最优先，没给就取调用会话的工作区目录（宿主注入的
  // context.workspace.cwd）。send 沿用会话记录里的 cwd，所以不吃这条回落——回落会让回执
  // 写出一个不会被任何请求使用的目录。
  const explicitCwd = String((input && input.cwd) || "").trim();
  const cwd = act === "create" ? explicitCwd || readWorkspaceCwd(input) : explicitCwd;
  const sessionId = String((input && input.sessionId) || "").trim();
  const label = String((input && input.label) || "").trim() || null;
  if (act === "create") {
    if (sessionId) throw new Error("open does not accept sessionId (it creates a new session; use reply to continue one)");
    if (!cwd) {
      throw new Error(
        "open has no cwd: pass cwd explicitly, or call from a session whose workspace has one (context.workspace.cwd was empty)",
      );
    }
  } else {
    if (!sessionId) throw new Error("reply is missing a target session (pass a taskId handle or a sessionId credential)");
    if (!isValidSessionId(sessionId)) throw new Error("malformed sessionId (expected session-<UUID>): " + sessionId);
  }
  // agent preset：只在 create 生效——DSH 把预设钉在会话上（resume 带不同的值会被拒为
  // agent-preset/conflict），会话开跑后还会彻底锁定。值原样透传（不识别别名：任何改写都会
  // 让一个真实存在的同名 preset 变得不可达），空值不传（DSH 默认）。
  const askedPreset = String((input && input.agentPreset) || "").trim();
  if (act !== "create" && askedPreset) {
    throw new Error("reply cannot change the preset (the preset is decided by open; DSH only allows switching before the session starts running)");
  }
  const preset = act === "create" ? askedPreset || null : null;
  // 推理强度/模型：只取工具显式值（档位词汇原样透传，可接受面归宿主、按模型 thinking levels 校验）；空值不传（DSH 默认处理）
  const effort = String((input && input.reasoningEffort) || "").trim() || null;
  const provider = String((input && input.provider) || "").trim() || null;
  const model = String((input && input.model) || "").trim() || null;
  return {
    action: act,
    taskText,
    cwd,
    sessionId,
    label,
    agentPreset: preset,
    reasoningEffort: effort,
    provider,
    model,
    timeoutSec: Number(input && input.timeout) > 0 ? Number(input.timeout) : null,
  };
}

/**
 * steer（插话）入参归一：只认「往正在跑的那一轮塞一条消息」这一件事。
 *
 * task/sessionId 的校验与 send 完全一样（直接复用 normalizeCreateSend，预设那条拒绝也一并继承），
 * 再把只有宿主任务或新一轮用得上的字段全部拒掉：steer 不建宿主任务、不改会话模型、也没有
 * 自己的执行时限。静默丢掉这些值，调用方会以为它生效了。
 */
export function normalizeSteer({ input }: { input?: any } = {}) {
  const parsed = normalizeCreateSend({ action: "send", input: input || {} });
  const refused: string[] = [];
  if (parsed.label) refused.push("label");
  if (parsed.timeoutSec) refused.push("timeout");
  if (parsed.reasoningEffort) refused.push("reasoningEffort");
  if (parsed.provider) refused.push("provider");
  if (parsed.model) refused.push("model");
  if (refused.length > 0) {
    throw new Error(
      "steer accepts only task (plus its target): got " + refused.join(", ") + ". " +
        "It joins the turn that is already running, so it opens no task to name (label), has no execution timeout of its own (timeout), " +
        "and cannot change the model mid-turn (provider/model/reasoningEffort). Send those with mode=queue instead.",
    );
  }
  return { action: "steer", taskText: parsed.taskText, sessionId: parsed.sessionId };
}

/**
 * 插话可行性 = 有一轮会吃掉这条消息（纯函数）。两条证据，满足任一条即可：
 *
 *   · `row.running`：运行时说这个会话正在跑一轮；
 *   · `taskLive`：句柄路径下那条宿主任务还没终态——它的 prompt 已被接受、轮次已排队或正在启
 *     动。这一条不能省：`prompt` 被接受与 turn 真正开跑之间有窗口，那段时间 running 还是 false，
 *     但插话会在那一轮的第一个步骤之后被 claim（turn 的第一步 claim next-turn，后续步骤 claim
 *     next-step），顺序不会乱。拿这个窗口当「没在跑」会逼调用方改用 queue，而 queue 在那个时刻
 *     必然排队等那一轮跑完——工具回调 30s 上限先到，于是两边都做不成。
 *
 * 两条都不成立 = 真的没有在飞的东西：DSH 会把这条 steer 当成新一轮的开局，而那一轮没有任何宿主
 * 任务跟着，输出无处回投。这种情况才拒，且只能指向「另起一轮」——没有可以并进去的轮次时，剩下的
 * 语义就是新任务（queue），跟快慢无关（queue 是次序，不是提交捷径）。
 *
 * @param row - 会话列表里该会话的摘要行（找不到传 null）
 * @param taskLive - 句柄路径下那条宿主任务是否未终态（凭证路径拿不到就传 false）
 * @returns 拒绝理由；可插话返回 null
 */
export function steerRefusal({ row, taskLive }: { row: { sessionId?: string; running?: boolean } | null; taskLive?: boolean }): Error | null {
  if (row && row.running === true) return null;
  if (taskLive === true) return null;
  if (!row) {
    return new Error(
      "steer target session not found in the runtime's session list: there is nothing to join. " +
        "Check the sessionId (or the taskId handle), then send it as a plain reply — that appends a new turn under a new task.",
    );
  }
  return new Error(
    "cannot steer: session " + String(row.sessionId || "") + " has nothing in flight (the runtime reports it as not running, and no live task is bound to it). " +
      "A steering message would start a turn that no host task tracks, so its output would never come back. " +
      "Send it as a plain reply instead: with nothing to join, the remaining semantic is a new turn under a new task.",
  );
}

/** 受管 runtime 不在 ready 时插话的拒绝理由（turn 活在 runtime 进程里，它不在跑就一定没有轮次在跑）。 */
export function steerRuntimeRefusalText(phase: string): string {
  return (
    "cannot steer: the managed runtime is not up (phase " + String(phase || "unknown") + "), so no turn of this session can be running. " +
    "Send it as a plain reply — that starts the runtime and appends a new turn under a new task."
  );
}

/**
 * 排队中的 reply 是否已不该再提交（纯函数，入参是宿主任务记录）。
 *
 * 两条证据：我们自己的 close 写的取消标记；或宿主已把它判成终态（用户在任务 chip 上按了停止）。
 * 只看记录本身、不靠 SSE——这个判定只发生在**即将绑定提交**的那一刻，快照就够。
 *
 * @param record - ctx.tasks.get 的返回（拿不到传 null）
 * @returns 命中时的原因串（写进日志），没命中返回 null
 */
export function queuedCancelReason(record: any): string | null {
  if (!record) return "record-missing";
  const status = String((record as any).status || "");
  if (isTerminalTaskStatus(status)) return "task-" + status;
  const binding = taskBindingOf(record);
  if (binding && binding.cancel) return "cancel-mark";
  return null;
}

/** 把一条还没提交就作废的 reply 结算成 canceled（已终态的不重复结）。 */
async function settleCancelledTask(ctx, taskId: string, why: string, log) {
  try {
    await ctx.tasks.cancel(taskId, "queued reply cancelled before submission (" + why + ")");
  } catch (e) {
    log?.warn?.("[dsh-session] 排队中的 reply 结算失败（" + why + "）：" + errText(e));
  }
}

/**
 * 读一个会话的工作目录（reply 出卡的 `?cwd=` 与绑定记录用）。
 *
 * 排队路径在回执那一刻还没建会话，但目录是现成的（`session/list` 的投影里带着）——不读它，
 * 那张卡就会比别的会话卡少一行目录。读不到返回 null（不编一个路径）。
 */
async function readSessionCwd(ctx, sessionId: string): Promise<string | null> {
  if (!sessionId) return null;
  try {
    const value = await rpcCall(ctx, null, { method: "session/list", payload: {} });
    const items = value && Array.isArray(value.items) ? value.items : [];
    const row = items.find((it) => it && it.sessionId === sessionId) || null;
    const cwd = row && typeof row.cwd === "string" ? row.cwd.trim() : "";
    return cwd || null;
  } catch {
    return null;
  }
}

/** 会话模型选择：provider/model 必填，推理强度可选（不传 = 由 DSH 决定）。 */
type ModelSelection = { provider: string; model: string; reasoningEffort?: string };

/** 一条路由（provider+model）；两者一起命名一条路由。 */
export interface ModelRoute {
  provider: string;
  model: string;
}

/**
 * 请求里显式给的路由（纯函数）：provider 与 model **成对**才成立，缺任一返回 null。
 *
 * 两个字段一起命名一条路由，不给就整条不给——只给一半由 halfModelSelectionError 拒掉。
 */
export function requestedRoute(parsed): ModelRoute | null {
  const provider = String((parsed && parsed.provider) || "").trim();
  const model = String((parsed && parsed.model) || "").trim();
  return provider && model ? { provider, model } : null;
}

/** 请求里显式给的推理强度（空串 = 没给）。 */
export function requestedEffort(parsed): string {
  return String((parsed && parsed.reasoningEffort) || "").trim();
}

/**
 * 只给了一半路由（provider 或 model 其一）时的拒绝理由；成对给或都不给返回 null。
 *
 * settings.yaml 在 DSH 启动时被整份迁走并改名成 settings.yaml.imported（上游 settings/settings 的
 * importLegacyDocument），所以「另一半」无处可补：半个路由只能显式拒掉，否则在真机上是一条谁都
 * 读不懂的硬失败（provider/model required）——而真正的原因只是路由被拆成了两半。
 */
export function halfModelSelectionError(parsed): Error | null {
  const provider = String((parsed && parsed.provider) || "").trim();
  const model = String((parsed && parsed.model) || "").trim();
  if (Boolean(provider) === Boolean(model)) return null;
  return new Error(
    "provider and model must be given together (got " + (provider ? "provider only" : "model only") +
      "): the two name one route together, and half a route cannot be resolved",
  );
}

/**
 * 把请求给的那部分合并到会话当前选择上（纯函数）。元组语义：**缺省的那部分不改**。
 *   · 路由：请求给了就用请求的，没给就沿用会话当前的；
 *   · 推理强度：请求给了就用请求的，没给就沿用会话当前的。
 * 两者都取不到（会话当前也读不到）时返回 null——不带模型，交给 DSH 自己的选择。
 *
 * 换路由本身是允许的（DSH 侧就地装上会话选择），代价是丢上下文缓存，所以一般不推荐；
 * 单独改推理强度不换路由，没有这个代价。
 */
export function mergeModelSelection(args: {
  route?: ModelRoute | null;
  effort?: string;
  current?: { provider?: string; model?: string; reasoningEffort?: string } | null;
}): ModelSelection | null {
  const current = args.current || null;
  const route =
    args.route ||
    (current && current.provider && current.model
      ? { provider: current.provider, model: current.model }
      : null);
  if (!route) return null;
  const effort = args.effort || (current && current.reasoningEffort) || "";
  return { provider: route.provider, model: route.model, ...(effort ? { reasoningEffort: effort } : {}) };
}

// ---- DSH 一元 RPC（经 runtime 控制面转发；App 侧不直连 DSH HTTP）----
// 载体 = packages/runtime/src/controller.ts rpcViaControl（controller.invoke → /_control → runtime 带 cookie 转发）。
// 保留 DSHana 特色编排（ctx.tasks.create / 串行化 / 宿主任务记录回投）不变——只换 DSH 访问通道。
async function rpcCall(ctx, _base, opts) {
  return rpcViaControl(ctx, opts);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function failTask(ctx, taskId, message) {
  try {
    if (ctx && ctx.tasks && typeof ctx.tasks.fail === "function") {
      await ctx.tasks.fail(taskId, String(message || "dsh task failed").slice(0, 3000));
    }
  } catch {
    /* fail 失败不阻断（终态尽力而为） */
  }
}

/** 后台等到 Hana task 终态（complete/failed/canceled/aborted；轮询 get，无 SSE 复杂度）。 */
async function waitTaskTerminal(ctx, taskId, log, pollMs = 1200) {
  for (;;) {
    let rec: any = null;
    try {
      rec = await ctx.tasks.get(taskId);
    } catch (e) {
      log?.warn?.("[dsh-session] tasks.get 查询失败：" + errText(e));
    }
    const st = rec && rec.status;
    if (st && ["completed", "failed", "canceled", "aborted"].includes(String(st))) {
      return rec;
    }
    await sleep(pollMs);
  }
}

/**
 * 带执行超时的终态等待：timeoutSec（秒）内未终态 → 走 cancel 链（
 * 执行超时 = 取消，不是只标失败）；超时后仍继续等到任务终态（cancel 已确认/升级后宿主
 * 终态到达）。timeoutSec <= 0 时等价 waitTaskTerminal（无限等）。超时计时 unref（不阻断
 * App 进程退出）。
 */
async function waitTaskTerminalWithTimeout(ctx, taskId, sessionId, timeoutSec, log, pollMs = 1200) {
  const ms = Number(timeoutSec) > 0 ? Math.round(Number(timeoutSec)) * 1000 : 0;
  let fired = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const fire = async () => {
    if (fired) return;
    fired = true;
    logLine(log, "[dsh-session] 任务执行超时（" + Math.round(ms / 1000) + "s）——走 cancel 链（session=" + sessionId + "）");
    try {
      await cancelSessionWork({ sessionId, reason: "timeout", log });
    } catch (e) {
      log?.warn?.("[dsh-session] 超时 cancel 链失败：" + errText(e));
    }
  };
  if (ms > 0) {
    timer = setTimeout(() => { void fire(); }, ms);
    if (typeof timer.unref === "function") timer.unref();
  }
  try {
    return await waitTaskTerminal(ctx, taskId, log, pollMs);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---- 会话建立/续用 ----
// create：session.create { cwd, agentPreset? } → { sessionId }

/**
 * 读一个会话当前的模型选择（reply 合并缺省位用）。
 *
 * 取 `session/list` 的投影 `values.modelSelection`（DSH 自己的 durable 选择，与它
 * prompt 装配读的是同一份，见上游 api-session-controller 的 model-selection-projection）：
 * `next` 是「下一次请求该用的」（= pending ?? lastUsed），就是我们要的那个当前值。
 *
 * 读不到一律返回 null（不抛）：list 失败、会话不在列表、投影未提供都归为「会话当前选择未知」。
 * 调用方据此决定退路——回复时只给了 effort 而当前值又读不到，那就什么都不带，
 * 让 DSH 用它自己的选择（旧行为），而不是编一条路由出来。
 *
 * @param ctx - App ctx（rpcViaControl 需要）
 * @param sessionId - 目标会话
 * @returns 当前选择（provider/model 都在才算），或 null
 */
async function readSessionModelSelection(ctx, sessionId: string): Promise<ModelSelection | null> {
  if (!sessionId) return null;
  let items: any[] = [];
  try {
    const value = await rpcCall(ctx, null, { method: "session/list", payload: {} });
    items = value && Array.isArray(value.items) ? value.items : [];
  } catch {
    return null;
  }
  const row = items.find((it) => it && it.sessionId === sessionId) || null;
  const values = row && row.projections && row.projections.values;
  const view = values && values.modelSelection;
  const sel = view && (view.next || view.lastUsed);
  const provider = sel && typeof sel.provider === "string" ? sel.provider.trim() : "";
  const model = sel && typeof sel.model === "string" ? sel.model.trim() : "";
  if (!provider || !model) return null;
  const effort = sel && typeof sel.reasoningEffort === "string" ? sel.reasoningEffort.trim() : "";
  return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
}
// send：目标会话可能 (a) 持久非活跃（runtime 重启后）→ session.list 有它（带 cwd），走
// session.create resume（{ sessionId, cwd }）；(b) 活跃/空闲在 DSH agent Map（list 不含）
// → 直接 prompt（无 session.create）；list 也不含 = 会话不存在（prompt admission 会以
// session/not-found 报错）。两条路都不带 agentPreset——预设钉在会话上，resume 带不同的值会被
// DSH 拒为 agent-preset/conflict（api-session-controller 的 assertPresetUnchanged）。
async function establishSession(ctx, base, parsed, log, modelSelection: ModelSelection | null = null) {
  const withModel = modelSelection ? { model: modelSelection } : {};
  if (parsed.action === "create") {
    const createPayload = {
      cwd: parsed.cwd,
      ...(parsed.agentPreset ? { agentPreset: parsed.agentPreset } : {}),
      ...withModel,
    };
    const value = await rpcCall(ctx, base, { method: "session/create", payload: createPayload });
    const sessionId = value && value.sessionId;
    if (!sessionId) throw new Error("session.create did not return sessionId: " + JSON.stringify(value || null));
    return { sessionId, resumed: false, effectiveCwd: parsed.cwd };
  }
  let listed: { sessionId?: string; cwd?: string } | null = null;
  try {
    const listValue = await rpcCall(ctx, base, { method: "session/list", payload: {} });
    const items = (listValue && Array.isArray(listValue.items) && listValue.items) || [];
    listed = items.find((it) => it && it.sessionId === parsed.sessionId) || null;
  } catch (e) {
    // list 失败不阻断（活跃 Map 会话路径照常）；回落直接 prompt
    log?.warn?.("[dsh-session] session.list 查询失败，回落直接 prompt：" + errText(e));
  }
  if (listed && typeof listed.cwd === "string" && listed.cwd) {
    await rpcCall(ctx, base, {
      method: "session/create",
      payload: {
        sessionId: parsed.sessionId,
        cwd: listed.cwd,
        ...withModel,
      },
    });
    return { sessionId: parsed.sessionId, resumed: true, effectiveCwd: listed.cwd };
  }
  return { sessionId: parsed.sessionId, resumed: false, effectiveCwd: parsed.cwd || null };
}

function logLine(log, msg) {
  try {
    if (log && typeof log.info === "function") log.info(msg);
  } catch {
    /* 日志失败不阻断 */
  }
}

/**
 * create/send 提交入口（packages/tools/src/actions/open.ts / packages/tools/src/actions/reply.ts 调用）。返回 { promise, ready }：
 *   ready  —— prompt 被 DSH 接受后 resolve loc { action, sessionId, rpcId, taskId, cwd }；
 *             提交阶段失败（runtime 起不来 / cwd 不可用 / 会话建立失败 / 模型不可用 / prompt 拒绝）
 *             时 reject（任务已 fail 标记，错误直接抛给 execute）。
 *   promise —— 后台继续等到 Hana task 终态并释放同会话串行化锁（fire-and-forget；
 *             终态结果由宿主投递到来源会话）。调用方 catch 记录即可，不 await。
 */
/**
 * 后台结果的投递档位：宿主任务字段，只在 create 时定死（update 改不了）。
 * 宿主不替作者默选档位——要哪一种必须显式声明；两档与 session:send 的 deliverAs 是同一套语义：
 *   · `next-step`（本 App 选用）＝ 结果在下一个输入收集点贴回来源会话，即 `steer`：
 *     不打断在途模型请求，也不要求模型为等结果而结束回合；会话空闲时才另起一轮；
 *   · `next-turn` ＝ 本回合结束后另起一轮，即 `followUp`。
 * create 入参、工具回执的 `delivery`、结果通知的措辞都读这一处，改它即改全 App 的投递语义。
 */
export const TASK_DELIVERY = "next-step";

/** 提交定位键：prompt 被 DSH 接受后可得的坐标。 */
export interface DshSubmitLoc {
  action: string;
  sessionId: string;
  rpcId: string;
  taskId: string;
  delivery: string;
  cwd?: string | null;
  /** queued = 已登记为任务但还没提交（前一条还在跑），提交在锁后面等。 */
  status?: "queued";
}

/** 提交句柄：ready 在 prompt 被接受后 resolve 定位键；promise 是后台生命周期（等终态、释放锁）。 */
export interface DshSubmitHandle {
  ready: Promise<DshSubmitLoc>;
  promise: Promise<unknown>;
}

/** submitDshTask 的入参。 */
export interface DshSubmitInput {
  /** 内部动作词汇（工具面 open/reply 映射为 create/send）。 */
  action: "create" | "send";
  input: any;
  callToken?: string;
  log?: { info?: (msg: string) => void; warn?: (msg: string) => void; error?: (msg: string) => void };
}
/**
 * open 的 cwd 契约：绝对路径 + 已存在的目录。
 *
 * 为什么拆成两段：
 *   · 「绝对」在这里判就行，纯字符串判断，两条进程（App / 受管 runtime）的解析基准不同，先说清楚
 *     要求绝对就不存在这个歧义；
 *   · 「存在 / 是目录」**不能**在这里判——宿主半的 node:fs 只覆盖应用自己的目录（应用包 + dataDir），
 *     用户侧路径 stat 不到，而那个失败与「目录不存在」在 errno 上分不开，于是每个合法 cwd 都会被
 *     判成不存在。它改由受管 runtime 判（控制面 cwd-check），那是真正 spawn 命令、也真正用这个
 *     cwd 的进程。
 *
 * 在提交前拒掉，比生出一条「每个命令都死」的会话便宜：会话一旦建立，cwd 就是记录值。
 */
export function assertAbsoluteSessionCwd(cwd: string): void {
  if (!isAbsolute(cwd)) {
    throw new Error("open's cwd must be an absolute path (relative paths resolve against different bases in the App and the managed runtime): " + cwd);
  }
}

/** runtime 的 cwd-check 回执 → 拒绝理由；可用时返回 null。纯函数，错误文案在这里定稿。 */
export function sessionCwdRejection(check: unknown, cwd: string): Error | null {
  const r = (check || {}) as { ok?: unknown; isDirectory?: unknown; code?: unknown; message?: unknown };
  if (r.ok === true) {
    return r.isDirectory === false ? new Error("open's cwd is not a directory: " + cwd) : null;
  }
  const code = typeof r.code === "string" ? r.code : "";
  if (code === "ENOENT") {
    return new Error("open's cwd does not exist (every spawn in the session starts from it; create the directory first): " + cwd);
  }
  if (code === "ENOTDIR") return new Error("open's cwd is not a directory: " + cwd);
  // 「有但用不了」不许伪装成「不存在」：errno 与原始原因都要带出来，否则排查只能靠猜。
  const reason = code
    ? code + (typeof r.message === "string" && r.message ? "：" + r.message : "")
    : String(r.message || "unknown reason");
  return new Error("open's cwd is unusable (" + reason + "): " + cwd);
}

export function submitDshTask({ action, input, callToken, log }: DshSubmitInput): DshSubmitHandle {
  const parsed = normalizeCreateSend({ action, input });
  // 只验 create：send 的 cwd 沿用会话已有值，而那一刻的目录在建立会话时已经验过
  if (parsed.action === "create") assertAbsoluteSessionCwd(parsed.cwd);

  // send 碰到同会话已有的提交：不再硬等（硬等会撞 30s 回调上限并把消息静默丢掉，实测），
  // 改走排队路径：任务先建、回执先回，prompt 在锁后面等。锁本身是这个判据——它是「这条会话
  // 有活着的工作单元」的占位。
  const queuedSend = parsed.action === "send" && isSessionTurnBusy(parsed.sessionId);

  const ctx = appCtx();
  const dataDir = appDataDir();
  if (!ctx || !dataDir) {
    throw new Error("App runtime not initialized (apply did not inject host ctx/dataDir)");
  }
  if (!ctx.tasks || typeof ctx.tasks.create !== "function") {
    throw new Error("host ctx.tasks unavailable (missing the app/tasks.manage capability grant)");
  }
  const token = String(callToken || "").trim();
  if (!token) {
    throw new Error(
      "create/send requires the host tool-call callToken (it binds the task to its source session); run this tool from the model tool-call path (context.callToken is missing)",
    );
  }

  let resolveReady!: (loc: DshSubmitLoc) => void;
  let rejectReady!: (e: unknown) => void;
  const ready = new Promise<DshSubmitLoc>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  let releaseNewSessionTurn: (() => void) | null = null; // create：会话槽位（占用到终态）
  // 显示名：显式 label 优先，否则按动作给默认前缀（宿主任务列表与结果通知里可见）
  const taskLabel =
    parsed.label || ((parsed.action === "send" ? "DSH 续会话" : "DSH 新任务") + "：" + parsed.taskText.slice(0, 30));

  const runTask = async (pre?: { taskId: string; rpcId: string; cwd?: string | null }) => {
    let taskId: string | null = pre ? pre.taskId : null;
    let sessionId: string | null = null;
    try {
      // ⓪ agent preset 预检（仅 create；在建宿主任务之前）
      //   不做这步的代价：错名字会先建一条宿主任务，再在第 ④ 步建会话时才撞上
      //   `agent-preset/not-found`，于是留一条 failed 的任务记录，而错误里只有传进去的那个名字。
      //   两层校验：名字要在 roster 上（运行期候选造 zod enum，报错自带候选），且必须能挂载
      //   （broken 的项报它挂不起来的原因，不说名字不存在）。
      //   fail-open：读不到 roster 就放行——一次读取抖动不该把合法名字一起拒掉；真错的
      //   名字由 DSH 自己拒（同一条 not-found，只是没有候选）。
      if (parsed.agentPreset && !pre) {
        let rows: Awaited<ReturnType<typeof readPresetRoster>> | null = null;
        try {
          rows = await readPresetRoster(ctx);
        } catch (e) {
          logLine(log, "[dsh-session][warn] preset roster 读取失败（放行，交给 DSH 判定）：" + errText(e));
        }
        if (rows) {
          assertPresetInRoster(parsed.agentPreset, rows);
          const broken = brokenReason(findPreset(rows, parsed.agentPreset));
          if (broken) throw brokenPresetError(parsed.agentPreset, broken);
        }
      }

      // ① Hana task 创建（callToken 专用一次；taskId 是稳定句柄）
      // 排队路径（pre）下任务已经建好了：轮到自己时先确认它还没被取消。两条证据——我们的 close
      // 写的取消标记，或宿主已把它判成终态（用户在任务 chip 上按了停止）。命中就结算成 canceled，
      // 不提交——这是“排队中的 reply 能被取消”的唯一落脚点，不靠 SSE 也能在提交前看到。
      let task;
      if (pre) {
        let rec: any = null;
        try {
          rec = await ctx.tasks.get(pre.taskId);
        } catch (e) {
          throw new Error("queued reply: host task record is unreadable (" + errText(e) + ")");
        }
        const why = queuedCancelReason(rec);
        if (why) {
          logLine(log, "[dsh-session] 排队中的 reply 不再提交（" + why + "）task=" + pre.taskId);
          if (rec && !isTerminalTaskStatus((rec as any).status)) {
            await settleCancelledTask(ctx, pre.taskId, why, log);
          }
          return null;
        }
        task = rec;
      } else {
        try {
          task = await ctx.tasks.create({
            callToken: token,
            label: taskLabel,
            // 档位显式声明：宿主默认就是这两个（有令牌 ⇒ session；delivery 默认 next-turn），
            // 写出来是为了不吃隐式默认——改默认值不会静默改变本 App 的形状（APPS.md
            // “后台任务与审批”节：档位只在创建时确定，update 改不了）。
            // 我们要 next-step：结果贴回下一个输入点，不必让模型为等结果结束回合。
            // create 时 DSH 会话尚未诞生，sessionId 由建会话后的 update 回写。
            scope: "session",
            delivery: TASK_DELIVERY,
            // 工具面不挂流内卡，对话底部的任务 chip 是这道会话唯一的常驻可见入口；
            // 显式 show 与上面两档同理，不吃隐式默认。
            chipVisibility: "show",
            metadata: {
              dsh: {
                action: parsed.action,
                cwd: parsed.cwd || undefined,
                sessionId: parsed.sessionId || undefined,
                // 提示词摘要**不进**宿主记录：那是用户内容，宿主任务记录是共享面。
                timeoutSec: parsed.timeoutSec || undefined,
              },
            },
          });
        } catch (e) {
          throw new Error("failed to create the Hana task: " + errText(e));
        }
      }
      taskId = task && task.taskId;
      if (!taskId) throw new Error("ctx.tasks.create did not return taskId (host contract violation)");
      // 调用方会话的稳定坐标由宿主写在任务记录里（parentSessionId）：它同时是归属校验的
      // 事实源。工具面递过来的只有 context.sessionPath（一个路径），而 session:context 的
      // 归属判定只认 sessionId/legacySessionPath——所以跟随调用方要用这个 id，不绕路径反查。
      const callerSessionId = typeof (task as any)?.parentSessionId === "string" ? (task as any).parentSessionId : "";

      // ② 受管 runtime 就绪（单例；首启含 DSH boot）
      try {
        const rt = await ensureManagedRuntime({ taskId });
        logLine(log, "[dsh-session] runtime 就绪 runtimeId=" + (rt && rt.runtimeId) + "（task=" + taskId + "）");
      } catch (e) {
        await failTask(ctx, taskId, "DSH managed runtime failed to start: " + errText(e));
        throw e;
      }
      const base = serviceBase();

      // ②′ cwd 可用性：runtime 起来了才问得到（create 才需要；send 沿用会话已有值）。
      // 查得失败不拦——控制面犯浑不该把合法 cwd 一起拒掉，真有问题由 provider 级守卫（spawn
      // 时的工作目录检查）与命令自身的报错兜住。
      if (parsed.action === "create") {
        let check: unknown = null;
        try {
          check = await invokeControl(ctx, "cwd-check", { cwd: parsed.cwd }, { timeoutMs: 10000 });
        } catch (e) {
          logLine(log, "[dsh-session][warn] cwd 可用性查询失败（继续）：" + errText(e));
        }
        const rejected = check === null ? null : sessionCwdRejection(check, parsed.cwd);
        if (rejected) throw rejected;
      }

      // ③ 会话模型（元组语义：给的那部分覆盖，没给的那部分不改）
      // 它随 create / prompt 的请求一起下传（集成层给这两个请求加了可选 model）：会话就地装上，
      // 不碰 DSH 的全局默认。
      //
      // · 路由（provider+model）：请求给了就用请求的；没给时 create 由 caller-plan 算（App 设置 /
      //   调用方会话当前在用的那条），reply 沿用会话当前的那条。换路由本身是允许的（DSH 侧就地装上会话选择），
      //   代价是丢上下文缓存，所以一般不推荐。
      // · 推理强度：请求给了就用请求的，没给就沿用会话当前的。单独改强度不换路由，没有缓存代价。
      // 两者都拿不到时什么都不带，交给 DSH 自己的选择。
      const halfError = halfModelSelectionError(parsed);
      if (halfError) throw halfError;
      const askedRoute = requestedRoute(parsed);
      const askedEffort = requestedEffort(parsed);
      // reply 的缺省位从会话当前选择来：读它要 runtime 在线（与 establishSession 的 list 同一份
      // 投影）。读不到就当成「当前未知」，不影响只给路由的那条路。
      const currentSelection =
        parsed.action === "send" ? await readSessionModelSelection(ctx, parsed.sessionId) : null;
      let route: ModelRoute | null = askedRoute;
      let routeFrom: "request" | "caller" | "session" | null = askedRoute ? "request" : null;
      let baseEffort = askedEffort;
      if (!route && parsed.action === "create") {
        const plan = await resolveCallerPlan(parsed, callerPlanDeps(ctx, dataDir, callerSessionId), (m) =>
          logLine(log, "[dsh-session] 会话模型：" + m),
        );
        if (plan.kind === "select") {
          route = { provider: plan.provider, model: plan.model };
          routeFrom = "caller";
          // 请求没给强度时才用设置里那条：设置只补「用什么模型」，不覆盖本次指定的强度。
          if (!baseEffort) baseEffort = plan.reasoningEffort || "";
        } else {
          logLine(log, "[dsh-session] 会话模型不随请求带（" + plan.reason + "）：交给 DSH 的选择");
        }
      } else if (!route && parsed.action === "send") {
        routeFrom = currentSelection ? "session" : null;
      }
      const modelSelection = mergeModelSelection({
        route,
        effort: baseEffort,
        // create 的当前值就是刚算出的路由（caller-plan）；reply 用读到的会话选择。
        current: parsed.action === "send" ? currentSelection : null,
      });
      if (modelSelection) {
        logLine(
          log,
          "[dsh-session] 会话模型随请求带上：" + modelSelection.provider + "/" + modelSelection.model +
            (modelSelection.reasoningEffort ? "（推理强度 " + modelSelection.reasoningEffort + "）" : "") +
            (routeFrom ? "（路由来自 " + routeFrom + "）" : ""),
        );
      } else if (askedEffort) {
        // 只给了强度，又拿不到可搭的路由：不静默丢（强度落不到会话上），也不编一条路由。
        throw new Error(
          "reasoningEffort was given but no model route is available for this session: pass provider+model together, " +
            "or configure a custom session model on the App settings page",
        );
      }

      // ④ 会话建立（create 新建 / send 沿用）：模型选择随 create 的请求一起下传
      let established: { sessionId: string; effectiveCwd?: string | null } | null = null;
      try {
        established = await establishSession(ctx, base, parsed, log, modelSelection);
      } catch (e) {
        await failTask(ctx, taskId, "DSH session setup failed: " + errText(e));
        throw e;
      }
      sessionId = established.sessionId;
      // create：会话已知后立即占住队列槽位（到任务终态释放；防 create 后立即 send 重叠）
      if (parsed.action === "create") releaseNewSessionTurn = enterSessionTurn(sessionId);
      // ⑤ 绑定回写宿主任务记录（先于 prompt；rpcId = prompt requestId = jsonl
      //    data.source.rpcId 关联键）。这份 metadata.dsh 就是全部下游的绑定事实源：
      //      · 受管 runtime 的 task-bridge / approval-bridge 按 sessionId 找 taskId；
      //      · provider 身份判定按 sessionId 决定带不带 taskId；
      //      · 句柄路径（taskId/approvalId）按它解析会话。
      //    执行超时与审批超时也随它下传（受管 runtime 读不到 App settings；0 = 宿主不自动拒绝）。
      //    写全量 dsh 对象：tasks.update 的 metadata 是整体替换还是浅合并，宿主契约没写死，
      //    给全量在两种语义下都正确。写失败抛错——绑定没落地 = 任务拿不到结果，不能当没事。
      //
      //    排队路径的 base 必须现读：任务是在进锁之前建的，`task` 是那一刻的快照，而等锁这段时间里
      //    可能有人写了取消标记（close）或直接把它抹了（用户按停止）。拿旧快照当 base 去写全量
      //    dsh，恰好会把那枚标记抹掉，于是“已取消”的消息照样发出去——这是提交前最后一道闸，不能省。
      const rpcId = pre ? pre.rpcId : nextRpcId();
      if (pre) {
        let fresh: any = null;
        try {
          fresh = await ctx.tasks.get(taskId);
        } catch (e) {
          throw new Error("queued reply: host task record is unreadable at submit time (" + errText(e) + ")");
        }
        const why = queuedCancelReason(fresh);
        if (why) {
          logLine(log, "[dsh-session] 排队中的 reply 在提交前被作废（" + why + "）task=" + taskId);
          if (fresh && !isTerminalTaskStatus((fresh as any).status)) await settleCancelledTask(ctx, taskId, why, log);
          return null;
        }
        if (fresh) task = fresh;
      }
      const timeoutSec = resolveTaskTimeoutSec(parsed.timeoutSec);
      const approvalTimeoutMs = resolveApprovalTimeoutMs();
      const back = await ctx.tasks.update(taskId, {
        metadata: dshMetadataFor(task || {}, {
          action: parsed.action,
          cwd: parsed.cwd || (pre && pre.cwd) || undefined,
          sessionId,
          rpcId,
          timeoutSec,
          approvalTimeoutMs,
          // 绑定成立后排队坐标就过期了：显式写 null（而不是省掉）——合并语义下省掉会把
          // 旧值留下，写成 null 则两种合并语义都得到“没有这一格”。
          ...(pre ? { queuedFor: null } : {}),
        }),
      });
      if (!back || !back.taskId) {
        logLine(log, "[dsh-session][warn] 宿主任务绑定回写未确认（task=" + taskId + "）");
      }
      // ⑥ prompt（fire：{ accepted:true } 立即返回）：模型选择随这次 prompt 下传（send 路径）
      await rpcCall(ctx, base, {
        method: "session/prompt",
        rpcId,
        payload: {
          sessionId,
          mode: "queue",
          content: [{ type: "text", text: parsed.taskText }],
          ...(modelSelection ? { model: modelSelection } : {}),
        },
      });
      logLine(log, "[dsh-session] prompt 已提交（" + parsed.action + "）session=" + sessionId + " rpcId=" + rpcId);
      // ready 后 execute 可返回；本后台继续等 task 终态（释放串行化锁）
      const loc = {
        action: parsed.action,
        sessionId,
        rpcId,
        taskId,
        delivery: TASK_DELIVERY,
        cwd: established.effectiveCwd || parsed.cwd || null,
      };
      resolveReady(loc);
      // 后台等到终态（child task-bridge complete/fail/canceled → 宿主投递来源会话）。
      // 执行超时：超时走 cancel 链（不是只 fail task——超时/撤销不默认
      // 批准、不给假成功）；超时确认也复用取消确认窗口（DSH 未确认时升级宿主 cancel）。
      const rec = await waitTaskTerminalWithTimeout(ctx, taskId, sessionId, timeoutSec, log);
      logLine(log, "[dsh-session] task 终态 " + ((rec && rec.status) || "?") + "（session=" + sessionId + "）");
      return loc;
    } catch (e) {
      // 提交阶段失败：任务 fail（已建时）+ ready reject。绑定记录的终态由宿主状态承担
      // （fail 之后宿主记录 status=failed，读侧即按“已终结”处理），不另写一份结束标记。
      if (taskId) {
        const msg = "DSH task submission failed (" + parsed.action + "): " + errText(e);
        await failTask(ctx, taskId, msg);
        const err = new Error(msg) as Error & { sessionId?: string };
        if (sessionId) err.sessionId = sessionId;
        rejectReady(err);
      } else {
        rejectReady(e);
      }
      throw e;
    } finally {
      if (releaseNewSessionTurn) {
        try { releaseNewSessionTurn(); } catch { /* 忽略 */ }
        releaseNewSessionTurn = null;
      }
    }
  };

  // 排队路径（仅 send 且同会话已有活在跑）：
  //   ① 先把任务建出来、回执立刻就回——taskId 从这一刻起就是这条 reply 自己的句柄；
  //   ② 元数据只写 `queuedFor`、不写 `sessionId`：两座桥按 sessionId 归因，读不到就不认领，
  //      正好让这条在锁后面等，不会出现「同一会话两个活任务互吃终态」；
  //   ③ 轮到自己时先看它还在不在（取消标记 / 宿主已终结），再绑定 + 提交。
  // 这条也是“超时不再丢消息”的根据：工具回调在这里就返回了，等发生在后台，不占任何回调窗口。
  const runQueuedSend = async () => {
    const rpcId = nextRpcId();
    // 回执里那个目录：排队路径没建会话，但会话目录在列表里现成（读不到就不带，不编）。
    const cwd = await readSessionCwd(ctx, parsed.sessionId);
    let earlyTaskId = "";
    try {
      const created = await ctx.tasks.create({
        callToken: token,
        label: taskLabel,
        scope: "session",
        delivery: TASK_DELIVERY,
        chipVisibility: "show",
        metadata: {
          dsh: {
            action: parsed.action,
            cwd: parsed.cwd || undefined,
            // 会话坐标写在 queuedFor：句柄路径（resolveTarget）认它，桥不认它。
            queuedFor: parsed.sessionId,
            rpcId,
            timeoutSec: parsed.timeoutSec || undefined,
          },
        },
      });
      earlyTaskId = String((created && created.taskId) || "");
      if (!earlyTaskId) throw new Error("ctx.tasks.create did not return taskId (host contract violation)");
    } catch (e) {
      const err = new Error("failed to create the Hana task: " + errText(e));
      rejectReady(err);
      throw err;
    }
    resolveReady({
      action: "send",
      sessionId: parsed.sessionId,
      rpcId,
      taskId: earlyTaskId,
      delivery: TASK_DELIVERY,
      cwd,
      status: "queued",
    });
    return withSessionTurn(parsed.sessionId, () => runTask({ taskId: earlyTaskId, rpcId, cwd }));
  };

  const promise =
    parsed.action === "send"
      ? (queuedSend ? runQueuedSend() : withSessionTurn(parsed.sessionId, () => runTask()))
      : runTask();
  // 后台 promise 兜底：ready reject 已同步抛给调用方；promise 自身拒绝只记日志
  promise.catch((e) => {
    try {
      logLine(log, "[dsh-session] 后台任务异常：" + errText(e));
    } catch { /* 忽略 */ }
  });
  return { promise, ready };
}

/** 插话定位键（没有任务：这条消息并进别人那一轮）。 */export interface DshSteerLoc {
  sessionId: string;
  rpcId: string;
  /** 会话的工作目录（取自会话列表；卡片与回执用它定位）。 */
  cwd: string | null;
}

/**
 * steer 提交入口（packages/tools/src/actions/reply.ts 在 mode=steer 时调用）。
 *
 * 与 submitDshTask 的区别是会做减法的那几处，每一处都有代价：
 *   · **不建宿主任务**：插话并进正在跑的那一轮，那条轮次的终态与结果都归已有的任务，再建一个
 *     绑定同一 sessionId 的任务只会让两座桥争同一个会话；
 *   · **不取同会话串行化锁**：锁要拿到任务终态才放，插话要是排队等锁就永远插不进正在跑的那一轮；
 *   · **不带模型选择**：一轮已经选好模型，中途换路由既不可靠也没有意义；
 *   · **不启动 runtime**：runtime 不在 ready 就说明没有任何轮次在跑（turn 活在那个进程里），
 *     为拒绝一句插话把整个 DSH 启动起来不划算。
 * 准入看两条证据（见 steerRefusal）：会话正在跑，或句柄那条任务还没终态（轮次已排队/正在启动）。
 *
 * @param input - 工具面原始入参（task 与目标必需，其余字段由 normalizeSteer 拒掉）
 * @param taskId - 句柄路径解出的宿主任务 id（凭证路径没有，传空）：它是「有没有东西在飞」的第二条证据
 */
export async function submitDshSteer({
  input,
  taskId = "",
  log,
}: { input: any; taskId?: string; log?: { info?: (msg: string) => void; warn?: (msg: string) => void } }): Promise<DshSteerLoc> {
  const parsed = normalizeSteer({ input });
  const ctx = appCtx();
  if (!ctx) throw new Error("App runtime not initialized (apply did not inject host ctx)");
  const phase = managedRuntimeState().phase;
  if (phase !== "ready") throw new Error(steerRuntimeRefusalText(phase));

  let row: { sessionId?: string; running?: boolean; cwd?: string } | null = null;
  try {
    const value = await rpcCall(ctx, null, { method: "session/list", payload: {} });
    const items = value && Array.isArray(value.items) ? value.items : [];
    row = items.find((it) => it && it.sessionId === parsed.sessionId) || null;
  } catch (e) {
    // 读不到列表 = 判不了「在不在跑」。fail-closed：不猜、不降级成 queue（那会静默换一种交付形状）。
    throw new Error("cannot steer: the session list is unreadable, so whether a turn is running is unknown (" + errText(e) + ")");
  }

  // 第二条证据：句柄那条任务还活着（非终态）就说明它的轮次已排队或正在启动，插话会在那一轮的
  // 第一个步骤之后被 claim。读不到记录 = 判不了，同样 fail-closed。
  let taskLive = false;
  const tid = String(taskId || "").trim();
  if (tid) {
    try {
      const rec = ctx.tasks && typeof ctx.tasks.get === "function" ? await ctx.tasks.get(tid) : null;
      taskLive = Boolean(rec) && !isTerminalTaskStatus((rec as any).status);
    } catch (e) {
      throw new Error("cannot steer: the bound task record is unreadable, so whether a turn is in flight is unknown (" + errText(e) + ")");
    }
  }

  const refusal = steerRefusal({ row, taskLive });
  if (refusal) throw refusal;

  const rpcId = nextRpcId();
  try {
    await rpcCall(ctx, null, {
      method: "session/prompt",
      rpcId,
      payload: {
        sessionId: parsed.sessionId,
        mode: "steer",
        content: [{ type: "text", text: parsed.taskText }],
      },
    });
  } catch (e) {
    const code = (e as any)?.code ? String((e as any).code) + " " : "";
    throw new Error("steer was not accepted by DSH（" + code + errText(e) + "）");
  }
  logLine(log, "[dsh-session] 插话已提交（steer）session=" + parsed.sessionId + " rpcId=" + rpcId);
  return { sessionId: parsed.sessionId, rpcId, cwd: row && typeof row.cwd === "string" && row.cwd ? row.cwd : null };
}

/**
 * 开机对账：把上一个进程留下的「排到一半」的 reply 结算掉。
 *
 * 排队中的 reply 靠本进程里一条后台链等锁提交；进程一没（重启 / 重载 / 崩），那条链就没了，而任务
 * 已经建出来了——于是它永远停在非终态，界面上是一条永远在跑的任务，也不会有人来提交它。
 *
 * 开机时不可能有合法的排队链（都在上一个进程里），所以「只有 queuedFor、没有 sessionId、且非终态」
 * 就是孤儿，直接 cancel。fail-open：列表读不到就跳过（下次开机再收），单条失败不拖累其它。
 *
 * @returns 本次结算的条数（日志与诊断用）
 */
export async function cancelOrphanQueuedReplies(ctx, log): Promise<number> {
  const tasks = ctx && ctx.tasks;
  if (!tasks || typeof tasks.list !== "function") return 0;
  let rows: any[] = [];
  try {
    const listed = await tasks.list();
    rows = Array.isArray(listed) ? listed : [];
  } catch (e) {
    log?.warn?.("[dshana] 开机对账：宿主任务列表读不到，跳过（" + errText(e) + "）");
    return 0;
  }
  let settled = 0;
  for (const rec of rows) {
    if (!rec || typeof rec !== "object") continue;
    const binding = taskBindingOf(rec);
    if (!binding || binding.dshSessionId || !binding.queuedFor) continue; // 已绑定 / 不是排队记录
    if (isTerminalTaskStatus((rec as any).status)) continue;
    try {
      await tasks.cancel(rec.taskId, "orphaned queued reply: the App process that would have submitted it is gone");
      settled += 1;
    } catch (e) {
      log?.warn?.("[dshana] 开机对账：结算 " + rec.taskId + " 失败（" + errText(e) + "）");
    }
  }
  if (settled > 0) log?.info?.("[dshana] 开机对账：已把 " + settled + " 条排队中的 reply 结算掉");
  return settled;
}
