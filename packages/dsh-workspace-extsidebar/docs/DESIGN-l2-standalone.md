# L2 独立进程方案与推进计划（daemon + 独立 UI）

> 状态：已完成（2026-12-22 立项；Phase 0/1 容器与 daemon 落地；Phase 2 核心视图、高级视图（分屏/页签菜单/
> 搜索预设/紧凑目录链/批量关闭、HTML 沙箱/JSONL/Markdown TOC/Mermaid、文件内查找/行跳转/替换）全部迁入
> 独立 UI；Phase 3 薄壳/上下文桥/生命周期；Phase 4 可选 DSH 终端桥、任务诚实占位、旧持久化迁移/同步、
> Host 仅保留 daemon 生命周期薄路由；Phase 5 删除仓库内旧 `client.js` 与 `verify/render-smoke.mjs`、远程 Web
> 同源代理与独立窗口降级、Desktop 可选 `<webview>` 容器与自动回退、单连接多路径 watch 修复，并完成隔离
> DSH Web/Desktop 真机复验）
> 范围：`packages/dsh-workspace-extsidebar`（第四栏工作台）
> 关联讨论稿：仓库外任务记录 `AItmp/2026-12-22-extsidebar-perf-isolation/discussion.md`
> 分支：`feat/l2-standalone-process`（基于 `feat/remove-functional-limits` HEAD `bab383c`）

## 1. 目标与非目标

**目标（L2）**

1. 把第四栏的后端重活从 DSH 后端进程搬出，成为独立的 **Workbench Daemon** 进程：
   自有事件循环、内存、文件/搜索/替换/Git/VCS 子进程与状态，可独立限流、取消、重启。
2. 把第四栏 UI 从 DSH renderer 搬出，成为独立的 **Standalone UI** 渲染进程：
   独立 origin/文档/主线程，不再把大文件渲染、搜索结果挂载、Markdown/Mermaid 解析压在 DSH 页面主线程。
3. DSH 侧收敛为 **薄壳**：第四栏 `workspacebar` 座位只承载容器（iframe / Desktop webview / 窗口入口）
   与上下文桥（工作区路径、主题、宽度/显隐、可选 DSH 专属能力），不再在 DSH 页面加载 790 KB 的完整 UI 与重业务代码。
4. 保持现有产品语义与安全边界：工作区包含性检查、连接/令牌围栏（由 DSH 围栏转为 daemon 自有围栏或壳侧代理）、
   8 MB JSON body 上限、原子写、持久化按工作区隔离、绝不复用会话侧边栏键域。

**非目标（本阶段不做）**

- L3 完全独立产品（自带运行时/安装器/更新器、脱离 DSH 安装）——保留为后续可选形态。
- 重写全部编辑器/终端能力——先保证架构可推进、现有能力逐步迁移；终端 PTY 自建方案单独评估。
- 修改 DSH 安装包（`app.asar` 完整性校验禁止重打包）；Desktop 原生 `WebContentsView` 容器需上游支持。

## 2. 目标架构

```
┌─ DSH 薄壳（仍在 DSH 进程/页面内，保持轻量）────────────────────────────┐
│ Host: index.js 只做启动/探测 daemon + 返回 bootstrap（后续阶段）           │
│ Client: workspacebar 座位容器（iframe / Desktop webview / 打开独立窗口）  │
│         转发 workspace/theme/尺寸/显隐上下文，不再承载业务与重 UI           │
└────────────────────────────────────────────────────────────────────────┘
                 │ bootstrap: url + token + workspace context
                 ▼
┌─ Workbench Daemon（独立 Node 进程，自有事件循环/内存）──────────────────┐
│ daemon/server.js   仅 loopback 临时端口 HTTP + 静态 UI                    │
│   ├─ 认证围栏      随机 token（Authorization / 可选 cookie）+ Host/Origin 校验 │
│   ├─ 工作区注册表  id/title/root；合成 sessionId 映射（供既有路由复用）     │
│   ├─ daemon 专属    bootstrap / list / watch（替代 DSH workspaceFiles）     │
│   └─ 复用 host/    fs/*、res/*、raw、git/*、vcs/*、bundle/*、clientlog     │
│       （routes 保持原有协议；通过 ctx 适配层提供 workspaceRootOf）          │
│ 资源治理：并发池/背压/取消/内存上限（后续增量逐步补齐）                     │
└────────────────────────────────────────────────────────────────────────┘
                 │ 同源 HTTP（Authorization Bearer / 静态资源）
                 ▼
┌─ Standalone UI（独立渲染进程）──────────────────────────────────────────┐
│ standalone/index.html + app.js + style.css（当前阶段为最小引导工作台）     │
│ 自有文档/全局样式/状态与存储；后续迁入现有 UI 组件、Worker 与虚拟化         │
└────────────────────────────────────────────────────────────────────────┘
```

### 2.1 进程与端口

- daemon 只绑定 loopback 地址（IPv4 或 IPv6 loopback，拒绝非 loopback host 参数），端口默认 `0` 由系统分配；
  Host 管理器按 DSH 页面 loopback 家族反向选择 daemon 绑定地址（页面 IPv4 → daemon `::1`，页面
  IPv6/`localhost` → daemon IPv4）确保跨 site OOPIF，失败回退另一家族。
- HTTP 服务使用 Node 内置 `node:http`，无新增 npm 依赖、无构建步骤。
- 静态资源：
  - `/` → `standalone/index.html`；
  - `/assets/<name>` → `standalone/` 下允许的静态文件（`app.js`、`style.css` 等）；
  - `/workspace-region/bundle/*` → 复用 `host/chunks.js`（现有 markdown/mermaid/xterm chunk）。
- 现有 `/workspace-region/{fs,res,raw,git,vcs,clientlog}/*` 路由全部复用 `host/` 实现；
  daemon 提供轻量 `ctx` 适配：
  - `ctx.sessions.get(sessionId)` → `{ header: { cwd: root } }`，让既有 `workspaceRootOf` 直接工作；
  - 工作区 `id` 与合成 `sessionId` 一一对应（当前阶段直接以 workspace id 作为 sessionId）；
  - 不访问 DSH `sessions/sessionPersistence/sandboxPolicy/connection/webServer`。
- **渲染进程隔离要点（Phase 0 实测）**：Chromium 按 site（scheme + eTLD+1，端口不算）分配渲染进程。
  本地 Web 若 DSH 与 daemon 都绑定 IPv4 loopback 的不同端口，iframe 会共享 DSH 渲染进程；daemon 换绑
  IPv6 loopback（或与 DSH 页面 host 不同 site 的 loopback 名称）即可成为 OOPIF 独立进程。Desktop 的
  `dsh-app://app` 与 loopback 天然跨 site，普通跨源 iframe 已是 OOPIF。
- 日志：daemon 使用自有日志目录（`--log-dir` / `config.logDir`，默认系统临时目录下
  `dsh-workspace-extsidebar-daemon/logs`），不写 `~/.dsh`。

### 2.2 认证与安全契约（daemon 自有围栏）

- 启动时生成 256-bit 随机 token（可通过 launcher 传入/配置覆盖以便测试；不落日志、不写路径参数）。
- 入口 URL 约定：`http://<loopback>:<port>/#access_token=<token>`（fragment 不发送给服务器/不进入 Referer；
  页面脚本读取后立刻 `history.replaceState` 清掉 fragment，并只保存在页面内存/会话存储）。
- API 认证：`Authorization: Bearer <token>` 或 `x-wsr-token` 头；也支持由页面设置的 cookie 作为降级
  （跨源 iframe 的第三方 cookie 可能被拦截，因此 UI 请求统一用 Header）。
- 静态壳 `/` 与 `/assets/*` 不含用户数据，可无 token 获取（仍需通过 Host/Origin 校验）；
  所有数据路由（`/workspace-region/*` 除静态 `bundle/*` 外）必须通过 token 围栏。
- 请求校验：
  - `Host` 只允许 loopback 名称（IPv4/IPv6 loopback / `localhost`），防 DNS rebinding；
  - 带 `Origin` 时要求与当前请求 Host 同源；拒绝跨源读取/写入；
  - 路径仍经 `containedPath` 词法包含性检查；外部路径仍走 token 句柄；
  - JSON body 继续受 `wire.readJsonBody` 8 MB 上限；写操作继续使用 `atomicWrite`；
  - 响应默认 `cache-control: no-store`；静态 HTML 设置 CSP（self、禁止内联脚本、frame-ancestors 后续按容器确定）。
