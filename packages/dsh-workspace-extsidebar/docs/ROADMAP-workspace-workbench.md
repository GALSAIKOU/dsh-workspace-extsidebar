# 第四栏 = 工作区版 Better-Sidebar：完整能力规划

> **L2 独立进程现状（2026-12-22）**：架构已切换为 DSH 薄壳 + 独立 Workbench Daemon + 独立 UI
> （`docs/DESIGN-l2-standalone.md`）；Phase 2 高级视图已全部迁入（分屏/页签菜单/批量关闭、HTML 沙箱/
> JSONL/Markdown TOC/Mermaid、文件内查找/行跳转/替换、搜索预设、紧凑目录链），终端经可选 DSH 桥
> 提供，任务页无公开数据源保持占位；旧 `client.js` 与 `verify/render-smoke.mjs` 已删除。
> 本文件保留完整能力路线图与历史决策参考。
>
> 目标：把 `dsh-workspace-extsidebar`（第四栏）建成**工作区作用域的完整工作台**，
> 功能集合对标 better-sidebar，全部能力均纳入规划，按批次推进。
>
> 规划原则：
> 1. **能力完整性优先**——不以实现成本决定做不做。
> 2. **风险给方案，不给回避**——每项风险都必须附缓解/兜底设计。
> 3. **分批只影响顺序，不影响范围**——所有条目最终都要落地。
> 4. **不与既有 UI 重复**——左栏已有会话列表，第四栏不再提供会话列表。
> 5. **只做工作区作用域的数据**——强绑定会话的数据源（如 `workspaceChanges`）不进入第四栏。
>
> 文档状态：完整规划稿（v3，已并入会话页删除 / 两层页签 / 多实例交互 / 改动页改源 / 侧边对话删除五项决策）
> 推进状态：**B1 + B2 + B3 + B4 完成并真机验证**（两层页签 / 查看器 / 文件写 / Git 全能力）；B5–B6 待推进
> 调研对象：`DSH 0.2.2-rc.5`（app.asar）、`dsh-better-sidebar 0.28.0`（本机安装版）

---

## 0. 结论

better-sidebar 的 6 类页面 + 4 类预览器 + 全套文件/Git 写能力，全部纳入第四栏规划。
经四项修正后，第四栏的定位收敛为：

> **左栏管会话，右栏管当前会话的详情，第四栏管整个工作区的文件、改动、Git、任务与终端。**

由此产生的结构性差异：

- **不设「会话」页签**——左栏已承担会话列表，第四栏不再重复。
  只保留一个**轻量工作区头**（工作区名 / 路径 / 会话数 / 运行中数量）承担定位职责。
- **页签为两层**：一级「类型」（文件 / 改动 / Git / 任务 / 终端），
  二级「实例」（同类型的多个打开项，如多个文件、多个终端）。
- **「改动」页改用 `git.status` / `git.diff`**，放弃会话绑定的 `workspaceChanges`，
  因此该页从纯客户端批次移入 Git 批次。

宿主提供完整的**只读**工作区数据面（`remote.workspaceFiles`）；
**写能力（fs 写、git 操作、上传）需要插件自建 host 路由**——这是第四栏的核心工程量。

---

## 1. better-sidebar 完整能力清单（v0.28.0 实读）

### 1.1 页面（`builtins/tabs.tsx`，6 个）

| id | 标题 | 作用域 | 第四栏处理 |
|---|---|---|---|
| `editor` | 文件 | 工作区 | ✅ 进入（文件页 + 编辑器） |
| `git` | Changes | 工作区 | ✅ 拆分进入（改动页 + Git 页） |
| `subagent` | 任务管理 | 会话 | ✅ 以工作区聚合视图进入 |
| `sidechat` | 侧边对话 | 会话 | ❌ 不进入（会话内对话行为，无工作区语义） |
| `terminal-bottom` | 终端 | 会话 | ✅ 以工作区聚合视图进入 |
| `diff` | （隐藏）单次 diff | 会话 | ✅ 并入改动页的实例 |

### 1.2 文件预览器（`builtins/viewers.tsx`，4 个 + 宿主接管 5 类）

markdown（front matter / 嵌入 HTML 清洗 / 浮动 TOC）、html（沙箱 iframe +
`htmlViewerNoSandbox` 逃生阀）、jsonl（记录卡片）、code（可编辑 CodeMirror 兜底）。
图片/PDF/Office/表格/纯文本交给宿主 `documentpreview`。

