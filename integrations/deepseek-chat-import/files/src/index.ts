/**
 * Host plugin importing a DeepSeek chat export (chat.deepseek.com
 * `deepseek_data-*.zip`) as stored DSH Sessions in a chosen Workspace. The
 * browser uploads the archive, or the Host obtains it from the signed-in
 * DeepSeek account. The archive is staged in an unnamed file of the staging
 * directory while it is imported.
 *
 * dshana overlay: adds the `from-path` route. The App cannot hand the Host a
 * large body (its controlled network door caps an RPC message at 32 MiB, so a
 * 146 MB export never arrives whole), so the App copies the archive into the
 * staging directory itself and posts only its path here.
 * @module @deepseek-ai/dsh-deepseek-chat-import
 */

import { randomUUID } from 'node:crypto'
import { open, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { principalOf, Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import type {} from '@deepseek-ai/dsh-session-data'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type { EnvironmentStore, Workspace, WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { ExportSourceError } from './archive.ts'
import { harnessExportSource } from './export-requests.ts'
import { importDeepseekChatExport } from './importer.ts'
import type { DeepseekChatImportWorkspace } from './importer.ts'
import { ACCOUNT_PATH, UPLOAD_PATH } from './protocol.ts'
import type { StagedArchive } from './staged-archive.ts'
import { createAccountRoute, createUploadRoute } from './upload.ts'
import type { ImportClaim, UploadRouteHandler } from './upload.ts'
import type { DeepseekChatImportFailureReason, DeepseekChatImportLine, DeepseekChatImportLimits } from './types.ts'

export { ExportEntryError, ExportSourceError } from './archive.ts'
export { ExportConversationError } from './conversation.ts'
export type { AccountExportArchive, AccountExportRequest } from './account-export.ts'
export type { AccountExportAccess, AccountExportSource, ChatHistoryExport, ChatHistoryExportRequestOutcome } from './export-requests.ts'
export type { ExportArchive, ExportEntryErrorCode } from './archive.ts'
export type { ConvertConversationOptions, ConvertedConversation, ExportConversationErrorCode } from './conversation.ts'
export type { DeepseekChatImportDependencies, DeepseekChatImportRequest, DeepseekChatImportWorkspace } from './importer.ts'
export type { StagedArchive } from './staged-archive.ts'
export type { AccountRouteHandler, ImportClaim, UploadRouteHandler } from './upload.ts'
export type {
  DeepseekChatImportFailureReason, DeepseekChatImportLimits, DeepseekChatImportLine, DeepseekChatImportResponse, DeepseekChatImportResult,
  DeepseekChatImportSkip,
} from './types.ts'

/** Route serving an archive that already sits in the staging directory. */
const FROM_PATH = '/api/deepseek-chat-import/from-path'

/** Route reporting the import started by `from-path`. */
const STATUS = '/api/deepseek-chat-import/status'

/** State of the import started by `from-path`, which anyone may read back. */
export interface ImportRunState {
  readonly at: string
  readonly state: 'running' | 'ok' | 'failed'
  readonly text: string
  readonly progress: { readonly done: number, readonly total: number } | null
  /** 终态是 `ok` 时的导入结果（页面拿它去显示「写了多少个会话」）。 */
  readonly value?: { readonly sessionIds: readonly string[], readonly conversationCount: number, readonly omittedByLimit: number, readonly skipped: readonly unknown[] }
  /** 终态是 `failed` 时的失败分类与文案（同 NDJSON 里那行的形状）。 */
  readonly reason?: string
  readonly message?: string
}

let lastRun: ImportRunState | null = null

/** Deployment limits of the importer. */
export interface Config {
  /** Most Sessions one import writes, choosing the conversations the export index lists as most recently updated. */
  maxSessions: number
  /** Largest export archive, in bytes, one upload or account download may carry. */
  maxUploadBytes: number
  /**
   * Directory an archive is staged in while it is imported; it needs free space for one archive of `maxUploadBytes`.
   * The staged file has no name, and its bytes are freed when the import ends or the Host process exits.
   */
  stagingDirectory: string
  /** Largest declared uncompressed size, in bytes, of one archive entry; larger entries are not decompressed. */
  maxEntryBytes: number
  /** Largest UTF-8 size, in bytes, of an imported title, matching the session-title service's limit of the composition. */
  maxTitleBytes: number
  /** Account import: wait, in milliseconds, between two reads of the server's export task. */
  exportPollIntervalMs: number
  /** Account import: longest wait, in milliseconds, for the server to finish the export; the server-side export continues after it. */
  exportWaitTimeoutMs: number
  /** Account import: deadline, in milliseconds, of each request that asks for an export or reads its task. */
  exportRequestTimeoutMs: number
}

/**
 * Describe a registry Workspace as the importer reads it.
 * @param environments - the registry's environments.
 * @param workspace - the registered Workspace, or undefined for an unknown id.
 * @returns the id, the main directory of the default environment, and the attach operation; undefined for an unknown id.
 */
function importTarget(environments: EnvironmentStore, workspace: Workspace | undefined): DeepseekChatImportWorkspace | undefined {
  if (workspace === undefined) return undefined
  return {
    id: workspace.id,
    path: environments.mainDirectory(workspace.defaultEnvironmentId),
    attachSession: sessionId => workspace.attachSession(sessionId),
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Import routes and Remote limits of the DeepSeek chat export importer. */
    deepseekChatImport: DeepseekChatImportService
  }
}

/** Serves the owner-only upload and account import routes and the limits the browser reads first. */
export default class DeepseekChatImportService extends TypertRemoteService {
  static inject = ['typert', 'connection', 'agents', 'sessionData', 'sessionPersistence', 'workspaceRegistry']
  static Config: Schema<Config> = Schema.object({
    maxSessions: Schema.natural().min(1).default(1000)
      .description('Most Sessions one import writes, choosing the conversations the export index lists as most recently updated.'),
    // The DeepSeek export API writes archives of at most 5 GB, so the default accepts every export it can produce.
    maxUploadBytes: Schema.natural().min(1).default(5 * 1024 * 1024 * 1024)
      .description('Largest export archive, in bytes, one upload or account download may carry.'),
    // The system temporary directory can be memory-backed, so the shipped composition names a directory on disk.
    stagingDirectory: Schema.string().default(join(tmpdir(), 'dsh-deepseek-chat-import'))
      .description('Directory an archive is staged in while it is imported; it needs free space for one archive of maxUploadBytes. '
        + 'The staged file has no name, and its bytes are freed when the import ends or the Host process exits.'),
    maxEntryBytes: Schema.natural().min(1).default(256 * 1024 * 1024)
      .description('Largest declared uncompressed size, in bytes, of one archive entry; larger entries are not decompressed.'),
    maxTitleBytes: Schema.natural().min(1).default(80)
      .description('Largest UTF-8 size, in bytes, of an imported title; keep it equal to the session-title maxTitleBytes.'),
    exportPollIntervalMs: Schema.natural().min(1).default(3000)
      .description('Account import: wait, in milliseconds, between two reads of the server\'s export task.'),
    exportWaitTimeoutMs: Schema.natural().min(1).default(30 * 60 * 1000)
      .description('Account import: longest wait, in milliseconds, for the server to finish the export; '
        + 'the server-side export continues after it.'),
    exportRequestTimeoutMs: Schema.natural().min(1).max(120_000).default(30_000)
      .description('Account import: deadline, in milliseconds, of each request that asks for an export or reads its task.'),
  })

  /** The running import, which owns the single import slot. */
  private active: { readonly controller: AbortController; readonly settled: Promise<void> } | undefined

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'deepseekChatImport', { namespace: 'deepseekChatImport' })
    const handler: UploadRouteHandler = {
      maxUploadBytes: config.maxUploadBytes,
      stagingDirectory: config.stagingDirectory,
      claim: () => this.claim(),
      // The registry lookup validates the wire id; an unknown id answers undefined.
      workspace: id => importTarget(ctx.workspaceRegistry.environments, ctx.workspaceRegistry.get(id as WorkspaceId)),
      import: (archiveFd, workspace, onProgress, signal) => importDeepseekChatExport({
        sessionData: ctx.sessionData,
        agents: ctx.agents,
        attachments: ctx.get('attachments'),
        workspaceRegistered: id => ctx.workspaceRegistry.get(id as WorkspaceId) !== undefined,
        createId: () => randomUUID(),
        warn: (message) => { ctx.logger.warn(message) },
      }, {
        archiveFd,
        workspace,
        limits: { maxSessions: config.maxSessions, maxEntryBytes: config.maxEntryBytes, maxTitleBytes: config.maxTitleBytes },
        onProgress,
      }, signal),
      failed: (error) => { ctx.logger.error('deepseek-chat-import: import failed', error) },
    }
    ctx.effect(
      () => ctx.connection.fetch.register({
        path: UPLOAD_PATH, methods: ['POST'], requestBody: 'streaming', fetch: createUploadRoute(handler),
      }),
      'deepseek-chat-import: upload route',
    )
    ctx.effect(
      () => ctx.connection.fetch.register({
        path: ACCOUNT_PATH, methods: ['POST'], requestBody: 'buffered',
        fetch: createAccountRoute({
          ...handler,
          // The account service is optional and may be replaced, so each request reads the one mounted now.
          account: () => {
            const account = ctx.get('deepseekAccount')
            return account === undefined ? undefined : harnessExportSource(account, config.exportRequestTimeoutMs)
          },
          pollIntervalMs: config.exportPollIntervalMs,
          waitTimeoutMs: config.exportWaitTimeoutMs,
        }),
      }),
      'deepseek-chat-import: account route',
    )
    ctx.effect(
      () => ctx.connection.fetch.register({
        path: FROM_PATH, methods: ['POST'], requestBody: 'buffered',
        fetch: request => serveFromPath(handler, request),
      }),
      'deepseek-chat-import: from-path route',
    )
    ctx.effect(
      () => ctx.connection.fetch.register({
        path: STATUS, methods: ['GET'],
        fetch: () => new Response(JSON.stringify(lastRun ?? { state: 'idle' }), {
          status: 200, headers: { 'content-type': 'application/json' },
        }),
      }),
      'deepseek-chat-import: status route',
    )
    ctx.effect(() => async () => {
      // Unloading cancels the running import and completes only after it stops writing.
      this.active?.controller.abort()
      await this.active?.settled
    }, 'deepseek-chat-import: running import')
  }

  /**
   * Report what the browser reads before it offers an import. Only the owner
   * may import, so every other principal is refused.
   * @param signal - Client cancellation or Remote withdrawal.
   * @returns the largest accepted archive size, the most Sessions one import writes, and whether the Host can import
   * from the DeepSeek account.
   * @throws {RemoteError} `deepseekChatImport/owner-only` for a caller that is not the owner.
   */
  @Remote
  limits(signal: AbortSignal): DeepseekChatImportLimits {
    signal.throwIfAborted()
    if (principalOf(this.ctx.invocation) !== undefined) {
      throw new RemoteError('deepseekChatImport/owner-only', 'only the owner may import DeepSeek chat exports', {})
    }
    return {
      maxUploadBytes: this.config.maxUploadBytes,
      maxSessions: this.config.maxSessions,
      account: this.ctx.get('deepseekAccount') !== undefined,
    }
  }

  private claim(): ImportClaim | undefined {
    if (this.active !== undefined) return undefined
    const controller = new AbortController()
    const { promise: settled, resolve: settle } = Promise.withResolvers<void>()
    this.active = { controller, settled }
    return {
      signal: controller.signal,
      release: () => {
        this.active = undefined
        settle()
      },
    }
  }
}

/**
 * Import an archive the caller has already written into the staging directory.
 *
 * The body is the small JSON `{ workspaceId, path }`. The answer is `202` with
 * `{ accepted: true }` as soon as the import is claimed: the import itself runs
 * in this process, not inside the request, so a caller that gives up waiting (or
 * a transport that drops the response) does not abort it. Read the outcome from
 * the `status` route; the last progress line is kept there as it runs.
 * @param handler - service operations behind the route.
 * @param request - the route request.
 * @returns `202` when accepted, `4xx` with a one-line outcome otherwise.
 */
async function serveFromPath(handler: UploadRouteHandler, request: Request): Promise<Response> {
  if ((request.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    return answerLines([failureLine('staging-failed', 'content type must be application/json')])
  }
  let body: unknown
  try {
    body = await request.json()
  } catch {
    body = undefined
  }
  const fields = (body ?? {}) as { workspaceId?: unknown, path?: unknown }
  const workspaceId = typeof fields.workspaceId === 'string' ? fields.workspaceId : ''
  const path = typeof fields.path === 'string' ? fields.path : ''
  if (workspaceId === '' || path === '') {
    return answerLines([failureLine('staging-failed', 'the body must name workspaceId and path')])
  }
  const claim = handler.claim()
  if (claim === undefined) return answerLines([failureLine('busy', 'another import is running')])
  const workspace = handler.workspace(workspaceId)
  if (workspace === undefined) {
    claim.release()
    return answerLines([failureLine('workspace-not-found', `workspace ${workspaceId} does not exist`)])
  }
  let archive: StagedArchive | undefined
  try {
    archive = await openStaged(handler.stagingDirectory, path, handler.maxUploadBytes)
  } catch (error) {
    claim.release()
    handler.failed(error)
    return answerLines([failureLine('staging-failed', String(error))])
  }
  if (archive === undefined) {
    claim.release()
    return answerLines([failureLine('too-large', `the archive exceeds ${handler.maxUploadBytes} bytes`)])
  }
  const opened = archive
  const startedAt = new Date().toISOString()
  lastRun = { at: startedAt, state: 'running', text: `正在导入 ${path}`, progress: null }
  // Deliberately not awaited: the import outlives this response.
  void (async () => {
    try {
      const value = await handler.import(
        opened.fd,
        workspace,
        (done, total) => {
          lastRun = { at: startedAt, state: 'running', text: `正在导入 ${path}`, progress: { done, total } }
        },
        claim.signal,
      )
      lastRun = {
        at: startedAt,
        state: 'ok',
        text: `导入完成：${value.sessionIds.length} 个会话`
          + (value.skipped.length === 0 ? '' : `，${value.skipped.length} 个跳过`)
          + (value.omittedByLimit === 0 ? '' : `，${value.omittedByLimit} 个超出上限`),
        progress: lastRun?.progress ?? null,
        value: {
          sessionIds: value.sessionIds,
          conversationCount: value.conversationCount,
          omittedByLimit: value.omittedByLimit,
          skipped: value.skipped,
        },
      }
    } catch (error) {
      const reason = error instanceof ExportSourceError ? error.reason : 'unknown'
      const message = error instanceof ExportSourceError ? error.message : String(error)
      lastRun = { at: startedAt, state: 'failed', text: `导入失败：${reason}（${message}）`, progress: lastRun?.progress ?? null, reason, message }
      handler.failed(error)
    } finally {
      await opened.close()
      claim.release()
    }
  })()
  return new Response(JSON.stringify({ accepted: true, path }), {
    status: 202, headers: { 'content-type': 'application/json' },
  })
}

/**
 * Open one archive already present in the staging directory.
 * @param directory - staging directory; a path outside it is refused.
 * @param path - archive path.
 * @param limit - largest accepted size, in bytes.
 * @returns the opened archive, or undefined when it exceeds `limit`.
 * @throws {ExportSourceError} `staging-failed` when the path escapes the directory or cannot be opened.
 */
async function openStaged(directory: string, path: string, limit: number): Promise<StagedArchive | undefined> {
  const root = resolve(directory)
  const target = resolve(path)
  if (target !== root && !target.startsWith(root + sep)) {
    throw new ExportSourceError('staging-failed', 'the archive path must be inside the staging directory')
  }
  const file = await open(target, 'r')
  try {
    const info = await file.stat()
    if (info.size > limit) {
      await file.close()
      return undefined
    }
    return {
      fd: file.fd,
      close: async () => {
        await file.close()
        // The archive was the caller's file, so it is removed once the import is done with it.
        await unlink(target).catch(() => undefined)
      },
    }
  } catch (error) {
    await file.close().catch(() => undefined)
    throw error
  }
}

function failureLine(reason: DeepseekChatImportFailureReason, message: string): DeepseekChatImportLine {
  return { type: 'outcome', outcome: { ok: false, error: { reason, message } } }
}

function answerLines(lines: readonly DeepseekChatImportLine[]): Response {
  const text = lines.map(line => `${JSON.stringify(line)}\n`).join('')
  return new Response(text, { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
}
