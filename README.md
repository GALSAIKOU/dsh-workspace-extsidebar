# dsh-workspace-extsidebar

DeepSeek Harness（DSH）Web 客户端的**工作区扩展侧边栏**插件仓库：
在会话区域右侧新增独立的第四布局栏，绑定**当前工作区**（而非当前会话），提供文件 / 改动 /
Git / 任务 / 终端工作台与只读查看器。

- 主插件：`packages/dsh-workspace-extsidebar`（显示名「工作区扩展侧边栏」）
- 必需依赖：`forks/dsh-client-ui-layout-4col`（四栏布局 fork，替换宿主 `@deepseek-ai/dsh-client-ui-layout`）
- 独立小插件：`packages/dsh-wallpaper`（可选「壁纸透出」，与上面两者无耦合，安装见其 README）
- 已验证宿主：DSH Desktop `0.3.0-rc.5`（win32-x64）

> 本仓自离线安装包 `dsh-workspace-sidebar-region-complete-offline` 建仓，
> 插件原名 `dsh-workspace-sidebar-region`，2026-12-10 更名为 `dsh-workspace-extsidebar`。
> 改名的边界与保持不变的数据契约见 [`docs/LESSONS.md`](docs/LESSONS.md)「改名口径」。

## 目录

```text
├── CHANGELOG.md                         # 版本变更摘要（发版时更新）
├── packages/dsh-workspace-extsidebar/   # 主插件（shell-client.js / standalone/ / daemon/ / host/ / index.js / chunks / locale / docs）
├── packages/dsh-wallpaper/              # 壁纸透出小插件（client.js 纯 CSS 注入，可选安装）
├── forks/dsh-client-ui-layout-4col/     # 四栏布局 fork（lib/client.js 无构建）
├── vendor/ripgrep/@vscode/              # 内容搜索兜底（win32-x64）
├── tools/
│   ├── install.ps1                      # 安装 / 卸载（复制模式；-Dev 为仓库链接模式）
│   └── build-offline.ps1                # 生成离线安装包（-Zip 出压缩包）
├── tests/                               # 测试与验收环境（见下）
├── docs/
│   ├── install-offline.md               # 离线安装说明（也是离线包内的 README）
│   ├── RELEASE.md                       # 发布流程（版本 / tag / 分支 / 打包 / 回验）
│   ├── LESSONS.md                       # 维护期踩坑与改名记录
│   ├── TEMP-VERIFICATION-HOME.md        # 临时验证工作区规范（隔离 home / 实例 / 收尾）
│   └── MANIFEST.original.json           # 上游离线包原始清单（建仓存档）
└── notes/                               # 工作区任务线笔记（ZCode）
```

## 安装 / 部署

```powershell
# 开发机：junction 链接仓库（改代码后重启 DSH 即可）
.\tools\install.ps1 -Dev

# 目标机 / 复制模式：拷进 profile，之后不依赖本仓
.\tools\install.ps1

# 卸载（恢复三栏）
.\tools\install.ps1 -Uninstall
```

安装脚本会登记 `dsh.profile.bundles` 与 `link:` 依赖，并用 DSH 自带
`dsh --dump-config` 在临时 home 做组合校验。

生成可分发的离线包：

```powershell
.\tools\build-offline.ps1        # dist/dsh-workspace-extsidebar-complete-offline/
.\tools\build-offline.ps1 -Zip   # 另出 zip
```

详细步骤（含「设置 → 插件」手动安装、SHA256 校验）见 [`docs/install-offline.md`](docs/install-offline.md)。
离线包通过 GitHub Release 分发（不发布 npm），流程见 [`docs/RELEASE.md`](docs/RELEASE.md)。

## 测试与验收

```powershell
# 一键全量（静态检查 + PII 扫描 + Host/Daemon/Standalone/薄壳冒烟 + 组合校验）
.\tests\run-all.ps1
.\tests\run-all.ps1 -WithInstallTempProfile   # 追加隔离安装/卸载临时 profile

# 单项
.\tests\check-static.ps1        # node --check / JSON / 包元数据一致性
.\tests\check-pii.ps1           # 个人信息与凭证泄漏扫描
node .\tests\host-smoke.mjs      # Host/共享路由冒烟
node .\tests\daemon-smoke.mjs    # 独立 daemon 生命周期/鉴权/流式路由/静态壳
node .\tests\standalone-ui-smoke.mjs  # 真实 headless Edge/CDP 独立 UI（无浏览器 SKIP）
node .\tests\phase3-smoke.mjs    # 薄壳生命周期/围栏/代理策略
node .\tests\shell-ui-smoke.mjs  # 跨源 iframe 桥接（无浏览器/IPv6 时 SKIP）
node .\tests\phase4-smoke.mjs    # 终端桥/迁移/可选 Desktop webview/代理/弹窗标记
.\tests\verify-composition.ps1  # 临时 DSH home 内 --dump-config 组合校验
.\tests\install-temp-profile.ps1 -Keep   # 在临时 home 完整安装并断言，不碰真实 profile
```

真机 UI 验收清单见 [`tests/ACCEPTANCE.md`](tests/ACCEPTANCE.md)；
取证用 `tests/capture-window.ps1`（PrintWindow，DPI 感知，只截 DSH 窗口，不受遮挡影响）与
`tests/capture-screen.ps1`（全屏）。
需要启动 DSH / 写 profile / 做有界面复验时，先读
[`docs/TEMP-VERIFICATION-HOME.md`](docs/TEMP-VERIFICATION-HOME.md)：用隔离 home / 实例，
不要在主 DSH 上反复重启取证。

## 版本维护

- 插件版本在 `packages/dsh-workspace-extsidebar/package.json`；
  fork 版本在 `forks/dsh-client-ui-layout-4col/package.json`。
- 发版流程（版本号、tag、分支策略、门禁、干净 worktree 打包、SHA256 回验、
  发布说明）见 [`docs/RELEASE.md`](docs/RELEASE.md)；变更摘要按版本记录在
  [`CHANGELOG.md`](CHANGELOG.md)。
- 离线包内两个 bundle 只复制各自 `package.json` 的 `files` 白名单（主插件含薄壳、独立 UI、daemon 与宿主路由源码；不含已删除的旧 `client.js` / `verify/render-smoke.mjs`），设计稿与开发文档不会进入产物。
- fork 随 DSH 升级而重基线；宿主升级后必须重跑 `tests/run-all.ps1` 与真机 UI 验收。

## 许可证

MIT。fork 为 `@deepseek-ai/dsh-client-ui-layout`（MIT, Copyright (c) DeepSeek-AI）的衍生作品，
原许可声明保留在 `forks/dsh-client-ui-layout-4col/LICENSE`。