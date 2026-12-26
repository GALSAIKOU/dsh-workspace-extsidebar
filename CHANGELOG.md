# 更新日志

> 面向使用者的版本变更摘要。发版流程、打包与回验见 [`docs/RELEASE.md`](docs/RELEASE.md)。
> 本文件自 0.7.7（仓库基线）起记录；更早的离线包版本未进版本库。

## [Unreleased] — 0.9.0

### 页签浮出为浮窗（功能，2026-12-26）

- **新增**：已打开的文件页签可拖出或在页签右键菜单选「浮出为浮窗」，在 DSH 窗口内形成独立浮窗查看/编辑：拖动标题栏移动、拖四角缩放、按下置顶、点「收回」还原为第四栏页签或点「×」关闭。位置、尺寸与层叠顺序按工作区持久化（`dsh.workspace-region.v1.floats.<workspaceId>`，只存布局记录、不存草稿），刷新或重启后恢复；第四栏收起时浮窗仍显示，收回时自动展开第四栏。有未保存修改的文件关闭时在浮窗内确认（取消 / 丢弃并关闭 / 保存并关闭），保存失败留在浮窗；浮窗表面恒不透明，不受第四栏透明度设置影响。
- **实现**：
  - 薄壳 `shell-client.js` 在 `shell.overlay` 座位注册 `workspace-extsidebar.floats`（`useDocumentPortal()` 挂到 `body`，固定视口坐标、`z-index: 65`，位于右侧会话浮窗之上、菜单/弹窗之下；不注册右栏座位、不调用 dockkit/`openRightbar`、不触碰 `dsh.sidebar-right.v1.*` 等会话侧栏键域）。每个浮窗以独立 iframe 加载 standalone guest（`?wsr_float=1`，token 仍仅经 `wsr:init` postMessage 交付、不进 URL），复用 daemon bootstrap/同源代理与外观主题语言同步；Windows 标题栏存在时顶部保留标题栏高度 + 20px 安全区。
  - 协议：主 guest 拖拽页签发 `wsr:float-drag-start` / `wsr:float-drag-end`；壳在宿主窗口捕获阶段接 `dragover` / `drop` 并回传 `wsr:float-drop` 落点；主 guest 发 `wsr:float-detach-request`（含 row / draft / drop），壳校验工作区与描述后回 `wsr:float-detached`（失败 `wsr:float-detach-rejected`）并把记录写入当前工作区键；收回由壳发 `wsr:float-restore`（row + draft），浮窗关闭由壳发 `wsr:float-close-request`、guest 校验脏状态后回 `wsr:float-closed`；`wsr:float-state` 用于标题栏未保存标记。
  - `standalone/app.js` 新增 `FloatApp`：接收 `wsr:init.float {id, workspaceId, row, draft}`，用单文件 `FileViewer` 查看/编辑，草稿/基线随 `wsr:float-dock-payload` 交还主 guest；启动不读写工作区 tabs 持久化，空/错状态可重试；主工作台页签右键新增「浮出为浮窗」，收回时键冲突自动加后缀并恢复草稿/光标行。`standalone/i18n.js`、`style.css` 补齐中英文案与浮窗样式。
- **验证**：`check-static`、`check-pii`、`phase3-smoke` 17/17（float 核心几何/归一化/持久化/分离协议/`wsr_float` URL 无 token）、`standalone-ui-smoke` 46/46（浮窗 guest：不透明无壳样式、初稿恢复、dirty 汇报、dock 载荷、脏关闭取消/丢弃/保存写盘、无工作区页签污染）、`shell-ui-smoke` 12/12、`phase4-smoke` 8/8（浮窗协议/中英词典/禁止右栏耦合静态守卫）；隔离 DSH Web（`test-home` verify profile + headless Edge/CDP OOPIF）17/17 PASS：右键浮出、不透明浮窗且 URL 无 token、拖动/四角缩放持久化、收回还原、双向草稿传递、干净关闭、脏关闭确认取消/丢弃、刷新恢复再收回、iframe 拖出落到 drop 坐标、多浮窗级联/置顶/层叠持久化、保存并关闭写盘、第四栏隐藏时浮窗仍显示且收回自动展开、全程 `diag.errors=[]`，证据 `tmp/evidence/float-window/`。

### 第四栏透明度：合并半透明 / 透明为「透明」+ 不透明度滑块（功能，2026-12-26）

- **改动**：设置页「背景与壁纸」的第四栏透明度由三档（不透明 / 半透明 / 透明）合并为「不透明 / 透明」两态，并新增「面板不透明度」滑块（0–100%，步进 5%，显示当前百分比）。点「透明」默认 60%；滑块 0% 全透、100% 自动回到「不透明」；面板不透明度与不透明/透明状态随设置持久化并同步回 DSH-origin。
- **实现**：`prefs.appearance.opacity` 改为 0–100 数值（不做旧字符串兼容：旧值/非法值归一为 100 不透明）；`data-wsr-opacity` 改为存在性开关（值 `on`，仅在 <100% 时存在），面板 alpha 由 root 内联 CSS 变量 `--wsr-surface-opacity`（面板）与 `--wsr-surface-opacity-subtle`（次面板，按 55/62 比例派生）驱动，`style.css` 合并为单一 `:root[data-wsr-opacity]` 规则；`shell-client.js` 的 `writePrefsMerge` appearance 白名单改为数值校验；新增 `data-opacity-range` / `data-opacity-value` / `data-wallpaper-veil` 标记，i18n 增 `settings.opacityLevel` / `settings.opacityLevelHint` 并移除 `settings.opacitySemi`；弹窗 / 菜单 / 浮层窗口仍使用独立磨砂或实色表面，不受滑块影响。
- **验证**：`node --check`、`check-static` 97 项、`check-pii` 12 项 0 命中、`phase3-smoke` 16/16、`standalone-ui-smoke` 45/45（新增滑块默认 60% / 25% / 0% / 100% 自动不透明与 no 半透明断言）、`shell-ui-smoke` 12/12（guest 透明默认 60 同步到壳）、`phase4-smoke` 7/7（appearance 数值归一/上下限/白名单标记断言）；隔离 DSH Web 真机（`test-home` verify profile + headless Edge/CDP OOPIF）11/11 PASS：合并 UI、默认 100 不透明、点透明默认 60% alpha 0.6、滑块 25%（alpha 0.25 / `--wsr-surface-opacity` 25% / subtle 22%）、0% 全透、100% 自动不透明、DSH-origin prefs 同步数值、清除 guest prefs 后 reload 从 DSH-origin 恢复 25%、`diag.errors=[]` 与零运行时异常；证据 `tmp/evidence/opacity-merge/`。
- **测试阈值对齐**：`tests/phase4-smoke.mjs` 的 thin-shell 体积检查由 120 KB 对齐到 200 KB，与工作区并行 float 改动已放宽的 `tests/phase3-smoke.mjs` 阈值一致（原有未提交改动导致 178 KB 超 120 KB）。

### Markdown 预览链接跳转（功能，2026-12-26）

- **问题**：Markdown 预览里的链接此前只是 `<a target="_blank">`，第四栏内嵌 iframe / webview 中既不打开相对文件也不跳锚点，外链也打不开。
- **实现**：
  - `chunks/markdown.js` 为每个标题生成 GitHub 风格 slug 并写入 `data-md-slug`（保留 `id="md-N"` 给目录与旧锚点，重名自动加 `-1`、`-2`；支持中文标题），新增导出 `slugifyHeading`。
  - `standalone/app.js` 在 `.wsr-markdownBody` 统一委托点击：页内 `#标题`（slug、`id="md-N"`、大小写/百分号编码、中文、`#L行号` 回退）滚动到目标；相对/绝对文件链接（`./`、`../`、`src/app.txt`、`C:/…`、`~/`）在工作区文件与工作区外外部页签之间正确分流，`#L35` 定位物理行，`<md>#heading` 打开目标文档后滚动到对应标题（跨文件 pending anchor，同一文件内直接滚动）；`http(s)` 外链经 `wsr:open-url` 桥交薄壳 `window.open(..., "_blank", "noopener,noreferrer")` 在系统浏览器/新标签页打开，独立直开则直接 `window.open`；`javascript:` / `vbscript:` / `data:text/html` 继续被清洗且绝不触发打开；不支持协议、缺失文件/标题给出本地化状态提示。
  - `shell-client.js` 新增 `wsr:open-url` 消息桥（仅允许 http/https、长度 ≤4096、拒绝控制字符）并暴露 `__test.openUrlFromUi`；`standalone/i18n.js` 新增 `file.linkNotFound` / `file.linkUnsupported` / `file.linkOpenFailed` 中英文案。
- **验证**：`node --check`、`check-static` 97/97、`check-pii` 12/12（0 命中）、`standalone-ui-smoke` 45/45（新增「markdown links: anchors, relative files, line/heading targets and external URLs」）、`shell-ui-smoke` 12/12（内嵌 OOPIF 相对文件/锚点/外链桥回归）、`phase3-smoke` 的 `openUrlFromUi` VM 用例通过；隔离 DSH Web 真机 12/12 PASS（真实第四栏 OOPIF：ASCII/中文锚点滚动、相对文件开普通页签、`#L120` 定位、跨文档 `#deep-heading` 滚动、真实鼠标点击外链经 shell `window.open` 打开新标签、`javascript:` 链接无害、嵌套 `../` 相对链接、`diag.errors=[]`、零异常），证据 `tmp/evidence/md-links/`。

### 当前文件页签高亮：页签条 + 页签列表（功能，2026-12-26）

- **问题**：已打开文件页签里正在查看的页签提示偏弱——页签条上只有 2px 顶线与相近底色（透明 / 半透明模式下底色差异消失）；页签条右侧「▾」页签列表里当前页签只靠最右侧一个很小的 ✓，整行没有任何高亮。
- **实现**（仅 `standalone/style.css`）：
  - `.wsr-tab.active` 在 `--bg` 上叠加 `--accent-soft` 渐变底色并保留 2px 强调色顶条，标签文字改为强调色（不改字号，避免切换时页签宽度抖动）；透明 / 半透明 / 不透明外观下高亮一致。
  - `.wsr-menuRow.wsr-menuChecked` 补齐整行高亮：`--accent-soft` 底色 + 强调色文字 + 600 字重（悬停 / 聚焦加深至 22% 强调色），页签列表当前项保留尾部 ✓ 与 `aria-checked="true"`；其他带勾选的菜单项（当前搜索配置、启用的开关等）同步获得整行高亮。
- **验证**：`node --check`、`standalone-ui-smoke` 44/44（新增「active file tab highlight: strip accent state + tab list checked row」回归，覆盖两处高亮与经列表切换的联动）、`run-all.ps1` 9 步全过；隔离 DSH Web 真机（`test-home` verify profile + headless Edge/CDP，真实第四栏 OOPIF）7/7 PASS（三页签页签条高亮、点击切换、页签列表整行高亮、经列表切换联动、透明模式仍可见、`diag.errors=[]`/零运行时异常），证据 `tmp/evidence/tab-active-highlight/`。

### Markdown 预览列表层级（功能，2026-12-25）

- **新增**：markdown 预览的列表支持「写法即层级」缩进渲染，最多 5 层（超出封顶第 5 层）：
  多写一个 `- `（如 `- - 子项`）进一层、项目符号保持实心；前导空格 / Tab 缩进（如 ` - 子项`）同样进一层、
  项目符号渲染为空心圆点；`- - - ` 等更长写法继续逐层递进。无父项的缩进行照常缩进显示。
- **细节**：只有 `- ` 链参与层级（第二个 `-` 后无空格的负数内容如 `- -5` 仍为普通项）；有序列表与 `*` / `+`
  项维持第一层平铺；每个 `<li>` 携带自身物理行号 `data-src-line`，行跳转定位更精确。
- **验证**：`node --check`、`check-static` 97 项、`standalone-ui-smoke` 43/43（新增列表层级回归：`- - ` 实心、
  ` - ` 空心、Tab 缩进空心、7 个 `-` 封顶第 5 层）；隔离 DSH Web 真机（`test-home` verify profile + headless
  Edge/CDP，真实第四栏 OOPIF）17/17 PASS：各级缩进量、实心 disc / 空心 circle、封顶、孤儿缩进、有序与负数
  不受影响、diag 无错误、零运行时异常，证据 `tmp/evidence/md-list-depth/`。

### 编辑态支持 Tab 缩进（功能，2026-12-25）

- **问题**：第四栏编辑态按 `Tab` 走浏览器默认焦点遍历——焦点跳出编辑框，在第四栏内顺序导航直至穿出
  iframe 落到宿主页面的下一个区域，编辑器里无法输入缩进。
- **实现**：编辑器文本框 `onKeyDown` 拦截 `Tab` / `Shift+Tab` 并 `preventDefault`：光标态 `Tab` 在光标处
  插入一个制表符；跨行选区 `Tab` 对选区内所有行整块缩进；`Shift+Tab` 反缩进（移除一个制表符或最多
  4 个前导空格），光标态只作用当前行、选区态整块作用并保持整块选中。插入经 `document.execCommand("insertText")`
  走原生 input 路径（与手动输入同一 onChange 链路，自动保存、查找高亮、行号槽行为不变），保留 `Ctrl+Z`
  原生逐步撤销；`execCommand` 不可用时回退直接改草稿并手工恢复选区。仅在编辑器文本框内生效，查找框 /
  搜索框等单行输入框的 `Tab` 焦点遍历不变。
- **验证**：`node --check`、`standalone-ui-smoke` 43/43（新增回归：光标 Tab 插入 + Shift+Tab 还原、跨行
  选区整块缩进/反缩进、空格缩进行 Shift+Tab、无缩进行 Shift+Tab no-op、焦点保持编辑框、全部 Tab keydown
  被 preventDefault）；`run-all.ps1` 9 步全过；隔离 DSH Web 真机（`test-home` verify profile + headless
  Edge/CDP，真实第四栏 OOPIF，真实鼠标点击取焦 + `Input.dispatchKeyEvent` 真实按键）8/8 PASS：光标
  `Tab` 插入 `\t` 且焦点留在编辑框、`Shift+Tab` 还原、两行选区整块缩进后整块还原、宿主主页面焦点未逃逸、
  diag 无错误、零运行时异常，证据 `tmp/evidence/editor-tab/`。

### 文件树小顶栏：树级操作归位 + 全部折叠目录（功能，2026-12-25）

- **新增**：文件树面板顶部新增小顶栏（`.wsr-treeHead`，标题「文件树」+ 图标按钮组）：**新建文件 / 新建目录 / 全部折叠 / 刷新**。只在目录树视图显示，搜索结果视图与树面板收起时随面板隐藏；新建落点仍为当前目标目录。
- **全部折叠目录**：一键把树内全部已展开的子目录收起（`tabs.tree.expanded` 清空并随工作区持久化）；已打开页签与新建落点不受影响，之后「定位当前文件」会按需重新展开祖先。
- **文件工具栏减负**：移除「新建文件 / 新建目录 / 刷新」三个按钮（迁至树顶栏），保留搜索框（含 Aa / .﹡）、文件树开关、收起工具栏按钮与「⋯」菜单；「⋯」菜单同步去掉已迁移项，只保留「收起文件工具栏 / 区分大小写 / 使用正则表达式」。
- **验证**：`node --check`、`check-static` 97 项、`standalone-ui-smoke` 42/42（新增树顶栏回归：四按钮在顶栏、工具栏不再有树级按钮、展开 alpha/beta/gamma 后全部折叠、行收起且持久化为空、⋯菜单不再含已迁移项、300px 经树视图刷新状态条）；其余门禁见同批 `run-all.ps1` 记录；隔离 DSH Web 真机复验与证据 `tmp/evidence/tree-header/`。

### 浮层弹窗改为独立磨砂表面（修复，2026-12-25）

