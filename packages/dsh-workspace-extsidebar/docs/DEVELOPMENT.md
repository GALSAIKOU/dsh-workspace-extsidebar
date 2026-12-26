# 开发文档：dsh-workspace-extsidebar

> **L2 独立进程现状（2026-12-22）**：当前默认入口是薄壳 `shell-client.js`（跨源 iframe / 可选 Desktop
> webview + 自动回退 / 远程同源代理与独立窗口降级 + 上下文/终端/持久化桥），工作台 UI 与数据路由运行在
> 独立 Workbench Daemon 进程，Host 仅注册 `/workspace-region/daemon` 生命周期与代理薄路由；高级视图
> 已全部迁入 `standalone/`，旧 `client.js` 与 `verify/render-smoke.mjs` 已从仓库删除。Phase 3/4 架构、
> 容器与安全策略、终端桥、迁移同步与真机证据见 `docs/DESIGN-l2-standalone.md`。下文 §1 架构图与
> `client.js` 相关说明为历史完整 UI 的维护参考（当前实现以 `standalone/app.js` / `state.js` 为准）。

面向本仓库维护者与二次开发者。阅读顺序：本文件 → `DESIGN.md`（设计定稿与证据链）→
`../../docs/LESSONS.md`（交付期踩坑机制总结）。

## 1. 架构总览

```
┌─ 布局 fork：forks/dsh-client-ui-layout-4col ──────────────────────────┐
│  lib/client.js（无构建）                                                │
│   ├─ computeColumns()      四轨求解（右栏先出价，第四栏吃余量）          │
│   ├─ AppFrame              外壳：Grid 模板 + 三个 DragHandle            │
│   ├─ createLayoutStore     defineStore：layoutInfo + 3 actions          │
│   ├─ LayoutController      ctx.layout 面（upstream 5 方法 + 3 新方法）   │
│   └─ root 座注册：children 声明 sidebar/main/rightbar/workspacebar/…    │
└───────────────────────────────────────────────────────────────────────┘
                                 ▲ 座位 workspacebar（owner props 见 §2.1）
                                 │
┌─ 插件：packages/dsh-workspace-extsidebar ──────────────────────────┐
│  client.js（~2700 行，无构建）                                          │
│   ├─ regionSource    工作区绑定 + 展示状态（forkPresent/workspaceId/...）│
│   ├─ tabsSource      一级类型 activeType + 二级 instances + active      │
│   ├─ treeSource      文件树（expanded/levels/compact/selected）         │
│   ├─ apply()         fork 探测 + 三处座位注册 + 快捷键 + 绑定           │
│   ├─ WorkspaceBarRoot  列：header + TypeBar + InstanceBar + body        │
│   ├─ FileTabBody    文件页：搜索(名/内容)+过滤+树或窗格               │
│   ├─ SettingsSheet  标题行齿轮打开的列级设置（页签显隐/编辑/折行）     │
│   ├─ SplitPanes     2+ 窗格：拖页签进入创建，拖分隔线改宽度           │
│   ├─ chunk 加载器    /workspace-region/bundle/* 按需注入                │
│   └─ rebind()/toggleRegion()/checkIntegrity()                          │
│  index.js（Host 半）  入口：inject + apply + 路由表                    │
│    └─ host/           实现：log/wire/router/workspace 共享层 +         │
│                       chunks/ripgrep/search-globs + routes/*（按组）   │
└───────────────────────────────────────────────────────────────────────┘
```

`client.js` / `chunks/*.js` 由 DSH 客户端模块系统或 chunk 加载器直接 `require`/注入；
`index.js` 是 Host 半入口，实现拆在 `host/`（共享层 `log`/`wire`/`router`/
`workspace` + `chunks`/`ripgrep`/`search-globs` + `routes/` 按路由组一文件；
纯 SVN 解析留在插件根 `vcs.js` 供 `tests/host-smoke.mjs` 直接 import）。
修改即生效（插件侧 HMR；**Host 半改动需重建
fiber**：`plugin_manager set_bundle <name> false` 再 `true`，或重启 DSH；fork 侧需页面重启，见 §5）。

## 2. 关键契约（不要违反，违反即违反约束 3）

### 2.1 座位 owner props（`workspacebar`）

| prop | 来源 | 用途 |
|---|---|---|
| `width` | `cols.workspacebar`（轨道实解） | 面板宽度 |
| `viewportWidth` | 帧 `getBoundingClientRect().width` | 抽屉判定 |
| `canShow` | `cols.workspacebar > 0` | 渲染门（false = 轨道已让步） |
| `preference` | `layoutInfo.workspacebar`（原始 bid） | **持久化只落这个值** |
| `track` | `layoutInfo.workspacebarTrack` | 轨道态（未用，留给扩展） |

### 2.2 持久化键域

- 写入：`localStorage["dsh.workspace-region.v1.<workspaceId>"]` =
  `{width, tabs}`（旧 `shown` 保留只读，仅用于首次播种全局开关）；全局开关
  `localStorage["dsh.workspace-region.v1.global"] = {shown}`（切换工作区不收起）。`tabs` = `{activeType, instances[], active{type:key|null}}`。
- 浮动文件窗：`localStorage["dsh.workspace-region.v1.floats.<workspaceId>"]` =
  `{version:1, floats:[{id, workspaceId, row, rect:{x,y,width,height}, createdAt}]}`；只保存布局记录，
  **不保存草稿/基线文本**，空列表移除键。
- **绝不读写**：`dsh.sidebar-right.v1.*`、`dsh-sidebar:v1:*`、`dsh.workspace-sidebar.*`。
- 落盘只写 `preference`（拖拽/回放），**不落求解 `width`**。
- 实例去重键：文件 = `file:<工作区相对路径>`；Git/任务为单实例；终端 =
  `terminal:<sessionId>:<contentId>`。文件实例字段：`{key,type,path,name,cursorLine}`；
  终端实例字段：`{key,type:"terminal",sessionId,contentId,terminalId?,name}`，
  其中 `contentId` 是宿主 `webTerminals` 的恢复绑定键（`dsh.terminal.binding.v1.*`，
  宿主自有键域，本插件只经 `view(sessionId,key,contentId,terminalId?)` 间接使用）。
  文件 / 外部 / 终端实例都不设每类型数量上限（旧的 `INSTANCES_PER_TYPE_MAX = 20` 已移除）：
  打开的新实例全部保留，不再静默丢弃；脏编辑态与终端进程由关闭确认保护。
- 切换工作区：`rebind` 用新工作区的 `tabs` 覆盖 `tabsSource`，并清空树缓存。

### 2.3 只读文件面（宿主 `remote.workspaceFiles`）

| 方法 | 用途 |
|---|---|
| `list(sessionId, path, signal)` | 懒加载目录；根目录传 `"."`，子目录传工作区相对路径 |
| `read(sessionId, path, {offset,limit}, signal)` | 预览文本页（1 基行号；`lines`/`eof` 是权威行数） |
| `search(sessionId, {query,excludedPaths,includeHidden,respectGitignore}, signal)` | 全局搜索（宿主 API；名称搜索已改走插件路由，见 §3.6） |
| `changes(sessionId, path, signal)` | `AsyncIterable<『ready』|『change』>`，目录 watch |

- **名称搜索不再使用宿主的 `search`**：宿主默认 `search.maxResults=512`、
  `search.maxEntries=100000`，超出会截断，而且只返回文件与由文件推导的祖先目录，
  空目录永远搜不到。0.9.x 起客户端改走插件 Host 的流式
  `GET /workspace-region/res/names`（见 §3.6）。上表保留 `search` 仅作宿主 API 参考，
  `list`/`read`/`stat`/`changes` 的载体会话语义不变。

- **载体会话**：工作区无自己的 Session，文件调用取该工作区 `sessions` 中
  `updatedAt` 最大的非归档会话（`carrierSessionId`）。载体变化会重建 watch。
- 客户端模块 `inject` 必须声明 `remote` 与 `remote.workspaceFiles`（嵌套属性访问
  受 cordis 守卫，参考 `dsh-better-sidebar` 的 `remote.session`）。
- **RemoteResult**：unary 方法（`list`/`read`/`search`/`stat`）**不 reject**，而是返回
  `{ok:true,value}` 或 `{ok:false,error:{code,message,details}}`（`dsh-client-connection`
  的 `ConnectionRpcResult`）。一律经 `unwrapRemote()` 解包后再读 `value`，失败读
  `error.message`。`changes` 是 stream，直接产出 `WorkspaceFileWatchFrame`。
  > 直接读 `result.entries` 不会报错，只会得到 `undefined`——树会静默显示为空。
- 结果落地前统一做**工作区守卫**：调用时记下 `region.workspaceId`，落地前比对，
  防慢请求串工作区。搜索另有单调 `requestId` 防旧查询覆盖新查询。

### 2.4 lazy chunk（B2 / B5）

- 路由：`GET/HEAD /workspace-region/bundle/<name>`，`<name>` 仅
  `markdown.js` / `mermaid.min.js` / `xterm.js` / `addon-fit.js` / `xterm.css`
  白名单；`index.js` 注入 `connection` + `webServer`，
  fence 用宿主 0.3.0 的
`ctx.connection.isTrustedRequest(req) === true`（认证已移入
`connection.authentication` 子服务；宿主 webserver 在 authorize 阶段
集中跑同一围栏，路由级检查保留作纵深防御；0.2.x 的
`requestRejection` 旧面已随旧宿主支持一并移除）。
- 缓存：响应 `cache-control: no-cache` + ETag（sha1 前 12 位，按 mtime/size 记忆），
  支持 `If-None-Match` → 304。内容类型按扩展名：`.css` → `text/css`，其余 JS。
- 客户端：`loadChunk(name, read)` 注入 `<script>` 一次并缓存 promise；
  `chunks/markdown.js` 注册 `window.__wsrChunks__.markdown`，
  `mermaid.min.js`（UMD）挂 `window.mermaid`；
  `loadChunkStyle(name)` 以 `<link data-wsr-chunk>` 注入样式表一次。
- xterm 6.0.0 + `@xterm/addon-fit` 0.11.0（MIT，vendor 自本机宿主 profile 的
  `@xterm/*` 包到 `chunks/`，不手改；许可证见 `chunks/xterm.LICENSE.txt`）。
  UMD 全局形态不同：`window.Terminal` 是类，`window.FitAddon` 是 `{FitAddon}`，
  读取时两种都接受。终端体首开才加载，首屏不受约 490 KB 影响。
- 主 `client.js` **不内联** markdown 渲染器与 xterm；查看器/终端体首开才注入。
- Host 半改动需重建 fiber（见 §1）；chunk 文件改动需刷新页面。

### 2.5 禁止清单（任何版本不得出现）

注册 `rightbar`/`rightbar.session`/`sidebar.right.pane.tab*`；调用
`ctx.sidebarRight`/`ctx.sidebarRightTabs`/dockkit；劫持 `uiSession.adapter.current`；
借用 `ctx.layout.openRightbar`；`shell.overlay` 画假列或替代第四栏/右栏；注册 `root` 替换 `AppFrame`。
`shell.overlay` 仅用于宿主级非布局浮层（当前为浮动文件窗 `workspace-extsidebar.floats`）。

### 2.6 文件写路由（B3）

- 路由：`POST /workspace-region/fs/<method>`，`<method>` ∈ `createFile`/`mkdir`/
  `rename`/`remove`；body `{sessionId, path, name?, content?}`。
- 围栏：同 chunk 路由（Connection 0.3.0 `isTrustedRequest`）。
- **包含检查**：目标经 `resolve` 后必须落在载体会话工作区根内（`relative` 非 `..`
  前缀）；空 `path` = 工作区根（createFile/mkdir 的父目录）。越界 403
  `outside-workspace`。写用 `node:fs` 直写 + 原子 temp/rename。
- 根保护：`rename`/`remove` 拒绝工作区根（lstat dev/ino 同一性 + 拼写回退）。
- 名称形状：单段、非 `.`/`..`、无 `<>:"|?*`/控制符/Windows 保留设备名。
- 错误码：`bad-request` / `outside-workspace` / `already-exists`(409) /
  `not-found`(404) / `fs-error` / `session-unknown`(404) / `unknown-token`(404)。