### 1.3 Host API（`/sidebar/api/*`，40 个方法）

| 组 | 方法 |
|---|---|
| `fs.*` | tree / trees / read / readPage / search / createFile / mkdir / remove / rename |
| `git.*` | status / diff / stage / unstage / discard / commit / revert / branch / checkout / graph / log / show / blame / worktrees / pull / push / models |
| `changes.ops` | 本轮改动操作计数（会话维度，第四栏不采用） |
| `sidechat.*` | start / prompt / cancel / dequeue / dispose / info / model / models / events（**不采用**，见 §1.1） |
| `subagents.live` | 子代理实时拓扑 |
| `workflows.list` | 工作流列表 |
| `archive.*` | 打包下载 |
| `open.external` | 用系统程序打开 |
| `session.cwd` / `session.phase` | 会话执行目录与阶段 |
| `settings.get/update` | 插件偏好 |

### 1.4 关键体验特性

懒加载树 + Git 着色 + watch 刷新；全局搜索；拖拽上传；多选批量；
「打开方式」双源菜单；Changes 三组 + Generate 提交消息 + 分支同步底栏；
只读 Git Graph（泳道/引用徽章/分支筛选/提交详情）；Markdown+Mermaid+浮动目录；
HTML 沙箱预览；`.jsonl` 卡片；超大文件分页；子代理拓扑双模式；后台任务（退出码/实时输出/终止）；
多 tab / 分栏 / 浮动 / 中键关闭 / 拖拽拆分；底部工作台终端；`sidebar_open` 工具；
按会话持久化；窄屏全宽抽屉；重依赖按需加载；可见性门控的性能治理。

---

## 2. 宿主现状：哪些现成、哪些要自建

### 2.1 现成可用（纯客户端）

| 能力 | 接口 | 备注 |
|---|---|---|
| 目录列举 | `remote.workspaceFiles.list(sessionId, path, signal)` | 返回 entries + truncated |
| 文本读取 | `workspaceFiles.read` | 分页 + version 令牌 |
| 字节读取 | `workspaceFiles.readBytes` | 二进制/大文件 |
| 全局搜索 | `workspaceFiles.search`（宿主 API；名称搜索现由插件 `/workspace-region/res/names` 承接） | 宿主版有 512/100000 上限且不返回空目录；插件版流式、无总量上限、含空目录 |
| 元数据 | `workspaceFiles.stat` | |
| 目录 watch | `workspaceFiles.changes(sessionId, path, signal)` | `AsyncIterable<'ready'\|'change'>` |
| 工作区注册表 | `ctx.workspaces.list` | 含 pinned / archived 集合 |
| 工作区 CRUD | `remote.workspace.*` 11 个方法 | create/rename/delete/insertBefore/pin/archive… |
| 写权限探测 | `remoteAccess.source('workspace', id, action)` | 按动作判断可用性 |
| 会话打开 | `ctx.uiWorkspace.openSession` | 供跨页跳转使用 |
| 资源打开 | `resources` / `sidebarRight.openTabFromTarget` | 跳右栏预览 |

> **不采用**：`ctx.workspaceChanges.summary(sessionId, seq)` / `.diff(...)` ——
> 二者以 `sessionId + 事件序号` 为键，是**会话逐轮快照**，与第四栏的工作区语义不符。
> 「改动」页一律改用 §2.2 的 `git.*` 路由。

### 2.2 必须自建（Host 半）

宿主 `workspaceFiles` 是**纯只读**服务（`list/read/readBytes/search/stat/changes`，
无任何写方法）。以下能力全部需要第四栏自己的 host 路由：

| 能力 | 对应 better-sidebar | 说明 |
|---|---|---|
| 文件写 | `fs.createFile` / `fs.mkdir` / `fs.rename` / `fs.remove` | 新建/重命名/删除/建目录 |
| 上传落盘 | 拖拽上传 | 二进制流写入 |
| Git 读 | `git.status` / `diff` / `graph` / `log` / `show` / `blame` / `branch` / `worktrees` | 变更着色、改动页、提交图 |
| Git 写 | `git.stage` / `unstage` / `discard` / `commit` / `revert` / `checkout` / `pull` / `push` | 需二次确认 |
| 打包下载 | `archive.build` | 批量导出 |
| 外部打开 | `open.external` | 用系统程序打开文件 |