- 后续（Phase 2/3）：为 daemon 增加 token 轮换、壳侧 bootstrap 与地址下发；
  shell 通过 stdin 管道把 token 交给 daemon（`--token-stdin`），不在 argv/日志中暴露；
  资源治理（并发池/背压/取消/分页流读）已在 Phase 1 落地（见 §3 Phase 1）。

### 2.3 新增/复用接口清单

| 方法/路径 | 来源 | 说明 |
|---|---|---|
| `GET /`、`GET /assets/*` | 新增（daemon） | 独立 UI 壳与静态资源 |
| `GET /workspace-region/bundle/*` | 复用 `host/chunks.js` | 静态 chunk（markdown/mermaid/xterm） |
| `GET /workspace-region/daemon/bootstrap` | 新增（daemon） | 返回 `{ok, version, workspaces:[{id,title,rootPath,sessionId}]}` |
| `GET /workspace-region/daemon/health` | 新增（daemon） | 鉴权后返回 `{ok, name, version, protocol, pid, uptimeMs, workspaces}` |
| `POST /workspace-region/daemon/list` | 新增（`host/routes/daemon.js`） | `{sessionId, path}` → `{ok, entries:[{path,name,type}], truncated:false}`；替代 DSH `workspaceFiles.list` |
| `GET/POST /workspace-region/daemon/watch` | 新增（`host/routes/daemon.js`） | 单连接多路径 NDJSON 监听（旧 GET `path` 与 POST `{sessionId, paths:[...]}`；`ready`/`change`/`error`，`fs.watch` + 60ms 合并，断开清理），替代 DSH `workspaceFiles.changes`；>6 展开目录不再耗尽 Chromium per-origin 连接池 |
| `POST /workspace-region/res/read`、`/res/open`、`/res/stat`、`/res/content`、`/res/names`、`/res/raw` | 复用 `host/routes/res.js` | 分页读取、外部路径 token、搜索（NDJSON） |
| `POST /workspace-region/fs/*`（含 `replace`） | 复用 `host/routes/fs.js`/`replace.js` | 新建/重命名/删除/保存/分块保存/替换 |
| `POST /workspace-region/git/*` | 复用 `host/routes/git.js` | Git/SVN 状态、diff、log、写操作 |
| `POST/GET /workspace-region/vcs/*` | 复用 `host/routes/tortoise.js` | Tortoise 探测/启动 |
| `GET /workspace-region/raw` | 复用 `host/routes/files.js` | 工作区文件字节流（图片等） |
| `POST /workspace-region/clientlog` | 复用 `host/routes/clientlog.js` | 客户端错误日志 |

> 兼容约束：现有 `/workspace-region/*` 路由前缀、locale 命名空间、快捷键 id、持久化键契约未改；
> Host 薄路由与远程代理（`host/routes/daemon-shell.js` / `host/daemon-proxy.js`）仅转发 daemon 数据面，
> 不改变键域与客户端语义。

## 3. 推进计划（分阶段）

### Phase 0：容器路线验证（已完成，实测结论见下）

- [x] 隔离 Web 实例（DSH `0.3.0-rc.4` 首验，`0.3.0-rc.5` 复验；temp home + verify profile + 独立端口，headless Edge/CDP）：
  - 认证后的 `http://<IPv4-loopback>:<dshPort>/` 响应无 `Content-Security-Policy` 头、页面无 CSP meta；
    未认证 401 页有 `frame-ancestors 'none'`，不影响登录后的应用页。
  - 同站 IPv4 loopback 不同端口 iframe 可加载独立 UI，但 `Target.getTargets` 无 iframe 目标
    （共享 DSH renderer 进程，不满足 L2 主线程隔离）。
  - 跨站 IPv6 loopback（daemon `--host ::1`）iframe 加载成功且为独立 target（type `iframe`，
    OOPIF），独立 UI 的 bootstrap/list/文件预览正常。
- [x] 隔离 Desktop 实例（temp `DSH_HOME` + temp `--user-data-dir` + CDP；不触碰主实例）：
  - `dsh-app://app/` 主页面无 CSP meta；跨源 iframe 到 loopback daemon（IPv4/IPv6 均测）加载成功
    且为目标 type `iframe` 的独立 OOPIF。
  - `window.dshDesktop.browser.acquire(workspace)` 返回 `{lease, partition}`；按
    `name/partition/allowpopups/src=about:blank#<lease>` 创建 `<webview>`，`dom-ready` 后
    `webview.loadURL(daemonUrl#access_token=…)` 成功加载独立 UI（CDP target type `webview`）。
    guest 策略：sandbox/contextIsolation/no nodeIntegration、权限/下载拒绝、禁止导航到 DSH 应用
    host 端口；partition 为进程内非持久 session（storage 不跨重启）且 `acquire` 属内部 preload API。
- [x] 容器选型：**默认跨源 iframe OOPIF**（Desktop 天然跨 site；本地 Web 让 daemon 绑定与 DSH 页面
  不同 site 的 loopback 地址，如 DSH 页面在 IPv4 loopback 时 daemon 绑 IPv6 loopback）。Desktop 的 webview lease
  留作可选增强/降级，不把内部 API 当唯一入口；远程 Web 无法访问本机 daemon 时降级旧 UI 或独立窗口。
- [x] 主题/文案/快捷键/焦点：跨源 iframe 不继承父文档与 CSS 变量；实测 iframe→parent 的
  `postMessage` 可跨 `dsh-app://app` 与 loopback 送达，父→子用 iframe `contentWindow.postMessage`；
  上下文（主题/语言/列宽/显隐/工作区）走显式 bridge。剪贴板、快捷键与焦点在 Phase 3 嵌入实现时
  逐项真机验收。Desktop webview guest 会话拒绝全部权限（`setPermissionCheckHandler(() => false)`），
  `navigator.clipboard.writeText` 即使聚焦且有用户激活也会报 `NotAllowedError: Write permission denied`；
  独立 UI 复制统一走 `copiedText`，异步 API 被拒/不可用时回退临时只读 textarea +
  `document.execCommand("copy")`（iframe / 顶层直开 / 远程代理仍优先异步 API）。

### Phase 1：独立 daemon 进程（已完成）

- [x] 新增 `daemon/server.js`：loopback HTTP、token 围栏、Host/Origin 校验、静态 UI 托管、既有 `host/` 路由复用。
- [x] 新增 `daemon/main.js` CLI：`--workspace <id>=<root>` / `--config <json>`、`--port`、`--host`、`--token`；
  stdout 输出 ready JSON（url/port/token/pid/version/workspaces/logDir）。
- [x] 新增 `host/routes/daemon.js`：`daemon/list`（目录列举）与 `daemon/watch`（`fs.watch` NDJSON）。
- [x] 新增最小 `standalone/` 引导页（独立渲染表面）：读取 fragment token、bootstrap、懒加载文件树、
  分页预览文件（验证 daemon 协议与进程边界）。
- [x] 新增 `tests/daemon-smoke.mjs`：独立进程 spawn + 认证拒绝 + bootstrap + list/read/save/search/git + watch；
  接入 `tests/run-all.ps1` 门禁（现 18 项，含多路径 POST watch）。
- [x] `package.json files` 白名单加入 `daemon/*.js`、`standalone/*`；离线包 / 静态检查兼容。
- [x] 资源治理：
  - `fs/replace` 文件处理并发池（4）+ 队列 + rg stdout 背压暂停/恢复 + 客户端断开取消（排队清空、
    子进程终止、写入前取消检查）；in-flight 文件完成后不再写回响应。
  - 内容/名称搜索 NDJSON 背压：`createNdjsonWriter` + `waitForDrain`；rg stdout 在 socket 缓冲满时
    暂停，drain 后续传；`done` 帧只在 stdout 与子进程完成且残留行全部处理完后发送。
  - `res/read`：≤8 MB 走快照缓存；>8 MB 用 `createReadStream` 流式分页扫描（不整文件读入内存），
    按 `res` abort signal 取消；`res/open` 缓存读取也接 signal。
  - 写路径仍受 8 MB JSON body 上限与分块保存约束；`fs/replace` 大文件逐文件原子写。
- [x] daemon 自有日志目录：`logPluginError(scope, error, {logDir})`、`handleClientLog(..., {logDir})`，
  daemon 路由未预期异常与客户端错误写入 daemon logDir（默认 OS temp 下的 daemon 日志目录，不写 `~/.dsh`）。
