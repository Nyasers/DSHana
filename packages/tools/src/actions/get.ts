// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/tools/src/actions/get.ts — dshana get：回看某个子代理最近一轮的最终结论
//
// 取数：不读 <DSH_HOME>/storages/session_projcache.json，也不解
// <DSH_HOME>/sessions/**/session.jsonl.zstd（日志已到 V3，projcache 行结构与 zstd 多帧容器
// 都是自家猜测的实现细节，读取交回官方）：
//   · get  → session/list（一元）取该会话的 asOfSeq（= 当前日志 tip；真机实测：写一条事件后
//            asOfSeq 与事件 seq 精确一致，且 page(asOfSeq+1) 被拒 "past cursor N"），
//            再用 session/page 在该 cut 上取尾部一窗按消息对齐的 records。
//   · session/follow（开场快照也带 records）是**流方法**，一元 POST 会被网关拒：
//     gateway/signature-invalid "stream Remote methods must be opened through the stream carrier"
//     ——载体是 WS mux（dsh-api-gateway 的 /api/remote.mux）。不为一次读去接 mux，故不依赖它。
//
// get 取数规则：一次 create/send = 一次 prompt = 一轮。以**最后一次 user/message**
// 为轮次边界，取该轮**最后一次 assistant/message 输出**即最终结论；本轮还没产出输出就明确报状态，
// 不悄悄把上一轮的旧结论当本轮结果（真取了更早的也会在正文里标出来，见 lastRoundOutput 的 scope）。
// 已知窄窗口：session/list 取到 asOfSeq 与 session/page 取数之间若有新写入，读到的是 asOfSeq 那一刻的尾部——
// 单写者锁下这个窗口只有毫秒级，且 get 的语义本就是"回看最近一轮"，接受。
//
// 代价：查询要求受管 runtime 就绪（未就绪先 ensureManagedRuntime），没有"离线直读文件"
// 这条路；换来的是格式演进由官方承担。
//
// 权限模型：sessionId 即访问凭证——拿得到 id 就能读，拿不到天然无所有权，无需注册表。
import { ensureManagedRuntime } from "@dshana/runtime/managed-runtime.ts";
import { rpcViaControl } from "@dshana/runtime/controller.ts";
import { resolveTarget } from "../shared/target.ts";
import { taskId, sessionId } from "../shared/fields.ts";
// sessionId 形态与句柄解析同源（task-binding 的 SESSION_ID_RE），本文件不再自带一份正则。
import { SESSION_ID_RE, isTerminalTaskStatus } from "@dshana/shared/task-binding.ts";
import type { ToolCtx } from "@dshana/shared/host.ts";
import type { ToolInputBase } from "../shared/types.ts";
import type { ToolResult } from "@dshana/session/tool-result.ts";

export const command = "get";
export const summary = "read the last round's conclusion";
export const readOnly = true;

export const fields = { taskId, sessionId };

/** 动作入口：句柄优先（taskId）→ 解析出 DSH 会话并校验归属；sessionId 为显式凭证路径。 */
export async function run(input: ToolInputBase, ctx: ToolCtx): Promise<ToolResult> {
  const target = await resolveTarget(input, ctx);
  // 排队中的 reply：DSH 里还没有它自己的轮次。直接读会话会把**前一轮**当成它的结论，
  // 所以这里显式停下，不拿别人的轮次充它的。
  if (target.queued) {
    // 排队中还要分清两件事：还在等（非终态）与已经作废（close 过、或宿主抹了）。后者说“等它跑完”
    // 就是让人白等——所以先问任务状态。
    const terminal = isTerminalTaskStatus(target.taskStatus);
    const text = terminal
      ? "这条 reply 没有提交就结束了（taskId " + String(target.taskId || "") + "，宿主任务状态 " + target.taskStatus +
        "）：它一直在排队，轮到自己之前就被取消/终了，所以从来没有自己的轮次可读。"
      : "这条 reply 还在排队（taskId " + String(target.taskId || "") + "，sessionId " + target.sessionId +
        "）：前一轮还没结束，它的 prompt 尚未提交，所以没有自己的轮次可读。等它提交并跑完后再来读，或用 close 把它拭回去。";
    return {
      ok: false,
      error: text,
      content: [{ type: "text", text }],
      details: {
        dsh: {
          action: "get",
          sessionId: target.sessionId,
          taskId: target.taskId || undefined,
          ok: false,
          queued: true,
          taskStatus: target.taskStatus || undefined,
        },
      },
    };
  }
  return readConclusion(target.sessionId, ctx);
}

