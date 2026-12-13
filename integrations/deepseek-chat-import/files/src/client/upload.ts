/** Browser requests to the Host import routes: one export archive to upload, or an import from the signed-in account. */
import type { AccountClientMetadata } from '@deepseek-ai/dsh-deepseek-account/types'
import { ACCOUNT_ROUTE } from '../protocol.ts'
import type {
  DeepseekChatImportFailureReason, DeepseekChatImportLine, DeepseekChatImportResponse, DeepseekChatImportResult, DeepseekChatImportSkip,
} from '../types.ts'

/**
 * Progress of one import. An upload sends its bytes and the Host reads the archive; an account import requests the
 * export, waits for the server, and the Host downloads it. Both then report Sessions written.
 */
export type ImportProgress =
  | { readonly phase: 'uploading'; readonly fraction: number }
  | { readonly phase: 'reading' }
  | { readonly phase: 'requesting' }
  | { readonly phase: 'waiting' }
  /** `total` is null when the download declared no size. */
  | { readonly phase: 'downloading'; readonly received: number; readonly total: number | null }
  | { readonly phase: 'importing'; readonly done: number; readonly total: number }

/** The Host outcome, or a transport failure before an outcome line arrived. */
export type UploadAnswer = DeepseekChatImportResponse | { readonly ok: false; readonly transport: string }

/** Fetch-shaped carrier a shell installs when the Host runs in another execution context. */
type PageTransportFetch = (input: string | URL, init: RequestInit) => Promise<Response>

/** Page global carrying the shell transport, absent in the served web app. */
interface PageTransportGlobal {
  __DSH_TRANSPORT__?: { fetch?: PageTransportFetch }
}

/** One decoded answer step: streamed progress, the outcome, or a line that is not a valid line value. */
type AnswerStep =
  | { readonly kind: 'progress'; readonly progress: ImportProgress }
  | { readonly kind: 'outcome'; readonly outcome: DeepseekChatImportResponse }
  | { readonly kind: 'invalid' }

/** The progress one non-outcome line reports. */
function progressOf(line: Exclude<DeepseekChatImportLine, { type: 'outcome' }>): ImportProgress {
  switch (line.type) {
    case 'export': return { phase: line.state }
    case 'download': return { phase: 'downloading', received: line.received, total: line.total }
    case 'progress': return { phase: 'importing', done: line.done, total: line.total }
  }
}

/**
 * Read complete `application/x-ndjson` lines out of the answer as it arrives.
 * @returns a reader that takes the whole text received so far and returns the new steps.
 */
function createAnswerReader(): (text: string) => AnswerStep[] {
  let parsed = 0
  return (text: string): AnswerStep[] => {
    const steps: AnswerStep[] = []
    // A proxy may deliver the answer in one piece; complete lines are read as they arrive either way.
    for (let end = text.indexOf('\n', parsed); end >= 0; end = text.indexOf('\n', parsed)) {
      const line = parseLine(text.slice(parsed, end))
      parsed = end + 1
      if (line === undefined) steps.push({ kind: 'invalid' })
      else if (line.type === 'outcome') steps.push({ kind: 'outcome', outcome: line.outcome })
      else steps.push({ kind: 'progress', progress: progressOf(line) })
    }
    return steps
  }
}

/** Accumulates one answer that arrives in pieces, and reports its single outcome. */
interface AnswerCollector {
  /**
   * Fold the whole answer text received so far into the outcome and progress.
   * The first invalid line settles the answer; later lines and an outcome
   * cannot replace it.
   * @param text - everything received from the answer so far.
   * @returns true once an invalid line settled the answer.
   */
  take(text: string): boolean
  /**
   * The Host outcome, or why the answer never carried one.
   * @returns the decoded outcome, or the failure that replaced it.
   */
  finish(): UploadAnswer
}

/** Failure reported when an answer line is not a valid protocol value. */
const INVALID_ANSWER = 'the server answered with invalid JSON'

/**
 * Create a collector over one answer stream.
 * @param onProgress - reports each progress line the Host sends.
 * @returns the collector for that answer.
 */