- [x] 启动/生命周期：`--token-stdin`（stdin 首行 JSON `{token}` 或裸 token，避免 argv 暴露）、
  `--exit-on-stdin-end`（父进程管道关闭即退出并清理锁）、`--instance-file` 单实例锁（含存活 PID 检查、
  陈旧锁回收、退出删除、不写 token）、`GET /workspace-region/daemon/health` 鉴权健康检查。
- [ ] DSH Host 侧自动拉起 daemon / 失败重试与降级（并入 Phase 3 薄壳生命周期）。

### Phase 2：Standalone UI 抽取（已完成：核心 + 高级视图 + 终端页）

- [x] 运行时决策（用户确认）：Vendor React 18.3.1 生产运行时（`react.production.min.js` /
  `react-dom.production.min.js`，MIT + `vendor/react/LICENSE` + `README.md` 记录来源与 tarball
  integrity），无构建步骤、无 npm 安装；`package.json files` 白名单加入 vendor；daemon 新增
  `/assets/vendor/*` 白名单静态托管（仍无鉴权但 Host/Origin/路径包含性校验，CSP `script-src 'self'`）。
- [x] 独立 UI 入口/运行时（`standalone/index.html` + `primitives.js` + `api.js` + `state.js` +
  `i18n.js` + `app.js` + `style.css`）：不再依赖 DSH module loader/slots/theme/localStorage 服务/
  locale/shortcuts；主题（system/light/dark）、中英词典、设置、存储均由独立 UI 自有；fragment token
  读取后 `history.replaceState` 清除并写 sessionStorage 与同源 `wsr_token` cookie（供 `<img>` 等
  raw 子资源），HTML 保持 `script-src 'self'` 无内联脚本 CSP。
- [x] 自建 primitives 替身：`Button` / `Tooltip` / `Switch`（无 DSH primitives 依赖，基本 aria/键盘语义）。
- [x] 适配层 `standalone/api.js`：daemon bootstrap/list/watchDirs、res open/stat/read/raw/content/names、
  fs save + 分块保存（saveBegin/saveChunk/saveCommit/saveAbort）+ replace、fs stat、git、clientlog；
  JSON 请求 Bearer 鉴权，NDJSON 流读取带 AbortSignal（替代 `remote.workspaceFiles` 等 DSH 服务；
  不调用 `webTerminals`/`desktopFiles`/`layout`）；支持代理挂载 base path（按 `currentScript.src`
  推导 `/assets/` 前缀，静态资源/API/raw/bundle 全走同源前缀）。
- [x] 核心视图迁移：
  - 文件树：懒加载目录 + 单连接多路径 `daemon/watch` 实时刷新 + 名称/内容 NDJSON 流式搜索（UTF-8 字节
    range 高亮、命中分组/展开、include/exclude/开关过滤）+ 绝对路径直接 `res/open` 为外部页签 +
    紧凑目录链（单目录链折叠/多段 `chainPaths` 展开）；
  - 工作区替换：确认弹窗 + 流式进度 + 跳过（dirty 页签）/失败报告，完成后刷新树/缓存/Git；
  - 文件页签/查看器/编辑器：页签按 workspace 持久化（`dsh.workspace-region.v1.<id>`）；文本/代码
    渐进分页读取（>8 MB 也走流式分页），>1500 行或 >400KB 启 content-visibility 分块
    （每 100 行一块，保留全部物理行栅格行，长行折行/行号/查找一致）；查看与编辑共用换行开关；
    编辑/自动保存/手动保存（≤1M 字符单次、更大走分块原子保存）、mtime 冲突提示/重载、脏页签关闭
    三选确认；图片查看（raw + cookie 鉴权）；Markdown 懒加载 `bundle/markdown.js` 渲染、标题 slug
    `data-md-slug`、链接 scheme 清洗与预览内跳转（页内锚点 / 相对文件与外部页签 / `#L行号` / 跨文档
    标题 / http(s) 经 `wsr:open-url` 桥外开）、预览/源码切换；外部路径 token 保存；文件内查找/Go-to-line/
    编辑态替换；
  - 更改视图：git status 已暂存/未暂存分组、diff、stage/unstage、discard 确认、commit（SVN 只读
    diff 降级）；Git 视图：变更/历史分页/commit 详情/提交图分页；
  - 设置：主题、语言、长行换行、自动保存、紧凑目录链、Markdown TOC、恢复默认；偏好仍用
    `dsh.workspace-region.v1.prefs.v2`，诊断 `dsh.workspace-region.diag.v1`，不读写会话侧边栏键域；
  - 任务/终端：任务诚实占位；终端页 Phase 4 经可选 DSH 桥提供（xterm 独立 UI 渲染）。
- [x] 高级视图/交互续迁：
  - 分屏/多窗格拖拽（拖页签创建左右分屏、分隔条指针拖动/键盘调整、比例归一化/窗格关闭/active 回退）；
    页签右键与「⋯」菜单（在右侧分屏显示、关闭页签/右侧/其他/全部、复制文件名等）；脏页签批量关闭
    居中确认（未保存数量与丢弃/保存并关闭）；
  - Markdown TOC（`mdToc` 偏好）+ Mermaid 运行时懒 chunk（`data-mermaid`/严格安全模式）+ 文档内查找
    （CSS Highlight API 或 `<mark>` 回退）；HTML 沙箱预览（`sandbox="allow-scripts allow-popups
    allow-modals"`，无 same-origin/top-navigation）+ 源码切换；JSONL 查看器（行/解析错误/查找/编辑，
    >1000 行虚拟化）；
  - 文件内查找（增量扫描、区分大小写/正则、全部命中高亮/计数/导航）、物理行快速跳转（文本/代码/
    Markdown/JSONL/编辑态）、编辑态替换；搜索预设持久化（`prefs.searchPresets` 保存/切换/删除，
    ≤64 项）；紧凑目录链开关；
  - 大文件/虚拟化/性能治理沿用并修复连接池问题：每个展开目录不再各开一条 `GET daemon/watch`
    （Chromium 同源 HTTP/1.1 仅 6 连接，>6 展开目录会饿死 fetch）；改为每工作区单连接
    `POST /workspace-region/daemon/watch {sessionId, paths}`，消息带 `frame.path` 刷新对应目录。
- [x] 验证扩展：`tests/standalone-ui-smoke.mjs` 扩到 19 项（真实 headless Edge/Chrome + CDP：boot/树/
  搜索/替换/编辑保存/图片/外部路径/Markdown TOC/Mermaid/文档内查找/HTML 沙箱/JSONL/文件内查找/
  行跳转/编辑替换/搜索预设/紧凑目录链/分屏/页签菜单/批量关闭/同源代理挂载/零异常；无 Chromium 浏览器时
  SKIP）；`tests/daemon-smoke.mjs` 静态壳断言覆盖全部 standalone 资源与多路径 watch；证据
  `tmp/evidence/l2-phase2/`（含 `standalone-ui-smoke-{markdown,jsonl,proxy}.png`）。
- [x] 运行环境收尾：daemon 新增显式 `--rg <file>`（校验存在后设置既有解析钩子），Host 管理器在
  拉起时解析打包 ripgrep 并传入 `--rg`（不依赖环境变量）；直接独立启动仍可用
  `DSH_WORKSPACE_REGION_RG` 或 `--rg`。
- [x] Phase 3 薄壳嵌入/上下文桥/生命周期与降级（见下）。

### Phase 3：DSH 薄壳嵌入与容器落地（已完成，2026-12-22）

- [x] `workspacebar` 壳只渲染容器：`shell-client.js`（默认 `./client` 导出）在 `workspacebar` 座位渲染
  容器。结论落定：Desktop（`dsh-app://app`）与本地 Web 默认用 **跨源 iframe OOPIF**；本地 Web 由 Boot
  manager 反向选择 loopback 家族（页面 IPv4 → daemon `::1`，页面 IPv6/`localhost` → daemon IPv4）保证
  跨 site；Desktop 在检测到 `window.dshDesktop.browser` 租约 API 时自动启用可选 `<webview>`（Phase 5
  落地）并保留自动回退 iframe。远程 Web 在 Phase 5 通过同源代理 + 独立窗口降级解决。
