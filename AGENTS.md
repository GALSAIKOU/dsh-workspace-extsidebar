# dsh-workspace-extsidebar 工作区指令

本文件由 ZCode 会话启动时自动加载，是 agent 在本仓的工作手册。角色人设由 SessionStart hook 注入，不在本文件。
本文件只写**规则、路由与门禁**；宿主版本、本机路径等易漂移事实以 `MEMORY.md` 为准。

> 一句话：维护 DSH（DeepSeek Harness）Web 客户端的「工作区扩展侧边栏」——在会话右侧新增
> **绑定工作区**的第四栏（文件 / 改动 / Git / 任务 / 终端）。仓内三个 bundle：主插件
> `packages/dsh-workspace-extsidebar` + 四栏布局 fork `forks/dsh-client-ui-layout-4col`
> + 可选「壁纸透出」小插件 `packages/dsh-wallpaper`。无构建、无 npm 依赖，源码即产物。

## 0. 启动时必做

1. 读 `./MEMORY.md`：宿主版本、安装路径、命令、数据契约等稳定事实。
2. 读 `./NOTES.md`：任务线索引与未完成待办；需要细节时展开 `notes/<任务线>.md`。
3. `git status` + `git log -5 --oneline`：确认工作区是否干净、最近的提交节奏。
4. 按 §3「任务路由」定位要改的文件与最低验证，再动手。

## 1. 目录地图（改哪里）

下表用 `插件根` 代指 `packages/dsh-workspace-extsidebar`。

