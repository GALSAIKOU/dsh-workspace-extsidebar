# 工作区侧边栏（Workspace Sidebar Region）

为 DeepSeek Harness 的 Web 客户端增加**第四布局区域**：

```
|左侧会话列表|会话区域|右侧会话绑定侧边栏|右侧工作区绑定侧边栏|
    轨道 1        轨道 2        轨道 3（会话作用域）      轨道 4（工作区作用域，新增）
```

第四栏绑定**当前工作区**（而非当前会话），是这个工作区的工作台：
**左栏管会话，右栏管当前会话的详情，第四栏管整个工作区的文件、改动、Git、任务与终端。**

## 架构（L2 独立进程，已落地）

```
DSH 薄壳 shell-client.js（workspacebar 座位容器 + 底部开关/设置/快捷键）
        │  同源宿主薄路由 /workspace-region/daemon/{bootstrap,status,restart,shutdown}
        ▼
Workbench Daemon（独立进程：loopback HTTP + token 围栏 + 静态托管 + 复用 host/ 路由）
        │  跨源 iframe（本地 Web 反 site loopback → OOPIF）
        ▼
Standalone UI（standalone/：vendor React 18、自有 CSS/词典/状态/视图）
```

- 默认 DSH 页面只加载 `shell-client.js`（薄壳），不再加载旧版完整 `client.js` 与重型 chunk；
  旧 `client.js` 与 `verify/render-smoke.mjs` 已从仓库删除，独立 UI 与渲染/桥接测试全部迁移至
  `standalone/` 与 `tests/`。
- 容器策略：Desktop（`dsh-app://app`）默认跨源 iframe OOPIF；检测到 `dshDesktop.browser`
  租约 API 时自动启用可选 `<webview>` 容器（`about:blank#<lease>` 引导、租约释放、`wsr_embed=desktop`
  握手、每租约 bridge id；失败/崩溃/超时自动回退跨源 iframe）。远程 Web（非 loopback 页面）使用同源
  反向代理 `/workspace-region/daemon/proxy/`；错误卡提供「在新窗口打开」经代理 + fragment token 直开。
- daemon 由 Host 按工作区注册表按需拉起，token 经 stdin 传入、仅由同源已认证薄路由交给壳，
  壳再通过 `postMessage` 握手交给 iframe/webview（不进 URL/argv/日志；webview 用
  `contentWindow.postMessage` + 带 per-lease bridge id 的 `console-message` 回传通道）；所有路径
  包含性检查、8 MB 请求上限、原子写、外部路径 token 与连接/Host/Origin 围栏继续生效。DSH Host 仅注册
  `/workspace-region/daemon/*` 生命周期与代理薄路由；旧 Host 工作区业务路由已下线，共享路由模块仅由
  daemon 复用。
- 独立 UI 已迁移：工作区选择、文件树懒加载 + 单连接多路径 watch、名称/内容流式搜索、工作区替换、
  文件页签（分屏/拖拽/页签菜单/批量关闭/搜索预设/紧凑目录链）、编辑/自动保存/分块保存/冲突提示、
  虚拟化大文件预览、图片、Markdown（TOC/Mermaid/文档内查找/预览链接跳转：页内锚点、相对文件页签、
  `#L` 行定位、跨文档标题、http(s) 外链桥）、HTML 沙箱、JSONL、文件内查找/行跳转/
  替换、改动与 Git 历史/图、设置、终端页（xterm 在独立 UI，经薄壳可选桥接 DSH `webTerminals`；
  独立直开模式明确不支持；关闭页签确认后终止宿主进程）。任务页数据源当前无可用接口，保持诚实占位。
- 会话文件右键「在工作区内打开」：会话 `@file`/Markdown 链接等共享 `file` 上下文目标提供该菜单项；
  第四栏收起时自动展开，工作区内文件开普通工作区页签、工作区外绝对路径经既有 token 路由开外部页签，
  支持 `line` 行号定位；仅绑定工作区匹配时出项，窄窗让位时经宿主菜单提示。
- 页面浮出为浮窗：文件页签可右键「浮出为浮窗」或直接拖出第四栏，成为宿主级浮窗（`shell.overlay` +
  document portal，独立 iframe guest `?wsr_float=1`，token 仍仅经 postMessage），可拖动/四角缩放/置顶/收回/关闭，
  脏文件关闭确认保存/丢弃；位置、尺寸与层叠顺序按工作区持久化（`dsh.workspace-region.v1.floats.<workspaceId>`）。