- [x] 上下文桥：postMessage 协议 `wsr:ui-ready`（UI→壳，匿名就绪）→ `wsr:init`（壳→UI，token + context）
  → `wsr:context`（工作区/标题/路径/会话/主题/语言/宽度/显隐更新）与 `wsr:open-file`（壳→UI 打开文件，`{path, relativePath?, line?}`）
  / `wsr:open-session`（UI→壳，仅允许当前工作区会话）；壳侧校验 `event.source === iframe.contentWindow`
  与 daemon origin，UI 校验 `event.source === window.parent` 并固定父 origin。token 只经
  postMessage 交付，iframe URL/`location` 不含 token；直接打开独立页仍保留 fragment token 兼容。
- [x] Host 薄路由与生命周期：`host/daemon-manager.js` 在首次 bootstrap 懒启动独立 daemon 子进程
  （`--token-stdin --exit-on-stdin-end`，token 走 stdin/不进 argv；按工作区注册表指纹变更重启）；
  `host/routes/daemon-shell.js` 提供 `GET bootstrap`（url/token/workspaces）、`GET status`（无 token）、
  `POST restart`、`POST shutdown`，全部走既有连接围栏/方法/404 校验；插件销毁与 Host 进程退出时
  stdin 关闭触发 daemon 退出（实测回收子进程）。
- [x] 移除/禁用 DSH 页面重 UI 入口：`package.json exports["./client"]` 指向 `shell-client.js`，
  默认 DSH 页面只加载小壳，不再加载旧 790 KB `client.js` 与重型 chunk；壳保留底部开关行、设置开关
  （状态含 conceded/no-workspace）、`sidebar.workspace.toggle` 快捷键与
  `dsh.workspace-region.v1.<id>` 的 `width` 持久化 + `dsh.workspace-region.v1.global` 的全局 `shown`
  （旧每工作区 `shown` 仅作一次性迁移；保留旧 `tabs` 字段不覆盖），并保证当前会话
  无工作区时显示旧版语义的无工作区提示；旧 `client.js`/`verify/render-smoke.mjs` 已在 Phase 5 删除。
- [x] 验证：`tests/phase3-smoke.mjs`（现 12 项：入口/注册表转换/围栏与方法/bootstrap 起独立进程/
  工作区变化重启/restart+shutdown/销毁清理/token 不进 argv 与 `--rg` 转发/CLI `--rg` 搜索与缺失拒绝/
  远程同源代理策略）
  与 `tests/shell-ui-smoke.mjs`（6 项真实 headless Edge/CDP：跨源 iframe OOPIF、postMessage 握手
  URL 无 token、context 切换工作区/主题/语言、`wsr:open-file`、重复 init 幂等、零异常）；
  `tests/run-all.ps1` 增至 9 步全过。隔离 DSH Web 真机（AItmp 独立 verify home + dev-link + 独立端口 +
  headless Edge/CDP）：DSH 页面只加载薄壳（插件组合包内无旧 UI 标记）、点击入口打开第四栏并绑定
  IPv6 daemon iframe OOPIF、握手后独立 UI 载入工作区树、`wsr:open-file` 打开 `hello.txt`、刷新后
  持久化自动重开且复用同一 daemon、零运行时异常；关闭 DSH Host 后 daemon 子进程随之退出（stdin EOF）。
  证据：`tmp/evidence/l2-phase3/{dsh-shell-open.png,dsh-shell-reload.png,dsh-shell-smoke-result.json,shell-bridge-smoke.png,shell-bridge-smoke.json}`。

### Phase 4：功能收尾、迁移与清理（已完成，2026-12-22）

- [x] 终端策略定案与实现：**可选 DSH 桥**。独立 UI 内懒加载 xterm 6 + addon-fit 渲染终端，经薄壳
  postMessage 桥（`wsr:term-open/release/ack/write/resize/connect/refresh/close/recover` ↔
  `wsr:term-state/recovered`）调用 DSH `webTerminals`（不注入服务、结构化探测）；会话限定当前工作区；
  帧回执在 UI 写完快照/输出后 ack，壳把 DSH 模型的渲染帧节流背压原样转发；关闭页签居中确认后
  `host.close` 终止宿主进程，切走页签只 detach；可接入终端列表来自 `host.recover`。独立直开模式
  明确显示不支持终端（不启动本地 PTY，不自建原生 helper）；薄壳不承载 xterm 代码。
  任务页数据源定案：当前插件/DSH 公开面没有可桥接的跨会话子代理/后台任务数据接口，保持诚实占位
  （不伪造数据；旧版任务页本身亦为占位）。
- [x] 持久化迁移与同步：薄壳 `buildContext` 读取 DSH-origin `dsh.workspace-region.v1.prefs.v2` 与当前
  `dsh.workspace-region.v1.<workspaceId>`，随 `wsr:init`/`wsr:context` 的 `legacy` 字段交给独立 UI；
  `State.importLegacy` 仅在独立 origin 对应键不存在时导入（幂等、不覆盖用户后续修改），映射旧
  `active`/`tabs` 形状（文件/终端实例、tree.expanded）与核心偏好；独立 UI 再经
  `wsr:persist-workspace`（校验当前工作区、tabs 实例数组上限）与 `wsr:persist-prefs`（字段白名单合并）
  同步回 DSH-origin 键域，薄壳 `width` 合并写入不丢 `tabs`（全局 `shown` 存独立键）。daemon 重启更换 origin 端口后
  新 origin 重新导入即可恢复页签/偏好（隔离 DSH 真机验证）。路由前缀、键名、快捷键契约未改。
- [x] 清理旧 DSH host 业务路由与包分发：`index.js` 只注册 `/workspace-region/daemon` 生命周期薄路由
  （围栏/方法/404 保留），旧 `/workspace-region/{bundle,fs,git,vcs,raw,res,clientlog}` 不再挂到 DSH Host；
  `host/routes/*` 共享实现仅由 `daemon/server.js` 与 `host-smoke` 复用。`package.json files` 移除
  `client.js`（不再随离线包/安装分发）；仓库内旧 `client.js` + `verify/render-smoke.mjs` 已在 Phase 5 删除。
- [x] 验证与证据：`tests/phase4-smoke.mjs` 扩到 6 项（包入口/不随包分发 legacy、薄壳终端桥与 legacy
  读取标记、`State.importLegacy`/终端页签持久化/幂等与分屏状态模型、i18n/chunk 白名单、可选 Desktop
  webview/代理独立窗口标记、Host 仅生命周期路由）；`tests/shell-ui-smoke.mjs` 扩至 8 项（旧数据迁移 +
  持久化同步消息 + 终端假壳桥全流程）。隔离 DSH Web 真机（AItmp 独立 verify home + dev-link + 独立端口 +
  headless Edge/CDP）8/8 PASS：薄壳启动/无旧 UI、旧 Host 路由已 405 未处理而 daemon 生命周期正常、
  旧 DSH-origin 页签/偏好导入独立 origin（树展开/文件页签/hello 预览）、`wsr:open-file` 与相对页签
  同步回 DSH-origin、真实 DSH 终端创建 PTY/xterm 渲染/`dir` 输入执行/确认关闭、daemon restart 更换
  origin 后从 DSH-origin 重新导入页签与偏好、零运行时异常；证据
  `tmp/evidence/l2-phase4/{dsh-terminal.png,dsh-shell-restart-reimport.png,dsh-shell-phase4-result.json}`。

### Phase 5：旧 UI 清理、远程代理/独立窗口与 Desktop 可选 webview（已完成，2026-12-22）

- [x] 删除仓库内旧 `client.js`（约 806 KB）与 `verify/render-smoke.mjs`；`tests/run-all.ps1` 移除渲染冒烟
  步骤（默认 9 步，`-WithInstallTempProfile` 10 步）；`tools/build-offline.ps1` bundle 只按 `package.json`
  `files` 白名单复制（不再带 render-smoke）；`tests/phase3-smoke.mjs`/`phase4-smoke.mjs` 断言旧文件不存在。
- [x] 远程 Web 同源代理：`host/daemon-proxy.js`（loopback target、转发白名单、剥离 DSH cookie/Origin/
  Referer、`Authorization: Bearer`/`wsr_token` cookie 翻译为 daemon bearer、流式转发、HEAD/错误/502）；
  `host/routes/daemon-shell.js` 增加 `/workspace-region/daemon/proxy/*`（308 补尾斜杠、只允许 GET/HEAD/POST、
  走连接围栏与 daemon 状态检查），bootstrap/restart 根据 `x-wsr-strategy`（direct/proxy）或非 loopback
  Host 返回 `{container:"proxy", url:"/workspace-region/daemon/proxy"}`；`shell-client.js` 按页面
  loopback 判定发送策略、`originOf`/`frameUrlOf` 支持相对代理 URL；`standalone/api.js` 按当前脚本
  路径推导 base path，静态资源/API/raw/bundle 全部加代理前缀。