| 路径 | 角色 | 关键点 |
|---|---|---|
| `插件根/shell-client.js` | 默认 `./client` 薄壳：DSH 页面唯一加载的客户端插件（workspacebar 座位容器 = 跨源 iframe 或可选 Desktop webview + 回退、`shell.overlay` 浮动文件窗层、入口/设置/快捷键、postMessage/console 桥、持久化迁移同步） | 浏览器 classic script（`window.__ModuleLoader__.load`），React 由宿主提供；token 只经 postMessage，不进 iframe URL/日志；Desktop webview 失败/崩溃自动回退 iframe；浮窗层不复用 rightbar/dockkit |
| `插件根/standalone/` | 独立工作台 UI（vendor React 18、自有 CSS/词典/静态壳）：`app.js`（视图）、`state.js`（状态/持久化）、`api.js`（daemon 客户端/代理 base）、`i18n.js`（zh/en）、`style.css`、`index.html`、`primitives.js` | 由 daemon 静态托管；所有 UI/交互/高级查看器/终端页在此；改文案同步 `i18n.js` zh/en |
| `插件根/daemon/` | 独立 Workbench Daemon 进程（`main.js` CLI/生命周期/`--token-stdin`、`server.js` HTTP 路由/loopback token 围栏/静态壳/chunk） | Node ESM；与 DSH 进程隔离；Host 懒拉起、经 stdin 收 token；数据路由 `host/routes/*` 仅由 daemon 复用 |
| `插件根/index.js` + `插件根/host/` | Host 入口 + 共享层 + `host/routes/*`：`index.js` 仅注册 `daemon-shell.js` 生命周期/代理薄路由；`host/daemon-manager.js` 拉起/重启/回收 daemon；`host/daemon-proxy.js` 同源代理；`host/routes/daemon.js` list/watch；`host/routes/{fs,git,vcs,raw,res,...}` 仅 daemon 挂载 | Node ESM；连接 `isTrustedRequest` 围栏、工作区包含性检查、8 MB JSON 上限、原子写；Host 半改动需重建 fiber 或重启 DSH |
| `插件根/vcs.js` | 纯 SVN 文本解析 | `tests/host-smoke.mjs` 按路径直接 import，保持在插件根不移动 |
| `插件根/chunks/markdown.js` | 自绘 markdown 渲染器（懒加载 chunk） | 独立 UI 首开 markdown 才注入；不要内联进 `app.js` |
| `插件根/chunks/mermaid.min.js` | Mermaid 浏览器构建（第三方） | 不手改 |
| `插件根/locale/{zh,en}.json` | 插件市场元数据（`meta.title` / `meta.description`） | **UI 词典不在这里**，在 `standalone/i18n.js` 的 zh/en 词典 |
| `插件根/docs/*.md` | L2 设计 / DEVELOPMENT / DETAIL / USAGE / ROADMAP / 文件页交互设计 | 改行为前先读对应章节；L2 正本 `插件根/docs/DESIGN-l2-standalone.md`；历史设计稿 `插件根/DESIGN.md` |
| `forks/dsh-client-ui-layout-4col/lib/client.js` | 四栏布局：第四轨道 + `workspacebar` 座位 + 第三个拖柄 | 与上游差异保持**只增不改**；宿主升级需重基线 |
| `forks/dsh-client-ui-layout-4col/lib/index.js` | fork 的 Host 半（空 `apply`） | 与上游一致，通常不动 |
| `packages/dsh-wallpaper/` | 独立「壁纸透出」小插件：`client.js` 纯 CSS 注入（两个主题 token 透明化 + 可选壁纸图/暗纱，`dsh.wallpaper.v1` 持久化，Console API `__dshWallpaper`） | 与主插件/fork 无耦合，不碰 `/workspace-region/*`；`tools/install.ps1` 暂不覆盖，手动安装见其 README |
| `vendor/ripgrep/@vscode/` | 内容搜索 ripgrep 兜底（win32-x64） | 第三方二进制，不修改、不擅自升级 |
| `tools/install.ps1` | 安装 / 卸载：仓库形态 + 离线包形态；copy / `-Dev` junction | 改行为先看 `tests/install-temp-profile.ps1` 的断言 |
| `tools/build-offline.ps1` | 生成离线包 + SHA256 回验 + `-Zip` | bundle 内容按 `package.json` 的 `files` 白名单复制；产物在 `dist/`，不入库 |
| `CHANGELOG.md` | 面向使用者的版本变更摘要 | 发版时把 `[Unreleased]` 改为版本段并写日期 |
| `docs/RELEASE.md` | 发布流程：版本 / tag / 分支 / 打包 / 回验 / 发布说明 | 安装或打包行为变化时同步 |
| `tests/` | 自动门禁、隔离安装、真机清单、取证 | `_common.ps1` 为共享函数；所有 `.ps1` 必须 UTF-8 BOM |
| `docs/LESSONS.md` | 正史：改名口径、安装形态、PS 编码坑、fork 重基线、测试分层 | 维护决策先写这里 |
| `docs/install-offline.md` | 离线安装说明（也是离线包内 README） | 与 `install.ps1` 参数保持同步 |
| `docs/TEMP-VERIFICATION-HOME.md` | 临时验证工作区规范（隔离 home / 实例 / 收尾） | 启动 DSH / 写 profile / 有界面复验前先读；禁止反复重启主实例取证 |
| `notes/` | 任务日志 | 一线一文件；完成后归档 |
| `dist/`、`tmp/` | 构建产物 / 截图证据 | `.gitignore` 已忽略，不提交 |

改动生效方式：

- 薄壳（`shell-client.js`）→ DSH 客户端 HMR / 刷新页面。
- 独立 UI（`standalone/*`）→ 刷新页面或重开独立窗口；静态资源由 daemon 每次请求读取。
- daemon / 共享路由（`daemon/*`、`host/routes/*`）→ `POST /workspace-region/daemon/restart` 或重建 fiber/重启 DSH。
- Host 生命周期/代理（`index.js`、`host/daemon-manager.js`、`host/daemon-proxy.js`）→ 重建 fiber 或重启 DSH。
- fork 侧 → 需重启页面（bootstrap 批模块）。
- `chunks/*` → 刷新页面（浏览器缓存由版本/hash 失效）。

## 2. 硬约束（违反即事故）

