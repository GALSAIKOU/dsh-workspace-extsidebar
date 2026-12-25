# 工作区侧边栏（第四布局区域）设计方案

> **L2 独立进程现状（2026-12-22）**：Phase 2–5 已全部落地——默认 `./client` 入口为
> 薄壳 `shell-client.js`（跨源 iframe / 可选 Desktop webview + 回退 / 远程同源代理 + 独立窗口降级），
> 工作台 UI 在 daemon 独立进程的 `standalone/` 运行，Host 仅注册 `/workspace-region/daemon` 生命周期与
> 代理薄路由；新架构、容器与安全策略、终端桥、持久化迁移/同步与阶段证据见
> `docs/DESIGN-l2-standalone.md`。本文件保留历史完整 UI 的设计定稿与产品契约参考；旧 `client.js` 与
> `verify/render-smoke.mjs` 已从仓库删除。
>
> 插件名（显示名）：**工作区侧边栏**
> 目标布局：`|左侧会话列表|会话区域|右侧会话绑定侧边栏|右侧工作区绑定侧边栏|`
> 文档状态：v1 实现完成并经 B1 工作台化（两层页签 + 只读文件页）；fork + 插件均已构建并链接进 profile
> 推进状态：B1 完成（2026-12-08）；B2–B6 见 `docs/ROADMAP-workspace-workbench.md`
> 调研对象：当前桌面安装的 DSH（`DSH_PROFILE=desktop`，核心包位于 `app.asar/dsh/node_modules/@deepseek-ai/`，以下引用均指该安装）

---

## 0. 结论摘要

1. **当前三栏布局的绑定机制**：`@deepseek-ai/dsh-client-ui-layout` 的 `AppFrame` 是内置 `root` 槽的**唯一占位者**，它渲染一个硬编码三轨道的 CSS Grid，并声明 `sidebar` / `main` / `rightbar` / `shell.bottom` / `shell.overlay` / `shell.leading` 六个根级子槽。右栏是"轨道（track）不是盒子"：`dsh-client-ui-sidebar-right` 占用 `rightbar` 槽，通过 `ctx.layout.openRightbar(track, fullscreen)` **上报**展示状态，由框架的 `computeColumns` 求解器决定中心列让出多少空间。会话绑定发生在 `rightbar.session`（session 作用域 single 槽）+ `SessionProvider` + `uiSession.adapter.current` 选择链路上。

2. **新增第四区域是否可行**：
   - **纯插件（只靠槽位注入）：不可行。** 根级座位集合在 `AppFrame` 注册时被一次性声明封闭；`root` 槽被 `AppFrame` 独占（注册即整体替换、阴影全部出厂 UI）；客户端模块系统拒绝重复注册核心包工厂（无法包装/替换 `AppFrame`）；布局 store 的动作集合封闭，没有第四轨道 API；且右栏占位者的面板锚定在"列的右缘=窗口右缘"，第四列放在最右侧会与右栏几何契约冲突。
   - **宿主侧配合 + 插件：可行（推荐路径 P1）。** 通过组合补丁/源码检出方式把 `dsh-client-ui-layout` 换为四栏 fork（新增第 4 轨道 `workspacebar` + 根级单占位槽 `workspacebar` + store 字段与 actions + 拖动手柄 + 响应式降级），插件本体占用新槽实现工作区绑定内容。框架自身就有这个先例：`shell.bottom`、`shell.leading` 都是后来在布局包里声明的加法性根级座位。
   - 插件侧的绑定模型、内容、持久化**今天就可以完整设计并实现**（对 `workspacebar` 槽做存在性探测，缺席时优雅降级）。

3. **禁止设计（用户约束 3 的落地）**：第四区域**不得**以任何形式挂靠在现有会话侧边栏上——包括注册 `rightbar`/`rightbar.session`/`sidebar.right.pane.tab*` 任何座位、调用 `ctx.sidebarRight`/`ctx.sidebarRightTabs`/dockkit 的 split/float（在已有侧边栏里"开两个子窗口"仍是同一第 3 轨道）、劫持 `uiSession.adapter.current`（现有 `dsh-workspace-sidebar` 的做法）、读写会话侧边栏的 per-session 持久化键。详见 §4。

---

## 1. 调研：当前页面布局是怎么实现绑定的

### 1.1 三栏框架：`AppFrame`（`@deepseek-ai/dsh-client-ui-layout`）

核心文件（asar 内 `…/dsh/node_modules/@deepseek-ai/dsh-client-ui-layout/src/client/`）：

| 文件 | 职责 |
|---|---|
| `AppFrame.tsx` | 注册进内置 `root` 槽的唯一组件；渲染三轨道 Grid、两个拖动手柄、子槽渲染决策 |
| `columns.ts` | 列宽求解器 `computeColumns()` 与全部宽度常量 |
| `stores.ts` | 根级布局 store（`layoutInfo`：列宽偏好、右栏展示/轨道/全屏上报） |
| `service.ts` | `ctx.layout` 对外动作面（`LayoutController`） |
| `index.ts` | 插件体：一次 `ctx.slots.register({name:'root', …children}, AppFrame)` 完成座位声明 |

**网格是硬编码的三轨道**（`AppFrame.tsx:295-296`）：

```ts
gridTemplateColumns:
  `${cols.sidebar}px minmax(${cols.rightbar === 0 ? 0 : CENTER_MIN}px, 1fr) minmax(0px, ${rightbarMax}px)`
```

`Columns` 类型只有三个字段（`columns.ts:8`）：`{ sidebar: number; center: number; rightbar: number }`。

**求解规则**（`columns.ts:55-64`，常量：`CENTER_MIN=400`、`RIGHTBAR_MIN=300`、`RIGHTBAR_MAX_RATIO=0.7`、`RIGHTBAR_DEFAULT_RATIO=0.45`、`SIDEBAR_MIN/MAX/DEFAULT=264/420/280`、`SIDEBAR_COLLAPSED=56`、`SIDEBAR_DRAWER_BREAKPOINT=768`、`SIDEBAR_AUTO_COLLAPSE=1024`）：