function createAnswerCollector(onProgress: (progress: ImportProgress) => void): AnswerCollector {
  const read = createAnswerReader()
  // Held in an object so the failure flag survives the closures below without
  // the compiler folding it to its initial value.
  const state: { outcome?: DeepseekChatImportResponse; invalid: boolean } = { invalid: false }
  return {
    take(text: string): boolean {
      for (const step of read(text)) {
        if (state.invalid) return true
        if (step.kind === 'invalid') {
          state.invalid = true
          return true
        }
        if (step.kind === 'progress') onProgress(step.progress)
        else state.outcome = step.outcome
      }
      return false
    },
    finish(): UploadAnswer {
      if (state.invalid) return { ok: false, transport: INVALID_ANSWER }
      if (state.outcome !== undefined) return state.outcome
      return { ok: false, transport: 'the server ended the answer without a result' }
    },
  }
}

/**
 * dshana overlay: upload one archive through the App's chunked entry, then
 * follow the Host's import status until it settles.
 *
 * The stock implementation keeps one request open for the whole import, so a
 * 1000-conversation export pins the dialog for half an hour. The Host's relay
 * for `/api/apps/.../_runtime/...` only carries requests without a body, so the
 * bytes go to the App's own routes instead (8 MB per chunk, verified), the App
 * hands the staged file to the Host and answers 202 at once. This function then
 * polls `/api/deepseek-chat-import/status` — the import itself runs inside the
 * Host process, so closing the dialog or losing the page does not stop it.
 */
const APP_ROUTE_BASE = '/api/apps/dshana/routes/dshana'
const CHUNK_BYTES = 8 * 1024 * 1024
const POLL_MS = 1000

/** Sleep that the caller's signal can cut short. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
  })
}

/**
 * Send one archive and follow the Host's import status to its outcome line.
 * @param file - archive chosen in the browser.
 * @param workspaceId - Workspace receiving the Sessions.
 * @param onProgress - upload progress, the reading phase, then Sessions written.
 * @param signal - stops this dialog's polling; the Host-side import keeps running.
 * @returns the decoded Host outcome or the transport failure.
 */
export function uploadArchive(
  file: Blob,
  workspaceId: string,
  onProgress: (progress: ImportProgress) => void,
  signal: AbortSignal,
): Promise<UploadAnswer> {
  return uploadThroughAppRoutes(file, workspaceId, onProgress, signal)
}

