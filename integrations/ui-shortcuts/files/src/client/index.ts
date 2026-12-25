/** Shortcut reference plugin; commands and entry points share one declared store. */
import type { Context } from '@deepseek-ai/cordis'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import { closeTopModal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { createShortcutsStore } from './store.ts'
import { ShortcutReference, ShortcutsRow } from './Reference.tsx'
import { en, ja, es, fr, de, ru, pt, zh } from './locales.ts'
import { fixedCommands } from './fixed.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Shortcut reference and settings entry copy. */
    shortcuts: keyof typeof zh
  }
}

/** Required command, locale, and slot services. */
export const inject = ['shortcuts', 'locale', 'slots']

/**
 * Register the reference command, settings row, and single shell overlay.
 * @param ctx - plugin-owned client context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register('shortcuts', { zh, en, ja, es, fr, de, ru, pt }), 'shortcuts: dictionaries')
  const t = ctx.locale.bind('shortcuts')
  const handle = createShortcutsStore()
  const instance = handle.create()
  const store: typeof handle = { ...handle, create: () => instance }

  // ── 跨面转发（app 级 overlay 只归整幅面）──────────────────────────────────
  // 参考框注册在 shell.overlay，而 FP（navigation）不再渲染那一层（app 级 overlay 归整幅面）。
  // 打开它有两条路：设置区那一行（在主卡）与本包的 `shortcuts.open` 命令——后者在任何面都会
  // 触发，包括 FP。于是 FP 只发射意图，整幅面读进来用自己的 store 开框。
  const surfaceRole = forwardBridge()?.role
  const emitsOnly = surfaceRole === 'navigation'
  const landsIntent = surfaceRole === 'workspace' || surfaceRole === 'standalone'
  const openReference = (): void => {
    if (emitsOnly) { emitIntent('shortcuts-panel', {}); return }
    instance.actions.open()
  }
  const edit: typeof ctx.shortcuts.edit = (...args) => ctx.shortcuts.edit(...args)
  const recording = (active: boolean) => ctx.shortcuts.recording(active)
  const describeBinding: typeof ctx.shortcuts.describeBinding = binding => ctx.shortcuts.describeBinding(binding)
  for (const command of fixedCommands(t)) {
    ctx.effect(() => ctx.shortcuts.registerFixed(command), `shortcuts: ${command.id}`)
  }
  const injected = () => ({ platform: ctx.shortcuts.platform, runtime: ctx.shortcuts.runtime, edit, recording, describeBinding,
    hooks: { catalog: ctx.shortcuts.catalog, config: ctx.shortcuts.config, fixedCatalog: ctx.shortcuts.fixedCatalog } })
  ctx.slots.inject('settings.general.group.interaction.item', () => ctx.slots.register({
    name: 'settings.general.group.interaction.item', id: 'shortcuts', order: 20, locale: 'shortcuts', store,
    inject: injected,
  }, ShortcutsRow))
  ctx.slots.inject('shell.overlay', () => {
    const disposeCommand = ctx.shortcuts.register({
      id: 'shortcuts.open' as ShortcutCommandId, label: () => t('open'), aliases: ['shortcuts', 'keyboard shortcuts'],
      defaults: {
        'desktop:macos': { code: 'Slash', modifiers: ['primary'] },
        'desktop:windows': { code: 'Slash', modifiers: ['primary'] },
        'desktop:linux': { code: 'Slash', modifiers: ['primary'] },
        'web:macos': { code: 'Slash', modifiers: ['primary'] },
        'web:windows': { code: 'Slash', modifiers: ['primary'] },
        'web:linux': { code: 'Slash', modifiers: ['primary'] },
      },
      regions: ['page', 'editable', 'terminal'], modals: ['settings', 'shortcuts'],
      resolve: ({ modal }) => {
        if (modal !== null && modal !== 'settings' && modal !== 'shortcuts') return { status: 'blocked', reason: 'modal' }
        return { status: 'handled', run: () => {
          if (modal === 'shortcuts') closeTopModal(document)
          else openReference()
        } }
      },
    })
    const disposeSlot = ctx.slots.register({
      name: 'shell.overlay', id: 'shortcuts', locale: 'shortcuts', store,
      inject: injected,
    }, ShortcutReference)
    return () => { disposeCommand(); disposeSlot() }
  })

  // 落地端：帧到了就开（直投通道的落地面）；一次性动件，不在通道上重放。
  ctx.effect(() => {
    if (!landsIntent) return () => { /* 发射端与其它面不落地 */ }
    const bridge = forwardBridge()
    const registerLanding = bridge?.registerIntentLanding
    if (registerLanding === undefined) return () => { /* 桥不在就不参与 */ }
    const off = registerLanding('shortcuts-panel', () => { instance.actions.open() })
    return () => { off() }
  }, 'ui-shortcuts: 跨面意图的落地')
}

// ── 跨面转发用到的宿主桥面（壳页挂在 window.__DSHANA__；缺失即整条不参与）───────────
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

/** 发一条意图（发射端用；桥不在或发失败就当没发出去）。 */
function emitIntent(kind: string, value: unknown): void {
  const written = forwardBridge()?.publishIntent?.(kind, value)
  if (written !== undefined) void written.catch(() => { /* 发不出去则本次不发 */ })
}