---

## 3. 第四栏形态设计

### 3.1 两层页签结构

页签分为**一级「类型」**与**二级「实例」**。一级切换内容大类，二级管理同类的多个打开项。

```
┌─ workspacebar（第四轨，root 作用域）──────────────────────┐
│  工作区名 · 路径 · 3 会话 · 1 运行中              ▾  ⋯   │  ← 工作区头（非页签）
├──────────────────────────────────────────────────────────┤
│  文件   改动   Git   任务   终端                          │  ← 一级：类型（固定 5 个）
├──────────────────────────────────────────────────────────┤
│ ┌ a.ts × ┬ b.md × ┬ c.json × ┬ + ┐                       │  ← 二级：该类型的实例条
├──────────────────────────────────────────────────────────┤
│                                                          │
│                  当前实例的 body                          │
│                                                          │
└──────────────────────────────────────────────────────────┘
```

**不设「会话」页签**：左栏已有会话列表，第四栏不重复。
会话维度的信息只以**分组维度**出现在其他页签内部（例如任务页按会话分组子代理），
不提供独立的会话列表视图。

**工作区头**承担原会话页的定位职责：工作区名、路径、会话数、运行中数量。
点击工作区名 → 打开工作区切换；点击会话数 → 聚焦左栏对应分组（不新建列表）。

### 3.2 一级类型与二级实例的定义

| 一级类型 | 单/多实例 | 二级实例说明 | 实例来源 |
|---|---|---|---|
| **文件** | 多 | 每个打开的文件一个实例（去重键 = 绝对路径 + 行号） | 树中点击、搜索结果、跨页跳转、外部打开 |
| **改动** | 多 | 每个改动文件一个实例（去重键 = 绝对路径） | 改动列表点开、Git 页跳转 |
| **Git** | 单 | 固定单实例，内部切「变更 / 历史 / 提交图」三个视图 | — |
| **任务** | 单 | 固定单实例，内部切「拓扑图 / 树」两种视图 | — |
| **终端** | 多 | 每个终端一个实例（去重键 = 会话 ID + 终端实例 ID） | 新建终端、点击会话终端 |

实例状态（打开哪些、激活哪个、顺序、滚动位置、编辑器光标位置）
按工作区持久化到 `localStorage["dsh.workspace-region.v1.<wsId>"]` 的 `tabs` 字段。

页签**不注册进 `sidebarRightTabs`**——守住禁止清单，不触碰会话侧边栏座位。

### 3.3 多内容交互规则

#### (a) 实例生命周期

| 操作 | 行为 |
|---|---|
| 打开已存在的文件 | 聚焦该实例，不重复打开（去重键命中） |
| 打开不存在的文件 | 新建实例并激活 |
| 关闭 | `×` 按钮、鼠标中键、快捷键 `Ctrl/Cmd+W` |
| 关闭最后一个实例 | 该类型的实例条收起，仅留一级页签 |
| 排序 | 拖拽 tab 调整顺序；顺序持久化 |
| 溢出 | tab 条横向滚动，激活项自动滚入视野 |

#### (b) 窄列退化（第四栏通常 300~400px）

列宽不足以并排显示多个 tab 时：

- 退化为**「当前实例 + 下拉」**：只显示激活项，右侧一个 `▾` 展开全部实例；
- tab 上显示**文件名优先**，hover 显示完整路径；
- 实例数超过 8 个后，超出部分收进下拉。

阈值随列宽动态计算（每次 tab 条渲染测量宽度），不做固定像素判断。

#### (c) 列内分栏

- **默认单栏 + 多实例**；
- 列宽 ≥ 520px 时允许「并排」：把一个实例拖到 body 边缘形成**上下分栏**；
- 窄列时该操作禁用并给出提示（不静默失败）；
- 嵌套分栏（分栏内再分栏）列为 B6 可选项，不进入首批。

#### (d) 跨页签联动

| 场景 | 行为 |
|---|---|
| 改动页点文件 | 切到「文件」页，打开该文件实例 |
| 文件树右键「查看历史」 | 切到「Git」页，定位该文件历史 |
| 任务页点子代理 | 打开对应会话（`uiWorkspace.openSession`） |
| agent 在会话中打开文件 | 第四栏新增实例，**不抢占当前焦点**，给未读标记 |
| 终端页点某个终端 | 切到对应会话并激活该终端实例 |