### 2.1 数据与协议契约不能动

- 持久化键：`dsh.workspace-region.v1.<workspaceId>`（`width` / `tabs`；旧 `shown` 仅作一次性迁移）、
  `dsh.workspace-region.v1.floats.<workspaceId>`（浮动文件窗布局记录，不含草稿）、
  `dsh.workspace-region.v1.global`（全局开关 `shown`）、`dsh.workspace-region.v1.prefs.v2`、
  `dsh.workspace-region.diag.v1`。
  新增键必须带 `dsh.workspace-region.v` 前缀并按工作区隔离（全局开关为显式例外）。
- **绝不读写** `dsh.sidebar-right.v1.*`、`dsh-sidebar:v1:*`、`dsh.workspace-sidebar.*`。
- 宿主路由前缀 `/workspace-region/*`、locale 命名空间 `workspaceRegion`、快捷键 id
  `sidebar.workspace.toggle` 是内部契约；改名或迁移需用户明确同意。
- 落盘只写布局偏好 `preference`，不写求解后的 `width`。
- 旧名 `dsh-workspace-sidebar-region` 不得出现在 `packages/`、`forks/`、`tools/`、`tests/`
  中；只有 `docs/LESSONS.md`、`docs/MANIFEST.original.json`、`docs/install-offline.md`
  允许提及（`check-static.ps1` 扫描前四个目录）。

### 2.2 与会话右侧栏彻底分离

- 禁止：注册 `rightbar` / `rightbar.session` / `sidebar.right.pane.tab*`；调用
  `ctx.sidebarRight*` / dockkit；改写 `uiSession.adapter.current`；借用
  `ctx.layout.openRightbar`；用 `shell.overlay` 画假列或替代第四栏/右栏；注册 `root` 替换 `AppFrame`。
  `shell.overlay` 仅允许用于宿主级非布局浮层（当前为浮动文件窗 `workspace-extsidebar.floats`）。
- 完整清单：`插件根/DESIGN.md` §4.2、`插件根/docs/DEVELOPMENT.md` §2.5。

### 2.3 座位与 fork 契约

- `workspacebar` 座位 owner props：`width` / `viewportWidth` / `canShow` / `preference` / `track`；
  持久化只落 `preference`。
- fork 对上游 `@deepseek-ai/dsh-client-ui-layout` 的改动是**加法**：三轨语义与求解顺序不变，
  第四轨在窄窗先让位。不要重排已有轨道。
- fork 版本规则 `<宿主版本>.4col.N`；宿主升级必须评估重基线（`docs/LESSONS.md`「fork 重基线」）。

### 2.4 已定产品决策（不要「顺手」改回）

- 工作区文件**不提供任何下载能力**（下载入口已整体移除；宿主 `archive` / `download` 路由保留
  但不再挂 UI）。不要用系统程序打开（`openWorkspacePath`）替代下载，语义不同。
- 文件搜索框输入完整路径 → 打开为**页签**（`/workspace-region/res/*`），不是系统程序。
- 文件搜索栏与文件内查找是两个独立功能，不共享按钮/状态。
- 分屏模型：`tabs.panes.length` 即窗格数，没有「分屏模式开关」；拖页签创建分屏。
- 细节与历史根因见 `插件根/docs/DEVELOPMENT.md` §3.3–§3.5。

### 2.5 安全与隐私

- Host 路由必须保留 Connection `isTrustedRequest` 围栏（宿主 0.3.0，`requestRejection`
  旧面已弃）；新增路由复用同一模式 + JSON body
  上限 + 工作区包含性检查；写入用 temp + rename 原子落盘。
