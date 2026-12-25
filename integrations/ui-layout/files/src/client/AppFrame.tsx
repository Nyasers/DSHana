/**
 * Three-column shell frame, registered into the built-in 'root' slot (the web
 * shell renders only 'root'). Owns the grid tracks (sidebar | center |
 * rightbar), the drag handles (pointer capture + rAF throttle), the column
 * solve (columns.ts), and the child-slot render decisions: the sidebar slot
 * receives live parameters from that solve. The root-scoped main slot selects
 * the Conversation or a global panel. Each column occupant owns its Session
 * binding and reports the geometry it needs.
 *
 * The right column is a track, not a box: its occupant draws its panel anchored
 * to the frame's right edge at the resolved normal width, and the
 * track only decides whether the centre makes room for it. The occupant reports
 * shown/track/fullscreen through `ctx.layout`; fullscreen keeps the reported
 * track but hides the outer resize handle. Everything arrives through the framework
 * shares — zero cordis or framework imports, zero self-made hooks.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type {
  HostObservable, InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime, PropsStore,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import { CENTER_MIN, clampWidth, computeColumns, RIGHTBAR_DEFAULT_RATIO, RIGHTBAR_MAX_RATIO, RIGHTBAR_MIN, SIDEBAR_AUTO_COLLAPSE, SIDEBAR_COLLAPSED, SIDEBAR_DEFAULT, SIDEBAR_DRAWER_BREAKPOINT } from './columns.ts'
import { DocumentTitle } from './DocumentTitle.tsx'
import type { MainPanelId } from './service.ts'
import type { createLayoutStore } from './stores.ts'
import css from './AppFrame.module.css'

/** Browser posture and sidebar occupancy supplied by the root registration. */
export interface AppFrameInjected {
  hooks: {
    foldedLandscape: HostObservable<boolean>
    /** Whether a plugin occupies the `sidebar` slot; an unoccupied frame reserves no sidebar column. */
    sidebarOccupied: HostObservable<boolean>
  }
}

/** Full composed props: runtime, child slots, store, locale, and injected posture. */
export type AppFrameProps =
  & PropsRuntime<'root'>
  & PropsRenderSlots<'sidebar' | 'main' | 'rightbar' | 'shell.bottom' | 'shell.overlay' | 'shell.leading'>
  & PropsStore<ReturnType<typeof createLayoutStore>>
  & PropsLocale<'common'>
  & InjectFace<AppFrameInjected>

/**
 * Inert attribute props. React 18 forwards `inert` only as a string, and React 19 treats an empty
 * string as false; a non-empty string sets the attribute under both. Typed `object` because React 18's
 * DOM types omit `inert` and React 19's declare it boolean.
 */
function inertProps(inert: boolean): object {
  return inert ? { inert: 'inert' } : {}
}

/** Center column grid item (session-body building block). */
function CenterColumn(props: { children?: ReactNode; inert: boolean }) {
  return <div className={css.centerCol} {...inertProps(props.inert)}>{props.children}</div>
}

/** Subscribe to the main key without subscribing the column frame to each panel id. */
function MainPanel({ usePanelInfo, renderSlot }: Pick<PropsRuntime<'root'>, 'usePanelInfo'> & PropsRenderSlots<'main'>) {
  const panelId = usePanelInfo(info => info.activePanelId)
  return <div className={css.mainPanel} data-global-panel={panelId !== null || undefined}>
    {renderSlot('main', {}, { entryKey: panelId ?? 'conversation' })}
  </div>
}

/**
 * Right column grid item. Zero-width unless the occupant asked for a track; the
 * occupant's panel is positioned against the column's right edge, which never
 * moves, so it can hang over the centre when there is no track.
 */
function RightbarColumn(props: { children?: ReactNode; inert: boolean }) {
  return <div className={css.rightbarCol} data-rightbar-col {...inertProps(props.inert)}>{props.children}</div>
}