/** The chunked upload itself; see `uploadArchive`. */
async function uploadThroughAppRoutes(
  file: Blob,
  workspaceId: string,
  onProgress: (progress: ImportProgress) => void,
  signal: AbortSignal,
): Promise<UploadAnswer> {
  const uploadId = globalThis.crypto.randomUUID()
  const total = Math.max(1, file.size)
  try {
    let offset = 0
    for (let index = 0; offset < file.size; index++) {
      if (signal.aborted) return { ok: false, transport: 'the request was cancelled' }
      const chunk = file.slice(offset, Math.min(offset + CHUNK_BYTES, file.size))
      const response = await fetch(`${APP_ROUTE_BASE}/import-chunk?uploadId=${uploadId}&index=${index}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: chunk,
        signal,
        credentials: 'same-origin',
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        return { ok: false, transport: `chunk ${index}: HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}` }
      }
      offset += chunk.size
      onProgress({ phase: 'uploading', fraction: Math.min(1, offset / total) })
    }

    onProgress({ phase: 'reading' })
    const finish = await fetch(`${APP_ROUTE_BASE}/import-finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uploadId, workspaceId }),
      signal,
      credentials: 'same-origin',
    })
    const finished = await finish.json().catch(() => null) as { ok?: boolean; text?: string } | null
    if (finish.status !== 202) {
      return { ok: false, transport: finished?.text || `import-finish: HTTP ${finish.status}` }
    }

    // Handed over. The Host keeps importing even if this page goes away; the
    // status route reports progress and then the final outcome.
    onProgress({ phase: 'importing', done: 0, total: 0 })
    for (;;) {
      await pause(POLL_MS, signal)
      if (signal.aborted) return { ok: false, transport: 'the request was cancelled' }
      const snapshot = await fetch('api/deepseek-chat-import/status', { signal, credentials: 'same-origin' })
        .then(response => response.json())
        .catch(() => null) as {
          state?: string
          progress?: { done: number; total: number } | null
          value?: unknown
          reason?: string
          message?: string
        } | null
      if (snapshot === null) continue
      if (snapshot.state === 'running') {
        onProgress({ phase: 'importing', done: snapshot.progress?.done ?? 0, total: snapshot.progress?.total ?? 0 })
        continue
      }
      if (snapshot.state === 'ok') {
        const outcome = responseOf({ ok: true, value: snapshot.value })
        if (outcome !== undefined) return outcome
        return { ok: false, transport: INVALID_ANSWER }
      }
      if (snapshot.state === 'failed') {
        const outcome = responseOf({ ok: false, error: { reason: snapshot.reason, message: snapshot.message } })
        if (outcome !== undefined) return outcome
        return { ok: false, transport: snapshot.message || 'the import failed' }
      }
      // 'idle' with no snapshot value: the Host restarted under us.
      return { ok: false, transport: 'the Host lost track of this import (it may have restarted)' }
    }
  } catch (error) {
    if (signal.aborted) return { ok: false, transport: 'the request was cancelled' }
    return { ok: false, transport: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Ask the Host to import the signed-in DeepSeek account's chat history and
 * follow the streamed answer to its outcome line. The request goes through
 * the shell's `__DSH_TRANSPORT__.fetch` carrier when the page has one, and
 * through the browser's `fetch` otherwise.
 * @param workspaceId - Workspace receiving the Sessions.
 * @param client - identity of this UI, which the Host's account service sends with its requests.
 * @param onProgress - the export request, the wait for the server, the download, then Sessions written.
 * @param signal - aborts the request; the server-side export continues and Sessions already written stay.
 * @returns the decoded Host outcome or the transport failure.
 */
export function importFromAccount(
  workspaceId: string,
  client: AccountClientMetadata,
  onProgress: (progress: ImportProgress) => void,
  signal: AbortSignal,
): Promise<UploadAnswer> {
  const carrier = (globalThis as PageTransportGlobal).__DSH_TRANSPORT__?.fetch ?? ((input, init) => fetch(input, init))
  onProgress({ phase: 'requesting' })
  return sendWithFetch(carrier, new URL(ACCOUNT_ROUTE, document.baseURI), {
    method: 'POST', body: JSON.stringify({ workspaceId, client }), headers: { 'content-type': 'application/json' }, signal,
  }, onProgress)
}

/**
 * Send one request through a Fetch-shaped carrier and read the answer stream.
 * @param send - shell transport for a Host in another execution context, or the browser's `fetch`.
 * @param url - absolute import route.
 * @param init - method, body, headers, and the signal that aborts the request.
 * @param onProgress - progress lines of the answer.
 * @returns the decoded Host outcome or the transport failure.
 */
async function sendWithFetch(
  send: PageTransportFetch,
  url: URL,
  init: RequestInit & { signal: AbortSignal },
  onProgress: (progress: ImportProgress) => void,
): Promise<UploadAnswer> {
  const { signal } = init
  let response: Response
  try {
    response = await send(url.href, init)
  } catch (error) {
    if (signal.aborted) return { ok: false, transport: 'the request was cancelled' }
    return { ok: false, transport: error instanceof Error ? error.message : String(error) }
  }
  if (response.status !== 200) return { ok: false, transport: `HTTP ${response.status}: ${await response.text()}` }
  const answer = createAnswerCollector(onProgress)
  try {
    const body = response.body
    if (body === null) {
      answer.take(await response.text())
    } else {
      const reader = body.pipeThrough(new TextDecoderStream()).getReader()
      let text = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        text += value
        if (answer.take(text)) {
          // The first invalid line settles the answer; the rest of the stream
          // cannot change it, and cancelling keeps a stalled body from waiting.
          void reader.cancel()
          return answer.finish()
        }
      }
    }
  } catch (error) {
    if (signal.aborted) return { ok: false, transport: 'the request was cancelled' }
    return { ok: false, transport: error instanceof Error ? error.message : String(error) }
  }
  return answer.finish()
}

/** Failure categories the Host may report; a decoded line claiming another one is invalid. */
const FAILURE_REASONS: ReadonlySet<string> = new Set<DeepseekChatImportFailureReason>([
  'too-large', 'unreadable-archive', 'missing-manifest', 'missing-index', 'unsupported-version', 'no-conversations', 'workspace-not-found', 'busy',
  'signed-out', 'no-chat-account', 'account-request-failed', 'export-failed', 'export-timeout', 'download-failed', 'staging-failed',
])

/** A decoded JSON object; arrays and primitives are not line values. */
type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isReason(value: unknown): value is DeepseekChatImportFailureReason {
  return typeof value === 'string' && FAILURE_REASONS.has(value)
}

function isSkip(value: unknown): value is DeepseekChatImportSkip {
  return isObject(value)
    && typeof value.conversationId === 'string'
    && (value.title === null || typeof value.title === 'string')
    && typeof value.reason === 'string'
}

function isResult(value: unknown): value is DeepseekChatImportResult {
  return isObject(value)
    && typeof value.workspaceId === 'string'
    && typeof value.workspacePath === 'string'
    && Array.isArray(value.sessionIds)
    && value.sessionIds.every(id => typeof id === 'string')
    && typeof value.conversationCount === 'number'
    && typeof value.omittedByLimit === 'number'
    && Array.isArray(value.skipped)
    && value.skipped.every(isSkip)
}

/**
 * Validate one decoded outcome.
 * @param value - whatever the answer line carried under `outcome`.
 * @returns the outcome, or undefined when the value is not a response.
 */
function responseOf(value: unknown): DeepseekChatImportResponse | undefined {
  if (!isObject(value)) return undefined
  if (value.ok === true) {
    if (!isResult(value.value)) return undefined
    if (value.reusedExportAt === undefined) return { ok: true, value: value.value }
    return typeof value.reusedExportAt === 'number' ? { ok: true, value: value.value, reusedExportAt: value.reusedExportAt } : undefined
  }
  if (value.ok === false) {
    const error = value.error
    if (!isObject(error) || !isReason(error.reason) || typeof error.message !== 'string') return undefined
    return { ok: false, error: { reason: error.reason, message: error.message } }
  }
  return undefined
}

/**
 * Validate one decoded answer line. A line that is not an object, not a known
 * `type`, or whose fields do not match that type is undefined, so an invalid
 * line fails the answer instead of throwing inside a transport callback.
 * @param value - decoded JSON value.
 * @returns the line, or undefined when the value is not one.
 */
function lineOf(value: unknown): DeepseekChatImportLine | undefined {
  if (!isObject(value)) return undefined
  if (value.type === 'progress') {
    return typeof value.done === 'number' && typeof value.total === 'number'
      ? { type: 'progress', done: value.done, total: value.total }
      : undefined
  }
  if (value.type === 'export') {
    return value.state === 'requesting' || value.state === 'waiting' ? { type: 'export', state: value.state } : undefined
  }
  if (value.type === 'download') {
    return typeof value.received === 'number' && (value.total === null || typeof value.total === 'number')
      ? { type: 'download', received: value.received, total: value.total }
      : undefined
  }
  if (value.type === 'outcome') {
    const outcome = responseOf(value.outcome)
    return outcome === undefined ? undefined : { type: 'outcome', outcome }
  }
  return undefined
}

/** Decode one answer line; undefined marks a line that is not JSON or not a valid line value. */
function parseLine(text: string): DeepseekChatImportLine | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (_invalidJson) {
    // The caller reports the answer as invalid when no outcome line arrives.
    return undefined
  }
  return lineOf(value)
}