- 客户端：`fsApi(method, payload)` 封装；文件页内联创建/重命名 + 删除二次确认。
- 未做：删除回收站（规划 §5 风险④，可配置）。
- **拖拽上传：已整体移除**（2026-12-21 废弃功能清理，见 `docs/CLEANUP-legacy-compat.md`）。
  客户端早已没有上传 UI，`/workspace-region/upload` 路由、
  `assertRelativeName` / `uniqueName` / `MAX_UPLOAD_BYTES` 助手一并删除；
  100 MB 上限约束随之失效。
- **多选批量（B3 第三阶段）**：文件树 Ctrl/Cmd+click 多选（`treeSource.selected`，
  行 `data-selected` 高亮）；批量条（已选 N 项 / 打开方式 / 删除 / 清除）；
  批量删除走汇总确认后逐个 `fs/remove`；「打开方式」用
  `remote.session.openWorkspacePath({path})`（client `inject` 含 `remote.session`，
  不可用时提示）。
- **编辑器（B3 第二阶段）**：`fs/stat`（mtimeMs/bytes/kind）+ `fs/save`
  （原子写、保持原 CRLF/LF、`expectedMtimeMs` 不符 → 409 `fs-conflict`）。
  客户端 `TextViewer` 编辑模式：stat 取基线 → textarea 编辑（Ctrl/Cmd+S）→ save；
  脏标记在全局 `editorDirtySource`（按实例 key），实例关闭前弹居中确认弹窗
  （保存并关闭 / 丢弃并关闭 / 取消）。自绘 textarea 编辑器，未引入 CodeMirror。
  **不再有编辑行数上限**（旧 `MAX_EDIT_LINES = 50000` 已删除）：任意行数文件都能进入
  编辑态；读取时若宿主 `workspaceFiles.read` 报 `byte cap`（单页 2 MiB 限制，例如
  3 MB 单行文件），`readFullText` 自动改用插件自己的 `POST /workspace-region/res/read`
  分页读取（同样带包含性检查，按行切片、无单页字节上限，仍最多 2000 行/页）。
- **大文件分块保存（8 MiB JSON 上限内原子写）**：草稿 ≤ `SAVE_CHUNK_CHARS`（1,000,000
  字符）仍走单次 `fs/save`；超过时 `saveTextContent` 走会话协议：
  `fs/saveBegin {sessionId?,path?|token, expectedMtimeMs}` → 返回 `{saveId}` →
  `fs/saveChunk {saveId,index,content}`（每段 1M 字符，body 远低于 8 MiB 上限）→
  `fs/saveCommit {saveId}`。Host 把分块写入同目录临时文件，提交时校验冲突并原子
  rename 到目标（保持原 CRLF/LF，响应 `{path,mtimeMs}`）；失败/取消走
  `fs/saveAbort {saveId}` 清理临时文件。会话 10 分钟 TTL，超时/新会话按需清理；
  单次 JSON `fs/save` 仍受 8 MiB body 上限约束（host-smoke 有回归）。
- **外部页签保存（token 形式）**：`fs/save` 除 `{sessionId, path, content,
  expectedMtimeMs}` 外接受 `{token, content, expectedMtimeMs}`（客户端
  `saveExternal`，完整路径/`~` 打开的外部页签自动保存走这条）。token 是
  `res/open` 为一个已解析绝对路径铸造的句柄；写入严格限定该路径（不新增任何
  越界能力），CRLF 保持与 409 `fs-conflict` 语义与工作区保存完全一致；未知/
  过期 token → 404 `unknown-token`（客户端重新打开文件）。token 每次使用会刷新
  12 小时 TTL 并移到 Map 尾部（真 LRU，上限 512 项），避免长会话文档不再访问却被
  旧 token 占满表而淘汰活跃 token。

### 2.7 Git 读（B4a）

- 路由：`POST /workspace-region/git/<method>`，`<method>` ∈ `status`/`branch`/`diff`/`log`；
  系统 `git` CLI 逐请求 spawn（`-c color.ui=false --no-pager -C <root>`）。
- `status`：`--porcelain=v1 -z --branch` 解析（NUL 帧、重命名取下一记录、`##` 头解析
  branch/upstream/ahead/behind；未生分支 `## No commits yet on X` 取 X 为分支名）；
  非仓库（git 128）→ `{ok:true,isRepo:false,entries:[]}`。
- 载体会话根：header.cwd → `sessionPersistence.stat(sessionId).header.cwd` →
  `sandboxPolicy.workspaceRoot`（与只读 `workspaceFileScope` 同链）。
- 客户端：`gitSource`（status）；`ChangesTabBody`（分支底栏 + 分组列表 + diff 预览，
  `changes:` 实例）；文件树按 `statusByPath` 显示 XY 徽标。
- **B4b**：`git/show`（`show --stat --patch`）、`git/graph`（`log --graph --oneline
  --decorate --all`）、`git/blame`（`--line-porcelain` 解析 author/line/text）。
  客户端「Git」页单实例三视图：变更（内嵌 `ChangesTabBody`）/ 历史（log 列表 + show）/
  提交图（ASCII）。blame 的 UI 接入（文件页）待续。
- **历史 / 提交图分页**：`git/log {offset?,limit?}`（默认 50）请求 `limit+1` 条判断
  `hasMore`，返回 `{entries, hasMore, offset, nextOffset}`，不再有旧 200 条硬顶；
  `git/graph {offset?,limit?}`（默认 60）先跑 `git rev-list --count --all` 得 `total`，
  返回 `{text, hasMore, offset, nextOffset, total}`。客户端历史/提交图各自维护
  `loading/loadingMore/entries|text/hasMore/offset/total` 与请求序号防竞态，底部
  「加载更多」按钮按当前 `offset` 追加；全部载入后显示「已加载全部 N 条」。
- **B4c**：`git/stage` / `git/unstage` / `git/discard` / `git/commit` / `git/pull`
  （`--ff-only`）/ `git/push`（无 force）。客户端确认策略：stage/unstage 无确认；
  discard/commit/pull/push 全部二次确认（居中确认弹窗，标题与动作随操作）。
- **B4d 打包下载：已整体移除**（见 §3.3 与 `docs/CLEANUP-legacy-compat.md`；
  2026-12-21 删除 `/workspace-region/archive`、`/workspace-region/download` 路由，
  `pipeFileToRes` 的 temp 清理参数随之移除，仅 `/raw` 保留）。
- 未做：blame 的 UI 接入（host `git/blame` 已实现）。

### 2.8 TortoiseSVN / TortoiseGit 右键指令（vcs 路由）

- 路由前缀：`/workspace-region/vcs`（Connection 围栏，与其它路由一致）。
- `GET /vcs/tools`：探测本机是否安装 Windows 外壳客户端。
  - 探测顺序：注册表 `HKLM\SOFTWARE\TortoiseSVN|TortoiseGit`（含 `WOW6432Node`）的
    `ProcPath` / `Directory` → `%ProgramFiles%` / `%ProgramFiles(x86)%` 下
    `<Tool>\bin\<ToolProc>.exe`。
  - 返回 `{ok, platform, svn:{available, commands:[...]}, git:{...}}`；`commands` 是
    Host 的命令白名单，客户端按它过滤菜单，避免两边目录漂移。
  - 正向结果进程内缓存；未命中每次重探（运行中安装 Tortoise 无需重启 DSH）。
- `POST /vcs/repo` `{sessionId, path}`：返回目标所属的**最近**仓库
  `{vcs:'git'|'svn'|'none', root}`。
  - 从目标路径（文件取父目录）向上走到工作区根，逐级检查**有效**的 `.git` / `.svn`
    工作副本标记（Git：目录含 `HEAD`，或 `.git` 文件 `gitdir:` 指向的目录含 `HEAD`；
    SVN：非空 `.svn/wc.db`）。空占位目录会被跳过，与 Tortoise 自身解析一致，
    避免菜单把占位目录当成子仓库、Tortoise 却回落到祖先仓库。最近的标记胜出，
    所以子目录里的独立仓库优先于外层仓库。
  - 工作区内没有有效标记时回退 `git rev-parse --show-toplevel` / `svn info --show-item
    wc-root`（工作区本身可能位于更大的 checkout 内）。
  - `path` 同样经 `workspaceRootOf` + `containedPath` 检查；缺失 404、越界 403。
  - 也接受 `{sessionId, token}`（完整路径打开的外部页签）：`res.js` 的
    `externalTargetOf(token)` 解析唯一绝对路径，`nearestVcs(targetDir, null)` 做
    无工作区边界的最近仓库搜索（向上到盘根 + `rev-parse` / `svnRootOf` 回退）；
    未知/过期 token 404 `unknown-token`。
- `POST /vcs/launch` `{sessionId, tool, command, path}`（或 `{sessionId, token}`）：
  - `tool` ∈ `svn|git`，`command` 必须在该工具白名单内；
  - `path` 经 `workspaceRootOf` + `containedPath` + 存在性检查，越界 403、缺失 404；
    `token` 分支用 `externalTargetOf(token)` 得绝对路径并做同样存在性检查；
  - `spawn(exe, ['/command:<cmd>', '/path:<abs>', '/closeonend:0'], {detached, stdio:'ignore'})`，
    等 `spawn` 事件后 `unref`；不等待对话框返回。
  - 错误码：`bad-request` / `outside-workspace` / `not-found` / `unknown-token` /
    `tool-unavailable`(409) / `launch-failed`。
- 客户端：`vcsToolsSource`（Host 探测结果）+ `loadVcsTools()`；打开树行/页签菜单时
  `probeVcsRepo(sessionId, dir, token)` 按**目标目录**（外部页签按 token，缓存键
  `token:<token>`）请求 `/vcs/repo`（目录级缓存 60s，工作区切换/刷新/重新聚焦时清空），
  `tortoiseMenuEntries()` 用探测结果、工具安装情况与 `prefs.tortoise` 生成固定工具入口；
  `WsrMenu` 的 `children` 渲染二级/三级子菜单（`/command` 树）；叶子 id
  `tortoise:<tool>:<command>` 派发到 `/vcs/launch`。
  页签右键统一经 `tabTortoiseTarget(row)` 判定：文件页签与改动页签按 `row.path` 父目录
  探测（改动页签无 `external`/`token`），外部页签（`external: true` + `token`）走 token
  分支且探测失败不回退工作区根。
- 显示规则：目标位于 Git/SVN 工作副本时才出现入口（按最近仓库，不按工作区根）；
  已安装但仓库类型不匹配的工具入口置灰；两个工具入口固定保留，设置只控制子菜单内
  指令显隐（`prefs.tortoise.hidden`）。非 Windows / 未安装时 `available:false`，
  客户端不显示入口。探测失败时才回退到工作区根的 `gitSource.status.vcs`。

## 3. 状态机与数据流
```
adapter.current / workspaces.list / sessions.list
        │ subscribe（late service 就绪后一次性绑定）
        ▼
      rebind(ctx)
        ├─ 工作区变化 → 重载 rows + 回放持久化 + 换 tabs + 清树
        └─ 同工作区 → 仅 activeSessionId / 已稳定标题（签名守卫）
        ▼
   regionSource ──► WorkspaceHeader / TypeBar / InstanceBar / FileTabBody
   tabsSource   ──► InstanceBar（实例条）/ FileTabBody（激活实例）
   treeSource   ──► FileTree / FilePreview（搜索、展开态）
        │
        ├─ openFileInstance(path)  → 去重键命中则聚焦，否则追加并 LRU 淘汰
        ├─ closeInstance / moveInstance / setActiveType / closeType
        └─ commitTabs() → tabsSource.set + writePersisted(wsId, {tabs})
```

文件树：挂载/展开变化 → 对未加载（或上次失败）的目录发 `list`；对展开目录各开一条
`changes`（增量增删，断流有界重连，上限 10 次）；手动刷新走 ref 持有的
AbortController，卸载时取消。

### 3.1 可折叠界面与分屏尺寸（2026-12 优化批次）

- **标题行**：`WorkspaceHeader` 只渲染一行——标题 + 路径 + **设置按钮** +
  **页签行折叠按钮** + 收起第四栏按钮；会话统计（`region.sessions` / `region.running`）已移除。
  CSS 为 `flex-wrap:nowrap` + 各段 `min-width:0` 省略号，**任何宽度都不换行**。