- [x] 独立窗口降级：薄壳错误卡在已取得 bootstrap 时提供「在新窗口打开」（`data-wsr-popout`），目标为
  容器 URL（远程为同源代理根，本地为 daemon 根）+ `#access_token` fragment；顶层 standalone 读取
  fragment 后立即 `history.replaceState` 清除并改用 Bearer/sessionStorage（独立代理页实测通过）。
- [x] Desktop webview 可选增强：`shell-client.js` 检测到 `window.dshDesktop.browser.acquire/release` 且为
  direct/本地页面时，按薄壳生命周期固定存储键（`dsh-workspace-extsidebar:workspacebar`）`acquire` 一次
  lease（不绑定当前工作区），在容器内创建 `<webview name partition src=about:blank#lease>`，
  `dom-ready`（一次性）后 `loadURL(daemon/?wsr_embed=desktop)`；guest 以 `wsr_embed=desktop` 进入嵌入式
  模式，等待 `dsh-app://app` 来源的 `wsr:init`（token 不经 URL），宿主→guest 用
  `webview.contentWindow.postMessage`，guest→宿主用 `console-message` 前缀 `__WSR_WEBVIEW__:` + 每租约
  随机 bridge id（拒绝伪造消息与 HTML 预览等子内容冒泡，限制 4MB；`%` 转 `\u0025` 防止 console 格式化）；
  普通工作区导航只发 `wsr:context` 并应用目标工作区宽度，复用同一 `<webview>`/lease（不重建、不冷启动）；
  最近会话列表（`.drs-list [role='treeitem'], .drs-back` 的 click/Enter/空格）在 `rebind` 中锁定第四栏
  当前工作区与宽度（`recentForeignSession`），跨工作区点击不切工作区、不发 `wsr:context`，下一次非最近
  导航清除锁定；退出/隐藏/重载/回退时释放 lease，`webviewFallback` 自动回退 iframe（acquire 失败、加载失败、异常导航、
  guest 崩溃/销毁、启动超时）；shell 的 `shown=true` 合并写入修复启动竞态。
- [x] 验证与证据：
  - 自动门禁：`tests/phase3-smoke.mjs` 12 项（含代理策略/认证/NDJSON/308/405）、`tests/phase4-smoke.mjs`
    6 项、`tests/standalone-ui-smoke.mjs` 19 项（含代理挂载/高级视图/分屏/预设/紧凑链）、
    `tests/daemon-smoke.mjs` 18 项、`tests/shell-ui-smoke.mjs` 8 项；`tests/run-all.ps1` 9 步。
  - 隔离 DSH Web 远程模式（`remote.test` 经 Edge `--host-resolver-rules` 指向本机回环、
    DSH `--trusted-host remote.test`；独立 home/profile/fixture）：9/9 PASS —— proxy bootstrap/容器、
    资源全部走代理且无直连 loopback、高级视图（Markdown TOC/Mermaid/查找/HTML 沙箱/JSONL/文件查找/
    行跳转/替换/图片）、搜索预设、紧凑目录链、分屏拖拽/调整/关闭、批量关闭确认、真实终端桥、刷新持久化、
    独立窗口代理直开（fragment 清理/资源前缀）、零异常；证据 `tmp/evidence/l2-phase5/remote-proxy-*.{png,json}`。
  - 隔离 Desktop（独立 DSH home/user-data-dir，dev-link 两 bundle）：7/7 PASS —— 自动选择 webview 容器、
    lease/partition/无 token URL、guest 握手与 embedded diag、打开文件与持久化回写、伪造 bridge 消息被拒、
    真实终端桥双向通信、刷新更换 lease 并恢复页签、零异常；证据 `tmp/evidence/l2-phase5/desktop-webview-*.png/json`。
  - 崩溃回退真机：通过 CDP 使 guest 崩溃，薄壳自动释放 lease 切换 to iframe、写入 `webviewFallback`
    并由 iframe 正常启动独立 UI，2/2 PASS；证据 `tmp/evidence/l2-phase5/desktop-webview-fallback-result.json`。

### 增量：独立 UI 旧版功能对齐（2026-12-22，已完成）

- [x] 设置页/偏好对齐：`prefs.v2` 保留旧版全部字段——`hiddenTypes`、`instRows`、`treeSort`、`treeCompact`、`wrapLines`、`autoSave`、`autoEdit`、`mdPreview`、`mdToc`、`tortoise.enabled/hidden.{svn,git}`、`shortcuts {findInFile,searchFiles,goToLine}`；设置页复刻旧版分组与行为（最后可见页签不可隐藏、单页签自动收起类型行、隐藏当前类型回退、快捷键录制/Esc/恢复默认、Tortoise 指令全选/全不选）；薄壳 `writePrefsMerge` 同步允许这些字段。
- [x] 右键菜单对齐：`ContextMenu` 支持嵌套子菜单；文件树行/目录行、文件页签的完整文件动作（打开/新页签/默认打开+宿主 `desktopFiles.applications` 应用列表/reveal/新建文件目录/重命名/删除/复制相对绝对路径与文件名/查看改动/TortoiseSVN/Git 子菜单）+ 多选批量复制/删除/清除；`TreePane` 通过 `PromptDialog`/`Dialog` 完成创建、重命名、删除并同步打开实例、草稿与树刷新；页签菜单含再开一个、分屏、关闭其他/右侧/全部；Tortoise 指令目录与 `vcs/tools|repo|launch` 接入最近仓库探测与缓存。
- [x] 薄壳可选宿主外开桥：`inject` 增加 `remote.desktopFiles`；`wsr:open-external`/`wsr:list-applications` 请求带 `requestId` 并应答 `*-result`，校验路径规范化与工作区包含性、应用 id 长度/控制字符；Web/Desktop 可用 `desktopFiles.open/applications`，独立直开模式返回不可用；`phase3-smoke` VM 测试、`shell-ui-smoke` 桥接测试均覆盖。
- [x] 文件工具栏折叠与窄栏：`.wsr-filebar` 全功能栏可收起为 `.wsr-filebarHandle` 并持久化 `tabs.fileBarCollapsed`；容器查询 500px 折叠次要按钮与模式文字进「⋯」更多菜单（新建/刷新/收起/大小写/正则），340px 再收行内选项；页签条 `data-rows=1|2` 与尾部「更多」菜单切换/全部关闭；宽栏恢复完整图标行。
- [x] 自动验证与真机证据：`standalone-ui-smoke` 27 项、`phase3-smoke` 13 项、`shell-ui-smoke` 9 项全过（真实 headless Edge/CDP + VM）；隔离 DSH Web 真机 7/7：设置页渲染/持久化、树菜单+TortoiseGit 嵌套子菜单、外开越界拒绝、工具栏折叠持久化、autoEdit 自动编辑、页签菜单、零异常；证据 `tmp/evidence/l2-standalone-parity/` 与 `tmp/evidence/l2-phase2/`、`tmp/evidence/l2-phase3/`。

### 增量：文件树面板收起与展开（2026-12-22，已完成）

- [x] `tabs.treeCollapsed`（`state.js` `normalizeTabs` 默认 `false` + `setTreeCollapsed`）：按工作区持久化在既有 `dsh.workspace-region.v1.<workspaceId>` 的 `tabs` 内；旧数据不因旧 `layout` 字段默认收起。
- [x] 文件工具栏常驻 `.wsr-filebarTreeToggle`（`panel` 图标，`aria-pressed` / 图标提示随状态切「收起文件树 / 展开文件树」；位于新建文件之后，不在 `.wsr-filebarSecondary` 中，窄栏不折进「⋯」）。收起时 `.wsr-treePane[data-hidden="true"]` 仅 `display:none`（保持挂载，展开态/滚动/搜索结果不丢）；宽栏内容占满整宽、窄栏（≤640px 堆叠）内容占满整高；不触碰页签与分屏。
- [x] 展开联动：有活动工作区文件页签且搜索空闲时逐级展开祖先目录、同步默认创建目录并排队 reveal（滚动 + 短暂高亮）；发起新搜索（`runSearch` 非完整路径分支）自动展开已收起的树，完整路径查询不展开，清空搜索不自动收起；收起且无打开页签时内容区显示 `tree.collapsed` + 「展开文件树」按钮（不再显示 `tree.empty` 文案）；从树内收起时焦点交还开关。
- [x] 验证：`tests/standalone-ui-smoke.mjs` 新增 1 项（28/28 PASS，宽/窄栏收起与内容占满、展开 reveal、搜索自动展开、收起空态、持久化）；`run-all.ps1` 9 步全过；隔离 DSH Web 真机探针 6/6 PASS（`tmp/evidence/tree-collapse-real/`：01–06 截图 + `result.json`）；临时 home/workspace/Edge profile 与隔离实例已清理。

