# 会话笔记 / 待办

> 任务正文在 `notes/*.md`；本文件只做索引与未完成待办。与 MEMORY.md 的分工见 AGENTS.md。

## 任务线索引

- **notes/dsh-extsidebar.md** — 插件建仓与维护主线：2026-12-10 从邮件离线包建仓、改名 `dsh-workspace-extsidebar`、git 版本管理、本机 DSH 加载、测试验收环境；0.9.0 批次已改搜索/自动保存/SVN/快捷键/初始化容错；发布准备（CHANGELOG / RELEASE / 离线包白名单）已落；2026-12-11 布局入口合并为单开关 + 搜索出结果自动开树 + 文件树与内容分屏解耦 + 第四栏宽度随轨道缓动 + 名称搜索流式化（无总量上限/空目录）+ 搜索目录命中补高亮/滚动定位；2026-12-12 终端页内建真实终端（worktree `feat/terminal-b5`）；同日修复空文件进编辑态一直「正在读取文件…」（`TextViewer` 误把空 draft 当加载中，render-smoke 增 `empty-edit`）、紧凑模式目录链隐藏链尾子项/链行不能折叠（render-smoke 增 `compact-chain`）、终端关闭确认条不可见改为居中危险确认弹窗（render-smoke 增 `terminal-close`）、其余全部确认条（页签关闭/删除/批量删除/重新载入/Git 写操作）统一改为居中确认弹窗（render-smoke 增 `confirm-dialogs`）、中间分隔条转移式拖拽（fork 4col.3，含 0 位移守卫）；2026-12-15 宿主升级 DSH Desktop 0.2.2-rc.5 → 0.3.0-rc.2：fork 重基线 `0.3.0-rc.2.4col.1`（inertProps/拖拽守卫合流/sidebarOccupied/`dsh.layout.widths` 宽度持久化/主题样式观察器），主插件连接围栏双代兼容（0.3.0 移除 `requestRejection`，改 `isTrustedRequest`+webserver 集中围栏），门禁 6 步全过、真机 R1–R3/转移拖拽/终端 PTY/琥珀让位全过（证据 `tmp/evidence/host-upgrade-*`）；2026-12-15 让位态栏体不渲染状态面板（产品决策，conceded → null，render-smoke 增 `conceded-null`，真机 CDP 断言无 `[data-wsr-status]`、琥珀入口、双向无闪现，证据 `tmp/evidence/conceded-null/`）；当前焦点=按 `docs/RELEASE.md` 发 0.9.0（并入宿主适配）

## 待办

- [x] 2026-12-15 让位态栏体不渲染状态面板（产品决策）：conceded（打开但轨道 0 宽）时 `WorkspaceBarRoot` 返回 null，不再把「窗口宽度不足暂时让位」`RegionStatus` 渲染进 0 宽轨道；原因由底部开关（琥珀图标 + 悬浮提示）与设置页状态行承载。`broken` 仍走栏内 `RegionStatus`；`regionStatusReason` 删 conceded 分支与 `canShow` 参数。render-smoke 增 `conceded-null`（expected 34+2）；`run-all.ps1` 5 步全过；真机 CDP 断言让位态 DOM 无 `[data-wsr-status]`、入口琥珀 `rgb(245,158,11)` + 让位 tooltip、双向动画采样无闪现、恢复后 `canShow=true` 轨 600、`diag.errors` 无新增，证据 `tmp/evidence/conceded-null/`；无调试端口按原参数重启（见 `notes/dsh-extsidebar.md` 2026-12-15 让位段）