- **一级页签行**：折叠开关**在标题行里**（不在页签行内）。折叠 =
  `WorkspaceBarRoot` 直接不渲染 `TypeBar`（整行消失，约 30px 全部还给内容区），
  **不是**缩成 chip 的矮条——这是"收起没腾出空间"被投诉的根因。状态存
  `tabs.typeBarCollapsed`。
- **二级文件页签高亮（2026-12-26）**：页签条 `.wsr-tab.active` = 在 `--bg` 上叠
  `linear-gradient(var(--accent-soft), var(--accent-soft))` 浅底 + `inset 0 2px 0 var(--accent)`
  顶条 + `.wsr-tabButton` 强调色文字（`aria-selected="true"` 同步），不改字号避免切换宽度抖动；
  页签条右侧「▾」页签列表复用 `ContextMenu` 的 `checked` 项，`.wsr-menuRow.wsr-menuChecked`
  给 `--accent-soft` 整行底 + 强调色 600 字重 + 尾部 ✓（当前页签 `aria-checked="true"`）。
  `--accent-soft` 独立于 `--panel`，透明模式（任意面板不透明度）下高亮同样可见。
- **文件工具条**：`tabs.fileBarCollapsed` 持久化，整行（搜索/新建/布局/
  刷新）作为一个整体收起。紧凑模式与排序已迁移到设置面板（§3.7）。
  展开时收起按钮是行内最后一个图标；收起后只留一条 16px 高的
  `.wsr-filebarHandle` 细条用于重新展开（不是工具条高度的横带，否则等于没让出空间）。
- **窄栏工具栏折叠（2026-12-22）**：`.wsr-filebar` 是 `container-name:filebar` /
  `container-type:inline-size` 查询容器。内容盒 ≤500px（约栏宽 ≤517px）时
  `.wsr-filebarSecondary` 隐藏、`.wsr-iconBtn.wsr-filebarMore` 显示，内容模式的
  `.wsr-searchModeText` 隐藏，搜索框 padding/gap 收紧；≤340px（约栏宽 ≤357px）时
  `.wsr-filebarSearch .wsr-findOpt` 隐藏。更多菜单复用 `WsrMenu`，与宽栏按钮共用
  `startCreate` / `toggleSidePane` / `refreshTree` / `setFileBarCollapsed`，并包含
  `caseSensitive` / `regex` 勾选项；`.wsr-menu` 增加 `box-sizing:border-box` 使
  190px 宽度与 `WsrMenu` 的视口夹取一致，贴右缘不再溢出。回归见 `render-smoke` 的
  `filebar-more`。
- **两条搜索必须完全独立**（明确需求）：
  - 「文件搜索栏」= `FileTabBody` 的工具条，受 `tabs.fileBarCollapsed` 控制；
  - 「文件内查找」= `FindBar`，查找状态由查看器自己持有：编辑器与代码预览共用
    `useTextFinder`（字符串匹配 + 计数/导航，差异只在 reveal：编辑器选中文本、
    预览滚动代码区）；Markdown 用独立的 DOM 查找器（§3.2）。三处渲染的是同一个
    `FindBar` 组件。匹配由 `createTextMatchScanner`（紧凑 `offsets` / `lengths` 数组，
    无命中总数上限，旧 `FIND_TEXT_LIMIT = 500` 已删除）完成：`useTextFinder` 初始同步
    扫描 256K 字符，之后由计时器每次追加 512K 字符，界面保持可交互；点击下一个/上一个、
    单条替换或需要定位当前命中时用 `finish()` 同步补齐全部匹配，`matchAt(index)` 按需
    取偏移/长度（不保留巨大的 match 对象数组）；停止扫描/查询变化会取消计时器。
    查找初始命中不再固定 index 0：查询词变化 / `Aa`·`.*` 切换 / 选区预填时
    `captureFindAnchor` 记录当前视口顶部锚点（编辑态 `useEditorLineLayout.visibleLineRange`
    + 物理行首偏移；代码/JSONL 预览可见行首偏移；Markdown 用文本 Range 与 `.wsr-mdScroll`
    视口），`findAnchorPending` 期间抑制滚动；匹配到达后取锚点后第一个匹配（增量扫描未
    越过锚点时等待，无则回绕首个），锚定命中已在视口内则跳过滚动
    （`suppressFindRevealRef`），否则照常滚动/选中；导航仍由 `stepFind` 驱动。
  两者**不共享按钮、不互相驱动**。`viewerExtras` 恒为 `{}`，查看器不再接收任何
  工具条折叠相关 prop。历史坑：曾让查看器头行复用工具条折叠开关（`toggleFileBar`），
  造成"收起搜索栏"和"文件内查找"互斥，已彻底移除。
- **选区预填（2026-12-21）**：列根 `onColumnKeyDown`（capture）匹配快捷键后，用
  `selectedTextInPane(paneElement, target)` 读取焦点窗格内的选区——编辑框取
  `selectionStart/End`（仅 `TEXTAREA`，查找条/替换框的选区不算内容选区）；预览取
  `window.getSelection()` 且要求 `commonAncestorContainer` 在 `[data-pane-index]` 窗格内。
  文本经 `findQueryFromSelection` 归一（连续空白含换行折叠为单空格、trim；**不设长度上限**，
  旧 1000 字符截断已移除），随事件 detail 的 `selection` 字段发出：`useTextFinder` 与
  Markdown 预览的 `wsr:find-in-file` 监听把 `detail.selection` 写入查询；`FileTabBody` 的
  `wsr:focus-file-search` 监听写入查询、必要时把全局 `search.mode` 切到 `content`（同时
  同步 `tabs.search.mode`，避免结果渲染/计数仍按旧名称模式）并 arm 自动开树 / 重跑。
  超长选区/过滤参数（编码后 > 6000 字符）会让内容搜索与名称搜索改走 POST JSON 到同一
  路由，不再因 URL 长度报 `filters-too-long`。`selection === ""` 时各监听方保持原行为
  （沿用上次查询）。`Ctrl+F` 会把焦点移进窗格内的 `.wsr-findInput`（浏览器此时已清掉
  文档选区），所以 `Ctrl+Shift+F` 在 `selection === ""` 时再用 `findInputTextInPane`
  读查找框（仅 `wsr-findInput` 或 `type="search"`；有选中取选中部分，否则取整段值），
  替换框 `.wsr-replaceInput` 不参与；`Ctrl+F` 路径不读查找框。HTML 沙箱 iframe 内选区
  不可跨文档访问，不参与。
  桌面宿主可能把快捷键事件的目标 retarget 到 `<body>`（焦点仍在编辑框），所以列根额外
  注册 `window` 捕获监听，并把 `onColumnKeyDown` 放在那里优先执行：窗格定位依次看事件
  目标、`document.activeElement`、最近一次在 `[data-pane-index]` 内登记的选区（3 秒内）。
  窗口级命中若焦点在第四栏之外的可编辑控件（主聊天框、设置输入框等）则直接放行，
  `Ctrl+F` 仍只作用于焦点所在窗格。
- **查找框重新聚焦（2026-12-21）**：`FindBar` 新增可控 prop `focusTick`（配 `inputRef` +
  `lastFocusTickRef` 守卫，值未变时不抢焦点）：`useTextFinder` 每次 `wsr:find-in-file`
  命中 / `openBar` 调用递增 `focusTick`，Markdown 预览自有查找器同样在 `onFind` 递增，
  效果里 `focus()` + `select()`；`autoFocus` 只负责首次挂载。这样查找条已打开、焦点在
  内容区时再按 `Ctrl+F`（无选区）也能回到查找框并全选原查询，且平时渲染不会抢焦点。
- **物理行跳转（Ctrl+G，2026-12-21）**：列内本地快捷键 `DEFAULT_SHORTCUTS.goToLine`
  （默认 `Ctrl+G`，随 `prefs.shortcuts.goToLine` 持久化并在设置页快捷键分组录制/重置）。
  `handleColumnKeyDown` 命中后只派发 pane 作用域的 `wsr:go-to-line`（`detail.paneIndex`），
  由当前窗格查看器自己的 `useGoToLine` 监听接收并置 `handled`，不串扰分屏另一窗格。
  焦点在第四栏内但不在窗格上（刚点击文件树行后焦点落到 `<body>` 或树行、页签条）时，
  若活动元素不是输入框/编辑区，回落到 `tabs.activePane`；焦点在外部可编辑控件时不抢键。
  `GoToLineBar` 与 `FindBar` 独立（各自维护状态，不共享按钮）；输入框 `inputMode=numeric`，
  显示 `1–N`，回车提交、`Esc`/关闭按钮退出（`focusTick` 重聚焦机制与 `FindBar` 相同）；
  越界夹到 `[1, N]`，非法输入保留打开并显示 `请输入 1–N 的行号`。
  物理行 = 源文件 1 起始行号：`lineCountOfText` / `rawLineStartOffset`（CRLF 安全）定位；
  文本/代码预览 `scrollCodeToPhysicalLine` 用 DOM `Range` 取行首真实矩形（折行后仍精确）；
  编辑态 `jumpTextareaToLine` 用 `textareaOffsetOf` 映射文本区偏移，通过同宽 `pre-wrap`
  镜像测量折行后行顶再设 `scrollTop`，光标落在行列首且行号槽同步；Markdown 块由 chunk
  的 `data-src-line` 选中最近包含块；JSONL 按 `data-jsonl-line` 选精确行/下一条记录；
  HTML 沙箱预览无源码映射。内容搜索打开文件时的 `cursorLine` 在文本 / Markdown / JSONL
  预览也复用同一物理行定位。回归：`render-smoke` 的 `go-to-line`（解析/偏移/Markdown
  源码行/GoToLineBar/设置默认值），真机隔离 Web 覆盖预览、编辑、Markdown、JSONL、设置。
- **分屏拖拽**（四处修复叠加，缺一不可）：
  1. `SplitPanes` 用**比例**做拖动基准，且 commit 时读 ref 中的最新 `tabs`，
     不再用手势起始帧的 px；
  2. **窗格宽度必须走 CSS 自定义属性** `--wsr-pane-basis`，由 `SplitPanes`
     逐格设置，CSS 里写作 `flex:1 1 var(--wsr-pane-basis,0)`。
     **不要**用内联 `style={{flexBasis}}`：类规则里的 `flex` 简写会覆盖内联
     长写，所有窗格永远等宽（这就是"拖了没反应"的第一层根因）。
  3. `dragPaneRatios` **必须原地替换**窗格对，长度恒定。
     历史坑（导致"一拖就锁死、只能关掉分屏重开"）：曾用
     `slice(0,index).concat([a,b], slice(index+2))` 拼结果——
     `concat` 是**插入**不是替换，2 窗会变成 3 个元素；多出的幽灵列让后续每次
     拖动都算错，布局彻底卡死。正确写法是 `merged[at] = ...` 逐位赋值。
  4. **窗格对的索引约定**：分隔线 `index` 分隔的是 `index-1` 与 `index` 两个
     窗格。因此
     - `leftOfPair` = 窗格 `0..index-2` 之和（**不含** `index-1`）；
     - 可动窗口 = `[leftOfPair+floor, leftOfPair+pairTotal-floor]`。
     曾把 `before` 误算成"含 `index-1` 的累计和"，又把它和 `pairTotal`
     混用，导致 `before` 与窗格对重叠、窗口上下界颠倒，拖动永久锁死。
  5. `.wsr-code` 的 `min-width:max-content` 收回为 `max-width:100%`，避免内容
     把轨道撑开。

  验证方式（必须用真实引擎，不能只看代码）：用 Electron 起一个 Chromium，
  注入 `pane.css` 真实规则 + 真实 `dragPaneRatios`，驱动
  「向右拖 → 向左拖回 → 拖到下限 → 再拖回」，断言宽度跟随指针且
  **数组长度不变**。已通过：follows pointer right / back left / clamps at floor /
  recovers after floor / handle grabbable / length never changes。

  `normalizeSizes` 仍用于持久化回放，`fitPaneRatios` 用于运行期（两者都只保证
  长度为 N、和为正，不改变已给比例）。