### 增量：搜索模式切换按钮合并（2026-12-22，已完成）

- [x] 搜索框左侧原来并排的「文件名」「内容」两个分段按钮（`.wsr-modeSwitch` / `.wsr-modeBtn`）合并为单个切换按钮 `.wsr-searchMode`：显示当前模式图标（文件名 `file` / 内容 `changes`）与短标签（`search.modeName` / `search.modeContent`），`data-mode` 标记当前状态，`aria-label` / `title` 沿用 `search.modeSwitch`；点击在两种模式间切换，保留当前查询并立即重跑（`switchMode` 逻辑不变）。内容模式用强调色 + `--accent-soft` 浅底标示激活态；容器查询 ≤500px 时隐藏 `.wsr-searchModeText` 仅留图标。
- [x] 验证：`tests/standalone-ui-smoke.mjs` 更新全部模式操作与断言（`setSearchMode` 辅助按 `data-mode` 切换；新增单按钮存在/无旧双按钮/标签与内容态断言），29/29 PASS；`run-all.ps1` 9 步全过（静态 81 / PII 94 文件 0 命中 / host / daemon 18 / standalone-ui 29 / phase3 13 / shell-ui 9 / phase4 6 / 组合 6）；隔离 DSH Web 真机探针 5/5 PASS（真实第四栏 OOPIF 窄栏 434px 图标切换、宽栏 640px 标签+强调色切换与查询保留、零异常），证据 `tmp/evidence/search-mode-toggle/`（01–05 截图 + `result.json`）。

### 增量：独立 UI 顶栏窄栏适配（2026-12-22，已完成）

- [x] 根因与修复：`.wsr-workspacePick` 允许收缩（`min-width:0`）但内部 `<select>` 固定 `min-width:90/110px`，在 300px 最小栏宽下包装被压窄、下拉溢出并压到其后的 `.wsr-status` 文字；改为包装 `flex:0 1 auto; min-width:0; overflow:hidden`、`select` 用 `width:100%; min-width:0`（宽栏仍 `max-width:220px`，≤640px 150px），并给下拉补 `title`。
- [x] ≤420px：`.wsr-brand` 缩为 `brand` 图标（新增图标 + `title`，保留 `.wsr-brandText` 供宽栏与读屏）；选择器 `flex:1 1 auto` 占满剩余宽度；`.wsr-status` 16px 状态点 + 视觉隐藏的 `.wsr-statusText`（`role=status`/`aria-live` 保留），`data-tone=error` / `data-busy` 区分红/琥珀/默认蓝；`Workbench` 在窄宽且非稳定状态时渲染顶栏下方 `.wsr-statusBar`（24px，高亮错误色，`title` 全文）。`App` 跟踪 `steadyStatusRef` 基线、`applyStatus` 递增 `seq`，`matchMedia('(max-width: 420px)')` 变更同步布局；窄宽下非错误/非忙碌的临时状态 4 秒后自动恢复稳定基线，错误持续到下次操作；连接/读取树状态标 `steady`/`busy` 供分类。
- [x] ≤340px：新增 `.wsr-topActions` 包裹功能页签折叠按钮、设置按钮与 `.wsr-topMore`（「⋯」）；媒体查询隐藏两枚 Tooltip 按钮、显示「⋯」，点开复用 `ContextMenu`（功能页签折叠/展开带勾选与单页签禁用、设置带勾选），选择即切换。
- [x] 验证：`standalone-ui-smoke` 29/29 PASS（新增 1 项覆盖宽/420/300 状态与几何、状态条自动消失与错误持久、⋯ 菜单）；`run-all.ps1` 9 步全过；隔离 DSH Web 真机 6/6 PASS（第四栏 OOPIF 实测 299px，零异常），证据 `tmp/evidence/topbar-narrow-real/`（01–06 截图 + `result.json`）。

### 增量：查看/编辑态一致性、大文件折行与自动保存头栏（2026-12-22，已完成）

- [x] 根因：① 大文件预览因 `virtual` 虚拟化分支强制 `wrap=false`，导致「长行自动换行」只在编辑态生效；② 头栏 `flex-wrap: wrap` + 动作区在保存期间插入临时 `wsr-viewerNote` 使窄栏整组按钮折到第二行再折回；③ 自动保存开启时仍渲染手动「保存」按钮；④ 预览行号槽（`11px` 字体、`+16px` 最小宽、无右边框、20px 行高、无左/下内边距）与编辑行号槽（`12px`、`+24px`、1px 边框、18px 行高、不同 padding）不一致，正文起始列与首行顶部也不一致。
- [x] 长行折行统一：`>1500` 行或 `>400KB` 的代码/文本查看改用 `buildCodeRowChunks` 生成每 100 行的 `.wsr-codeChunk`（`content-visibility:auto; contain-intrinsic-size:auto var(--wsr-chunk-h)`，估算行高按 72 字符/行），每条物理行仍为 `.wsr-codeRow` 栅格行，折行与物理行号一一对应；`wrap = prefs.wrapLines !== false` 在查看/编辑一致（关闭时查看 `data-wrap=false` 横向滚动、编辑 `wrap=off`）。`scrollCodeToLine` 以 `style.setProperty("content-visibility","visible")` 强制目标块布局，并在随后两帧按目标行实际矩形校正居中，Go-to-line/查找/内容搜索光标行在分块大文件上生效（`30000` 行夹具 3758128 字节：首屏 81ms / 全量 820ms / 滚动 rAF 中位 16.4ms、最大 19.4ms）。
- [x] 自动保存头栏：编辑态 `prefs.autoSave !== false` 时不渲染 `#saveFile`（手动保存设置关闭后才显示）；保存状态前缀进入 `#fileMeta`（`正在保存…` / `已保存` + 行数·大小，编辑态行数跟随草稿），移除动作区临时 `wsr-viewerNote`；`.wsr-viewerHead` / `.wsr-viewerActions` 固定 `flex-wrap: nowrap`，`#fileMeta` `flex:1 1 40px` 防止文本变化引起布局跳动，≤420px 收紧头栏 gap/padding/按钮 padding 并限制标题宽度 32%，300px 栏宽保存中头栏高度保持 34px 单行。
- [x] 查看/编辑排版对齐：`.wsr-codeNo` 与 `.wsr-editorGutter` 统一 `width: calc(var(--wsr-line-digits, 2) * 1ch + 19px)`、12px 字号、18px 行高、`padding: 0 8px 0 10px`、`1px` 右边框、同一等宽字体；`.wsr-codeRow` 改 `grid-template-columns: calc(... + 19px) minmax(0,1fr)`（no-wrap 时 flex `max-content`），`.wsr-codeText` 统一 `padding:0 12px; line-height:18px; white-space:pre-wrap; overflow-wrap:anywhere; word-break:normal`；`.wsr-code` 统一 `line-height:18px; tab-size:4; padding:8px 0 12px`；`.wsr-editorArea` 统一 `padding:8px 12px 12px`，`.wsr-editorMirror` 补 `tab-size:4`；预览虚拟滚动常量移除（保留 JSONL 虚拟窗口）。
- [x] 验证：`standalone-ui-smoke` 31/31 PASS（新增「viewer header…」：300px 栏宽下拉慢 `/fs/save` 测保存中/后头栏高度/几何/无保存按钮/状态前缀，手动保存模式显示 Save；新增「viewer parity…」：1600 行 `large-wrap-lines.txt` 预览折行+分块 Go-to-line、预览/编辑行号槽宽/文字起点/首行顶部/字体/行高/边框/padding 全等、换行开关双边生效）；`run-all.ps1` 9 步全过（静态 81 / PII 94 文件 0 命中 / host / daemon 18 / standalone-ui 31 / phase3 13 / shell-ui 9 / phase4 6 / 组合 6）；隔离 DSH Web 真机 4/4 PASS（真实第四栏 OOPIF：分块折行预览、Go-to-line 1400、编辑/预览几何一致且无 Save、自动保存头栏单行状态；零 diag 错误），证据 `tmp/evidence/viewer-parity/` 与 `tmp/evidence/l2-phase2/standalone-ui-smoke-{viewer-header-narrow,preview-wrap,editor-parity}.png`。

