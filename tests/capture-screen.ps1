# 真机验收取证：截取主屏并列出 DSH 窗口标题（UI 验收留证用）。
# 用法：.\tests\capture-screen.ps1 [-Out <png>]
param(
  [string]$Out = ''
)
$ErrorActionPreference = 'Stop'
if (-not $Out) {
  $dir = Join-Path $PSScriptRoot '..\tmp\evidence'
  New-Item -ItemType Directory -Path $dir -Force | Out-Null
  $Out = Join-Path $dir ("screen-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.png')
}
$Out = [System.IO.Path]::GetFullPath($Out)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose()
$bmp.Dispose()

Write-Host "截图已保存：$Out"
$dsh = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
if ($dsh.Count -eq 0) {
  Write-Host 'DSH Desktop 未在运行'
} else {
  foreach ($p in $dsh) {
    if ($p.MainWindowTitle) { Write-Host "DSH 窗口：[$($p.Id)] $($p.MainWindowTitle)" }
  }
}