```
s = clamp(sidebar, 264, 420)            // 左栏（折叠时为 56 轨或 0）
available = viewport - s - CENTER_MIN
r = rightbar==0 || available < 300 ? 0 : min(available, clamp(rightbar, 300, viewport*0.7))
center = max(0, viewport - s - r)
```

即：**右栏先收缩（最低 300px），再失去轨道，最后中心才跌破 400px**。左栏永不向中心让步。

**右栏的"轨道不是盒子"模型**（`AppFrame.tsx` 模块文档 + `AppFrame.module.css:264-270`）：`rightbarCol` 是 Grid 第 3 轨道容器，`overflow: visible`；占位者（`ui-sidebar-right`）的面板**锚定在列的右缘（=窗口右缘）**按解析出的正常宽度绘制，轨道只决定中心是否让位。占位者通过 `ctx.layout` 上报 `shown/track/fullscreen` 三个事实，框架据此给轨道宽度、放置拖动手柄（`left = viewport - rightbarWidth`）、处理全屏与过渡动画。

**拖动手柄**：`DragHandle` 组件，指针捕获 + rAF 节流，左栏手柄 `left=cols.sidebar`，右栏手柄 `left=viewport-normal.rightbar`；拖拽写入 store 偏好（`setSidebar`/`setRightbar`）。

**响应式**：`viewport<768` 且无原生标题栏 → 左栏变抽屉（不占轨道）；`<1024` → 左栏自动收为 56px 轨道；抽屉/折叠状态由 `layoutInfo.narrowExpanded` 等覆盖字段管理。

### 1.2 槽位树与声明权（实时证据：`cordis_inspect_query` client `Slots.listSubTree`）

`root` 槽（`replaceRisk: shadows-shipped-ui`，"the one slot the shell itself renders"）下的直接座位：

```
root (single, SlotCore 种子)
├─ shell.overlay      (list, root)     — 全帧浮动层，穿透列容器，默认点击穿透
├─ sidebar            (single, root)   — 整个左栏【被 ui-sidebar 的 SidebarRoot 占用】
│   └─ sidebar.brand.mark / sidebar.footer.action / sidebar.toggle.badge
│     / sidebar.settings / sidebar.workspaces(会话列表浏览器) / …
├─ main               (keyed, root)    — 中央面板，保留键 conversation=会话；其他键=全局面板
├─ rightbar           (single, root)   — 右栏："a track the centre makes room for, or nothing"
│   └─ rightbar.session (single, session) — 会话内容，由根级右栏控制器选择
│       └─ sidebar.right.pane.tab (keyed, session)      — 页签 body（按 kind 分发）
│       └─ sidebar.right.pane.tab.title (keyed, session) — 页签标题 chip
│       └─ sidebar.right.tab.guide (chain, session)      — 引导页链式替换
│       └─ sidebar.right.tab.guide.actions / .entry
│       └─ sidebar.right.tab.menu.item (list, session)   — 页签菜单扩展行
│       └─ sidebar.chat.conversation (single, session)   — 侧边栏内嵌会话
├─ shell.bottom       (single, root)   — 三栏之下的全宽行（默认 composition 为空）
└─ shell.leading      (single, root)   — 窗口 chrome 座位（macOS 红绿灯/重开控件）
```

关键机制（`dsh-client-ui-layout/src/client/index.ts`）：

- **声明即排他渲染权**：布局包在一次 `register()` 里以 `children` 声明上述根级座位；注释原文："registering here replaces the navigation column outright rather than adding to it, and the seats it declares disappear with it"（对 `sidebar` 座而言）。**single 槽的语义是"替换"而非"叠加"**。
- `rightbar` 座的 owner props（`RightbarOwnerProps`）：`{ width, viewportWidth, canShow }` —— 由框架的求解结果live注入。
- 座位的**子槽由占位者自己声明**（如 `rightbar.session` 由 `ui-sidebar-right` 在注册 `rightbar` 时以 `children` 声明）。插件只能向**已声明**的座位注册。
- 加法性座位的先例：`shell.overlay`（list，任何插件可加新 `id` 行）、`shell.bottom`（single，默认空，"The default composition leaves this slot empty"）。**框架增加新区域的官方方式就是在布局包里声明新根级座位**——这正是第四区域缺的那一环。

### 1.3 右栏的会话绑定链路（`@deepseek-ai/dsh-client-ui-sidebar-right`）

- `index.ts` 的 `apply`：提供 `ctx.sidebarRight`（导航/展示控制器）与 `ctx.sidebarRightTabs`（页签类型注册表，分两阶段：类型注册 → body 注册进 `sidebar.right.pane.tab`）。
- 占用 `rightbar` 座（`ctx.slots.inject('rightbar', …)`），同时声明子槽 `rightbar.session`（**session 作用域 single**）并挂 `RightbarRoot`。
- `RightbarRoot.tsx`：为每个保留的 Session 维护独立子树（`SessionProvider session={view.reference}`），非选中会话 `hidden` 但保持挂载；`views` 来自 `uiSession.adapter.current` 的选择同步（`index.ts:168-181`："The Session on screen: the selected one while the Conversation fills the main column"）。
- **右栏内容天然属于"屏幕上这个会话"**：展开按钮在会话头 `conversation.session.header.corner` 座（`ExpandButton.tsx`）；页签、拆分、浮动全部在 dockkit（`@deepseek-ai/dsh-client-ui-dockkit`）的同一内容树内。
- 持久化：`persistence.ts` 用 `localStorage["dsh.sidebar-right.v1.<sessionId>"]` 存每个会话的页签/布局；第三方 `dsh-better-sidebar` 用自己的 `dsh-sidebar:v1:<sessionId>`。**都是 per-session 键域**。

### 1.4 客户端模块系统与插件行（`@deepseek-ai/dsh-client-modules`）