const SUMMARY_MAX = 4000; // summary 截断上限（超出加 …）
// 尾部窗口消息数：够装下"最后一轮"（prompt + 若干工具往返 + 收尾汇报）
const GET_MAX_MESSAGES = 40;

/** 受管 runtime 就绪（单例；未起则启动到 ready）。失败时给可读原因。 */
async function ensureReady() {
  try {
    return await ensureManagedRuntime({});
  } catch (e) {
    throw new Error("DSH managed runtime not ready (session queries need it online): " + ((e as any)?.message || e));
  }
}

// ---------- 纯函数（导出供单测） ----------

/** 一条记录里的事件载荷；非持久事件（assistant-stream 帧等）返回 null。 */
function eventOf(record) {
  if (!record || typeof record !== "object") return null;
  if (record.type === "event" && record.event && typeof record.event === "object") return record.event;
  return null;
}

/** 消息块取文本（AssistantMessage.content 中 type==="text" 的 text 拼接）。 */
export function textFromMessageBlocks(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

/**
 * 从（page 尾部窗口的）records 里取"本轮最后一次 assistant 输出"。
 * 轮次边界 = 最后一次 user/message（不区分直人 prompt 与合成注入：真机上同一轮里
 * user/message 会出现两次——人写 prompt + 运行时上下文注入，但都排在本轮输出之前，
 * 故"最后一次 user/message 之后的 assistant 输出"就是本轮输出）。
 * 返回 { text, turn, interrupted, scope, error }：
 *   scope = "round"   取到的是最后一次 user 消息之后的输出（正常路径）
 *           "earlier" 最后一次 user 消息之后还没有输出 → 退到更早的最近输出（调用方必须标出）
 *           "window"  窗口内根本没有 user 消息 → 退到窗口内最后的输出
 *           "none"    窗口内没有任何 assistant/message（会话无最终文本汇报）
 *   error = 本轮以错误结束时的 { message, code }（真机实测：模型失败时 DSH 写
 *           assistant/attempt + turn/end{reason:{kind:'error'}}，此时没有 assistant/message，
 *           只有把错误透出来，调用方才能说清"为什么没结论"）
 */
export function lastRoundOutput(records) {
  const list = Array.isArray(records) ? records : [];
  const assistant: Array<{ index: number; text: string; turn: number; interrupted: boolean }> = [];
  const turnErrors = new Map<number, any>(); // turn → { message, code }（只记 reason.kind==='error'）
  let lastUserIndex = -1;
  list.forEach((rec, i) => {
    const ev = eventOf(rec);
    if (!ev) return;
    if (ev.type === "user/message") {
      lastUserIndex = i;
      return;
    }
    if (ev.type === "turn/end") {
      const d = (ev.data && typeof ev.data === "object") ? ev.data : {};
      const reason = d.reason;
      if (reason && reason.kind === "error" && reason.error) {
        turnErrors.set(Number(d.turn) || 0, {
          message: String(reason.error.message ?? ""),
          code: reason.error.code ? String(reason.error.code) : undefined,
        });
      }
      return;
    }
    if (ev.type !== "assistant/message") return;
    const d = (ev.data && typeof ev.data === "object") ? ev.data : {};
    assistant.push({
      index: i,
      text: textFromMessageBlocks(d.message && d.message.content),
      turn: Number(d.turn) || 0,
      interrupted: d.interrupted === true,
    });
  });

  const lastError = turnErrors.size > 0 ? [...turnErrors.values()][turnErrors.size - 1] : null;
  if (assistant.length === 0) {
    return { text: "", turn: 0, interrupted: false, scope: "none", error: lastError };
  }

  const inRound = lastUserIndex >= 0 ? assistant.filter((a) => a.index > lastUserIndex) : [];
  const pool = inRound.length > 0 ? inRound : assistant;
  const scope = inRound.length > 0 ? "round" : (lastUserIndex >= 0 ? "earlier" : "window");

  // 最后一次 assistant 输出可能是纯工具调用步（无 text）——同轮内往前找最近一次有文本的；
  // 整轮都没文本时保留最后一次（由调用方按"本轮无文本输出"表述）。
  let picked = pool[pool.length - 1];
  for (let i = pool.length - 1; i >= 0; i--) {
    if (pool[i].text) { picked = pool[i]; break; }
  }
  // 只报"被展示的那一轮"的错误，不把更早轮次的失败当前一轮的结论。
  const pickedError = turnErrors.get(picked.turn) || null;
  return { text: picked.text, turn: picked.turn, interrupted: picked.interrupted, scope, error: pickedError || null };
}

/** 标题事件识别：data 带非空 title，且 source.kind 是 fallback/provider/user 三者之一。 */
function isTitleEventData(data) {
  if (!data || typeof data !== "object") return false;
  if (typeof data.title !== "string" || !data.title) return false;
  const kind = data.source && data.source.kind;
  return kind === "fallback" || kind === "provider" || kind === "user";
}

/** 标题：优先取 list 投影（providers 折叠出的 values.title），退回日志里的标题事件。 */
export function titleFromRecords(records) {
  const list = Array.isArray(records) ? records : [];
  let title = "";
  for (const rec of list) {
    const ev = eventOf(rec);
    if (ev && isTitleEventData(ev.data)) title = ev.data.title; // 末尾覆盖 = 最新
  }
  return title;
}

export function titleFromProjections(summary) {
  const values = summary && summary.projections && summary.projections.values;
  if (!values || typeof values !== "object") return "";
  return typeof values.title === "string" ? values.title : "";
}

/** 会话摘要条目（mapSummary 产物；字段存在才带，缺省即未知）。 */
export interface SessionSummaryItem {
  sessionId: string;
  title: string;
  cwd: string;
  running: boolean;
  blank: boolean;
  updatedAt?: number;
  asOfSeq?: number;
  lastPromptAt?: number;
  turns?: number;
  steps?: number;
  llmMs?: number;
  usage?: unknown;
}

/** session/page 回执里本文件用到的字段。 */
interface SessionPage {
  records?: unknown[];
  hasMore?: boolean;
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** 官方列表摘要 → 我们的会话摘要条目（字段存在才带）。 */
export function mapSummary(s: Record<string, any>): SessionSummaryItem {
  const src = s && typeof s === "object" ? s : {};
  const proj = src.projections && typeof src.projections === "object" ? src.projections : null;
  const values = proj && proj.values && typeof proj.values === "object" ? proj.values : null;
  const item: SessionSummaryItem = {
    sessionId: String(src.sessionId ?? ""),
    title: titleFromProjections(src),
    cwd: typeof src.cwd === "string" ? src.cwd : "",
    running: src.running === true,
    blank: src.blank === true,
  };
  const updatedAt = num(src.updatedAt);
  if (updatedAt !== null) item.updatedAt = updatedAt;
  const asOfSeq = num(proj && proj.asOfSeq);
  if (asOfSeq !== null) item.asOfSeq = asOfSeq;
  if (values) {
    const lastPromptAt = num(values.sessionListMetadata && values.sessionListMetadata.lastPromptAt);
    if (lastPromptAt !== null) item.lastPromptAt = lastPromptAt;
    const stats = values.sessionStats;
    if (stats && typeof stats === "object") {
      const turns = num(stats.turns);
      const steps = num(stats.steps);
      const llmMs = num(stats.llmMs);
      item.turns = turns === null ? 0 : turns;
      item.steps = steps === null ? 0 : steps;
      item.llmMs = llmMs === null ? 0 : llmMs;
    }
    const usage = values.tokenUsage;
    if (usage && typeof usage === "object") item.usage = usage;
  }
  return item;
}

function truncateSummary(text) {
  const chars = [...String(text ?? "")];
  if (chars.length <= SUMMARY_MAX) return String(text ?? "");
  return chars.slice(0, SUMMARY_MAX).join("") + "…";
}

// ---------- 官方读面 ----------

/** session/list → 该实例全部会话的摘要。 */
async function listSummaries(ctx): Promise<SessionSummaryItem[]> {
  const value = await rpcViaControl(ctx, { method: "session/list", payload: {}, timeoutMs: 30000 });
  const raw = value && Array.isArray(value.items) ? value.items : [];
  return raw.map(mapSummary).filter((s) => s.sessionId);
}

/** 目标会话的摘要（含 asOfSeq 与投影元数据）。找不到返回 null。 */
async function findSummary(ctx, sessionId): Promise<SessionSummaryItem | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const found = (await listSummaries(ctx)).find((s) => s.sessionId === sessionId) || null;
    if (found) return found;
  }
  return null;
}