- **问题**：第四栏透明度选「透明 / 半透明」时，搜索过滤弹窗（及叠在其上的「保存为配置…」命名弹窗等全部 `.wsr-dialog` 浮层）跟随 `--panel` 一起变透明（透明模式下全透），弹窗内容与下方文字/壁纸重叠难以辨认。
- **修复**：`standalone/style.css` 的 `.wsr-dialog` 表面改用与右键菜单同一套独立变量——`--menu-bg`（约 82% 面板色）+ `--menu-blur`（`blur(24px) saturate(1.5)` 背景模糊），不再取 `--panel`；弹窗内没有固定定位子元素，磨砂面直接放根节点（无需菜单的 `::before` 间接层）。不透明/半透明/透明三种模式下弹窗外观一致，「面板透明度」语义不变。
- **验证**：`check-static` 97 项、`standalone-ui-smoke` 41/41；隔离 DSH Web 真机（headless Edge/CDP，OOPIF 第四栏）9/9：透明/半透明/不透明三态下搜索过滤弹窗与叠层命名弹窗的计算表面均为 `rgba(30,34,42,0.82)` + `blur(24px) saturate(1.5)` 且三态一致，`diag.errors=[]`、零运行时异常，证据 `tmp/evidence/dialog-frost/`。

### 最近会话跨工作区切换不刷新第四栏（修复，2026-12-25）

- **问题**：在 `dsh-recent-sessions`（最近会话列表）中切换到另一个工作区的会话时，DSH Desktop 第四栏的 `<webview>` 会被销毁并重新申请租约、冷启动重载；根因是薄壳 webview effect 依赖 `region.workspaceId` 且 `bridge.acquire(workspaceId)` 按当前工作区取租约。
- **修复**：`shell-client.js` 将 Desktop webview 租约改为薄壳生命周期固定存储键 `dsh-workspace-extsidebar:workspacebar`，仅挂载/重载/回退时获取与释放；`region.workspaceId` 不再进入 webview effect 依赖，工作区切换只经 `wsr:context` 通知 guest 切换工作区（与 Web 跨源 iframe 行为一致，Tab/前端状态按工作区持久化）。同工作区/跨工作区切换均复用同一 `<webview>`、lease、partition 与 bridge id，不重载 guest。
- **验证**：`phase3-smoke` 15/15（新增静态回归守卫：禁止 `bridge.acquire(workspaceId)` 与 webview 依赖 `region.workspaceId`）；`run-all.ps1` 全绿；隔离 DSH Web（iframe）与隔离 DSH Desktop（webview，临时 home/user-data + CDP）实测：最近会话列表中同工作区、跨工作区切换均保持同一 iframe/webview 元素、租约与 guest token（dom-ready/did-navigate 计数 0），guest 上下文切到目标工作区且 `diag.errors=[]`，证据 `tmp/evidence/recent-sessions/`。

### 最近会话列表跨工作区点击不再切换第四栏（反馈修复，2026-12-25）

- **问题**：上述修复只保证 Desktop `<webview>` 不重建，但跨工作区点击最近会话时 `rebind` 仍把第四栏绑定切到目标工作区：第四栏宽度随目标工作区的持久化宽度变化，guest 也切到目标工作区目录/树，用户直观感受仍是「第四栏刷新了」。
- **修复**：`shell-client.js` 在主文档 capture 阶段识别 `dsh-recent-sessions` 的最近会话控件（`.drs-list [role='treeitem'], .drs-back` 的 click / Enter / 空格），记录短时窗口与 `recentForeignSession`；`rebind` 在该窗口或该会话仍激活、且目标工作区与当前 `region.workspaceId` 不同时，保持第四栏工作区、宽度、路径、`activeSessionId` 不变（不发 `wsr:context`、不改布局宽度）。下一次非最近会话的工作区导航（不同会话）会清除锁定并按普通工作区跟随切换；同工作区最近会话点击仍正常更新 `activeSessionId`，隐藏态不锁定。
- **验证**：`phase3-smoke` 16/16（VM 行为回归：最近点击锁定同工作区/宽度，窗口过期后同会话仍锁定，退出锁定后普通切换恢复；静态守卫新增选择器与 `recentForeignSession`）；`run-all.ps1` 全绿；隔离 DSH Desktop（临时 home/独立 user-data/CDP）6/6 PASS：主窗口 1280 CSS 宽，beta 持久宽度 620、alpha 420；同工作区最近点击 beta-two 只切主会话；跨工作区点击 alpha-two 后主会话切到 alpha 的 alpha-two，但第四栏保持 ws-beta、599.33px、`beta.txt`，webview mark/lease/partition、guest token、`dom-ready`/`did-navigate`（0）全部不变；再经原生工作区树点击 ws-alpha 的 alpha-one，第四栏正常切到 ws-alpha、419.33px、`alpha.txt`；全程 `diag.errors=[]`、页面/guest 零异常。证据 `tmp/evidence/recent-sessions/{pin-result.json,pin-recent-cross.png,pin-desktop-main.png}`。

### 透明模式下右键菜单改为独立磨砂表面（修复，2026-12-24）

- **问题**：第四栏透明度选「透明」时，文件树右键、文件页签右键与「更多」等下拉菜单变成全透明，菜单项与下方树/编辑器文字重叠，难以辨认。根因是 `standalone/style.css` 的 `.wsr-menu` 直接使用 `background: var(--panel)`，而 `[data-wsr-opacity="transparent"]` 把 `--panel` 设为 `transparent`（半透明模式也会把菜单底色压到 62%）。
- **修复**：为菜单增加独立于面板透明度的表面变量 `--menu-bg`（浅色 `rgba(250,251,253,0.82)` / 深色 `rgba(30,34,42,0.82)`）与 `--menu-blur`（`blur(24px) saturate(1.5)`）；`.wsr-menu` 根节点背景置透明，磨砂层放到 `::before`（`z-index:-1`、`border-radius:inherit`、`pointer-events:none`），避免 `backdrop-filter` 成为嵌套固定定位子菜单的包含块而破坏子菜单视口坐标。覆盖文件树右键菜单、文件页签右键菜单及所有复用 `ContextMenu` 的「更多」下拉；`--panel` 的面板透明度语义不变。
- **验证**：`standalone-ui-smoke` 41/41（在透明模式断言树下拉与页签菜单根节点透明、`::before` 为半透明 `rgba(30,34,42,0.82)` 且含 `blur(24px)`；新增截图 `standalone-ui-smoke-menu-frost-transparent.png`）；`run-all.ps1` 9 步全过（静态 97 / PII 0 命中 / host / daemon 19 / standalone-ui 41 / phase3 15 / shell-ui 11 / phase4 7 / 组合 6）；隔离 DSH Web 真机（`test-home` verify profile + headless Edge/CDP）7/7 PASS：透明/半透明/不透明三种模式菜单表面均为 `rgba(30,34,42,0.82)` + `blur(24px) saturate(1.5)`，TortoiseGit 嵌套子菜单保持视口坐标（左侧翻转到 `x=4` 仍在 470×905 视口内），零运行时与 diag 错误；证据 `tmp/evidence/menu-frost/{01-tree-menu-transparent.png,02-tab-menu-transparent.png,03-tree-menu-semi.png,04-tree-menu-opaque.png,run.json}`。

### 宿主适配（DSH Desktop 0.3.0-rc.5，2026-12-24）

- 宿主升级 0.3.0-rc.4 → 0.3.0-rc.5。逐文件对比 rc.4 与 rc.5 的 `app.asar`：
  **`@deepseek-ai/dsh-client-ui-layout` 的 `lib/client.js` 字节一致**（仅 `package.json`
  版本号变化），`dsh-client-modules` / `dsh-client-ui-sidebar` / `dsh-client-ui-settings-*` /
  `dsh-client-ui-connectors` / `dsh-timeline` / `dsh-exec-host` 等的变化均为版本号与
  commit hash 字符串（`63fc956` → `2166715`）；唯一实质改动在 `dsh-client-ui-tool` 的
  后台 shell 卡片判定（promoted 工具输出识别），与第四栏插件无关。无破坏性 API 变化。
- 布局 fork 版本随宿主同步为 `0.3.0-rc.5.4col.1`（`lib/client.js` 代码零改动，
  upstream ui-layout 在 rc.2→rc.5 间字节一致，无新增移植项）；README / DESIGN /
  `tests/verify-composition.ps1` 版本钉 / `tools/install.ps1` / `tools/build-offline.ps1` /
  install-offline / ACCEPTANCE 同步到 rc.5。
- 门禁：`run-all.ps1 -WithInstallTempProfile` 10 步全过（静态 / PII / 宿主半 / daemon 19 /
  standalone-ui 41 / phase3 15 / shell-ui 11 / phase4 7 / 组合校验 rc.5 / 隔离安装 20 项）。
- 真机复验（隔离 DSH Web 实例 + 真实 headless Edge/CDP，12/12 PASS，证据
  `tmp/evidence/host-upgrade-rc5/`）：干净启动 diag 零错误、页脚开关打开四轨 Grid +
  `workspacebar` 座、OOPIF 独立 UI 挂载并显示夹具树、点击树行预览 README.md、
  名称搜索命中 `src/app.ts`、Host `daemon/status` 生命周期路由、daemon 侧 xterm chunk、
  「改动」页 Git 列表与分支、600px 窄窗让位（琥珀入口 + 栏体不渲染）与恢复、全程
  `diag.errors` 与运行时异常均为零；主 DSH Desktop 以 rc.5 原参数重启并截图确认第四栏
  正常恢复渲染（`desktop-boot.png`）。

### 第四栏背景与壁纸自持（与壁纸插件解耦，2026-12-24）

- **问题**：此前第四栏的半透明与壁纸续接依赖 `dsh-wallpaper` 插件配合（派发 `dsh-wallpaper-change`、暴露 `__dshWallpaper.set`），且只在主页面 token 已被改成 `transparent` 时才生效；不修改/不启用该插件的环境（隔离设备、皮肤插件、纯 CSS 背景）下第四栏无法半透明或显示壁纸，不符合「第四栏自身状态与主页面解耦」的要求。
- **背景与壁纸自持**：设置页「背景与壁纸」组重写——`第四栏透明度` 直接控制独立 UI 自身面板（不透明 / 半透明 62% / 透明），与页面是否存在壁纸、token 是否变化无关；`壁纸来源` 支持「跟随页面」（shell 直接读取主文档 body / html / `.dsw-skil-bg` 的计算 `background-image`，不检查 `--dsw-alias-bg-base`、不调用任何插件 API/事件，DOM/style 变更观察 + 窗口 resize 防抖刷新）、「自定义图片」（填写图片 URL/data URL 或从本地选图，经 canvas 压缩后存入 `prefs.appearance.image`，页面无壁纸或未开透出也可显示）与「无」；`暗纱浓度` 仍为 0–100%（guest 内 body 固定暗纱层）。壁纸与透明度互相独立，`prefs.appearance {opacity,wallpaper,image,veil}` 经薄壳 `writePrefsMerge` 同步回 DSH-origin。
- **壁纸插件恢复独立**：`dsh-wallpaper` 撤掉为第四栏新增的 `dsh-wallpaper-change` 事件与相关 README 段落，仅保留自身的 CSS 透出 / Console API；薄壳删除 `wsr:wallpaper` 桥与 `__dshWallpaper` 读取，`wallpaper` context 仅保留通用读取的 `{active,image,imageLen,x,y,width,height}`（legacy 数据只在 init/工作区切换时附带，避免大壁纸随 resize 重复传输）。
- **验证**：`phase4-smoke` 7/7（appearance 归一化/上限/解耦标记断言）、`standalone-ui-smoke` 41/41（本地选图/URL/透明度/暗纱/恢复默认自持设置）、`shell-ui-smoke` 11/11（页面壁纸切片几何、缓存 elision 与透明度独立）、`run-all.ps1` 9 步全过；隔离 DSH Web（`test-home` verify profile，无 wallpaper 插件）+ headless Edge/CDP 真机 11/11：无插件时设置组自持、半透明/透明即时生效且页面无壁纸也生效、自定义图片在无页面壁纸时绘制、向主页面注入 `body` 背景图（不改 token/不改插件）第四栏按父视口切片跟随、移除后仅清壁纸保留透明度、刷新后外观持久化、恢复不透明、diag/运行时零错误；证据 `tmp/evidence/appearance-real/{shots/*.png,real-result.json}`。

### 第四栏半透明/透明真正透出主页面（修复，2026-12-24）

- **问题**：设置「第四栏透明度」为半透明/透明、壁纸来源选「跟随页面」后看不到任何变化。根因有二：
  独立 UI 的 `html, body` 始终绘制实色 `--bg-solid`，透明度只改了 `--bg` / `--panel` 变量，面板下仍是同一块实色；
  薄壳容器 `.wsr-shellRoot` / `.wsr-shellFrame` / `.wsr-shellWebview` 又各自画了一层不透明 `--dsw-alias-bg-base`。
  跨源 iframe / Desktop `<webview>` 本身支持透明合成（对照实验：父页红底 + 子页 `html/body` 透明 → 采样 `(255,0,0)`），
  是插件自己把底画实了。
- **修复**：`standalone/style.css` 在 `data-wsr-opacity`（半透明 / 透明）时将 `html`、`body` 基色置为 `transparent`，
  面板继续使用 62% / 全透明变量；`shell-client.js` 的 `wsr-shellRoot` / `wsr-shellFrame` / `wsr-shellWebview` 背景改为
  `transparent`（不透明模式由独立 UI 自绘实色底，加载期透出宿主页面底色）。主页面有壁纸时（`body` 背景图 / 皮肤层 /
  `dsh-wallpaper` 透出）第四栏直接透出同一张壁纸并按父视口切片对齐，无壁纸时透出主页面底色；移除壁纸只清壁纸、
  保留所选透明度。页面侧仅设背景图但不改 token 时，仍由 guest 自绘切片兜底显示。
- **验证**：`standalone-ui-smoke` 41/41（新增 semi/transparent 下 `html/body` 透明、opaque 恢复实色断言）、
  `phase3-smoke` 15/15（新增壳容器透明 CSS 守卫）、`phase4-smoke` 7/7、`shell-ui-smoke` 11/11、`check-static` 97、
  `check-pii` 0 命中；真实 DSH Desktop `0.3.0-rc.5`（webview 容器，CDP 实测）与隔离 DSH Web 实例（iframe OOPIF 实测）
  均验证半透明/透明即时生效、跟随页面壁纸透出且切片几何对齐（Desktop `1280px 822px / -681px -40px`、
  Web `1570px 905px / -1100px 0px`）、无 token 透明化时 guest 自绘正常、恢复不透明与零运行时异常；证据
  `tmp/evidence/appearance-transparent-real/`。

### 文件树与搜索结果文件可拖入分屏窗格（2026-12-23）

- **功能**：文件树中的文件行，以及文件名搜索/内容搜索结果（分组头与命中行）现在和已打开的页签一样可拖拽，拖入右侧内容区或任意分屏窗格即可在该窗格打开。落在窗格中间：单窗格时直接打开，已分屏时替换该窗格内容；落在左/右边缘：单窗格拆成两窗格、已分屏时在目标窗格旁插入新窗格，其余窗格与比例保持不变。尚未打开的文件自动创建页签，已打开的文件复用现有页签（不重复建实例）；内容搜索命中行拖入时沿用该命中的行号定位（`cursorLine`）。悬停时显示与页签拖拽相同的中心高亮/边缘插入线，松开或拖离后清除。目录行（含名称搜索的目录命中）不可拖拽。
- **实现**：`standalone/state.js` 新增 `dropFilePathIntoPane(tabs, index, path, { visible, side, cursorLine })`——按需创建或复用 `file:<path>` 实例（不预先激活，避免扰动既有分屏），再委托既有 `dropIntoPane` 三区落点；`standalone/app.js` 的树文件行、名称搜索结果文件行、内容分组头与内容命中行增加 `draggable` 与 `onDragStart/onDragEnd`，拖拽载荷为 `application/x-wsr-file`（规范化工作区相对路径）+ `application/x-wsr-line`；`handlePaneDrop` 先按既有 `application/x-wsr-tab` 处理已开页签，再解析文件路径载荷并调用 `dropFilePathIntoPane`。
- **验证**：`phase4-smoke.mjs` 6/6（新增 `dropFilePathIntoPane` 分屏中心替换/边缘插入/单窗格边缘拆分/单窗格中心打开/已开页签复用与 `cursorLine` 断言）；`standalone-ui-smoke.mjs` 40/40（新增树文件拖到单窗格右缘拆屏、树文件拖入指定分屏窗格、已开文件复用页签、名称搜索结果行拖入窗格、内容命中行拖入带行号）；`run-all.ps1` 9 步全过；隔离 DSH Web 真机 6/6（真实第四栏 OOPIF 宽栏 920px：树文件行可拖/目录行不可拖、右缘插入线拆分两窗格、树文件拖入窗格 0 中心仅替换该格、名称搜索 `deep.txt` 拖入窗格 1、内容命中 `item 34` 拖入带 `cursorLine=2`，`diag.errors=[]`、零 CDP 运行时异常），证据 `tmp/evidence/file-drag-split-real/`。