- 浏览器侧是惰性 CJS 模块表：插件包先以 `window.__ModuleLoader__.load({id, factory})` **注册工厂**，首次 import 时才物化执行（`manifest.ts` 模块文档）。
- 包的 `dsh.client` 声明（`platform`/`immediately`/`inject`/`external`）被宿主合成为 boot graph 行（`WebBootEntry`），与核心包行同一张表。
- **重复注册拒绝**（`system.ts:166-180`）：`register()` 对已存在的模块 id 直接抛 `duplicate factory registration`；bootstrap 模块（布局包属于 boot 早期批次）"replacing bootstrap module requires a page reload" 且仅对 HMR 失效行开放。**插件无法包装或替换 `AppFrame` 模块。**
- 运行时解析分支顺序：seed word → shell 实例 → 记忆化记录 → graph 行 → 已注册工厂 → 否则抛错。插件只能注册**自己的包名** id。

### 1.5 现有相关插件做法盘点（为什么它们都不是第四区域）

| 插件 | 做法 | 区域数 |
|---|---|---|
| `dsh-workspace-sidebar`（会话级，勿参考其设计） | 劫持 `ctx.uiSession.adapter.current.getSnapshot`，把右栏的"当前会话"替换为工作区锚定会话；接管 `changes-review` 页签类型；注册 `settings.general.item` 开关。**右栏还是原来那个右栏**，只是内容被换成锚定会话的 | 仍是 3 栏 |
| `dsh-better-sidebar` | 注册 `sidebar.right.pane.tab`/`.title`、`conversation.session.header.utilities`、`shell.overlay`、`settings.section`，自有 `betterSidebar` 服务 + 页签注册表接管；绑定 `layout`/`workspaces`/`uiWorkspace` 读几何与工作区 | 仍是 3 栏（右栏内部增强） |
| `dsh-split-session` | 把**中心列**内容换成 2×2 四会话视图（每窗格经标准 `SessionProvider` 座绑定独立会话，渲染 conversation 包的 `conversation.content` Factory 的 `embedded` 变体） | 仍是 3 栏（中心列内部增强） |
| `dsh-session-tabs` / `dsh-todo-dock` 等 | 会话头/中心列/composer 座的加法扩展 | 仍是 3 栏 |

**共性**：全部第三方插件都在既有座位内做内容增强，没有任何一个能增加 Grid 轨道数。

---

## 2. 第四区域可行性分析

### 2.1 约束清单（每条均有源码证据）

- **约束 A — 根级座位封闭**：`root` 的子槽由布局包一次声明（`ui-layout/index.ts:192-205` 的 `children` 字面量）。插件无法声明新的根级座位；`shell.overlay` 是唯一的加法性根级座位，但它是**浮动层**（"above every column"，默认点击穿透），不占轨道、不让中心让位——不是"区域"。
- **约束 B — `root` 槽被 `AppFrame` 独占**：`root` 是 single 槽，"the one slot the shell itself renders"；注册进 `root` 即整体替换 `AppFrame`（`replaceRisk: shadows-shipped-ui`），所有子座位声明随之消失，等于插件要重写整个外壳（求解器、手柄、响应式、Windows 标题栏/macOS vibrancy 适配、右栏锚定……），且每次 DSH 升级都要重做。**技术上可能，明确不可取。**
- **约束 C — 布局 store 与求解器封闭**：`Columns` 类型三字段、`computeColumns` 只解三栏、store actions 只有 `setSidebar/toggleSidebar/setViewportWidth/setRightbar/openRightbar/closeRightbar/selectPanel/retainMainPanels`。没有"第四轨道"写入面；`ctx.layout` 只会汇报右栏事实。
- **约束 D — 模块系统拒绝替换**：`duplicate factory registration` 使插件无法用自己的 `AppFrame` 覆盖 `@deepseek-ai/dsh-client-ui-layout/client` 的工厂；该包又属 bootstrap 批次，HMR 替换同样被拒。
- **约束 E — 几何契约冲突**：`ui-sidebar-right` 的面板锚定"其列的右缘"，而该右缘在现状下恒等于窗口右缘（`AppFrame.module.css:257-263` 注释："anchors a fixed-width panel to the column's right edge (the frame's edge, which never moves)"）。若在最右侧加第 4 轨而不动锚定逻辑，右栏面板会画到工作区栏的位置上；拖动手柄的 `left=viewport-rightbar` 也需要知道第 4 轨宽度。**必须与框架求解器同源码改动。**

### 2.2 结论

> **纯插件方式实现"真四区域"不可行。** 区域数是框架 Grid 的轨道数属性，不是面板/窗格数属性——在会话侧边栏里开两个拆分窗格或浮动面板（dockkit split/float），甚至整列替换，都仍发生在第 3 轨道之内。

### 2.3 路径对比

| 路径 | 机制 | 真四区域 | 代价/风险 | 结论 |
|---|---|---|---|---|
| **P1 组合补丁换皮布局包（推荐）** | profile patch 层把 `ui-layout` 行指向本地四栏 fork（或源码检出启动直接改 `packages/client/ui-layout`） | ✅ | fork 需跟踪上游 `dsh-client-ui-layout` 变更；name 断言语义/解析优先级需实测验证（见 §6） | **推荐** |
| P2 源码检出启动 | 以 source checkout 启动 DSH 并修改布局包 | ✅ | 需要完整源码检出环境；本机当前只有 asar 安装 | 开发期等价于 P1 |
| P3 `shell.overlay` 悬浮栏 | 全高面板锚定窗口右缘 + 自绘拖拽条 | ❌（不占轨道、遮挡内容、右栏展开时打架） | 违反"区域"定义；与右栏全屏/抽屉模式冲突 | 仅作降级兜底，不交付 |
| P4 `root` 槽整体接管 | 插件注册替换 `AppFrame`，重写整个外壳 | ✅（但等于 fork） | 阴影全部出厂 UI；维护成本远高于 P1 | 否决 |
| P5 会话侧边栏内开子窗口 | dockkit split/float、`sidebar.right.pane.tab` 第二页签类型 | ❌ | 仍是第 3 轨道、仍是会话作用域——正是要禁止的设计 | **禁止**（§4） |

---

## 3. 推荐架构（P1：两段式）

### 3.1 宿主侧：四栏 `AppFrame` fork 规格

fork 为独立包 **`dsh-client-ui-layout-4col`**（仓库 `forks/dsh-client-ui-layout-4col/`；保留上游导出面对外不变：`LayoutController`、`ILayout`、`MainPanelId`、`PanelInfo`；已核实**没有任何包运行时 import 该包的 client 模块**，只有 `import type`，fork 的公开面稳定即可）。

