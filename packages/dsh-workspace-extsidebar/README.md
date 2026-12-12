# 工作区侧边栏（Workspace Sidebar Region）

为 DeepSeek Harness 的 Web 客户端增加**第四布局区域**：

```
|左侧会话列表|会话区域|右侧会话绑定侧边栏|右侧工作区绑定侧边栏|
    轨道 1        轨道 2        轨道 3（会话作用域）      轨道 4（工作区作用域，新增）
```

第四栏绑定**当前工作区**（而非当前会话），是这个工作区的工作台：
**左栏管会话，右栏管当前会话的详情，第四栏管整个工作区的文件、改动、Git、任务与终端。**

当前版本已落地：工作区头、两层页签（类型 / 实例）、实例按工作区持久化、
只读文件页（懒加载树 + watch + 搜索 + 整文件滚动预览）、查看器（markdown + 浮动目录 +
Mermaid、html 沙箱、jsonl 卡片、图片内联）与 lazy chunk；改动 / Git 页；
**终端页内建真实终端**（宿主 `webTerminals` + 懒加载 xterm，刷新重连、关闭确认）；
内容分屏支持拖拽调尺寸、拖页签入窗格与同文件多开。任务页签名已就位，
能力按规划批次接入（见 `docs/ROADMAP-workspace-workbench.md`）。

## 与现有右侧会话侧边栏的关系

**完全分离，零侵入。** 本插件：

- 不注册 `rightbar` / `rightbar.session` / `sidebar.right.pane.tab*` 任何座位；
- 不调用 `ctx.sidebarRight` / `ctx.sidebarRightTabs` / dockkit 的 split/float；
- 不劫持 `uiSession.adapter.current`；
- 不读写会话侧边栏的 per-session 持久化键（`dsh.sidebar-right.v1.*` 等）；
- 不借用 `ctx.layout.openRightbar` 轨道，不在 `shell.overlay` 里画假列。

第四区域是框架 Grid 的**独立第四轨道**，区域数 = 轨道数。收起会话侧边栏
（第三轨道）时，第四栏依然存在。

## 依赖

需要四栏布局 fork **`dsh-client-ui-layout-4col`**（本仓库 `forks/` 目录）。
fork 缺席时本插件**零渲染**：底部开关行不出现、设置页显示"需要四栏布局 fork"
提示、没有任何运行时副作用。

## 持久化

`localStorage["dsh.workspace-region.v1.<workspaceId>"]` = `{shown, width, tabs}`，
键域按工作区隔离，与会话侧边栏的 per-session 键域无交集。

## 结构

| 文件 | 说明 |
|---|---|
| `client.js` | Client 半：模块工厂、fork 探测、工作区绑定、两层页签、文件页、查看器、入口与设置 |
| `index.js` | Host 半：lazy chunk 路由（围栏 + 白名单 + ETag） |
| `chunks/*.js` | 按需注入的 chunk：自绘 markdown 渲染器、vendor 的 mermaid 浏览器构建 |
| `cordis.patch.yml` | 插入 loader 行 `workspace-extsidebar` |
| `locale/*.json` | 插件列表元数据（zh/en） |
| `icon.svg` | 四栏 glyph |
| `DESIGN.md` | 设计与证据链 |
| `docs/DESIGN-files-interaction.md` | 文件页全新交互设计（视图模型 / 操作清单 / 界面转换 / 验收） |
| `docs/ROADMAP-workspace-workbench.md` | 完整能力规划与批次状态 |
| `docs/DETAIL.md` | 插件详情页文案 |
| `docs/USAGE.md` | 使用说明（功能、入口、让步态、常见问题） |
| `docs/DEVELOPMENT.md` | 开发文档（架构、契约、扩展点、调试、错误速查） |

经验总结见仓库级 `../../docs/LESSONS.md`。
