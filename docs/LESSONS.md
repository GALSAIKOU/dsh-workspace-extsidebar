# 维护经验录：dsh-workspace-extsidebar

## 改名口径（2026-12-10）

插件原名 `dsh-workspace-sidebar-region`，现名 `dsh-workspace-extsidebar`。改名范围**有意收窄**：

| 类别 | 处理 | 理由 |
|---|---|---|
| 包名 / 客户端模块 id / loader 行 id / 日志前缀 | **改** | 对外身份，需与仓名一致 |
| 显示名（locale `meta.title`） | 改为「工作区扩展侧边栏」/「Workspace Ext Sidebar」 | 用户可以感知的名字 |
| 文档、脚本、MANIFEST、离线包名 | **改** | 保持单一事实来源 |
| LICENSE 版权行（`… contributors`） | **改**（2026-12-10 用户确认为自研工具后） | 原名只是占位；fork 对 `@deepseek-ai/dsh-client-ui-layout`（DeepSeek-AI, MIT）的衍生声明保留 |
| `localStorage` 键（`dsh.workspace-region.v1.*`） | **不改** | 已装机的用户偏好不能丢；键域本身按工作区隔离，与名字无关 |
| 宿主 HTTP 路由（`/workspace-region/*`） | **不改** | client 与 host 之间的内部协议；改名没有收益，反而扩大回归面 |
| locale 命名空间 `workspaceRegion`、快捷键 id `sidebar.workspace.toggle` | **不改** | 同上，属内部契约 |
| fork 包名 `dsh-client-ui-layout-4col` | **不改** | 它表明「基于上游 ui-layout 的四栏衍生」，便于宿主升级时重基线 |

命名唯一性（2026-12-10 检索）：`dsh-workspace-sidebar-region`、`dsh-workspace-extsidebar`、
`dsh-client-ui-layout-4col` 在公开检索中均无命中；同类插件多叫 `dsh-workspace-sidebar`
（ivanant / yeloooooooooo / longyi-0x0 等，走会话右栏路线）或 `dsh-better-sidebar`，
没有同功能的「四栏 fork + workspacebar 轨道」实现。改名反而避开了那个拥挤的名字。

旧名残留检查已固化在 `tests/check-static.ps1`（扫描 packages/forks/tools/tests），
文档中仅 `LESSONS.md` 与上游 `MANIFEST.original.json` 允许出现旧名。

## 安装形态

- **离线包形态**：`install.ps1` 在包根，bundle 在 `bundles/`，vendor 在 `vendor/`。
- **仓库形态**：同一份 `install.ps1` 从 `packages/`、`forks/`、`vendor/` 取源；
  `-Dev` 用 junction 把 `profile\bundles\<name>` 指到仓库，改代码重启即生效。
- profile 里始终写 `link:./bundles/<name>`，DSH 只认这一种本地依赖形态。
- **DSH 安装器别从 Git Bash 直接跑**：MSYS 路径改写会把 NSIS 的 `/S`、`/D=E:\work\dsh`
  变成 `S:/ /D=E:workdsh`，安装器进入交互态长时间无输出。必须把
  `"<installer>" /S /currentuser /D=E:\work\dsh` 写成 `.cmd` 再 `cmd /c <script>` 执行。

## PowerShell 5.1 的编码坑（实锤）

仓库内 `.ps1` **必须带 UTF-8 BOM**。Windows PowerShell 5.1 对无 BOM 的脚本按系统 ANSI
（本机 CP936）解码：中文字符串乱码后被解析成非法 token，报出的是「缺少右 }」「字符串缺少
终止符」这类与真实原因无关的语法错误，位置还落在文件尾部。
`tests/check-static.ps1` 已对 `tools/`、`tests/` 下所有 `.ps1` 做 BOM 断言。

## fork 重基线（DSH 升级时）

1. 从新版本 DSH 的 `app.asar` 取出 `@deepseek-ai/dsh-client-ui-layout` 的 `lib/client.js`
   与 `package.json`。
2. 以「三轨 Grid → 四轨 + `workspacebar` 座」的既有改动为模板重做 diff（参考
   `packages/dsh-workspace-extsidebar/DESIGN.md` §1.1 与 §「证据链」）。