**加载机制（Phase 1 实测确认，三条路都验证过）**：组合补丁方言不允许把已有行的 `name` 改指向别的包（composition-reference："A truthy `name` asserts the existing plugin name rather than renaming it"；`EntryTree.update` 的类型也不含 `name`）；同名包 profile 遮蔽被 `reconcilePackage` 拒绝（"package X resolves from multiple active Loader sources"）；app.asar 头部带逐文件 SHA256 完整性字段、不可重打包。故采用"**禁用核心行 + 插入 fork 行**"的自包含补丁（写在 fork 自己的 `cordis.patch.yml` 里，随 `install_bundle` 一次落地）：

```yaml
- id: ui-layout
  disabled: true
- insert:
    - id: ui-layout-4col
      name: dsh-client-ui-layout-4col
```

证据链：`Entry.update` 对 `disabled: true` 的行立即 dispose fiber（`cordis-plugin-loader/src/config/entry.ts:139-142`）；客户端模块扫描 `processOne` 跳过 disabled 行（`dsh-client-modules/src/index.ts:1046`）→ 核心 client 工厂永不注册、`layout` 服务无重复提供；fork 行经包 `dsh.client` 声明进入同一 boot graph（`graphRow` 按包名键控，`WebBootEntry` 形状与官方行一致）；fiber 激活由服务等待驱动而非树顺序——首个 `inject:['layout']` 的消费者会把 fork 提前拉起，无启动空窗；`@deepseek-ai/dsh-client-store` 由前端 dist 的 `staticModules` 种子注入模块表（`window.__ModuleLoader__` 种子词分支），fork 与核心包走同一 `require` 解析分支，无需自带 store 实现。

1. **`columns.ts`**
   - `Columns` 增加 `workspacebar: number`。
   - 新增常量（初值，可配）：`WORKSPACEBAR_MIN=300`、`WORKSPACEBAR_MAX_RATIO=0.7`、`WORKSPACEBAR_DEFAULT_RATIO=0.3`。
   - `computeColumns` 求解顺序：`s`（左栏）→ `available = viewport - s - CENTER_MIN` → `r`（右栏竞价，规则不变）→ `w`（工作区栏从 `available - r` 竞价，规则同右栏：先缩到 `WORKSPACEBAR_MIN`，再失轨道）→ `center = max(0, viewport - s - r - w)`。
   - **降级顺序**：窄屏时工作区栏**先于**右栏失轨道（第四区域优先级最低）；`<768` 抽屉模式下两右栏均不占轨道。
2. **`stores.ts`**：`layoutInfo` 增加 `workspacebar: number|null`（宽度偏好）、`workspacebarShown`、`workspacebarTrack`；actions 增加 `setWorkspacebar(px)`、`openWorkspacebar(track)`、`closeWorkspacebar()`（对齐右栏三件套；工作区栏无全屏模式——全屏是右栏的专属交互）；内部另加 `setRightSidePair(rightbarPx, workspacebarPx)` 供中间手柄一次提交两栏偏好。
3. **`service.ts`**：`ILayout` 增加 `openWorkspacebar(track)` / `closeWorkspacebar()`。
4. **`AppFrame.tsx`**
   - `gridTemplateColumns` 四轨道：`${cols.sidebar}px minmax(CENTER_MIN,1fr) minmax(0,rightbarMax) minmax(0,wsMax)`。
   - 新增 `WorkspacebarColumn` 容器（`grid-column: 4`，`overflow: visible`，与 `rightbarCol` 同款"轨道不是盒子"语义）。
   - `renderSlot('workspacebar', { width, viewportWidth, canShow })`。
   - 新增两个拖动手柄：右栏手柄 `left = viewport - wsWidth - rightbarWidth`（现状是 `viewport - rightbarWidth`，需减去第 4 轨），工作区栏手柄 `left = viewport - wsWidth`。
   - **中间手柄语义（2026-12-12）**：右栏与工作区栏同时有轨道时，工作区手柄按"转移"处理——拖动同时改两栏偏好（`setRightSidePair` 单次提交，总和守恒），右栏到 300px 下限后工作区栏继续占用中心列，工作区栏到 300px 后手柄停住；没有右栏轨道时保持原来的"工作区栏对中心列"拖拽。`pointerup` 无位移不写偏好，避免把让位后的可见宽度误存为用户宽度。
   - `data-workspacebar-collapsed` 等状态属性供 CSS/主题使用。
5. **槽位声明**（`index.ts` 的 `children` 增加）：
   ```ts
   'workspacebar': { kind: 'single', scope: 'root', owner: WorkspacebarOwnerProps }
   ```
   `WorkspacebarOwnerProps = { width: number; viewportWidth: number; canShow: boolean }`。
   **注意：`workspacebar` 是 root 作用域、不带 session 子槽**——它不属于任何会话，这是与会话栏的本质区别。
6. **右栏锚定兼容**：fork 内确认 `ui-sidebar-right` 面板的"锚定列右缘"在第 4 轨存在时解析为工作区栏的左缘（Grid 语义天然成立）；需处理的是右栏**全屏**覆盖层与第 4 轨的 z-index/留白，以及 macOS 下 `rightbarCol` 背景漆的边界。
7. **快捷键**：`sidebar.workspace.toggle` 由**插件（占位者）**注册——镜像 `sidebar.right.toggle` 由 `ui-sidebar-right` 注册的先例（列的回路归列内容所有者；fork 只保留 `sidebar.left.toggle`）。desktop 初值 `primary+alt+W`、web 初值 `primary+shift+W`，`regions:['page','editable','terminal']`、`modals:['sidebar']`，非 sidebar 模态打开时 pass。
8. **加载机制（已按 §3.1 头部落地）**：禁用+插入自包含补丁；`plugin_manager install_bundle` 以本地目录链接安装；fork 包 `dsh.client{immediately:true, inject:[locale,renderer,session,theme,shortcuts], platform:'web'}` 与核心包声明一致（工厂提前到达）。

### 3.2 插件侧：`dsh-workspace-extsidebar`（本仓库插件）

