# dsh-workspace-extsidebar 长期记忆

> 只放跨任务、跨月份仍成立的稳定事实；任务日志进 `notes/`，本文件 ≤8KB。

## 宿主环境（本机）

- DSH Desktop 安装目录：`E:\work\dsh\`（`DeepSeek Harness.exe`；2026-12-21 升级并实测 CLI `--version` = `0.3.0-rc.4`；NSIS 静默 `/S /D=` 不变，profile 与 junction 升级后保留；静默装失败看 `%LOCALAPPDATA%\@deepseek-aidsh-desktop-updater\installer-logs\`，多为目录被占用）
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

- 主插件版本 `0.9.0`（0.7.7=离线包导入基线，0.8.0=改名基线，0.8.1=许可证署名同步，0.9.0=搜索/自动保存/SVN/快捷键/容错批次）；fork `0.3.0-rc.4.4col.1`（上游 ui-layout 在 rc.2→rc.4 字节一致，无新增移植项，版本号随宿主同步；版本规则 `<宿主版本>.4col.N`；.1=重基线宿主 0.3.0-rc.2：inertProps、拖拽 0 位移守卫与上游合流、`useSidebarOccupied`、`dsh.layout.widths` 宽度持久化（workspacebar 偏好仍归插件）、ThemePresenter 样式观察器；0.2.2-rc.5.4col.3 的转移式拖拽保留）
- 插件显示名：「工作区扩展侧边栏」/「Workspace Ext Sidebar」；locale 命名空间 `workspaceRegion`
- 持久化键：`dsh.workspace-region.v1.<workspaceId>`（`shown`/`width`/`tabs`）、`dsh.workspace-region.v1.prefs.v2`、`dsh.workspace-region.diag.v1`
- 页签条行数：`prefs.instRows`（1 / 2，默认 1）；设置页「页签条」下拉与页签条「▾（更多）」底部快捷按钮共用；两行时 `.wsr-instbar[data-rows='2']` 换行并在条内纵向滚动；打开 / 切换 / 恢复页签后 `revealInScrollBox()` 自动把当前页签滚入可视区（单行横向 / 两行纵向，不滚动祖先）
- Host 路由前缀：`/workspace-region/{bundle,fs,git,vcs,raw,res,clientlog}`（改名时有意保留，见 docs/LESSONS.md；upload/archive/download 已随下载/上传能力整体移除，见 docs/CLEANUP-legacy-compat.md）
- Host 半布局：`index.js` 仅入口（inject/apply/路由表），实现拆在 `host/`（共享层 log/wire/router/workspace/chunks/ripgrep/search-globs + `routes/` 按路由组一文件）；纯 SVN 解析留插件根 `vcs.js`（host-smoke 按路径 import）；`package.json` files 白名单含 `host/*.js` + `host/routes/*.js`
- Tortoise 集成（Windows）：Host 探测注册表 `HKLM\SOFTWARE\TortoiseSVN|TortoiseGit`（`ProcPath`/`Directory`，含 WOW6432Node）与 Program Files 回退；`/vcs/tools` 返回可用性与命令白名单，`/vcs/repo` 按目标路径向上找最近**有效** `.git`/`.svn` 工作副本（Git 含 `HEAD` 或 `gitdir:` 目标含 `HEAD`；SVN 非空 `wc.db`；空占位目录跳过，子目录独立仓库优先，工作区根/外层 checkout 回退；亦接受 `{sessionId, token}` 走 `externalTargetOf` + 无边界搜索），`/vcs/launch` 启动 `TortoiseProc.exe` / `TortoiseGitProc.exe`（同样支持 token）；`path` 分支仅放行工作区内路径与白名单 `/command`；客户端页签右键统一走 `tabTortoiseTarget(row)`（文件页签 / 改动页签 / 外部 token 页签）
- 快捷键：`sidebar.workspace.toggle`（桌面 `Ctrl+Alt+W`，浏览器 `Ctrl+Shift+W`）；栏内搜索快捷键为插件本地配置（默认 `Ctrl+F` 文件内查找 / `Ctrl+Shift+F` 文件树搜索 / `Ctrl+G` 物理行跳转，仅焦点在第四栏时生效）；物理行跳转覆盖文本/代码预览与编辑态、Markdown 渲染块（chunk 输出 `data-src-line`）、JSONL 物理行，HTML 预览仅编辑态可用；内容区（代码/Markdown/JSONL 预览与编辑框）有选区时快捷键用选区预填查询（Ctrl+Shift+F 预填工作区搜索并把名称模式切到内容模式；空白折叠为单空格、>1000 字符忽略；查找框自身/HTML iframe 内选区不参与；先 Ctrl+F 再 Ctrl+Shift+F 时用查找框当前查询补位，替换框除外；查找条已打开时再按 Ctrl+F 会重新聚焦查找框并全选原查询）
- 内容搜索：无 deadline、无条数/文件大小上限，流式跑到 rg 结束；命中高亮按 rg 的 UTF-8 字节偏移转换
- 名称搜索：插件路由 `GET /workspace-region/res/names?sessionId&q&hidden&gitignore`，流式 NDJSON（256 条 / 120ms 一帧）；ripgrep 列文件 + BFS 补目录，无总量上限、含空目录；ignore/hidden 语义不变；符号链接/目录联接不跟随
- 终端页（B5）：宿主 `webTerminals` 服务（`view/close/recover`，结构化探测、不 inject）+ vendor xterm 6.0.0/addon-fit（`chunks/xterm.js` 等，懒加载）；实例键 `terminal:<sessionId>:<contentId>`，`contentId` = 宿主 `dsh.terminal.binding.v1.*` 恢复绑定；切页签只 detach、关页签确认后终止进程；xterm 快照帧 `reset`+写入、写后 `acknowledge`
- 改动页：Git 与 SVN 只读（`git status/diff`；`svn info/status/diff`），SVN 无暂存/提交/拉取
- 插件日志：`~/.dsh/logs/dsh-workspace-extsidebar.log`（宿主初始化/路由与客户端错误共用）
- 仓库安装形态：`profile\bundles\<name>`（复制或 junction） + `profile\node_modules\<name>` junction + `dsh.profile.bundles` 登记 + `link:./bundles/<name>` 依赖
- 依赖形态：两 bundle 均无 npm 依赖；`@vscode/ripgrep` 仅作兜底；`git`/`tar` 为可选系统依赖
- 分发形态：不发布 npm；源码与 tag 在 GitHub，安装包作为 GitHub Release 附件。发版流程见 `docs/RELEASE.md`，变更摘要见 `CHANGELOG.md`；离线包 bundle 内容 = 各自 `package.json` 的 `files` 白名单（主插件另带 `verify/render-smoke.mjs`）

## 测试与验收

- 一键：`.\tests\run-all.ps1`；加隔离安装：`-WithInstallTempProfile`
- 渲染冒烟：`node packages\dsh-workspace-extsidebar\verify\render-smoke.mjs`（34 场景 + 48 项）
- 组合校验：临时 DSH home + junction 指向真实 profile，跑 `--dump-config`，断言 `# == <bundle>` 与 loader 行
- 真机 UI 清单：`tests/ACCEPTANCE.md`；取证 `.\tests\capture-screen.ps1`
- `.ps1` 一律 UTF-8 BOM（PS 5.1 编码坑，`check-static.ps1` 有断言）

## 操作边界

- 安装/卸载/改 profile 前先完全退出 DSH；脚本默认拒绝运行中安装。
- 不动机器上其他插件与其配置；不回滚用户已装插件的版本。
- 仓库内不写个人路径、邮箱、机器名、凭证；`check-pii.ps1` 守门。
- DSH 升级后必须重跑三层验收，并评估 fork 重基线（docs/LESSONS.md）。