3. fork 的 `version` 采用 `<宿主版本>.4col.N`，并在 README/MANIFEST 里同步。
4. 重跑 `tests/run-all.ps1 -WithInstallTempProfile`；真机按 `tests/ACCEPTANCE.md` 走一遍，
   重点 R1–R3（右栏回归、让位语义）。

## 中间分隔条是「转移」，不是单栏加宽（2026-12-12）

在两条右侧轨道之间放手柄时，只写一侧的 preference 不够：求解顺序是右栏先出价、
工作区栏吃余量，工作区栏的增量会被 `available - r` 直接夹回，手柄在顶满后就是死的。
正确语义是**两栏总和守恒的转移**：一次 store mutation 同时写 `rightbar` 与
`workspacebar`（`setRightSidePair`），右栏到下限后中心列吸收剩余拖动，工作区栏到
下限后手柄停住；没有右栏轨道时才退回「工作区栏对中心列」。

另一个坑：`pointerup` 无条件 `onDrag(0)` 会在让位/压缩状态下把可见宽度写回
preference（例如 600 被写成 300），用户下次切换右栏就再也回不到原宽度。拖拽句柄
必须记录「是否真的移动过」，0 位移不提交。

## 测试分层的原因

- `render-smoke.mjs` 能在无浏览器环境里抓到「组件体执行时才炸」的缺陷（TDZ、未声明变量），
  历史上第四栏曾经整列空白就是这类问题；语法检查抓不到。
- 组合校验必须用 `--dump-config`：它能暴露「bundle 没进 `dsh.profile.bundles`」和
  「`cannot resolve profile bundle`」，这两类错误在 UI 上只表现为插件静默不出现。
- 隔离安装测试用最小 profile（仅两个核心 bundle），证明插件**不依赖本机已有插件**，
  也顺带验证卸载能把 profile 还原。

## 0.9.0 批次的坑（2026-12-10）

- **“自动保存不生效”是两处叠加**：`saveRefLazy` 只声明、从未赋值，定时器自然什么也不做；
  即使赋值，`save()` 成功后会 `setEditing(false)`，把正在编辑的文档踢回预览。修复必须同时
  处理：自动保存传 `{keepEditing:true}`，并让编辑栏只在手动模式出现保存/取消。
- **完整路径打不开不是解析问题**：`openPathAsTab` 调用了不存在的 `openExternalInstance`，
  ReferenceError 被 async 调用吞掉，表现只是“没反应”。新增外部页签入口时，
  render-smoke 必须直接断言这个函数，而不是只渲染一个手工构造的 external 实例。
- **内容搜索的“完整”是产品契约**：宿主曾用 60s deadline + 5 万条记录预算 + 每文件 2000 条
  + 4MB 文件上限；任何一项都会让“找全”变成假话。现在只在客户端断开时 kill rg。
  代价是超大仓首次搜索可能很久，这是用户明确选择的方向，不要擅自加回上限。
- **`CONTENT_HUNKS_PER_FILE` / `CONTENT_FLUSH_MS` 竟然从未定义**：`node --check` 只查语法，
  渲染冒烟又没走流式命中路径，于是内容搜索在第一帧就 ReferenceError。现在 `runContentSearch`
  被 render-smoke 用假 fetch/Response 端到端跑一遍；凡是“只在一个分支里用到”的常量，
  都要有测试走到那个分支。
- **rg 的 submatch 偏移是 UTF-8 字节**，直接当 JS 字符串下标会切坏中文；高亮前必须做一次
  码点→字节映射（见 `utf8ByteMap`）。文件名高亮是 JS 下标，不能复用同一映射。
- **Ctrl+F 不要注册进宿主 shortcuts**：宿主已有该默认键，`shortcuts.register` 会对重复默认
  抛 `Conflicting shortcut defaults`，反而变成启动失败。栏内快捷键用本地匹配 +
  `data-workspace-region` 聚焦范围，设置页自行录制。
- **初始化必须可失败**：host `apply` 用整体 try + 每路由 guardedRoute；client 的 React
  require 失败要返回惰性插件。错误写 `~/.dsh/logs/dsh-workspace-extsidebar.log`，
  客户端经 `/workspace-region/clientlog` 回传，别只依赖 DevTools。

## 真机复验是每次改动的收尾项（2026-12-11 用户要求）

