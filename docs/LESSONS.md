# 维护经验录：dsh-workspace-extsidebar

## 改名口径（2026-12-10）

插件原名 `dsh-workspace-sidebar-region`，现名 `dsh-workspace-extsidebar`。改名范围**有意收窄**：

| 类别 | 处理 | 理由 |
|---|---|---|
| 包名 / 客户端模块 id / loader 行 id / 日志前缀 | **改** | 对外身份，需与仓名一致 |
| 显示名（locale `meta.title`） | 改为「工作区扩展侧边栏」/「Workspace Ext Sidebar」 | 用户可以感知的名字 |
| 文档、脚本、MANIFEST、离线包名 | **改** | 保持单一事实来源 |
| LICENSE 版权行（`… contributors`） | **改**（2026-12-10 用户确认为自研工具后） | 原名只是占位；fork 对 `@deepseek-ai/dsh-client-ui-layout`（DeepSeek-AI, MIT）的衍生声明保留 |
| `localStorage` 键（`dsh.workspace-region.v1.*`） | **不改** | 已装机的用户偏好不能丢；键域本身按工作区隔离，与名字无关 |
| 宿主 HTTP 路由（`/workspace-region/*`） | **不改** | client 与 host 之间的内部协议；改名没有收益，反而扩大回归面 |
| locale 命名空间 `workspaceRegion`、快捷键 id `sidebar.workspace.toggle` | **不改** | 同上，属内部契约 |
| fork 包名 `dsh-client-ui-layout-4col` | **不改** | 它表明「基于上游 ui-layout 的四栏衍生」，便于宿主升级时重基线 |

命名唯一性（2026-12-10 检索）：`dsh-workspace-sidebar-region`、`dsh-workspace-extsidebar`、
`dsh-client-ui-layout-4col` 在公开检索中均无命中；同类插件多叫 `dsh-workspace-sidebar`
（ivanant / yeloooooooooo / longyi-0x0 等，走会话右栏路线）或 `dsh-better-sidebar`，
没有同功能的「四栏 fork + workspacebar 轨道」实现。改名反而避开了那个拥挤的名字。

旧名残留检查已固化在 `tests/check-static.ps1`（扫描 packages/forks/tools/tests），
文档中仅 `LESSONS.md` 与上游 `MANIFEST.original.json` 允许出现旧名。

## 安装形态

- **离线包形态**：`install.ps1` 在包根，bundle 在 `bundles/`，vendor 在 `vendor/`。
- **仓库形态**：同一份 `install.ps1` 从 `packages/`、`forks/`、`vendor/` 取源；
  `-Dev` 用 junction 把 `profile\bundles\<name>` 指到仓库，改代码重启即生效。
- profile 里始终写 `link:./bundles/<name>`，DSH 只认这一种本地依赖形态。

## PowerShell 5.1 的编码坑（实锤）

仓库内 `.ps1` **必须带 UTF-8 BOM**。Windows PowerShell 5.1 对无 BOM 的脚本按系统 ANSI
（本机 CP936）解码：中文字符串乱码后被解析成非法 token，报出的是「缺少右 }」「字符串缺少
终止符」这类与真实原因无关的语法错误，位置还落在文件尾部。
`tests/check-static.ps1` 已对 `tools/`、`tests/` 下所有 `.ps1` 做 BOM 断言。

## fork 重基线（DSH 升级时）

1. 从新版本 DSH 的 `app.asar` 取出 `@deepseek-ai/dsh-client-ui-layout` 的 `lib/client.js`
   与 `package.json`。
2. 以「三轨 Grid → 四轨 + `workspacebar` 座」的既有改动为模板重做 diff（参考
   `packages/dsh-workspace-extsidebar/DESIGN.md` §1.1 与 §「证据链」）。
3. fork 的 `version` 采用 `<宿主版本>.4col.N`，并在 README/MANIFEST 里同步。
4. 重跑 `tests/run-all.ps1 -WithInstallTempProfile`；真机按 `tests/ACCEPTANCE.md` 走一遍，
   重点 R1–R3（右栏回归、让位语义）。

## 测试分层的原因

- `render-smoke.mjs` 能在无浏览器环境里抓到「组件体执行时才炸」的缺陷（TDZ、未声明变量），
  历史上第四栏曾经整列空白就是这类问题；语法检查抓不到。
- 组合校验必须用 `--dump-config`：它能暴露「bundle 没进 `dsh.profile.bundles`」和
  「`cannot resolve profile bundle`」，这两类错误在 UI 上只表现为插件静默不出现。
- 隔离安装测试用最小 profile（仅两个核心 bundle），证明插件**不依赖本机已有插件**，
  也顺带验证卸载能把 profile 还原。

## 已知边界

- `verify/render-smoke.mjs` 是插件作者提供的渲染矩阵测试，随插件一起分发；本仓将其纳入
  自动门禁，但**不修改其断言**，除非确认为真实缺陷。
- 真机 UI 的 Electron 窗口自动化不在本仓门禁内（宿主无稳定测试接口），以
  `tests/ACCEPTANCE.md` 人工清单 + `tests/capture-screen.ps1` 取证代替。