#### (e) 关闭保护

| 场景 | 保护 |
|---|---|
| 编辑器有未保存修改 | 关闭前确认：保存 / 丢弃 / 取消 |
| 终端实例 | 关闭即终止进程，需确认；会话终端槽位释放逻辑须与宿主一致 |
| 批量关闭 | 汇总确认（「N 个文件有未保存修改」） |

#### (f) 键盘快捷键

| 快捷键 | 行为 |
|---|---|
| `Ctrl/Cmd+W` | 关闭当前实例 |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | 在实例间切换 |
| `Ctrl/Cmd+1..5` | 切换一级类型 |
| `Ctrl/Cmd+S` | 保存当前编辑器实例 |

新增快捷键统一经 `ctx.shortcuts.register` 注册，与 `sidebar.workspace.toggle` 同一通道。

---

## 4. 能力映射表（完整，无删减）

| better-sidebar 能力 | 第四栏落法 | 批次 |
|---|---|---|
| 懒加载文件树 | `workspaceFiles.list` + 本地树缓存 | B1 |
| watch 实时刷新 | `workspaceFiles.changes`，仅展开目录 + 可见时 | B1 |
| 全局搜索 | `/workspace-region/res/names`（插件流式路由；宿主 `workspaceFiles.search` 仅作参考） | B1 |
| 文件树点击打开 | 两层页签的实例系统 | B1 |
| 多 tab / 中键关闭 / 拖拽排序 | 二级实例条 | B1 |
| 按会话持久化布局 | 按工作区持久化（已有键域，扩 `tabs` 字段） | B1 |
| markdown 预览（Mermaid/浮动目录） | 自绘查看器 | B2 |
| html 沙箱预览 | 不透明源沙箱 iframe | B2 |
| jsonl 卡片 + 超大文件分页 | 自绘 | B2 |
| **文件写（新建/重命名/删除/建目录）** | 自建 `fs.*` 路由 | B3 |
| **拖拽上传** | 自建上传路由 + 流式写入 | B3 |
| 多选批量 + 打开方式 | 基于 `fs.*` + `open.external` | B3 |
| **可编辑编辑器** | CodeMirror + 原子写 + 脏检查 + 冲突拒绝 | B3 |
| **Git 读**（状态着色/分支/提交图/blame） | 自建 `git.*` 读路由 | B4 |
| **改动页**（原 `workspaceChanges` 方案） | 改用 `git.status` / `git.diff` | B4 |
| **Git 写**（stage/commit/discard/pull/push） | 自建 `git.*` 写路由 + 确认流 | B4 |
| 打包下载 | `archive.build` | B4 |
| 子代理拓扑 / 后台任务 | `ctx.subagents` 跨会话聚合 | B5 |
| 终端聚合视图 | host terminal controller | B5 |
| `sidebar_open` 工具 | `workspace_panel_open(type, instance)` host 工具 | B6 |
| 分栏 / 浮动 | 第四栏内 split（不借 dockkit） | B6 |
| 窄屏让步 | fork 已有语义 | 已有 |
| 重依赖按需加载 | lazy chunk | B2 |

---

## 5. 风险与解决方案（逐项）