门禁全绿不等于改完。**每次改动后都必须自行真机复验**，不必逐次询问——用户已授权
agent 自行退出并重启 DSH。客户端半在运行中的第四栏实际操作改动路径；Host 半先重建
fiber / 重启 DSH 再验。复验必须留证（截图 / 录屏 / CDP 断言输出，放 `tmp/evidence/`），
并在汇报里写明验了哪条路径。只有本机没有 DSH 且无法启动时才允许跳过，并说明影响。

典型反例：拖页签分屏的缺陷在 `render-smoke` 里一直绿——旧用例手工构造了
`panes:["f:a.md"]`，绕过了真实的 `[null]` 状态；只有真机拖一次才会暴露。
自动门禁不能替代真机操作。

## 外部 GUI 集成（TortoiseSVN / TortoiseGit，2026-12-11）

- 只启动**固定可执行文件**：Host 从注册表 `HKLM\SOFTWARE\TortoiseSVN|TortoiseGit`
  （含 WOW6432Node）的 `ProcPath` / `Directory` 或 Program Files 约定路径探测；
  不接受客户端传入的 exe 路径。
- `/command` 必须在 Host 白名单内，`/path` 必须通过 `workspaceRootOf` +
  `containedPath` 的包含性检查；子进程用参数数组启动，不经过 shell。
- 不等待对话框返回：spawn 事件成功即响应，`detached + stdio:'ignore'`；
  外部操作完成后的状态刷新靠窗口 focus 时重跑 `git status`。
- 客户端按 Host 返回的 `commands` 过滤菜单：Host 白名单是唯一事实源，新增指令
  先加 Host 再加客户端文案，避免两边目录漂移。
- 菜单门控必须按**右键目标**探测最近仓库（从目标向上找 `.git`/`.svn`，工作区根与
  外层 checkout 只作回退），不能用工作区根的 `git status` 代替；子目录独立仓库是
  真实场景，根不是仓库时根状态会直接报 `vcs:none`。
- 本机可能只装其中一个工具（当前 TortoiseGit 已装、TortoiseSVN 未装）；SVN 路径
  只能靠 host-smoke / render-smoke 覆盖，真机汇报要写明未签收项。

## GitHub 推送：DNS 落到不可用边缘 IP（2026-12-11）

**症状**：`git push origin main` 报 `Failed to connect to github.com port 443`
或 `RPC failed; curl 28 ... Connection was reset`。`ping github.com` 通（RTT ~57ms），
但 `Test-NetConnection github.com -Port 443` 为 `False`；`nslookup github.com`
显示解析到 `20.247.166.64`。同机用 `curl --resolve github.com:443:<其他官方 IP>`
访问 200，说明不是仓库、凭证或 GitHub 整体故障。

**原因**：本机 DNS 返回的 GitHub 边缘 IP 的 443 不可达。Git 默认走系统 DNS，
所以每次都连到同一个坏地址。

**处理**：单次推送时把 `github.com` 固定到可用边缘 IP，并显式指定 schannel：

```powershell
git -c http.sslBackend=schannel -c http.curloptResolve=github.com:443:140.82.113.3 push origin main
```

- `http.curloptResolve` 需要 Git 2.44+（本机 2.53.0.windows.1）。
- 本机全局 `http.sslBackend=openssl` 时，`http.curloptResolve` 会报
  `Unsupported SSL backend 'openssl'`；加 `-c http.sslBackend=schannel` 即可。
- 验证 IP：
  `curl -sS -I --max-time 8 --resolve github.com:443:140.82.113.3 https://github.com`。
- 可尝试的官方边缘 IP：`140.82.112.3` / `140.82.113.3` / `140.82.114.3` /
  `140.82.116.3`、`20.205.243.166`；不要写死到仓库配置或 hosts（会随网络变化）。
- 推送成功后用 `git status -sb` 确认 `main...origin/main` 且无 ahead/behind；
  不要以 `Everything up-to-date` 作为成功依据（失败时也可能打印）。
