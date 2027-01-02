/**
 * Registers workspace browsing and selection in the sidebar, conversation and reusable picker.
 * Built-in actions use context menus. External React entries keep the Session menu slot.
 * @see [Session row actions](../../README.md#session-row-actions)
 */
import { IconEditOutlineRegular, IconTrashOutlineRegular, IconPinFillRegular, IconPinOutlineRegular, IconUnarchiveOutlineRegular, IconArchiveOutlineRegular, IconBranchOutlineRegular, IconCopyOutlineRegular, IconMailReadOutlineRegular, IconMailUnreadOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { SessionMenu } from './session-actions/SessionMenu.tsx'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type { Context } from '@deepseek-ai/cordis'
import type { SyncedConfig } from '@deepseek-ai/dsh-client-config/types'
import type { WorkspaceNavigationConfig } from '../types.ts'
import type { RemoteHostFacts } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionForkError } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  SessionActivity, WorkspaceArchiveError, WorkspaceId, WorkspaceSessionDeleteError, WorkspaceSnapshot,
} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { RemoteEndpoint } from '@deepseek-ai/dsh-api-remote-access/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
// Type-only: pulls the Controller service merges.
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the SlotRegistry service merge (ctx.slots).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
// Type-only: pulls the Session root standard-hook merge.
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
// Type-only: pulls the useSessionStatus root standard-hook merge.
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import {
  type ArchiveSessionInjected, type DirectoryFlowSlotName, type EditProjectDialogInjected, type ForkSessionInjected,
  menuOpenStateFactory, type PinSessionInjected, type SessionArchiveConfirmInjected, type SessionArchiveConfirmRequest,
  type DeleteSessionInjected, type SessionDeleteConfirmInjected,
  type RenameSessionInjected, type RowToast, type RowToastInjected, type RowToastState, type SessionRenameDialogInjected,
  type WorkspaceActionRequest, type SessionIdInjected, type WorkspaceBrowserInjected, type WorkspacePickerInjected,
} from './contract/slots.ts'
import { EditProjectDialog } from './EditProjectDialog.tsx'
import { createWorkspaceShortcutControls, installWorkspaceShortcuts } from './shortcuts.ts'
import { UiWorkspaceService } from './navigation.ts'
import { createWorkspaceViewStore } from './stores.ts'
import { WorkspaceBrowser } from './rows/WorkspaceBrowser.tsx'
import { ArchiveSessionRowButton, SessionArchiveConfirmDialog } from './session-actions/ArchiveSession.tsx'
import { SessionDeleteConfirmDialog } from './session-actions/DeleteSession.tsx'
import { derive } from './session-actions/derived.ts'
import { registerSessionMenus } from './session-actions/context-menus.tsx'
import { PinSessionRowButton } from './session-actions/PinSession.tsx'
import { SessionRenameDialog } from './session-actions/RenameSession.tsx'
import { RowActionToast } from './session-actions/RowActionToast.tsx'
import { registerToasts } from './toast/register.ts'
import { WorkspacePicker, WorkspacePickerFactory } from './WorkspacePicker.tsx'
import { en, ja, es, fr, de, ru, pt, zh, type WorkspaceKey } from './locales.ts'

export type { StartSessionOptions, UiWorkspace } from './navigation.ts'
export type {
  DirectoryFlowOwnerProps, DirectoryFlowSlotName, DirectoryPickingHooks, DirectoryPickingInjected,
  MenuOpenState, RowToast, SessionDragType, SessionRenameTarget, SessionRowOwnerProps, UseMenuOpenState, WorkspaceBrowserInjected,
  SessionRowScheduleOwnerProps,
  WorkspaceBrowserProps, WorkspaceHeaderActionOwnerProps,
  WorkspacePickerInjected, WorkspacePickerInput, WorkspacePickerProps,
} from './contract/slots.ts'
export type { WorkspaceKey } from './locales.ts'