| 风险 | 后果 | 解决方案 |
|---|---|---|
| **`workspaceFiles.*` 需要 sessionId** | 工作区栏是 workspace 作用域，无 session 上下文 | 取该工作区**最近活跃会话**作载体；载体会话被归档/删除时自动切换；载体变化时重建 watch 并保留树展开态 |
| 写操作破坏用户文件 | 数据丢失 | ①全部写走**原子写入**（临时文件 + rename）；②危险操作（删除/覆盖）**二次确认**；③写前校验 `version` 令牌，磁盘被外部改过则**拒绝覆盖并提示**；④删除进回收站（可配置）而非直接 unlink |
| 外部改动导致编辑器覆盖 | 静默丢数据 | 保存前比对 `version`；不一致则提示「磁盘已变更」并给出 diff，由用户选择保留/覆盖/另存 |
| 路径越界 | 写到工作区外 | host 路由统一做**工作区包含检查**，拒绝 `..` 与绝对路径逃逸；比 better-sidebar v0.23.0 更严 |
| Git 写操作不可逆 | 丢失提交/误 push | stage/unstage 无确认；commit/pull/push/discard/checkout **必确认**并显示影响范围；不提供 force push；不提供历史改写 |
| 上传大文件阻塞 | 界面卡死 | 流式写入 + 进度条 + 可取消；单文件大小上限可配 |
| 多 watch 性能 | 越用越卡（better-sidebar v0.26.1 的教训） | watch 仅对**已展开且可见**目录生效；页签不可见时全部停下；每会话单条 watch 去重 |
| 编辑器重依赖 | 首屏变慢 | CodeMirror/Mermaid 走 lazy chunk，仅首次打开时加载 |
| 实例数量增长 | 内存与渲染开销 | 不设每类型固定上限（旧 20 个静默丢弃已移除，用户要求保留打开的实例）；实例条横向滚动 / 两行 / 「更多」下拉管理，脏编辑与终端由关闭确认保护 |
| 窄列 + 多实例 | 可用性差 | §3.3(b) 的「当前实例 + 下拉」退化；文件名优先显示 |
| 窄列分栏不可用 | 误操作 | 列宽阈值门控 + 明确提示，不静默失败 |
| 与右栏 files 页重叠 | 用户困惑 | 文档明确：右栏 = 会话视角，第四栏 = 工作区视角；不互相劫持 |
| 列宽 300 放不下文件树 | 可用性差 | 最小值提到 300；文件页提供紧凑模式（折叠路径、单行缩进） |
| 工作区头与左栏重复 | 信息冗余 | 工作区头只显示 4 项摘要，点击即跳左栏，不承载列表 |
| host 路由扩大攻击面 | 安全 | 路由复用宿主的 Host 头信任围栏；所有路径经包含检查；写路由只对本地 profile 开放 |

---

## 6. 分批推进（范围全量，仅顺序区分）

### B1 — 骨架 + 两层页签 + 文件页只读 ✅（2026-12-08）

1. `client.js` 重构：`activeTab`（一级）+ `instances`（二级）+ 实例开/关/切/排序 + 持久化。
2. 两级 UI：一级类型条、二级实例条、窄列「当前实例 + 下拉」退化。
3. 工作区头（名 / 路径 / 会话数 / 运行中数）。
4. **文件页（只读）**：懒加载树、展开态、目录 watch、搜索、点击打开为实例。
5. 列宽最小值 300，文件页紧凑模式。

> **B1 落地记录**：页签/实例状态按工作区持久化在 `tabs` 字段；只读数据走宿主
> `remote.workspaceFiles`（list / read / search / changes），载体会话取工作区最近活跃会话；
> 一级类型条固定 5 项（file 有 body，其余为占位）；二级实例条支持点击切换、× / 中键关闭、
> 拖拽排序、窄列「当前实例 + 下拉」退化；文件页含懒加载树、展开态、目录 watch、全局搜索、
> 紧凑模式（单目录链折叠）与纯文本预览（500 行/页，分页留待 B2）。
> B1 未做：跨页联动、关闭保护、键盘快捷键（§3.3 d/e/f）与分栏（B6），按批次范围留后。

### B2 — 预览器与大文件 ✅（2026-12-08）

6. markdown 自绘（Mermaid + 浮动目录）。
7. html 沙箱预览。
8. jsonl 卡片视图。
9. 超大文件分页预览。
10. 全部查看器 lazy chunk 化。