- [x] 2026-12-15 宿主升级 DSH Desktop 0.2.2-rc.5 → 0.3.0-rc.2 + 插件适配：官方滚动链接下载 `deepseek-harness-0.3.0-rc.2-win-x64.exe`（GitHub release 无资产），`/S /D=` 静默安装保留 `E:\work\dsh`，profile/junction 完好；fork 重基线 `0.3.0-rc.2.4col.1`（inertProps / 拖拽 0 位移守卫与上游合流 / `useSidebarOccupied` / `dsh.layout.widths` 宽度持久化（workspacebar 偏好仍归插件）/ 主题样式观察器；CSS 保持内联注入）；主插件连接围栏双代兼容（0.3.0 移除 `ctx.connection.requestRejection` → webserver 集中 authorize + `isTrustedRequest`；插件不声明 `connection.authentication` 子服务，旧宿主不受影响）；`verify-composition` 版本钉更新；host-smoke 增 0.3.0 围栏两项；DEVELOPMENT/README/ACCEPTANCE/CHANGELOG/MEMORY 同步。`run-all.ps1 -WithInstallTempProfile` 6 步全过；真机 R1–R3、转移拖拽守恒/边界/0 位移、`dsh.layout.widths` 恢复判别（696 vs 576）、终端 PTY `echo` 回显、琥珀让位全过，证据 `tmp/evidence/host-upgrade-*` + `dsh-20261215-025558.png`；收尾恢复测试前布局并按原参数重启（见 `notes/dsh-extsidebar.md` 2026-12-15 段）

- [x] 2026-12-14 12 项反馈批次：#1 关页签自动收拢空分屏（`compactPanes`）；#11 树页签永不进窗格且分屏+stacked 时全宽树不锁宽（`isTreeKey`+`panesVisible`+迁移）；#3 名称搜索 `Aa`/`.*` 行内开关与 Host `nameMatcher` 双端生效；#4 文件内查找 `Aa`/`.*` 开关+JSONL 查找；#5 文件内替换（编辑态）与工作区内容替换（`POST /workspace-region/fs/replace`+危险确认+跳过脏页签）；#7 `Ctrl+S` 立即保存保持编辑态与自动保存；#8 预览/编辑行号槽宽度统一（45.1px 精确对齐）；#9 编辑态头行查找按钮+自动聚焦 textarea；#10 6 齿齿轮图标；#2/#6 首页快绘+文本 LRU+`/res/read` 字节缓存+树工作区暂存/预取+持久化单次序列化/节流+延后首帧 git/VCS+终端 rAF 合帧；#12 `DESIGN-files-interaction.md` v13 交互梳理。`run-all.ps1` 5 步全过（render-smoke 34+31、host-smoke 全过），真机 12/12 全过（证据 `tmp/evidence/batch12-*`），已清理临时文件并无调试端口重启 DSH（见 `notes/dsh-extsidebar.md`）
- [x] 2026-12-12 中间分隔条转移式拖拽：右栏与第四栏同时打开且两栏已占满窗口时，中间手柄只写第四栏偏好、右栏不让，求解把增量夹回，手柄拖不动。fork 升 `0.2.2-rc.5.4col.3`：`transferRightSide()` 让工作区栏跟手、右栏吸收差值；新增 `setRightSidePair()` 单次提交两栏偏好（避免双倍 store/持久化）；右栏到 300 后工作区继续吃中心，工作区到 300 后手柄停住；无右栏时保持原来的中心列拖拽；`DragHandle` 增加移动标记，0 位移 `pointerup` 不再把让位后的可见宽度写回偏好。`node --check`、数学矩阵 3430 帧、`run-all.ps1 -WithInstallTempProfile` 6 步全过（静态 51、PII 55 文件 0 命中、渲染 34/34、宿主半冒烟、组合 6、隔离安装 20）；2560 宽真机转移/右栏 300/中心 400/最大宽度互换/工作区 300 停手/收起保持偏好/无右栏拖拽/重开压缩/点击不写偏好/收起恢复 300→600 缓动全过；1280 宽 R3 让位与恢复、无新错误。证据 `tmp/evidence/drag-transfer-*` 与 `drag-transfer-probe.json` / `drag-transfer-r3.json`（见 `notes/dsh-extsidebar.md`）
- [x] 2026-12-12 全部确认条改居中弹窗：新增通用 `ConfirmDialog`（遮罩 + 居中卡片、危险色/警告图标、取消默认聚焦、`Esc`/遮罩取消、忙碌不可关闭），转换页签关闭（单个/其他/右侧/全部）、单个删除、批量删除、预览重新载入、Git 丢弃/提交/拉取/推送共 7 处；终端关闭复用同一组件；移除全部旧确认条样式。顺带修复单个删除与 Git 丢弃文案 `{name}` 占位符未替换。render-smoke 增 `confirm-dialogs`；`run-all.ps1` 5 步全过；真机六类弹窗全过（证据 `tmp/evidence/confirm-dialog-*.png`），探针文件已清理、自动保存已恢复（见 `notes/dsh-extsidebar.md`）
- [x] 2026-12-12 终端页签「无法关闭」：实为关闭确认条贴在第四栏底部不可见。真机实测所有关闭路径都能正常终止进程；改为居中危险确认弹窗（警告图标 + 危险色边框，取消默认聚焦，`Esc`/点遮罩取消，多实例显示终止数量），所有关闭入口共用。render-smoke 增 `terminal-close`；`run-all.ps1` 5 步全过；真机单实例/取消/`Esc`/遮罩/关闭全部全过，证据 `tmp/evidence/terminal-close-dialog-{open,multi,closed}.png`（见 `notes/dsh-extsidebar.md`）
- [x] 2026-12-12 紧凑模式目录链隐藏链尾子项：`compactRows` 折叠链时把整棵子树跳过，链尾目录里新建的文件在树上不可见，链行也只展开不折叠。重写为递归折叠（链行 `open` 取尾段、尾段子项保留并重基准一层、`truncated` 不折叠），`toggleDir` 链行整体开合（关尾段留前段，一键恢复），创建行落到链行下一层。render-smoke 增 `compact-chain`（HEAD 旧 client 会 FAIL）。`run-all.ps1` 5 步全过；真机链行展开/收起/新建文件可见全过，证据 `tmp/evidence/compact-chain-{expanded,collapsed}.png`（见 `notes/dsh-extsidebar.md`）
- [x] 2026-12-12 空文件进入编辑态一直「正在读取文件…」：`TextViewer` 编辑分支用 `phase === "loading" || draft === ""` 判加载，新建文件 0 字节导致 `draft` 永远是 `""`；改为只按 `phase !== "ready"` 判。render-smoke 增 `empty-edit` 回归（旧门换回会 FAIL）。`run-all.ps1` 5 步全过、渲染冒烟 34/34；真机新建空文件→编辑→输入→自动保存→Ctrl+S 预览全过，证据 `tmp/evidence/empty-file-edit-{fixed,typing,saved}.png`（见 `notes/dsh-extsidebar.md`）
- [x] 2026-12-11 搜索目录命中真机补验：代码已补「展开祖先 → 高亮目标行 → 只滚树容器」，`node --check` / `check-static` / `check-pii` / `render-smoke 33/33` 通过；**2026-12-12 本轮验收已补做**：`empty-dir` 搜索结果点击后搜索清空、200ms 内 `data-revealed=true`（目标在首屏，`scrollTop=0`）