> 命名说明：仓库已有 `plugins/dsh-workspace-sidebar`（会话级共享方案）。本插件包名/目录用 `dsh-workspace-extsidebar`，显示名"工作区侧边栏"，避免与其混淆；文档中一律称它为"工作区栏"。

**包结构**（遵循 decoration 模板 + `dsh.client` 声明）：

```
package.json          # name=dsh-workspace-extsidebar, dsh.bundle.patch + dsh.client{platform:web}
cordis.patch.yml      # insert 行：id=workspace-extsidebar
index.js              # Host 半入口：inject + apply + 路由表（实现拆在 host/ 模块）
host/                 # Host 半实现：log/wire/router/workspace 共享层 +
                      #   chunks/ripgrep/search-globs + routes/*（按路由组一文件）
vcs.js                # 纯 SVN 文本解析（host-smoke 直接 import，无宿主依赖）
client.js             # Client 半：__ModuleLoader__.load 惰性工厂
locale/zh.json en.json
icon.svg
DESIGN.md（本文件）
docs/DETAIL.md        # 插件详情页
```

**Client 半职责**：

1. **占用新座位 + fork 存在性探测（同一机制）**：`ctx.slots.inject('workspacebar', callback)` 的回调**只在座位被声明后执行**——这既占用座位，也是 fork 存在的权威探测（deferral 已由现有插件实证：`settings.general.item` 等座位的占位者在官方包之后才激活，inject 同样工作）。回调内 `ctx.slots.register({name:'workspacebar', locale:'workspaceRegion'}, WorkspaceBarRoot)`；回调永不执行 → fork 缺席 → `forkPresent` 源保持 false → 插件体不渲染、设置页显示"需要四栏布局 fork"提示。**绝不**退化成往 `rightbar` 里塞内容。
   - 能力探测补充：`ctx.get('layout')` 的 `openWorkspacebar` 是否存在（`layout` 服务由 fork 独家提供，核心包无此方法）。
   - 动态半面的受限 facade 只允许直接访问 `exports.inject` 声明的服务（反例插件注释实证），故插件 `inject:['slots','locale','shortcuts']`，`workspaces`/`uiSession`/`sessions`/`layout` 全部走 `ctx.get(name)` + undefined 检查。
2. **作用域模型**：`workspacebar` 是 root 作用域单占位槽，列内容**不接收 sessionId 标准 prop**（框架只对 session 作用域槽注入会话）。工作区绑定由插件自己推导：
   - 当前工作区 = `workspaces.list.getSnapshot().items`（`WorkspaceView{workspaceId, path, title, sessionIds, createdAt, updatedAt}`）中包含 `uiSession.adapter.current.getSnapshot().key`（`publishMain` 实证的 binding 值字段）的 item。
   - **绑定语义**：同工作区内切换会话 → 列内容不变（这是与会话栏的本质区别）；普通跨工作区导航 → 列内容与宽度整体切换；最近会话列表（`.drs-list`/`.drs-back`）的点击/键盘激活在薄壳中被识别并锁定当前第四栏工作区、宽度与目录，跨工作区点击不切换第四栏（`recentForeignSession`），下一次非最近工作区导航清除锁定；会话属于"未分组" → 空态引导（提示用户把会话放入工作区）。
   - 订阅 `workspaces.list` 与 `uiSession.adapter.current` 的变更（SnapshotStore 自带 subscribe），组件内用 `React.useSyncExternalStore` 订阅最小切片驱动重渲染（不自己扫 DOM、不轮询）。
3. **展示控制与入口位置**（按钮入口的三层设计，主次分明）：
   - **主入口（常驻 chrome）：左侧栏底部的 `sidebar.footer.action` 座。** 该座是 list 作用、root 作用域、`replaceRisk: none` 的**加法性座位**（"Optional actions beside Settings at the sidebar foot"，ui-sidebar 声明），owner 只收 `wide`：左栏展开时渲染完整按钮行，收起为 56px 铁轨时渲染图标。语义匹配——第四栏是 root 作用域、跟随工作区的框架级列，它的开关就必须放在 root 作用域的框架 chrome 上；且该座位在 Settings 旁常驻，不随主面板（会话/全局面板）导航消失。**注册形态**：`{ id: 'workspace-extsidebar.toggle', order: <排在既有行之后>, label, locale }` 的 list 行，渲染为带 `aria-pressed` 的开关按钮（列展开时按下态），tooltip 挂 `sidebar.workspace.toggle` 的快捷键提示。
   - **列内入口（占用者自带）：第四栏列头。** 列头承载工作区标题、路径与**折叠按钮**（镜像右栏在其页签条末端放 presentation switch 的做法：chrome 跟着列走，不占会话头）。这是"从列内收起"的出口。
   - **快捷键（插件侧，占位者所有者）：`sidebar.workspace.toggle`。** 由本插件按 `sidebar.right.toggle` 的既有模式注册（右栏命令归 `ui-sidebar-right`——列的回路归列内容所有者；fork 只保留 `sidebar.left.toggle`），desktop 初值 `primary+alt+W`、web 初值 `primary+shift+W`，`regions:['page','editable','terminal']`、`modals:['sidebar']`，非 sidebar 模态打开时 pass；tooltip 从 `shortcuts.catalog` 按命令 id 查键位做提示（反例插件同款写法）。
   - **明确否决 `conversation.session.header.corner` 作为入口**（三条硬理由）：
     1. **作用域不匹配**——该座是 session 作用域（"The header's far-right corner … for one control"），而第四栏不绑定会话；会话 chrome 不应控制工作区级列。
     2. **single 槽替换语义**——该座是 single 座且 `replaceRisk: shadows-shipped-ui`，我们的注册会**整体替换右栏自己的 ExpandButton**，这正是用户约束 3 要禁止的"依赖/挤占已有会话侧边栏"。
     3. **可见性空洞**——选中全局面板（如插件页）时会话头不存在，入口随之消失；而 footer.action 在所有主面板下常驻。
   - **可选增强（fork 可选项，不进 v1）**：帧右缘 24px 边缘展开标签（浏览器侧栏 peek 式），列收起时显示。右栏今天没有这种先例（它的回路在会话头），故列为 fork 侧增强项评估，不作为交付门槛。
