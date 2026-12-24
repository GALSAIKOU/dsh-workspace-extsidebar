# 工作区扩展侧边栏：完整离线安装包

本包包含 `dsh-workspace-extsidebar` 运行所需的**两个 bundle**、内容搜索所需的
ripgrep 兜底、全部语言文件、图标、文档与懒加载 chunk。目标机**无需访问 npm / GitHub /
任何网络**，也不需要解析依赖。

> 在源码仓库内构建时用 `tools/build-offline.ps1`（可选 `-Zip`），产物落在 `dist/`。

## 适用版本

| 组件 | 版本 |
|---|---|
| DSH Desktop（已验证） | 0.3.0-rc.5 |
| `dsh-workspace-extsidebar` | 见 `MANIFEST.json` |
| `dsh-client-ui-layout-4col`（四栏布局 fork） | 基于 DSH `0.3.0-rc.5` |
| `@vscode/ripgrep` / `ripgrep-win32-x64` | 1.18.0 |

四栏布局 fork 基于 DSH `0.3.0-rc.5` 的 `@deepseek-ai/dsh-client-ui-layout`。
目标机应使用相同 DSH 版本；其他版本未验证，可能需要同步升级 fork。

## 包里有什么

```text
dsh-workspace-extsidebar-complete-offline/
├── README-安装说明.md
├── MANIFEST.json                    # 机器可读的版本 / 依赖清单
├── SHA256SUMS.txt                   # 包内所有文件的 SHA-256
├── install.ps1                      # 离线安装 / 卸载（不联网、不跑 pnpm）
├── bundles/
│   ├── dsh-client-ui-layout-4col/   # 必需依赖：四栏布局 fork
│   └── dsh-workspace-extsidebar/    # 主插件：shell-client.js / standalone / daemon / host / chunks / locale / docs
└── vendor/
    └── ripgrep/@vscode/             # 内容搜索兜底（win32-x64 的 rg.exe）
```

## 依赖清单（这就是「不要漏」的部分）

| 依赖 | 是否随包 | 说明 |
|---|---|---|
| `dsh-client-ui-layout-4col` | **是**（必需） | 第四栏的 `workspacebar` 轨道与根插槽由它提供。缺席时主插件按设计零渲染。 |
| `@vscode/ripgrep` + `ripgrep-win32-x64` | **是**（兜底） | 文件页内容搜索。本机验证的 DSH `0.3.0-rc.5` 安装自带该平台包；包内再带一份，宿主不带时也能工作。 |
| `react`、`react-dom` | 否（已内置） | 独立工作台 UI 自带 vendor React 18.3.1（`vendor/react/`），不依赖宿主 React 注入。 |
| `@deepseek-ai/dsh-client-locale` / `renderer` / `session` / `theme` / `shortcuts` | 否 | fork 的 `dsh.client.inject` 声明，由 DSH 安装目录提供。 |
| `workspaceFiles` / `connection` / `webServer` 等 | 否 | DSH 宿主服务。 |
| `git` | 否（系统） | 「改动」「Git」页读取仓库状态。缺失时只有这两页报错，其余功能不受影响。 |

两个 bundle 自身没有需要 `pnpm install` 的 npm 依赖（内容搜索的 ripgrep 是可选项，已作兜底附带）；
`mermaid.min.js` 与 `markdown.js` 已作为 lazy chunk 放在
`bundles/dsh-workspace-extsidebar/chunks/`；主插件另带独立 UI（`standalone/`）与 Workbench Daemon
（`daemon/` + 共享 `host/` 路由），不需要单独安装运行时。

## 离线安装步骤

1. 在目标机安装 **相同版本** 的 DSH Desktop，并**先启动一次**让 `desktop` profile 初始化，然后完全退出 DSH。
2. 把本压缩包解压到任意目录（安装后不再依赖这个目录）。
3. 在解压目录打开 PowerShell，执行：

   ```powershell
   .\install.ps1
   ```

   脚本会：
   - 把两个 bundle 复制到 `%USERPROFILE%\.dsh\profiles\desktop\bundles\`；
   - 在 `node_modules` 建立与 pnpm `link:` 一致的 junction；
   - 补一份 ripgrep 兜底（`-SkipRipgrep` 可跳过）；
   - 在 profile 的 `package.json` 登记 `link:` 依赖与 `dsh.profile.bundles`；
   - 用 DSH 自带的 `dsh --dump-config` 在临时 home 里验证组合。

   > 若 Windows 提示「未数字签名 / 禁止运行脚本」，是本机执行策略拦截了未签名脚本：
   > 先执行 `Unblock-File .\install.ps1`，或改用
   > `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1`。

4. 重新启动 DSH Desktop，并刷新 Web 页面。
5. 打开任意工作区：会话区域右侧应出现**独立的第四栏**。`设置 → 插件` 中应同时看到
   `dsh-client-ui-layout-4col` 与 `dsh-workspace-extsidebar`。

常用参数：

```powershell
.\install.ps1 -SkipRipgrep                 # 宿主已自带 ripgrep，不装兜底
.\install.ps1 -DshHome 'E:\dsh-home'       # 非默认 DSH home
.\install.ps1 -ProfileName work            # 非默认 profile
.\install.ps1 -DesktopRoot 'D:\DSH'        # 组合校验找不到安装目录时指定
.\install.ps1 -Uninstall                   # 移除两个 bundle，恢复三栏
```

## 备选：用「设置 → 插件 → 添加插件」手动安装

也可以把 `bundles\dsh-client-ui-layout-4col` 和
`bundles\dsh-workspace-extsidebar` 依次作为本地目录添加。注意两点：

- 必须**先装 fork，再装主插件**；两个都启用后重启客户端。
- 界面方式会记录指向解压目录的绝对 `link:` 路径，**解压目录不能删除或移动**；
  且不会安装 ripgrep 兜底（依赖 DSH 自带）。

需要「拷进去就能跑、之后不依赖解压目录」时，用 `install.ps1`。

## 源码仓库内的开发安装

在仓库根目录执行 `.\tools\install.ps1 -Dev`：`profile\bundles\<name>` 以 junction
指向仓库源目录，改完代码重启 DSH 即可生效；卸载仍用 `-Uninstall`。

## 校验与卸载

- 包内每个文件的 SHA-256 在 `SHA256SUMS.txt`。可在解压目录执行：

  ```powershell
  Get-Content .\SHA256SUMS.txt -Encoding UTF8 | ForEach-Object {
    $hash, $file = $_ -split '  ', 2
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLower()
    if ($actual -ne $hash) { Write-Warning "MISMATCH $file" }
  }
  ```

- 完全卸载：`.\install.ps1 -Uninstall`，然后重启 DSH。ripgrep 兜底与宿主依赖不会被删除。

## 已验证范围

源码仓库的发布流程（见仓库内 `docs/RELEASE.md`）会在产出 zip 前完成以下验证；
构建脚本自身负责 bundle 白名单检查与 `SHA256SUMS.txt` 回验：

1. 解压产物并按 `SHA256SUMS.txt` 逐文件校验；
2. 在临时 DSH home 的干净 profile 中实跑 `install.ps1`，断言
   `# == dsh-client-ui-layout-4col` 与 `# == dsh-workspace-extsidebar` 均进入组合，
   且没有 `cannot resolve profile bundle`；
3. 在产物对应的源码版本运行自动门禁（或对已安装的离线包做隔离安装/启动验证）：`run-all.ps1`（Host/Daemon/独立 UI/薄壳/组合）；旧 `verify/render-smoke.mjs` 已删除，不再随包分发。

目标机上的实际 UI 显示仍需按上面的安装步骤确认。