### 3.2 Markdown 文档内搜索

- 复用 `FindBar`（与文本查看器同一个组件），但它坐在 `wsr-mdShell` 里、
  **在滚动区之上**，不随文档滚动。
- 高亮策略：渲染后的 HTML 没有可用的源偏移，所以在**已渲染 DOM** 上用
  `TreeWalker` 收集文本节点，并用与文件内查找共用的增量匹配器
  `createTextMatchScanner` 扫描（无命中数上限，旧 `FIND_TEXT_LIMIT = 500` 已删除）。
  支持 CSS Custom Highlight API（`CSS.highlights` + `Highlight`）时，所有命中创建为
  `Range` 注册到 `wsr-md-find` / `wsr-md-find-active`（样式在
  `.wsr-markdownBody::highlight(...)`），不改动 DOM；不支持时回退为把全部命中包进
  `<mark/>` 并在下一次查询前还原文本节点（`clearMarks` + `normalize()`）。当前命中
  通过 Range 矩形滚动到视口（回退路径同样支持），计数与上/下一个走完整命中数组。
- `mark.wsr-mdHit` / `wsr-md-find` 是普通命中，活动项由 `wsr-mdHitActive` /
  `wsr-md-find-active` 单独标出。生命周期：`dangerouslySetInnerHTML` 只在 `html` 变化时
  重写 DOM，搜索期间 `html` 不变，因此 React 不会冲掉标记；Highlight API 路径也随查询/
  文本节点变化重建。
- 生命周期：`dangerouslySetInnerHTML` 只在 `html` 变化时重写 DOM，搜索高亮
  期间 `html` 不变，因此 React 不会把标记冲掉。
- 快捷键 Ctrl/Cmd+F 在预览挂载时打开；**收起/展开与文件工具条无关**。
- 物理行映射（2026-12-21）：`chunks/markdown.js` 的 `sourceLinesOf` 在归一化 CRLF 后
  跳过 front matter，但保留真实 1 起始行号；每个渲染块带 `data-src-line`（标题、段落、
  代码块、列表、引用、表格、分割线）。`markdownBlockForPhysicalLine` 取 `<= 行号` 的
  最近块（早于首块时落到首块），用于 Ctrl+G 与内容搜索结果 `cursorLine` 的预览定位。
  `markdownToc` 与 `renderMarkdown` 共用同一源码切分，标题 id 保持对齐。
- `.wsr-previewBody[data-md='true']` 关闭外层滚动，由 `markdownBody` 自己滚，
  避免双滚动条。

### 3.3 文件下载能力：已整体移除（维护决策）

**决定**：工作区内文件**不再提供任何下载能力**。这是明确的产品要求，不是缺陷，
后续维护者不要"顺手加回来"。

已删除的入口（全部）：

| 位置 | 原控件 |
|---|---|
| 文件工具栏 | 「打包下载」图标按钮 |
| 图片查看器头行 | 「下载」按钮 |
| 文件右键菜单 | 「打包下载」 |
| 多选右键菜单 | 「压缩并下载（N 项）」 |
| 多选批量条 | 「打包下载」 |

连带清理：

- 客户端 `downloadArchive()` 函数、`WsrDownloadIcon` 图标组件、
  `file.download` / `file.download.empty` / `file.zipMany` 三组文案全部删除；
- `HTML_IFRAME_SANDBOX` 去掉 `allow-downloads`（HTML 预览也不得触发下载）；
- `file.preview.tooLarge` 文案不再提示"请用下载兜底"，改为"文件过大，无法预览。"。

**保留但不再使用**：宿主侧 `/workspace-region/archive` 与 `/workspace-region/download`
两个路由仍在（`host/routes/files.js`，由 `index.js` 路由表挂载；保留读取能力，便于将来政策变化时恢复 UI）。
若将来恢复下载，只需重新挂载 UI 入口，无需改宿主。

**不要**用「用系统程序打开」（`openWorkspacePath`）当作下载的替代品——
那是另一个功能，语义不同。

### 3.4 文件搜索框：完整路径打开为**页签**（不是系统程序）

**历史教训**：第一版把完整路径交给 `remote.session.openWorkspacePath` ——
结果是「输入一个 txt 路径，记事本弹出来」，验收不通过。
**期望行为是像工作区文件一样打开一个页签**。因此改走统一资源路由：

| 步骤 | 路由 | 说明 |
|---|---|---|
| 解析并登记 | `POST /workspace-region/res/open` | 返回 `{ token, absolutePath, name, mtimeMs, bytes, inWorkspace }` |
| 分页读取 | `POST /workspace-region/res/read` | `{ token, offset, limit }`，页形状与 `workspaceFiles.read` 一致 |
| 图片字节 | `GET /workspace-region/res/raw?token=` | `<img>` 只能 GET，用 token 取字节 |

- `token` 是**每进程随机句柄**，只对应一个已解析的绝对路径；只能由 `open` 铸造，
  且只授予该单个文件的读写能力。重启即失效（表存在内存里）。
- **相对路径**仍然解析到 Session 工作区根，并保留原有的包含性检查（`..` 逃逸被拒）；
  **绝对路径 / `~` / `./` / `../`** 按原样解析，因此工作区外的文件可以打开。
- 打开后实例带 `external: true` + `token`，查看器/编辑器对两种来源完全统一：
  `readFullText`、`useFileEditor` 内部按来源分派，保存仍带 mtime 冲突检测。
- 路径写错/不完整 → 宿主返回 `not-found`，界面提示「无法打开该路径」，
  **绝不伪装成工作区内搜索无结果**；目录则提示「请用文件树打开」。
- 注意：不要退回 `openWorkspacePath`，那是「用系统程序打开」，语义不同（见 §3.3 末条）。

### 3.5 分屏模型：拖页签创建，没有「分屏模式开关」

核心不变量：**`tabs.panes.length` 就是窗格数量**（1 = 没有分屏），
`tabs.paneCols.length` 恒等于它。没有 `paneCount`、没有 2×2 网格、没有切换按钮。

- **窗格存的是实例 key 字符串**（不是对象）；`"tree"` 就是文件树那一格。
  写成对象会让窗格静默渲染为空——`renderPane` 用 key 去 `instances` 里找行。
- **创建与三区落点**：把页签拖进内容区 → `dropIntoPane(tabs, index, key, { side })`。
  每个目标区按横向宽度分三区：左/右边缘各 30% 为拆分区，中间 40% 为替换/切换区。
  - **未分屏单窗格**：左缘 → 拆出左侧新窗格（`[新, 原]`），右缘 → 拆出右侧新窗格（`[原, 新]`）；
    中间 → 激活被拖页签（等同切换显示，不拆分）。旧实现中间/右侧都拆右，现统一为三区语义。
  - **已分屏窗格**：左/右缘 → 在目标窗格左侧/右侧**插入**新窗格（支持任意 N 窗格）；
    中间 → 替换该格内容。新窗格继承目标窗格一半宽度，其余窗格比例保持不变
    （`insertPane` 计算列宽并经 `withPanes(..., colsOverride)` 落盘）。
  - **落点反馈**：中间替换区高亮目标轮廓（`data-drop="true"`）；左右边缘在目标边缘显示竖直插入线
    `.wsr-dropLine[data-side="left|right"]`（目标 `data-drop="left|right"`），拖拽经过时实时切换。
  - **文件树 / 搜索结果也走同一落点**：文件树文件行与名称/内容搜索结果文件行（分组头、命中行）
    `draggable=true`，拖拽载荷是 `application/x-wsr-file`（规范化工作区相对路径）+
    `application/x-wsr-line`（内容命中行号，默认 1）；目录行（含名称搜索目录命中）不设
    `draggable`。`handlePaneDrop` 先按 `application/x-wsr-tab` 识别已开页签（保持原语义），
    否则解析文件载荷并调用 `State.dropFilePathIntoPane(tabs, index, path, { visible, side, cursorLine })`：
    先按需创建或复用 `file:<path>` 实例（不预先激活，不扰动既有 panes/activePane），再委托
    `dropIntoPane` 三区语义（单窗格中间切换、左右缘拆分；已分屏中间替换目标窗格、左右缘插入
    新窗格）。已打开的文件复用现有页签 key，不重复建实例；命中行的 `cursorLine` 同步到实例；
    `dragend`/drop 清掉落点指示。窄栏（≤640px）树与内容互斥，无可见窗格可落；宽栏可用。
  - **页签菜单「在右侧分屏显示」**（`splitFile`）在已分屏时把新窗格插到当前聚焦窗格右侧，
    不再固定追加到末尾；拖同一个页签落在自己那一格中心不拆分。
- **未分屏时 `panes` 是 `[null]`，不是 `[当前页签]`**：归一化只保留一个空槽，
  内容区显示的是 `active.file`。`dropIntoPane` 必须把「屏幕上显示的页签」当作
  被保留的一格（否则拖入不同页签只会替换内容，永远拆不开）。路径拖拽会在
  `resolveDrop` 里把 `active` 切成被拖文件，因此 `handleDrop` 要在解析**之前**
  捕获显示中的 key 并作为 `options.visible` 传入。
- **左右落点**：`sideOfDrop` 按目标区横向宽度 30%/70% 判定 `left` / `right`，中间返回 `null`；
  `dropIntoPane` 在单窗格左右缘拆分、已分屏左右缘插入、中间激活（单窗格）或替换（分屏）。
  旧行为「已分屏窗格内拖入一律替换」已由三区语义取代。
- **`file:` 前缀不是 OS URI**：内部文件页签 key 是 `file:<path>`（单冒号），
  `resolveDrop` 若用 `raw.startsWith("file:")` 拒绝 OS 的 `file://` 拖拽，会把
  **所有文件页签**一起拒掉（`tree` 页签 key 是 `"tree"`，所以只有树能拖）。
  守卫必须写成 `/^file:\/\//i`。渲染冒烟 fixture 曾用 `f:` 前缀，绕过了这条；
  回归用例已改用真实 `file:` key。
- **空内容区必须接受拖放**：用户浏览文件树时活动页签就是 `tree`，
  此时内容区为空。任何 `active.kind === "tree" → return` 的守卫都会让拖动失效
  （旧代码有这道守卫）。`onDragOver` 必须 `preventDefault()`，否则浏览器拒绝投放。
  首次分屏宽度用 `evenRatios(count)` **自动均分**。
- **关闭窗格 / 关闭页签收拢**：`removePane` 移除该窗格并重新归一剩余宽度；
  `closeInstance` / `clearPanes` 在清空对应槽位后调用 `compactPanes`，自动移除所有
  空窗格并让剩余窗格按比例填补（关到 1 格即退出分屏，不再残留空窗占位）。
- **树页签永不进内容窗格**：`isTreeKey` 守卫在 `assignPane` / `showInPanes` /
  `dropIntoPane` 中拦截 `kind:"tree"` 实例；`normalizeTabs` 回放持久化数据时同步
  剥离历史脏 `"tree"` 槽位与空窗格。body 渲染用 `panesVisible = split && (showContent || showSide)`：
  未开树侧栏（`stacked`）切到树页签时树占满整栏、分屏暂隐但状态保留，切回文件页签即恢复。
- **树与分屏相互独立**：`tabs.layout` 只表示文件树侧栏显隐（`side` 显示 / `stacked`
  隐藏），`tabs.panes.length` 只表示内容窗格数。创建、增长、收缩、关闭分屏都不得
  改写 `layout`；反过来，树开关也不得清空 / 收拢 `panes`。分屏与树同屏时树在左侧，
  树隐藏时分屏占满整栏。树与内容之间的拖动方向：分隔条在两者之间，向右拖必须
  **加宽**树，所以增量是 `clientX - startX`（旧代码写反了，导致「拖动方向和宽度变化相反」）。
- **树开关定位当前文件**：`FileTabBody` 的树侧栏按钮从 `stacked` 切到 `side` 时调用
  `revealActiveFileInTree()`：按当前活动文件实例的 `path` 用 `ancestorDirsOf` 展开全部
  祖先目录，设置 `targetDir` 为其父目录，并复用 reveal 队列（`revealTarget` + 递增
  `seq`）让 `FileTree` 在行出现后滚动并高亮。外部页签（`external:true`）与根目录文件
  不展开；查询非空时不排队 reveal，避免清空搜索后补闪；关闭树（`side → stacked`）
  不调用该函数、不改展开集合。