/**
 * One drag handle: pointer capture, rAF-throttled dx reports against the drag-start origin.
 * A press that never leaves its origin reports nothing, so it cannot replace a
 * width preference with the rendered drag base.
 * `side` keys the hover-reveal CSS to the owning column.
 */
function DragHandle(props: { side: 'sidebar' | 'rightbar'; left: number; onStart: () => void; onDrag: (dx: number) => void; onEnd: () => void }) {
  const [dragging, setDragging] = useState(false)
  const origin = useRef(0)
  const latest = useRef(0)
  const moved = useRef(false)
  const frame = useRef<number | null>(null)
  const capture = useRef<{ element: HTMLDivElement; id: number } | null>(null)
  const callbacks = useRef({ onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd })
  callbacks.current = { onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd }

  const endDrag = useCallback(() => {
    const active = capture.current
    if (active === null) return
    capture.current = null
    if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null }
    if (active.element.hasPointerCapture(active.id)) active.element.releasePointerCapture(active.id)
    setDragging(false)
    callbacks.current.onEnd()
  }, [])
  useEffect(() => endDrag, [endDrag])

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || capture.current !== null) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    capture.current = { element: e.currentTarget, id: e.pointerId }
    origin.current = e.clientX
    latest.current = e.clientX
    moved.current = false
    callbacks.current.onStart()
    setDragging(true)
  }, [])
  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id !== e.pointerId) return
    latest.current = e.clientX
    if (e.clientX !== origin.current) moved.current = true
    if (!moved.current) return
    frame.current ??= requestAnimationFrame(() => {
      frame.current = null
      callbacks.current.onDrag(latest.current - origin.current)
    })
  }, [])
  const onPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id !== e.pointerId) return
    if (moved.current || e.clientX !== origin.current) callbacks.current.onDrag(e.clientX - origin.current)
    endDrag()
  }, [endDrag])
  const onPointerCancel = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id === e.pointerId) endDrag()
  }, [endDrag])

  return (
    <div
      className={css.handle}
      style={{ left: props.left }}
      data-side={props.side}
      data-dragging={dragging || undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onPointerCancel}
    />
  )
}

