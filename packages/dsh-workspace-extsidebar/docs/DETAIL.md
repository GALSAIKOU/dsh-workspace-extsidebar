# 工作区侧边栏（第四布局区域）

为 DeepSeek Harness 的 Web 客户端提供**第四布局区域**：位于会话区域右侧、绑定**当前工作区**的独立工作台：

```
|左侧会话列表|会话区域|右侧会话绑定侧边栏|右侧工作区绑定侧边栏|
    轨道 1        轨道 2        轨道 3（会话作用域）      轨道 4（工作区作用域）
```

第四栏是框架 Grid 的独立第四轨道，区域数 = 轨道数；收起会话侧边栏（第三轨道）时第四栏依然存在。
它与会话绑定右侧栏完全分离：不注册 `rightbar` / `rightbar.session` / `sidebar.right.pane.tab*` 座位，
不读写会话侧边栏键域，也不改写 `uiSession.adapter.current`。

## 当前实现（L2 独立进程架构）

- **DSH 薄壳**（`./client` 导出 `shell-client.js`）：只占用 `workspacebar` 座位渲染工作台容器（跨源
  iframe OOPIF；Desktop 检测到 `dshDesktop.browser` 租约 API 时可选 `<webview>`，失败/崩溃/超时
  自动回退 iframe）；提供底部开关行、设置开关、`sidebar.workspace.toggle` 快捷键与终端/持久化桥；
  按既有 `dsh.workspace-region.v1.<workspaceId>` 键域持久化 `width` 与 `tabs`（合并写入不丢字段），
  开关 `shown` 存全局键 `dsh.workspace-region.v1.global`（切换工作区不收起；旧每工作区 `shown` 仅作迁移）。
  默认不再在 DSH 页面加载旧版完整工作台 UI 与重型 chunk；旧 `client.js` 已从仓库删除。
- **Workbench Daemon**（`daemon/` + `host/daemon-manager.js` + `host/routes/daemon-shell.js`）：
  由 DSH Host 按需拉起的独立 Node 进程（loopback HTTP + 每次启动随机 token，token 经 stdin 传入，
  不进 argv/日志/URL）；DSH Host 只注册 bootstrap / status / restart / shutdown 与远程同源代理
  `/workspace-region/daemon/proxy/*` 薄路由，旧业务路由已全部下线并由 daemon 复用共享实现。默认绑定与
  DSH 页面不同 site 的 loopback 地址（本地 Web 页面 IPv4 → daemon IPv6），使 iframe 成为独立 OOPIF
  渲染进程；远程 Web 浏览器经同源代理访问 daemon，错误卡提供「在新窗口打开」降级。
- **Standalone UI**（`standalone/`）：daemon 托管的自有文档与进程，vendor React 18.3.1 生产版，
  不依赖 DSH loader/slots/theme/localStorage 服务。token 由壳通过 `postMessage` 握手交付
  （`wsr:ui-ready` → `wsr:init`），不进 iframe URL/webview URL；Desktop webview 用
  `contentWindow.postMessage` + 带 per-lease bridge id 的 `console-message` 回传通道。上下文
  （工作区/主题/语言/宽度/显隐、`wsr:open-file`）走显式桥；旧 DSH-origin 持久化经 `legacy` 字段
  幂等导入并同步回 DSH-origin 键域（daemon 更换 origin 端口后仍可恢复）。

## 已迁入独立 UI 的能力

- 文件树：懒加载目录、单连接多路径 watch 实时刷新、名称/内容流式搜索、过滤开关与默认过滤规则、
  搜索预设保存/切换/删除、紧凑目录链、路径直接打开为外部页签。
- 工作区替换：确认弹窗、NDJSON 进度、跳过脏页签、替换结果报告、完成后刷新树/缓存/Git。
- 文件页签：`dsh.workspace-region.v1.<id>` 页签持久化、分屏窗格（拖页签创建/拖动分隔线/键盘调整/
  页签菜单/批量关闭脏确认）、文本/代码分页渐进读取、大文件虚拟窗口、换行开关、编辑/自动保存/手动
  保存（大文件分块原子保存）、mtime 冲突提示、文件内查找/行跳转/编辑态替换、图片预览。