- **旧数据迁移**：`normalizeTabs` 把旧的 `layout: "split"` + `paneCount` 回放成
  对应的列数，不会静默压平已保存的分屏。
- **拖动算法**：分隔条 `index` 把 `index-1` 与 `index` 组成一对，这对的**总宽固定**，
  指针只决定怎么在两者之间切分；因此把指针夹进这一对的窗口即可，
  绝不能「先移动再修正下限」——那会把左邻窗格挤宽。

### 3.6 工作区搜索：文件名 / 内容双模式，流式结果，无硬上限

- **模式**：搜索配置存全局 `prefs.search.mode`（`name` | `content`），
  输入框左侧的 `wsr-searchMode` 按钮切换并立即重跑当前查询。
- **过滤**：`include` / `exclude`（每行一个 glob）、`caseSensitive`、`wholeWord`、
  `regex`、`includeHidden`、`respectGitignore`，以及 5 个由隐藏默认规则转成的开关
  `excludeVcsDirs` / `excludeNodeModules` / `excludeBinary` / `noFollowSymlinks` /
  `respectDotIgnore`，全部持久化。过滤配置以**浮层弹窗**呈现（`FilterDialog`：
  `.wsr-overlay.wsr-filterOverlay` + `.wsr-dialog.wsr-filters`，标题「搜索过滤」+ 关闭
  按钮，`.wsr-filterBody` 独立滚动，`.wsr-filterFoot` 固定「保存为配置… / 重置过滤 /
  完成」）：不参与 `.wsr-body` 的 flex 布局，因此文件内容打开/长文本查看时不会再被
  `.wsr-main` 压缩，也不重排内容区；`filtersOpen` 仅控制弹窗挂载，Esc 只在最顶层
  overlay 上响应（避免保存配置提示框叠层时一并关闭）。弹窗里所有开关**统一为
  「勾选 = 过滤生效」**（默认勾选状态 = 原行为；取消勾选才放宽），`filterActive` 在任意
  项偏离默认时为真、漏斗按钮高亮。10 个复选框（搜索选项 5 个 + 默认规则 5 个）渲染在
  `.wsr-filterChecks` 网格里（`repeat(auto-fit, minmax(136px, 1fr))`，按弹窗宽度决定
  列数），不再分「默认过滤规则」小节。包含/排除对**内容搜索、工作区替换与名称搜索**都生效：三种路径共用
  `host/search-globs.js` 的 `searchGlobArgs`（ripgrep `--glob`，**不设规则条数上限**，
  用户给多少条就按序传多少条——旧 `SEARCH_MAX_GLOBS = 24` 已删除；末尾的
  `!VCS` 与 `!node_modules` 现在由 `excludeVcs` / `excludeNodeModules` 两个开关控制，
  默认仍追加以保证「硬跳过」优先级，取消后不再追加，且 include glob 才允许点名 VCS 目录）。
  名称搜索中 ripgrep 只列文件，
  目录命中与 BFS 遍历由同文件的 `searchPathFilter`（同一批规则的路径级实现，支持
  `*` / `?` / `**` / `[...]` / `{a,b}`、无斜杠按 basename 匹配、正斜杠分隔）过滤：
  排除规则命中的目录不再下探，白名单规则用「探针子路径」判断目录是否可能包含
  命中文件。搜索参数编码后 ≤6000 字符走 GET；超过时客户端改为
  `POST /workspace-region/res/content` / `POST /workspace-region/res/names`，JSON body
  带同一组字段（Host 复用同一套流式处理，body 仍受 8 MiB `readJsonBody` 上限约束），
  因此长选区或大量过滤规则不再报 `filters-too-long`。
- **配置保存**：`prefs.searchPresets` 是 `{ name, ...searchConfig }[]`（全局偏好，
  随 `prefs.v2` 持久化），保存全部 13 个搜索配置字段（`mode` / `include` / `exclude` /
  `caseSensitive` / `wholeWord` / `regex` / `includeHidden` / `respectGitignore` /
  5 条默认过滤规则开关），不保存搜索词。名字 trim 后空名拒绝、同名原地覆盖；
  `normalizePresets` 去空名/重名并丢弃未知字段，`sameSearchPrefs` 判断当前配置是否
  匹配某个已保存配置（用于菜单 ✓ 与按钮高亮）。菜单（工具栏书签按钮）分区展示
  切换、管理配置（删除走居中 `ConfirmDialog`）与「恢复默认搜索配置」；搜索过滤弹窗底部
  也有「保存为配置…」。切换用 `normalizeSearchPrefs(setup)` 写入 `prefs.search`，同步
  `tabs.search.mode` 并清掉旧结果，但**保留当前查询**、`searchArmedRef=true` 并递增
  `searchEpoch` 以立即重跑；切换后若树隐藏且产生结果按既有逻辑自动展开树侧栏。
  搜索配置保存/切换回归见 `render-smoke` 的 `search-presets`。
- **名称搜索（无总量上限 + 空目录 + 大小写/正则 + 包含/排除 glob）**：客户端请求
  `GET`（长参数时 `POST`）`/workspace-region/res/names`（字段 `sessionId` / `q` / `case` /
  `regex` / `hidden` / `gitignore` / `include` / `exclude` / 过滤开关），`q` 不再有旧
  2048 字符截断（仅空查询返回错误），Host 用
  `rg --files` 列出可见文件（`respectGitignore` / `includeHidden` 语义与宿主搜索
  一致，可见列表带 `searchGlobArgs(include, exclude)`，硬跳过目录与 `node_modules`），
  再按广度优先遍历目录补上目录命中与空目录（`searchPathFilter` 过滤目录命中并阻止
  进入被排除/硬跳过的子树）。`nameMatcher` 支持 `case=1` 与
  `regex=1`（非法正则回 `error` 帧 `code:"bad-regex"`），客户端 `literalRanges` 同步
  按两开关高亮。结果以 NDJSON `batch` 帧流式回传：每 256 条或 120ms flush 一次，
  客户端按到达顺序追加，不在客户端或 Host 做总量截断。目录只忽略“其文件全部被
  ignore/hidden 排除”的子树（`--no-ignore --hidden` 的目录集合减去可见集合），其余
  目录（含空目录）都会参与匹配。符号链接默认不跟随，`followSymlinks=1` 时 ripgrep 加
  `--follow`、BFS 目录遍历用 realpath 访问集做环路保护；VCS 元数据默认排除，
  `excludeVcs=0` 时允许进入（注意 `.git` 同时是隐藏目录，要看到它还需 `hidden=1`）。
  这两个开关通过 `searchPathFilter` 的 `hardSkip` 集合同样作用于目录命中与剪枝。
  `done` 帧的 `partial` 表示 rg 退出码 2（有文件/目录读不了）或扫描被截断，`truncated`
  恒为 false；客户端把它保留到 `tabs.search.partial`，`searchMeta` 在完成态显示
  「搜索可能不完整：部分文件或目录无法读取。」。目录列举被宿主截断时
  `visibleRows` 在对应层末尾插入 `truncatedNotice` 提示行（`wsr-truncatedRow`，显示
  「目录条目过多，仅显示前 N 项。」），不再静默少一截。持久化时只有「已完成且 ≤2000 条」
  的名称结果写入 `matches`；更大的结果集只保留查询，重载后由挂载 effect 重新搜索（且
  延后到树根层就绪后启动，避免工作区切换瞬间与首屏 `files.list` 争抢资源）。
- **工作区替换（内容模式）**：`POST /workspace-region/fs/replace` 复用内容搜索参数与
  `searchGlobArgs`、硬跳过目录、Connection 围栏与 `containedPath` 包含检查；通过
  `rg --files-with-matches` 定位候选文件，**不再按文件大小跳过**（旧 `REPLACE_MAX_FILE_BYTES
  = 5 MiB` 已删除），逐文件检查二进制（含 NUL 跳过）与 `skipPaths`（客户端传入有脏编辑的
  页签路径），保留原 CRLF 换行并用 `atomicWrite` 落盘，NDJSON 流式返回 `replaced` /
  `skip` / `error` / `done`。每个 `skip` 帧都带 `path` 与 `reason`（`dirty` / `binary` /
  `unmatched`），`done` 带 `skippedReasons` 计数；客户端累计 `skips` / `errors` 明细并显示
  替换结果报告（文件/处数/跳过/失败汇总，可展开查看每个跳过路径的原因与失败消息，可关闭），
  触发前经居中危险 `ConfirmDialog` 确认。
- **内容搜索（流式隔离 + 停止/清除分离）**：由 daemon 用打包的 ripgrep 流式输出 NDJSON
  （`GET`，长参数 `POST` `/workspace-region/res/content`），`standalone/api.js` 的 `readNdjson`
  每约 12ms 让出主线程并检查 `AbortSignal`，防止结果洪峰里微任务连续解析饿死点击/输入。
  客户端流式快照不写进 Workbench 顶层 `search` state，而是更新 `TreePane` 局部
  `viewSearch`（Workbench 只在开始/完成/停止/错误/清除等边界 `commitSearch`）；内容区
  `content` 元素作为稳定 prop 传入，因此每 120ms（超大结果自动放宽到 300ms）的 flush
  只重绘文件树面板，不触发编辑器/内容区重渲染。每个文件的命中行**全部保留**在
  `search.groups[].items`；`SearchResults` 每次只构建实际挂载行（`visibleCount` 自动渐进
  挂载上限 `SEARCH_AUTO_ROWS=600`，超出保留内存并提供「再显示 N 行」按钮），按文件汇总
  `totalRows` 与 `selectablePaths`（Set 去重，O(文件数) 而非逐行 `indexOf`）；默认预览前
  `CONTENT_HUNKS_PER_FILE`（50）行并在末尾生成「显示其余 N 行」行，点击/回车展开全部或
  收起；`totalHits` 始终是真实总数，`Ctrl+A` 仍选中完整结果集。内容/名称搜索启动时都会把
  实际模式写回 `tabs.search.mode`，与 `prefs.search.mode` 保持一致。
- **停止搜索（`stopped`）**：运行中摘要行显示「停止搜索」按钮（与「清除搜索」并排但语义
  分离）。`TreePane.stopSearch` 调用当前 run 的 `stop()`：清除 flush 定时器、abort 请求
  （daemon `res` close 随即结束 ripgrep 子进程）、递增 `searchSeqRef` 丢弃迟到帧、把当前
  缓冲结果与查询词以 `{state:"done", running:false, stopped:true}` 一次提交到局部与
  Workbench（持久化）；摘要显示「已停止 · N 处/个匹配」，结果不再增长，重载后 `stopped`
  字段随 `normalizeSearchState` 保留。「清除搜索」仍中止并清空查询词与结果回到 idle。
- **持久化裁剪（`State.persistableSearchState`）**：`persistWorkspaceSnapshot` 只把有界
  搜索快照写入 localStorage / 发给 shell——上限 2000 匹配 / 500 文件分组 / 2000 命中 /
  900k 字符（按文本与 ranges 估算）；小/中结果（含 `stopped` 标记）完整持久化，超限时
  裁剪为保留 `query` + `mode` 的 idle 快照，重载后挂载 effect 按查询自动重跑（与旧版
  「大结果不缓存只恢复查询」语义一致），避免同步 `JSON.stringify` 阻塞交互与配额溢出。
- **目录范围搜索（可见的 include 过滤规则）**：搜索配置不新增字段（仍 13 个）；目录右键
  「在此目录下搜索」复用现有搜索配置流程：取规范化的相对目录，用 `State.searchDirGlob`
  生成转义后的目录 glob `<dir>/**`（`\ * ? [ ] { }` 与前导 `!` 转义，空/越界路径返回空），
  在 `prefs.searchPresets` 中找 `include` 已含该行的配置复用，否则以当前搜索选项为基础
  新建 `在 <dir> 下搜索` 配置（`include` 替换为目录 glob，重名追加序号）写入后调用
  `applySearchSetup` 切换并重跑当前查询——书签按钮高亮/配置菜单 ✓/状态提示，不引入独立
  范围条或 `tabs.search.scope` 状态。打开「搜索过滤」弹窗即可看到/编辑该 include 行；
  名称搜索（`searchPathFilter`）、内容搜索与工作区替换（`searchGlobArgs`）全部直接复用
  既有 `include` 过滤生效，Host 路由与配置 schema 均无目录专用参数。