- JSON 请求正文上限 8 MB。
- 不引入网络访问、遥测、外部 CDN；离线包必须自足。
- 不在仓库写个人路径 / 邮箱 / 机器名 / 凭证；提交前跑 `.\tests\check-pii.ps1`。
- 不手工改 `%USERPROFILE%\.dsh\profiles\*` 的其它插件登记；本仓只负责三个 bundle 的增删。
- 安装 / 卸载前先完全退出 DSH；`-Force` 仅限明确知情时使用。
- **DSH 插件测试一律走仓内测试环境 `<repo>\test-home\`**（`DSH_HOME` 指向它、profile
  用 `verify`）：组合校验、隔离 Web 实例、CDP 真机复验都在这里跑。C 盘真实数据环境
  （`~/.dsh`）只读对待——禁止在其上做安装 / 卸载 / 删除等危险操作；需要引用真实
  profile 时按 `verify-composition.ps1` 的方式建临时 junction 只读引用。测试 home
  已被 `.gitignore` 忽略，不入库、不进检查脚本扫描范围。

### 2.6 工程约束

- 三个 bundle **无 npm 运行时依赖**，不做构建、不加 TS / 打包器；新增依赖必须先问。
- `shell-client.js`、fork 的 `lib/client.js` 是浏览器 classic script；`standalone/*` 为浏览器脚本；
  `index.js` / `daemon/*` / `host/*` 是 Node ESM。保持文件既有风格，不做全文件格式化。
- 所有 `.ps1` 必须 UTF-8 BOM（Windows PowerShell 5.1 按 ANSI 解码会报假语法错误；
  `check-static.ps1` 有断言）。
- `standalone/i18n.js` 的 UI 文案必须同时加到 zh/en 词典；`shell-client.js` 壳文案同时在自身 `zh`/`en`；
  `locale/*.json` 只放插件元数据。
- `chunks/mermaid.min.js`、`vendor/` 为第三方产物，不手改。
- 独立 UI 测试以 `tests/standalone-ui-smoke.mjs` / `tests/daemon-smoke.mjs` / `tests/shell-ui-smoke.mjs` /
  `tests/phase3-smoke.mjs` / `tests/phase4-smoke.mjs` 为准；旧 `client.js` 与 `verify/render-smoke.mjs`
  已删除，不要重新引入。
- 安全不变量：token 只经 stdin 进入 daemon、经已认证 Host bootstrap/postMessage 交付；iframe URL/
  location 与 webview `getURL` 不含 token；Webview 容器只使用 Desktop 官方 `dshDesktop.browser` lease
  API，并保留自动回退 iframe；远程 Web 通过同源代理 `/workspace-region/daemon/proxy/*`，代理必须
  剥离 DSH cookie/Origin/Referer 并翻译 bearer/`wsr_token`；webview guest→壳 console 桥带 per-lease
  bridge id，只接受当前 guest 且限制 4MB，防止 HTML 预览等子内容伪造。

## 3. 任务路由：改什么，跑什么

| 改动类型 | 主要文件 | 最低验证 |
|---|---|---|
| 独立 UI / 交互 / 状态 / 高级查看器 | `standalone/{app,state,api,i18n,style}.*` | `node --check` + `standalone-ui-smoke.mjs`；改查看器/分屏/终端/查找/代理时该冒烟**必须**跑 |
| 薄壳容器 / 桥 / 桌面 webview / 代理客户端 | `shell-client.js` | `node --check` + `phase3-smoke.mjs` + `shell-ui-smoke.mjs` + `phase4-smoke.mjs`；真机验证对应容器（隔离 DSH Web/Desktop） |
| daemon / 共享路由 / 文件读写 / Git | `daemon/*` + `host/routes/*` | `.\tests\run-all.ps1`；涉及安装/profile 再加 `-WithInstallTempProfile`；真机验证对应页 |
| Host 生命周期/代理/安全围栏 | `index.js` + `host/daemon-manager.js` + `host/daemon-proxy.js` + `host/routes/daemon-shell.js` | `phase3-smoke.mjs` + `run-all.ps1`；真机验证远程代理/重启/退出清理 |
| 四栏布局 / 座位 / 拖拽 | `forks/dsh-client-ui-layout-4col/lib/client.js` | `.\tests\run-all.ps1 -WithInstallTempProfile` + 真机 R1–R3；页面重启 |
| 文案 / 本地化 | `standalone/i18n.js`（zh/en）与 `shell-client.js` 词典（必要时 `locale/*.json` meta） | `.\tests\check-static.ps1` + `standalone-ui-smoke.mjs` |
| 壁纸透出 bundle | `packages/dsh-wallpaper/{client.js,index.js,package.json}` | `node --check` + `check-static.ps1`；行为改动在隔离实例 junction 装载后 CDP 断言 + 截图 |
| 安装 / 打包 | `tools/*.ps1` | `.\tests\run-all.ps1 -WithInstallTempProfile` + `.\tools\build-offline.ps1 -Zip` + SHA256 回验 |
| 文档 / 记忆 | `*.md`、`notes/` | `.\tests\check-pii.ps1`；结构调整后同步 `README.md` 与本文件 |
| 发版 | 版本 + `CHANGELOG.md` + tag + 离线包；流程见 `docs/RELEASE.md` | 全部门禁 + 真机三层（`tests/ACCEPTANCE.md`）+ 产物 SHA256 回验 |

## 4. 验证门禁（Definition of Done）

| 层 | 命令 | 抓什么 |
|---|---|---|
| 静态 | `.\tests\check-static.ps1` | JS 语法、JSON、包元数据、旧名残留、PS1 BOM |
| 隐私 | `.\tests\check-pii.ps1` | 绝对用户路径、邮箱、内网 IP、密钥/私钥、赋值口令、手机号、本机机器名 |
| 组合 | `.\tests\verify-composition.ps1` | `--dump-config`：两个 bundle 是否进入组合、是否可解析、loader 行 |
| 隔离安装 | `.\tests\install-temp-profile.ps1` | 临时 DSH home 安装 → 断言 → 卸载复原，不碰真实 profile |
| Host/Daemon | `node .\tests\host-smoke.mjs`、`node .\tests\daemon-smoke.mjs` | 共享路由、生命周期、token/围栏、流式搜索/替换/读取/背压、静态壳、单实例、stdin 握手 |
| 独立 UI | `node .\tests\standalone-ui-smoke.mjs` | 真实 headless Edge/CDP：树/搜索/替换/编辑保存/高级查看器/分屏/代理挂载/零异常（无浏览器时 SKIP） |
| 薄壳/桥 | `node .\tests\phase3-smoke.mjs`、`node .\tests\shell-ui-smoke.mjs`、`node .\tests\phase4-smoke.mjs` | Host 生命周期/围栏/代理、跨源 iframe OOPIF 与 postMessage/终端桥、迁移/同步、可选 Desktop webview 与独立窗口标记 |
| 真机 UI | `tests/ACCEPTANCE.md` + `.\tests\capture-window.ps1` | 隔离 DSH Web/Desktop 真机容器/代理/webview、第四栏、窄窗让位、持久化、右侧栏回归 R1–R5 |

- 默认全量：`.\tests\run-all.ps1`；**涉及安装 / 卸载 / profile 路径必须加
  `-WithInstallTempProfile`**。
- **每次改动后必须真机复验（强制）**：门禁全绿不等于完成。客户端/薄壳/独立 UI 改完必须在
  隔离 DSH Web 或 Desktop 真机实际操作改动路径；Host/daemon 改完必须重启 daemon/重建 fiber 或重启 DSH
  后再操作。真机复验必须有证据（截图 / 录屏 / CDP 断言输出），放 `tmp/evidence/`，并在汇报中写明
  复验了哪条路径。只有本机没有 DSH 且无法启动时才允许跳过，且必须在汇报中说明。
- **宿主 DSH 升级后必须重跑三层验收**（`run-all.ps1 -WithInstallTempProfile` + 真机表 +
  fork 重基线评估），三层全过才算完成。
- 只改文档 / 纯前端且本机没有 DSH 时，可 `-SkipComposition`；汇报中必须写明跳过了哪层。
- 真机按 `tests/ACCEPTANCE.md` 编号执行并截图 / 录屏；证据放 `tmp/evidence/`，不入库。
- 第四栏空白先跑 `standalone-ui-smoke.mjs` / `phase3-smoke.mjs`，不要只做 `node --check`；
  诊断判读见 `插件根/docs/DEVELOPMENT.md` §6–§7。

## 5. 常用命令

```powershell
# 安装 / 卸载
.\tools\install.ps1 -Dev          # 链接安装（开发；改代码重启 DSH 即生效）
.\tools\install.ps1               # 复制安装（目标机）
.\tools\install.ps1 -Uninstall    # 卸载（恢复三栏）
.\tools\install.ps1 -ProfileName desktop -DshHome <path> -DesktopRoot <path>

# 测试 home（仓内持久隔离环境；插件测试一律走这里，不碰 C 盘 ~/.dsh）
.\tools\install.ps1 -Dev -DshHome .\test-home -ProfileName verify -NoVerify   # (重)装两 bundle 进测试 home
$env:DSH_HOME = '<repo 绝对路径>\test-home'
<DSH>\resources\runtime\cli\bin\dsh.cmd --profile verify --dump-config        # 组合自检
<DSH>\resources\runtime\cli\bin\dsh.cmd --profile verify --no-open --port 0   # 隔离 Web 实例（CDP 真机用）

# 测试
.\tests\run-all.ps1
.\tests\run-all.ps1 -WithInstallTempProfile
.\tests\run-all.ps1 -SkipComposition
.\tests\check-static.ps1
.\tests\check-pii.ps1
node .\tests\host-smoke.mjs
node .\tests\daemon-smoke.mjs
node .\tests\standalone-ui-smoke.mjs
node .\tests\phase3-smoke.mjs
node .\tests\shell-ui-smoke.mjs
node .\tests\phase4-smoke.mjs
.\tests\verify-composition.ps1
.\tests\install-temp-profile.ps1 [-Dev] [-Keep]

# 取证
.\tests\capture-window.ps1
.\tests\capture-screen.ps1 -Out <path>

# 离线包
.\tools\build-offline.ps1 -Zip
```

## 6. 工作方式

- **先读后改**：涉及 UI 先读 `插件根/standalone/app.js` 对应段落 +
  `插件根/docs/DESIGN-files-interaction.md`；涉及薄壳/容器先读 `shell-client.js` +
  `插件根/docs/DESIGN-l2-standalone.md`；涉及架构先读 `插件根/DESIGN.md` 与
  `插件根/docs/DEVELOPMENT.md`；涉及维护决策先读 `docs/LESSONS.md`。
- **最小改动**：不做无关重构、不顺手升级依赖、不批量格式化；保持与周围代码一致的命名与写法。
- **不伪造验证**：没跑的命令不要声称通过；真机项没有截图 / 录屏不算签收。无法执行时明确
  说明原因与影响。
- **每次改动后自行真机复验（强制）**：用户已授权 agent 自行退出并重启 DSH 客户端，
  不必逐次确认。改完必须按 §4 真机层在运行中的界面实际操作改动路径并留证，**不得**
  用 `standalone-ui-smoke` / 单元测试 / 代码走查代替；无法复验时明确说明原因与影响。
  **取证优先按 `docs/TEMP-VERIFICATION-HOME.md` 用隔离 home / 隔离实例**；只有隔离环境
  确实覆盖不了被测路径时才动主实例。若动主实例：重启前记录主进程命令行与窗口矩形；
  临时参数（如 `--remote-debugging-port=<port>`）只用于取证，收尾必须去掉并按原参数重启，
  并确认调试端口已关闭、单实例 IPC 未让新进程继承旧参数。重启会中断用户当前界面，
  正在安装 / 卸载时按 §2.5 停手。
- **遇到歧义**：产品决策以 `插件根/docs/DEVELOPMENT.md` §3 + `tests/ACCEPTANCE.md` 为准；
  仍不明确再问用户。不要用「看起来更好」覆盖既有决定。
- **记忆纪律与收尾**：
  - 任务日志追加到 `notes/<任务线>.md`（做了什么、为什么、验证证据）。
  - 更新 `NOTES.md` 待办；完成的条目移入 `notes/archive-*.md`。
  - 只有跨任务稳定事实才进 `MEMORY.md`（≤8KB）；不要写完成摘要。
- **提交 / 发版**（用户明确要求时）：
  - 提交信息沿用历史风格：`feat:` / `fix(scope):` / `test:` / `docs:` / `chore(release):`，
    中文摘要，正文列要点。
  - 提交前跑 `.\tests\run-all.ps1`；涉及安装路径改动再加 `-WithInstallTempProfile`。
  - 发版：以 `docs/RELEASE.md` 为准 —— 更新 `CHANGELOG.md` → 改 `插件根/package.json`
    版本 → 同步 `MEMORY.md` 的版本事实 → commit → `git tag v<version>` → 从 tag 的干净
    worktree 跑 `.\tools\build-offline.ps1 -Zip` → SHA256 回验。
  - 不提交 `dist/`、`tmp/`、`tmp/evidence/`、`*.zip`。

## 7. 故障排查速查

| 症状 | 先查 |
|---|---|
| 第四栏整片空白 / 远程 Web 失败 | 先跑 `standalone-ui-smoke.mjs` / `phase3-smoke.mjs`；读 `localStorage[dsh.workspace-region.diag.v1]`：无 `boot` = 客户端没加载；`rev` 旧 = 缓存；`webviewFallback` = Desktop webview 已回退 iframe；远程 Web 检查 `/workspace-region/daemon/proxy` 与功能 `remoteHint`；详见 `DEVELOPMENT.md` §6–§7 |
| 设置 → 插件没有条目 / 第四栏不出现 | `verify-composition.ps1`；检查 profile 的 `dsh.profile.bundles`、`node_modules` junction、`--dump-config` 的 `cannot resolve` |
| 脚本中文乱码 / 报假语法错误 | `.ps1` 缺少 UTF-8 BOM |
| 安装被拒绝 | DSH Desktop 正在运行；先完全退出 |
| 改了没生效 | 客户端半 HMR；Host 半重建 fiber；fork 重启页面；chunk 刷新页面；`diag.rev` 仍是旧值 = 浏览器缓存 |
| 拖动 / 分屏行为异常 | `DEVELOPMENT.md` §3.1 / §3.5 的不变量；用真实 Electron 引擎驱动验证，不要只看代码 |
| `React error #310` | HMR 后钩子数量变化；完整重启 DSH 后复测 |
| 窄窗第四栏消失 / 入口变琥珀色 | 这是设计中的让位（R3），不是缺陷 |

## 8. 文档地图与阅读顺序

- 维护经验正史：`docs/LESSONS.md`
- 临时验证工作区规范（任何需要启动 DSH / 写 profile / 有界面复验的任务先读）：
  `docs/TEMP-VERIFICATION-HOME.md`
- 架构与契约：`插件根/docs/DESIGN-l2-standalone.md`（L2 正本）→ `插件根/DESIGN.md` →
  `插件根/docs/DEVELOPMENT.md`（§2 契约、§3 交互决策、§6 调试、§7 速查）
- 文件页交互：`插件根/docs/DESIGN-files-interaction.md`
- 能力规划：`插件根/docs/ROADMAP-workspace-workbench.md`
- 使用说明：`插件根/docs/USAGE.md`、`插件根/docs/DETAIL.md`
- 验收：`tests/ACCEPTANCE.md`
- 离线安装：`docs/install-offline.md`
- 发布流程 / 变更摘要：`docs/RELEASE.md` / `CHANGELOG.md`
- 稳定事实 / 任务索引：`MEMORY.md` / `NOTES.md`