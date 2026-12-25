# api-workspace-files

## 不端出 OS 关联的「打开方式」

`DesktopFiles.applications` 恒返回空表。那批应用会把工作区状态与索引写进 `~`，而受管运行时把 `~`
换成了宿主分配的 `.runtime-tmp`。

空表的效果：文件控件只留「显示文件位置」（`OpenTargetButton` 的 footer 项，client 硬编码，不经过本
接口），`open`（reveal 与显式打开走它）不动。

这份 overlay 是上一版 `api-session-controller` 那份 delta 的搬家：0.2.3-alpha.4 把桌面侧文件操作整体
从 session-controller 搬到本包（`DesktopFiles`：`canOpen` / `hostDesktop` / `open` / `applications`），
`nativeOpen` 配置也跟了过来。只重打 server 半（`halves.client = false`）：client 半是上游原版产物，
我们一个字没改。

不用 `nativeOpen: false` 代替：它管的是 `canOpenPath`，关掉之后 `open` 里的 reveal 与显式打开一起
失效，而本形态要留的正是「显示文件位置」。
