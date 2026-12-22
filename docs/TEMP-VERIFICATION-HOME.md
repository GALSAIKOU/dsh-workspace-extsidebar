# 临时验证工作区（isolated DSH home）规范

适用范围：任何需要**启动 DSH 进程、写 profile、改 localStorage / diag、开浏览器页面**
的验证，尤其是「改了没生效」「真机复验」「安装 / 卸载验证」「宿主升级回归」。
目的是**不碰用户主 home（`~/.dsh`）与主 DSH 实例**，避免反复重启打断对方会话、
污染主 profile，或把验证用的临时文件留在用户工作区里。

> 一句话：先问「这条断言真的需要一个有界面的 DSH 吗？」——不需要就用
> `dsh --dump-config` + 临时 home；需要就用**独立 home / 独立 profile / 独立端口**
> 的隔离实例，收尾按同一份清单复原。

## 1. 三条验证层与选择顺序

| 层 | 需要什么 | 首选做法 | 何时使用 |
|---|---|---|---|
| A. 静态 / 组合 | 文件与可解析性 | `run-all.ps1`（静态/PII/host/daemon/standalone UI/薄壳/组合）；内部用临时 home + `dsh --dump-config` | 每次改动必跑；不启动主 GUI |
| B. 组件/桥接冒烟 | 真实 headless Chromium + daemon/薄壳测试 | `node .\tests\standalone-ui-smoke.mjs`、`phase3-smoke.mjs`、`shell-ui-smoke.mjs`、`phase4-smoke.mjs` | 独立 UI/薄壳/桥接/代理改动必跑；无浏览器或 IPv6 loopback 时 SKIP |
| C. 有界面真机 | 真实 Remote / 原生 Desktop / 布局 | **隔离实例**：独立 DSH home + 独立 profile + 独立端口/用户数据目录 | 只有 A/B 覆盖不到时（如真实 DSH Web 远程策略、Desktop webview 租约/崩溃回退）；本规范重点 |

能从 A/B 得到结论时**不要**升级到 C；必须做 C 时不要在主实例上做。

## 2. 核心原则

1. **独立 HOME**：每个验证任务一个全新临时目录，由 `New-TempDshHome` 创建，
   名字带任务前缀；全程通过 `DSH_HOME` / `-DshHome` 指向它。绝不把临时 bundle、
   profile 行、`localStorage` 夹具写进 `~/.dsh`。
2. **独立实例**：需要 GUI 时，另起一个 DSH CLI（`dsh --profile verify web --port 0`）
   或另起一个带独立 `--user-data-dir` 的 Desktop 进程；不要停掉 / 重启用户正在用的
   Desktop，也不要借用它的窗口来跑自动化。
3. **独立工作区**：验证用的工作区目录放在临时 home 或系统临时目录下，命名唯一；
   结束即删。不要往仓库或用户工作区里塞探针文件（历史教训：多次靠 `git status`
   才发现遗留的 `a.txt`）。
4. **隔离 profile 名**：临时 home 里统一用 `verify`；CLI 拒绝用 `desktop` 等
   Electron 托管 profile 名。`verify-composition.ps1` 的做法是临时 home 下建
   `profiles/verify` junction 指向目标 profile，仅用于 `--dump-config`，不启动服务。
5. **取证归位**：截图 / CDP 结果放 `tmp/evidence/<任务名>/`，探针脚本放 `tmp/probe/`，
   两者都不入库（`tmp/` 已在 `.gitignore`）。证据要能回答「哪条路径、什么输入、
   什么输出」。
6. **收尾强制**：关闭验证进程 / 端口 / 临时 Explorer 窗口 → 删除临时 home 与工作区 →
   核对 `git status` 与 DSH 主进程命令行 / 端口已恢复。`-Keep` 只在明确需要留存现场
   时使用，并在汇报中写出保留路径。

## 3. 现成基础设施（`tests/_common.ps1`）