/** Localized follow-up text for the existing archive notice. */
export interface ArchiveNotice {
  readonly text: string
  readonly tone: 'success' | 'warning'
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Replace the archive notice with a localized follow-up description.
     * @param sessionId - Session whose archive has succeeded.
     * @param next - fallback to the remaining notice providers.
     * @mode waterfall
     */
    'workspace/archive-notice'(sessionId: SessionId, next: () => Promise<ArchiveNotice | undefined>): Promise<ArchiveNotice | undefined>
    /**
     * Replace the archive notice when an admitted background operation fails.
     * @param sessionId - Session whose successful archive remains in effect.
     * @param text - localized failure and recovery guidance.
     * @mode emit
     */
    'workspace/archive-followup-failed'(sessionId: SessionId, text: string): void
    /**
     * Restore the plain archive notice when an announced follow-up ended without acting.
     * @param sessionId - Session whose successful archive remains in effect.
     * @mode emit
     */
    'workspace/archive-followup-settled'(sessionId: SessionId): void
    /**
     * Announce the Sessions one Workspace archive action archived. The action's own notice reports
     * only the count; listeners own any per-Session follow-up and report failures through
     * `workspace/archive-followup-failed`.
     * @param sessionIds - Sessions this action archived, in Workspace order; never empty.
     * @mode emit
     */
    'workspace/sessions-archived'(sessionIds: readonly SessionId[]): void
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface GlobalStandardProps {
    /** Selector hook over the pure Workspace Controller snapshot. */
    useWorkspaces: SnapshotSelectorHook<WorkspaceSnapshot>
    /** Whether the current Peer may call `action` on one Workspace resource. */
    useWorkspaceAccess: (workspaceId: WorkspaceId, action: RemoteEndpoint) => boolean
  }

