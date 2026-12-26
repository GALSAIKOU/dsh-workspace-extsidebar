# dsh-workspace-extsidebar 长期记忆

> 只放跨任务、跨月份仍成立的稳定事实；任务日志进 `notes/`，本文件 ≤8KB。

## 宿主环境（本机）

- DSH Desktop 安装目录：`E:\work\dsh\`（`DeepSeek Harness.exe`；2026-12-24 升级并实测 CLI `--version` = `0.3.0-rc.5`；NSIS 静默 `/S /currentuser /D=E:\work\dsh` 不变，profile 与 junction 升级后保留；Git Bash 直跑安装器会把 `/S`、`/D=` 当路径改写，须写成 `.cmd` 经 `cmd /c` 执行；静默装失败看 `%LOCALAPPDATA%\@deepseek-aidsh-desktop-updater\installer-logs\`，多为目录被占用）
- DSH home：`%USERPROFILE%\.dsh`；使用中的 profile：`profiles\desktop`（另有 `profiles\web` 空壳）
- DSH CLI：`F:\AI\dsh\resources\runtime\cli\bin\dsh.cmd`（`--version` / `--profile <p> --dump-config`；Web 服务直接 `dsh --profile <p> --no-open --port 0`，无 `web` 子命令）
- DSH 升级渠道：官方滚动链接 `https://download.deepseek.com/desktop/dsh-latest-windows-x64.exe`（GitHub release 无安装包资产）；`resources/app-update.yml` 的 feed 目录对本机返回 404
- 2026-12-21 事故：PowerShell `$home` 只读变量被误用致误删用户主目录，已按 12-18 卷影副本恢复（只补缺失不覆盖）；12-18 后新增且被删的数据不可恢复（DSH 会话增量、`~/.zcode/agents` 角色定义），机器数据停在 12-18 属预期；教训见 `docs/LESSONS.md`
- GitHub 推送/拉取：本机 DNS 常把 `github.com` 解析到不可用边缘 IP 且 IP 会漂移
  （2026-12-12 为 `57.155.223.240`，2026-12-17 钉死 IP 也超时）。可靠做法：
  先 DoH 解析新 IP（`curl "https://dns.alidns.com/resolve?name=github.com&type=A"`），
  再 `git -c http.sslBackend=schannel -c http.curloptResolve=github.com:443:<IP> fetch|push origin`；
  网络时通时断时多试几次（详见 `docs/LESSONS.md`）
- 运行时自带 Node 24.22.3（0.3.0-rc.2 起）；系统 Node `C:\Program Files\nodejs\node.exe` v24.14.0
- DSH Desktop 进程名：`DeepSeek Harness`（安装脚本据此判断是否运行中）
- 本机 profile 已登记插件：`@linxin666/dsh-remote-web-ui`、`dsh-better-sidebar`、`dsh-ctrl-enter-submit`、`dsh-our-free-model`；本仓新增 `dsh-client-ui-layout-4col` 与 `dsh-workspace-extsidebar`

## 仓库事实

