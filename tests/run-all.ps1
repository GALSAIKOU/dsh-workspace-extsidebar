# 一键测试：静态检查 → PII 扫描 → 宿主/独立 UI/薄壳/Phase 冒烟 → 组合校验（可选：隔离安装验收）。
# 用法：
#   .\tests\run-all.ps1
#   .\tests\run-all.ps1 -WithInstallTempProfile
#   .\tests\run-all.ps1 -SkipComposition
param(
  [switch]$SkipComposition,
  [switch]$WithInstallTempProfile
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '_common.ps1')

$repo = $script:RepoRoot
$node = Get-NodeExe
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $OutputEncoding = [System.Text.Encoding]::UTF8
} catch { }
$results = New-Object System.Collections.Generic.List[object]

function Invoke-Step([string]$Name, [string]$FileName, [string[]]$Arguments = @()) {
  Write-Host ''
  Write-Host "=== $Name ===" -ForegroundColor Cyan
  $path = Join-Path $PSScriptRoot $FileName
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $output = & powershell -NoProfile -ExecutionPolicy Bypass -File $path @Arguments 2>&1
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prevEap
  $output | ForEach-Object { Write-Host $_ }
  $timer.Stop()
  $results.Add([pscustomobject]@{ Name = $Name; Code = $code; Seconds = [math]::Round($timer.Elapsed.TotalSeconds, 1) })
  return $code
}

function Invoke-NodeStep([string]$Name, [string]$ScriptRelPath) {
  Write-Host ''
  Write-Host "=== $Name ===" -ForegroundColor Cyan
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  if (-not $node) {
    Write-Host '  找不到 node' -ForegroundColor Red
    $results.Add([pscustomobject]@{ Name = $Name; Code = 127; Seconds = 0 })
    return 127
  }
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $output = & $node (Join-Path $repo $ScriptRelPath) 2>&1
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prevEap
  $output | ForEach-Object { Write-Host $_ }
  $timer.Stop()
  $results.Add([pscustomobject]@{ Name = $Name; Code = $code; Seconds = [math]::Round($timer.Elapsed.TotalSeconds, 1) })
  return $code
}

[void](Invoke-Step '静态检查' 'check-static.ps1')
[void](Invoke-Step 'PII 扫描' 'check-pii.ps1')
[void](Invoke-NodeStep '宿主半冒烟' 'tests\host-smoke.mjs')
[void](Invoke-NodeStep '独立 daemon 冒烟' 'tests\daemon-smoke.mjs')
[void](Invoke-NodeStep '独立 UI 浏览器冒烟' 'tests\standalone-ui-smoke.mjs')
[void](Invoke-NodeStep '薄壳生命周期冒烟' 'tests\phase3-smoke.mjs')
[void](Invoke-NodeStep '薄壳桥接浏览器冒烟' 'tests\shell-ui-smoke.mjs')
[void](Invoke-NodeStep 'Phase 4 功能与迁移冒烟' 'tests\phase4-smoke.mjs')
if (-not $SkipComposition) { [void](Invoke-Step '组合校验' 'verify-composition.ps1') }
if ($WithInstallTempProfile) { [void](Invoke-Step '隔离安装验收' 'install-temp-profile.ps1') }

Write-Host ''
Write-Host '================ 汇总 ================'
$failed = 0
foreach ($r in $results) {
  if ($r.Code -eq 0) {
    Write-Host ("  PASS  {0,-24} {1,6}s" -f $r.Name, $r.Seconds) -ForegroundColor Green
  } else {
    $failed++
    Write-Host ("  FAIL  {0,-24} {1,6}s  (exit {2})" -f $r.Name, $r.Seconds, $r.Code) -ForegroundColor Red
  }
}
Write-Host ''
if ($failed -eq 0) {
  Write-Host "== 全量测试通过（$($results.Count) 步）" -ForegroundColor Green
  exit 0
} else {
  Write-Host "== $failed 步失败（共 $($results.Count) 步）" -ForegroundColor Red
  exit 1
}