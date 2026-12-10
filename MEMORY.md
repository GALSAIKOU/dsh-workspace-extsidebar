# dsh-workspace-extsidebar 长期记忆

> 只放跨任务、跨月份仍成立的稳定事实；任务日志进 `notes/`，本文件 ≤8KB。

## 宿主环境（本机）

- DSH Desktop 安装目录：`E:\work\dsh\`（`DeepSeek Harness.exe`；`resources\runtime\primary-runtime\runtime.json` 写 `desktopVersion: 0.2.2-rc.5`）
- DSH home：`%USERPROFILE%\.dsh`；使用中的 profile：`profiles\desktop`（另有 `profiles\web` 空壳）
- DSH CLI：`E:\work\dsh\resources\runtime\cli\bin\dsh.cmd`（`--version` / `--profile <p> --dump-config`）
- 运行时自带 Node 24.21.0；系统 Node `C:\Program Files\nodejs\node.exe` v24.14.0
- DSH Desktop 进程名：`DeepSeek Harness`（安装脚本据此判断是否运行中）
- 本机 profile 已登记插件：`@linxin666/dsh-remote-web-ui`、`dsh-better-sidebar`、`dsh-ctrl-enter-submit`、`dsh-our-free-model`；本仓新增 `dsh-client-ui-layout-4col` 与 `dsh-workspace-extsidebar`

## 仓库事实

- 主插件版本 `0.8.1`（0.7.7=离线包导入基线，0.8.0=改名基线，0.8.1=许可证署名同步）；fork `0.2.2-rc.5.4col.1`（版本规则 `<宿主版本>.4col.N`）
- 插件显示名：「工作区扩展侧边栏」/「Workspace Ext Sidebar」；locale 命名空间 `workspaceRegion`
- 持久化键：`dsh.workspace-region.v1.<workspaceId>`（`shown`/`width`/`tabs`）、`dsh.workspace-region.v1.prefs.v2`、`dsh.workspace-region.diag.v1`
- Host 路由前缀：`/workspace-region/{bundle,fs,upload,git,archive,download,raw,res}`（改名时有意保留，见 docs/LESSONS.md）
- 快捷键：`sidebar.workspace.toggle`（桌面 `Ctrl+Alt+W`，浏览器 `Ctrl+Shift+W`）
- 仓库安装形态：`profile\bundles\<name>`（复制或 junction） + `profile\node_modules\<name>` junction + `dsh.profile.bundles` 登记 + `link:./bundles/<name>` 依赖
- 依赖形态：两 bundle 均无 npm 依赖；`@vscode/ripgrep` 仅作兜底；`git`/`tar` 为可选系统依赖

## 测试与验收

- 一键：`.\tests\run-all.ps1`；加隔离安装：`-WithInstallTempProfile`
- 渲染冒烟：`node packages\dsh-workspace-extsidebar\verify\render-smoke.mjs`（32 场景）
- 组合校验：临时 DSH home + junction 指向真实 profile，跑 `--dump-config`，断言 `# == <bundle>` 与 loader 行
- 真机 UI 清单：`tests/ACCEPTANCE.md`；取证 `.\tests\capture-screen.ps1`
- `.ps1` 一律 UTF-8 BOM（PS 5.1 编码坑，`check-static.ps1` 有断言）

## 操作边界

- 安装/卸载/改 profile 前先完全退出 DSH；脚本默认拒绝运行中安装。
- 不动机器上其他插件与其配置；不回滚用户已装插件的版本。
- 仓库内不写个人路径、邮箱、机器名、凭证；`check-pii.ps1` 守门。
- DSH 升级后必须重跑三层验收，并评估 fork 重基线（docs/LESSONS.md）。