- **2026-12-12 复测**：DNS 改解析到 `57.155.223.240`（443 仍不通），旧的
  `140.82.113.3` / `20.205.243.166` 也不通；`api.github.com` 正常而
  `github.com` 的 443 重置，SSH 22/443 可握手但本机 key 未授权。逐 IP
  `curl --resolve` 探到可用边缘：`20.27.177.113`、`20.200.245.247`、
  `4.237.22.38`、`20.233.83.145`；用 `20.27.177.113` 推送成功
  （`643ce5f..2d66692`）。凭证由 Git Credential Manager 提供，无需交互。

## 第四栏宽度动画与槽位包装层（2026-12-11）

- **现象**：切会话或开关右栏时，第四栏面板边界瞬跳，轨道和拖柄却在 300ms 缓动。
- **根因**：`workspacebar` 的宽度是 JS 解算值（右栏先出价，第四栏只拿剩余），框架
  只过渡 `grid-template-columns`；第四栏面板是固定 px 盒子，不跟轨道，所以右栏
  track 一变，面板宽在同一帧跳到新值。
- **做法**：fork 在 `[data-animating]` 时给第四栏占用者根节点加
  `transition:width`（同 duration/easing），拖拽、右栏 fullscreen/instant、
  `prefers-reduced-motion` 下关闭。稳态宽度不变，只影响动画。
- **坑**：座位占用者外面有 `div[data-slot="workspacebar"]{display:contents}`，
  `.dsh4col-workspacebarCol > *` 选中的是这层空壳，规则静默不生效。选择器要写成
  `.dsh4col-workspacebarCol > [data-slot="workspacebar"] > *`。排查顺序：
  style 标签里有没有规则 → `getComputedStyle(panel).transitionProperty` 是否
  命中（`all 0s` = 没命中）→ 面板的祖先链。
- **已知残留**：面板内部 520px 阈值读的是座位 `props.width`（最终解算值），
  动画期间树/告警条会提前约 300ms 切换；要精确需按实测宽度或过渡结束再切。

## 名称搜索：宿主 `workspaceFiles.search` 有硬上限，空目录不可见（2026-12-11）

- **症状**：目录里明明有文件，按名称搜索却始终 0 命中；或命中数恰好停在 512；
  空目录/只含空子目录的目录永远搜不到。
- **根因**：名称搜索原样调用宿主 `workspaceFiles.search`。宿主默认
  `search.maxResults=512`（匹配上限）、`search.maxEntries=100000`（参与匹配的文件
  上限），超出只置 `truncated` / `incomplete`；插件当时只读 `truncated`，
  `incomplete` 被静默吞掉。宿主内部用 `rg --files`，只产文件，目录是从文件路径
  推导的祖先，因此空目录不可能出现。
- **做法**：名称搜索改为插件 Host 的流式 `GET /workspace-region/res/names`。
  可见文件仍由 ripgrep 列（ignore/hidden 语义与宿主一致）；目录用 BFS 遍历补齐，
  用 `--no-ignore --hidden` 的目录集合减去可见集合，剪掉“文件全部不可见”的子树，
  其余目录（含空目录）参与匹配。每 256 条 / 120ms 一帧，客户端只追加；无总量上限，
  客户端断开才终止。符号链接/目录联接不跟随，VCS 元数据始终排除。
- **验证**：host-smoke 600 命中多批 / 空目录 / 仅空子目录 / ignore 0-1 / hidden
  0-1；真机 UI 600 行、空目录 1 命中、两个开关翻转；证据 `tmp/evidence/name-search-*`。
- **边界**：`done.partial=true`（rg 退出码 2 或扫描被截断）目前只在协议里，UI 未
  提示；目录联接/符号链接指向的内容仍搜不到，与宿主搜索一致。

## CDP 真机验证：窗口不可见时 xterm 会“假空白”（2026-12-11）

- 现象：CDP 读 `.xterm-rows` 全为空白、xterm 内部 buffer 却有完整屏幕；组件 hook
  显示 `hostState.render` 有快照、`lastRevision` 已推进、`wroteScreen=true`。
- 根因：窗口被遮挡/最小化时 `document.visibilityState === "hidden"`，
  `requestAnimationFrame` 不跑，xterm 的 DOM renderer 只更新 buffer、不刷 DOM。
  数据链路完全正常，截图和 `innerText` 都会误报空白。
- 做法：真机验证前让 DSH 窗口可见且 `document.hasFocus()`；判断“终端是否工作”
  优先读 xterm 内部 buffer 或宿主 `view.state`，不要只看 `.xterm-rows`；
  证据截图必须在窗口前台时拍。