### 增量：会话文件右键「在工作区内打开」（2026-12-23，已完成）

- [x] 入口：薄壳动态 `ctx.inject(["contextMenus"])` 注册 `workspace-extsidebar.openInWorkspace`（target `file`、order `90`），复用宿主共享文件上下文菜单（会话 `@file`/Markdown 链接、文件预览/文件树等）；`package.json` `dsh.client.inject` 增补 `@deepseek-ai/dsh-client-ui-context-menu`。
- [x] 目标解析与安全：仅当当前第四栏绑定工作区与目标 `sessionId` 所属工作区一致时出项；`path` 支持工作区内相对路径（转工作区相对 key）与绝对路径（工作区内为普通页签、工作区外走既有 `/workspace-region/res/open` token 外部页签）；拒绝工作区根目录本身、`..` 逃逸/盘符/控制字符等非法相对路径；不新增 Host/daemon/fork 路由。
- [x] 打开链路：`shell-client.js` 维护 15 秒 TTL 待打开队列（切工作区/关闭清理），第四栏收起时写全局 `dsh.workspace-region.v1.global` + `layout.openWorkspacebar(true)` 自动展开，在 `wsr:ui-ready`/`wsr:init`/iframe load 或 webview ready 后 flush `wsr:open-file {path, relativePath?, line?}`；`standalone/app.js` 校验 payload 后按 `relativePath` 打开普通工作区页签（`line` 定位）或按绝对路径打开外部页签；`standalone/state.js` `openFileInstance`/`openExternalInstance` 支持 `cursorLine`。窄窗让位（`shown && !canShow`）时经 `contextMenus.notify` 提示并清队列，不静默失败。
- [x] 验证：`phase3-smoke` 15/15（菜单贡献/目标解析/待打开队列/toggle 展开）、`phase4-smoke` 6/6（`cursorLine`）、`shell-ui-smoke` 10/10（相对路径 + 行号滚动）、隔离 DSH Web 真机两轮 18/18（首轮 10/10 菜单/自动展开/工作区页签；第二轮 8/8 Markdown 外部绝对路径 + `#L35` 外部页签滚动定位；证据 `tmp/evidence/session-open-in-workspace/{result.json,result-ext.json}`）。

### 增量：页签浮出为浮窗（2026-12-26，已完成）

- [x] 宿主级浮窗层：`shell-client.js` 在 `shell.overlay` 注册 `workspace-extsidebar.floats`（`useDocumentPortal()` 挂 `body`，fixed 视口坐标 `z-index:65`，标题栏安全区），按工作区渲染浮窗面板与独立 iframe guest（`?wsr_float=1`，token 仅 `wsr:init` postMessage 不进 URL）；复用 daemon endpoint 与同源代理，外观主题/语言经 `wsr:context` 同步；表面恒不透明，不受第四栏透明度滑块影响。
- [x] 交互与协议：页签右键「浮出为浮窗」或拖出第四栏（壳 capture `dragover/drop` → `wsr:float-drop`）；`wsr:float-detach-request → detached / detach-rejected` 完成页签迁移；浮窗可拖动标题栏移动、四角缩放、按下置顶（z 顺序持久化）；`wsr:float-dock-request/close-request` + `wsr:float-restore` 完成收回（自动展开隐藏的第四栏）与关闭（脏文件三选确认、保存并关闭写盘，失败留在浮窗）；`FloatApp` 单文件 guest 不读写工作区 tabs。
- [x] 持久化：布局记录存 `dsh.workspace-region.v1.floats.<workspaceId>`（只存 row/rect/顺序，不存草稿），刷新/重启恢复；不读写 `dsh.sidebar-right.v1.*`/`dsh-sidebar:v1:*`/`dsh.workspace-sidebar.*`，不注册右栏/dockkit。
- [x] 验证：`phase3-smoke` 17/17（float core VM 用例）、`standalone-ui-smoke` 46/46（float guest 浏览器回归）、`shell-ui-smoke` 12/12、`phase4-smoke` 8/8（协议/词典/禁止右栏耦合静态守卫）、`check-static`/`check-pii` 全绿；隔离 DSH Web 真机 17/17 PASS，证据 `tmp/evidence/float-window/`。

## 4. 验证门禁

| 层 | 命令 | 覆盖 |
|---|---|---|
| 静态 | `.\tests\check-static.ps1` | JS 语法、package.json files 存在性、离线白名单、旧文件不存在 |
| PII | `.\tests\check-pii.ps1` | 文档/代码无个人信息/凭证（含 loopback 字面量规避规则） |
| Host 冒烟 | `node .\tests\host-smoke.mjs` | 共享路由与 Host 围栏/仅生命周期路由 |
| Daemon 冒烟 | `node .\tests\daemon-smoke.mjs` | 独立进程生命周期、认证、bootstrap、list/read/save/search/git/watch（含多路径 POST）、背压/大文件流读/日志目录/health/stdin 握手/单实例、静态壳全部 standalone 资源 |
| 独立 UI 冒烟 | `node .\tests\standalone-ui-smoke.mjs` | 真实 headless Edge/Chrome + CDP：boot/树/查看编辑保存/流式搜索替换/watch/图片/外部路径/Markdown TOC+Mermaid/HTML 沙箱/JSONL/查找跳转替换/搜索预设/紧凑目录链/分屏/批量关闭/代理挂载/零 console error（无浏览器时 SKIP） |
| 薄壳生命周期冒烟 | `node .\tests\phase3-smoke.mjs` | Host 薄路由围栏/方法/懒启动/bootstrap/工作区变更重启/restart/shutdown/销毁回收/token 不入 argv/`--rg`；远程代理 bootstrap/静态/Bearer/​cookie/NDJSON/308/405 |
| 薄壳桥接浏览器冒烟 | `node .\tests\shell-ui-smoke.mjs` | 真实 headless Edge/Chrome + CDP：跨源 iframe OOPIF、postMessage 握手 URL 无 token、context 切换、open-file、重复 init、旧数据迁移、持久化同步、终端假壳桥全流程、零异常（无浏览器/IPv6 loopback 时 SKIP） |
| Phase 4 功能/容器/迁移冒烟 | `node .\tests\phase4-smoke.mjs` | 包入口/不随包分发 legacy、终端/持久化桥、`State.importLegacy`/分屏模型、i18n/chunk 白名单、Desktop webview/代理独立窗口标记、Host 仅生命周期路由 |
| 组合/安装 | `.\tests\run-all.ps1 [-WithInstallTempProfile]` | 全量门禁（默认 9 步，含隔离安装 10 步） |
| 真机 | `tests/ACCEPTANCE.md` + 隔离实例 | 隔离 DSH Web/Desktop：薄壳/终端桥/迁移/路由回收/远程代理/独立窗口/Desktop webview + 崩溃回退；证据 `tmp/evidence/l2-phase{2,3,4,5}/` |

### 增量：第四栏背景与壁纸自持（2026-12-24，已完成）