- **宿主保护**：内容搜索的 `--max-count` / 总记录预算 / `deadlineMs` 已按用户
  要求移除（见 0.9.0 变更）；`stdio: ignore` 防 ripgrep 读 stdin 挂死。原先写死的
  `.git` / `node_modules` 跳过、二进制跳过、符号链接不跟随、`.ignore` 强制尊重，
  现均由面板开关控制（默认仍生效）；内容搜索四开关映射为 `--glob` 省略 /
  `--text` / `--follow` / `--no-ignore-dot`，与 `--no-ignore-vcs`（尊重 .gitignore）
  相互独立。工作区替换复用同一批过滤参数做候选枚举，但**保留逐文件 NUL 检查**，
  二进制文件始终跳过——那是写安全规则，不是可见性过滤。
- 注意：搜索提交走 `commitSearch`，**绕过 `normalizeTabs`**——
  后者会丢弃 `groups` 这类流式字段，导致每一帧都把结果清空。

### 3.7 设置界面（标题行齿轮）

设置按钮在第四栏标题行，与「功能页签行收起」按钮并列。打开后**替换工作台主体**，
关闭即恢复，不会挤占已打开文件。可控制：

| 设置 | 影响 |
|---|---|
| 功能页签显隐 | `prefs.hiddenTypes`；**只留一个时功能页签行自动收起**，且最后一个不可再隐藏 |
| 紧凑模式 / 文件树排序 | 从文件工具栏**迁移**到设置 |
| 打开即编辑（非 MD / HTML） | `prefs.autoEdit`，普通文本直接进编辑态；HTML/HTM 与 Markdown 一样不参与自动进入编辑（见下方 `autoEditApplies`） |
| 自动保存 | `prefs.autoSave`，停止输入 800ms 后保存（默认开；仅对已进入编辑态的文件生效） |
| Markdown 打开为预览 | `prefs.mdPreview`，关掉则 MD 直接进编辑态 |
| Markdown 目录 | `prefs.mdToc` |
| 长行折行 | `prefs.wrapLines`：开 = 视觉折行（逻辑仍是一行），关 = 底部横向滚动条 |
| 页签条行数 | `prefs.instRows`（1 / 2，默认 1）：`data-rows='2'` 时页签换行并在条内纵向滚动；设置页下拉与页签条「▾（更多）」底部快捷按钮共用同一偏好；`revealInScrollBox()` 在打开/切换/恢复页签后把当前页签滚入可视区（单行横向 / 两行纵向，不滚动祖先） |

### 3.8 编辑态、保存与性能缓存

- **自动进入编辑的判定**：`autoEditApplies(path, prefs)` 是唯一入口。非文本永远不进编辑；
  Markdown（`md`/`markdown`）只服从 `mdPreview === false`；HTML（`html`/`htm`，大小写不敏感）
  **始终返回 `false`**，与 Markdown 一样排除在「打开即编辑」/自动保存之外，打开先走不透明源
  沙箱 iframe 预览；用户仍可手动点「编辑」进入源码编辑（保留原有手动编辑与保存/自动保存能力）。
  其余文本（txt/json/tsx/jsonl 等）服从 `autoEdit === true`。语义与 Markdown 的差异是有意的：
  Markdown 有关联的「Markdown 打开为预览」开关，HTML 没有独立编辑默认开关。
- **编辑态跨页签保持**：`useFileEditor` 的重置 effect 依赖 **`[path, sessionId, key]`**，
  只在该文件本身变化时重置。切到别的页签再回来不会把 markdown 打回预览模式。
  编辑器在 `phase !== "ready"` 时不渲染 textarea，避免自动保存把空文档写回磁盘。
- **Ctrl+S 与查找**：编辑态按 `Ctrl/Cmd+S` 调用 `save({ keepEditing: true })`，立即
  落盘且**保持编辑态、不动自动保存开关**；手动模式工具栏「保存」仍返回预览。进入
  编辑态自动聚焦 textarea，且头行常驻查找按钮（挂在 `AutoSaveBar` 之外的兄弟位，
  保持 `AutoSaveBar` 纯状态约束），解决自动保存/编辑态无法打开 `FindBar` 的问题。
  预览与编辑的行号槽统一为自适应宽度与一致内边距。
  行号槽必须声明 `overflow:hidden`（成为可滚动容器），否则 `gutter.scrollTop =
  area.scrollTop` 会被静默忽略，大文件编辑态行号停在第一屏；render-smoke 的
  `gutter-scroll` 守卫该规则。
- **编辑态 Tab 缩进（2026-12-25）**：编辑器文本框 `onKeyDown` 拦截 `Tab`/`Shift+Tab` 并
  `preventDefault`（否则浏览器默认焦点遍历会把焦点跳出编辑框、穿出 iframe 落到宿主下一区域）。
  光标态 `Tab` 插入一个制表符；跨行选区对选区内所有行整块缩进；`Shift+Tab` 反缩进（移除一个
  制表符或最多 `EDITOR_OUTDENT_WIDTH`=4 个前导空格），光标态只作用当前行、选区态整块作用并保持
  整块选中。插入走 `document.execCommand("insertText")`（触发原生 input → 既有 `changeDraft` 链路，
  自动保存/查找高亮/行号槽不受影响，`Ctrl+Z` 保留原生撤销）；`execCommand` 返回 false 时回退
  `setDraftValue` 直接改草稿并手工 `setSelectionRange` 恢复选区。块边界取「选中首字符所在行起，
  至最后选中字符所在行止」（`blockProbe` 把恰好落在换行符上的选区端点归前一行）；无缩进可移除时
  no-op 不改值。仅编辑器文本框生效，查找框/搜索框等单行输入的 Tab 焦点遍历不变。
- **行号按物理行显示（2026-12-21）**：
  - 预览不再用「左列一串行号 + 右列整段文本」两列独立排版（软换行会让两列错位）：
    每个物理行渲染为 `.wsr-codeRow`（grid：`.wsr-codeNo` 固定宽度行号列 + `.wsr-codeText`
    可 `pre-wrap` 文本列），同一网格行共享行高，折行后行号仍钉在物理行首行；大文件沿用
    `CODE_CHUNK_LINES`/`content-visibility` 分块，每块内含 `.wsr-codeRow` 列表。
    `physicalTextLines(text, lines)` 统一拆分物理行（CRLF/CR/LF 归一，末尾终止符不
    另起一行；宿主 `lines` 为权威计数，补齐 DSH 以尾部 `\n` 表示的末尾空物理行）。
    Host `/workspace-region/res/read` 的 `pageText` 与宿主工作区读取对齐：末尾换行
    不额外计入 `lines`，页文本不带最后一行后的终止符。
  - 编辑态行号槽虚拟化（2026-12-22 去阈值）：`.wsr-editorGutterLayer` 只渲染可见范围
    ±2 行，编号的 `top` 来自「每物理行折行行数」的缓存与前缀和（`buildRowPrefix`）：
    `rows[i]` 是该物理行占用的 18px 视觉行数，`prefix[i]` 是它之前的累计视觉行数，行顶
    = `paddingTop + prefix[i] * lineHeight`。折行行数不由整篇镜像测得，而是由离屏探针
    `.wsr-editorMirror` / `.wsr-editorMirrorLine`（复制 textarea 的字体 / 宽度 / `pre-wrap` /
    `overflow-wrap:anywhere` / `tab-size`）按需测量：首次进入与滚动只为视口所需行
    （至少一屏 + overscan）建立前缀，越滚越补；打字只重测改动行并保留其余已测行的
    前缀（新行/删行的 diff 处理 suffix 行偏移，>600 行的巨型粘贴只保留改动前的精确
    前缀，下一帧按需测视口）；查找 / `Ctrl+G` 只补齐目标行之前的行顶。任意行数文件都
    有精确折行行号，不再有 `EDITOR_MIRROR_MAX_LINES`（2000 行）或 `index * 18` 兜底；
    仅当无 DOM / 宽度为 0（渲染冒烟、隐藏列）时探针返回 1 行安全值，宽度恢复后由
    `ResizeObserver` 结构性重建。`.wsr-editorGutterPad` 高度对齐 `textarea.scrollHeight`，
    滚动靠 `gutter.scrollTop = area.scrollTop`；CRLF/CR 被 textarea 归一后的尾部空行
    不编号。`scrollCodeToPhysicalLine` 优先用 `.wsr-codeRow[data-line]` 的真实矩形定位
    （分块预览先强制目标块 `content-visibility: visible` 再逐帧修正）；编辑态查找、
    `Ctrl+G` 跳转复用同一行高缓存并同步行号槽（`Ctrl+G` 不再另建整文镜像）。
  - `render-smoke` 的 `physical-lines` 回归覆盖 `physicalTextLines`（空文件/末尾换行/
    CRLF/CR/尾部空物理行）、`buildCodeRowChunks`、预览物理行 `.wsr-codeRow` 编号以及
    物理行 CSS/镜像/虚拟槽规则（expected `scenarios + 46`）。
- **加载与切换性能**：
  - `useWholeText` 首页快绘（首 2000 行返回即渲染，后续页在后台补全）+ 模块级 8 项
    文本 LRU 缓存（保存/重载/刷新/focus/切工作区失效）；
  - Host `/res/read` 按 token 缓存字节（单文件 ≤8 MB、总 LRU ≤32 MB，mtime/size 变
    化失效），分页读取内存切片；
  - `treeStashByWorkspace` 按工作区保留最近 4 个工作区的树 `levels` 与 `expanded`
    （A→B→A 秒开），每次 `loadDir` 完成后限并发（3）预取直接子目录（≤12 个）；
  - `writePersisted` 单次 `JSON.stringify` 对比原文，`persistTabs` 对连续拖拽做
    150ms 尾随节流；整栏首次展开延后一帧跑 git/VCS 探测；终端 `ResizeObserver`
    rAF 合帧 + 尺寸去重。
  - 大文本查看器：文本/代码预览 >1500 行或 >400KB 按 `CODE_CHUNK_LINES=100` 分块
    （`buildCodeRowChunks` + `.wsr-codeChunk{content-visibility:auto}`，块内每物理行一个
    `.wsr-codeRow`）；JSONL >1000 行按 `JSONL_ROW_HEIGHT=26.5px` 固定行高窗口化（上下
    `.wsr-jsonlSpacer`，只解析/渲染视口 ±8 行，`scrollJsonlToPhysicalLine` 直接算
    `scrollTop`）；Markdown `html`/`toc`/`markdownLineCount` 按 `state.text` useMemo，
    文档内查找无命中上限：优先 CSS Custom Highlight API（`wsr-md-find`），不支持时回退
    `<mark>` 标记全部命中（见 §3.2）；`readFullText` 拼接 2000 行分页时补回页边界 `\n`
    （此前 `parts.join("")` 会把每页末行与下页首行合并），工作区文件读取遇到宿主
    `byte cap`（单页 2 MiB）时改由插件 `/workspace-region/res/read` 分页兜底，单行
    超大文件也能打开。no-wrap 分块额外给 `.wsr-codeChunk{width:max-content;min-width:100%}`，否则
    `content-visibility` 块会吞掉横向滚动溢出。

### 3.9 会话文件右键「在工作区内打开」（2026-12-23）