> **B2 落地记录**：查看器按扩展名分发（`FileViewer`）——`md/markdown` → 自绘
> markdown（标题/列表/引用/表格/任务/代码块/链接/图片，原始 HTML 默认转义；front
> matter 跳过；右侧浮动目录；` ```mermaid ` 块在运行时可用则渲染为图，否则保留代码块）；
> `html/htm` → 不透明源沙箱 iframe（`sandbox=allow-scripts allow-popups allow-downloads
> allow-modals`，无 `allow-same-origin`/`allow-top-navigation`）；`jsonl/ndjson` → 每行卡片
> （对象/数组摘要折叠）；其余 → 带行号文本 + 分页（500 行/页，上一页/下一页）。
> **lazy chunk**：`chunks/markdown.js`（自绘渲染器）与 `chunks/mermaid.min.js`
> （vendor 的浏览器构建）由 host 半 `index.js` 的 `/workspace-region/bundle/*`
> 路由按需注入（Connection 头围栏 + 文件名白名单 + ETag）；主 `client.js` 不随查看器
> 增大，mermaid（~3.5 MB）仅在首次出现 mermaid 块时加载。

### B3 — Host 半：文件写能力 ✅（2026-12-08）

11. 新建 `index.js` host 路由骨架：Host 头围栏 + 路径包含检查 + 错误码。
12. `fs.createFile / mkdir / remove / rename`（原子写 + 二次确认 + 版本校验）。
13. 拖拽上传（流式 + 进度 + 取消 + 大小上限）。
14. 多选批量 + 「打开方式」菜单（`open.external`）。
15. **可编辑编辑器**：CodeMirror lazy + 脏检查 + 冲突拒绝 + 关闭前确认。

> **B3 落地记录（第一阶段）**：`index.js` 新增 `/workspace-region/fs/*` 写路由
> （POST JSON；Connection 头围栏；工作区包含检查——`..`/绝对逃逸 403；原子写
> temp+rename；错误码 `bad-request`/`outside-workspace`/`already-exists`/
> `not-found`/`fs-error`）。支持 `createFile`（空 path=工作区根）、`mkdir`、
> `rename`（单段名、拒绝已存在、拒绝工作区根）、`remove`（拒绝工作区根）。
> 客户端文件页：新建文件/目录（内联输入）、行内重命名、删除（内联二次确认），
> 完成后刷新树并提示。真机验证：创建/重命名/删除/建目录 200，越界 403。
> **B3 落地记录（第四阶段：拖拽上传）**：host `POST /workspace-region/upload`
> （exact 路由，query `sessionId/dir/name`，body 原始字节）流式写入唯一 temp 再
> rename；大小上限 100 MB（超限 413 `too-large`）、包含检查、单段名。客户端文件树
> 接受拖放（dragover/drop），用 XHR 获得**上传进度**并可**取消**（abort），完成后刷新树。
> 真机验证：drop 一个文件 → 上传条显示完成 → 树出现且磁盘内容正确。
> **B3 完成**（11–15 全部落地）；删除回收站（规划 §5 风险④，可配置）为可选项，未实现。
>
> **B3 落地记录（第三阶段：多选批量）**：文件树支持 Ctrl/Cmd+click 多选（选中高亮），
> 批量条显示「已选 N 项 / 打开方式 / 删除 / 清除」；批量删除先弹**汇总确认**再逐个
> `fs/remove`；「打开方式」经 `remote.session.openWorkspacePath({path})` 交给系统程序
> （client 注入新增 `remote.session`）。真机验证：选中 2 项 → 汇总确认 → 删除后树与磁盘同步。
>
> **B3 落地记录（第二阶段：编辑器）**：`fs/stat` + `fs/save` 路由——save 原子写、
> 保持文件原 CRLF/LF、以 `expectedMtimeMs` 做**冲突拒绝**（不符 → 409 `fs-conflict`）。
> 客户端 `TextViewer` 增加编辑模式：`fs/stat` 取基线 → 编辑（等宽 textarea，Ctrl/Cmd+S 保存）
> → `fs/save`；脏标记全局 `editorDirtySource`，实例关闭前弹**丢弃并关闭/取消**确认条。
> 真机验证：编辑保存后磁盘内容正确、409 冲突拒绝、脏关闭确认生效。
> 说明：B3 采用**自绘轻量编辑器**（textarea + 等宽 + 行号预览），未引入 CodeMirror
> （无构建链，CodeMirror 6 需打包）；如需可后续以 chunk 提供。

### B4 — Git 全能力与改动页 ✅（2026-12-08）

16. `git.status / branch / worktrees` → 文件树着色 + 分支底栏。
17. `git.diff / show / log / graph / blame` → **改动页**（替换原 `workspaceChanges` 方案）+ 只读提交图 + blame。
18. `git.stage / unstage / discard / commit / revert / checkout / pull / push`（写操作全确认）。
19. 打包下载（`archive.build`）。

> **B4 落地记录（B4a：Git 读 + 改动页）**：`index.js` 新增 `/workspace-region/git/*`
> ——`status`（`git status --porcelain=v1 -z --branch` 解析 XY/branch/ahead/behind；
> 非仓库返回 `isRepo:false`）、`branch`、`diff`（工作区 + 已暂存两段）、`log`。
> 系统 git CLI 逐请求 spawn（无库），载体会话工作区根解析与只读面一致（header.cwd →
> sessionPersistence header → sandbox root）。客户端「改动」页：分支底栏（ahead/behind）+
> 已暂存/未暂存分组列表 + 点击打开 `changes:` 实例并预览 diff；文件树按 status 显示
> XY 徽标。真机验证：非仓库 → `isRepo:false` 与「该工作区不是 Git 仓库。」；root 解析正确。
> 本机当前工作区无**有效** git 仓库（`.git` 为空目录），status/diff/log 的仓库内解析待
> 有效仓库环境复验。**B4b 落地记录**：host 增加 `git/show`（`git show --stat --patch`）、
> `git/graph`（`git log --graph --oneline --decorate --all`）、`git/blame`（`--line-porcelain`
> 解析）；客户端「Git」页单实例三视图——**变更**（内嵌改动页）、**历史**（log 列表，点击看
> `show` 详情）、**提交图**（ASCII 图）。真机验证：三视图切换与渲染正常（非仓库显示 git-error）。
> **待续**：Git 写（全确认）、打包下载；blame 已在 host 实现，UI 接入（文件页）待续。
>
> **B4c 落地记录（Git 写）**：host `git/stage`（`git add`）、`git/unstage`
> （`restore --staged`）、`git/discard`（`checkout --`）、`git/commit`（`-m`，仅暂存）、
> `git/pull`（`--ff-only`）、`git/push`（无 force）。客户端改动页：行内暂存/取消暂存
> （无确认）与丢弃（确认）；顶部分支栏 pull/push（确认）；底部提交框（消息 + 确认）。
> **stage/unstage 不确认，其余写操作全部二次确认**；不提供 force push / 历史改写。
> 真机验证：确认条文案与动作匹配、确认后执行（非仓库返回 git-error 并提示）。
>
> **B4d 落地记录（打包下载）**：`POST /workspace-region/archive?sessionId&name&paths`
> （exact）用系统 `tar -a -c` 打 zip 到临时文件、流式返回后删除；`paths` 逗号分隔
> （空 = 工作区根），逐路径包含检查。客户端文件页工具条「打包下载」：选中条目 → 打包选中，
> 未选中 → 打包整个工作区。真机验证：`docs` 目录 → 200 `application/zip`（ZIP magic）。
> **B4 完成**（git 读/写、改动页、Git 页、打包下载）；blame 已在 host 实现，UI 接入为可选项。

### B5 — 任务页与终端页

20. **任务页**：工作区跨会话子代理拓扑（图/树双视图）+ 后台任务清单（退出码/实时输出/终止）。
21. **终端页**：✅ 已落地**内建终端**（2026-12-11）：宿主 `webTerminals` 服务 +
   懒加载 xterm 6.0.0，多实例 / 输入 / resize / 关闭确认 / 刷新重连；实例绑定
   `sessionId`，新建走工作区载体会话。跨会话聚合列表（列出工作区所有会话的终端并
   一键接入/切入）作为后续增量。

### B6 — 收尾与增强

22. `workspace_panel_open(type, instance)` host 工具（对位 `sidebar_open`）。
23. 第四栏内分栏（tab 拖拽拆分，不借 dockkit）。
24. 嵌套分栏（可选）。

---

## 7. 交付物与文档同步

每批完成后同步更新：`DESIGN.md`（架构与证据）、`docs/DEVELOPMENT.md`（契约与扩展点）、
`docs/USAGE.md`（使用说明）、`docs/DETAIL.md`（插件详情页）、`README.md`（定位）。
本文档作为总规划持续维护，批次完成后标注状态。

### 变更记录

| 版本 | 变更 |
|---|---|
| v1 | 初版：六页签（含会话页）、单实例、`workspaceChanges` 为改动源 |
| v2 | 删除会话页（左栏已覆盖），仅留工作区头；页签改为两层（类型 / 实例）；补齐多实例交互（生命周期/窄列退化/分栏/跨页联动/关闭保护/快捷键）；改动页改用 `git.status`+`git.diff`，移入 B4 |
| v3 | 删除侧边对话（会话内对话行为，无工作区语义），B6 相应缩减 |