- [x] 设置页新增「背景与壁纸」自持组：`prefs.appearance {opacity: 0–100 数值, wallpaper: page|custom|none, image, veil}`（薄壳 `writePrefsMerge` 白名单/校验，同步回 DSH-origin）；`data-wsr-opacity` 直接作用于独立 UI 面板（存在即 `<100%`，alpha 由 `--wsr-surface-opacity` / `--wsr-surface-opacity-subtle` 驱动），与页面 token/壁纸无关；自定义图片支持 URL/data URL 或本地选图（FileReader + canvas 压缩），无页面壁纸时也绘制；暗纱浓度 0–100%（guest 内 body 固定层）。
- [x] 与 `dsh-wallpaper` 完全解耦：该 bundle 移除 `dsh-wallpaper-change` 事件与 README 第四栏段；薄壳删除 `wsr:wallpaper`/`__dshWallpaper` 桥，`readWallpaperContext` 改为直接读 body/html/`.dsw-skil-bg` 计算 `background-image`（不看 token，不做透明检测），观察 DOM/style 变更 + resize 防抖刷新；context `wallpaper{active,image,imageLen,x,y,width,height}` 保留按帧 elision；legacy 仅在 init/工作区切换时附带，避免大壁纸随 resize 重复传输。
- [x] 验证：`phase4-smoke` 7/7、`standalone-ui-smoke` 41/41、`shell-ui-smoke` 11/11、`run-all.ps1` 9 步全过；隔离 DSH Web 真机（`test-home` verify profile，无 wallpaper 插件）11/11，证据 `tmp/evidence/appearance-real/`。
- [x] 修复（2026-12-24）：半透明/透明真正透出主页面——`standalone/style.css` 在 `data-wsr-opacity` 下把 `html, body` 背景置为 `transparent`（面板继续用半透明/透明变量），薄壳 `.wsr-shellRoot` / `.wsr-shellFrame` / `.wsr-shellWebview` 背景改为 `transparent`；此前两处实色底让透明度在无壁纸或页面未改 token 时完全看不出变化（跨源 iframe / Desktop webview 本身支持透明合成，已用红底对照实测）。页面有壁纸时直接透出并按父视口切片对齐；页面仅设背景图不改 token 时 guest 自绘切片兜底；移除壁纸只清壁纸、保留透明度。验证：`standalone-ui-smoke` 41/41（新增 `html/body` 透明/恢复实色断言）、`phase3-smoke` 15/15（壳容器透明 CSS 守卫）、其余冒烟全过；真实 Desktop（webview）与隔离 Web（iframe）CDP 实测均生效，证据 `tmp/evidence/appearance-transparent-real/`。
- [x] 通用性核对（2026-12-24，参考第三方插件 `dsh-ui-appearance` v0.2.1，仅作参考不针对适配）：该插件把壁纸画在 `body` 内 `position:fixed; inset:-48px; z-index:-1` 的 `#dsw-appearance-bg` 的 `::before` 上（`background-image: var(--dsw-appearance-bg-image)`，`blob:` URL 写于 body 内联变量），并把 `--dsw-alias-bg-base` 打孔为 transparent；`pageWallpaperImage()`（body/html/`.dsw-skil-bg`）读不到这种实现（`data-wsr-wallpaper` 为 null），但跨源透明合成直接透出其渲染结果——隔离 DSH Web 实例经插件自身设置 UI 上传 4 色块 PNG 后，第四栏半透明/透明时透出同一张壁纸（像素采样：opaque 第四栏 `(14,16,19)`，semi/transparent 与主页面同位置一致 `(127,127,0)` / `(127,64,0)`），未新增任何插件专属选择器/事件/变量；证据 `tmp/evidence/appearance-plugin-generic/`。
- [x] 修复（2026-12-24）：透明/半透明模式下右键菜单可读性——`standalone/style.css` 为 `.wsr-menu` 增加独立于 `--panel` 的 `--menu-bg`（浅 `rgba(250,251,253,0.82)` / 深 `rgba(30,34,42,0.82)`）与 `--menu-blur`（`blur(24px) saturate(1.5)`），根节点背景透明、磨砂层放 `::before`（`z-index:-1`、`border-radius:inherit`、`pointer-events:none`）以保持嵌套固定定位子菜单的视口坐标；覆盖文件树/页签右键与所有 `ContextMenu` 下拉。验证：`standalone-ui-smoke` 41/41（透明模式菜单表面断言）、`run-all.ps1` 9 步全过；隔离 DSH Web 真机 7/7（透明/半透明/不透明三态表面一致、TortoiseGit 子菜单视口坐标正确、零异常），证据 `tmp/evidence/menu-frost/`。
- [x] 修复（2026-12-25）：浮层弹窗透明底可读性——`.wsr-dialog` 表面从 `var(--panel)` 改为同一套 `--menu-bg` + `--menu-blur`（磨砂面直接放根节点：弹窗内无固定定位子元素，不需要菜单的 `::before` 间接层），覆盖搜索过滤弹窗、叠层的「保存为配置…」命名弹窗与全部确认/输入浮层；三态透明度下弹窗外观一致，`--panel` 面板语义不变。验证：`check-static` 97 项、`standalone-ui-smoke` 41/41；隔离 DSH Web 真机 9/9（透明/半透明/不透明三态搜索过滤 + 叠层命名弹窗表面均为 `rgba(30,34,42,0.82)` + `blur(24px) saturate(1.5)` 且一致、`diag.errors=[]`、零异常），证据 `tmp/evidence/dialog-frost/`。
- [x] 合并透明度选项（2026-12-26）：原「不透明 / 半透明（62%）/ 透明」三档合并为「不透明 / 透明」两态 + 「面板不透明度」滑块（0–100%，步进 5%；点「透明」默认 60%，0% 全透、100% 自动回到不透明）；`prefs.appearance.opacity` 从字符串改为 0–100 数值（不做旧值兼容，非法/旧字符串归一为 100 不透明）；`data-wsr-opacity` 变为存在性开关（值 `on`），面板 alpha 由 root 内联变量 `--wsr-surface-opacity` / `--wsr-surface-opacity-subtle`（按 55/62 比例派生）驱动，`style.css` 合并为单一 `:root[data-wsr-opacity]` 规则；`shell-client.js` `writePrefsMerge` 白名单改为数值校验；i18n 增 `settings.opacityLevel` / `settings.opacityLevelHint`、删 `settings.opacitySemi`。验证：`check-static` 97、`check-pii` 12/0、`phase3-smoke` 16/16、`standalone-ui-smoke` 45/45、`shell-ui-smoke` 12/12、`phase4-smoke` 7/7（thin-shell 阈值与 `phase3` 对齐 200 KB）；隔离 DSH Web 真机 11/11（设置合并 UI、默认 60%、滑块 25%/0%/100%、DSH-origin 数值同步、清 guest prefs 后 reload 恢复 25%、零异常），证据 `tmp/evidence/opacity-merge/`。

## 5. 风险与边界

- **容器路线（已实测并落地）**：跨源 iframe 在 Desktop（`dsh-app://app` → loopback）天然 OOPIF；本地 Web 必须
  让 daemon 与 DSH 页面不同 site（如 DSH 页面走 IPv4 loopback + daemon 走 IPv6 loopback）才是独立渲染进程，
  同站不同端口会共享 DSH 渲染进程。远程 Web 使用 Host 同源代理（`/workspace-region/daemon/proxy/*`），
  错误卡可经代理独立窗口直开；Desktop 可选 `<webview>` 租约属内部 preload API（partition 非持久，
  由 `legacy`/`persist-*` 同步恢复），任何失败/崩溃自动回退 iframe，默认 iframe 路线仍保留。
  隔离 DSH Web/Desktop 真机已确认 OOPIF、握手/桥接、代理/独立窗口、webview 与回退、Host 退出子进程回收。
- **旧 UI 已清理**：旧 `client.js`（约 806 KB）与 `verify/render-smoke.mjs` 已删除；独立 UI 全量承接原
  核心/高级能力（终端经可选 DSH 桥、任务保持诚实占位）。
- **终端（已定案为可选 DSH 桥）**：xterm 留在独立 UI，薄壳只转发 `webTerminals` 协议；独立直开模式明确
  不支持；自建 PTY 需平台 helper/原生依赖，留作 L3 独立产品选项。任务数据源无可用接口，保持诚实占位。
- **契约与迁移（已落地）**：持久化键/路由前缀/快捷键 id 未改；旧 DSH-origin 数据经 `legacy` 幂等导入并
  由 `wsr:persist-*` 同步回写，daemon 重启更换 origin 端口后可恢复；文档/门禁已同步。
- **安全**：daemon 是新的本地 HTTP 服务面，必须保持 token/loopback/Host/Origin/包含性/body 上限/无任意命令执行；
  远程代理必须保留连接围栏、剥离 DSH cookie/Origin/Referer、只转发必要头；独立 UI 的媒体/下载/外部打开能力
  走受校验桥，不直接开放文件系统；webview guest→host console 通道必须保留 per-lease bridge id 校验。
- **性能**：进程隔离保护 DSH，但独立 UI 仍需虚拟化/Worker/字节上限；daemon 仍需并发池/背压/取消；树 watch
  必须保持单连接多路径流，避免耗尽 Chromium 同源连接池。