| 函数 | 作用 |
|---|---|
| `New-TempDshHome <prefix>` | 在系统临时目录创建唯一 home，返回绝对路径 |
| `Remove-TempDshHome <path>` | 递归删除临时 home（仅在确认路径属于临时目录后调用） |
| `Invoke-DshDump <dshCmd> <home> <profile>` | 临时设置 `DSH_HOME` 跑 `dsh --profile <p> --dump-config`，finally 恢复原环境变量 |
| `Find-DshDesktopRoot` | 定位 DSH Desktop 安装目录（含 `resources/runtime/cli/bin/dsh.cmd`） |

现成脚本是可参考的骨架：

- `tests/verify-composition.ps1`：临时 home + `profiles/verify` junction → `--dump-config` →
  断言两个 bundle 进入组合，finally 清 junction 与 home。**只读，不改真实 profile。**
- `tests/install-temp-profile.ps1`：在全新临时 home 里写最小 `profiles/verify/package.json`，
  调 `tools/install.ps1 -DshHome … -ProfileName verify`，断言目录 / junction / 组合，
  再 `-Uninstall` 断言复原；`-Keep` 可留现场。

## 4. 建立临时验证 home（组合 / CLI 层）

```powershell
. .\tests\_common.ps1
$desktop  = Find-DshDesktopRoot
$dshCmd   = Join-Path $desktop 'resources\runtime\cli\bin\dsh.cmd'
$home     = New-TempDshHome 'dsh-wse-verify-'
$profile  = Join-Path $home 'profiles\verify'
New-Item -ItemType Directory -Path $profile -Force | Out-Null
# 写最小 profile：dsh.profile.bundles 只放验证需要的核心 bundle；
# 需要插件时把本仓 bundle 以 link:./bundles/<name> 登记并在 bundles/ 建 junction。
$result = Invoke-DshDump $dshCmd $home 'verify'
# ... 断言 $result.Text / $result.Version ...
Remove-TempDshHome $home
```

## 4.5 仓内常驻测试 home（本机 DSH 插件测试的默认环境）

自 2026-12-21 起，本仓在 `<repo>\test-home\` 维护一个**常驻**的隔离 DSH home
（已 gitignore，不入库）。DSH 插件测试一律走它，**不在 C 盘真实数据环境
（`~/.dsh`）做任何安装 / 卸载 / 删除等危险操作**：

- 初始化 / 重装两 bundle：
  `.\tools\install.ps1 -Dev -DshHome .\test-home -ProfileName verify -NoVerify`
- 组合自检：设 `$env:DSH_HOME` 指向 test-home 后跑
  `<DSH>\resources\runtime\cli\bin\dsh.cmd --profile verify --dump-config`
- 隔离 Web 实例（C 层真机首选）：同上设 `DSH_HOME`，跑
  `dsh.cmd --profile verify --no-open --port 0`，用 headless Edge / CDP 连它取证；
  用完停进程、释放端口。
- 与「一次性临时 home」的区别：test-home 跨任务复用（改代码后 `install.ps1 -Dev`
  即刷新 junction，改 Host 半后重建 fiber / 重启该实例即生效），因此**不承诺用后
  即删**；其余纪律不变——独立 profile（verify）、独立端口、验证夹具放系统临时目录
  或 `E:\work\AIDev\AItmp\<任务>\`、收尾核对 `git status` 无遗留。
- 真实 `~/.dsh` 只读对待：`verify-composition.ps1` 的「临时 home + junction 指向真实
  profile、只跑 `--dump-config`」是唯一合规的读取方式；任何写入（安装、登记、
  localStorage、删除）都不允许。

## 5. 建立隔离 GUI 验证实例（有界面层）

两条路，按可用性选择：

### 5.1 隔离 Web 实例（首选）

DSH CLI 的 `web` 应用支持独立 home、独立 profile、独立端口：

```powershell
$env:DSH_HOME = $home
& $dshCmd --profile verify web --no-open --port 0
```

产物是一个本机 HTTP 地址；用浏览器 / CDP 连这个地址做验证。
它不启动 Desktop、不占用用户会话，也不需要 `--remote-debugging-port`。
注意：这条路径是 **Web 宿主**，没有 Desktop 原生 `desktopFiles`，
涉及原生文件操作 / 原生窗口的断言不能在 Web 上代用，请用 5.2 或降为 A/B 层。

### 5.2 隔离 Desktop 实例（仅原生能力必须时）

只有验证 **原生文件管理器、原生窗口、Desktop 特有 Remote** 时才用。
必须满足：独立 `--user-data-dir`、独立 `DSH_HOME`、独立 `--remote-debugging-port`，
与主实例完全不同；并且**不要在主实例上做验证**。

- 先记录主实例命令行与窗口矩形（`Get-CimInstance` + `GetWindowRect`），
  用于确认「主实例没被动过」。
- 启动隔离实例时把 `DSH_HOME` 指向临时 home，`--user-data-dir` 指向临时目录下的
  独立 Electron data 目录，`--remote-debugging-port` 选一个未占用端口。
- 若 DSH 有单实例 IPC（同 `--user-data-dir` 或已有实例）会拒绝第二实例，
  此时**不要 taskkill 主进程**，改走 5.1 或把此断言标记为「本机无法在隔离环境复验」。
- CDP 驱动只连自己端口的 `dsh-app://app/` 页面，证据写 `tmp/evidence/<任务名>/`。

