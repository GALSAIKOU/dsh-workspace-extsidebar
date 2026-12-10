<#
  install.ps1 - 安装 / 卸载 dsh-workspace-extsidebar 及其必需的四栏布局 fork。

  两种形态共用本脚本：
    * 仓库形态：bundles 取自 <repo>/packages 与 <repo>/forks，vendor 取自 <repo>/vendor；
    * 离线包形态：bundles 取自 <kit>/bundles，vendor 取自 <kit>/vendor。

  两种模式：
    * 默认（复制）：把 bundle 复制进 <profile>\bundles\，之后可删除仓库/解压目录；
    * -Dev（链接）：<profile>\bundles\<name> 直接 junction 到仓库源目录，
      改代码后只需重启 DSH 即可生效，适合开发维护。

  本脚本不访问网络、不调用 pnpm：
    1. 准备 bundle 到 <profile>\bundles\（复制或 junction），并在 <profile>\node_modules\
       建立与 pnpm link: 依赖一致的 junction；
    2. 把随包的 @vscode/ripgrep（win32-x64）放进 <profile>\node_modules\@vscode\，
       作为宿主未自带 ripgrep 时的兜底（可用 -SkipRipgrep 跳过）；
    3. 在 profile 的 package.json 中登记 link: 依赖与 dsh.profile.bundles；
    4. 用 DSH 自带的 dsh --dump-config 在临时 DSH home 中验证组合。

  用法（PowerShell）：
      .\tools\install.ps1                 # 复制安装（仓库形态）
      .\tools\install.ps1 -Dev            # 开发链接安装（仓库形态）
      .\tools\install.ps1 -ProfileName desktop
      .\tools\install.ps1 -DshHome 'E:\dsh-home'
      .\tools\install.ps1 -DesktopRoot 'D:\DSH'
      .\tools\install.ps1 -SkipRipgrep
      .\tools\install.ps1 -Uninstall
      .\tools\install.ps1 -Force          # DSH 正在运行时也继续（不推荐）

  默认要求 DSH Desktop 已退出：安装会改写 profile 的 package.json 与 node_modules。
#>
[CmdletBinding()]
param(
  [string]$DshHome = (Join-Path $env:USERPROFILE '.dsh'),
  [string]$ProfileName = 'desktop',
  [string]$DesktopRoot = '',
  [switch]$Dev,
  [switch]$SkipRipgrep,
  [switch]$Uninstall,
  [switch]$Force,
  [switch]$NoVerify
)

$ErrorActionPreference = 'Stop'
$kitRoot = $PSScriptRoot
$repoRoot = Split-Path -Path $kitRoot -Parent
$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$bundleNames = @('dsh-client-ui-layout-4col', 'dsh-workspace-extsidebar')
$profileDir = Join-Path $DshHome "profiles\$ProfileName"
$manifestPath = Join-Path $profileDir 'package.json'

# ------------------------------------------------------------------ utilities

function Read-Text([string]$Path) {
  $text = [System.IO.File]::ReadAllText($Path, $script:Utf8NoBom)
  if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
  return $text
}

function Get-Manifest([string]$Path) {
  $text = Read-Text $Path
  try {
    return ($text | ConvertFrom-Json)
  } catch {
    throw "profile 的 package.json 不是合法 JSON：$Path`n$($_.Exception.Message)"
  }
}

function Save-Manifest($Manifest, [string]$Path) {
  $json = $Manifest | ConvertTo-Json -Depth 100
  if (-not $json.EndsWith("`n")) { $json += [Environment]::NewLine }
  [System.IO.File]::WriteAllText($Path, $json, $script:Utf8NoBom)
}

function Get-BundleSelection($Manifest) {
  if ($null -eq $Manifest.dsh) { return @() }
  if ($null -eq $Manifest.dsh.profile) { return @() }
  if ($null -eq $Manifest.dsh.profile.bundles) { return @() }
  return @($Manifest.dsh.profile.bundles)
}

