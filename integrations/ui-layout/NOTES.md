# ui-layout

解黑屏 + FP 面。官方 client entry 在 0.1.5 仅 171 行：`export inject = ['slots','theme','locale']`、
`provideRoot({hooks:{panelInfo}})`（`usePanelInfo` 的来源）、`reflect.provide('layout')`、
`slots.register({name:'root', children:{sidebar, main(keyed), rightbar, 'shell.overlay'}})`。

逐字照样例（0.7.0 的 ui-layout 补丁）的四分支。role ∈ {workspace, navigation, settings,
standalone}；workspace 是「其余」那一支而非「未知」，只有 role 缺失或不是角色词时才回落到
standalone（上游整幅 UI）。

| 面 | 布局 |
|---|---|
| 主卡 `workspace` | 中列 + 右列；侧栏槽位挂成绝对定位的 `settingsShell`（主卡内设置浮层） |
| FP `navigation` | 纯侧栏单列，轨道整幅 `minmax(0,1fr)`，侧栏宽度取整框宽 |
| 设置 `settings` | 侧栏槽位横跨全轨（`settingsCol`） |
| 拆窗 `standalone` | 侧栏 + 中列 + 右列，带拖柄 |
| 会话流 `stream` | 中列 + 右列，带右列拖柄；没有侧栏轨（会话列表归 DSH 自己的侧栏，取出的会话卡不带） |

轨道模板按面给：三列面三条轨（侧栏 / 中列 / 右列），`stream` 两条轨（中列 / 右列，中列是第 1 列、
右列是第 2 列，CSS overlay 各自认领 `grid-column`），`navigation` 一条轨。按渲染集拼轨曾把
`centerCol` 落进 56px 侧栏轨（真机 56px 挤压），所以模板仍是写死的几条，不随渲染结果变。

`columns.ts` 不进 overlay：0.1.6 的 `computeColumns` 有第四参 `collapsedWidth`（0 = 把列整条藏掉，
否则是收起宽度），与 `sidebarPresent` 同槽位、语义更宽，本地 delta 归零；改由 `AppFrame` 传「本面
有轨就上游值、无轨就 0」。

收起状态按上游语义算，只在有轨的 standalone 面上生效：宽幅看 `sidebar === 0`，窄幅看
`narrowExpanded`；收起后的轨道宽走上游的 `collapsedWidth`（桌面平台 0，其余 56px 图标轨），所以
「本面无侧栏」与「用户收起」两件事互不污染。`frameSidebarPreference` 取 0 只表示「本面无侧栏轨道」。

全局名用我们自己的 `__DSHANA__`（样例叫 `__HANA_DSH__`）。`productTitle` 仍走上游
`process.env.DSH_CLIENT_TITLE ?? t('brand.localBuild')`（样例硬编码成产品名），属最小 delta。

`index.ts` / `stores.ts` / `DocumentTitle.tsx` 不改；样例对 index 的改动是主题 token 映射与 inject
列表，属后续批次。

发布侧：壳页 `packages/ui/src/app-shell.ts` 在注入 DSH 前写 `window.__DSHANA__`（当前只有 role）。

## 0.2.2-alpha.3 的抽屉与折叠屏

上游这一版给 AppFrame 加了 drawer（窄幅抽屉侧栏 + 遮罩）、折叠屏居中列（`foldedLandscape` 与
`SIDEBAR_DRAWER_BREAKPOINT`）、`mainPanel` 包裹层与 `inert` 传导。它们全落在我们改过的那两个文件里，
按「本面有侧栏轨」门控：

- `drawer` / `centeredSidebar` 都以 `sidebarPresent`（只有 standalone 面）为前提——其余面本来就没有
  侧栏轨，抽屉与居中都没有对象；
- 遮罩、`inert`、拖手柄跟同一批变量走：抽屉开着时中列与右列不可交互，有抽屉或居中时不画拖手柄；
- `data-sidebar-drawer` 的样式整段照搬，`settingsShell` / `settingsCol` / stream 面的规则保持原样。