- 主插件版本 `0.9.0`；fork `0.3.0-rc.5.4col.1`（版本规则 `<宿主版本>.4col.N`；0.3.0-rc.5 上游 ui-layout `lib/client.js` 与 rc.2 字节一致，无新增移植项；workspacebar 偏好仍归插件；含 inertProps、拖拽守卫、宽度持久化、ThemePresenter、转移式拖拽）
- 壁纸透出小插件 `dsh-wallpaper` 0.1.0：独立第三 bundle（纯 client CSS 注入；`--dsw-alias-bg-base`/`--dsw-specific-sidebar-fill` 置 transparent 两行透出，可选 image/veil 配置存 localStorage `dsh.wallpaper.v1`，Console API `__dshWallpaper`）；`tools/install.ps1` 不覆盖它，手动安装见其 README；只依赖主题 token 公共面，不碰构建哈希类名；与第四栏**完全解耦**（不派发事件/不被调用）。第四栏外观由主插件自身负责：`prefs.appearance {opacity: 0–100 数值（100=不透明默认；透明默认 60）, wallpaper: page|custom|none, image, veil}`（经 `writePrefsMerge` 同步回 DSH-origin；旧字符串值不兼容、归一为 100），`data-wsr-opacity="on"`（<100% 时存在）直接控制自身面板透明度（不看页面 token/壁纸，alpha 由内联 `--wsr-surface-opacity` / `--wsr-surface-opacity-subtle` 驱动），壁纸来源=自定义图片或跟随页面（shell 通用读主文档 body/html/`.dsw-skil-bg` 计算 background-image，DOM/style 观察+resize 防抖，context `wallpaper{active,image,imageLen,x,y,width,height}` 按帧 elision；legacy 仅在 init/工作区切换时附带）；guest 自绘页面切片（size=父视口/position=负栏偏移）或自定义图 cover，暗纱走 body 固定层；`data-wsr-opacity` 存在（<100%）时 `html/body` 基色与壳容器（`wsr-shellRoot`/`wsr-shellFrame`/`wsr-shellWebview`）背景均 transparent，跨源 iframe / Desktop webview 透明合成直接透出主页面底色或壁纸
- 插件显示名：「工作区扩展侧边栏」/「Workspace Ext Sidebar」；locale 命名空间 `workspaceRegion`
- 持久化键：`dsh.workspace-region.v1.<workspaceId>`（`width`/`tabs`；旧 `shown` 仅作一次性迁移）、`dsh.workspace-region.v1.floats.<workspaceId>`（浮动文件窗布局记录 `{version, floats:[{id, workspaceId, row, rect, createdAt}]}`，不存草稿/基线）、`dsh.workspace-region.v1.global`（全局 `shown` 开关，首次出现时按当前工作区旧 `shown` 播种）、`dsh.workspace-region.v1.prefs.v2`、`dsh.workspace-region.diag.v1`；开关全局生效（切换工作区不收起），宽度仍按工作区记忆；薄壳经 `legacy` 把旧 DSH-origin 数据一次性幂等导入独立 origin，UI 经 `wsr:persist-*` 同步回原键域（daemon 换端口后重导入）
- 页签条行数：`prefs.instRows`（1 / 2，默认 1）；设置页「页签条」下拉与页签条「▾（更多）」底部快捷按钮共用；两行时 `.wsr-instbar[data-rows='2']` 换行并在条内纵向滚动；打开 / 切换 / 恢复页签后 `revealInScrollBox()` 自动把当前页签滚入可视区（单行横向 / 两行纵向，不滚动祖先）
- Host 路由：DSH Host 仅注册 `/workspace-region/daemon` 生命周期与代理薄路由（bootstrap/status/restart/shutdown + `/workspace-region/daemon/proxy/*`）；数据路由 `/workspace-region/{bundle,fs,git,vcs,raw,res,clientlog}` 仅由 daemon 进程提供（共享 host/routes 实现；旧 Host 业务路由已下线）
- Host 半布局：`index.js` 仅入口（inject/apply/daemon 生命周期路由）；`host/` 共享层 + `routes/` 模块由 daemon 复用；`host/daemon-manager.js` 懒启动/重启/回收 daemon；`host/daemon-proxy.js` 同源代理（剥离 DSH cookie/Origin/Referer，翻译 bearer/`wsr_token`）；纯 SVN 解析留插件根 `vcs.js`；`package.json` files 白名单含 shell-client/standalone/daemon/host；旧 `client.js` 与 `verify/render-smoke.mjs` 已从仓库删除
- 容器与远程：Desktop 可选 `<webview>`（检测到冻结的 `window.dshDesktop.browser` 租约 API 时自动启用；薄壳生命周期固定存储键 `dsh-workspace-extsidebar:workspacebar` 只 `acquire` 一次 lease + 非持久 partition；`about:blank#<lease>` dom-ready 后 `loadURL(daemon/?wsr_embed=desktop)`；普通工作区/会话切换仅经 `wsr:context`，不重建/不重载 webview；最近会话列表 `.drs-list [role='treeitem'], .drs-back` 的 click/Enter/空格经 shell capture 标记，`rebind` 在跨工作区时锁定当前第四栏工作区/宽度/目录（`recentForeignSession`），下一次非最近工作区导航清除锁定；host→guest `contentWindow.postMessage`、guest→host 带 per-lease bridge id 的 `console-message` 前缀通道；失败/崩溃/超时自动回退 iframe 并写 `diag.webviewFallback`；退出/隐藏/重载释放 lease）。webview guest 会话拒绝全部权限（`clipboard-write` 等），`navigator.clipboard.writeText` 聚焦+用户激活仍报 `NotAllowedError: Write permission denied`；独立 UI 复制统一走 `copiedText`（异步 API 被拒/不可用时回退临时只读 textarea + `document.execCommand("copy")` 并恢复焦点）。远程 Web 经 Host 同源代理 `/workspace-region/daemon/proxy/`；错误卡提供 `data-wsr-popout` 独立窗口直开（代理路径 + `#access_token` fragment）
- 浮动文件窗（2026-12-26）：`shell-client.js` 在 `shell.overlay` 注册 `workspace-extsidebar.floats`（`useDocumentPortal()` 挂 `body`，fixed 视口坐标 `z-index:65`；注册 id/order 40；不注册右栏/不调 dockkit/不触碰 `dsh.sidebar-right.v1.*`）；每个浮窗是独立 iframe `?wsr_float=1` 的 standalone `FloatApp` 单文件 guest（token 仅 `wsr:init` postMessage 不进 URL；表面恒不透明），协议 `wsr:float-{detach-request,detached,detach-rejected,drag-start,drag-end,drop,restore,state,dock-request,dock-payload,close-request,closed}`；页签右键「浮出为浮窗」或拖出，支持移动/四角缩放/置顶/收回/关闭、脏关闭确认与保存、刷新恢复、第四栏隐藏时浮窗仍可见。
- 独立 UI 高级视图：分屏/页签菜单/批量关闭、搜索预设、紧凑目录链、Markdown TOC+Mermaid 懒 chunk+文档内查找、HTML 沙箱（allow-scripts allow-popups allow-modals）、JSONL（>1000 行虚拟化）、文件内查找/行跳转/替换均已在 `standalone/app.js`；树 watch 改为单连接多路径 `POST /workspace-region/daemon/watch {sessionId,paths}`，避免 >6 展开目录耗尽 per-origin HTTP/1.1 连接；Markdown 预览链接跳转（`data-md-slug` + `md-N` 页内锚点、相对/绝对文件页签、`#L` 行定位、跨文档 `#标题` pending anchor、http(s) 外链经 `wsr:open-url` 桥，`javascript:` 等仍清洗）
- Tortoise 集成（Windows）：Host 探测注册表 `HKLM\SOFTWARE\TortoiseSVN|TortoiseGit`（含 WOW6432Node）与 Program Files 回退；`/vcs/tools` 返回可用性与命令白名单；`/vcs/repo` 按目标路径向上找最近有效 `.git`/`.svn`（支持 `{sessionId,token}` 外部路径）；`/vcs/launch` 启动 `TortoiseProc.exe` / `TortoiseGitProc.exe`（支持 token；`path` 仅工作区内+白名单）；客户端页签右键走 `tabTortoiseTarget(row)`
- 快捷键：`sidebar.workspace.toggle`（桌面 `Ctrl+Alt+W`，浏览器 `Ctrl+Shift+W`）；栏内快捷键插件本地配置（默认 `Ctrl+F` 文件内查找 / `Ctrl+Shift+F` 文件树搜索 / `Ctrl+G` 物理行跳转，仅焦点在第四栏生效）；物理行跳转覆盖文本/代码/编辑/Markdown/JSONL，HTML 仅编辑态；内容区选区预填查询（Ctrl+Shift+F 切内容模式并同步 `tabs.search.mode`；空白折叠单空格、不设长度上限；查找框自身/HTML iframe 不参与；先 Ctrl+F 再 Ctrl+Shift+F 用查找框当前值；查找条打开时 Ctrl+F 重新聚焦全选）
- 内容搜索：无 deadline、无条数/文件大小上限，流式跑到 rg 结束或用户点「停止搜索」（`stopped:true` 保留已得结果与查询词，与清除分离；持久化字段随 normalizeSearchState 保留）；每帧快照只更新 `TreePane` 局部 `viewSearch`（不重绘 Workbench/编辑器），结果有界渲染（自动挂载 600 行 + 「再显示 N 行」，全量结果仍在内存；`selectablePaths` O(文件数)）；`readNdjson` ~12ms 让出主线程并检查 abort；大结果持久化裁剪（2000 命中/500 分组/900k 字符，超限只留 query+mode 为 idle 快照、重载自动重跑）；目录范围走搜索配置预设（不新增字段/Host 参数：目录右键「在此目录下搜索」新增/复用「在 <dir> 下搜索」配置，把可见 `include` 写成 `State.searchDirGlob(dir)` 生成的 `<dir>/**`（转义元字符），`applySearchSetup` 切换书签高亮/✓，过滤面板可见；按 include 含该 glob 复用，切默认/其他配置清范围；名称/内容/替换均由既有 include glob 过滤生效）；命中高亮按 rg UTF-8 字节偏移转换；预览 50 行可展开；参数编码 >6000 字符改 POST JSON；`done.partial`（rg exit 2）计数旁警告
- 名称搜索：插件路由 `/workspace-region/res/names`（GET，长参数 POST），流式 NDJSON（256 条 / 120ms 一帧）；ripgrep 列文件 + BFS 补目录，无总量/查询长度上限、含空目录；ignore/hidden 语义不变；符号链接/目录联接不跟随
- 上限清理：编辑无行数上限、>1M 字符分块原子写（saveBegin/Chunk/Commit）；读遇宿主 2MiB byte cap 回退 `/res/read`；替换无 5MiB 跳过并出 skip 报告；实例无 20 上限；Git 历史/图分页；glob 无 24/选区无 1000 字符上限（详见 CHANGELOG 2026-12-22）
- 终端（Phase 4 可选 DSH 桥）：独立 UI 懒加载 vendor xterm 6.0.0/addon-fit（chunks/xterm.js 等），薄壳 postMessage 桥调用 DSH `webTerminals`（`view/close/recover`，结构化探测、不 inject；`wsr:term-*` 帧 ack 背压）；实例键 `terminal:<sessionId>:<contentId>`，切页签只 detach、关页签确认后终止进程；独立直开不支持终端；任务页保持诚实占位
- 改动页：Git 与 SVN 只读（`git status/diff`；`svn info/status/diff`），SVN 无暂存/提交/拉取
- 插件日志：`~/.dsh/logs/dsh-workspace-extsidebar.log`（宿主初始化/路由与客户端错误共用）
- 仓库安装形态：`profile\bundles\<name>`（复制或 junction） + `profile\node_modules\<name>` junction + `dsh.profile.bundles` 登记 + `link:./bundles/<name>` 依赖
- 依赖形态：两 bundle 均无 npm 依赖；`@vscode/ripgrep` 仅作兜底；`git`/`tar` 为可选系统依赖
- 分发形态：不发布 npm；源码与 tag 在 GitHub，安装包作为 GitHub Release 附件。发版流程见 `docs/RELEASE.md`，变更摘要见 `CHANGELOG.md`；离线包 bundle 内容 = 各自 `package.json` 的 `files` 白名单（主插件含 shell-client/standalone/daemon/host；不再含旧 client.js 或 verify/render-smoke.mjs）

