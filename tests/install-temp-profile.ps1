# 隔离安装验收：在全新临时 DSH home 中执行 install.ps1（复制模式），
# 断言落盘结构、profile 登记、组合校验，再执行 -Uninstall 断言清理干净。
# 全程不触碰真实 profile。
# 用法：.\tests\install-temp-profile.ps1 [-Keep] [-Dev]
param(
  [switch]$Keep,
  [switch]$Dev
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '_common.ps1')

Write-Host '== 隔离安装验收（临时 DSH home）'

$desktop = Find-DshDesktopRoot
if (-not $desktop) {
  Add-Fail '未找到 DSH Desktop 安装目录'
  exit (Write-Summary '隔离安装')
}
$dshCmd = Join-Path $desktop 'resources\runtime\cli\bin\dsh.cmd'
$installer = Join-Path $script:RepoRoot 'tools\install.ps1'
$tempHome = New-TempDshHome 'dsh-wse-install-'
$profileName = 'verify'
$profileDir = Join-Path $tempHome "profiles\$profileName"

Write-Host "  临时 DSH home：$tempHome"

try {
  # 最小 profile：只声明两个核心 bundle，模拟新机首次启动后的状态
  New-Item -ItemType Directory -Path $profileDir -Force | Out-Null
  $profileJson = [ordered]@{
    name          = 'dsh-profile-verify'
    private       = $true
    dependencies  = [ordered]@{}
    dsh           = [ordered]@{ profile = [ordered]@{ bundles = @('@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app') } }
  }
  [System.IO.File]::WriteAllText(
    (Join-Path $profileDir 'package.json'),
    ($profileJson | ConvertTo-Json -Depth 10) + [Environment]::NewLine,
    (New-Object System.Text.UTF8Encoding($false))
  )
  Add-Pass '创建最小 profile（仅核心 bundle）'

  $installArgs = @('-DshHome', $tempHome, '-ProfileName', $profileName, '-SkipRipgrep', '-NoVerify')
  if ($Dev) { $installArgs += '-Dev' }
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $output = & powershell -NoProfile -ExecutionPolicy Bypass -File $installer @installArgs 2>&1
  $installCode = $LASTEXITCODE
  $ErrorActionPreference = $prevEap
  if ($installCode -ne 0) {
    Add-Fail "install.ps1 退出码 $installCode`n$($output -join "`n")"
  } else {
    Add-Pass 'install.ps1 执行成功'
  }

  # 落盘结构
  foreach ($name in @('dsh-client-ui-layout-4col', 'dsh-workspace-extsidebar')) {
    $bundlePath = Join-Path $profileDir "bundles\$name"
    $linkPath = Join-Path $profileDir "node_modules\$name"
    if (Test-Path -LiteralPath (Join-Path $bundlePath 'package.json')) { Add-Pass "bundles\$name 就位" }
    else { Add-Fail "bundles\$name 缺失" }
    if (Test-Path -LiteralPath $linkPath) { Add-Pass "node_modules\$name 链接就位" }
    else { Add-Fail "node_modules\$name 缺失" }
  }

  # profile 登记
  $manifest = Get-Content -LiteralPath (Join-Path $profileDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  foreach ($name in @('dsh-client-ui-layout-4col', 'dsh-workspace-extsidebar')) {
    if (@($manifest.dsh.profile.bundles) -contains $name) { Add-Pass "profile bundles 含 $name" }
    else { Add-Fail "profile bundles 缺 $name" }
    if ($manifest.dependencies.$name -eq "link:./bundles/$name") { Add-Pass "dependencies 登记 $name = link:./bundles/$name" }
    else { Add-Fail "dependencies 未正确登记 $name（实际：$($manifest.dependencies.$name)）" }
  }

  # 组合校验
  $result = Invoke-DshDump $dshCmd $tempHome $profileName
  if ($result.Text -match 'cannot resolve profile bundle') {
    Add-Fail "临时 home 组合存在无法解析的 bundle`n$($result.Text)"
  } else {
    Add-Pass '临时 home 组合无无法解析项'
  }
  foreach ($name in @('dsh-client-ui-layout-4col', 'dsh-workspace-extsidebar')) {
    if ($result.Text -match ('# == ' + [regex]::Escape($name))) { Add-Pass "临时 home 组合含 # $name" }
    else { Add-Fail "临时 home 组合缺 # $name" }
  }

  # 卸载
  $uninstallArgs = @('-DshHome', $tempHome, '-ProfileName', $profileName, '-Uninstall')
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $out2 = & powershell -NoProfile -ExecutionPolicy Bypass -File $installer @uninstallArgs 2>&1
  $uninstallCode = $LASTEXITCODE
  $ErrorActionPreference = $prevEap
  if ($uninstallCode -ne 0) {
    Add-Fail "install.ps1 -Uninstall 退出码 $uninstallCode`n$($out2 -join "`n")"
  } else {
    Add-Pass 'install.ps1 -Uninstall 执行成功'
  }
  foreach ($name in @('dsh-client-ui-layout-4col', 'dsh-workspace-extsidebar')) {
    if (-not (Test-Path -LiteralPath (Join-Path $profileDir "bundles\$name"))) { Add-Pass "卸载后 bundles\$name 已移除" }
    else { Add-Fail "卸载后 bundles\$name 仍存在" }
    if (-not (Test-Path -LiteralPath (Join-Path $profileDir "node_modules\$name"))) { Add-Pass "卸载后 node_modules\$name 已移除" }
    else { Add-Fail "卸载后 node_modules\$name 仍存在" }
  }
  $manifest2 = Get-Content -LiteralPath (Join-Path $profileDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $remaining = @($manifest2.dsh.profile.bundles)
  if ($remaining.Count -eq 2 -and $remaining -contains '@deepseek-ai/dsh-base' -and $remaining -contains '@deepseek-ai/dsh-web-app') {
    Add-Pass '卸载后 profile bundles 恢复为核心两项'
  } else {
    Add-Fail "卸载后 profile bundles 异常：$($remaining -join ', ')"
  }
  if (-not $manifest2.dependencies.'dsh-workspace-extsidebar' -and -not $manifest2.dependencies.'dsh-client-ui-layout-4col') {
    Add-Pass '卸载后 dependencies 已清理'
  } else {
    Add-Fail '卸载后 dependencies 仍有残留'
  }
} finally {
  if ($Keep) {
    Write-Host "  保留临时 home：$tempHome"
  } else {
    Remove-TempDshHome $tempHome
  }
}

exit (Write-Summary '隔离安装')