- 文档与结构化查看器：Markdown 懒 chunk 预览/源码切换、TOC、Mermaid 运行时、文档内查找；HTML 沙箱
  （`allow-scripts allow-popups allow-modals`）；JSONL 行/校验错误/查找/编辑（>1000 行虚拟化）。
- 改动视图：Git 状态分组、diff、stage/unstage/discard、commit（SVN 只读降级）。
- Git 视图：变更 / 历史分页 / commit 详情 / 提交图分页。
- 终端视图：xterm 6 + addon-fit 在独立 UI 内渲染，输入/尺寸/快照/确认关闭经薄壳桥接 DSH
  `webTerminals`（仅当前工作区会话、`recover` 可接入列表）；关闭页签确认后终止宿主进程；
  独立直开模式明确提示不支持终端。
- 设置：主题、中英语言、长行折行、自动保存、紧凑目录链、Markdown 目录等；偏好与诊断沿用既有键域。
- 任务：当前插件/宿主未提供可桥接的跨会话任务数据接口，保持诚实占位（不伪造数据）。

## 远程 Web 与 Desktop 可选容器

- **远程 Web**：非 loopback 页面由薄壳带 `x-wsr-strategy: proxy` 请求 bootstrap/restart，Host 返回
  `container: "proxy"` 与 `/workspace-region/daemon/proxy`；Host 代理剥离 DSH cookie/Origin/Referer，
  将浏览器 `Authorization: Bearer` 或同源 `wsr_token` cookie 翻译为 daemon bearer，再流式转发到
  daemon 当前 loopback 端口；响应/静态资源/NDJSON/原始图片均走同源前缀。
- **独立窗口降级**：薄壳错误卡在已取得 bootstrap 令牌时提供「在新窗口打开」，目标为当前容器 URL
  （远程为代理根，本地为 daemon 根）+ `#access_token`；独立页启动后立即清理 fragment 并保留
  sessionStorage，不发送到服务器。
- **Desktop webview 可选增强**：仅当 `window.dshDesktop.browser.acquire/release` 存在且为本地
  Desktop 页面时启用；薄壳生命周期只按固定存储键 `dsh-workspace-extsidebar:workspacebar` `acquire`
  一次 `{lease, partition}`（不绑定当前工作区），`<webview>` 以 `about:blank#<lease>` 引导，
  dom-ready 后 `loadURL(daemon/?wsr_embed=desktop)`；普通工作区导航只经 `wsr:context` 通知 guest 切工作区并应用
  目标宽度，同一 `<webview>`/lease 复用，不重建、不冷启动；最近会话列表（`.drs-list [role='treeitem']`、`.drs-back`）
  点击或键盘激活时在 `rebind` 锁定第四栏当前工作区/宽度/目录（`recentForeignSession`），跨工作区点击不变更
  guest 上下文，下一次非最近工作区导航恢复跟随；
  退出/隐藏/重载/回退时释放 lease；guest 用带 per-lease bridge id 的 `console-message` 回传、
  宿主用 `webview.contentWindow.postMessage` 下发；错误/崩溃/超时自动回退跨源 iframe 并记录
  `diag.webviewFallback`。默认仍保持跨源 iframe。

## 依赖与持久化

需要四栏布局 fork **`dsh-client-ui-layout-4col`**；fork 缺席时插件零渲染（底部开关不出现，
设置页提示需要 fork）。持久化键域：`dsh.workspace-region.v1.<workspaceId>`（页签/宽度；旧 `shown` 仅迁移）、
`dsh.workspace-region.v1.global`（全局开关 `shown`）、`dsh.workspace-region.v1.prefs.v2`、`dsh.workspace-region.diag.v1`，不读写会话侧边栏键域。