4. **持久化（键域分离，硬性）**：`localStorage["dsh.workspace-region.v1.<workspaceId>"]` 存 `{shown: boolean, width: number|null}`（fork 的布局 store 与右栏一样是瞬态的，宽度偏好由插件按工作区持久化）。
    - 写入：toggle 时写 `shown`；宽度由占位者从座位 owner prop `preference`（fork 透传的原始存储出价）感知落盘——拖拽即写；求解值 `width` 受右栏竞争瞬态影响，明确不落盘。不借任何 store 句柄（`entries()` 归一化后 `options` 为空，拿不到根槽 store；反例插件读右栏状态的做法本就在禁止清单内）。
   - 回放：工作区切换（rebind）时先 `ctx.layout.setWorkspacebar(width)` 再 `openWorkspacebar(true)`，轨道竞价直接用持久宽度。
   - **绝不读写** `dsh.sidebar-right.v1.*`、`dsh-sidebar:v1:*`、`dsh.workspace-sidebar.*`。
5. **列内容（B1 工作台）**：
   - **工作区头**：标题、磁盘路径、会话数、运行中数量。
   - **两层页签**：一级固定类型（文件 / 改动 / Git / 任务 / 终端，显示实例计数）；
     二级实例条（点击切换、× / 中键关闭、拖拽排序、窄列「当前实例 + ▾ 下拉」）。
     实例状态（打开项、激活项、顺序、一级类型）持久化在 `tabs` 字段，切换工作区整体换入。
   - **文件页（只读 + 查看器）**：宿主 `remote.workspaceFiles` 的
     `list/read/search/changes`；懒加载树 + 展开态 + 目录 watch + 全局搜索 + 紧凑模式，
     查看器按扩展名分发（markdown / html 沙箱 / jsonl 卡片 / 文本分页）。
     markdown 渲染器、mermaid 与 xterm 终端运行库走 lazy chunk（host 路由 `/workspace-region/bundle/*`）。
     载体会话 = 工作区最近活跃且 cwd 匹配的会话（工作区作用域无 Session 的兜底，见 §5 风险 1）。
   - **终端页（B5，内建终端）**：宿主 `webTerminals` 服务（`view/close/recover`，结构化
     探测，不声明 inject，缺失时降级提示）；终端体为懒加载 xterm 6.0.0 + addon-fit。
     快照帧 = 完整屏幕（`reset` 后写入），输出帧追加，写入完成后 `acknowledge(revision)`
     放行下一帧；卸载只 detach（进程保留），关闭页签才 `close` 终止进程（需确认：
     居中危险确认弹窗，取消为默认焦点，`Esc`/遮罩可取消）。
     每个实例绑定一个 Session（新建走载体会话），`contentId` 是宿主恢复绑定键，刷新后
     重认同一进程；宿主重启后绑定失效则显示「该终端已不存在」并提供新建。
   - 任务页签名先就位（占位），能力按 ROADMAP B5 接入；改动 / Git 已落地。
6. **设置**：`settings.general.item` 一个开关行（启用/停用第四栏）+ 说明文案（文案里写明需要四栏布局 fork）。
7. **主题与无障碍**：全部颜色走 `--dsw-alias-*` token；文案走 `ctx.locale`（`workspaceRegion` 命名空间，zh/en）；不引入宿主原语包依赖（自绘控件，复制宿主 markup/CSS 模式）。破坏性或会丢弃状态的确认统一走 `ConfirmDialog`（全窗遮罩 + 居中卡片，危险操作带警告图标与危险色边框，取消默认聚焦，`Esc`/点遮罩取消，操作进行中不可关闭），不再使用顶部/底部内联确认条。
8. **Host 半**：B1 为空（`apply(){}` 占位）。B3 起承载自建写路由（fs/git/archive），届时用 `webServer.register` + Host 头围栏 + 路径包含检查，并把契约写入 `docs/DEVELOPMENT.md`。0.9.x 起 `index.js` 只保留入口与路由表，实现拆分到 `host/` 模块（共享层 + `routes/` 按路由组一文件）。

### 3.3 与现有 `dsh-workspace-sidebar` 的关系

两者语义正交：它共享"会话侧边栏的页签布局"（第 3 轨道内、per-workspace 锚定会话）；本插件提供"独立第四轨道"（per-workspace 内容）。可共存；设置页文案应说明差异，避免用户混淆。**本插件不依赖、不调用、不修改它。**

---

## 4. 禁止设计（约束 3 的落地）

### 4.1 为什么"会话侧边栏里开两个子窗口"不是第四区域

dockkit 的拆分窗格（split pane）与浮动面板（float）都发生在 `rightbar` 这**一条 Grid 轨道**内、`ui-sidebar-right` 的**同一个内容树**里（`SidebarRight.tsx` 模块文档原文："Floating panels remain in the same content tree"）、同一个 **session 作用域 store** 下。框架的轨道数仍是 3。判定"真四区域"的唯一标准是**框架 Grid 的独立轨道数**，不是窗格数。

### 4.2 禁止清单（本插件在任何版本中不得出现）

| # | 禁止项 | 机制理由 |
|---|---|---|
| 1 | 注册 `rightbar` / `rightbar.session` 座 | single 槽注册即**整体替换**出厂占位者，且其声明的子槽随之消失；即使替换成功仍是第 3 轨道 |
| 2 | 注册 `sidebar.right.pane.tab` / `.tab.title` / `.tab.guide` / `.tab.menu.item` | 这些是会话侧边栏的**内部扩展面**，属于同一区域 |
| 3 | 调用 `ctx.sidebarRight` / `ctx.sidebarRightTabs` / dockkit split/float | 会话侧边栏控制器与页签域；split/float 仍在第 3 轨道 |
| 4 | 劫持/包装 `ctx.uiSession.adapter.current.getSnapshot` | `dsh-workspace-sidebar` 的会话级方案根基；破坏"当前会话"语义，波及全 UI |
| 5 | 读写 `dsh.sidebar-right.v1.*` / `dsh-sidebar:v1:*` | 会话侧边栏的 per-session 持久化域 |
| 6 | 通过 `ctx.layout.openRightbar` 为自己占轨道 | 右栏轨道是会话侧边栏的；借用即嵌套 |
| 7 | 注册 `root` 槽替换 `AppFrame` | 整体接管外壳（约束 B），维护性不可接受 |
| 8 | 在 `shell.overlay` 画"假第四栏" | 浮动层不占轨道、遮挡内容，不满足区域定义（仅允许用于 toast/徽标级装饰） |