// ---------- 读取 ----------

async function readConclusion(sessionId: string, ctx: ToolCtx): Promise<ToolResult> {
  if (!sessionId) throw new Error("get must resolve a sessionId");
  // sessionId 格式锁死（session-<UUID>，与 dsh 生成格式一致）：畸形值直接拒，
  // 不把垃圾 id 送到 DSH（本实现不拼文件路径，格式闸仍保留）。
  if (!SESSION_ID_RE.test(sessionId)) {
    throw new Error(`malformed sessionId (expected session-<UUID>): ${sessionId}`);
  }

  await ensureReady();

  const notFound = (extra): ToolResult => ({
    ok: false,
    error: "找不到会话 " + sessionId + "（" + extra + "）",
    content: [
      {
        type: "text",
        text: "找不到会话 " + sessionId + " 的内容（" + extra + "）。",
      },
    ],
    details: { dsh: { action: "get", sessionId, ok: false } },
  });

  let item: SessionSummaryItem | null = null;
  let page: SessionPage | null = null;
  try {
    item = await findSummary(ctx, sessionId);
    if (!item) return notFound("会话列表中无此 id");
    if (typeof item.asOfSeq !== "number") {
      return notFound("会话投影未提供读位点（asOfSeq）");
    }
    page = await rpcViaControl(ctx, {
      method: "session/page",
      payload: { address: { kind: "session", sessionId }, throughSeq: item.asOfSeq, maxMessages: GET_MAX_MESSAGES },
      timeoutMs: 30000,
    });
  } catch (e) {
    const msg = (e as any)?.message || String(e);
    return {
      ok: false,
      error: "会话 " + sessionId + " 查询失败：" + msg,
      content: [
        {
          type: "text",
          text: "会话 " + sessionId + " 查询失败（" + msg + "）。稍后重试，或确认该会话仍在当前 DSH 实例里。",
        },
      ],
      details: { dsh: { action: "get", sessionId, ok: false } },
    };
  }

  const records = page && Array.isArray(page.records) ? page.records : [];
  const meta: Record<string, unknown> = { sessionId };
  if (item.cwd) meta.cwd = item.cwd;
  if (typeof item.updatedAt === "number") meta.updatedAt = item.updatedAt;
  if (typeof item.lastPromptAt === "number") meta.lastPromptAt = item.lastPromptAt;
  const title = item.title || titleFromRecords(records);
  if (title) meta.title = title;
  if (typeof item.turns === "number") meta.turns = item.turns;
  if (typeof item.steps === "number") meta.steps = item.steps;
  if (typeof item.llmMs === "number") meta.llmMs = item.llmMs;
  if (item.usage) meta.usage = item.usage;

  const { text, turn, interrupted, scope, error } = lastRoundOutput(records);
  const summary = truncateSummary(text || "（会话无最终文本汇报）");
  meta.scope = scope;
  meta.asOfSeq = item.asOfSeq;
  meta.recordCount = records.length;
  if (page?.hasMore === true) meta.hasMore = true;
  if (error) meta.error = error;

  // 口径提示：不让"更早的结论"冒充本轮结果；被中断的轮次、以错误结束的轮次都标出来。
  const notes: string[] = [];
  if (scope === "earlier") notes.push("最后一次 user 消息之后暂无 assistant 输出，以下为更早的最近结论");
  if (scope === "window") notes.push("窗口内未出现 user 消息，以下为窗口内最后的 assistant 输出");
  if (interrupted) notes.push("该轮被中断，以上是中断前已产出的文本");
  if (error) notes.push("本轮以错误结束" + (error.code ? "（" + error.code + "）" : "") + "：" + error.message);
  if (page?.hasMore === true) notes.push("该会话还有更早的轮次未读取（需要时走 session/page 向前翻）");

  const textOut =
    "会话 " + sessionId + "（" + String(meta.title ?? "") + " · " + String(meta.cwd ?? "") + "）：\n" +
    "最终结论（" + turn + " turn）：\n" + summary +
    (notes.length ? "\n（" + notes.join("；") + "）" : "");
  return {
    ok: true,
    content: [{ type: "text", text: textOut }],
    details: {
      dsh: {
        action: "get",
        sessionId,
        ok: true,
        summary,
        summaryLength: summary.length,
        turns: turn,
        interrupted,
        scope,
        error: error || null,
        meta,
      },
    },
  };
}
