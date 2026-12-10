<#
  build-offline.ps1 - 生成 dsh-workspace-extsidebar 完整离线安装包。

  产物：
    dist/dsh-workspace-extsidebar-complete-offline/
      ├── README-安装说明.md
      ├── MANIFEST.json
      ├── SHA256SUMS.txt
      ├── install.ps1
      ├── bundles/dsh-client-ui-layout-4col/
      ├── bundles/dsh-workspace-extsidebar/
      └── vendor/ripgrep/@vscode/{ripgrep,ripgrep-win32-x64}

  bundle 内容只复制各自 package.json 的 `files` 白名单（与 npm 同源），
  主插件额外带 verify/render-smoke.mjs；设计稿、开发文档、测试与笔记不进入产物。

  构建后自动按 SHA256SUMS.txt 回验，并可选打 zip。

  用法：
      .\tools\build-offline.ps1
      .\tools\build-offline.ps1 -Zip
      .\tools\build-offline.ps1 -OutDir 'D:\dist'
#>
[CmdletBinding()]
param(
  [string]$OutDir = '',
  [switch]$Zip
)

$ErrorActionPreference = 'Stop'
$toolsDir = $PSScriptRoot
$repoRoot = Split-Path -Path $toolsDir -Parent
if (-not $OutDir) { $OutDir = Join-Path $repoRoot 'dist' }

$packageName = 'dsh-workspace-extsidebar-complete-offline'
$stage = Join-Path $OutDir $packageName
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Get-PackageJson([string]$Path) {
  return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json)
}

function Copy-Tree([string]$Source, [string]$Destination) {
  New-Item -ItemType Directory -Path (Split-Path -Path $Destination -Parent) -Force | Out-Null
  robocopy $Source $Destination /E /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "复制失败（robocopy $LASTEXITCODE）：$Source -> $Destination" }
}

# 按 package.json 的 files 白名单复制 bundle（与 npm 打包同源），仓库内的设计稿、
# 开发文档、测试与笔记不进入产物。每条白名单必须至少命中一个文件，防止改了
# files 却漏带运行文件。主插件额外带渲染冒烟：离线包 README 的校验步骤要用。
$bundleExtras = @{
  'dsh-workspace-extsidebar' = @('verify/render-smoke.mjs')
}