## 跨版本共用一个 profile 会剥掉新实例字段（2026-12-11）

- 现象：worktree 里新增的 terminal 实例在切到 main 版本启动后被清掉；再切回
  worktree 版本时实例消失。
- 根因：旧版 `normalizeTabs` 只保留文件字段（`key/type/path/name/...`），提交时
  把磁盘上的 `tabs` 重写一遍，terminal 行新增的 `sessionId/contentId` 被剥掉；
  新版归一化看到缺字段就丢弃该行。
- 做法：多个版本共用 `~/.dsh` 时，验证/切换前后重新 `install.ps1 -Dev` 并硬刷新
  （`Page.reload ignoreCache`）绕过客户端 bundle 缓存；实例模型新增必填字段时
  在归一化里对“老行”宽容（能修则修，不能修才丢）。

## 误删用户主目录与卷影副本恢复（2026-12-21 事故）

- **起因**：PowerShell 脚本把 `$home` 当临时目录变量用。`$HOME` 是只读自动变量，赋值
  静默失败不报错，后续 `Remove-Item $home -Recurse -Force` 直接作用到用户主目录，
  删除持续约 2 分钟才被人工终止；被删除进程持有句柄的目录只损失部分内容，其余整体消失。
- **规则**（已同步进全局 `~/.zcode/AGENTS.md`）：禁止用 PowerShell 自动变量名作自定义
  变量（`$HOME` / `$host` / `$args` / `$input` / `$error` / `$foreach` / `$switch` /
  `$Matches` / `$profile` 等），临时目录变量用 `$taskDir` 这类明确命名并在删除前回显
  绝对路径；递归删除只允许作用于任务自建的临时目录；主目录与仓内删除逐项经用户确认。
- **恢复**：Windows `Remove-Item` 不进回收站，卷影副本是唯一系统级来源。
  `vssadmin list shadows` 找最近副本；`\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy<N>\...`
  可被 PowerShell `Get-ChildItem` / `Copy-Item` 直接读（**robocopy 不认该路径，会挂起**）。
  恢复策略：只补缺失文件、不覆盖现有文件；目录联接（junction）单独用
  `New-Item -ItemType Junction` 重建，目标目录未恢复时先记录、全部恢复完再补一轮。
- **本机状态**：用户主目录按 2026-12-18 10:13 副本恢复；12-18 之后新增且被删的内容
  不可恢复（DSH 会话增量、`~/.zcode/AGENTS.md`、`~/.zcode/agents` 角色定义、
  `.zcode` 后续配置改动等）。全局 `AGENTS.md` 已按会话上下文重写并追加教训条款。
  后续任务若发现机器数据停在 12-18 时点，属本次事故结果，不是本仓缺陷。
- **守卫钩子**：已在本机配置全局 PreToolUse 守卫（`~/.zcode/cli/config.json` 的
  `hooks.events.PreToolUse` + `~/.zcode/hooks/guard-destructive.cjs`），两段式：
  Stage 1 规则初筛——Bash / node_repl 命令文本中「删除类动词 +（用户主目录 / 机器
  配置目录 / `$HOME` 类变量）」组合、`Write`/`Edit`/`NotebookEdit` 直接写配置目录、
  卷级破坏（`Format-Volume` / `Clear-Disk` / `diskpart`）、注册表删除（`reg delete` /
  删 `HKLM`/`HKU`/`HKCU` 键）、`git clean -x`，未命中零开销放行；命中后进 Stage 2
  AI 审查（`deepseek-flash`，从 `~/.zcode/v2/provider_config.json` 读 deepseek
  provider 的 baseUrl/apiKey，返回 `needsReview` → `allow`/`ask` 附原因；AI 不可用
  回退规则 ask；24h 缓存 + 审计日志 `~/.zcode/hooks/ai-review.log`；
  `ZCODE_GUARD_AI_OFF=1` 关闭 AI 审查）。ZCode 权限模式同步设为 `guarded`
  （内置危险命令暂停）。`SessionStart` 另有自检钩子（`guard-selfcheck.cjs`），守卫
  缺失/未启用时在会话启动时告警。配置文件钩子需 `hooks.enabled: true` 才会运行；
  不要移除或绕过该钩子。**测试钩子不要用 Git Bash 内联 JSON**（printf 会吃掉 `\\`，
  JSON 解析失败走 fail-open，假「放行」），要用真实进程 + spawn 喂 stdin。