function Ensure-ProfileDsh($Manifest) {
  if (-not ($Manifest.PSObject.Properties.Name -contains 'dsh') -or $null -eq $Manifest.dsh) {
    $Manifest | Add-Member -NotePropertyName dsh -NotePropertyValue ([pscustomobject]@{}) -Force
  }
  if (-not ($Manifest.dsh.PSObject.Properties.Name -contains 'profile') -or $null -eq $Manifest.dsh.profile) {
    $Manifest.dsh | Add-Member -NotePropertyName profile -NotePropertyValue ([pscustomobject]@{}) -Force
  }
}

function Set-BundleSelection($Manifest, [string[]]$Names) {
  Ensure-ProfileDsh $Manifest
  if ($Manifest.dsh.profile.PSObject.Properties.Name -contains 'bundles') {
    $Manifest.dsh.profile.bundles = @($Names)
  } else {
    $Manifest.dsh.profile | Add-Member -NotePropertyName bundles -NotePropertyValue @($Names) -Force
  }
}

function Set-Dependency($Manifest, [string]$Name, [string]$Spec) {
  if (-not ($Manifest.PSObject.Properties.Name -contains 'dependencies') -or $null -eq $Manifest.dependencies) {
    $Manifest | Add-Member -NotePropertyName dependencies -NotePropertyValue ([pscustomobject]@{}) -Force
  }
  if ($Manifest.dependencies.PSObject.Properties.Name -contains $Name) {
    $Manifest.dependencies.$Name = $Spec
  } else {
    $Manifest.dependencies | Add-Member -NotePropertyName $Name -NotePropertyValue $Spec -Force
  }
}

function Remove-Dependency($Manifest, [string]$Name) {
  if ($null -eq $Manifest.dependencies) { return }
  $Manifest.dependencies.PSObject.Properties.Remove($Name)
}

function Remove-Path([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return }
  $item = Get-Item -LiteralPath $Path -Force
  if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    # rmdir 删除 junction 本身，不跟随到目标
    cmd /c rmdir "$Path" 2>&1 | Out-Null
  } else {
    Remove-Item -LiteralPath $Path -Recurse -Force
  }
  if (Test-Path -LiteralPath $Path) { throw "无法删除：$Path" }
}

function Copy-Tree([string]$Source, [string]$Destination) {
  New-Item -ItemType Directory -Path (Split-Path -Path $Destination -Parent) -Force | Out-Null
  robocopy $Source $Destination /E /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "复制失败（robocopy $LASTEXITCODE）：$Source -> $Destination" }
}

function Resolve-BundleSource([string]$Name) {
  $candidates = @(
    (Join-Path $kitRoot "bundles\$Name"),
    (Join-Path $repoRoot "packages\$Name"),
    (Join-Path $repoRoot "forks\$Name")
  )
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath (Join-Path $candidate 'package.json')) { return (Resolve-Path -LiteralPath $candidate).Path }
  }
  throw "找不到 bundle 源目录：$Name（已查 bundles\ / packages\ / forks\）"
}

function Resolve-VendorRoot() {
  foreach ($candidate in @((Join-Path $kitRoot 'vendor'), (Join-Path $repoRoot 'vendor'))) {
    if (Test-Path -LiteralPath (Join-Path $candidate 'ripgrep')) { return (Resolve-Path -LiteralPath $candidate).Path }
  }
  return $null
}

# ------------------------------------------------------------------ main checks

if (-not (Test-Path -LiteralPath $manifestPath)) {
  throw "找不到 DSH profile：$profileDir`n请先启动一次 DSH Desktop 让 profile 初始化，或用 -DshHome / -ProfileName 指定正确位置。"
}

$running = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
# 运行中守卫只对「正在运行的那个 DSH 自己用的 home」生效；装到临时 home（测试用）不受影响。
$defaultHome = Join-Path $env:USERPROFILE '.dsh'
$targetPath = [System.IO.Path]::GetFullPath($DshHome).TrimEnd([char]92)
$defaultPath = [System.IO.Path]::GetFullPath($defaultHome).TrimEnd([char]92)
$isLiveHome = $targetPath -ieq $defaultPath
if ($running.Count -gt 0 -and -not $Force -and $isLiveHome) {
  throw "DSH Desktop 正在运行（PID: $($running.Id -join ', ')）。请先完全退出 DSH，或加 -Force 强制继续。"
}

