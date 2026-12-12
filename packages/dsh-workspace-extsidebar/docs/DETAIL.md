# 工作区侧边栏（第四布局区域）

在 DeepSeek Harness 的 Web 客户端里增加真正的**第四布局区域**：

```
|左侧会话列表|会话区域|右侧会话绑定侧边栏|右侧工作区绑定侧边栏|
```

第四栏绑定**当前工作区**，是这个工作区的工作台；它是框架 Grid 的独立第四条轨道，
区域数 = 轨道数——收起会话侧边栏（第三轨道）时第四栏依然存在。

## 功能（B1）

- **工作区头**：工作区名（默认工作区按本地化默认名显示）、磁盘路径、会话数、运行中数量。
- **两层页签**：
  - 一级类型：文件 / 改动 / Git / 任务 / 终端（固定 5 项，带实例计数）；
  - 二级实例：当前类型的打开项；点击切换、`×` / 中键关闭、拖拽排序、
    窄列时退化为「当前实例 + `▾` 下拉」。
- **实例状态按工作区持久化**：打开项、激活项、顺序存于
  `localStorage["dsh.workspace-region.v1.<workspaceId>"]` 的 `tabs` 字段。
- **文件页（只读）**：懒加载文件树、目录 watch 自动刷新、全局搜索、紧凑模式
  （单目录链折叠），查看器按类型自动选择：markdown（自绘 + 浮动目录 + Mermaid）、
  html（不透明源沙箱 iframe）、jsonl（每行卡片）、文本（整文件滚动 + 行号）、图片（内联渲染）。
  数据来自宿主只读文件服务 `remote.workspaceFiles`，载体会话优先取 cwd 与工作区路径
  一致的最近活跃会话。
- **文件写（B3）**：新建文件/目录、重命名、删除（二次确认）——host `fs/*` 路由做
  工作区包含检查、原子写与错误码；文本文件可编辑保存（`fs/save` 以 mtime 做冲突拒绝，
  保持原 CRLF/LF），脏检查 + 关闭前确认；Ctrl/Cmd+click 多选批量（打开方式 / 删除）。
- **改动页（B4）**：「改动」页签名显示分支与 ahead/behind、已暂存/未暂存分组列表，
  点击打开单个改动实例并预览 diff（工作区 + 已暂存两段）；文件树按 Git 状态显示 XY 徽标。
  Git 读走系统 `git` CLI 与自建 `/workspace-region/git/*` 路由。
- **Git 页（B4）**：「Git」页签名含**变更 / 历史 / 提交图**三个视图（单实例内切换）；
  历史可点开提交详情，提交图为 ASCII 图。写操作（stage/commit/…）与打包下载待续。
- **终端页（B5）**：内建真实终端（宿主 `webTerminals` + 懒加载 xterm 6.0.0），
  多实例、键盘输入、自动 resize、滚轮回溯；切换页签只 detach，关闭页签才提示终止进程；
  刷新/重启后按 `contentId` 重连同一宿主进程并回放屏幕，绑定失效时提示新建。
  空态可接入该会话中未被持有的宿主终端。
- **按需加载**：markdown 渲染器与 mermaid 运行时（约 3.5 MB）、xterm 终端运行库
  （约 490 KB）放在独立 chunk，首次打开对应类型时经 `/workspace-region/bundle/*` 注入，
  首屏不受重库影响。
- **三种入口**：左侧栏底部开关行（加法性座位 `sidebar.footer.action`）、列头折叠按钮、
  快捷键 `sidebar.workspace.toggle`（桌面 `Alt+W` / 浏览器 `Ctrl+Shift+W`，macOS 主键为 ⌘）。
- **按工作区记忆**：展开状态与列宽（最小 300px）按工作区独立持久化。
- **降级引导**：当前会话不属于任何工作区时显示空态引导；工作区无会话时文件页提示先打开会话。

## 依赖与降级

需要四栏布局 fork **`dsh-client-ui-layout-4col`**（本仓库 `forks/` 目录）。fork 缺席时本插件
零渲染：底部开关行不出现、设置页显示安装提示、快捷键不注册、无任何运行时副作用。

## 与会话侧边栏的分离（硬性边界）

本插件不注册 `rightbar` / `rightbar.session` / `sidebar.right.pane.tab*` 任何座位，不调用
`ctx.sidebarRight` / `ctx.sidebarRightTabs` / dockkit split/float，不劫持
`uiSession.adapter.current`，不读写 `dsh.sidebar-right.v1.*` / `dsh-sidebar:v1:*` 任何
per-session 键。会话侧边栏的行为与未安装本插件时完全一致；`conversation.session.header.corner`
的占位者仍是右栏自己的 ExpandButton。插件在运行时自检这些边界（自检失败会停用渲染并在
控制台输出诊断）。

## 批次路线

B1（骨架 + 两层页签 + 只读文件页）、B2（预览器与大文件 + lazy chunk）、
B3（文件写 + 编辑器 + 多选 + 上传）、B4（Git 全能力与改动页）、
B5 终端页已完成；任务页与 B6 收尾/分栏按 `docs/ROADMAP-workspace-workbench.md` 推进。