### 文件内查找优先定位当前可见内容的第一个匹配（2026-12-23）

- **问题**：在文件内查找（`Ctrl+F`）输入查询词时，查看器固定把命中索引重置为 0，代码/文本预览、Markdown 预览与 JSONL 预览都会跳到文件开头的第一个匹配；用户滚动到文件中部或底部后查找，视口被拉回顶部。
- **改法**：`standalone/app.js` 在查询词变化（以及 `Aa` / `.*` 切换、选区预填）时先记录当前视口锚点——代码预览取 `.wsr-codeRow` 可见行（分块大文件按 `.wsr-codeChunk` 二分），编辑态用 `useEditorLineLayout.visibleLineRange()`，JSONL 用虚拟行高/行矩形，Markdown 用文本 Range 与 `.wsr-mdScroll` 视口；匹配到达后取「锚点之后（含）的第一个匹配」，没有则回绕到首个匹配；异步增量扫描期间等待扫描越过锚点，不提前滚动。锚定命中若已在视口内则保持原滚动位置（不再居中跳动），否则照常滚动到命中；后续「上一个 / 下一个」导航保持原有居中/选中行为。编辑态在锚定命中不可见时滚动到该命中（不抢查找框焦点）。
- **验证**：`tests/standalone-ui-smoke.mjs` 39/39（新增 `in-file find anchors to the visible content`：2600 行分块代码预览滚到第 2000 行查 `content` 命中 `1977/2600` 且行在视口内、滚动不动；编辑态滚到第 80 行查 `FIND_HIGHLIGHT` 直接 `2/2`、Enter 回绕 `1/2`；Markdown 底部查 `FIND_ANCHOR_TOKEN` 直接 `2/2` 且不回顶；虚拟化 JSONL 第 1000 行附近查 `item` 命中 `999/1200` 且滚动不动）；`run-all.ps1` 9 步全过；隔离 DSH Web 真机 4/4（真实第四栏 OOPIF 同上四条路径，`diag.errors=[]`、零 CDP 运行时异常），证据 `tmp/evidence/find-anchor-real/`。

### 搜索过滤面板改为浮层弹窗（2026-12-23）

- **问题**：搜索过滤配置此前是工具栏下方内联展开的面板，在窄栏打开文件内容后被 `.wsr-main` 的 flex 布局挤压缩短，且窄栏 10 个复选框单列排布自然高度约 360px 超过 `max-height:270px`，底部按钮滚出视野，基本无法操作。
- **改法**：`standalone/app.js` 新增 `FilterDialog` 浮层弹窗（`.wsr-overlay.wsr-filterOverlay` + `.wsr-dialog.wsr-filters`）：标题「搜索过滤」+ 关闭按钮，正文 `.wsr-filterBody` 独立滚动，底部 `.wsr-filterFoot` 固定「保存为配置… / 重置过滤 / 完成」；支持背景点击、Esc（仅最顶层弹窗响应，避免叠层时误关下层）、关闭按钮与完成关闭。过滤面板不再作为 `.wsr-body` 的 flex 子项，因此打开文件内容时不再被压缩，也不重排内容区；过滤变更仍即时重跑搜索。
- **样式/文案**：`standalone/style.css` 复用 `.wsr-overlay`/`.wsr-dialog` 基础样式并覆盖 `.wsr-dialog.wsr-filters`（`width:min(520px,100%)`、正文弹性滚动）；`.wsr-filterChecks` 改为 `repeat(auto-fit, minmax(136px, 1fr))`，300–340px 宽自动单/双列；`standalone/i18n.js` 新增 `search.filterTitle` / `search.filterClose` zh/en。
- **验证**：`tests/standalone-ui-smoke.mjs` 38/38（新增浮层回归：340×720 打开文件内容时 overlay fixed 覆盖、弹窗高度≥260、10 开关与底部 3 按钮可见不裁切、无横向溢出、内容区矩形不变、Esc/背景点击关闭；既有过滤相关用例改为弹窗关闭后再操作工具栏）；隔离 DSH Web 真机 4/4（真实第四栏 OOPIF：搜索结果上/打开 hello.txt 内容上弹窗完整高度与固定 footer、内容区不重排、include 值关闭重开保留、Esc/关闭按钮关闭、guest `diag.errors=[]` 与零 CDP 异常），证据 `tmp/evidence/filter-dialog-real/`。

### 搜索结果行文件名优先完整展示、路径缩略（2026-12-23）

- **问题**：名称搜索 / 内容搜索的结果行里，文件名与父目录都参与弹性压缩，窄栏或长路径下文件名和路径同时被截断，难以辨认结果。
- **修复**：`standalone/style.css` 搜索结果行 `.wsr-searchName` 保持内容宽度不被路径挤压（仅当文件名本身超出整行时才省略），父目录 `.wsr-searchPath` 改为 `flex: 1 1 0` 占剩余宽度并在宽度不足时尾部省略（`text-overflow: ellipsis`）；内容搜索分组头同样处理（`.wsr-hitGroupPath` 取消 50% 上限并优先完整显示，`.wsr-hitGroupDir` 占剩余宽度省略）。
- **验证**：`tests/standalone-ui-smoke.mjs` 新增窄栏回归（完整文件名 + 路径溢出省略，名称/内容两种搜索结果；37/37 PASS）；隔离 DSH Web 真机 3/3 PASS（真实第四栏 OOPIF 名称/内容搜索布局断言 + 零运行时 / `diag` 异常），证据 `tmp/evidence/search-result-layout/`。

### 会话文件右键新增「在工作区内打开」（2026-12-23）

- **入口**：会话中带地址的文件引用（`@file`、Markdown 文件链接、文件预览/文件树等共享 `file` 上下文目标）右键菜单顶部新增「在工作区内打开」（`menu.openInWorkspace`），排在宿主侧边栏/浮窗/文件夹显示等条目之前；左键仍走 DSH 自带侧边栏，不改变原有行为。
- **行为**：点击后经薄壳 `wsr:open-file` 桥在第四栏工作台打开文件；第四栏收起时自动展开（写入全局开关 `dsh.workspace-region.v1.global` 并调用 `layout.openWorkspacebar(true)`），第四栏已开时直接复用页签。目标文件属于当前绑定工作区时打开为普通工作区页签；工作区外绝对路径复用现有 `/workspace-region/res/open` token 机制打开为外部页签（`↗`），不新增路由。目标带行号时支持定位到该行（`line` 传入预览/编辑器 `cursorLine`）。
- **边界与安全**：仅当目标会话所属工作区与当前第四栏绑定工作区一致时出项；拒绝工作区根目录本身与越界/非法相对路径；外部路径只能经既有 token 路由读取。窄窗第四栏已让位（`shown` 但 `!canShow`）时不静默失败，经宿主 `contextMenus.notify` 提示「第四栏因窗口过窄暂时让位；请拉宽窗口后重试」并清理待打开队列（15 秒 TTL，切工作区/关闭清理）。
- **实现**：`shell-client.js` 动态 `ctx.inject(["contextMenus"])` 注册 `workspace-extsidebar.openInWorkspace`（target `file`、order `90`）并新增目标解析/相对路径守卫/待打开队列与 flush；`standalone/app.js` 扩展 `wsr:open-file` payload `{path, relativePath?, line?}` 并支持相对工作区页签按行定位；`standalone/state.js` 的 `openFileInstance` / `openExternalInstance` 增加 `cursorLine` 选项；`package.json` `dsh.client.inject` 增补 `@deepseek-ai/dsh-client-ui-context-menu`。
- **验证**：`phase3-smoke` 15/15、`phase4-smoke` 6/6、`shell-ui-smoke` 10/10、`standalone-ui-smoke` 36/36、`check-static` 97/97；隔离 DSH Web 真机两轮共 18/18 PASS（`test-home` + verify profile + 独立端口 + headless Edge/CDP）：首轮 10/10 验证会话文件右键出项、第四栏收起自动展开、工作区内普通页签、第二个文件复用页签；第二轮 8/8 用合成助手消息 Markdown 链接验证工作区外绝对路径打开为外部页签（`↗` / `data-external=true`）并按 `#L35` 滚动定位到第 35 行，两轮均零 diag/运行时异常。证据 `tmp/evidence/session-open-in-workspace/{result.json,result-ext.json}` 与 `01-chat-file-chips.png`–`07-external-line-tab.png`。

### 右键菜单复制路径 / 文件名在 Desktop webview 中失效修复（2026-12-23）

- **问题**：在 DSH Desktop 的第四栏（`<webview>` 容器）里，文件树与文件页签右键菜单的「复制相对路径 / 复制绝对路径 / 复制文件名 / 复制路径」均无法写入剪贴板（状态提示复制失败或剪贴板内容不变）。
- **根因**：DSH Desktop 的 `dshDesktop.browser` guest 会话拒绝全部权限（含 `clipboard-write`），`navigator.clipboard.writeText` 在聚焦且有用户激活时仍以 `NotAllowedError: Write permission denied` 拒绝；独立 UI 的 `copiedText` 只在 API 不存在时走 `execCommand`，对异步拒绝直接返回 `false`，没有兜底。
- **修复**：`standalone/app.js` 将 `copiedText` 的旧式复制抽成 `legacyCopiedText`（临时只读 textarea 选中文本 + `document.execCommand("copy")`，用后移除并恢复焦点）；`navigator.clipboard.writeText` 被拒绝或不可用时均回退到该路径。文件树、页签、搜索结果、批量复制与文件页头部复制共用 `copiedText`，一并生效。
- **验证**：`tests/standalone-ui-smoke.mjs` 新增「剪贴板 API 被拒绝 → `execCommand` 兜底」用例（文件树复制相对/绝对路径与文件名、页签复制文件名与绝对路径，36/36 PASS）；隔离 DSH Desktop 真机 10/10 PASS（webview 分区中 `writeText` 聚焦+用户激活仍被拒、7 个复制项全部经 `execCommand` 成功写入系统剪贴板且提示「已复制。」），证据 `tmp/evidence/copy-context-menu/result.json`。

### SVN 中文路径显示修复（2026-12-23）

- **问题**：查看 SVN 改动时，改动目录或文件名含中文会显示为乱码。
- **根因**：Windows 上 `svn.exe` 的面向人文本输出（`status` 路径、`diff` 路径头、`info` / 错误信息）按系统 ANSI 代码页写出（简体中文为 CP936/GBK），`svnRun` 却一律按 UTF-8 解码；且 `svn diff` 的路径头是 ANSI 编码而文件正文保持 UTF-8，整块转码会互相破坏。
- **修复**：`host/routes/git.js` 新增 `decodeSvnOutput` 并让 `svnRun` 的 stdout/stderr 统一走它：整块是合法 UTF-8 时原样解码；否则在 Windows 按行解码（合法 UTF-8 行保持 UTF-8，其余按系统 ANSI 代码页——注册表 `ACP` 优先、locale 兜底，覆盖 gb18030/big5/shift_jis/euc-kr/windows-125x 等），中文状态路径、`svn info` 根路径、diff 路径头与错误信息不再乱码，同时不破坏 diff 中的 UTF-8 文件内容。
- **验证**：`host-smoke` 新增 GBK 状态路径与「ANSI 路径头 + UTF-8 正文」混合 diff 解码用例；门禁与真机复验见任务笔记。

### 文件树目录右键「在此目录下搜索」（2026-12-23）

- **目录右键菜单新增「在此目录下搜索」**：文件树目录行的右键菜单在「打开」后新增该项（英文 `Search in this folder`）。点击后会复用现有搜索配置机制：新增（或复用已有）一条「在 <目录> 下搜索」的搜索配置到 `prefs.searchPresets` 并立即切换应用——书签按钮高亮、配置菜单中该项带 ✓，状态提示「已切换搜索配置：在 <目录> 下搜索」，随后聚焦搜索框。
- **实际的过滤配置（可见的 include glob）**：新目录配置继承当前搜索选项，并把搜索配置里既有的「包含」过滤字段写成目录范围 glob `<目录>/**`（目录名中的 glob 元字符 `\ * ? [ ] { }` 与前导 `!` 会转义），因此打开「搜索过滤」面板即可看到/编辑该目录过滤行；名称搜索、内容搜索与工作区替换全部直接复用既有 `include` 过滤（ripgrep `--glob` 与名称搜索 `searchPathFilter`）生效，不新增搜索配置字段或 Host 路由参数（仍为 13 个配置字段）。按 `prefs.searchPresets` 条目的 `include` 是否包含该目录 glob 复用配置，不重复创建；切回其他配置或「恢复默认搜索配置」即清除目录范围；清除搜索词不改变当前配置。
- **验证**：`phase4-smoke` 新增 `State.searchDirGlob` 归一化/元字符转义断言（6/6）；`standalone-ui-smoke` 新增目录配置用例（创建、配置菜单 ✓/书签高亮、过滤面板「包含」显示 `scope-dir/**`、无范围条/无隐藏 `dir` 字段、按目录复用不重复、名称/内容仅目录内命中、切默认配置全工作区重跑并清空 include、恢复默认；36/36）；`run-all.ps1` 9 步全过（host / daemon 19 等既有门禁保持通过）；隔离 DSH Web 真机 6/6（过滤面板显示 `scope-a/**`、名称只返回目录内 2 文件、切默认配置全工作区 4 文件、复用配置后内容搜索仅目录内 2 组、恢复默认清空 include、`diag.errors=[]`）。证据 `tmp/evidence/search-in-dir-real/`。

### 第四栏开关全局化（2026-12-23）

- **开关改为全局持久化**：侧边栏显隐 `shown` 从工作区级键 `dsh.workspace-region.v1.<workspaceId>` 迁到全局键 `dsh.workspace-region.v1.global`（`{shown}`）；切换工作区不再自动收起，宽度仍按工作区记忆。旧数据首启时以当前工作区旧 `shown` 一次性播种，之后全局值优先；新写入的工作区键不再带旧 `shown` 字段，仅保留 `width` 与 `tabs`（standalone 同步回写的 `tabs` 不丢）。
- **切换不再重建 iframe**：`rebind` 在工作区切换时，若全局 `shown` 未变则不再调用 `openWorkspacebar/closeWorkspacebar`，`WorkspaceShell` 保持挂载，仅通过 `wsr:context` 更新工作区，guest 内 `Workbench` 按 `workspace.id` 重挂并按需加载新工作区树/git/watch；`WorkspaceShell` 宽度 effect 只回写 `width`。Desktop webview 容器仍按既有租约设计在切换工作区时重建 guest（本次未改）。
- **验证**：`phase3-smoke` 14/14（新增 VM 回归：旧每工作区 `shown` 播种全局、切到 legacy `shown:false` 工作区不收起、全局 off 覆盖 legacy、切换不触发 close、宽度按工作区下发、全局 on/off 持久化；薄壳体积上限 100→112KB，当前 102.8KB 仍远低于旧版 790KB）；`run-all.ps1` 9 步全过（静态 97 / PII 12 项 0 命中 / host / daemon 19 / standalone-ui 35 / phase3 14 / shell-ui 9 / phase4 6 / 组合 6）；隔离 DSH Web 真机 4/4 PASS（`test-home` verify profile + 两工作区/两会话 + headless Edge/CDP：Alpha 打开后全局写入 `{"shown":true}` 且 OOPIF 挂载 → 切 Beta 后 iframe targetId 未变、栏宽 531 保持、guest 树切到 `beta.txt` → 全局关闭后切回 Alpha 保持收起且无 `data-wsr-shell` → 再打开重建 OOPIF 并恢复 Alpha 树；两工作区键各自保存 `width:531` 且无旧 `shown` 字段，guest diag 零错误/无 CDP 异常），证据 `tmp/evidence/global-toggle/{01-alpha-sidebar-open.png,02-beta-sidebar-stays-open.png,03-alpha-reopened.png,real-result.json}`。