function Copy-Bundle([string]$Name, [string]$Source, [string]$Destination) {
  $pkg = Get-PackageJson (Join-Path $Source 'package.json')
  if (-not $pkg.files) { throw "bundle $Name 的 package.json 缺少 files 白名单" }
  New-Item -ItemType Directory -Path $Destination -Force | Out-Null
  $all = Get-ChildItem -LiteralPath $Source -Recurse -File
  $entries = @('package.json') + @($pkg.files) + @($bundleExtras[$Name])
  foreach ($entry in $entries) {
    if (-not $entry) { continue }
    $pattern = $entry.Replace('\', '/')
    $matched = @($all | Where-Object {
      $_.FullName.Substring($Source.Length + 1).Replace('\', '/') -like $pattern
    })
    if ($matched.Count -eq 0) { throw "bundle $Name：files 条目未匹配到文件：$entry" }
    foreach ($file in $matched) {
      $target = Join-Path $Destination $file.FullName.Substring($Source.Length + 1)
      New-Item -ItemType Directory -Path (Split-Path -Path $target -Parent) -Force | Out-Null
      Copy-Item -LiteralPath $file.FullName -Destination $target -Force
    }
  }
}

$sources = [ordered]@{
  'dsh-client-ui-layout-4col'      = Join-Path $repoRoot 'forks\dsh-client-ui-layout-4col'
  'dsh-workspace-extsidebar'       = Join-Path $repoRoot 'packages\dsh-workspace-extsidebar'
}
foreach ($name in $sources.Keys) {
  if (-not (Test-Path -LiteralPath (Join-Path $sources[$name] 'package.json'))) {
    throw "缺少 bundle 源目录：$($sources[$name])"
  }
}
$ripgrepRoot = Join-Path $repoRoot 'vendor\ripgrep\@vscode'
if (-not (Test-Path -LiteralPath (Join-Path $ripgrepRoot 'ripgrep\package.json'))) {
  throw "缺少 ripgrep 兜底：$ripgrepRoot"
}

# ---------------------------------------------------------------- stage

if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
New-Item -ItemType Directory -Path $stage -Force | Out-Null

foreach ($name in $sources.Keys) {
  Copy-Bundle $name $sources[$name] (Join-Path $stage "bundles\$name")
}
Copy-Tree $ripgrepRoot (Join-Path $stage 'vendor\ripgrep\@vscode')
Copy-Item -LiteralPath (Join-Path $toolsDir 'install.ps1') -Destination (Join-Path $stage 'install.ps1') -Force
Copy-Item -LiteralPath (Join-Path $repoRoot 'docs\install-offline.md') -Destination (Join-Path $stage 'README-安装说明.md') -Force

# ---------------------------------------------------------------- manifest

$layout = Get-PackageJson (Join-Path $sources['dsh-client-ui-layout-4col'] 'package.json')
$plugin = Get-PackageJson (Join-Path $sources['dsh-workspace-extsidebar'] 'package.json')
$rg = Get-PackageJson (Join-Path $ripgrepRoot 'ripgrep\package.json')
$rgWin = Get-PackageJson (Join-Path $ripgrepRoot 'ripgrep-win32-x64\package.json')
$rgVersion = $rg.version
if ($rgWin.version -ne $rgVersion) { $rgVersion = "$($rg.version)/$($rgWin.version)" }

$manifest = [ordered]@{
  package            = $packageName
  builtAt            = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss zzz')
  verifiedDshVersion = '0.2.2-rc.5'
  entry              = 'install.ps1'
  bundles            = @(
    [ordered]@{
      name     = 'dsh-client-ui-layout-4col'
      version  = $layout.version
      path     = 'bundles/dsh-client-ui-layout-4col'
      required = $true
      role     = '四栏布局 fork：禁用并替换宿主 ui-layout，提供 workspacebar 第四轨道与根插槽'
      patch    = 'cordis.patch.yml'
    },
    [ordered]@{
      name     = 'dsh-workspace-extsidebar'
      version  = $plugin.version
      path     = 'bundles/dsh-workspace-extsidebar'
      required = $true
      role     = '主插件：工作区绑定第四栏（文件 / 改动 / Git / 任务 / 终端）与懒加载查看器'
      patch    = 'cordis.patch.yml'
    }
  )
  vendoredDependencies = @(
    [ordered]@{ name = '@vscode/ripgrep'; version = $rg.version; path = 'vendor/ripgrep/@vscode/ripgrep'; reason = 'ripgrep 包入口；宿主未自带 @vscode/ripgrep 时的兜底' },
    [ordered]@{ name = '@vscode/ripgrep-win32-x64'; version = $rgWin.version; path = 'vendor/ripgrep/@vscode/ripgrep-win32-x64'; reason = 'win32-x64 的 rg.exe 二进制' }
  )
  hostProvided       = @(
    'react',
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-ui-layout（由 fork 替换）',
    '@deepseek-ai/dsh-client-locale / renderer / session / theme / shortcuts',
    'workspaceFiles / connection / webServer 等宿主服务'
  )
  systemDependencies = @(
    [ordered]@{ name = 'git'; required = $false; usedBy = '改动页 / Git 页'; note = '不在包内；缺失时对应页显示错误，其余功能不受影响' },
    [ordered]@{ name = 'tar'; required = $false; usedBy = '文件页「打包下载」'; note = 'Windows 10 1803+ 自带；缺失时打包下载不可用' }
  )
}
$manifestJson = $manifest | ConvertTo-Json -Depth 10
[System.IO.File]::WriteAllText((Join-Path $stage 'MANIFEST.json'), $manifestJson + [Environment]::NewLine, $utf8NoBom)

# ---------------------------------------------------------------- SHA256SUMS

$lines = New-Object System.Collections.Generic.List[string]
$files = Get-ChildItem -LiteralPath $stage -Recurse -File | Where-Object { $_.Name -ne 'SHA256SUMS.txt' } | Sort-Object FullName
foreach ($file in $files) {
  $rel = $file.FullName.Substring($stage.Length + 1).Replace('\', '/')
  $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
  $lines.Add("$hash  $rel")
}
[System.IO.File]::WriteAllText((Join-Path $stage 'SHA256SUMS.txt'), ($lines -join [Environment]::NewLine) + [Environment]::NewLine, $utf8NoBom)

# ---------------------------------------------------------------- verify hashes

$bad = @()
foreach ($line in $lines) {
  $parts = $line -split '  ', 2
  $path = Join-Path $stage ($parts[1].Replace('/', '\'))
  if (-not (Test-Path -LiteralPath $path)) { $bad += "MISSING $($parts[1])"; continue }
  $actual = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $parts[0]) { $bad += "MISMATCH $($parts[1])" }
}
if ($bad.Count -gt 0) { throw "SHA256 回验失败：`n$($bad -join "`n")" }

Write-Host "== 离线包已生成：$stage"
Write-Host "== 文件数：$($files.Count)（SHA256 回验全绿）"
Write-Host "== 版本：fork $($layout.version) / plugin $($plugin.version) / ripgrep $rgVersion"

if ($Zip) {
  $zipPath = Join-Path $OutDir "$packageName.zip"
  if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
  Compress-Archive -LiteralPath $stage -DestinationPath $zipPath -CompressionLevel Optimal
  $size = [math]::Round((Get-Item -LiteralPath $zipPath).Length / 1MB, 2)
  Write-Host "== zip：$zipPath ($size MB)"
}