  interface LocaleNamespaceMap {
    /** The workspace browsing region and pick/create flow copy. */
    workspace: WorkspaceKey
  }
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    workspaceOperation: unknown
    /** Recently viewed Sessions kept receiving history after leaving the main view. */
    recentViews: unknown
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'workspace'

/**
 * Required services (cordis fiber inject). The target slots are declared by
 * the ui-sidebar / ui-conversation applies, whose activation order relative
 * to this one is NOT constrained: dsh.client.inject edges are informational
 * (loading/prefetch metadata, never apply sequencing) and neither owner
 * provides a waitable service. apply therefore depends on each slot
 * declaration through `slots.inject()` instead of assuming order.
 * `uiSession:sessionStatus` provides the `useSessionStatus` hook the browser rows render with, so the plugin unloads
 * and reloads with it.
 */
export const inject = ['contextMenus',
  'slots', 'sessions', 'workspaces', 'locale', 'remote', 'remote:directoryPicker', 'layout', 'shortcuts', 'remoteAccess',
  'uiSession', 'uiSession:sessionStatus',
]

/**
 * Register the browser and picker once their slot declarations are on the
 * ledger. Inject factories return plain callbacks; data reads use the
 * framework's global hooks.
 * @param ctx - client root context.
 * @param config - Host-synced navigation configuration.
 */
export function apply(ctx: Context, config: SyncedConfig<WorkspaceNavigationConfig>): void {
  const sessions = ctx.sessions
  const workspaces = ctx.workspaces
  // One viewing-store instance, created here as ui-layout does for its layout
  // store: the browser declares the handle, and the UiWorkspace service writes
  // view order through the same instance the renderer hands the browser.
  const viewHandle = createWorkspaceViewStore()
  const viewInstance = viewHandle.create()
  const viewStore: typeof viewHandle = { ...viewHandle, create: () => viewInstance }

  // ── 跨面转发（app 级 overlay 只归整幅面）──────────────────────────────────
  // FP（navigation）只是主卡窗口里的侧栏：app 级 overlay 那一层不归它（ui-layout 的门），
  // 会话行的三条面在 FP 里因此没有落点。于是 FP 只发射意图，整幅面（workspace / standalone）
  // 读进来用自己的 store 重建那条面。词表与载荷形状见 @dshana/shared/shared-state.ts。
  const surfaceRole = forwardBridge()?.role
  const emitsOnly = surfaceRole === 'navigation'
  const landsIntent = surfaceRole === 'workspace' || surfaceRole === 'standalone'

  const rowToast = createSnapshotStore<RowToastState | null>(null)
  let toastSeq = 0
  /** 本面自己弹一条提示（落地端与独立面都走这里）。 */
  const raiseToast = (toast: RowToast): void => { rowToast.set({ ...toast, seq: ++toastSeq }) }
  const notify = (toast: RowToast): void => {
    if (emitsOnly) { emitIntent('row-toast', { notice: toast }); return }
    raiseToast(toast)
  }
  // The Edit workspace dialog answers one request at a time; a later request replaces an open one.
  const editProjectRequest = createSnapshotStore<WorkspaceId | null>(null)
  const requestProjectEdit = (workspaceId: WorkspaceId): void => {
    if (!ctx.remoteAccess.source('workspace', workspaceId, 'workspace/rename').getSnapshot()) return
    editProjectRequest.set(workspaceId)
  }
  const uiWorkspace = new UiWorkspaceService(
    ctx, ctx.remote.directoryPicker, workspaces, sessions, viewInstance.actions, notify, config.recentViewLimit,
    requestProjectEdit,
  )
  ctx.slots.provideRoot({
    hooks: { workspaces: workspaces.list },
    keyedHooks: {
      workspaceAccess: (workspaceId, action) => action === undefined
        ? undefined
        : ctx.remoteAccess.source('workspace', workspaceId, action),
    },
  })
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-workspace: dictionaries')
  const shortcutControls = createWorkspaceShortcutControls()
  // 重命名的两条发起路径（行菜单 / 快捷键）都经这里的 rename：发射端写成意图，
  // 落地端与独立面照旧走本地 store。
  const renameLocally = shortcutControls.rename
  const requestSessionRename = (sessionId: SessionId, currentTitle: string): void => {
    if (emitsOnly) { emitIntent('session-rename', { sessionId: String(sessionId), title: currentTitle }); return }
    renameLocally(sessionId, currentTitle)
  }

  const searchSessions: WorkspaceBrowserInjected['searchSessions'] = (request, signal) => sessions.searchStream(request, signal)

  // Stable per-surface occupancy sources (the renderer's hook cache keys by
  // source identity): true while the surface's directory-flow hole is filled.
  const flowSource = (hole: DirectoryFlowSlotName): HostObservable<boolean> => ({
    getSnapshot: () => ctx.slots.entries(hole).length > 0,
    subscribe: listener => ctx.slots.subscribe(hole, listener),
  })
  const browserFlowSource = flowSource('sidebar.workspaces.directoryFlow')
  // The header renders its action list, and makes room for it, only while the list holds an entry.
  const headerActionCount: HostObservable<number> = {
    getSnapshot: () => ctx.slots.entries('sidebar.workspaces.header.action').length,
    subscribe: listener => ctx.slots.subscribe('sidebar.workspaces.header.action', listener),
  }
  const hostInfo: HostObservable<RemoteHostFacts> = {
    getSnapshot: () => ctx.remote.$host,
    subscribe: listener => ctx.on('connection/reset', listener),
  }
  const pickerFlowSource = flowSource('conversation.hero.workspace.directoryFlow')
  const factoryFlowSource = flowSource('workspace.picker.directoryFlow')
  const dialogsFlowSource = flowSource('workspace.dialogs.directoryFlow')
  const openSession: WorkspaceBrowserInjected['open'] = (sessionId) => {
    uiWorkspace.openSession(sessionId)
  }
  // Registry-global sets as Sets, rebuilt only when the Workspace snapshot changes.
  const pinnedSet = derive(workspaces.list, snapshot => new Set<SessionId>(snapshot.pinnedSessionIds))
  const archivedSet = derive(workspaces.list, snapshot => new Set<SessionId>(snapshot.archivedSessionIds))
  const markSession = (sessionId: SessionId, unread: boolean): void => {
    ctx.uiSession.sessionStatus.mark(sessionId, unread).catch(() => { notify({ kind: 'readingFailed' }) })
  }
  // Plugin-private facts the row actions and their overlay surfaces share:
  // the pending rename request and the notice on display. Each business
  // writes through its own injected callback and the surface reads through
  // its bound hook.
  const renameRequest = derive(shortcutControls.state, state => state.renameTarget)
  const archiveRequest = createSnapshotStore<SessionArchiveConfirmRequest | null>(null)
  // 工作区重命名 / 删除的请求走上游的 workspaceActionRequest（定义见下面 requestWorkspaceAction）：
  // FP 里只发射意图，整幅面把意图落进同一份 store。
  const unarchiveSession = (sessionId: SessionId): void => {
    uiWorkspace.unarchiveSession(sessionId).catch((reason: unknown) => {
      console.warn('session unarchive rejected:', reason)
    })
  }
  const renameSession: SessionRenameDialogInjected['renameSession'] = async (sessionId, title) => {
    const result = await sessions.using(
      sessionId,
      { source: 'workspaceOperation' },
      reference => reference.binding.session.rename(title),
    )
    if (!result.ok) throw new Error(result.error.message)
  }
  const pinInjected = (): PinSessionInjected => ({
    hooks: { pinned: pinnedSet, archived: archivedSet },
    // Pin failures surface as a notice: nothing else on the surface moves, so
    // a silent failure would read as a dead action.
    pinSession: (sessionId) => {
      uiWorkspace.pinSession(sessionId).catch(() => { notify({ kind: 'pinFailed' }) })
    },
    unpinSession: (sessionId) => {
      uiWorkspace.unpinSession(sessionId).catch(() => { notify({ kind: 'unpinFailed' }) })
    },
  })
  ctx.on('workspace/archive-followup-failed', (sessionId, text) => {
    if (archivedSet.getSnapshot().has(sessionId)) notify({ kind: 'archived', sessionId, message: text, tone: 'warning' })
  })
  ctx.on('workspace/archive-followup-settled', (sessionId) => {
    if (archivedSet.getSnapshot().has(sessionId)) notify({ kind: 'archived', sessionId })
  })
  const archiveNotice = async (sessionId: SessionId, kind: 'archived' | 'stoppedAndArchived'): Promise<void> => {
    let message: ArchiveNotice | undefined
    try {
      message = await ctx.waterfall('workspace/archive-notice', sessionId, () => Promise.resolve(undefined))
    } catch (error) {
      console.warn('session archive notice unavailable:', error)
    }
    notify({ kind, sessionId, ...message === undefined ? {} : { message: message.text, tone: message.tone } })
  }
  const archiveInjected = (): ArchiveSessionInjected => ({
    hooks: { archived: archivedSet },
    // Archive preserves the log and the account position, so a quiet Session
    // needs no confirmation; the notice offers undo and the archived filter.
    // The Host's refusal for running work is the one case that asks first:
    // the confirmation names that work and offers to stop it.
    archiveSession: (sessionId) => {
      uiWorkspace.archiveSession(sessionId).then(() => archiveNotice(sessionId, 'archived')).catch((reason: unknown) => {
        const activity = activeSessionRefusal(reason)
        if (activity === undefined) {
          console.warn('session archive rejected:', reason)
          return
        }
        const displayTitle = sessions.list.getSnapshot().byId[sessionId]?.displayTitle ?? sessionId
        if (emitsOnly) {
          emitIntent('session-archive', { sessionId: String(sessionId), displayTitle, activity })
          return
        }
        archiveRequest.set({ sessionId, displayTitle, activity })
      })
    },
    unarchiveSession,
  })
  // 快捷键面用的 controls 同样是包装过的：FP 里按下重命名快捷键也不在本地开框。
  installWorkspaceShortcuts(ctx, uiWorkspace, { ...shortcutControls, rename: requestSessionRename },
    archiveInjected().archiveSession,
    (reason) => { notify({ kind: 'shortcutForkFailed', reason }) }, markSession)
  const archiveConfirmInjected = (): SessionArchiveConfirmInjected => ({
    hooks: { archiveRequest },
    settleSessionArchive: () => { archiveRequest.set(null) },
    stopAndArchiveSession: async (sessionId) => {
      await uiWorkspace.archiveSession(sessionId, { stopActivity: true })
      await archiveNotice(sessionId, 'stoppedAndArchived')
    },
  })
  // Deletion asks first because it cannot be undone. The dialog closes as soon
  // as it starts, the Sessions disappear while the Host deletes them, and a
  // notice reports the outcome; a Session already gone reads as deleted.
  const deleteInjected = (): DeleteSessionInjected => ({
    requestSessionDelete: (sessionId) => { uiWorkspace.requestSessionDelete(sessionId) },
  })
  const deleteConfirmInjected = (): SessionDeleteConfirmInjected => ({
    hooks: { deleteRequest: uiWorkspace.deleteRequest },
    settleSessionDelete: () => { uiWorkspace.deleteRequest.set(null) },
    deleteSession: (sessionId) => {
      uiWorkspace.deleteSession(sessionId).then(() => { notify({ kind: 'sessionDeleted' }) }).catch((reason: unknown) => {
        // Client plugin bundles do not share error-class identity, so the check goes by name.
        const code = reason instanceof Error && reason.name === 'WorkspaceSessionDeleteError'
          ? (reason as WorkspaceSessionDeleteError).rpcError.code
          : undefined
        if (code === 'session/not-found') {
          notify({ kind: 'sessionDeleted' })
          return
        }
        if (code === 'workspace/session-delete-busy') {
          notify({ kind: 'sessionDeleteBusy' })
          return
        }
        console.warn('session delete rejected:', reason)
        notify({ kind: 'sessionDeleteFailed' })
      })
    },
  })
  const forkInjected = (): ForkSessionInjected => ({
    forkSession: (sessionId) => {
      uiWorkspace.forkSession(sessionId, (childId) => {
        ctx.get('productAnalytics')?.track('branch_session_click', { session_id: childId, parent_session_id: sessionId, click_position: 'sidebar' })
      }, { allowMigration: false }).catch((error: unknown) => {
        if (error instanceof Error && error.name === 'SessionForkError'
          && (error as SessionForkError).rpcError.code === 'session/migration-required') {
          notify({ kind: 'forkRequiresOpen', sessionId })
        }
      })
    },
  })
  const sessionIdInjected = (): SessionIdInjected => ({
    copySessionId: async (sessionId) => {
      const copied = await writeClipboard(sessionId)
      notify({ kind: copied ? 'sessionIdCopied' : 'sessionIdCopyFailed' })
    },
  })
  const renameInjected = (): RenameSessionInjected => ({ requestSessionRename })
  const renameDialogInjected = (): SessionRenameDialogInjected => ({
    hooks: { renameRequest },
    settleSessionRename: shortcutControls.closeRename,
    renameSession,
  })
  const toastActions = {
    undoArchive: unarchiveSession,
    showArchived: () => { viewInstance.actions.setArchivedFilter('show') },
    openForkSource: (sessionId: SessionId) => {
      if (workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId)) {
        notify({ kind: 'archivedNotOpenable' })
        return
      }
      openSession(sessionId)
    },
  }
  registerToasts(ctx, viewStore, toastActions)
  const rowToastInjected = (): Pick<RowToastInjected, 'hooks' | 'dismissToast'> => ({
    hooks: { toast: rowToast },
    dismissToast: () => { rowToast.set(null) },
  })
  const workspaceActionRequest = createSnapshotStore<WorkspaceActionRequest | null>(null)
  /**
   * 落地端可能比发射端晚就绪（整幅面的 store 还在填）：列表里找不到就一直等到它出现。
   * 一次性动作不会重放（BroadcastChannel 不存历史），所以重试只能自己来。
   */
  const WORKSPACE_ACTION_RETRY_MS = 60_000
  const WORKSPACE_ACTION_RETRY_STEP_MS = 100
  let pendingWorkspaceAction: ReturnType<typeof setTimeout> | undefined
  /** 一次只留一个在等的动作：更晚会顶掉旧的，否则旧动作会顶掉用户刚打开的框。 */
  const cancelPendingWorkspaceAction = (): void => {
    if (pendingWorkspaceAction === undefined) return
    clearTimeout(pendingWorkspaceAction)
    pendingWorkspaceAction = undefined
  }
  ctx.effect(() => cancelPendingWorkspaceAction, 'ui-workspace: 撤掉在等的工作区动作')
  const requestWorkspaceDelete = (workspaceId: WorkspaceId, displayTitle: string): void => {
    const workspace = workspaces.list.getSnapshot().items.find(row => row.workspaceId === workspaceId)
    if (workspace === undefined || !ctx.remoteAccess.source('workspace', workspaceId, 'workspace/delete').getSnapshot()) return
    workspaceActionRequest.set({ action: 'delete', workspaceId, displayTitle })
  }
  const requestWorkspaceAction = (workspaceId: WorkspaceId, displayTitle: string, action: 'rename' | 'delete'): void => {
    cancelPendingWorkspaceAction()
    const apply = (): boolean => {
      const workspace = workspaces.list.getSnapshot().items.find(row => row.workspaceId === workspaceId)
      if (workspace === undefined || !ctx.remoteAccess.source('workspace', workspaceId, `workspace/${action}`).getSnapshot()) return false
      // FP 是主卡派生的窄文档：框在那里开只会铺满侧栏，改发意图由整幅面接管。
      if (emitsOnly) {
        emitIntent(action === 'rename' ? 'workspace-rename' : 'workspace-delete', { workspaceId: String(workspaceId), title: displayTitle })
        return true
      }
      if (action === 'rename') requestProjectEdit(workspaceId)
      else requestWorkspaceDelete(workspaceId, displayTitle)
      return true
    }
    if (apply()) return
    const deadline = Date.now() + WORKSPACE_ACTION_RETRY_MS
    const retry = (): void => {
      pendingWorkspaceAction = undefined
      if (apply() || Date.now() >= deadline) return
      pendingWorkspaceAction = setTimeout(retry, WORKSPACE_ACTION_RETRY_STEP_MS)
    }
    pendingWorkspaceAction = setTimeout(retry, WORKSPACE_ACTION_RETRY_STEP_MS)
  }