- [x] 2026-12-12 真机 UI 验收：按 `tests/ACCEPTANCE.md` 执行 U1–U5 / F1–F10、F13 / G1–G4 / R1–R3 / T1–T4 / S1–S4、S6–S10 及名称搜索四项新行为。通过 U1/U2/U4/U5、F1–F10、F13（工作区文件）、G2–G4、R1–R3、T1、T3/T4、S1–S4、S6–S10；名称搜索 600 命中/空目录/ignore/hidden 全过。**发现 4 个待处理项（见下）**；证据 `tmp/evidence/ACCEPTANCE-2026-12-12.md` 与 `U*/F*/S*/R*` 截图
- [ ] 2026-12-12 真机验收问题：左栏收起是 0px 而非 56px 铁轨，插件 footer 入口不可见（U3，fork/上游行为）
- [ ] 2026-12-12 真机验收问题：T2 重启后树展开状态未恢复（只加载根层；`tabs.tree` 未持久化展开路径）
- [ ] 2026-12-12 真机验收问题：无提交 Git 仓库分支名显示 `No`（`## No commits yet on master` 被 `parseStatus` 取首词）
- [ ] 2026-12-12 真机验收问题：完整路径打开的外部页签编辑后自动保存失败（`path is required`）；工作区相对路径页签正常