$manifest = Get-Manifest $manifestPath
$bundles = Get-BundleSelection $manifest

# ------------------------------------------------------------------ uninstall

if ($Uninstall) {
  Write-Host "== 卸载：$($bundleNames -join ', ')"
  $kept = @($bundles | Where-Object { $bundleNames -notcontains $_ })
  Set-BundleSelection $manifest $kept
  foreach ($name in $bundleNames) { Remove-Dependency $manifest $name }
  Copy-Item -LiteralPath $manifestPath -Destination "$manifestPath.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')" -Force
  Save-Manifest $manifest $manifestPath
  foreach ($name in $bundleNames) {
    Remove-Path (Join-Path $profileDir "node_modules\$name")
    Remove-Path (Join-Path $profileDir "bundles\$name")
  }
  Write-Host '== 已移除两个 bundle；ripgrep 兜底与 DSH 自带依赖未动。'
  Write-Host '== 重启 DSH Desktop 后恢复三栏布局。'
  exit 0
}

# ------------------------------------------------------------------ install

$mode = if ($Dev) { 'dev-link' } else { 'copy' }
Write-Host "== DSH home   : $DshHome"
Write-Host "== profile    : $ProfileName ($profileDir)"
Write-Host "== 安装模式   : $mode"

foreach ($name in $bundleNames) {
  $src = Resolve-BundleSource $name
  $version = (Get-Manifest (Join-Path $src 'package.json')).version
  $dst = Join-Path $profileDir "bundles\$name"
  Remove-Path $dst
  New-Item -ItemType Directory -Path (Split-Path -Path $dst -Parent) -Force | Out-Null
  if ($Dev) {
    New-Item -ItemType Junction -Path $dst -Target $src | Out-Null
  } else {
    Copy-Tree $src $dst
  }
  $link = Join-Path $profileDir "node_modules\$name"
  Remove-Path $link
  New-Item -ItemType Directory -Path (Split-Path -Path $link -Parent) -Force | Out-Null
  try {
    New-Item -ItemType Junction -Path $link -Target $dst | Out-Null
  } catch {
    Write-Warning "无法创建 junction（$($_.Exception.Message)），改为复制目录。"
    Copy-Tree $dst $link
  }
  Write-Host "   $name@$version -> bundles\$name ($mode) + node_modules junction"
}

# ripgrep 兜底：DSH 0.2.2-rc.5 的 app.asar 已自带 @vscode/ripgrep-win32-x64，
# 这里只在 profile 中缺失时补一份，避免宿主版本不含 ripgrep 时内容搜索不可用。
$vendorRoot = Resolve-VendorRoot
if (-not $SkipRipgrep -and $env:OS -eq 'Windows_NT' -and $vendorRoot) {
  $rgRoot = Join-Path $vendorRoot 'ripgrep\@vscode'
  foreach ($pkg in @('ripgrep', 'ripgrep-win32-x64')) {
    $src = Join-Path $rgRoot $pkg
    if (-not (Test-Path -LiteralPath (Join-Path $src 'package.json'))) { continue }
    $dst = Join-Path $profileDir "node_modules\@vscode\$pkg"
    if (Test-Path -LiteralPath $dst) {
      Write-Host "   @vscode/$pkg 已存在，跳过（保留宿主/现有版本）"
      continue
    }
    Copy-Tree $src $dst
    Write-Host "   @vscode/$pkg -> node_modules\@vscode\$pkg（ripgrep 兜底）"
  }
}

$kept = @($bundles | Where-Object { $bundleNames -notcontains $_ })
Set-BundleSelection $manifest (@($kept) + $bundleNames)
foreach ($name in $bundleNames) { Set-Dependency $manifest $name "link:./bundles/$name" }
Copy-Item -LiteralPath $manifestPath -Destination "$manifestPath.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')" -Force
Save-Manifest $manifest $manifestPath
Write-Host '== 已登记 dsh.profile.bundles 与 link: 依赖'

# ------------------------------------------------------------------ verify