### 4.3 真四区域验收门槛（设计审查 + 运行时自检）

1. 帧 Grid 有 **4 条轨道**（DevTools 计算样式可见 `grid-template-columns` 四段）。
2. 收起第 3 列（会话侧边栏）时，**第 4 列仍在**（轨道独立存在）。
3. 第 4 列内容**不随会话切换刷新**，只随工作区切换刷新；同工作区内换会话时其内部状态（选中页/滚动）保持。
4. 第 4 列宽度独立可调、独立持久化，键域为 `dsh.workspace-region.v1.<workspaceId>`。
5. 会话侧边栏的页签数/拆分/浮动行为与未安装本插件时**完全一致**（零侵入）；`conversation.session.header.corner` 的占位者仍是右栏 ExpandButton（入口不得挤占它）。
6. 第四栏开关在左栏铁轨态（56px）、全局面板选中、无工作区空态下均可达（footer.action 常驻 + 快捷键）。
7. 运行时自检：插件 `apply` 时断言自己**拥有** `workspacebar` 座；并断言 `rightbar` / `rightbar.session` 及 `sidebar.right.pane.tab*` 座上**没有任何本插件的注册**。占位者条目的加载器归一化形状是 `{ options: {}, locale, registrant }`（`name`/`inject` 不保留），所以身份一律用顶层 `entry.locale === NS`（`workspaceRegion`，本插件独有）判定。注意**不得**断言 `ctx.get('sidebarRight')` 等官方右栏面不存在——那些面在每个客户端都存在（被出厂右栏自身使用），断言其缺失会误报失败。自检失败则置 `broken` 停用渲染并记录诊断。

---

## 5. 实施计划

| 阶段 | 内容 | 产出/验收 |
|---|---|---|
| 0 | 本设计方案确认 | 用户确认 P1 路径与命名 |
| 1 | 宿主侧 fork 落地机制验证 | ✅ 完成：禁用+插入自包含补丁（§3.1 头部证据链）；`defineStore` 走 shell 种子模块；install_bundle 本地目录链接 |
| 2 | 布局 fork：四轨求解 + `workspacebar` 座 + store/actions + 手柄 + 响应式 + 快捷键 | ✅ 完成（`forks/dsh-client-ui-layout-4col`，v0.3.0-rc.5.4col.1；2026-12-15 重基线到宿主 0.3.0-rc.2：inertProps/拖拽 0 位移守卫合流/sidebarOccupied/宽度持久化/主题样式观察器；2026-12-21/24 核对上游 `dsh-client-ui-layout` 在 rc.2→rc.5 字节一致，无新增移植项，版本号随宿主同步；此前 .3 批次的中间分隔条转移式拖拽保留）；四栏渲染/右栏回归/窄屏降级真机验证通过 |
| 3 | 插件骨架：包 manifest、patch、locale、icon、设置开关、存在性探测与降级、`sidebar.footer.action` 入口按钮（含铁轨图标态） | ✅ 完成（`packages/dsh-workspace-extsidebar`）；设置页/侧栏底/无 fork 降级真机验证通过 |
| 4 | 插件内容：工作区信息卡 + 会话列表 + 打开/切换联动 | ✅ 完成（占位者让位语义 + 让步态 UI）；绑定语义验收（§4.3 第 2、3 条）通过 |
| 5 | 持久化与宽度联动 | ✅ 完成（`dsh.workspace-region.v1.<workspaceId>` 键域；占位者从 `preference` prop 驱动落宽，toggle 时落 shown；求解值不落盘）；验收第 4 条通过（重开保持） |
| 6 | 主题/无障碍/文案审查 + 真机验证（新会话、窄窗、抽屉模式、右栏全屏组合） | ✅ 完成：§4.3 七条验收门全部通过；窄窗同开两栏让位语义与提示可见；拖拽钳位缺陷（卡死 pointer capture）已修复并回归 |
| 7 | **B1 工作台化**：两层页签 + 实例系统 + 只读文件页（`remote.workspaceFiles`）+ 列宽最小 300 | ✅ 完成并真机验证（2026-12-08）：`tabs` 持久化、载体会话、懒加载树 / watch / 搜索 / 紧凑模式 / 文本预览、实例拖拽排序与窄列退化；树/展开/打开/预览/关闭/搜索实测通过 |
| 8 | **B2 预览器与大文件**：markdown（chunk + TOC + Mermaid）、html 沙箱、jsonl 卡片、文本分页、lazy chunk 路由 | ✅ 完成并真机验证（2026-12-08）：`/workspace-region/bundle/*` host 路由 + markdown/mermaid chunk；四类查看器与分页实测通过；mermaid 运行时渲染出图 |

## 6. 风险与未决验证项

1. ~~**fork 加载机制**~~（已解决，§3.1 头部）：改指向（name 断言）、同名遮蔽（reconcilePackage 拒绝）、asar 重打包（逐文件 SHA256）三条全部证伪；落地为"禁用核心行 + 插入 fork 行"自包含补丁。残余风险仅为 DSH 升级后 fork 需人工同步上游布局包变更（§6.2）。
2. **fork 维护成本**：DSH 升级后 `dsh-client-ui-layout` 变更需人工同步进 fork；patch 层在升级后仍指向 fork（行 id 不变），但 fork 与上游的代码差会累积。缓解：fork 尽量只做加法（四轨求解、新座、新 actions），不改动既有三轨逻辑。
3. **右栏全屏 × 第 4 轨**：右栏全屏时其覆盖层应盖住第 4 轨还是停在第 3 轨右缘——需视觉决策（建议：全屏覆盖整个帧，第 4 轨在下方保留，与"fullscreen 保留底层轨道"的既有语义一致）。
4. **窄屏降级顺序**：工作区栏先失轨道后，`canShow` 组合规则（两右栏同时争抢 `available`）需实测 1024–1440px 区间。
5. **与 `dsh-better-sidebar` 等右栏增强插件的兼容**：它们绑定 `layout` 服务与右栏几何；第四轨不改变 `ctx.layout` 既有方法签名（只增不减），理论上兼容，需实测。
6. **`dsh-workspace-sidebar` 共存**：两者设置项语义不同，需在文案中显式区分；若用户同时开启，工作区栏显示工作区内容、会话栏显示锚定会话内容——可接受，但需实测无相互劫持。