/** The three-column frame (see module doc). */
export function AppFrame({
  useStore,
  useSessions,
  usePanelInfo,
  useFoldedLandscape,
  useSidebarOccupied,
  actions,
  renderSlot,
  t,
}: AppFrameProps) {
  const layoutInfo = useStore(state => state.layoutInfo)
  const frameRef = useRef<HTMLDivElement | null>(null)
  const viewport = layoutInfo.viewportWidth
  const foldedLandscape = useFoldedLandscape(matches => matches)
  const sidebarOccupied = useSidebarOccupied(occupied => occupied)

  // 本页属于哪一个「面」，由壳页（packages/ui/src/app-shell.ts）在注入 DSH 前发布的宿主桥给出；
  // 桥未发布时认不出面，按上游本来的整幅 UI 退。
  const role = (window as { __DSHANA__?: { role?: string } }).__DSHANA__?.role
  const ROLE_SURFACES: Record<string, string> = {
    navigation: 'navigation',
    settings: 'settings',
    standalone: 'standalone',
    workspace: 'workspace',
    // 会话流：中列 + 右列，没有侧栏轨（见下方渲染分支）。输入卡保留，可直接在该 DSH
    // 会话里打字。
    stream: 'stream',
  }
  const surface = ROLE_SURFACES[role ?? ''] ?? 'standalone'

  // 跨面主面板：本面（workspace）接收 FP 侧栏选中的而行（FP 整面只有侧栏、没有中列，
  // 面板页只能由本面打开）。走面间直投通道的通用落地面：登记一件回调，帧到了就落地；
  // 首挂的快照帧会把当前值送过来，所以不再自己读一次快照。FP 不在场时本面不动。
  useEffect(() => {
    if (surface !== 'workspace') return
    const bridge = (window as {
      __DSHANA__?: {
        registerIntentLanding?: (kind: string, handler: (payload: unknown) => void) => () => void
      }
    }).__DSHANA__
    const register = bridge?.registerIntentLanding
    if (register === undefined) return
    let applied: string | null | undefined
    const off = register('panel-view', (payload) => {
      const panelId = (payload as { panelId?: string | null } | null)?.panelId ?? null
      if (panelId === applied) return
      applied = panelId
      try {
        actions.selectPanel(panelId as MainPanelId | null)
      } catch (error: unknown) {
        // 面板条目还没挂上（本面刚起）或已被摘掉：保持当前选中。
        console.warn('[dshana/ui-layout] 跨面面板没能落地。', error)
      }
    })
    return () => { off() }
  }, [surface, actions])

  // Track the frame's own box (not the window): rAF-throttled ResizeObserver.
  useLayoutEffect(() => {
    const el = frameRef.current
    /* v8 ignore next -- the ref is always attached by effect time: the frame div renders unconditionally. */
    if (el === null) return
    let raf: number | null = null
    let disposed = false
    const measure = () => {
      const width = el.getBoundingClientRect().width
      if (width > 0) actions.setViewportWidth(width)
    }
    measure()
    const observer = new ResizeObserver(() => {
      if (disposed) return
      raf ??= requestAnimationFrame(() => {
        raf = null
        measure()
      })
    })
    observer.observe(el)
    return () => {
      disposed = true
      observer.disconnect()
      if (raf !== null) cancelAnimationFrame(raf)
    }
  }, [actions])

  // 「本面有没有侧栏轨」（columns.ts 第四参）与「侧栏是不是收起」（sidebar === 0 → 56px 图标轨）
  // 是两件事，别混用：workspace / settings 本来就没有自己的侧栏轨；navigation（FP）整页就是侧栏；
  // stream 没有侧栏轨、但保留右列（取出到黑板 / 拆窗的会话卡要能开右栏）；只有 standalone
  // （default 面）有轨且可收起。收起状态按上游语义算——
  // 窄幅看 narrowExpanded（toggle 只翻它），宽幅看 sidebar === 0（toggle 在 0 与默认宽之间切）。
  // 上游的 drawer（窄幅抽屉）与 centeredSidebar（折叠屏居中）也只对有轨的 standalone 面成立。
  const sidebarPresent = surface === 'standalone'
  const narrow = sidebarPresent && viewport < SIDEBAR_AUTO_COLLAPSE
  const windowsTitlebar = document.documentElement.hasAttribute('data-windows-titlebar')
  const drawer = sidebarPresent && sidebarOccupied && viewport < SIDEBAR_DRAWER_BREAKPOINT && !windowsTitlebar
  const centeredSidebar = sidebarPresent && foldedLandscape && viewport >= SIDEBAR_DRAWER_BREAKPOINT
  const sidebarCollapsed = sidebarPresent && (!sidebarOccupied || (narrow ? !layoutInfo.narrowExpanded : layoutInfo.sidebar === 0))
  const drawerOpen = drawer && !sidebarCollapsed
  // Entering drawer mode from a collapsed rail hides the backing immediately.
  const [sidebarTransition, setSidebarTransition] = useState({ drawer, collapsed: sidebarCollapsed, instant: true })
  if (sidebarTransition.drawer !== drawer || sidebarTransition.collapsed !== sidebarCollapsed) {
    setSidebarTransition({ drawer, collapsed: sidebarCollapsed, instant: drawer && sidebarCollapsed && sidebarTransition.collapsed })
  }
  const sidebarPreference = sidebarCollapsed
    ? 0
    : layoutInfo.sidebar === 0 ? SIDEBAR_DEFAULT : layoutInfo.sidebar
  const frameSidebarPreference = sidebarPresent ? sidebarPreference : 0
  const rightbarPreference = layoutInfo.rightbar ?? viewport * RIGHTBAR_DEFAULT_RATIO
  // Desktop reopen controls occupy the frame's shell.leading seat (macOS) or
  // the Windows caption row; neither platform keeps an icon rail.
  const darwin = document.documentElement.dataset.platform === 'darwin'
  const collapsedWidth = !sidebarOccupied || drawer || darwin || windowsTitlebar ? 0 : SIDEBAR_COLLAPSED
  // Opening on a narrow frame collapses the left sidebar. Eligibility must
  // include that space before the occupant's first shown report arrives.
  // 第四参是「收起时的轨道宽」：本面无侧栏轨（非 standalone）时取 0，该面的侧栏轨道整条
  // 消失；standalone 用上游的 collapsedWidth（桌面平台为 0，其余是 56px 图标轨）。
  const closedWidth = sidebarPresent ? collapsedWidth : 0
  const normal = computeColumns(
    viewport, !layoutInfo.rightbarShown && narrow ? 0 : frameSidebarPreference, rightbarPreference, closedWidth, centeredSidebar,
  )
  const cols = computeColumns(
    viewport, drawer ? 0 : frameSidebarPreference, layoutInfo.rightbarTrack ? rightbarPreference : 0, closedWidth, centeredSidebar,
  )
  const colsRef = useRef(cols)
  colsRef.current = cols
  const rightbarWidth = useRef(normal.rightbar)
  rightbarWidth.current = normal.rightbar

  // The drag base is the rendered width captured at drag start (grabbing a
  // concession-clamped panel must not jump back to the stored preference);
  // it stays frozen for the whole gesture so dx deltas do not compound.
  const sidebarBase = useRef(0)
  const rightbarBase = useRef(0)
  // Track-level transitions pause for the whole gesture: eased tracks would
  // detach the column edge from the pointer (AppFrame.module.css).
  const [dragging, setDragging] = useState(false)
  // Track easing is scoped to discrete open/close and fold changes: data-animating
  // goes up when the sidebar presentation or the rightbar track flips and comes down
  // at transition end (timeout as the reduced-motion/covered-frame fallback).
  // Steady-state viewport updates stay instant (AppFrame.module.css), and so
  // does a toggle arriving together with a viewport change — that is the
  // responsive auto-collapse firing mid window-resize, where easing would
  // chase the live window edge. The counter restarts the settle window when a
  // re-toggle interrupts a running transition.
  const [animating, setAnimating] = useState(0)
  const trackToggle = `${sidebarCollapsed}:${layoutInfo.rightbarTrack}:${centeredSidebar}`
  const previousToggle = useRef(trackToggle)
  const previousViewport = useRef(viewport)
  // Arm the transition before child layout effects measure the new column widths.
  const animateTracks = previousViewport.current === viewport && (animating > 0 || previousToggle.current !== trackToggle)
  useLayoutEffect(() => {
    const viewportChanged = previousViewport.current !== viewport
    previousViewport.current = viewport
    if (viewportChanged) {
      previousToggle.current = trackToggle
      setAnimating(0)
      return
    }
    if (previousToggle.current === trackToggle) return
    previousToggle.current = trackToggle
    setAnimating(token => token + 1)
  }, [trackToggle, viewport])
  useEffect(() => {
    if (animating === 0) return
    const frame = frameRef.current
    /* v8 ignore next -- the ref is always attached by effect time: the frame div renders unconditionally. */
    if (frame === null) return
    const settle = () => { setAnimating(0) }
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target === frame && event.propertyName === 'grid-template-columns') settle()
    }
    frame.addEventListener('transitionend', onTransitionEnd)
    const timer = setTimeout(settle, 600)
    return () => {
      frame.removeEventListener('transitionend', onTransitionEnd)
      clearTimeout(timer)
    }
  }, [animating])
  const onDragEnd = useCallback(() => { setDragging(false) }, [])
  const onSidebarStart = useCallback(() => { sidebarBase.current = colsRef.current.sidebar; setDragging(true) }, [])
  const onSidebarDrag = useCallback((dx: number) => {
    actions.setSidebar(sidebarBase.current + dx)
  }, [actions])
  const onRightbarStart = useCallback(() => { rightbarBase.current = rightbarWidth.current; setDragging(true) }, [])
  const onRightbarDrag = useCallback((dx: number) => {
    actions.setRightbar(rightbarBase.current - dx)
  }, [actions])
  const productTitle = process.env.DSH_CLIENT_TITLE ?? t('brand.localBuild')
  // The rendered template lets the grid solve the squeeze natively: the centre
  // declares its protected minimum and the right column bids up to the clamped
  // preference, so a window resize lands in the same layout pass as the frame
  // edge. The JS solve lags the viewport by a ResizeObserver + rAF frame; when
  // it priced the squeeze itself, the centre column absorbed each width change
  // whole and was corrected two frames later — visible jitter. cols keeps only
  // the discrete decisions (track present, collapse state) and the drag base.
  const rightbarMax = cols.rightbar === 0 ? 0 : clampWidth(rightbarPreference, RIGHTBAR_MIN, viewport * RIGHTBAR_MAX_RATIO)
  const sidebarWidth = drawer
    ? Math.min(layoutInfo.sidebar || SIDEBAR_DEFAULT, Math.max(0, viewport - 48))
    : sidebarPresent ? cols.sidebar : viewport
  const sidebarAnimating = animateTracks && !dragging
  const sidebar = useMemo(() => renderSlot('sidebar', {
    collapsed: sidebarCollapsed,
    width: sidebarWidth,
    drawer,
    animating: sidebarAnimating,
  }), [renderSlot, sidebarCollapsed, sidebarWidth, drawer, sidebarAnimating])
  const main = useMemo(() => (
    <MainPanel usePanelInfo={usePanelInfo} renderSlot={renderSlot} />
  ), [usePanelInfo, renderSlot])
  const overlays = useMemo(() => renderSlot('shell.overlay', {}), [renderSlot])
  // 右列在哪些面挂：workspace / standalone 是整幅 DSH UI，stream 是取出的会话卡（去掉侧栏、
  // 保留右列）。navigation（FP）与 settings 没有中列，右列也就没有对象。
  const rightbarMounted = surface === 'workspace' || surface === 'standalone' || surface === 'stream'
  // The leading seat serves drawers and fully hidden macOS sidebars.
  // Windows native captions keep their controls in the caption row instead.
  // AppFrame.module.css reserves clearance for the seat's rendered controls.
  const leading = useMemo(() => renderSlot('shell.leading', {}), [renderSlot])
  const leadingMounted = drawer || darwin && sidebarCollapsed

  return (
    <div
      ref={frameRef}
      className={css.frame}
      style={{
        ...(windowsTitlebar
          ? { '--dsh-windows-sidebar-width': `${cols.sidebar}px` } : {}),
        // stream 只有两条轨（中列 + 右列）：没有侧栏轨，中列直接落到第 1 列。
        gridTemplateColumns: surface === 'navigation'
          ? 'minmax(0, 1fr)'
          : surface === 'stream'
            ? `minmax(${cols.rightbar === 0 ? 0 : CENTER_MIN}px, 1fr) minmax(0px, ${rightbarMax}px)`
            : `${cols.sidebar}px minmax(${cols.rightbar === 0 ? 0 : CENTER_MIN}px, 1fr) minmax(0px, ${rightbarMax}px)`,
      }}
      data-sidebar-collapsed={sidebarCollapsed || undefined}
      data-sidebar-drawer={drawer || undefined}
      data-sidebar-instant={drawer && sidebarCollapsed && sidebarTransition.instant || undefined}
      data-rightbar-collapsed={cols.rightbar === 0 || undefined}
      data-rightbar-fullscreen={layoutInfo.rightbarFullscreen || undefined}
      data-rightbar-instant={layoutInfo.rightbarInstant || undefined}
      data-dragging={dragging || undefined}
      data-animating={animateTracks || undefined}
      data-dshana-surface={surface}
    >
      <DocumentTitle
        productTitle={productTitle}
        useSessions={useSessions}
        usePanelInfo={usePanelInfo}
      />
      {drawer && (
        <div className={css.drawerMask} data-sidebar-mask aria-hidden="true"
          onClick={drawerOpen ? () => { actions.toggleSidebar() } : undefined} />
      )}
      {(surface === 'navigation' || surface === 'standalone') && (
        <div className={css.sidebarCol}
          style={drawer ? { width: sidebarWidth } : undefined}
          {...inertProps(drawer && sidebarCollapsed)}>
          {sidebar}
        </div>
      )}
      {(surface === 'workspace' || surface === 'standalone') && (
        <>
          <CenterColumn inert={drawerOpen}>{main}</CenterColumn>
          <RightbarColumn inert={drawerOpen}>
            {renderSlot('rightbar', { width: normal.rightbar, viewportWidth: viewport, canShow: normal.rightbar > 0 })}
          </RightbarColumn>
        </>
      )}
      {/* 会话流：中列 + 右列，没有侧栏轨（会话列表归 DSH 自己的侧栏，这一面不带）。 */}
      {surface === 'stream' && (
        <>
          <CenterColumn inert={false}>{main}</CenterColumn>
          <RightbarColumn inert={false}>
            {renderSlot('rightbar', { width: normal.rightbar, viewportWidth: viewport, canShow: normal.rightbar > 0 })}
          </RightbarColumn>
        </>
      )}
      {surface === 'workspace' && (
        <div className={css.settingsShell}>
          {sidebar}
        </div>
      )}
      {surface === 'settings' && (
        <div className={css.settingsCol}>
          {sidebar}
        </div>
      )}
      {/* 底部槽位：上游的 shell.bottom 照挂（默认空、不占高），只把「面」交给网格排。 */}
      <div className={css.bottomRow} data-shell-bottom {...inertProps(drawerOpen)}>
        {renderSlot('shell.bottom', {})}
      </div>
      {/* 局部面（FP / navigation）也挂这一层：右键菜单、workspace 的重命名与归档对话框、各类
          toast 都注册在 `shell.overlay` 上，不挂这一层它们在 FP 里就没有挂载点（右键完全无反应；
          菜单本体是 portal 到 body 的 fixed 层，跟越界裁剪无关）。
          代价是这套条目在每个文档各渲染一份：它们各自读本文档的 store，主卡上的操作点亮不了
          FP 的实例；跨面的只有 intent 通道（boot-state / selection / panel-view），不走这一层。
          同一份全局提示同时在两面出现的情形留在实机验证。 */}
      <div className={css.overlayLayer} data-shell-overlay>
        {overlays}
      </div>
      {leadingMounted && (
        <div className={css.leadingSeat} data-shell-leading {...inertProps(drawerOpen)}>
          {leading}
        </div>
      )}
      {/* The collapsed rail is fixed-width: no resize handle while closed. */}
      {sidebarPresent && !drawer && !centeredSidebar && !sidebarCollapsed && <DragHandle side="sidebar" left={cols.sidebar} onStart={onSidebarStart} onDrag={onSidebarDrag} onEnd={onDragEnd} />}
      {rightbarMounted && layoutInfo.rightbarShown && !layoutInfo.rightbarFullscreen && normal.rightbar > 0 && (
        <DragHandle side="rightbar" left={viewport - normal.rightbar} onStart={onRightbarStart} onDrag={onRightbarDrag} onEnd={onDragEnd} />
      )}
    </div>
  )
}