- **扩展点**：宿主共享 `contextMenus` 服务的 `file` target（会话 `@file`/Markdown 链接、文件预览、文件树等菜单共用）上注册 `workspace-extsidebar.openInWorkspace`（order `90`，排在其他文件菜单 100/200/300 之前）。`shell-client.js` 不把 `contextMenus` 固定写进模块 `inject`（避免旧环境缺服务时整插件挂载失败），而在 `apply` 内 `ctx.inject(["contextMenus"], ...)` 动态注入并用 `menuCtx.effect` 注册；`package.json` 的 `dsh.client.inject` 声明 `@deepseek-ai/dsh-client-ui-context-menu` 依赖。文案键 `menu.openInWorkspace` / `menu.openInWorkspaceFailed` / `menu.openInWorkspaceConceded` 已在薄壳自身 `zh`/`en` 词典同步。
- **目标解析**：`resolve` 只在第四栏已绑定工作区、目标 `target.sessionId` 对应会话属于当前绑定工作区、路径可解析且不是工作区根目录本身时返回一项。`target.path` 支持绝对路径与工作区相对路径：工作区内路径额外计算正斜杠 `relativePath`（普通工作区页签 key；空串表示工作区外或根目录，根目录拒绝）；`line` 仅为正数时透传并取整。
- **自动展开与待打开队列**：点击运行时 `requestOpenInWorkbench` 先入 15 秒 TTL 的 `pendingOpenRequest`，第四栏若 `shown !== true` 则调用 `toggleRegion(ctx, true)`（写全局 `dsh.workspace-region.v1.global` `{shown:true}` + `layout.openWorkspacebar(true)`），再尝试立即 flush；若 iframe/webview 尚未就绪（`phase !== "ready"`、无 `uiReady`、无 `contentWindow`），等 `wsr:ui-ready`、`wsr:init` 或 iframe `onLoad` 后 flush。flush 发送 `wsr:open-file` `{path, relativePath?, line?}`，发出即消费队列；工作区切换（`rebind`）与队列过期会清理，避免跨工作区误开。若第四栏已展开但窄窗让位（`shown && !canShow`），`WorkspaceShell` effect 调用 `cancelPendingOpen` 并经 `contextMenus.notify` 提示 `menu.openInWorkspaceConceded`。
- **UI 处理**：`standalone/app.js` 的 `handleShellMessage` 校验并转发 `wsr:open-file` payload（`relativePath` 长度 ≤4096、`line` 仅正数）；`openShellFile` 先经 `safeWorkspaceRelativePath` 校验相对路径（拒绝绝对路径、盘符、`..`、控制字符），有 `relativePath` 时打开普通工作区页签并传 `line`，否则用绝对 `path` 调 `openPathAsTab`（内部 `POST /workspace-region/res/open` 铸造 token 外部页签，带 `line`）；`state.js` 的 `openFileInstance` / `openExternalInstance` 接受 `cursorLine`，预览/编辑器定位到该行。`safeWorkspaceRelativePath` 与薄壳 `joinWorkspaceRelativePath` 双重把关。
- **验证**：`tests/phase3-smoke.mjs` 新增 VM 用例（菜单注册/目标解析/自动展开/队列/外部路径/根目录拒绝）、`tests/phase4-smoke.mjs` 新增 `cursorLine` 断言、`tests/shell-ui-smoke.mjs` 新增相对路径 + 行号滚动用例；隔离 DSH Web 真机两轮 18/18 PASS（首轮 `result.json` 10/10 菜单/自动展开/工作区普通页签；第二轮 `result-ext.json` 8/8 合成助手消息 Markdown 链接打开工作区外绝对路径外部页签并按 `#L35` 滚动到第 35 行）。

### 3.10 Markdown 列表「写法即层级」渲染（2026-12-25）

- **决策**：markdown 预览的无序列表支持写法分层，最多 5 层（超出封顶第 5 层）。`chunks/markdown.js`
  的 `parseListItem` 解析行首：前导空白每字符（空格 / Tab）算一层，`- ` 标记串里每多写一个 `- ` 算一层；
  **空格 / Tab 缩进出来的层级加 `wsr-mdLiHollow` 渲染空心圆点（`list-style-type: circle`），多写 `- `
  的层级保持默认实心圆点（disc）**。缩进步长由 `standalone/style.css` 的 `wsr-mdLiD2..D5`（每层 1.5em）控制。
- **边界**：`- ` 链要求每个 `-` 后必须跟空白——`- -5` 这类负数内容仍是普通第一层项；`*` / `+` 项与有序
  列表维持第一层平铺（有序列表行永远 plain）；缩进行前方没有常规父项时照常缩进显示（无可见父项）。
  每个 `<li>` 携带自身物理行号 `data-src-line`（块级属性保留在 `<ul>`/`<ol>` 上），行跳转
  `scrollMarkdownToPhysicalLine` 按最近行匹配自然受益。列表块成员判定正则不变，只改单项解析与产物。
- **不引入真嵌套 DOM**：保持单一扁平 `<ul>`/`<ol>` + 按 `li` 类名控缩进与符号，避免合成不可见父项的复杂度，
  也让无父项缩进、混合写法（同块内 `- - ` 与 ` - `）自然成立；若未来需要真嵌套语义再重访。
- **验证**：`standalone-ui-smoke` 43/43（README 夹具新增列表层级断言：`- - ` 实心 D2、` - ` 空心 D2、
  Tab 空心、7 个 `-` 封顶 D5）；隔离 DSH Web 真机 17/17 PASS（真实第四栏 OOPIF 断言各级 class、
  `list-style-type`、`margin-left`、封顶、孤儿缩进、负数内容、diag 无错误、零异常），证据
  `tmp/evidence/md-list-depth/`。

### 3.11 Markdown 预览链接跳转（2026-12-26）

- **决策**：Markdown 预览里的 `<a>` 链接不再交给浏览器默认 `target="_blank"`（在第四栏内嵌
  iframe sandbox 无 `allow-popups`、Desktop webview 也拦外源导航，点击等于无反应），改由
  `.wsr-markdownBody` 统一委托点击并在 `standalone/app.js` 分类处理：
  - **页内锚点** `#fragment`：`chunks/markdown.js` 为每个标题输出 `data-md-slug`（GitHub 风格
    slug，保留 `id="md-N"`，重名加 `-1/-2`，支持中文）；`findMarkdownHeading` 依次匹配 slug 精确值、
    小写值、`slugifyHeading(fragment)`（百分号解码后）、`id="md-N"`、标题文本；命中用
    `scrollIntoView({ block: "start" })`，未命中标题且 fragment 为 `L<数字>` 时回退
    `scrollMarkdownToPhysicalLine`。
  - **文件链接**：`resolveMarkdownFileTarget` 按当前页签类型解析：工作区相对页签以工作区目录为基
    归一化 `./`/`../`；越界或绝对路径/`~/` 交给 `openPathAsTab`（`/res/open` 外部页签）；
    当前是外部页签时以绝对目录为基，解析结果落回工作区内的转为普通工作区页签。工作区内文件先经
    `resStat` 校验（目录/非文件/缺失给状态栏错误，不打开坏页签）再 `openFile`；`#L35` 写
    `cursorLine` 复用既有物理行定位。
  - **跨文档标题**：`other.md#heading` 的 fragment 在打开前写入模块级 `pendingMarkdownAnchors`
    （键为页签 `file:<path>` 实例键），目标 `TextFileViewer` 在 `mdHtml` 渲染就绪后取用并滚动，随后删除；
    非 markdown 目标或渲染模式不适用时清理脏 entry；同一文件内链接直接滚动不排 pending。
  - **外链**：仅 `http:`/`https:` 允许外出；内嵌 iframe/webview 经 `postToShell("wsr:open-url")`
    交给 `shell-client.js` 的 `openUrlFromUi`（校验协议、≤4096 字符、拒绝控制字符）调用
    `window.open(url, "_blank", "noopener,noreferrer")`（DSH Desktop 主窗口 `setWindowOpenHandler`
    转 `shell.openExternal`，DSH Web 在浏览器新标签打开；测试确认真实鼠标点击的用户激活会随
    postMessage 到达壳层页面）；独立直开直接 `window.open`。`javascript:` / `vbscript:` /
    `data:text/html` 由既有 `sanitizeMarkdownHtml` 清成 `#`，点击处理对非 http(s) 协议只提示不打开。
  - **边界**：不做目录链接打开（提示用文件树）；不解析 `mailto:` 等其它协议；Markdown 标题/链接
    渲染器仍不引入第三方库，slug 算法与 `slugifyHeading` 导出在 chunk 内自洽。
- **验证**：`standalone-ui-smoke` 45/45（新增 markdown links 回归：slug/中文/编码/id 锚点、
  相对文件、`#L2500`、跨文档标题、外链 `window.open` 参数、`javascript:` 与缺失文件、嵌套 `../`）；
  `shell-ui-smoke` 12/12（新增内嵌 OOPIF 回归：相对文件、锚点、`wsr:open-url` 桥且不绕过壳）；
  `phase3-smoke` 的 `openUrlFromUi` VM 用例（允许 http/https、拒绝其它协议/超长/控制字符）；
  隔离 DSH Web 真机 12/12 PASS（真实第四栏 OOPIF，真实鼠标点击外链确实打开新标签页），证据
  `tmp/evidence/md-links/`。

### 3.12 页签浮出为浮窗（2026-12-26）

- **决策**：在宿主级 `shell.overlay` 座位注册 `workspace-extsidebar.floats`（order 40），使用
  `useDocumentPortal()` 把浮窗层 portal 到 `body`，固定视口坐标、`z-index: 65`（高于右侧会话浮窗 60，
  低于菜单/弹窗）；不复用 `rightbar`/dockkit，不注册右栏座位，不读写 `dsh.sidebar-right.v1.*` 等会话侧栏键域。
  Windows 标题栏存在时顶部保留 `--dsh-windows-titlebar-height + 20px` 安全区。浮窗层按工作区渲染分组，
  非当前工作区用 `hidden` 保持 iframe 挂载。
- **浮窗 guest**：每个记录一个 `.wsr-floatPanel`（标题栏含文件名/未保存标记、收回、关闭按钮），内部
  sandbox iframe 指向 `endpoint.url + "?wsr_float=1"`；**token 只经 `wsr:init` postMessage 交付，不进 URL**。
  `FloatApp` 读取 `wsr:init.float {id, workspaceId, row, draft}`，用单文件 `FileViewer` 查看/编辑；不读写
  工作区 tabs 持久化，草稿/基线由 `draftStoreRef` 持有并可随收回转移；`data-wsr-float="1"` 强制不透明表面并隐藏
  文件标题/元信息（文件页头部仅留操作按钮）。空/错误状态显示可重试卡片；loading/错误由浮窗层与 guest 各自兜底。
- **页签迁移协议**：
  - 右键页签「浮出为浮窗」→ 主 guest 生成 row/draft 并发送 `wsr:float-detach-request {requestId, workspaceId, row, draft}`；
    拖拽页签 → `wsr:float-drag-start {workspaceId, key}` / `wsr:float-drag-end`；壳在 window capture 阶段监听
    `dragover/drop`，在 `drop` 时回发 `wsr:float-drop {workspaceId, key, x, y}`；主 guest 带 `drop` 再发 detach 请求。
  - 壳校验 requestId/workspaceId 与当前绑定工作区一致且 row 合法；通过则按 `newFloatRect` 生成位置（级联或 drop 点居中，
    夹进视口）写入工作区键、暂存 init draft，回 `wsr:float-detached {requestId, id, rect}`；失败回
    `wsr:float-detach-rejected {requestId, error}`。主 guest 收到 detached 才移除原页签。
  - 收回：壳移除记录并入队 `wsr:float-restore {workspaceId, row, draft}`，第四栏隐藏时自动 `toggleRegion(true)` 后 flush；
    主 guest 恢复页签（键冲突加后缀，保留 cursorLine）并把 draft 放回 `draftStoreRef`、标记 dirty。
  - 关闭：壳发 `wsr:float-close-request {id}`；FloatApp 干净时直接回 `wsr:float-closed`，dirty 时弹三选确认
    （取消 / 丢弃并关闭 / 保存并关闭）；保存失败留在浮窗并显示错误；壳收到 `wsr:float-closed` 才删记录。
  - `wsr:float-state {id, workspaceId, dirty}` 驱动标题栏未保存指示。
- **布局**：`normalizeFloatRect` 最小 320×220；`newFloatRect` 默认 600×440（小视口按比例收缩）、级联步进 24px；
  `fitFloatRect` 在窗口 resize、拖动、缩放时把矩形夹进可视区；拖动标题栏/四角使用 pointer capture，浮窗 iframe 在拖拽中
  加 `data-dragging` 指针屏蔽；点击置顶通过 `raiseFloatRecord` 移到最后（数组末尾 = 最高层）并持久化。