---

## 附录 A：证据文件清单（本次调研依据）

| 事实 | 来源 |
|---|---|
| 补丁方言 name 断言语义（禁用改指向） | dsh-doc skill `references/composition-reference.md`（Loader patch dialect 节） |
| `disabled` 行 dispose fiber / 扫描跳过 | asar `cordis-plugin-loader/src/config/entry.ts:139-142`；`dsh-client-modules/src/index.ts:1043-1070` |
| boot graph 行合成与 `dsh.client` 扫描 | asar `dsh-client-modules/src/index.ts`（`resolveMeta`/`graphRow`/`orderByModuleGraph`/`ClientModuleRegistry`） |
| `dsh-client-store` 为 shell 种子模块 | 前端 dist `qJ()` staticModules 含 `@deepseek-ai/dsh-client-store`；核心 `lib/client.js` 的 `require` 实证 |
| 动态半面受限 facade（`ctx.get` + `inject` 声明） | 客户端 Builtin.listBuiltins（ctx/React/host/styles/console）；反例插件 client.js:896-928 注释实证 |
| `WorkspaceView`/`WorkspaceBaseline`/`SessionTarget`/`SessionListState` 形状 | asar `dsh-api-workspace-controller/src/types.ts`、`dsh-api-session-controller/src/client/contract/sessions.ts`、`.../sessions/service.ts` |
| `uiSession.adapter.current` binding 值 `.key` | asar `dsh-client-ui-session/src/client/index.ts` `publishMain`（`this.current.value.key`） |
| `uiWorkspace.openSession(sessionId)` 调用实证 | asar `dsh-client-ui-workspace/src/client/index.ts:191` |
| 列占位者面板锚定 markup（width + 右侧锚定） | asar `dsh-client-ui-sidebar-right/src/client/shell/SidebarRight.tsx`（panel style） |
| 插件包 manifest/patch/包装工厂形状 | 安装目录 `dsh-workspace-sidebar/{package.json,cordis.patch.yml,client.js}`（`__ModuleLoader__.load` + `{inject,apply}`） |
| 三轨 Grid 与模板字符串 | asar `@deepseek-ai/dsh-client-ui-layout/src/client/AppFrame.tsx:295-296` |
| 列宽求解与常量 | 同包 `src/client/columns.ts:11-64` |
| 根槽注册与六座位声明 | 同包 `src/client/index.ts:192-205`（含 `children` 字面量） |
| single 槽"注册即替换"语义 | 同包 `src/client/index.ts:70-77`（`sidebar` 座 SlotMap 注释） |
| 右栏轨道模型与锚定 | `AppFrame.tsx:1-16` 模块文档；`AppFrame.module.css:257-270` |
| 布局 store/actions 封闭集合 | 同包 `src/client/stores.ts:16-147` |
| `ctx.layout` 面 | 同包 `src/client/service.ts:28-54` |
| 右栏占位者模式与会话绑定 | `@deepseek-ai/dsh-client-ui-sidebar-right/src/client/index.ts:200-318`、`shell/RightbarRoot.tsx`、`shell/SidebarRight.tsx:1-31` |
| 右栏扩展面（页签/引导/菜单） | 同包 `src/client/contract/slots.ts:41-107` |
| 会话级持久化键域 | 同包 `src/client/persistence.ts`（`dsh.sidebar-right.v1.<sessionId>`） |
| 模块工厂重复注册拒绝 | `@deepseek-ai/dsh-client-modules/src/client/system.ts:166-180` |
| boot graph 与 `dsh.client` 声明 | 同包 `src/client/manifest.ts:52-68, 173-193` |
| 实时槽位树（含占位与作用域） | `cordis_inspect_query` client `Slots.listSubTree`（本次会话快照） |
| 客户端可用服务面 | `cordis_inspect_query` client `Service.listService`（layout/locale/sessions/slots/theme/timer/uiWorkspace/workspaces） |
| 会话级共享插件（反面教材） | 安装目录 `…/node_modules/dsh-workspace-sidebar/client.js`（劫持 `current.getSnapshot`、探测 `rightbar` 座） |
| 右栏增强插件（同区域先例） | 安装目录 `…/node_modules/dsh-better-sidebar/lib/client-registry.js`（绑定 `sidebar.right.pane.tab*`、`sidebarRightTabs` 等） |
| 中心列四窗格先例 | 安装目录 `…/node_modules/dsh-split-session/README.md` |
| 插件包/补丁格式先例 | 安装目录 `…/node_modules/dsh-workspace-sidebar/package.json` + `cordis.patch.yml` |
| 组合补丁方言 | dsh-doc skill `references/composition-reference.md`（Loader patch dialect） |
| UI 插件规范 | dsh-doc skill `references/ui-plugin.md`、`references/practices.md` |

## 附录 B：目标布局示意

```
┌────────┬──────────────────────┬──────────────────┬──────────────────┐
│ sidebar│        main          │   rightbar       │   workspacebar   │
│ (会话   │  (conversation /     │ (会话绑定侧边栏   │ (工作区绑定侧边栏 │
│  列表)  │   全局面板)           │  会话作用域)      │  工作区作用域)    │
│ 264-420│  ≥400 (CENTER_MIN)   │  300~70% viewport│  280~40% viewport│
└────────┴──────────────────────┴──────────────────┴──────────────────┘
   轨道 1        轨道 2                轨道 3              轨道 4（新增）
   拖拽手柄 ↑     求解让步顺序：工作区栏先失轨道 → 右栏收缩至 300 → 右栏失轨道 → 中心跌破 400
```