  // 落地端：帧到了就落（直投通道的落地面），用自己的 store 重建那条面。
  // 只认一次性动作（session-rename / session-archive / row-toast / 工作区两个框）；state 类 kind 不归本包。
  ctx.effect(() => {
    if (!landsIntent) return () => { /* 发射端与其它面不落地 */ }
    const bridge = forwardBridge()
    const registerLanding = bridge?.registerIntentLanding
    if (registerLanding === undefined) return () => { /* 桥不在就不参与 */ }
    const disposers = [
      registerLanding('session-rename', (value: any) => {
        if (!value || typeof value.sessionId !== 'string' || !value.sessionId) return
        renameLocally(SessionId(value.sessionId), typeof value.title === 'string' ? value.title : '')
      }),
      registerLanding('session-archive', (value: any) => {
        if (!value || typeof value.sessionId !== 'string' || !value.sessionId) return
        archiveRequest.set({
          sessionId: SessionId(value.sessionId),
          displayTitle: typeof value.displayTitle === 'string' && value.displayTitle ? value.displayTitle : value.sessionId,
          activity: Array.isArray(value.activity) ? value.activity : [],
        })
      }),
      registerLanding('row-toast', (value: any) => {
        if (!value || value.notice === null || typeof value.notice !== 'object') return
        raiseToast(value.notice as RowToast)
      }),
      // 工作区的两个框：FP 只发射，整幅面落地（0.4.0 起 rename 走上游的编辑项目对话框，delete 走删除确认框）。
      registerLanding('workspace-rename', (value: any) => {
        if (!value || typeof value.workspaceId !== 'string' || !value.workspaceId) return
        requestWorkspaceAction(value.workspaceId, typeof value.title === 'string' && value.title ? value.title : value.workspaceId, 'rename')
      }),
      registerLanding('workspace-delete', (value: any) => {
        if (!value || typeof value.workspaceId !== 'string' || !value.workspaceId) return
        requestWorkspaceAction(value.workspaceId, typeof value.title === 'string' && value.title ? value.title : value.workspaceId, 'delete')
      }),
    ]
    return () => { for (const dispose of disposers) dispose() }
  }, 'ui-workspace: 跨面意图的落地')

