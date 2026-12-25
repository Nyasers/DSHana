/** Native desktop file operations after verification through the Host filesystem. */
import { hostname } from 'node:os'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-fs'
import { canOpenNativePath, nativeFileManager, nativeFileApplications, openNativeFileApplication, openNativeAssociatedPath, revealNativePath } from '@deepseek-ai/dsh-native-command'
import type { NativeFileApplication } from '@deepseek-ai/dsh-native-command/types'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { DesktopFileOpenRequest, DesktopFileOpenValue } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Verified file-opening actions on the serving desktop. */
    desktopFiles: DesktopFiles
  }
}

/** Host integrations replaceable by direct unit tests. */
export interface DesktopFileIntegrations {
  /** Native default-application handoff. */
  readonly openPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native file-association query. */
  readonly fileApplications?: typeof nativeFileApplications
  /** Explicit registered-application handoff. */
  readonly openFileApplication?: typeof openNativeFileApplication
  /** Native file-manager handoff. */
  readonly revealPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native handoff availability probe. */
  readonly canOpenPath?: () => boolean
}

/** Verified open, reveal, and file-association queries on the Host desktop. */
export class DesktopFiles extends TypertRemoteService {
  static inject = ['fs']

  private readonly openPath: (path: string, signal: AbortSignal) => Promise<void>
  private readonly fileApplications: typeof nativeFileApplications
  private readonly openFileApplication: typeof openNativeFileApplication
  private readonly revealPath: (path: string, signal: AbortSignal) => Promise<void>
  private readonly canOpenPath: () => boolean

  /**
   * @param ctx - Host context carrying the composed filesystem.
   * @param config - optional deployment override for desktop opener detection.
   * @param internals - native command implementations.
   */
  constructor(ctx: Context, config: { readonly nativeOpen?: boolean }, internals: DesktopFileIntegrations = {}) {
    super(ctx, 'desktopFiles')
    this.fileApplications = internals.fileApplications ?? nativeFileApplications
    this.openFileApplication = internals.openFileApplication ?? openNativeFileApplication
    this.openPath = internals.openPath ?? openNativeAssociatedPath
    this.revealPath = internals.revealPath ?? revealNativePath
    this.canOpenPath = internals.canOpenPath
      ?? (() => config.nativeOpen ?? (internals.openPath !== undefined || canOpenNativePath()))
  }

  /**
   * Report whether this deployment can hand a Host path to a native desktop.
   * @returns true when the matching open operation is available.
   */
  @Remote
  canOpen(): boolean {
    return this.canOpenPath()
  }

  /**
   * Describe the serving desktop for authenticated file-action routes.
   * @returns Host name, configured availability, and platform-specific file-manager behavior.
   */
  hostDesktop(): { name: string; available: boolean; fileManager: 'finder' | 'explorer' | 'directory' | null } {
    const fileManager = nativeFileManager()
    return { name: hostname(), available: fileManager !== null && this.canOpenPath(), fileManager }
  }

  /**
   * Verify one path through the composed filesystem and open it on the Host desktop.
   * @param request - Host path, already resolved by a Session-aware caller, and the requested action.
   * @param signal - caller lifetime; abort terminates the native command.
   * @returns confirmation after the native opener accepts the path.
   * @throws RemoteError when the request is invalid, has no verified Host mapping, is cancelled, or the opener fails.
   */
  @Remote
  async open(
    request: DesktopFileOpenRequest,
    signal: AbortSignal,
  ): Promise<DesktopFileOpenValue> {
    try {
      const path = await this.verifyDesktopPath(request.path, signal)
      if (request.action === 'reveal') await this.revealPath(path, signal)
      else if (request.application !== undefined) await this.openFileApplication(path, request.application, signal)
      else await this.openPath(path, signal)
      return { opened: true }
    } catch (error: unknown) {
      if (signal.aborted) throw new RemoteError('gateway/cancelled', 'path open was aborted', {})
      if (error instanceof RemoteError) throw error
      throw new RemoteError(
        'gateway/internal',
        'path open failed',
        {},
        { cause: error },
      )
    }
  }

  /**
   * dshana 覆盖层：本形态不端出 OS 关联的「打开方式」，恒返回空表。
   *
   * 原实现从服务端桌面查当前文件处理器（`canOpenPath` → `verifyDesktopPath` → `fileApplications`），
   * 那批应用会把工作区状态与索引写进 `~`，而受管运行时把 `~` 换成了宿主分配的 `.runtime-tmp`。
   * 空表的效果：文件控件因此只留「显示文件位置」（OpenTargetButton 的 footer 项，client 硬编码，
   * 不经过本接口）。要恢复时从 vendor 镜像取回原实现。
   * @param _request - 原为 Host 文件系统语法的文件路径（本形态不再使用）。
   * @param _signal - 原为调用方生命周期（本形态不再使用）。
   * @returns 空表。
   */
  @Remote
  async applications(
    _request: { readonly path: string }, _signal: AbortSignal,
  ): Promise<readonly NativeFileApplication[]> {
    return []
  }

  private async verifyDesktopPath(path: string, signal: AbortSignal): Promise<string> {
    if (path.length === 0) throw new RemoteError('gateway/bad-request', 'A non-empty file path is required', {})
    signal.throwIfAborted()
    const hostPath = resolve(path)
    const { fs } = this.ctx
    const mapped = fs.processPathFromHostPath(hostPath)
    if (mapped === undefined || fs.processPath(await fs.resolve(mapped, { signal })) !== hostPath) {
      throw new RemoteError('gateway/bad-request', 'Path has no verified Host path', {})
    }
    signal.throwIfAborted()
    return hostPath
  }
}
