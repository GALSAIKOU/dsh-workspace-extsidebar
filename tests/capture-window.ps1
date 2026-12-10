# 真机验收取证：把 DSH 主窗口置前并按窗口矩形截图（只截 DSH，不受其它窗口遮挡）。
# 用法：.\tests\capture-window.ps1 [-Out <png>] [-ProcessName 'DeepSeek Harness']
param(
  [string]$Out = '',
  [string]$ProcessName = 'DeepSeek Harness'
)
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class Win32Cap {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
}
'@

# DSH 是 Per-Monitor DPI 应用：本进程不声明 DPI 感知时 GetWindowRect 只给逻辑像素，
# PrintWindow 会把 2560 宽的窗口画成 1707 宽，右缘被裁掉。
[void][Win32Cap]::SetProcessDPIAware()

$proc = Get-Process -Name $ProcessName -ErrorAction SilentlyContinue |
  Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $proc) { throw "找不到带主窗口的进程：$ProcessName" }

$h = $proc.MainWindowHandle
if ([Win32Cap]::IsIconic($h)) { [void][Win32Cap]::ShowWindow($h, 9) }   # SW_RESTORE
# 前台锁会让 SetForegroundWindow 静默失败（截到被压住的别的窗口），
# 用 AttachThreadInput 把自己的线程接到当前前台线程上再置前。
$fg = [Win32Cap]::GetForegroundWindow()
$fgPid = 0
$targetPid = 0
$fgThread = [Win32Cap]::GetWindowThreadProcessId($fg, [ref]$fgPid)
$targetThread = [Win32Cap]::GetWindowThreadProcessId($h, [ref]$targetPid)
if ($fgThread -ne $targetThread) {
  [void][Win32Cap]::AttachThreadInput($fgThread, $targetThread, $true)
  [void][Win32Cap]::BringWindowToTop($h)
  [void][Win32Cap]::SetForegroundWindow($h)
  [void][Win32Cap]::AttachThreadInput($fgThread, $targetThread, $false)
} else {
  [void][Win32Cap]::SetForegroundWindow($h)
}
Start-Sleep -Milliseconds 600
# PrintWindow 不依赖前台，置前失败也无妨（不再告警）。

$rect = New-Object Win32Cap+RECT
if (-not [Win32Cap]::GetWindowRect($h, [ref]$rect)) { throw 'GetWindowRect 失败' }
$width = $rect.Right - $rect.Left
$height = $rect.Bottom - $rect.Top
if ($width -le 0 -or $height -le 0) { throw "窗口矩形异常：${width}x${height}" }

$bmp = New-Object System.Drawing.Bitmap $width, $height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
# PrintWindow 直接让窗口自绘，不受遮挡影响；PW_RENDERFULLCONTENT=2 对 Chromium 生效
$ok = [Win32Cap]::PrintWindow($h, $hdc, 2)
$g.ReleaseHdc($hdc)
if (-not $ok) {
  $g.CopyFromScreen($rect.Left, $rect.Top, 0, 0, (New-Object System.Drawing.Size $width, $height))
}
$g.Dispose()

if (-not $Out) {
  $dir = Join-Path $PSScriptRoot '..\tmp\evidence'
  New-Item -ItemType Directory -Path $dir -Force | Out-Null
  $Out = Join-Path $dir ("dsh-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.png')
}
$Out = [System.IO.Path]::GetFullPath($Out)
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()

Write-Host "DSH 窗口已截图：$Out（${width}x${height}）"
Write-Host "标题：$($proc.MainWindowTitle)"