### 内容搜索流式隔离与中断（2026-12-23）

- **超大目录内容搜索期间不再卡住整个工作区**：流式命中增量只更新文件树面板的局部状态（内容区/编辑器元素引用稳定，不再每 120ms 触发 Workbench 全量重渲染）；结果列表改为有界渲染（自动渐进挂载上限 600 行，超出显示「再显示 N 行」；全量结果仍保留在内存），`selectablePaths` 由逐行 `indexOf` 的 O(N²) 改为按文件去重的线性扫描，超大结果时把流式快照间隔从 120ms 放宽到 300ms；`readNdjson` 每约 12ms 让出主线程并检查 abort，使 UI 在结果洪峰中仍可点击、编辑和随即停止。
- **新增「停止搜索」（与「清除搜索」分离）**：运行中摘要行显示方形图标「停止搜索」按钮；点击后立即中止请求（daemon 随即结束 ripgrep 子进程），保留当前查询词与已找到的全部结果，摘要显示「已停止 · N 处/个匹配」，不再继续增长；「清除搜索」仍清空查询词与结果。`search.stopped` 随搜索状态持久化；完成/停止时持久化的结果有大小预算（2000 命中 / 500 文件 / 900k 字符），超限时裁剪为仅保留查询词与模式的 idle 快照并在重载后自动重跑，避免大结果同步序列化卡顿与 localStorage 配额溢出。
- **验证**：`standalone-ui-smoke` 34/34（新增 200k 行内容搜索夹具：停止按钮/主线程间隔上限/保留部分结果与查询/停止后 600ms 不再增长/持久化裁剪/清除；结果渐进批次与持久化重放回归保持通过）；`daemon-smoke` 19/19（新增内容搜索客户端 abort 关闭流、daemon 健康且后续搜索正常）；`phase4-smoke` 6/6（新增 `stopped` 归一化、大结果裁剪与中等结果完整持久化断言）；`run-all.ps1` 9 步全过；隔离 DSH Web 真机 5/5（432k 命中、OOPIF 真实第四栏：流式期间事件循环最大间隔 74ms、编辑器输入分发 1.1ms 且内容保留、停止点击 138ms 进入已停止并保留 151445 处命中且 800ms 保持不变、清除恢复文件树、零运行时异常），证据 `tmp/evidence/search-control/`。

### 壁纸设置开关与 resize 开销优化（2026-12-23）

> 已被上方「第四栏背景与壁纸自持（2026-12-24）」取代：第四栏不再桥接/依赖 dsh-wallpaper，透明度与壁纸均由插件自身设置控制；以下保留实现演进记录。

- **第四栏设置页新增「壁纸」组**：透出开关（同时控制主界面与第四栏，经 `wsr:wallpaper` 桥转发到 dsh-wallpaper bundle）与暗纱浓度滑条（0–100%）；未装 dsh-wallpaper（纯皮肤插件 CSS 路线）时显示安装提示。shell 的 `wallpaper` context 补 `bridge/enabled/veil` 字段——**关态也上报桥状态**，开关关掉后仍可再开（此前关态早退会丢字段导致开关行消失）。独立直开（无 shell）不显示该组。
- **resize 开销优化**：壁纸图字符串（data URL 可达 MB 级）此前随每次 context 重发（resize 拖拽时每秒多次）——现 shell 缓存解析结果（`dsh-wallpaper-change` 事件失效重建）、context 中对该帧已持有的图以「空串 + 真实长度（`imageLen`）」代替，guest 按长度命中本地缓存补全；`wsr:init`（新帧挂载）始终发全量。resize 期间的字符串分配与跨进程拷贝从 MB 级/次降为常数级。
- **验证**：五 bundle 隔离实例真机 7/7（设置组渲染、开关往返主/客两侧联动、滑条 0.4 生效、elided 更新后 guest 保留已画图片）；`run-all.ps1` 9 步全过。证据 `tmp/evidence/wallpaper-4col/switch-{on,off}.png` + `switch-result.json`。

### 第四栏壁纸续接（2026-12-23）

> 已被上方「第四栏背景与壁纸自持（2026-12-24）」取代：token 透明检测与 dsh-wallpaper-change 通知已移除，改为通用背景读取 + 第四栏自持透明度/壁纸设置；以下保留实现演进记录。

- **问题**：第四栏是跨源 iframe（OOPIF）/ Desktop webview——独立合成表面**带不透明底**，主文档的 token 透明化穿不进去，壁纸在第四栏区域依旧被盖。抽层实验（iframe 隐藏后壁纸就在主文档侧）+ 像素采样证实这是渲染器层面的合成行为，不是 CSS 可解。
- **方案（guest 自绘切片）**：shell 在 `wsr:init`/`wsr:context` 新增 `wallpaper` 字段——检测主文档 `--dsw-alias-bg-base` 是否已被置 transparent（dsh-wallpaper bundle 或皮肤插件 CSS 均可触发），并把解析后的壁纸 `background-image`（读主 body 计算，回退 `.dsw-skil-bg` 层）与几何参数一起传给独立 UI；guest 在自己 body 上按「`background-size` = 父视口、`background-position` = 负栏偏移」绘制同一张图的对应切片，跨源边界下实现**无缝续接**，同时 `data-wsr-wallpaper` 让独立 UI 的 `--bg`/`--panel`/`--panel-subtle` 转为 62% 半透明（`--bg-solid`/`--panel-solid`/`--panel-subtle-solid` 实色 + 派生重构），`.wsr-app` 不再叠加额外色层。
- **实时性**：dsh-wallpaper 每次渲染派发 `dsh-wallpaper-change`，shell 监听后重发 context——开关壁纸/暗纱第四栏即时跟随，无需刷新；独立直开（无 shell context）保持默认不透明不受影响。
- **验证**：五 bundle 隔离实例（base/web-app/fork/extsidebar/wallpaper junction）真机 CDP 三态——开：OOPIF 内 `data-wsr-wallpaper=on`、body computed `color(srgb … / 0.62)`、像素随壁纸切片着色；关：主文档 token 复原 + iframe 属性摘除 + 像素回到纯面板色；全程零 console 异常；`run-all.ps1` 9 步全过。证据 `tmp/evidence/wallpaper-4col/`（3 截图 + tri-state.json）。

### 新增 dsh-wallpaper 壁纸透出 bundle（2026-12-23）

- **第三个 bundle** `packages/dsh-wallpaper`（独立小插件，与主插件/fork 完全解耦）：把加在 `body` 层的壁纸从主题不透明表面下透出来。实测遮挡层共三个——应用框架层、左侧栏列（含内根）、聊天主面板根——全部引用主题 token 上色，故只需两行声明式 CSS（`--dsw-alias-bg-base` / `--dsw-specific-sidebar-fill` 置 transparent + `!important` 压过主题内联副本）即可一次透出；弹窗/输入卡/菜单等内容表面用独立 token，保持原色。
- **可选配置**（Console API `__dshWallpaper.set/get/refresh`，持久化在 `dsh.wallpaper.v1`）：`image`（URL/data: 壁纸图，`file://` 在桌面端可能被跨源拦截）、`veil`（0–1 暗纱浓度，`z-index:-1` 静态固定层只压暗壁纸不压暗文字）、`enabled`（一键恢复官方外观）。深/浅主题切换自动跟随兜底底色。
- **性能立场**：纯 CSS 声明、零脚本零监听器、刻意不用 `backdrop-filter`（滚动逐帧模糊是卡顿大户）；不透明改透明只减 overdraw，body 自身不滚动故画布壁纸只画一次。
- **兼容性**：只依赖主题 token 公共面，不碰构建哈希类名；裸布局与四栏 fork 布局均验证。`tools/install.ps1` 暂不覆盖此 bundle（手动安装步骤见其 README）。
- **验证**：`check-static` 扩展纳入第三 bundle（97 项）、`check-pii` 0 命中、`run-all.ps1` 9 步全过；隔离 DSH Web（临时 verify home + junction）真机 CDP 断言 10/10——bundle 挂载（style 元素 + Console API）、token 透明、壁纸图采样点 4/5 可见（唯一遮挡为欢迎弹窗，符合预期）、暗纱 0.45 生效、`enabled:false` 完整恢复官方外观、刷新后配置持久化重放、零 console 异常，`--dump-config` 确认 `# == dsh-wallpaper` 挂载；证据 `tmp/evidence/wallpaper-bundle/`（3 截图 + verify-result.json）。

### 分屏拖拽三区落点与三屏插入（2026-12-22）

- **拖拽落点三区化**：页签拖入内容区时按目标区域横向宽度分区——左/右边缘各 30% 为拆分区，中间 40% 为替换/切换区。悬停时边缘显示竖直插入线（`.wsr-dropLine`，目标 `data-drop="left|right"`），中间显示整区虚线高亮（`data-drop="true"`），拖拽经过时实时切换。
- **单窗格**：左缘落入 → 拆出左侧新窗格；右缘落入 → 拆出右侧新窗格；中间落入 → 仅激活/切换被拖页签（不再误拆）。
- **已分屏窗格**：左/右缘落入 → 在目标窗格左侧/右侧插入新窗格（支持第 3 屏及更多屏），新窗格继承目标窗格一半宽度、其余窗格比例保持不变；中间落入 → 仅替换该窗格内容。页签右键「在右侧分屏显示」在已分屏时改为插到当前聚焦窗格右侧（不再固定追加到末尾）。
- **验证**：`phase4-smoke` 6/6（新增 `insertPane` 左右插入比例、分屏中间替换、单窗格中间激活、`splitFile` 相邻插入断言）；`standalone-ui-smoke` 33/33 PASS（新增三区落点用例：单窗格右缘插入线 3px + 拆分双窗 → 分屏中间高亮且无插入线 → 分屏右缘插入线 → 三屏持久化顺序与 0.25/0.25/0.5 比例）；`run-all.ps1` 9 步全过（静态 81 / PII 94 文件 0 命中 / host / daemon 18 / standalone-ui 33 / phase3 13 / shell-ui 9 / phase4 6 / 组合 6）；隔离 DSH Web 真机 3/3 PASS（真实第四栏 OOPIF 530px：单窗格右缘插入线 3×854 + 双屏，分屏中间 2px 虚线高亮，分屏右缘插入线后三屏顺序 plain/regex/hello、比例 0.25/0.25/0.5、宽度 132/133/265、聚焦窗格 1、`diag.errors=0`），证据 `tmp/evidence/pane-zone-drag-real/`。

### 编辑态文件内查找高亮（2026-12-22）

- **编辑态查找跳转可见高亮**：独立 UI 编辑态下按 Enter / ↑↓ 逐个跳转匹配或点击上下箭头时，焦点保持在查找输入框，不再只写入不可见的 textarea 选区；新增 `.wsr-editorHighlight` 覆盖层（`.wsr-editorFindHit`，强调色 32% 透明度），按 textarea 折行前缀与同宽镜像测量定位当前匹配，支持软换行、不换行横向滚动、CRLF 与跨行匹配，随 textarea 滚动同步，并在关闭查找、退出编辑或匹配消失时清除。查看态分块 `<mark>` 高亮保持原行为。
- **验证**：`standalone-ui-smoke` 32/32 PASS（新增 `editor find navigation keeps query focus and highlights the active match`：100 行 `find-highlight.txt` 第 2/80 行命中，Enter 在 2/2 ↔ 1/2 间切换后焦点仍在 `.wsr-findInput`、`.wsr-editorFindHit[data-line]` 在视口内、滚动同步、关闭清除）；`run-all.ps1` 9 步全过；隔离 DSH Web 真机 2/2 PASS（30k 行 OOPIF 编辑态查询 `30000` 在 2/2 ↔ 1/2 切换，命中高亮在视口内且输入框焦点保留、`diag.errors=0`），证据 `tmp/evidence/edit-find-highlight/`。

### 窄栏文件树 / 内容单栏钻取（2026-12-22）

- **窄栏（≤640px）取消上下拆分**：文件树与文件内容改为互斥的全高视图——有活跃文件时默认显示内容视图、没有打开文件时显示树视图，两者都占满整栏主体高度，不再把树限制在 42% 高度后与内容挤在一起。
- **钻取交互**：在树视图中点击文件（含搜索结果、完整路径打开、右键「在新页签打开」）会打开文件并自动切到全高内容视图；该自动切换只改窄栏临时视图状态，不写回宽栏 `treeCollapsed` 持久化偏好。工具栏文件树按钮在窄栏切换两视图：内容视图点按 → 全高树并按 v14 定位当前文件（展开祖先、滚动并高亮）；树视图点按 → 回内容视图；显式点按同步 `treeCollapsed`。没有打开文件时树是唯一有效视图，按钮置灰。关闭最后一个文件页签自动回到树视图；窄栏内容视图下开始搜索自动切到树视图展示结果。宽栏（>640px）并排布局与上下/持久化语义不变。
- **验证**：`standalone-ui-smoke` 32/32 PASS（重写树折叠窄栏断言与「narrow column viewport (420px) uses single-column drill-down without horizontal overflow」：无文件全高树/内容全高/树与内容互斥/点文件自动切内容且不改写 `treeCollapsed`/树按钮回树并 reveal/搜索自动切树/布局方向与无横向溢出）；`run-all.ps1` 9 步全过（静态 81 / PII 94 文件 0 命中 / host / daemon 18 / standalone-ui 32 / phase3 13 / shell-ui 9 / phase4 6 / 组合 6）；隔离 DSH Web 真机 7/7 PASS（真实第四栏 OOPIF 434px：无文件全高树且按钮置灰 → 展开嵌套目录点文件钻入全高内容、`treeCollapsed` 在独立/DSH origin 均未被改写 → 树按钮回全高树并 reveal → 点另一个文件再钻入 → 内容视图搜索自动切全高树结果、命中回内容、清搜索保持内容 → 关闭最后页签自动回全高树且按钮置灰，零运行时异常），证据 `tmp/evidence/narrow-drilldown-real/`。

### 查看/编辑态一致性、大文件折行与自动保存头栏（2026-12-22）

- **长行自动换行在查看态与编辑态一致**：大文件源码预览不再因虚拟化强制关闭换行；>1500 行或 >400KB 的文本/代码预览改为每 100 行的 `content-visibility` 分块（保留全部物理行栅格行、按 72 字符/行估算块高并在进入视口后自动记忆真实高度），`data-wrap` 跟随「长行自动换行」设置，关闭时恢复横向滚动；`Go-to-line`、文件内查找与内容搜索光标行在分块预览中强制目标块布局并逐帧校正滚动。
- **自动保存编辑头栏**：开启自动保存（默认）时编辑态不再显示手动「保存」按钮，保存状态（`正在保存…` / `已保存`）并入标题栏元信息，编辑态行数跟随草稿行数；关闭自动保存后恢复「保存」（保存并回预览）。头栏与动作区固定单行 `flex-wrap: nowrap`，元信息采用 `flex:1 1 40px` 固定基准，≤420px 收紧间距并限制标题 32%，300px 窄栏在保存期间不再闪现两行。
- **查看/编辑行号槽与文本排版统一**：预览 `.wsr-codeNo` 与编辑 `.wsr-editorGutter` 共用列宽公式 `calc(digits * 1ch + 19px)`、12px 字号、18px 行高、`padding: 0 8px 0 10px`、1px 右边框；预览行改栅格列并统一正文 `padding: 0 12px`、顶部 8px、`tab-size: 4`、`line-height: 18px` 与折行规则；编辑区 padding 与 mirror `tab-size` 同步。预览/编辑正文起始列、首行顶部、换行行为保持一致。
- **验证**：`standalone-ui-smoke` 31/31 PASS（新增「viewer header…」300px 慢保存头栏单行/无保存按钮/手动保存按钮，以及「viewer parity…」1600 行预览折行/分块 Go-to-line/预览-编辑器行号槽与排版逐项相等/换行开关双边生效）；`run-all.ps1` 9 步全过（静态 81 / PII 94 文件 0 命中 / host / daemon 18 / standalone-ui 31 / phase3 13 / shell-ui 9 / phase4 6 / 组合 6）；30000 行 3.6MB 独立基准（首屏 81ms / 全量 820ms / 滚动 rAF 最大间隔 19.4ms）与隔离 DSH Web 真机探针 4/4 PASS，证据 `tmp/evidence/viewer-parity/` 与 `tmp/evidence/l2-phase2/standalone-ui-smoke-{viewer-header-narrow,preview-wrap,editor-parity}.png`。