function Find-DesktopRoot([string]$Hint) {
  $candidates = New-Object System.Collections.Generic.List[string]
  if ($Hint) { $candidates.Add($Hint) }
  if ($env:DSH_DESKTOP_ROOT) { $candidates.Add($env:DSH_DESKTOP_ROOT) }
  $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\deepseek-harness'))
  $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'))
  $candidates.Add((Join-Path $env:LOCALAPPDATA 'DeepSeek Harness'))
  $candidates.Add((Join-Path $env:ProgramFiles 'DeepSeek Harness'))
  if (${env:ProgramFiles(x86)}) { $candidates.Add((Join-Path ${env:ProgramFiles(x86)} 'DeepSeek Harness')) }
  foreach ($key in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*')) {
    try {
      Get-ItemProperty $key -ErrorAction Stop | Where-Object { $_.DisplayName -like '*DeepSeek Harness*' -and $_.InstallLocation } | ForEach-Object { $candidates.Add($_.InstallLocation) }
    } catch { }
  }
  foreach ($candidate in $candidates) {
    if (-not $candidate) { continue }
    if (Test-Path -LiteralPath (Join-Path $candidate 'resources\runtime\cli\bin\dsh.cmd')) { return $candidate }
  }
  return $null
}

if (-not $NoVerify) {
  $desktop = Find-DesktopRoot $DesktopRoot
  if (-not $desktop) {
    Write-Warning '未找到 DSH Desktop 安装目录，跳过组合校验。可用 -DesktopRoot 指定后重跑。'
  } else {
    $dshCmd = Join-Path $desktop 'resources\runtime\cli\bin\dsh.cmd'
    Write-Host "== 校验：$dshCmd"
    $prevHome = $env:DSH_HOME
    $prevEap = $ErrorActionPreference
    $verifyHome = Join-Path ([System.IO.Path]::GetTempPath()) ("dsh-wse-verify-" + [guid]::NewGuid().ToString('N'))
    $verifyProfile = Join-Path $verifyHome 'profiles\verify'
    New-Item -ItemType Directory -Path (Join-Path $verifyHome 'profiles') -Force | Out-Null
    New-Item -ItemType Junction -Path $verifyProfile -Target $profileDir | Out-Null
    try {
      $env:DSH_HOME = $verifyHome
      $ErrorActionPreference = 'Continue'
      $versionText = (& $dshCmd --version 2>&1 | ForEach-Object { $_.ToString().Trim() } | Where-Object { $_ }) -join ' '
      $dump = & $dshCmd --profile verify --dump-config 2>&1
      $dumpText = ($dump | ForEach-Object { $_.ToString() }) -join "`n"
    } finally {
      $ErrorActionPreference = $prevEap
      $env:DSH_HOME = $prevHome
      cmd /c rmdir "$verifyProfile" 2>&1 | Out-Null
      Remove-Item $verifyHome -Recurse -Force -ErrorAction SilentlyContinue
    }
    $missing = @($bundleNames | Where-Object { $dumpText -notmatch ('# == ' + [regex]::Escape($_)) })
    $unresolved = $dumpText -match 'cannot resolve profile bundle'
    if ($versionText) {
      Write-Host "== 目标 DSH 版本：$versionText（本包在 0.2.2-rc.5 上验证）"
      if ($versionText -notmatch '0\.2\.2-rc\.5') {
        Write-Warning 'DSH 版本与本包验证版本不同：四栏 fork 基于 0.2.2-rc.5，可能需要同步升级。'
      }
    }
    if ($missing.Count -gt 0 -or $unresolved) {
      Write-Host $dumpText
      throw "组合校验失败：$($missing -join ', ') 未进入 dsh.profile.bundles；请检查上面的 dump 输出。"
    }
    Write-Host '== 组合校验通过：两个 bundle 均已挂载'
  }
}

Write-Host ''
Write-Host '安装完成。下一步：'
Write-Host ("  1) 启动 DSH Desktop（托盘确认 profile 为 `"$ProfileName`"）。")
Write-Host '  2) 刷新 Web 页面；打开任意工作区，会话区域右侧应出现第四栏。'
Write-Host '  3) 设置 -> 插件 中应同时看到 dsh-client-ui-layout-4col 与 dsh-workspace-extsidebar。'
Write-Host '  4) 改动 / Git 页需要系统 git；打包下载需要系统 tar（Windows 10 1803+ 自带）。'