## 已知边界

- 旧 `client.js` 与 `verify/render-smoke.mjs` 已于 2026-12-22 删除（L2 独立进程改造完成后）；独立 UI 的
  自动门禁改为 `standalone-ui-smoke.mjs`、`daemon-smoke.mjs`、`phase3-smoke.mjs`、`shell-ui-smoke.mjs`、
  `phase4-smoke.mjs`，真实浏览器项无 Chromium/IPv6 loopback 时 SKIP，真机容器/远程/Desktop 以隔离
  DSH 实例 + CDP 证据验收（见 `packages/dsh-workspace-extsidebar/docs/DESIGN-l2-standalone.md`）。
- 真机 UI 的 Electron 窗口自动化不在自动门禁内（宿主无稳定测试接口），但**每次改动的
  真机复验是强制项**，以 `tests/ACCEPTANCE.md` 清单 + 手动 / CDP 操作 +
  `tests/capture-screen.ps1` 取证代替。

## 2026-12-22 L2 独立进程：连接池、webview 桥与代理经验

- **同源连接池 6 连接陷阱**：每展开目录开一条长连接 NDJSON watch，在第 7 个目录时耗尽 Chromium
  对同源 HTTP/1.1 的 6 连接配额，后续 fetch（stat/save/搜索）全挂、界面像假死。改为每工作区
  单连接 `POST /workspace-region/daemon/watch {sessionId, paths}` 多路径流（帧带 `path`），并保留
  `root ""` 路径处理；新增测试必须覆盖多目录 + 根目录变更。
- **webview guest 不是 iframe**：Desktop `<webview>` guest 里 `window.parent === window`，
  `window.parent.postMessage` 不会到达宿主；宿主→guest 用 `webview.contentWindow.postMessage`，
  guest→宿主用 `console.log` 前缀消息由宿主监听 `webview` 的 `console-message`。这类桥必须带
  每租约随机 bridge id（HTML 沙箱预览等子内容也能 console.log，仅按前缀会可伪造），限制消息大小，
  避免 console 格式化改写 payload（`%` 编码为 JSON `\u0025`）。CSP `script-src 'self'` 会拦
  `contentWindow.eval`，CDP 验证要 attach 子 frame/executionContext 而不是 eval。
- **`dom-ready` 不是一次性的**：webview 每次导航都会触发 `dom-ready`；只挂监听而不加
  `urlRequested` 守卫会在回调里再次 `loadURL`，形成重载循环并最终 `ERR_ABORTED` 误触发回退。
  `loadURL` 的 Promise 拒绝需按 `ERR_ABORTED` 忽略，但首轮失败之外的可重试错误走回退。
- **回退容错**：webview 租约 API 属 Desktop 内部 preload 且对象冻结（不可 monkey-patch 测试），
  所有失败路径（acquire 拒绝、加载失败、异常 origin 导航、guest `render-process-gone`/`destroyed`、
  15s 未 ready）统一释放 lease、写 `diag.webviewFallback` 并切换回同 daemon 的跨源 iframe；真实
  Desktop 用 CDP `Page.crash` 触发 guest 崩溃验证回退。
- **远程 Web 同源代理**：Host 代理只转发白名单请求头，剥离 DSH cookie/Origin/Referer，从
  `Authorization: Bearer` 或同源 `wsr_token` cookie 翻译为 daemon bearer；代理路径必须保持
  `/workspace-region/daemon/proxy` 前缀（独立 UI 用 `currentScript.src` 推导 base path，全部资源
  相对/前缀化）。顶层独立窗口直开同样经代理 + `#access_token`，启动后 `history.replaceState` 清 hash。
- **验证用 DSH 远程模式**：用 `--trusted-host remote.test` + 浏览器 `--host-resolver-rules=MAP remote.test`
  指向本机回环，可在不碰真实网络的前提下验证非 loopback 页面的 proxy 策略；注意 DSH 连接围栏会
  拒绝未列入 trustedHosts 的非 loopback Host，先加 `--trusted-host` 否则请求只返回 `forbidden`。