## 测试与验收

- 一键：`.\tests\run-all.ps1`；加隔离安装：`-WithInstallTempProfile`
- 冒烟：`node .\tests\daemon-smoke.mjs`（19 项）/ `standalone-ui-smoke.mjs`（46 项）/ `phase3-smoke.mjs`（17 项）/ `shell-ui-smoke.mjs`（12 项）/ `phase4-smoke.mjs`（8 项）；真实浏览器项无 Edge/Chrome 或 IPv6 时 SKIP；全量 `run-all.ps1`（默认 9 步，带 `-WithInstallTempProfile` 10 步）
- 组合校验：临时 DSH home + junction 指向真实 profile，跑 `--dump-config`，断言 `# == <bundle>` 与 loader 行
- 真机 UI 清单：`tests/ACCEPTANCE.md`；取证 `.\tests\capture-screen.ps1`
- `.ps1` 一律 UTF-8 BOM（PS 5.1 编码坑，`check-static.ps1` 有断言）

## 操作边界

- 安装/卸载/改 profile 前先完全退出 DSH；脚本默认拒绝运行中安装。
- 不动机器上其他插件与其配置；不回滚用户已装插件的版本。
- 仓库内不写个人路径、邮箱、机器名、凭证；`check-pii.ps1` 守门。
- DSH 升级后必须重跑三层验收，并评估 fork 重基线（docs/LESSONS.md）。