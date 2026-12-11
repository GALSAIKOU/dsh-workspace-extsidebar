# 更新日志

> 面向使用者的版本变更摘要。发版流程、打包与回验见 [`docs/RELEASE.md`](docs/RELEASE.md)。
> 本文件自 0.7.7（仓库基线）起记录；更早的离线包版本未进版本库。

## [Unreleased] — 0.9.0

### 修复

- 文件搜索框去掉浏览器原生的清除按钮，只保留一个自绘清除入口。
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
- 第四栏因宽度不足让位后重新显示时，错误边界可能一直停留在旧的「渲染失败」
  提示：两次重试耗尽后不再恢复，宽度回来也不清错。现在 `canShow` 翻转会清除
  已锁存错误并重置重试预算，成功绘制后也会恢复预算。

### 新增

- SVN 工作副本：改动页与 Git 页识别 `vcs: svn`，提供只读状态与 diff；SVN 下
  隐藏暂存 / 丢弃 / 提交 / 拉取 / 推送。
- 栏内快捷键：`Ctrl+F` 文件内查找、`Ctrl+Shift+F` 聚焦文件树搜索框，仅焦点在
  第四栏时生效；设置页可点击录制。
- TortoiseSVN / TortoiseGit 右键集成：工作区是 Git/SVN 工作副本且本机安装了对应
  Tortoise 客户端时，文件树（文件 / 目录 / 根）与已打开文件页签的右键菜单出现
  `TortoiseSVN ▸` / `TortoiseGit ▸` 指令树（提交、更新/同步、拉取/推送、日志、
  差异、还原、清理、解决冲突、添加、分支/合并、贮藏、补丁、子模块、仓库、
  设置/帮助/关于等），点击后启动对应 Tortoise 原生对话框。设置页可逐条隐藏指令；
  两个工具入口固定保留。仅对工作区内路径生效，外部路径页签与多选批量不提供。

### 测试

- 新增 `tests/host-smoke.mjs`：SVN 解析、git status/diff、非仓库回退、ripgrep
  完整搜索，以及单文件 2500 命中不被截断的完整性用例；新增 vcs 工具探测与
  launch 校验（非法工具/指令、越界路径、缺失目标）用例。
- 渲染冒烟新增快捷键解析、UTF-8 高亮、完整路径开页签、自动保存纯状态 4 个
  场景（共 32 个），并增加「收起 → 展开」的 root hook 顺序检查；新增
  Tortoise 树菜单 / 页签菜单的入口门控、子菜单树与指令隐藏检查（共 18 项交互检查）。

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