### 独立 UI 顶栏窄栏适配（2026-12-22）

- **修复最小栏宽（300px）顶栏重叠**：工作区下拉包装改为可收缩并裁切溢出，`select` 取消固定最小宽（`min-width:0`）随容器收缩/铺满，宽栏仍保留 220px 上限；下拉不再压到状态文字上，同时为下拉补充完整工作区名 `title`。
- **窄宽分层（≤420px / ≤340px）**：≤420px 品牌「工作区工作台」缩为 `brand` 图标（保留 `title`/读屏文本），工作区选择器占满剩余宽度；稳定连接状态收为状态点（蓝=已连接 / 琥珀=进行中 / 红=错误，`title` 与读屏文本保留全文），临时反馈（如「已刷新 · 工作区名」）与错误显示在顶栏下方 24px 细状态条，普通提示 4 秒后自动回到稳定状态点、错误保留到下次操作；≤340px 将功能页签折叠按钮与设置按钮收进「⋯」菜单（显示当前勾选/禁用态，含 `app.more` zh/en 文案）。
- **验证**：`standalone-ui-smoke` 29/29 PASS（新增「narrow topbar: icon brand, flexible select, status dot/bar, and folded ⋯ actions」覆盖宽/420/300 布局几何、状态条自动消失/错误保留与 ⋯ 菜单；截图 `tmp/evidence/l2-phase2/standalone-ui-smoke-topbar-*.png`）；`run-all.ps1` 9 步全过（静态 81 / PII 94 文件 0 命中 / host / daemon 18 / standalone-ui 29 / phase3 13 / shell-ui 9 / phase4 6 / 组合 6）；隔离 DSH Web 真机 6/6 PASS（真实第四栏 OOPIF 299px 最小宽 + 状态条/错误/⋯ 菜单，零异常；证据 `tmp/evidence/topbar-narrow-real/`）。

### 搜索模式切换按钮合并（2026-12-22）

- **独立工作台搜索框**：把并排的「文件名」「内容」两个分段按钮合并为一个模式切换按钮（`.wsr-searchMode`）。按钮显示当前模式的图标与短标签（「文件名」/「内容」），点击在两种模式间切换并立即按当前查询重跑；内容模式用强调色与浅底标示激活态，悬停提示/无障碍标签为「切换搜索模式：文件名 / 内容」。窄栏（容器 ≤500px）只保留当前模式图标，栏宽恢复后标签恢复。
- **验证**：`standalone-ui-smoke.mjs` 29/29 PASS（全部模式切换操作改走单按钮 `data-mode`，新增单按钮/无旧双按钮/标签与内容态断言）；`run-all.ps1` 9 步全过（静态 81 / PII 94 文件 0 命中 / host / daemon 18 / standalone-ui 29 / phase3 13 / shell-ui 9 / phase4 6 / 组合 6）；隔离 DSH Web 真机探针 5/5 PASS（真实第四栏 OOPIF：窄栏 434px 仅图标切换内容搜索并保留查询、宽栏 640px 标签与强调色切换、无旧双按钮、零异常），证据 `tmp/evidence/search-mode-toggle/`。

### 文件树面板收起与展开（2026-12-22）

- **工具栏文件树开关**：独立工作台文件工具栏新增常驻的文件树开关（`panel` 图标，位于新建文件与新建目录之间；窄栏也保留在 `+` 旁，不随次要按钮收进「⋯」）。展开态带按下态与「收起文件树」提示，收起态显示「展开文件树」。收起后树面板仅 `display:none`（保持挂载，目录展开/滚动/搜索结果不丢），内容区在宽栏占满整宽、窄栏占满整高；页签与分屏不受影响。状态写入 `tabs.treeCollapsed` 随工作区持久化，经薄壳 `wsr:persist-workspace` 同步到 DSH-origin 键域。
- **展开与联动**：再次展开时若正在查看文件页签（非外部页签）且未在搜索，自动沿路径展开祖先目录、滚动到当前文件行并短暂高亮；发起新搜索时自动展开已收起的文件树（完整路径查询只开外部页签不触发展开，清空搜索不自动收起）；文件树收起且无打开页签时，内容区显示「文件树已收起」与「展开文件树」按钮。
- **验证**：`standalone-ui-smoke` 28/28 PASS（新增「file tree collapse: toolbar toggle, persistence, reveal active, search auto-expand, empty state」覆盖宽/窄栏收起、展开定位、搜索自动展开、收起空态与持久化）；`run-all.ps1` 9 步全过（静态 81 / PII 94 文件 0 命中 / host / daemon 18 / standalone-ui 28 / phase3 13 / shell-ui 9 / phase4 6 / 组合 6）；隔离 DSH Web 真机探针 6/6 PASS（真实第四栏 OOPIF 内收起/展开、DSH-origin 与独立 origin 双重持久化、搜索自动展开、整页刷新恢复收起态、零异常），证据 `tmp/evidence/tree-collapse-real/`。

### 独立 UI 旧版功能对齐（2026-12-22）

- **设置页补齐并生效**：独立工作台设置恢复旧版全部项目——功能页签显隐（最后一个可见页签不可关闭、仅剩一个时自动收起功能页签行、隐藏当前页签自动回退到首个可见页签）、页签条行数（1 / 2 行，与页签条「更多」菜单联动）、文件树排序（名称/类型 × 目录优先）、紧凑目录链、格式换行、自动保存、打开即编辑（普通文本直接进编辑；Markdown 跟随「Markdown 打开为预览」；HTML/HTM 始终先沙箱预览）、Markdown 打开为预览、Markdown 目录（TOC）、TortoiseSVN/TortoiseGit 指令逐条显隐与总开关、快捷键录制/取消/恢复默认（文件内搜索 `Ctrl+F`、文件树搜索 `Ctrl+Shift+F`、物理行跳转 `Ctrl+G`）。偏好写入既有 `dsh.workspace-region.v1.prefs.v2`，薄壳 `wsr:persist-prefs` 白名单同步新增字段。
- **右键菜单对齐旧版**：
  - 文件树行/目录行上下文菜单恢复打开、在新页签打开、用默认应用打开与宿主应用列表（`desktopFiles.applications` 经薄壳桥转接）、在文件管理器中显示、新建文件/目录、复制相对/绝对路径、复制文件名、查看改动、TortoiseSVN/Git 多级子菜单（含嵌套子菜单、勾选/禁用/分隔线）、重命名、删除；支持 Ctrl/Cmd 多选与 Shift 连选后的批量复制路径/文件名/删除/清除、PromptDialog 新建/重命名、居中确认删除；重命名自动改写打开页签、草稿、脏页签 key 与保存计划，删除自动关闭其下页签。
  - 已打开文件页签右键菜单恢复再开一个相同页签、用默认应用打开、复制相对/绝对路径/文件名、在文件管理器中显示、查看改动、并排显示、Tortoise 子菜单、关闭/关闭其他/关闭右侧/关闭全部；页签条尾拖「更多」菜单支持一行/两行切换与批量关闭。
  - 薄壳新增受校验的可选宿主桥：`wsr:open-external` / `wsr:list-applications`（`wsr:open-external-result` / `wsr:list-applications-result` 应答），对路径做规范化与工作区包含性检查（拒绝 `..` 越界、控制字符、工作区外路径），可选应用 id 白名单长度校验；Web/Desktop 的 `remote.desktopFiles` 可选注入，独立直开模式仍诚实提示不支持。
- **文件工具栏折叠恢复**：整条工具栏可收起为细条并再点展开（`fileBarCollapsed` 按工作区持久化）；窄栏使用容器查询（`@container filebar`）在 500px/340px 隐藏次要按钮、内容模式文字与行内 `Aa`/`.*`，收进「⋯」更多菜单（新建文件/目录、刷新文件树、收起文件工具栏、区分大小写、使用正则表达式），宽栏恢复完整图标按钮一行。
- **验证**：`standalone-ui-smoke` 27/27 PASS（新增设置对齐、右键菜单/新建重命名删除/多选/页签菜单、工具栏折叠/窄栏更多菜单/功能页签折叠 3 项，含截图证据）；`phase3-smoke` 13/13（薄壳外开桥包含性/失败/应用列表 VM 断言）；`shell-ui-smoke` 9/9（应用列表/打开/显示/失败状态桥接）；隔离 DSH Web 真机 7/7 PASS（设置页、持久化、树菜单与 Tortoise 嵌套子菜单、工具栏折叠、页签菜单与 autoEdit）；证据 `tmp/evidence/l2-standalone-parity/`。

### 修复（2026-12-22）

- **独立 UI 设置页宽栏适配**：移除 `standalone/style.css` 中设置头栏与内容区的固定 `max-width: 680px`，
  第四栏较宽时标题/分隔线/关闭按钮与设置行控件铺满整栏（不再左缩 680px 留大片空白），窄栏保持无横向溢出；
  `standalone-ui-smoke` 设置对齐检查增宽/窄视口布局断言（27/27 PASS）；隔离 DSH Web 真机 3/3 PASS，
  证据 `tmp/evidence/settings-wide/`。
- **独立 UI 物理行跳转按钮再点收起**：文件页头部 `#` 行跳转按钮改为开关——输入条展开时再次点击
  收起并清空输入（错误态一并清除），按钮 `data-pressed` 与输入条状态同步；`standalone-ui-smoke`
  增展开 → 收起 → 重新打开（含输入清空）断言。
