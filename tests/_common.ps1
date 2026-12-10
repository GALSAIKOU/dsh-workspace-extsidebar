# 测试脚本公共函数（供 tests/*.ps1 dot-source 使用）。

$script:RepoRoot = Split-Path -Path $PSScriptRoot -Parent
$script:Failures = New-Object System.Collections.Generic.List[string]
$script:Passes = New-Object System.Collections.Generic.List[string]

function Add-Pass([string]$Message) {
  $script:Passes.Add($Message)
  Write-Host "  PASS  $Message" -ForegroundColor Green
}

function Add-Fail([string]$Message) {
  $script:Failures.Add($Message)
  Write-Host "  FAIL  $Message" -ForegroundColor Red
}

function Get-FailureCount { return $script:Failures.Count }
function Get-PassCount { return $script:Passes.Count }

function Write-Summary([string]$Title) {
  Write-Host ''
  if ($script:Failures.Count -eq 0) {
    Write-Host "== ${Title}: $($script:Passes.Count) 项通过，0 项失败" -ForegroundColor Green
    return 0
  }
  Write-Host "== ${Title}: $($script:Passes.Count) 项通过，$($script:Failures.Count) 项失败" -ForegroundColor Red
  foreach ($f in $script:Failures) { Write-Host "   - $f" -ForegroundColor Red }
  return 1
}

function Find-DshDesktopRoot([string]$Hint = '') {
  $candidates = New-Object System.Collections.Generic.List[string]
  if ($Hint) { $candidates.Add($Hint) }
  if ($env:DSH_DESKTOP_ROOT) { $candidates.Add($env:DSH_DESKTOP_ROOT) }
  $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\deepseek-harness'))
  $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'))
  $candidates.Add((Join-Path $env:LOCALAPPDATA 'DeepSeek Harness'))
  $candidates.Add((Join-Path $env:ProgramFiles 'DeepSeek Harness'))
  if (${env:ProgramFiles(x86)}) { $candidates.Add((Join-Path ${env:ProgramFiles(x86)} 'DeepSeek Harness')) }
  foreach ($key in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*')) {
    try {
      Get-ItemProperty $key -ErrorAction Stop | Where-Object { $_.DisplayName -like '*DeepSeek Harness*' -and $_.InstallLocation } | ForEach-Object { $candidates.Add($_.InstallLocation) }
    } catch { }
  }
  foreach ($candidate in $candidates) {
    if (-not $candidate) { continue }
    if (Test-Path -LiteralPath (Join-Path $candidate 'resources\runtime\cli\bin\dsh.cmd')) { return (Resolve-Path -LiteralPath $candidate).Path }
  }
  return $null
}

function Get-NodeExe {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function New-TempDshHome([string]$Prefix = 'dsh-wse-test-') {
  $created = Join-Path ([System.IO.Path]::GetTempPath()) ($Prefix + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $created -Force | Out-Null
  return $created
}

function Remove-TempDshHome([string]$Path) {
  if (-not $Path) { return }
  if (-not (Test-Path -LiteralPath $Path)) { return }
  Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue
}

function Invoke-DshDump([string]$DshCmd, [string]$DshHomePath, [string]$ProfileName) {
  $prevHome = $env:DSH_HOME
  $prevEap = $ErrorActionPreference
  try {
    $env:DSH_HOME = $DshHomePath
    $ErrorActionPreference = 'Continue'
    $dump = & $DshCmd --profile $ProfileName --dump-config 2>&1
    $text = ($dump | ForEach-Object { $_.ToString() }) -join "`n"
    $version = (& $DshCmd --version 2>&1 | ForEach-Object { $_.ToString().Trim() } | Where-Object { $_ }) -join ' '
    return [pscustomobject]@{ Text = $text; Version = $version; ExitCode = $LASTEXITCODE }
  } finally {
    $ErrorActionPreference = $prevEap
    $env:DSH_HOME = $prevHome
  }
}