- [x] 2026-12-11 名称搜索取消总量上限 + 空目录：名称搜索从宿主 `workspaceFiles.search`（512 条 / 100000 文件上限、无空目录）改为插件 Host 流式 `GET /workspace-region/res/names`。ripgrep 列可见文件，BFS 补目录（含空目录），每 256 条 / 120ms 一帧追加，无总量上限；ignore/hidden 开关语义不变。host-smoke 新增 5 项、render-smoke `name-run` 通过；真机 600 命中 / 空目录 / ignore 0→1 / hidden 0→1，证据 `tmp/evidence/name-search-*`（见 `notes/dsh-extsidebar.md`）
- [x] 2026-12-11 第四栏终端页（B5 内建终端）：worktree `feat/terminal-b5`（基线 `b73f305`）中接入宿主 `webTerminals` + vendor xterm 6.0.0；多实例、输入、resize、关闭确认、刷新重连、空态接入未持有终端；Host chunk 路由加 xterm 白名单与 CSS 类型。render-smoke 34/34、run-all 5 步全过；真机验证新建/输入/双实例/切类型/整页刷新重连/关闭全部/宿主重启缺终端，证据 `tmp/evidence/terminal-*`（见 `notes/dsh-extsidebar.md`）。遗留：跨会话聚合列表、跨版本共用 profile 会剥掉 terminal 字段、HMR 二次挂载偶发空白