  const editProjectInjected = (): EditProjectDialogInjected => ({
    hooks: {
      editProjectRequest, directoryFlow: dialogsFlowSource, hostInfo,
      environments: workspaces.environments, unavailableDirectories: workspaces.unavailableDirectories,
    },
    settleEditProject: () => { editProjectRequest.set(null) },
    checkFolders: (resources) => { void workspaces.checkResources(resources) },
    insideInstallationDirectory: path => workspaces.insideInstallationDirectory(path),
    saveProject: async ({ workspaceId, defaultEnvironmentId }, change) => {
      if (change.title !== undefined) await workspaces.rename(workspaceId, change.title)
      if (change.resources === undefined) return
      if (change.acceptInstallationDirectory === true) {
        await workspaces.updateEnvironment(defaultEnvironmentId, change.resources, { acceptInstallationDirectory: true })
      } else await workspaces.updateEnvironment(defaultEnvironmentId, change.resources)
      // A blank Session stays in the folder it was created in, so the New Session page moves to the main folder.
      uiWorkspace.realignBlank(workspaceId)
    },
  })
  ctx.slots.inject('contextMenu.icon', function* () {
    for (const [key, Icon] of Object.entries({
      'workspace.rename': IconEditOutlineRegular, 'workspace.delete': IconTrashOutlineRegular,
      'workspace.pin': IconPinOutlineRegular, 'workspace.unpin': IconPinFillRegular,
      'workspace.archive': IconArchiveOutlineRegular, 'workspace.unarchive': IconUnarchiveOutlineRegular,
      'workspace.fork': IconBranchOutlineRegular, 'workspace.copy': IconCopyOutlineRegular,
      'workspace.markRead': IconMailReadOutlineRegular, 'workspace.markUnread': IconMailUnreadOutlineRegular,
    })) yield ctx.slots.register({ name: 'contextMenu.icon', key }, Icon)
  })
  ctx.effect(() => ctx.contextMenus.register({
    id: 'workspace.edit', target: 'workspace', order: 100,
    resolve: ({ workspaceId }) => ctx.remoteAccess.source('workspace', workspaceId, 'workspace/rename').getSnapshot()
      ? [{ id: 'edit', label: ctx.locale.bind(NS)('project.edit'), icon: { key: 'workspace.rename' }, run: () => { requestWorkspaceAction(workspaceId, '', 'rename') } }] : [],
  }), 'workspace: edit project menu action')
  ctx.effect(() => ctx.contextMenus.register({
    id: 'workspace.delete', target: 'workspace', order: 300,
    resolve: ({ workspaceId, displayTitle }) => ctx.remoteAccess.source('workspace', workspaceId, 'workspace/delete').getSnapshot()
      ? [{ id: 'delete', label: ctx.locale.bind(NS)('delete.workspace'), icon: { key: 'workspace.delete' }, danger: true, separatorBefore: true,
        run: () => { requestWorkspaceAction(workspaceId, displayTitle, 'delete') } }] : [],
  }), 'workspace: delete menu action')
  // Archives every unarchived Session of the Workspace regardless of the current
  // list filter; a Host refusal for running work archives none of them.
  const archiveAllSessions = (workspaceId: WorkspaceId): void => {
    uiWorkspace.archiveAllSessions(workspaceId).then((archived) => {
      notify({ kind: 'workspaceSessionsArchived', count: archived.length })
      if (archived.length > 0) ctx.emit('workspace/sessions-archived', archived)
    }).catch((reason: unknown) => {
      // Client plugin bundles do not share error-class identity, so the check goes by name.
      const failure = reason instanceof Error && reason.name === 'WorkspaceArchiveError'
        ? (reason as WorkspaceArchiveError).rpcError
        : undefined
      if (failure?.code === 'workspace/sessions-active') {
        notify({ kind: 'workspaceSessionsActive', count: failure.details.sessions.length })
        return
      }
      console.warn('workspace sessions archive rejected:', reason)
      notify({ kind: 'workspaceSessionsArchiveFailed' })
    })
  }
  ctx.effect(() => ctx.contextMenus.register({
    id: 'workspace.archiveAllSessions', target: 'workspace', order: 250,
    resolve: ({ workspaceId }) => {
      if (!ctx.remoteAccess.source('workspace', workspaceId, 'workspace/archiveAllSessions').getSnapshot()) return []
      const snapshot = workspaces.list.getSnapshot()
      const archived = new Set(snapshot.archivedSessionIds)
      const members = snapshot.items.find(row => row.workspaceId === workspaceId)?.sessionIds ?? []
      return [{ id: 'archiveAllSessions', label: ctx.locale.bind(NS)('menu.archiveAllSessions'),
        icon: { key: 'workspace.archive' }, disabled: members.every(id => archived.has(id)),
        run: () => { archiveAllSessions(workspaceId) } }]
    },
  }), 'workspace: archive sessions menu action')
  const browserInjected = (): WorkspaceBrowserInjected => ({
    settleWorkspaceAction: () => { workspaceActionRequest.set(null) },
    // Explicit group actions keep their target; unscoped New Session inherits
    // the current Session Workspace before the recent-Workspace fallback.
    // 没有工作区时上游会走 clearMain：清掉主视图占用、把 dsh.sessions.current 写成空，界面回到
    // 「选工作台」那屏。这一步要显式宣告：空选中不是一次通常的选中变化，另一面（主卡）靠它才会
    // 跟着回初始页。也不能只靠本地存储：本面的 store 只在启动时 hydrate 一次、之后不跟外部变化，
    // 它内存里那份值可能本来就是空，set({}) 在它自己看等于没变，不会写下去，也就没有 storage 事件。
    startSession: (workspaceId, options) => {
      uiWorkspace.startSession(workspaceId, options)
      if (workspaceId === undefined && workspaces.list.getSnapshot().items.length === 0) {
        emitIntent('selection', { sessionId: null })
      }
    },
    open: openSession,
    searchSessions,
    searchResultLimit: sessions.searchResultLimit,
    requestSessionRename,
    notifyArchivedNotOpenable: () => { notify({ kind: 'archivedNotOpenable' }) },
    deleteWorkspace: async (workspaceId) => { await workspaces.delete(workspaceId) },
    insertWorkspaceBefore: async (workspaceId, beforeWorkspaceId) => {
      await workspaces.insertBefore(workspaceId, beforeWorkspaceId)
    },
    unarchiveSession: async (sessionId) => { await uiWorkspace.unarchiveSession(sessionId) },
    createWorkspace: input => workspaces.create(input),
    requestSearch: shortcutControls.search,
    requestAddWorkspace: shortcutControls.add,
    closeAddWorkspace: shortcutControls.closeAdd,
    setDirectoryBusy: shortcutControls.directoryBusy,
    hooks: { workspaceActionRequest, contextMenuOpener: ctx.contextMenus.opener, directoryFlow: browserFlowSource, hostInfo,
      headerActionCount,
      searchRetryMs: config.searchRetryMs, searchRetryMaxMs: config.searchRetryMaxMs,
      workspaceShortcuts: shortcutControls.state, shortcuts: ctx.shortcuts.catalog },
  })
  const pickerInjected = (directoryFlow: HostObservable<boolean>) => (): WorkspacePickerInjected => ({
    createWorkspace: input => workspaces.create(input),
    hooks: { directoryFlow },
  })
  // Each registration declares its owned children in the same call; slot
  // injection follows both the owner and declaration HMR lifetimes.
  ctx.slots.inject('sidebar.workspaces', () => ctx.slots.register(
    {
      name: 'sidebar.workspaces',
      children: {
        'sidebar.workspaces.directoryFlow': { kind: 'single', scope: 'root' },
        'sidebar.workspaces.header.action': { kind: 'list', scope: 'root' },
        'sidebar.workspaces.session.row.action': { kind: 'list', scope: 'root' },
        'sidebar.session.row.leading': { kind: 'list', scope: 'root', inline: true },
        'sidebar.session.row.trailing': { kind: 'list', scope: 'root', inline: true },
        'sidebar.session.row.hover': { kind: 'list', scope: 'root' },
      },
      store: viewStore,
      inject: browserInjected,
      locale: NS,
    },
    WorkspaceBrowser,
  ))
  ctx.slots.inject('contextMenu.content', () => ctx.slots.register({
    name: 'contextMenu.content', key: 'session',
    children: { 'sidebar.workspaces.session.menu.item': {
      kind: 'list', scope: 'root', inject: { hooks: { menuOpenState: menuOpenStateFactory, shortcuts: ctx.shortcuts.catalog } },
    } },
  }, SessionMenu))
  registerSessionMenus(ctx, {
    ...pinInjected(), ...archiveInjected(), ...renameInjected(), ...forkInjected(), ...sessionIdInjected(),
    ...deleteInjected(), markSession,
  })
  ctx.slots.inject('sidebar.workspaces.session.row.action', function* () {
    yield ctx.slots.register({ name: 'sidebar.workspaces.session.row.action', id: 'archive', order: 100, locale: NS, inject: archiveInjected }, ArchiveSessionRowButton)
    yield ctx.slots.register({ name: 'sidebar.workspaces.session.row.action', id: 'pin', order: 200, locale: NS, inject: pinInjected }, PinSessionRowButton)
  })
  // The surfaces the actions raise live in the frame-wide layer: they must
  // outlive the row menu the action sat in.
  ctx.slots.inject('shell.overlay', function* () {
    yield ctx.slots.register({
      name: 'shell.overlay', id: 'workspace.session-rename', locale: NS, inject: renameDialogInjected,
    }, SessionRenameDialog)
    yield ctx.slots.register({
      name: 'shell.overlay', id: 'workspace.session-archive', locale: NS, inject: archiveConfirmInjected,
    }, SessionArchiveConfirmDialog)
    yield ctx.slots.register({
      name: 'shell.overlay', id: 'workspace.session-delete', locale: NS, inject: deleteConfirmInjected,
    }, SessionDeleteConfirmDialog)
    yield ctx.slots.register({
      name: 'shell.overlay', id: 'workspace.row-toast', inject: rowToastInjected,
      children: { 'workspace.toast': { kind: 'keyed', scope: 'root' } },
    }, RowActionToast)
    yield ctx.slots.register({
      name: 'shell.overlay', id: 'workspace.edit-project', locale: NS, inject: editProjectInjected,
      children: { 'workspace.dialogs.directoryFlow': { kind: 'single', scope: 'root' } },
    }, EditProjectDialog)
  })
  ctx.slots.inject('conversation.hero.workspace', () => ctx.slots.register(
    {
      name: 'conversation.hero.workspace',
      children: { 'conversation.hero.workspace.directoryFlow': { kind: 'single', scope: 'root' } },
      inject: pickerInjected(pickerFlowSource),
      locale: NS,
    },
    WorkspacePicker,
  ))
  // The reusable picker depends on no other declaration, so the definition
  // and its directory-flow hole live for this plugin's lifetime.
  ctx.slots.registerFactory({
    name: 'workspace.picker',
    scope: 'root',
    children: { 'workspace.picker.directoryFlow': { kind: 'single', scope: 'root' } },
    inject: pickerInjected(factoryFlowSource),
    locale: NS,
  }, WorkspacePickerFactory)
}

