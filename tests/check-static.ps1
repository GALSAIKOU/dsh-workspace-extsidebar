# 静态检查：JS 语法、JSON 可解析、包元数据一致、旧名残留、PS1 BOM。
# 用法：.\tests\check-static.ps1
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '_common.ps1')

$repo = $script:RepoRoot
$pluginDir = Join-Path $repo 'packages\dsh-workspace-extsidebar'
$forkDir = Join-Path $repo 'forks\dsh-client-ui-layout-4col'
$wallpaperDir = Join-Path $repo 'packages\dsh-wallpaper'
$node = Get-NodeExe

Write-Host '== 静态检查'

# ---------------------------------------------------------------- JS 语法
if (-not $node) {
  Add-Fail '找不到 node，无法执行 JS 语法检查'
} else {
  $jsFiles = @()
  $jsFiles += Get-ChildItem -LiteralPath $pluginDir -Recurse -File |
    Where-Object { ($_.Extension -in @('.js', '.mjs')) -and ($_.FullName -notmatch '\\chunks\\') }
  $jsFiles += Get-ChildItem -LiteralPath $forkDir -Recurse -File |
    Where-Object { $_.Extension -eq '.js' }
  $jsFiles += Get-ChildItem -LiteralPath $wallpaperDir -Recurse -File |
    Where-Object { $_.Extension -in @('.js', '.mjs') }
  foreach ($file in $jsFiles) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $out = & $node --check $file.FullName 2>&1
    $code = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($code -ne 0) {
      Add-Fail "JS 语法错误：$($file.FullName)`n$($out -join "`n")"
    } else {
      Add-Pass "node --check $($file.FullName.Substring($repo.Length + 1))"
    }
  }
  # chunks 只做存在性检查（mermaid / xterm 为第三方浏览器构建，语法检查代价大）
  foreach ($chunk in @('chunks\markdown.js', 'chunks\mermaid.min.js', 'chunks\xterm.js', 'chunks\addon-fit.js', 'chunks\xterm.css', 'chunks\xterm.LICENSE.txt')) {
    if (Test-Path -LiteralPath (Join-Path $pluginDir $chunk)) {
      Add-Pass "chunk 存在 $chunk"
    } else {
      Add-Fail "缺少 chunk：$chunk"
    }
  }
}

# ---------------------------------------------------------------- JSON
$jsonFiles = @()
$jsonFiles += Get-ChildItem -LiteralPath $pluginDir -Recurse -File -Filter '*.json'
$jsonFiles += Get-ChildItem -LiteralPath $forkDir -Recurse -File -Filter '*.json'
$jsonFiles += Get-ChildItem -LiteralPath $wallpaperDir -Recurse -File -Filter '*.json'
foreach ($file in $jsonFiles) {
  try {
    $null = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
    Add-Pass "JSON 可解析 $($file.FullName.Substring($repo.Length + 1))"
  } catch {
    Add-Fail "JSON 解析失败 $($file.FullName)：$($_.Exception.Message)"
  }
}

# ---------------------------------------------------------------- 包元数据
$pluginPkg = Get-Content -LiteralPath (Join-Path $pluginDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$forkPkg = Get-Content -LiteralPath (Join-Path $forkDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$wallpaperPkg = Get-Content -LiteralPath (Join-Path $wallpaperDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json

if ($pluginPkg.name -eq 'dsh-workspace-extsidebar') { Add-Pass '主插件包名 = dsh-workspace-extsidebar' }
else { Add-Fail "主插件包名异常：$($pluginPkg.name)" }

if ($forkPkg.name -eq 'dsh-client-ui-layout-4col') { Add-Pass 'fork 包名 = dsh-client-ui-layout-4col' }
else { Add-Fail "fork 包名异常：$($forkPkg.name)" }

if ($pluginPkg.dsh.client.inject -contains 'dsh-client-ui-layout-4col') { Add-Pass '主插件 inject 声明 fork' }
else { Add-Fail '主插件 dsh.client.inject 未声明 dsh-client-ui-layout-4col' }

$cordis = Get-Content -LiteralPath (Join-Path $pluginDir 'cordis.patch.yml') -Raw -Encoding UTF8
if ($cordis -match '(?m)^\s*name:\s*dsh-workspace-extsidebar\s*$') { Add-Pass 'cordis patch 的 name 与包名一致' }
else { Add-Fail 'cordis.patch.yml 的 name 不是 dsh-workspace-extsidebar' }

foreach ($entry in $pluginPkg.files) {
  if ($entry -match '[*?]') { continue }
  if (Test-Path -LiteralPath (Join-Path $pluginDir $entry)) { Add-Pass "package.json files 条目存在：$entry" }
  else { Add-Fail "package.json files 条目缺失：$entry" }
}

# 壁纸 bundle 元数据
if ($wallpaperPkg.name -eq 'dsh-wallpaper') { Add-Pass '壁纸包名 = dsh-wallpaper' }
else { Add-Fail "壁纸包名异常：$($wallpaperPkg.name)" }

if ($wallpaperPkg.dsh.client.inject -contains '@deepseek-ai/dsh-client-runtime') { Add-Pass '壁纸 bundle inject 声明 client-runtime' }
else { Add-Fail '壁纸 bundle dsh.client.inject 未声明 @deepseek-ai/dsh-client-runtime' }

$wallpaperPatch = Get-Content -LiteralPath (Join-Path $wallpaperDir 'cordis.patch.yml') -Raw -Encoding UTF8
if ($wallpaperPatch -match '(?m)^\s*name:\s*dsh-wallpaper\s*$') { Add-Pass '壁纸 cordis patch 的 name 与包名一致' }
else { Add-Fail '壁纸 cordis.patch.yml 的 name 不是 dsh-wallpaper' }

foreach ($entry in $wallpaperPkg.files) {
  if ($entry -match '[*?]') { continue }
  if (Test-Path -LiteralPath (Join-Path $wallpaperDir $entry)) { Add-Pass "壁纸 files 条目存在：$entry" }
  else { Add-Fail "壁纸 package.json files 条目缺失：$entry" }
}

# locale 元数据（主插件 + 壁纸 bundle）
foreach ($dir in @($pluginDir, $wallpaperDir)) {
  foreach ($lang in @('zh', 'en')) {
    $localePath = Join-Path $dir "locale\$lang.json"
    $label = $dir.Substring($repo.Length + 1)
    try {
      $locale = Get-Content -LiteralPath $localePath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($locale.meta.title -and $locale.meta.description) { Add-Pass "$label locale/$lang.json 含 title/description" }
      else { Add-Fail "$label locale/$lang.json 缺少 meta.title 或 meta.description" }
    } catch {
      Add-Fail "$label locale/$lang.json 读取失败：$($_.Exception.Message)"
    }
  }
}

# ---------------------------------------------------------------- 旧名残留
$scanRoots = @(
  (Join-Path $repo 'packages'),
  (Join-Path $repo 'forks'),
  (Join-Path $repo 'tools'),
  (Join-Path $repo 'tests')
)
$allow = @('LESSONS.md', 'MANIFEST.original.json', 'install-offline.md')
$oldNames = @('dsh-workspace-sidebar-region', 'workspace-sidebar-region', 'dsh-workspace-sidebar-region-complete-offline')
$hits = @()
foreach ($root in $scanRoots) {
  if (-not (Test-Path -LiteralPath $root)) { continue }
  $files = Get-ChildItem -LiteralPath $root -Recurse -File |
    Where-Object { $_.Extension -in @('.js', '.mjs', '.json', '.md', '.yml', '.ps1', '.svg') -and $_.Name -ne 'mermaid.min.js' -and $_.Name -ne 'check-static.ps1' -and $allow -notcontains $_.Name }
  foreach ($file in $files) {
    $text = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8
    foreach ($old in $oldNames) {
      if ($text -and $text.Contains($old)) { $hits += "$($file.FullName.Substring($repo.Length + 1)) :: $old" }
    }
  }
}
if ($hits.Count -eq 0) { Add-Pass '源码/文档无旧插件名残留' }
else { foreach ($hit in $hits) { Add-Fail "旧名残留：$hit" } }

# ---------------------------------------------------------------- PS1 编码
$psFiles = Get-ChildItem -LiteralPath (Join-Path $repo 'tools') -Recurse -File -Filter '*.ps1'
$psFiles += Get-ChildItem -LiteralPath (Join-Path $repo 'tests') -Recurse -File -Filter '*.ps1'
foreach ($file in $psFiles) {
  $bytes = [System.IO.File]::ReadAllBytes($file.FullName)
  $hasBom = $bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF
  if ($hasBom) { Add-Pass "UTF-8 BOM $($file.Name)" }
  else { Add-Fail "缺少 UTF-8 BOM（Windows PowerShell 5.1 会乱码）：$($file.FullName)" }
}

# ---------------------------------------------------------------- 脚本命名一致性
$installText = Get-Content -LiteralPath (Join-Path $repo 'tools\install.ps1') -Raw -Encoding UTF8
foreach ($name in @('dsh-client-ui-layout-4col', 'dsh-workspace-extsidebar')) {
  if ($installText.Contains("'$name'")) { Add-Pass "install.ps1 登记 $name" }
  else { Add-Fail "install.ps1 未登记 $name" }
}

exit (Write-Summary '静态检查')