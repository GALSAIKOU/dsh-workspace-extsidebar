# 组合校验：在临时 DSH home 中指向真实 profile，跑 dsh --dump-config，
# 断言两个 bundle 均进入 dsh.profile.bundles（不修改真实 profile）。
# 用法：.\tests\verify-composition.ps1 [-ProfileName desktop] [-DshHome <path>] [-DesktopRoot <path>]
param(
  [string]$ProfileName = 'desktop',
  [string]$DshHome = (Join-Path $env:USERPROFILE '.dsh'),
  [string]$DesktopRoot = ''
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '_common.ps1')

Write-Host '== 组合校验（dsh --dump-config）'

$profileDir = Join-Path $DshHome "profiles\$ProfileName"
if (-not (Test-Path -LiteralPath (Join-Path $profileDir 'package.json'))) {
  Add-Fail "找不到 profile：$profileDir（请先启动一次 DSH，或用 -DshHome/-ProfileName 指定）"
  exit (Write-Summary '组合校验')
}

$desktop = Find-DshDesktopRoot $DesktopRoot
if (-not $desktop) {
  Add-Fail '未找到 DSH Desktop 安装目录（可用 -DesktopRoot 指定）'
  exit (Write-Summary '组合校验')
}
$dshCmd = Join-Path $desktop 'resources\runtime\cli\bin\dsh.cmd'
Add-Pass "DSH Desktop：$desktop"

$tempHome = New-TempDshHome 'dsh-wse-compose-'
# CLI 拒绝以 desktop 等 Electron 托管 profile 名运行，因此临时 home 里统一登记为 verify，
# 再 junction 指向真实 profile 目录（与 install.ps1 的组合校验同法）。
$verifyName = 'verify'
$verifyProfile = Join-Path $tempHome "profiles\$verifyName"
New-Item -ItemType Directory -Path (Join-Path $tempHome 'profiles') -Force | Out-Null
try {
  New-Item -ItemType Junction -Path $verifyProfile -Target $profileDir | Out-Null
  $result = Invoke-DshDump $dshCmd $tempHome $verifyName

  Write-Host "  目标 DSH 版本：$($result.Version)"
  if ($result.Version -match '0\.3\.0-rc\.4') {
    Add-Pass 'DSH 版本与已验证版本一致（0.3.0-rc.4，fork 已重基线）'
  } else {
    Add-Fail "DSH 版本不是已验证的 0.3.0-rc.4：$($result.Version)（fork 可能需要重基线）"
  }

  if ($result.Text -match 'cannot resolve profile bundle') {
    Add-Fail "组合中存在无法解析的 bundle：`n$($result.Text)"
  } else {
    Add-Pass '没有 cannot resolve profile bundle'
  }

  foreach ($name in @('dsh-client-ui-layout-4col', 'dsh-workspace-extsidebar')) {
    if ($result.Text -match ('# == ' + [regex]::Escape($name))) {
      Add-Pass "bundle 进入组合：# $name"
    } else {
      Add-Fail "bundle 未进入组合：# $name（检查 profile 的 dsh.profile.bundles 与 node_modules 链接）"
    }
  }

  if ($result.Text -match '(?m)^- id:\s*workspace-extsidebar\s*$') {
    Add-Pass 'loader 行 id = workspace-extsidebar'
  } else {
    Add-Fail '组合中没有 workspace-extsidebar loader 行'
  }
} finally {
  if (Test-Path -LiteralPath $verifyProfile) { cmd /c rmdir "$verifyProfile" 2>&1 | Out-Null }
  Remove-TempDshHome $tempHome
}

exit (Write-Summary '组合校验')