- **验证**：`phase3-smoke` 的 `float core` 用例覆盖归一化/几何/工作区隔离/协议/队列/`floatFrameUrl` 无 token；
  `standalone-ui-smoke` 的 `float guest` 用例覆盖不透明无壳样式/初稿/dirty/dock 载荷/关闭三选/写盘/不污染工作区 tabs；
  `phase4-smoke` 静态守卫覆盖协议、中英文词典与禁止右栏耦合；真机 17/17 见 `CHANGELOG.md` 与 `tmp/evidence/float-window/`。

## 4. 扩展点（给后续批次）

| 需求 | 接入点 |
|---|---|
| B2 查看器已完成 | `FileViewer` 分发；查看器逻辑在 `chunks/markdown.js` 与 `client.js` 的 viewer 组件 |
| B2 lazy chunk | 查看器拆分为独立 chunk，经 `modules` 服务按需加载 |
| B3 文件写 | 复用 `index.js` 的 webServer 路由模式（prefix + 围栏 + 路径包含检查），新增 `/workspace-region/fs/*` |
| B3 可编辑编辑器 | 实例加 `dirty` 状态；关闭保护接 `closeInstance` 前确认 |
| B4 Git | `git.status` 着色接 `treeSource.levels`；改动页接 `changes` 类型实例 |
| B5 任务/终端 | 复用 `instances` 模型；终端实例去重键预留 |
| 分栏（B6） | `WorkspaceBarRoot` body 层，实例拖拽落到分栏容器 |
| 新持久化键 | 必须带 `dsh.workspace-region.v*` 前缀，按工作区隔离 |

## 5. 构建与安装

```bash
# 安装（link junction；仓库即活源）
plugin_manager install_bundle "F:\AI\dsh-plugins\forks\dsh-client-ui-layout-4col"
plugin_manager install_bundle "F:\AI\dsh-plugins\plugins\dsh-workspace-extsidebar"
```

- 校验：`node --check <client.js>`（两个文件都是 CommonJS 风格、无 TS 编译）。
- fork 侧改动 → **页面重启**（bootstrap 批模块）；插件侧 → HMR 即时。
- 卸载/回滚：`plugin_manager` 禁用两个 bundle 即可恢复出厂三栏。

## 6. 调试与取证（无浏览器控制时）

- 运行期真相通道优先级：**localStorage 轨迹 > 槽位树 > 静态服务目录**。
- 临时插桩写法：写 `localStorage["dsh.workspace-region.v1.diag"]`（插件）/
  `dsh.4col.diag`（fork），用带 `new Error().stack` 的调用栈定位写入者。
- 读法：影子复制 `%APPDATA%\@deepseek-ai\dsh-desktop\Local Storage\leveldb`，
  **ASCII 解码**（NUL 不可见）；`.log/.ldb` 混合二进制，逐文件搜键。
- 栈深要 ≥14 帧（immer store 分发器帧不是来源）。
- **交付前必须摘除全部插桩**（写 localStorage 的调试代码不进产物）。

### 6.1 整栏空白：先跑渲染冒烟，不要只做语法检查

`node --check` 只能证明能解析。第四栏整片空白几乎都是**渲染期抛错**（React 卸载
整棵子树，控制台只有一条错），已知三类：

| 类别 | 例子 | 后果 |
|---|---|---|
| 时序死区（TDZ） | `split` 声明在 `toolbar` 之后，`toolbar` 里先读它 | 首帧即抛，整栏空白 |
| 未声明标识符 | `treeHidden` / `sideWarn` / `splitWarn` / `textLines` 被读却从未声明 | 同上 |
| 自检误判 | `checkIntegrity` 用 `entry.locale`，运行时实为 `entry.options.locale` | 约 5 秒后置 `broken`，`return null` |

`verify/render-smoke.mjs` 用桩化 loader + 最小 React 运行时，把真实组件树按 33 种
状态走一遍（各功能页签、单窗/2 窗/3 窗、树并排、树隐藏的分屏、折叠行、搜索各态、
设置面板、外置绝对路径、图片/文本/Markdown），并对 `checkIntegrity` 的 5 种条目形状断言。
此外还断言：行内新增只有 1 个且落在右键点击的目录、blur 取消、右键菜单已挂载、
拖页签创建分屏不改树侧栏、树全宽时仍可拖页签创建分屏、布局开关只切树显隐且不收起
分屏、搜索出结果会自动重新打开树侧栏而保留现有分屏。

**改动 `WorkspaceBarRoot` / `FileTabBody` 后必须跑它。** 两个坑要记住：

1. 根组件的 `canShow` 必须为真 —— 否则 `WorkspaceBarRoot` 按设计 `return null`，
   所有场景「空过」全绿（本脚本第一版就踩过，掩盖了真实崩溃）。
2. 每个场景要显式重置**模块级** store（`tabs` 的折叠位、`prefs.hiddenTypes`），
   否则上一场景的状态泄漏，断言会因为错误的原因失败。
3. `useEffect` 桩**不要立刻执行清理函数**：那会把异步读取的 `alive` 置假，
   文件永远停在 loading，`ready` 分支从不执行 —— `textLines` 就是这样漏掉的。
4. 场景要在 `await` 一次微任务之后再渲染一遍，否则假文件服务的结果还没落地。

**新加/改动查看器或分支后，用变异测试验证护栏有效**：把目标标识符改名，
跑一遍必须变红（本次四类历史缺陷：22 / 22 / 23 / 1 条失败）。


### 6.2 诊断通道（无控制台也能定位）

插件把最近一次状态写进 `localStorage["dsh.workspace-region.diag.v1"]`，**内容变化才写**
（每次渲染只做一次字符串比较）。字段：

| 字段 | 含义 |
|---|---|
| `rev` | 客户端版本；与 `package.json` 同步。refresh 后仍是旧值 = 浏览器缓存 |
| `boot` / `bootAt` | 客户端半身是否执行过 `apply()` |
| `gate` | `broken` / `forkPresent` / `shown` / `canShow` / `conceded` / `phase` / `columnWidth` / `preference` / `carrier` |
| `errors` | 最近 8 条渲染或未捕获异常（边界 + `error` / `unhandledrejection` 共同收集） |

读取方式（Electron 跑着也能读，用 `FileShare.ReadWrite` 绕过锁）：

```powershell
$ls = "$env:APPDATA\@deepseek-ai\dsh-desktop\Local Storage\leveldb"
# 逐文件按 ASCII 解码，搜 workspace-region.diag
```

**空栏的判读顺序**：无 `boot` → 客户端没加载；`rev` 旧 → 缓存；`gate` 里某项为假 →
闸门；`errors` 非空 → 渲染抛错（此时栏内会显示错误提示，不再是黑块）。

`WorkspaceBarRoot` 闸门关闭时渲染 `RegionStatus` 说明原因（自检失败 `broken`），
渲染抛错由 `RegionBoundary` 接住并显示错误文本。例外是让位态：**第四栏打开但
`canShow=false`（轨道被解算为 0 宽）时栏体不渲染**——0 宽轨道没有可绘制面，栏内
状态面板只会在让位/恢复的宽度动画里闪现；原因由底部开关（琥珀图标 + 悬浮提示）与
设置页状态行承载（2026-12-15 产品决策，render-smoke `conceded-null` 钉住）。除
让位与收起外，**"空白且无提示"仍是回归**。

## 7. 常见错误速查

| 症状 | 根因 | 修法 |
|---|---|---|
| 第四栏整片空白（无报错弹窗） | 渲染期抛错：TDZ / 未声明标识符 / 自检误判 | 先跑 `verify/render-smoke.mjs`；`node --check` 通过不代表能渲染 |
| 拖页签进内容区只切换页签、不分屏 | ① 空内容区被 `active.kind==="tree"` 守卫挡住 ② 落单窗格走了 `assignPane` 只替换 | 用 `dropIntoPane`；`onDragOver` 必须 `preventDefault()`；删掉树守卫 |
| 分屏窗格全空 | `tabs.panes` 存了对象而非 key 字符串 | 窗格元素必须是文件实例 key 字符串（树页签 `"tree"` 不得进窗格） |
| 栏内提示「四栏布局 fork 未加载」 | `forkPresent` 是模块级标志，只在座位回调里置真；模块热重载后回调不再触发 → 永远为假 | 渲染**不得**依赖它（组件能渲染就证明座位在）；绑定期用 `forkLayoutPresent(ctx)` 探测 `layout.openWorkspacebar` |
| `React error #310` 出现在 `useSource` | 热替换后组件钩子数量变了（HMR 典型症状），不是逻辑错 | 完整重启 DSH 后复测；确认客户端版本号已更新 |
| 开关无响应、footer 行消失、设置开关「活动但无效」 | 自检误报 `broken` | 拥有权断言放第二趟（`checkIntegrity(ctx,{assertOwnership:true})`） |
| 重开第四栏宽度重置 | 落求解值/开栏用内存旧值覆盖 store | 落 `preference`；开栏仅 `openWorkspacebar(true)` |
| 拖一下列宽被钳到最小 | 手柄/模板用偏好求解 + 卡死 pointer capture | 全用 `cols.*`；`hasPointerCapture` 守卫 |
| 分屏一拖就把右侧 1-2 格压到最小且拖不回来 | 拖动基准是起始 px + 每帧重新归一化 + `normalizeSizes` 把 0 补成 1 + 宽窗格 `min-width:max-content` 撑开轨道 | 见 §3.1：比例基准、只动 index/index+1、两端下限、`flex-basis` 百分比 |
| 文件树空白 | 载体会话缺失或目录未加载 | 看 `file.noCarrier` / `file.loading`；根目录必须 `"."` |
| 点一次「新建」出现大量待命名行 | `creatorRow` 在 `rows.flatMap` 里对根目标每一行都插入一次 | 根目录只在树顶渲染一次，子目录只在目标目录行后渲染一次 |
| 无法取消新增、空待命名行常驻 | `blur` 走提交路径，空名在 `submitCreate` 里提前 return | `blur` / 外部 mousedown 取消，Enter 才提交 |
| 布局开关关闭后文件树仍只占左侧 | 树开关与内容分屏被绑在同一个 `layout` 上：分屏强制 `side`，开关关闭又清空 panes | 两者彻底解耦：`withPanes` 不碰 `layout`，开关只切换 `layout`、保留 panes；树隐藏时分屏占满整栏 |
| 文件树右键没有菜单 | `menuItems` / `onMenuSelect` 已定义，但渲染里漏了 `WsrMenu` | 挂载 `menu` 的 `WsrMenu`；底部批量条改为右键菜单 |
| 搜索旧结果盖新结果 | 请求无序 | `requestId` 校验 + AbortController |
| 切工作区后旧目录出现 | 慢请求串区 | 落地前比对 `region.workspaceId` |
| 空文件显示一行空行号 | 用 `text.split` 判空 | 用 host 的 `page.lines === 0` |
| 实例激活丢失 | `active` 悬空 key | `normalizeTabs` 对账 instances 与 active |
| 关页签后留「空窗格」占位 | `closeInstance`/`clearPanes` 只清 `null` 不缩长度 | 调用 `compactPanes` 移除空槽并按比例重算剩余窗格 |
| 分屏且未开树侧栏时切到树页签，树被锁死在 50% 宽 | 点树 chip 把 `"tree"` 写入了 `panes`，且 `contentPane` 只判 `split` | `isTreeKey` 禁止树进窗格，`panesVisible = split && (showContent || showSide)`，`normalizeTabs` 剥离旧 `"tree"` 槽 |
| 自动保存/编辑态下按 `Ctrl+F` 无响应或没入口 | `AutoSaveBar` 无按钮，且点「编辑」后焦点掉到 `<body>` 触发焦点门禁 | 头行挂兄弟查找按钮（`AutoSaveBar` 之外），`SourceEditor` 挂载自动聚焦 textarea 并接管受控 `findOpen` |
| 自动保存下按 `Ctrl+S` 退回预览 | `SourceEditor` 调 `onSave()` 未传 `keepEditing` | 改为 `onSave({ keepEditing: true })`，保持编辑态与自动保存开关 |