- [x] 2026-12-11 第四栏宽度随轨道缓动：会话切换 / 手动开关右栏时，第四栏面板不再瞬间跳到新解算宽度。fork 在 `[data-animating]` 时给 workspace 座位占用者根节点加 `width` 过渡（需穿透 `[data-slot="workspacebar"]` 的 `display:contents` 包装层），拖拽 / 右栏 fullscreen / instant / reduced-motion 关闭。全量门禁 6 步 + render-smoke 33/33；真机 CDP 采样 300→600 与 600→300 面板宽与列宽逐帧一致，拖拽无过渡、reduced-motion 瞬时；证据 `tmp/evidence/anim-*`。遗留：面板内部 520px 阈值读最终解算宽度，动画期间树/告警条约提前 300ms 切换（见 `notes/dsh-extsidebar.md`）
- [x] 2026-12-11 文件树显隐与内容分屏解耦：`withPanes` / 归一化不再把分屏强制成 `side`，`showSide` 只看树开关；工具栏开关只切树、保留窗格；搜索自动开树但不清分屏。render-smoke 33/33（新增「树隐藏时的分屏」），真机 CDP 验证拖拽后 `layout=stacked`、树保持隐藏且 2 窗格，开关两次仍 2 窗格，证据 `tmp/evidence/tree-split-decouple-*`（见 `notes/dsh-extsidebar.md`）
- [x] 2026-12-11 Tortoise 子目录独立仓库识别：新增 `/workspace-region/vcs/repo`，从右键目标向上找最近 `.git`/`.svn`（工作区根/外层 checkout 回退）；树行与文件页签按目标仓库类型显示/置灰工具入口，根不是仓库也能识别子目录仓库。host-smoke 嵌套 git/SVN、render-smoke `tortoise-nested`、真机嵌套 SVN 页签均通过，证据 `tmp/evidence/tortoise-nested-*`
- [x] 2026-12-11 布局入口单开关 + 搜索自动开树：删除布局菜单（关闭分屏/并排两项），改为一个带按下态（主题蓝）的开关，关闭时保留当前页签；文件页签下开启露出树、树页签下开启露出空白内容区；树关闭时用户搜索出结果自动切并排（无命中/完整路径/列宽 <520px 不触发）。顺带修复搜索计数读旧 `treeSource.search*` 导致从不显示。真机 CDP 复验 PASS，证据 `tmp/evidence/layout-switch-*`（见 `notes/dsh-extsidebar.md`）
- [x] 2026-12-11 TortoiseSVN / TortoiseGit 右键指令树：Host 新增 `/workspace-region/vcs/{tools,launch}`（注册表 + Program Files 探测、命令白名单、工作区包含性检查）；文件树 / 文件页签右键出现 `TortoiseSVN ▸` / `TortoiseGit ▸` 递归子菜单；设置页可逐条隐藏指令。真机验证 TortoiseGit 提交/日志对话框（TortoiseSVN 本机未装，Host/渲染测试覆盖）
- [x] 2026-12-11 拖页签创建分屏修复：未分屏时 `panes` 为 `[null]` 导致拖入只替换内容；现以 `active.file` 为保留窗格拆分，并支持左侧 30% 落点把新窗格放左。真机复验又发现 `resolveDrop` 的 `startsWith("file:")` 守卫误杀所有 `file:` 页签 key，已改为只拒绝 `file://` URI。`render-smoke` 增 3b/3c/3d 回归（3d 用真实 key），真机右/左落点与恢复取证见 `tmp/evidence/drag-split-*`（见 `notes/dsh-extsidebar.md`）
- [x] 2026-12-11 #300 报告定位：现场页面启动于 2026-12-10 19:31（早于 #310 修复提交），状态行 `rev=0.7.7`；钩子顺序已由 34d40d5 修复。本次另修 `RegionBoundary` 错误锁死（`canShow` 翻转时清错并重置重试预算），渲染冒烟新增 concession / boundary 两项回归
- [x] 2026-12-11 真机复验 #300 让位恢复（已授权直接重启 DSH）：调试端口实例中 `rev=0.9.0`，让位（280/424/576/0）→ 收起第三栏 → 第四栏 600 宽正文出现，两次翻转 `diag.errors=[]`；收尾去掉调试端口、按原参数重启。证据 `tmp/evidence/react300-*`。规范已写入 `AGENTS.md` §6
- [x] 0.9.0 真机复验（2026-12-10 晚）：内容搜索/高亮、完整路径开页签、自动保存、两处快捷键、折叠重开与启动日志 —— 均通过；过程中修复 4 个真实缺陷（内容搜索 `req.on`、React #310、`diag.rev`、预览 Ctrl+F）。**SVN 未验**：本机无 `svn` CLI，现有工作区不是 SVN 工作副本
- [x] 2026-12-11 文件内查找栏位置统一：编辑态原先在文本框下方，现与代码预览 / Markdown 预览一致固定在内容区顶部；Markdown `Find → Edit` 不再残留第二条文档查找栏。真机断言四条路径（代码预览/编辑、Markdown 预览/编辑）并留证 `tmp/evidence/findbar-*`（见 `notes/dsh-extsidebar.md`）
- [x] 2026-12-11 查找内核去重：抽 `useTextFinder` 供编辑器与代码预览共用（匹配 / 计数 / 导航 / 快捷键订阅，reveal 由调用方注入），Markdown 保留 DOM 查找器；工具栏切换与关闭语义保持不变。真机复验预览/编辑选中与滚动、Markdown 两条路径，证据 `tmp/evidence/find-refactor-*`
- [ ] 真机 UI 剩余项补签（已验 U1/U2/U3/F1/F4/G1/T1/T2、内容搜索、路径开页签、文件内查找、自动保存、快捷键；证据 tmp/evidence/）：U4/U5、F2/F3/F5–F13、G2–G4、T3–T5、R1–R5
- [x] 确认 GitHub 远程与推送：`origin` 已配置（公开仓库），main 与 v0.7.7–v0.8.1 已推送
- [ ] 按 `docs/RELEASE.md` 发 0.9.0：CHANGELOG 定版 → tag `v0.9.0` → 干净 worktree 构建离线包 → GitHub Release 附 zip（不发布 npm）
- [ ] 视需要为 ZCode 会话设置定时任务：DSH 升级后提醒重跑验收

## 备注

- 上游离线包原件与 SHA256 清单存 `tmp/`（不入库）；`docs/MANIFEST.original.json` 为建仓存档。
- 宿主 DSH 升级后三类检查必须全过：`run-all.ps1 -WithInstallTempProfile` + ACCEPTANCE.md 真机表 + fork 重基线评估。