## 6. 验证执行清单

1. 前置：记录 `git status`；记录主 DSH 进程命令行、窗口矩形、监听端口；
   确认临时目录名唯一。
2. 建 home：`New-TempDshHome`；只在该 home 下写 profile / bundle / 工作区夹具。
3. 起实例：A/B 层不需要进程；C 层用第 5 节的隔离方式，绝不复用主实例。
4. 执行断言：每条断言写清「输入 → 期望输出 → 实际输出」；截图必须能看出被测路径。
5. 收尾（必做，顺序执行）：
   - 关闭验证实例及其子进程；关闭验证打开的临时资源管理器 / 浏览器窗口；
   - 释放调试端口；
   - `Remove-TempDshHome`；确认仓库 `git status` 没有丢失的探针文件；
   - 核对主 DSH 命令行 / 端口 / 窗口矩形与前置记录一致（若中途曾操作主实例）。
6. 汇报：写明跑了哪几层、哪条路径、证据路径；**跳过某层必须说明原因**。

## 7. 反模式（本仓真实踩过的坑）

- 在真实 `~/.dsh` / 主实例上装 / 卸 / 删或跑插件测试：一律走仓内常驻测试 home
  `test-home\`（§4.5）或一次性临时 home；C 盘数据环境只读。
- 为取证反复 `Stop-Process` 主 DSH，再带 `--remote-debugging-port` 重启主实例：
  会打断用户会话；单实例 IPC 还会让新启动失败或继承旧参数，导致端口关不掉。
- 在主 profile 的 `~/.dsh/profiles/desktop` 里建夹具 / 改 `localStorage`：
  可能污染用户数据，且验证脚本不会自动清理。
- 在工作区根目录建探针文件后忘记删：靠 `git status` 才发现，见 `a.txt` 历史。
- 用错误的进程名过滤再 `Stop-Process`：过滤恒为空，或误杀自己所在的 DSH 子进程，
  导致命令中断。本仓脚本按可执行文件路径（`Get-CimInstance` 的 `ExecutablePath`，
  通常是 `the agent runtime.exe`）定位进程，而不是靠 `name =` 的字符串过滤。
- 在由 DSH 子进程生成的 shell 里执行 `taskkill /F /IM "the agent runtime.exe"`：
  会连带杀掉自己的父进程，命令被拦腰截断。需要停进程时用**脱离的 helper**
  （WMI `Win32_Process.Create` 启动 `cmd /c`）并按 PID 精确停止，且只在隔离实例上做。

## 8. 与既有文档的关系

- 门禁与层级定义：`AGENTS.md` §4、`tests/ACCEPTANCE.md`。
- 安装 / 卸载隔离验收：`tests/install-temp-profile.ps1`、本文件 §3–§4。
- 组合校验：`tests/verify-composition.ps1`。
- 发版前全量：`docs/RELEASE.md`。