## 与现有右侧会话侧边栏的关系

**完全分离，零侵入。** 本插件：

- 不注册 `rightbar` / `rightbar.session` / `sidebar.right.pane.tab*` 任何座位；
- 不调用 `ctx.sidebarRight` / `ctx.sidebarRightTabs` / dockkit 的 split/float；
- 不劫持 `uiSession.adapter.current`；
- 不读写会话侧边栏的 per-session 持久化键（`dsh.sidebar-right.v1.*` 等）；
- 不借用 `ctx.layout.openRightbar` 轨道，不在 `shell.overlay` 里画假列或替代第四栏/右栏（`shell.overlay`
  仅用于宿主级非布局浮层，当前为浮动文件窗）。

第四区域是框架 Grid 的**独立第四轨道**，区域数 = 轨道数。收起会话侧边栏
（第三轨道）时，第四栏依然存在。

## 依赖

需要四栏布局 fork **`dsh-client-ui-layout-4col`**（本仓库 `forks/` 目录）。
fork 缺席时本插件**零渲染**：底部开关行不出现、设置页显示"需要四栏布局 fork"
提示、没有任何运行时副作用。

## 持久化

- DSH 页面 `localStorage["dsh.workspace-region.v1.global"]` 保存全局开关 `shown`（切换工作区不收起）；
  `localStorage["dsh.workspace-region.v1.<workspaceId>"]` 保存 `width` 并保留 `tabs`
  字段（薄壳宽度写入只合并字段不覆盖；旧每工作区 `shown` 仅作一次性迁移）；偏好 `dsh.workspace-region.v1.prefs.v2` 与诊断
  `dsh.workspace-region.diag.v1` 键域不变。
- 独立 UI 在 daemon origin 的 localStorage 使用同一键域保存页签与偏好；薄壳通过 `wsr:init`/`wsr:context`
  的 `legacy` 字段把旧 DSH-origin 偏好/页签一次性、幂等地导入独立 origin，UI 变更经
  `wsr:persist-workspace` / `wsr:persist-prefs` 同步回 DSH-origin，因此 daemon 重启更换 origin 端口后仍可重新导入恢复。

## 结构

| 文件 | 说明 |
|---|---|
| `shell-client.js` | 默认 Client 入口：薄壳 iframe / 可选 Desktop webview 容器与回退、入口/设置/快捷键、postMessage/console 上下文与终端桥、令牌握手、代理/独立窗口降级与持久化迁移同步 |
| `daemon/main.js`, `daemon/server.js` | 独立 Workbench Daemon CLI/HTTP 服务（loopback token 围栏、静态 UI、复用 host 路由、xterm/markdown/mermaid chunks） |
| `host/daemon-manager.js` | DSH Host 侧 daemon 生命周期（懒启动、工作区同步、重启、退出、ripgrep 传递、loopback 家族选择） |
| `host/routes/daemon-shell.js` | Host 生命周期与同源代理薄路由（bootstrap/status/restart/shutdown + `/workspace-region/daemon/proxy/*`） |
| `host/daemon-proxy.js` | 同源代理转发（剥离 DSH cookie/Origin/Referer，browser bearer / `wsr_token` cookie 翻译） |
| `host/routes/daemon.js` | daemon 专属工作区 list/watch（含单连接多路径 NDJSON watch），仅由 daemon 提供 |
| `host/routes/*.js`, `index.js` | 共享工作区文件/搜索/替换/Git/VCS 路由模块，仅由 daemon 复用 |
| `standalone/` | 独立 UI 文档（vendor React 18、primitives、api、i18n、state、app、style；含终端页、高级视图与迁移/桥接） |
| `vendor/react/` | React 18.3.1 生产 UMD（MIT + 许可证 + 来源/integrity 说明） |
| `chunks/*.js` | 按需注入的 chunk（Markdown 渲染器、Mermaid、xterm；独立 UI 懒加载使用） |
| `cordis.patch.yml` | 插入 loader 行 `workspace-extsidebar` |
| `locale/*.json` | 插件列表元数据（zh/en） |
| `icon.svg` | 四栏 glyph |
| `docs/DESIGN-l2-standalone.md` | L2 独立进程方案、阶段状态与验证证据 |
| `docs/DETAIL.md` | 插件详情页文案 |
| `DESIGN.md` / `docs/*` | 历史完整 UI 设计稿与维护参考（当前实现以 `shell-client.js` + `standalone/` 为准） |

经验总结见仓库级 `../../docs/LESSONS.md`。