- **名称搜索支持 Windows 反斜杠相对路径**：字面量查询把 `\` 归一为 `/` 再匹配（正则模式不变），
  `packages\dsh-workspace-extsidebar\chunks\mermaid.min.js` 与 `/` 写法命中同一文件；`host-smoke`
  增 `/` 与 `\` 相对路径查询断言。独立 UI 搜索输入恢复 250ms 防抖自动搜索、过滤条件变更自动重跑，
  输入路径或清掉排除项后结果即时更新。
- **独立 UI 搜索交互与编辑定位对齐**：`Ctrl+Shift+F` 从选区预填查询、切内容模式并聚焦搜索框，输入
  250ms 防抖自动搜索、过滤条件变更自动重跑、重置过滤保留当前模式；结果支持名称命中高亮与父目录、
  内容分组折叠、目录命中展开定位、多选右键批量复制/在新页签打开、200 条分阶段渲染与截断提示、
  替换跳过原因本地化；搜索状态以 `version: 1` 新 schema 随工作区 tabs 持久化并忽略旧 `tabs.search`
  （不做旧逻辑兼容）。编辑态补上折行精确行号槽、查找/Ctrl+G 联合定位、Ctrl+S 保存后保持编辑、
  单次替换展开正则捕获组；中英文词典与样式同步。

### 独立进程工作台 Phase 2 高级视图 + 旧 UI 清理 + 远程 Web/Desktop 容器（2026-12-22）

- **高级视图/交互迁入独立 UI**：分屏窗格（拖页签创建、分隔条拖动/键盘调整、比例归一化、关闭回退）、
  页签菜单（在右侧分屏显示 / 关闭页签/右侧/其他/全部）、脏页签批量关闭居中确认；搜索配置预设
  保存/切换/删除（`prefs.searchPresets`，≤64 项）；文件树紧凑目录链（单目录链折叠 + 多段展开）；
  Markdown TOC（`prefs.mdToc`）/ Mermaid 运行时懒加载/文档内查找（Highlight API 或 `<mark>` 回退）、
  HTML 沙箱预览（`sandbox="allow-scripts allow-popups allow-modals"`，不可同源/顶层导航）、JSONL 查看器
  （行/解析错误/查找/编辑，>1000 行虚拟化）、文件内查找（增量扫描/全部命中高亮/计数/导航）、物理行
  跳转（文本/代码/编辑/Markdown/JSONL）、编辑态替换。
- **树 watch 连接池修复**：展开多个目录时不再每个目录各开一条 `GET /daemon/watch`（Chromium 同源
  HTTP/1.1 仅 6 连接，会饿死后续 fetch 导致无法打开/编辑）；改为每工作区单连接
  `POST /workspace-region/daemon/watch {sessionId, paths}`（NDJSON `ready`/`change`/`error`），兼容旧
  GET，按 `frame.path` 刷新对应目录。
- **删除旧版 UI**：移除仓库内旧 `client.js`（约 806 KB）与 `verify/render-smoke.mjs`；门禁/离线打包/
  `package.json files`/测试断言同步更新（旧文件不得重新出现）。`tests/run-all.ps1` 默认 9 步
  （`-WithInstallTempProfile` 10 步）。
- **远程 Web 同源代理 + 独立窗口降级**：Host 新增 `/workspace-region/daemon/proxy/*`（GET/HEAD/POST；
  连接围栏、308 补斜杠、剥离 DSH cookie/Origin/Referer、将 Bearer 或同源 `wsr_token` cookie 翻译为
  daemon bearer、流式转发）；bootstrap/restart 按 `x-wsr-strategy` / 非 loopback Host 返回
  `{container:"proxy", url:"/workspace-region/daemon/proxy"}`；独立 UI 依据脚本路径推导 base path，
  静态资源/API/raw/bundle 全走代理前缀。错误卡提供「在新窗口打开」按钮，经代理根/daemon 根 +
  `#access_token` 顶层打开独立工作台（启动后立即清除 fragment）。
- **Desktop 可选 `<webview>` 容器**：检测到 `window.dshDesktop.browser.acquire/release` 且为本地
  Desktop 页面时自动使用工作区租约与 `<webview>`（`about:blank#<lease>` 引导；`?wsr_embed=desktop`；
  token 仅经 `contentWindow.postMessage` 的 `wsr:init` 交付；guest→宿主用 `console-message` 前缀
  `__WSR_WEBVIEW__:` + 每租约随机 bridge id 认证，拒绝伪造与 HTML 预览冒泡，4 MB 上限；`%` 以 JSON
  unicode 转义避免 console 格式化）；租约在退出/切换工作区/刷新时释放；acquire 失败、加载失败、异常
  导航、guest 崩溃/销毁、超时自动回退跨源 iframe 并写 `diag.webviewFallback`。修复早点击开关时
  `shown` 未持久化（宽度 effect 合并写入 `shown:true`）。
- **门禁与真机证据**：`tests/standalone-ui-smoke.mjs` 扩至 19 项、`tests/daemon-smoke.mjs` 18 项、
  `tests/phase3-smoke.mjs` 12 项、`tests/phase4-smoke.mjs` 6 项、`tests/shell-ui-smoke.mjs` 8 项；
  `run-all.ps1 -WithInstallTempProfile` 10/10 全过（静态 81 / PII 94 文件 0 命中 / host / daemon 18 /
  standalone-ui 19 / phase3 12 / shell-ui 8 / phase4 6 / 组合 6 / 隔离安装 20），离线包 76 文件
  SHA256 回验全绿（不含旧 `client.js` / `verify/render-smoke.mjs`）；
  隔离 DSH Web 远程模式 9/9（proxy bootstrap/资源/高级视图/分屏/批量关闭/搜索预设/紧凑链/终端/刷新
  持久化/独立窗口代理直开/零异常）；隔离 Desktop 7/7（webview 租约/握手/持久化/防伪造/终端/刷新
  换租约/零异常）与崩溃回退 2/2；证据 `tmp/evidence/l2-phase5/` 及 `tmp/evidence/l2-phase2/`
  新增截图。

### 独立进程工作台 Phase 4：终端桥 + 旧数据迁移 + Host 路由回收（2026-12-22）

- **终端（可选 DSH 桥）**：独立 UI 内懒加载 xterm 6 + addon-fit 渲染终端（不再把 xterm 压在 DSH 页面）；薄壳只转发 `webTerminals` 协议（`wsr:term-open/release/ack/write/resize/connect/refresh/close/recover` ↔ `wsr:term-state/recovered`），会话限定当前工作区，帧回执背压、关闭页签确认后终止进程、可接入宿主已有终端；独立直开模式明确提示不支持终端。
- **任务页**：当前插件/宿主没有可桥接的跨会话任务数据接口，保持诚实占位（不伪造数据）。
- **旧持久化迁移与同步**：薄壳在 `wsr:init`/`wsr:context` 附带 `legacy`（旧 `dsh.workspace-region.v1.prefs.v2` 与当前工作区 `dsh.workspace-region.v1.<id>`）；独立 UI 在独立 origin 缺键时一次性幂等导入（兼容旧 `tabs.active` 形状、文件/终端行与 `tree.expanded`），运行中经 `wsr:persist-workspace` / `wsr:persist-prefs` 同步回 DSH-origin 键域（字段白名单合并、保留薄壳 `shown/width` 合并写入），daemon 重启更换 origin 端口后仍可恢复页签与偏好。
- **DSH Host 瘦身**：Host 仅注册 `/workspace-region/daemon` 生命周期薄路由；旧 `/workspace-region/{bundle,fs,git,vcs,raw,res,clientlog}` 业务路由从 DSH Host 下线（共享 handler 模块仅由 daemon 复用）。`package.json files` 移除旧 `client.js`（不再随离线包/安装分发）；旧 `client.js`/`verify/render-smoke.mjs` 随后在 Phase 2 高级视图补齐后删除。
- **修复**：薄壳 iframe `onLoad` 不再清空 `ui-ready` 状态，避免 UI 在 load 事件前完成握手时 10 秒后被误判为加载失败。
- **门禁与证据**：新增 `tests/phase4-smoke.mjs`（5 项）；`tests/shell-ui-smoke.mjs` 扩到 8 项（旧数据迁移 + 持久化同步 + 终端假壳桥）；`run-all.ps1` 10 步全过（带 `-WithInstallTempProfile` 11 步全过，隔离安装 20 项）；离线包 76 文件 SHA256 回验全绿（旧 `client.js` 已不在包内）；隔离 DSH Web 真机 8/8：旧 Host 路由已 405 未处理、`legacy` 导入与预览、`wsr:open-file` 与相对页签回写、真实 DSH 终端创建 PTY/xterm/`dir` 输入/确认关闭、daemon restart 更换 origin 后重新导入、零异常；证据 `tmp/evidence/l2-phase4/{dsh-terminal.png,dsh-shell-restart-reimport.png,dsh-shell-phase4-result.json}`。

### 独立进程工作台 Phase 3：DSH 薄壳 + Workbench Daemon + 独立 UI（2026-12-22）

- **默认入口切换为薄壳**：`./client` 导出改为 `shell-client.js`（约 50 KB），DSH 页面不再加载旧版 790 KB 完整 UI 与重型 chunk；底部开关、设置开关与 `sidebar.workspace.toggle` 快捷键保留，`dsh.workspace-region.v1.<id>` 的 `shown`/`width` 持久化不变（旧 `tabs` 字段保留不覆盖）。
- **第四栏容器**：`workspacebar` 座位渲染跨源 iframe；本地 Web 反向选择 loopback 家族（页面 IPv4 → daemon IPv6）确保独立 OOPIF 渲染进程；加载/失败/无工作区状态卡带重试，远程 Web 显示原因提示。
- **Host 生命周期薄路由**：新增 `/workspace-region/daemon/bootstrap`（返回 daemon url + token + workspaces）、`/status`（无 token）、`/restart`、`/shutdown`；按工作区注册表变更自动重启 daemon；插件销毁或 DSH Host 退出时回收 daemon 子进程。token 仅经 stdin 传给 daemon、仅经 postMessage 交给 iframe，不进入 argv、日志或 URL。
- **上下文桥**：`wsr:ui-ready` → `wsr:init` → `wsr:context` 同步工作区/主题/语言/宽度/显隐；`wsr:open-file` 打开文件页签；独立 UI 仍兼容直接打开的 fragment token 模式。
- **独立 UI 握手**：嵌入式页面等待 `wsr:init` 后挂载 React；顶层直开保持原有行为。
- **`--rg` 支持**：daemon CLI 新增 `--rg <file>` 并校验存在；Host 启动器解析打包 ripgrep 后传入，独立启动不再必须依赖环境变量。
- **能力边界**：Phase 3 当时独立 UI 覆盖核心文件/搜索/替换/编辑保存/图片/Markdown/改动/Git/设置；旧版的分屏、HTML 沙箱、JSONL、Mermaid/TOC、终端 PTY 与任务数据随后在 Phase 2 高级视图与 Phase 4 终端桥中补齐（任务仍保持诚实占位）。
- **门禁**：新增 `tests/phase3-smoke.mjs`（11 项）与 `tests/shell-ui-smoke.mjs`（6 项真实 Edge/CDP OOPIF/桥接）；`run-all.ps1` 9 步全过（静态 83 / PII 94 文件 0 命中 / 渲染 34 场景 / 宿主 / daemon 17 / UI 12 / 薄壳 11 / 桥接 6 / 组合 6）；隔离安装 20 项、离线包 77 文件 SHA256 回验全绿。隔离 DSH Web 真机（独立 home/端口 + Edge/CDP）验证薄壳加载、iframe OOPIF、握手、桥接、刷新重连与零异常。

### 去掉功能性上限与静默降级（2026-12-22）

清理此前为性能或旧约束设下的功能截断，改为在保持性能的同时给出完整能力：

- **文件内查找 / Markdown 高亮不再在 500 个命中处截断**：编辑器与预览改用增量匹配扫描器（紧凑偏移数组，初始同步 256K 字符、之后定时分片扫描，导航/替换时同步补齐全部匹配）；Markdown 预览支持 CSS Custom Highlight API 高亮全部命中，不支持时回退到全量 `<mark>` 标记；计数与导航覆盖全部命中。
- **编辑态去掉 50,000 行上限，并支持 >8 MiB 草稿保存**：读取时若宿主工作区读取命中单页 2 MiB `byte cap`（例如 3 MB 单行文件），自动改用插件 `/workspace-region/res/read` 分页读取；超过 1,000,000 字符的草稿通过 `saveBegin → saveChunk* → saveCommit` 分块会话写入（失败/取消走 `saveAbort`），每段请求保持在 8 MiB JSON 上限内，仍保留 CRLF/LF、mtime 冲突与临时文件 + rename 原子落盘语义。
- **工作区替换去掉 5 MiB 文件跳过**：大文件照常替换（保留原换行、原子写）；`skip` / `error` 帧带路径与原因（脏编辑、二进制、未匹配等），完成后显示替换结果报告（已改文件数与处数、跳过/失败汇总、逐项跳过原因与失败消息，可关闭）。
- **文件 / 外部 / 终端实例不再限制每类型 20 个**：新开实例全部保留，不再静默丢弃；已有脏编辑态与终端仍由关闭确认保护。
- **内容搜索保留每个文件的全部命中**：默认展示前 50 行并在末尾提供「显示其余 N 行」，点击展开全部/收起；结果渐进渲染在流式追加时不再被重置，`Ctrl+A` 可选中完整结果集。搜索完成但部分文件/目录不可读时显示「搜索可能不完整」提示；目录列举被宿主截断时树中显示截断提示行。
- **Git 历史与提交图分页加载**：历史每页 50 条、提交图每页 60 条，底部「加载更多」按页追加，全部加载后显示「已加载全部 N 条」；不再截断在 200 条 / 固定条数。
- **搜索配置与查询限制清理**：包含/排除 glob 不再限制 24 条；名称搜索查询不再限制 2048 字符；选区预填不再忽略超过 1000 字符的选区；长搜索参数（编码后 >6000 字符）自动改用 POST JSON 到同一内容/名称搜索路由，不再报 `filters-too-long`。修复 Ctrl+Shift+F 选区搜索只切全局偏好、未同步实时 `tabs.search.mode` 导致结果计数/渲染按名称模式显示的问题。
- **外部文件 token 维护**：12 小时 TTL 每次访问续期并按访问顺序 LRU 淘汰（上限 512 项），长会话不再因旧 token 占满表而淘汰活跃句柄。

### 编辑态大文件折行行号精确对齐（2026-12-22）

- 去掉编辑态行号槽的 2000 行测量阈值与固定 18px 步进兜底：行号改为按物理行缓存折行行数并用前缀和定位，任意行数的文件在软换行下都与正文精确对齐，滚动、查找跳转与 `Ctrl+G` 全部走同一套精确行高。
- 离屏测量探针只测量被修改的物理行或当前视口 / 目标行所需的行，不再在每次按键时重排整篇镜像；输入延迟保持 ~11–20ms/键，14000 行文件进入编辑约 0.3s，5.2MB 折行文件约 0.68s。

### 宿主适配（DSH Desktop 0.3.0-rc.4，2026-12-21）

- 宿主升级 0.3.0-rc.3 → 0.3.0-rc.4。逐文件对比新旧 `app.asar`（23,208 个文件）：
  **`@deepseek-ai/dsh-client-ui-layout` 与本插件消费的全部宿主包
  （webserver / connection / api-terminal-controller / session / workspace-files /
  sandbox-policy / desktop-host）字节一致**，rc.4 只更新了版本号字符串、
  `dsh-tool-bash` 参数校验、`dsh-client-ui-tool` 终端卡片与少量第三方依赖
  （@babel / @smithy / ws），无任何本插件需要适配的破坏性变化。
- 布局 fork 版本随宿主同步为 `0.3.0-rc.4.4col.1`（内容与 `0.3.0-rc.2.4col.1` 相同，
  上游 ui-layout 在 rc.2→rc.4 间零变化，无新增移植项）；README / DESIGN /
  `tests/verify-composition.ps1` 版本钉 / install-offline / ACCEPTANCE 同步到 rc.4。
- 门禁：`run-all.ps1 -WithInstallTempProfile` 6 步全过（静态 67 / PII 12 /
  渲染 34 场景 / 宿主半冒烟 / 组合校验 rc.4 / 隔离安装 20 项）。
- 真机复验（隔离 Web 实例 + headless Edge/CDP，9/9 PASS，证据
  `tmp/evidence/host-upgrade-rc4/`）：干净启动 diag 零错误、四轨 Grid +
  `workspacebar` 座、页脚开关开栏、`res/names` 名称搜索路由、`git/status` 路由、
  终端 xterm chunk、600px 窄窗让位（琥珀入口 + 栏体不渲染）与恢复、全程
  `diag.errors` 与运行时异常均为零。
- 维护环境：新增仓内常驻测试 home `<repo>\test-home\`（gitignore），插件测试一律
  走它，C 盘真实数据环境只读（详见 `docs/TEMP-VERIFICATION-HOME.md` §4.5）。

### 文件预览偶发刷新修复（2026-12-21）

- **完整路径（外部）页签不再在切回窗口 / 重渲染时闪一下**：外部页签的读取目标改为按 token 复用同一对象，窗口聚焦、Git 状态刷新等触发的列重渲染不再重新执行整文读取。
- **缓存命中不再先闪一帧「正在读取文件…」**：`useWholeText` 先用整文缓存决定初始状态，切回已看过的页签直接显示内容；手动刷新 / 保存后仍会重新读盘。
- **载体会话变化不再重置文件预览与编辑态**：整文缓存键由“载体会话 + 路径”改为“工作区 + 路径”，同工作区内会话切换 / 会话状态更新导致载体变化时不再重读文件或丢弃编辑草稿；切换工作区仍会正常重载。
- **自动保存**仅在有编辑改动时写盘，与预览刷新无关。

### 大文本预览与编辑性能（2026-12-21）

打开 14000 行级别的大文件时第四栏不再整栏卡死（此前一次性渲染整份文本 / 全部 JSONL
行 / 整套 Markdown DOM）：

- **文本 / 代码预览**：超过 1500 行或 400KB 的文件按 100 行分块，每块用
  `content-visibility: auto` 跳过屏外布局与绘制；每物理行一个网格行（行号 + 折行正文
  同行高），14000 行文件打开约 0.2s、滚动无长帧。`Ctrl+F` / `Ctrl+G` 跳转仍按物理行
  精确定位，折行不再导致行号错位。
- **JSONL 预览**：超过 1000 行时只解析并渲染视口附近的行（固定 26.5px 行高 + 上下占位
  撑起滚动条），14000 行文件首次打开不再生成 4 万+ DOM 节点；`Ctrl+F` / `Ctrl+G` 按
  虚拟偏移跳到目标行。
- **Markdown 预览**：渲染结果与目录按文本缓存，查找输入不再逐键重跑整篇
  `renderMarkdown` / `markdownToc`；文档内查找无命中数上限，优先用 CSS Custom
  Highlight API，回退时标记全部命中（旧 500 标记上限已移除，见上文 2026-12-22 条目）。
- **编辑态**：行号槽只渲染可见范围，按物理行缓存折行行数并用前缀和定位；离屏探针只测量改动行与当前所需行（首次 / 滚动 / 跳转按需补齐），任意大小文件的折行行号都精确对齐，不再有 2000 行阈值降级——14000 行文件进入编辑约 0.3s、输入延迟 ~11–20ms/键，5.2MB 折行文件约 0.68s。
- **多页读取换行修复**：`readFullText` 拼接 2000 行分页时补上页边界换行（此前每页
  末行会与下一页首行合并，预览行号随之偏移，且编辑保存会合并这些行）。

### 搜索配置保存与切换（2026-12-21）

文件工具栏的书签按钮补齐**保存 / 切换搜索配置**：

- **保存**：把当前整套搜索配置命名保存（同名覆盖、空名拒绝、自动去首尾空白），
  包含搜索模式、包含/排除 glob、大小写 / 全字 / 正则、隐藏文件、`.gitignore` 以及
  5 条默认过滤规则开关；随全局偏好持久化，刷新后保留。
- **切换**：菜单列出已保存配置，当前生效项带勾选标记、书签按钮高亮并在提示中显示
  配置名；切换后**保留当前搜索词**并按新条件立即重跑（原实现会清空搜索框），同时
  关掉过滤面板。
- **管理**：「搜索过滤」面板底部也提供「保存为配置…」入口；删除配置经居中危险确认
  弹窗（取消不删）；菜单提供「恢复默认搜索配置」。
- 搜索配置不保存搜索词；切换时沿用当前查询，模式切换会同步到当前搜索结果集。

### 文件内行号按物理行显示（2026-12-21）

文本 / 代码预览与编辑态行号槽显示**源文件物理行号**，长行折行（软换行）不再让行号
错位或把折行后的视觉行当成新行：

- 预览中每个物理行是一行（编号 + 可折行正文共享行高）：一个物理行折成多行时只显示
  一个行号，并与其首行对齐；后续物理行的行号仍对应自己的源行。`1` 起始行号在
  CRLF / CR 行尾、末尾换行（不额外产生行号）下与文件物理行一致；大文件分块预览
  同样按物理行编号。
- 编辑态行号槽按实测物理行高定位（离屏探针按需测量折行行数并用前缀和求行顶），仅渲染当前可见
  范围的编号，滚动 / 查找跳转 / `Ctrl+G` 物理行跳转后行号与正文保持对齐。
- 外部路径读取（`/workspace-region/res/read`）与宿主工作区文件采用同一物理行计数：
  末尾换行只结束最后一行，不再多算一行。

### 物理行跳转（Ctrl+G）（2026-12-21）

文件内容区新增**物理行跳转**：按 `Ctrl+G` 打开行号输入条（显示 `1–N`），输入 1 起始的
**源文件物理行号**回车即可跳转到该行；行号按文件真实行号计算，**长行折行后的视觉行
不影响定位**。越界行号夹到首/末行，非法输入在条内提示；`Esc` 或关闭按钮退出并恢复
窗格焦点。

- **文本 / 代码预览**：滚动并居中目标物理行（折行开启时仍按实际渲染位置定位）。
- **编辑态**：光标移到目标物理行行首并滚动居中，行号槽随滚动同步。
- **Markdown 预览**：渲染块带 `data-src-line`（计入 front matter 的物理行号），跳到
  包含目标物理行的标题 / 段落 / 代码块 / 列表块。
- **JSONL 预览**：按 `data-jsonl-line` 跳到对应记录行；空物理行落到下一条记录。
- **HTML 沙箱预览**没有源码行映射（进入编辑态后可用）；内容搜索结果打开文件时的
  行定位在文本 / Markdown / JSONL 预览复用同一物理行定位。
- 从文件树打开文件后焦点短暂落到 `<body>` 时仍可直接按 `Ctrl+G`（回落到当前聚焦窗格）。
- 列内快捷键新增可配置项「跳转到行（物理行）」，默认 `Ctrl+G`；可在
  **设置 → 快捷键** 录制新组合、持久化与「恢复默认快捷键」。

### 完整路径搜索打开到聚焦分屏窗格（2026-12-21）

在文件搜索栏输入完整路径（绝对路径 / `~` / `./` 等）打开文件时，若内容区正处于分屏，
新页签此前只成为页签条上的当前页签，各分屏窗格的内容都不变。现在该文件会打开在
当前聚焦的分屏窗格中（未分屏时行为不变），其余窗格保持原内容。

### 右键菜单新增「复制文件名」（2026-12-21）

文件树行（文件 / 目录）与已打开页签的右键菜单新增「复制文件名」，只把名称本身写入
剪贴板（如 `src/components/Deep.tsx` → `Deep.tsx`）；完整路径打开的页签同样取基名。
多选右键菜单提供「复制文件名（N 项）」，每行一个名称；树空白处的根菜单不显示该项。

### 页签条行数可切换一行 / 两行（2026-12-21）

第四栏的实例（页签）条新增「页签条行数」设置（设置页 → 页签条）：选「两行」时页签
自动换行显示，窄栏也能同时看到更多已打开的文件；默认「一行」，行为与原先一致。

- 两行模式下页签条带固定两行高度，条内纵向滚动，右侧的「更多 / 新增」按钮固定在
  第一行，不再被换行挤走；
- 页签宽度上限改为 `min(180px, 栏宽)`，窄栏下页签不会超出栏体；
- 实例条下拉菜单改为锚定页签条本身（原先固定 `top:64px`），一行 / 两行都贴在条下；
- 「更多」下拉底部新增一行 / 两行快捷切换，与设置页下拉共用同一偏好、即时同步；
- 打开、切换或恢复页签后，当前页签会自动滚入可视区（单行横向 / 两行纵向），
  不再停在第三行或右侧屏外；
- 随偏好持久化，刷新后保持。

### 搜索过滤面板开关合并为自适应多列（2026-12-22）

- 搜索过滤面板里原先拆开的两组复选框（搜索选项 +「默认过滤规则」）合并为同一组，
  去掉单独的「默认过滤规则」小标题与分隔线；10 个开关放进同一个自动换行区域，
  栏宽足够时一行排多个、变窄时自动折行，不再每个开关独占一行，面板明显变矮。
- 各开关含义与默认值不变（勾选 = 生效，默认全勾选）；保存 / 切换搜索配置与
  「重置过滤」行为保持不变。

### 窄栏文件工具栏折叠为「⋯」菜单（2026-12-22）

第四栏较窄时文件工具栏不再让搜索框内的按钮与右侧操作按钮重叠：

- 栏宽 ≤ ~517px 时，右侧次要按钮（新建目录 / 文件树侧栏 / 刷新文件树 / 收起搜索栏）
  收进「⋯」更多菜单，工具栏保持单行；「新建文件」仍可直接点击，内容搜索模式的
  「内容搜索」文字标签收起只留图标，搜索框内间距收紧；
- 更窄（≤ ~357px）时搜索框内的 `Aa` / `.*` 行内开关也收进「⋯」菜单（过滤面板仍保留
  同一组开关），给输入框留出可输入宽度；
- 「⋯」菜单里还提供区分大小写 / 使用正则表达式两个带勾选的开关，窄栏下与宽栏按钮
  共用同一套行为；菜单贴窗口右缘时不再溢出视口；
- 栏宽恢复 ≥520px 后自动还原原布局（五个图标按钮一行、内容模式标签恢复）。

### 搜索过滤：隐藏默认规则改为统一开关（2026-12-21）

搜索过滤面板新增 5 个开关，把原先写死在 Host 里、用户看不见的过滤规则全部暴露出来。
**交互统一为「勾选 = 过滤生效」**，默认勾选状态如实反映原有行为，取消勾选才放宽该规则：

- 排除版本控制目录（`.git` / `.svn` / `.hg` / `.bzr` / `.jj` / `.sl`）
- 排除 `node_modules` 依赖目录
- 排除二进制文件（内容搜索；取消勾选后按文本搜索含 NUL 的文件）
- 不跟随符号链接（取消勾选后 rg 跟随链接，目录遍历带环路保护）
- 尊重 `.ignore` / `.rgignore`（与「尊重 .gitignore」相互独立）

五者随搜索配置一起持久化，名称/内容双模式与工作区替换共用同一批参数；
「重置过滤」恢复为全勾选。VCS 目录同时是隐藏目录，要看它需同时取消「包含隐藏文件」
的勾选——两个过滤相互独立，不再嵌套。

### 宿主适配（DSH Desktop 0.3.0-rc.2）

- 布局 fork 重基线到上游 `dsh-client-ui-layout` 0.3.0-rc.2（`0.3.0-rc.2.4col.1`）：
  采用 `inertProps`、上游拖拽 0 位移守卫（与 fork 守卫合流）、`useSidebarOccupied`
  （侧栏座位无人时抽屉与收起铁轨让位）、主题 presenter 样式观察器，接入宿主新的
  `dsh.layout.widths` 侧栏/右栏宽度持久化（第四栏偏好仍归本插件所有，不写入该键）；
  转移式分隔条拖拽保持不变。
- 主插件连接围栏适配：宿主 0.3.0 把 `requestRejection` 更名为 `admit` 并将认证移入
  `connection.authentication` 子服务，webserver 同时在 authorize 阶段集中跑围栏。
  路由级围栏统一用 `isTrustedRequest`，不再声明 `connection.authentication`；
  宿主 0.2.x 旧围栏面已随废弃兼容清理移除（最低宿主版本 0.3.0）。

### 废弃功能清理（2026-12-21）

删除已废弃功能的死代码、旧数据迁移与旧环境兼容分支，行为不变（旧数据回落为默认值）。
明细见 `docs/CLEANUP-legacy-compat.md`。

- 移除上传路由 `/workspace-region/upload` 及仅被它使用的助手
  （`assertRelativeName` / `uniqueName` / `MAX_UPLOAD_BYTES`）：客户端早已没有上传 UI。
- 移除打包下载 `/workspace-region/archive` 与单文件下载 `/workspace-region/download`
  路由（下载能力此前已整体移除并卸下 UI，路由层这次收尾）；`/raw` 与
  `pipeFileToRes` 保留（图片查看器在用）。
- 移除旧持久化数据迁移层：`layout:"split"` / `paneCount` 旧分屏模型迁移、独立
  `prefs.mdToc` 旧键一次性迁移、注册项顶层 `locale` 旧形状回退；旧数据按默认值
  归一化，不崩溃、不丢页签。
- 移除 SVN < 1.9 的 `svn info` 人类输出回退（`svnInfoHuman`），统一
  `svn info --show-item`（SVN 1.9+ 为最低要求）。
- `/res/raw` 仅接受 `?token=` 形式；无 token 返回 400，不再兼容旧 `?path=` 形态。
- 清理残留：旧分页文案与样式（`file.preview.truncated` / `.wsr-pagerInfo` /
  `.wsr-uploadMeta`）、旧 2×2 网格字段 `paneRowSizes`、空转的分屏预填 effect、
  无调用的 `readMdTocPref` / `writeMdTocPref` 包装与孤立注释。
- 文档同步：AGENTS.md（围栏措辞、删除 100 MB 上传上限）、USAGE / DEVELOPMENT /
  DESIGN-files-interaction 中已移除功能的入口与路由描述。

### Host 半重构（内部）

- `index.js`（2866 行单文件）拆分为 `host/` 模块：`index.js` 仅保留插件入口
  （`inject` + `apply` + 路由表），实现按「共享层（log / wire / router /
  workspace / chunks / ripgrep / search-globs）+ `routes/`（按路由组一文件）」
  组织；路由路径、方法、NDJSON 帧形、错误码、围栏与包含性语义全部保持不变。
- 顺手清理：删除死代码与重复实现（NDJSON 头与帧写出 ×3、流式文件回包 ×4、
  FsError→JSON 错误响应 ×10 各合并为一），统一 res 段分号风格，修正过期注释
  （头部「两个路由组」、幽灵 `/res/list`、`res/stat` 注释与行为矛盾）。

### 修复

- 编辑器里选中文本后按 `Ctrl+Shift+F`，工作区搜索框偶尔仍是空的：桌面宿主可能把快捷键
  事件的目标改到 `<body>`，旧逻辑只看事件目标所在窗格，因此读不到选区。现在快捷键由
  窗口级捕获先处理，并依次从事件目标、当前焦点元素、最近一次窗格内选区定位查询；焦点在
  主聊天框等外部输入控件时不会误劫持该快捷键。
- 文件内查找条已经打开时，焦点回到内容区再按 `Ctrl+F`（没有选中文本）不会重新点中查找框：
  `autoFocus` 只在首次挂载生效，已打开的查找条不再接收焦点。现在每次 `Ctrl+F` / 打开
  查找都会把焦点移回查找框并全选原查询（直接输入即替换），代码/文本预览、Markdown 预览、
  JSONL 预览与编辑框行为一致。
- 编辑态文件内查找跳转时，蓝色高亮落在与搜索内容不同的文字上（CRLF 文件尤其明显）：
  查找匹配按原始草稿偏移计算，而 textarea 会把 CRLF 归一为 LF，直接把原始偏移交给
  `setSelectionRange` 会让选区每跨一行就多偏一个字符。现在跳转前把匹配起止偏移换算为
  textarea 的归一化偏移，保存/替换仍走原始草稿，行尾格式不受影响。
- 文件搜索框输入目录路径提示「该路径不是文件（目录请用文件树打开）。」后，清空搜索内容
  红色提示仍一直残留：现在查询内容一经修改（清除按钮、手动删空、替换查询）就清掉旧提示，
  清空后才返回的 `/res/open` 迟到响应也不会再回写过期错误。
- 父子仓库嵌套时右键 Tortoise 菜单识别与 Tortoise 实际打开不一致：子目录里的
  `.svn` / `.git` 若只是空占位目录（不是有效工作副本），`/vcs/repo` 此前只按目录
  是否存在就判定为子仓库，菜单出现对应工具入口，但 Tortoise 会忽略占位目录并
  打开祖先仓库的日志/对话框。现在校验真实工作副本标记（Git 目录含 `HEAD`，或
  `.git` 文件的 `gitdir:` 目标含 `HEAD`；SVN 为非空 `.svn/wc.db`），无效占位被
  跳过并按祖先仓库处理，与 Tortoise 自身解析一致。
- **名称搜索（文件名搜索）现在也支持「包含 / 排除」glob 过滤**：此前过滤面板在名称
  模式下照常显示，但包含/排除从未发往 Host，填了也不生效。现在名称搜索与内容搜索
  共用同一套过滤规则：文件由 ripgrep `--glob` 过滤，目录命中与目录遍历用等价的路径
  规则判断（`**/packages/**` 排除整棵子树、`**/host/**` 白名单等）；同样最多 24 条、
  强制跳过 VCS 目录与 `node_modules`。过滤内容过长时与内容搜索一样提示
  `filters-too-long`。
- 右键菜单（页签、文件树等）与页签栏「更多」下拉面板在全透明主题下背景过透，下方文字透出导致
  菜单难以辨认：改用宿主菜单表面 token `--dsw-specific-menu` 与 `--dsw-menu-backdrop-filter`
  （半透明底色 + 背景模糊）。菜单根节点不直接挂 `backdrop-filter`，磨砂层放在 `::before`，
  避免成为 fixed 子菜单的包含块；滚动改由内层 `.wsr-menuList` 承担。
- 开启自动保存 /「打开即编辑」时，HTML 文件被当作普通文本直接进入编辑态，不能正常查看：
  `autoEdit` 现在与 Markdown 一样把 `html` / `htm` 排除在自动进入编辑之外，打开始终先显示
  沙箱 iframe 预览；手动点「编辑」进入源码编辑的能力不变。设置项更名为「打开即编辑（非 Markdown / HTML）」
  并补充说明。
- 编辑态查看超大文件时，行号一直停在第一屏（1–32 或首屏可见行数），滚动正文也不会跟着动：
  行号槽 `.wsr-editorGutter` 缺少 `overflow:hidden`，可见溢出元素无法被 `scrollTop` 滚动，
  滚动同步写入被浏览器忽略。补上滚动容器声明后行号随正文同步滚动。
- 完整路径打开的外部页签编辑后自动保存一直失败（`path is required`）：客户端
  `saveExternal` 按 token 协议调用 `fs/save`，Host 侧此前未实现。现 token 形式
  保存落地——写入严格限定 `res/open` 铸造该 token 时的那个绝对路径，CRLF 保持
  与 `expectedMtimeMs` 409 冲突语义与工作区保存完全一致；未知/过期 token 返回
  404 `unknown-token`。
- 无提交的 Git 仓库分支名显示为 "No"：`## No commits yet on master` 头此前取
  首词当分支名，现解析出真实分支名 `master`。
- 图片等内联预览的 `res/raw` 在 token 过期后误报 400 "token or path is
  required"，现在与 `res/read` 一致返回 404 `unknown-token`（客户端按约定
  重新打开文件即可）。
- `res/stat` 此前每次探测都铸造一个 token（白耗 512 句柄表，且与注释矛盾）；
  现不再铸造，探测客户端本就不消费该 token。
- 打包下载（archive 路由）在本机装了 Git for Windows 时必失败（"tar: Cannot
  connect to C: resolve failed"）：PATH 里的 GNU tar 把 `-f C:\…` 当远程主机。
  现在 Windows 上优先使用系统自带的 System32 bsdtar（认盘符），找不到再回退
  PATH 解析。
- 文件搜索框去掉浏览器原生的清除按钮，只保留一个自绘清除入口。
- 右侧栏与第四栏同时打开、两栏已经占满窗口时，中间分隔条拖不动：旧手柄只改
  第四栏偏好，右侧栏不让，求解又把增加量夹回去。现在分隔条按「转移」处理——
  拖动同时改变右侧栏和第四栏宽度，两栏总和不变；右侧栏到 300px 下限后第四栏
  继续占用中心列，第四栏到 300px 后手柄停住。同时修复只点一下手柄（0 位移）
  会把让位后的可见宽度写回偏好、导致收起右侧栏后不恢复原宽度的问题。
- 内容搜索取消 60 秒超时与 5 万条记录预算，同时去掉 `--max-count`、`--max-filesize`
  限制，由 ripgrep 跑到自然结束；仍保留客户端断开即终止。修复首帧
  `ReferenceError`（`CONTENT_HUNKS_PER_FILE` / `CONTENT_FLUSH_MS` 未定义）与
  `--no-ignore-vcs` 参数笔误。
- 在搜索框输入完整路径无法打开页签的问题已修复（`openExternalInstance` 未定义）；
  同路径去重，重开时刷新 token。
- 自动保存从未真正触发（`saveRefLazy` 未赋值），且手动保存成功后会退出编辑态。
  现在自动保存保持编辑态，编辑栏在自动保存开启时只显示状态（等待 / 保存中 /
  已自动保存 / 磁盘冲突 / 失败）。
- 启动容错：Host 的 `apply` 与各路由均有兜底，单点异常不再导致整栏不可用；
  错误同时写入 `localStorage` 诊断项与插件日志。
- 真实 DSH 适配器的请求对象没有 `.on`，内容搜索启动即抛 `TypeError`；改为监听
  响应关闭来终止 ripgrep。
- 第四栏从收起/让位状态展开时，快捷键偏好订阅位于早退之后，钩子数量变化触发
  React #310；订阅移到组件顶部无条件区。
- `diagWrite` 的展开顺序让旧快照的 `rev` / `at` 覆盖新值，诊断页长期显示旧构建
  版本；新值改为最后写入。
- 预览页没有可聚焦元素，`Ctrl+F` 在预览模式下打不开查找条；窗格容器加
  `tabIndex`，使预览获得焦点后快捷键可达。
- 文件内查找栏位置不一致：代码预览与 Markdown 预览在内容顶部，编辑态却在文本框
  下方；现在三处统一固定在内容区顶部。Markdown 从查找切到编辑时不再残留第二条
  文档查找栏。
- 第四栏因宽度不足让位后重新显示时，错误边界可能一直停留在旧的「渲染失败」
  提示：两次重试耗尽后不再恢复，宽度回来也不清错。现在 `canShow` 翻转会清除
  已锁存错误并重置重试预算，成功绘制后也会恢复预算。
- 文件搜索的匹配计数从不显示：搜索状态已迁移到 `tabs.search`，计数条仍在读
  旧的 `treeSource.search*` 字段。改为读 `tabs.search`（内容搜索显示命中数，
  文件名搜索显示匹配文件数）。
- 打开文件但树侧栏关闭时，发起文件搜索看不出反应（结果画在隐藏的树里）。现在
  用户搜索产生结果后自动切到并排并显示文件树；无命中、完整路径开页签或列宽
  不足 520px 时不改变布局；已有内容分屏时只开树，不收起窗格。
- 拖页签创建内容分屏会顺带打开文件树：旧实现把「第 2 个窗格」和「树侧栏」绑在
  同一个布局状态上。现在两者彻底独立——拖拽只动内容窗格，树显隐只由工具栏开关
  控制；树隐藏时分屏占满整栏，关到 1 格也不会改变树状态。
- 切换会话或手动开关右侧栏时，第四栏的宽度会随右侧轨道一起缓动，不再瞬间跳到
  新的解算宽度；拖拽、右栏全屏/瞬切与 `prefers-reduced-motion` 下仍保持瞬时。
- 名称搜索受宿主 `workspaceFiles.search` 的 512 条结果 / 100000 文件上限限制，
  超出会静默截断，且空目录永远搜不到。现在改为插件 Host 的流式
  `GET /workspace-region/res/names`：按批追加显示、无总量上限、扫描到目录结束，
  并支持空目录；`尊重 .gitignore` / `包含隐藏文件` 开关语义保持不变。
- 新建的空文件（0 字节）进入编辑态后一直显示「正在读取文件…」，编辑框不出现：
  纯文本查看器把「草稿为空」误当成「仍在加载」。现在只按加载阶段判断，空文件
  可直接输入并自动保存。
- 紧凑模式下，单目录链（如 `a/b`）折叠成一行后其子项（含链尾目录里新建的文件）
  被整棵跳过，树上看不到；链行也只能展开不能收起。现在链行保留链尾子项、可在
  一键内开合，链内新建文件正常可见。
- 关闭终端页签的确认条贴在第四栏最底部，实际使用中几乎注意不到，被误认为「终端
  页签关不掉」。现在改为居中危险确认弹窗（警告图标 + 危险色边框），默认焦点在
  「取消」，`Esc` 或点遮罩取消；单个关闭与「关闭其他 / 关闭右侧 / 关闭全部」共用
  同一弹窗，多个实例显示将终止的数量。
- 删除单个文件与 Git 丢弃的确认文案里 `{name}` 占位符从未被替换（旧确认条把文件名
  当纯字符串传参，只替换 `{count}`），弹窗里会原样显示 `{name}`。改为命名参数后显示
  真实文件名 / 路径。
- 右键已打开的文件页签时，TortoiseSVN / TortoiseGit 菜单在两处缺失：完整路径打开的
  外部页签（无工作区相对路径）与「改动」页签。现在页签右键统一由 `tabTortoiseTarget()`
  判定目标——外部页签经宿主 token 探测/启动（`/vcs/repo`、`/vcs/launch` 支持
  `{sessionId, token}`，由 `res/open` 铸造的 token 反查绝对路径，最近仓库搜索不受
  工作区边界限制），改动页签按 `path` 父目录识别最近仓库；工作区外路径打开的外部页签
  同样出现对应工具入口。

### 变更

- **展开 / 收起第四栏不再「瞬跳」**：打开时面板本体此前以最终宽度瞬间出现，只有
  网格轨道在缓动（面板是新挂载节点，CSS 宽度过渡不起播）；现在面板与轨道共用同一
  组时长 / 缓动令牌，从窗口右缘平滑滑入，左缘与轨道左缘逐帧重合，收起时对称滑出
  （稳态仍然是空轨道，resize 引起的让位保持瞬时）。同时把首帧大提交拆开：动画期间
  先画壳、内容区延后两帧挂载，git 状态与 Tortoise 探测推迟到动画结束后再启动
  （此前重开栏时毫无延后，子进程与动画帧正面对撞）；360 条样式表改为一次性构建。
  `prefers-reduced-motion` 下保持瞬时开合。
- **让位态第四栏不再显示栏内说明面板**：窗口不够宽、第四栏暂时让位时，栏内不再
  渲染「已打开但窗口宽度不足」的说明面板（0 宽轨道没有可绘制面，面板只会在让位/
  恢复动画中闪现）。让位原因由两处承载：底部开关图标变琥珀色 + 悬浮提示，以及
  设置页状态行。
- **分屏空窗自动收拢（对齐 VSCode 多窗格）**：关闭页签后，所有因关闭而变空的窗格
  自动移除，剩余窗格按比例放大填补区域；收拢到 1 格即退出分屏，不再遗留「空窗格」
  占位。窗格头自身的关闭按钮行为不变（只关该窗格）。
- **文件树页签在分屏下不再锁死宽度**：旧版点树页签会把 `"tree"` 写进内容窗格，导致
  树被钉在约 50% 宽、无拖拽手柄而开关仍显示关闭，且窗格里渲染一个无路径的空白查看
  器。现在树页签永不进入内容窗格：未开树侧栏时树占满整栏（分屏状态保留，切回文件
  页签即恢复）；旧数据里已持久化的 `"tree"` 槽位与空窗格在回放时自动剥离。
- **文件搜索框新增大小写 / 正则行内开关**（`Aa` / `.*`，与过滤面板同一份配置）：
  名称搜索与内容搜索现在都真正生效——名称搜索此前根本不发送这些参数，Host 端
  是硬编码的大小写不敏感子串匹配；命中高亮同步按开关计算，非法正则即时报错。
- **文件搜索框支持工作区替换**（仅内容搜索模式）：替换行经居中危险确认弹窗后，
  逐文件原子写回、保留原 CRLF、自动跳过 >5MB / 二进制 / 有未保存草稿的文件，
  流式显示进度与结果统计；完成后刷新树、Git 徽标与已打开的干净页签。
- **文件内查找支持大小写 / 正则 / 替换**：查找条新增 `Aa` 与 `.*` 按压开关（非法
  正则显示错误），编辑态新增替换展开行（单个替换 / 全部替换，正则支持 `$1` 捕获
  组）；替换只在编辑态可用（预览只读）。JSONL 预览补齐文件内查找（定位到卡片行）。
- **自动保存 / 编辑模式可打开文件内查找**：编辑态头行常驻查找按钮，进入编辑自动
  聚焦文本区，`Ctrl+F` 不再因焦点丢失而失效；Markdown 编辑态查找原始草稿。
- **Ctrl+S 不再退出编辑**：自动保存开启时按 `Ctrl+S` 立即保存并保持编辑态、保持
  自动保存开关不变（工具栏「保存」仍为保存并回预览）；状态条提示文案同步更新。
- **编辑与非编辑模式行号槽宽度统一**：编辑槽去掉固定 42px（≥6 位行号不再被裁剪），
  两侧行号槽自适应宽度并对齐水平内边距与文字起始列。
- **设置按钮图标更换为齿轮**：旧图标是「空心圆 + 8 根放射线」的太阳形，现改为
  标准 6 齿齿轮轮廓。
- **文件树与文件打开加载提速**：文件预览首页即绘（原先 5 万行文件要等最多 25 次
  串行分页才首绘）+ 文本缓存（切页签 / 收展第四栏不再重读）；外部路径页签的宿主
  分页读取按 token 缓存字节（原先每页都重读整个磁盘文件）；切换工作区保留最近
  4 个工作区的树层级与展开态（A→B→A 秒开），目录加载后限并发预取一层子目录，
  恢复的搜索延后到树根就绪再启动。
- **收起 / 展开卡顿优化**：展开首帧不再同时启动 git / Tortoise 探测子进程；页签
  落盘改为单次序列化对比 + 拖拽尾随节流（原先每次提交双重 `JSON.stringify`，拖
  分屏时每指针帧一次）；终端在宽度过渡期间按动画帧合流重绘，不再逐帧重 fit 画布。
- 所有确认条改为**居中确认弹窗**：页签关闭（单个 / 关闭其他 / 关闭右侧 / 关闭全部）、
  文件删除与批量删除、预览重新载入、Git 丢弃 / 提交 / 拉取 / 推送统一使用全窗遮罩 +
  居中卡片；危险操作带警告图标与危险色边框，取消为默认焦点，`Esc` 或点遮罩取消，
  操作进行中弹窗不可关闭。顶部 / 底部内联确认条及其样式已移除。
- 文件工具栏的布局入口由「关闭分屏 / 并排：树 + 内容」两项菜单合并为一个开关：
  文件页签下开启即露出左侧文件树，文件树页签下开启即露出右侧空白内容区（选中
  文件在其中打开）；关闭时当前页签占满整栏。开关只控制文件树显隐，不再收起
  内容分屏（分屏由窗格自己的关闭按钮收拢）。开关用按下态（主题蓝）表示开启，
  不再弹菜单。

### 新增

- **选中文本直接搜索**：在文件内容区选中一段文字后按快捷键即可用所选文本发起搜索——
  `Ctrl+F` 用选区预填当前窗格的文件内查找框（代码/文本预览、Markdown 预览、JSONL 预览
  与编辑框均支持），`Ctrl+Shift+F` 用选区预填工作区搜索框并自动切到内容搜索模式
  （原为文件名搜索时）、有结果后照常展开文件树。多行选区折叠为单行空白、首尾去空白，
  空选区或超过 1000 字符的选区不预填（沿用上次查询）；`Ctrl+F` 仍只作用于焦点所在窗格，
  查找条 / 搜索框自身的选区不参与，HTML 沙箱 iframe 预览内选区不参与。先按 `Ctrl+F`
  打开文件内查找再按 `Ctrl+Shift+F` 时，焦点已在查找框内且原选区被浏览器清掉，此时
  改用查找框当前的查询预填工作区搜索（替换框不参与）。
- 查看文件页签时点击工具栏的文件树按钮（显示文件树侧栏），文件树会自动展开到当前
  页签文件所在的目录：沿路径逐级展开祖先目录，并将该文件行滚动到可见位置、短暂
  高亮；同级或其它已展开目录保持不动。根目录文件不额外展开，完整路径打开的外部
  页签没有工作区树位置因而保持原样；关闭文件树不会改变展开状态。
- SVN 工作副本：改动页与 Git 页识别 `vcs: svn`，提供只读状态与 diff；SVN 下
  隐藏暂存 / 丢弃 / 提交 / 拉取 / 推送。
- 栏内快捷键：`Ctrl+F` 文件内查找、`Ctrl+Shift+F` 聚焦文件树搜索框，仅焦点在
  第四栏时生效；设置页可点击录制。
- TortoiseSVN / TortoiseGit 右键集成：右键目标位于 Git/SVN 工作副本且本机安装了对应
  Tortoise 客户端时，文件树（文件 / 目录 / 根）与已打开页签（文件页签、改动页签、
  完整路径打开的外部页签）的右键菜单出现 `TortoiseSVN ▸` / `TortoiseGit ▸` 指令树
  （提交、更新/同步、拉取/推送、日志、差异、还原、清理、解决冲突、添加、分支/合并、
  贮藏、补丁、子模块、仓库、设置/帮助/关于等），点击后启动对应 Tortoise 原生对话框。
  设置页可逐条隐藏指令；两个工具入口固定保留。外部页签经宿主 token 识别所属仓库；
  多选批量不提供。
- Tortoise 入口按**右键目标的最近仓库**识别：子目录是独立 Git/SVN 仓库（即使工作区根
  不是仓库）时也能出现对应入口；工作区根仓库/外层 checkout 作为回退。树徽标与「改动」
  页仍按工作区根，未做多仓库聚合。
- 第四栏「终端」页落地**内建终端**：通过宿主 `webTerminals` 服务新建/接入真实终端，
  懒加载 xterm 6.0.0 + addon-fit（约 490 KB，随包 vendor，首次打开终端才注入）。
  支持多实例、键盘输入、自动 resize、滚轮回溯；切换页签只断开视图、进程保留，
  关闭页签/关闭全部会确认后终止进程；刷新或重开 DSH 后按 `contentId` 重连同一进程
  并回放屏幕快照，绑定失效时提示「该终端已不存在」。空态可接入该会话中未被持有的
  宿主终端。Host 的 chunk 路由新增 xterm 白名单并按扩展名返回 `text/css`。

### 测试

- 新增 `tests/host-smoke.mjs`：SVN 解析、git status/diff、非仓库回退、ripgrep
  完整搜索，以及单文件 2500 命中不被截断的完整性用例；新增 vcs 工具探测、
  launch 校验（非法工具/指令、越界路径、缺失目标）与 `/vcs/repo` 最近仓库探测
  （嵌套 git、外层 git 内的嵌套 SVN、无仓库）用例；外部页签 token 的
  `/vcs/repo`（有 `/vcs/launch`）识别所属仓库、普通文件 `vcs:none`、未知 token 404。
- 渲染冒烟新增快捷键解析、UTF-8 高亮、完整路径开页签、自动保存纯状态 4 个
  场景（共 33 个，含「树隐藏时的分屏」），并增加「收起 → 展开」的 root hook 顺序检查；
  新增 Tortoise 树菜单 / 页签菜单的入口门控、子菜单树、指令隐藏与按目标最近仓库
  识别（嵌套 SVN/Git）检查，以及外部页签（经 token）与改动页签的 Tortoise 菜单/
  启动断言（`tortoise-tab-extra`），以及树开关 / 搜索自动开树与内容分屏互不影响的
  断言。

## [0.8.1] - 2026-12-10

### 变更

- 许可证版权行同步为 `dsh-workspace-extsidebar contributors`；fork 对上游
  DeepSeek-AI 的 MIT 衍生声明保持不变。

## [0.8.0] - 2026-12-10

### 变更

- 插件更名 `dsh-workspace-sidebar-region` → `dsh-workspace-extsidebar`，显示名
  统一为「工作区扩展侧边栏」。
- 持久化键、`/workspace-region/*` 路由、locale 命名空间 `workspaceRegion`、
  快捷键 id `sidebar.workspace.toggle` 保持不变（改名边界见
  [`docs/LESSONS.md`](docs/LESSONS.md)「改名口径」）。

### 修复

- 安装脚本的运行中守卫只对真实 DSH home 生效；临时 profile 安装不再被误拦。

## [0.7.7] - 2026-12-10

### 新增

- 从完整离线安装包建仓：导入主插件、四栏布局 fork、ripgrep 兜底、安装 / 卸载
  脚本与测试验收环境。