/**
 * The activity a Host `workspace/session-active` refusal reported, or nothing
 * for any other failure. The class identity check goes by name: client plugin
 * bundles do not share error-class identity.
 */
function activeSessionRefusal(reason: unknown): readonly SessionActivity[] | undefined {
  if (!(reason instanceof Error) || reason.name !== 'WorkspaceArchiveError') return undefined
  const { rpcError } = reason as WorkspaceArchiveError
  return rpcError.code === 'workspace/session-active' ? rpcError.details.activity : undefined
}

// ── 跨面转发用到的宿主桥面（壳页挂在 window.__DSHANA__；缺失即整条不参与）───────────
// 只列本包用到的几格：三个一次性意图的读写/订阅/清空。词表与载荷归一在宿主侧
// （@dshana/shared/shared-state.ts），这里只按字面用 kind。
interface ForwardBridge {
  readonly role?: string
  /** 已上直投通道：指名投递 / 登记落地（旧三件名随迁移删除）。 */
  publishIntent?(kind: string, value: unknown): Promise<{ delivered: number }>
  registerIntentLanding?(kind: string, handler: (payload: unknown) => void): () => void
}

function forwardBridge(): ForwardBridge | undefined {
  const bridge = (globalThis as { __DSHANA__?: ForwardBridge }).__DSHANA__
  return bridge !== null && typeof bridge === 'object' ? bridge : undefined
}

/** 发一条意图（发射端用；桥不在或写失败就当没发出去）。 */
function emitIntent(kind: string, value: unknown): void {
  const written = forwardBridge()?.publishIntent?.(kind, value)
  if (written !== undefined) void written.catch(() => { /* 发不出去则本次不发 */ })
}
