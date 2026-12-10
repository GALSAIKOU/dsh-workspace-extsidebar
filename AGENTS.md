# dsh-workspace-extsidebar 工作区指令

本文件由 ZCode 会话启动时自动加载。角色人设由 SessionStart hook 注入，不在本文件。

## 启动时必做

1. 读 `./MEMORY.md`（稳定事实：宿主版本、路径、命令、契约）
2. 读 `./NOTES.md`（任务线索引与待办）；需要细节时展开 `notes/<任务线>.md`

## 仓库定位

维护 DSH（DeepSeek Harness）Web 客户端插件「工作区扩展侧边栏」：

- 主插件 `packages/dsh-workspace-extsidebar/`（client.js / index.js 无构建，直接可读可改）
- 必需 fork `forks/dsh-client-ui-layout-4col/`（四栏布局，随 DSH 版本重基线）
- 安装/打包 `tools/`，测试验收 `tests/`
- 正史文档 `docs/LESSONS.md`；插件自带设计文档在 `packages/dsh-workspace-extsidebar/DESIGN.md` 与 `docs/`

## 硬约束

- **改插件身份时保持数据契约不变**：`dsh.workspace-region.v1.*` localStorage 键与
  `/workspace-region/*` 路由是已装机用户的数据/协议面，不经用户同意不改（改名口径见 docs/LESSONS.md）。
- **`.ps1` 必须 UTF-8 BOM**（Windows PowerShell 5.1 按 ANSI 解码会乱码并报假语法错误）。
- **不把个人信息/本机路径/凭证写进仓库**：提交前跑 `.\tests\check-pii.ps1`。
- **安装/卸载前先完全退出 DSH**（安装脚本会改写 profile 的 package.json 与 node_modules；
  脚本默认会检测并拒绝在运行中安装，`-Force` 仅限明确知情时使用）。
- **不手工改 `%USERPROFILE%\.dsh\profiles\*` 的其它插件登记**：本仓只负责两个 bundle 的增删。
- 提交前至少跑 `.\tests\run-all.ps1`；涉及安装路径改动再加 `-WithInstallTempProfile`。

## 常用命令

```powershell
.\tools\install.ps1 -Dev          # 链接安装（开发）
.\tools\install.ps1               # 复制安装（目标机）
.\tools\install.ps1 -Uninstall    # 卸载
.\tools\build-offline.ps1 -Zip    # 出离线包
.\tests\run-all.ps1 -WithInstallTempProfile
node .\packages\dsh-workspace-extsidebar\verify\render-smoke.mjs
```

## 记忆纪律

- `MEMORY.md` ≤8KB，只放跨任务稳定事实；任务日志写 `notes/`。
- `NOTES.md` 一线一行索引；完成任务移入 `notes/archive-*.md`。
- 版本发布：改 `package.json` version → commit → `git tag v<version>` → 构建离线包。