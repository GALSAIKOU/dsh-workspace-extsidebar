# 个人信息 / 凭证泄漏扫描：绝对用户路径、邮箱、IP、机器名、密钥形态、手机号。
# 用法：.\tests\check-pii.ps1 [-Verbose]
param(
  [switch]$ShowClean
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '_common.ps1')

$repo = $script:RepoRoot
Write-Host '== 个人信息 / 凭证扫描'

# 扫描范围：会随仓库/离线包分发的文件。第三方构建产物与二进制不参与文本扫描。
$scanRoots = @(
  (Join-Path $repo 'packages'),
  (Join-Path $repo 'forks'),
  (Join-Path $repo 'tools'),
  (Join-Path $repo 'tests'),
  (Join-Path $repo 'docs')
) | Where-Object { Test-Path -LiteralPath $_ }

$exts = @('.js', '.mjs', '.json', '.md', '.yml', '.yaml', '.ps1', '.svg', '.html', '.css', '.txt')
$excludeNames = @('mermaid.min.js', 'rg.exe', 'SHA256SUMS.txt')

# 每项：名称 / 正则 / 说明
$rules = @(
  @{ Name = 'Windows 用户目录绝对路径'; Pattern = '[A-Za-z]:\\Users\\[^\\\s"'']+'; Why = '会暴露本机用户名' },
  @{ Name = 'macOS 用户目录绝对路径'; Pattern = '/Users/[A-Za-z0-9._-]+/'; Why = '会暴露本机用户名' },
  @{ Name = '邮箱地址'; Pattern = '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}'; Why = '会暴露私人邮箱' },
  @{ Name = '内网 IPv4'; Pattern = '\b(?:10|127|172\.(?:1[6-9]|2\d|3[01])|192\.168)(?:\.\d{1,3}){2,3}\b'; Why = '会暴露内网拓扑' },
  @{ Name = 'OpenAI 风格密钥'; Pattern = 'sk-[A-Za-z0-9_-]{16,}'; Why = '密钥泄漏' },
  @{ Name = 'GitHub token'; Pattern = 'gh[pousr]_[A-Za-z0-9]{20,}'; Why = '密钥泄漏' },
  @{ Name = 'AWS access key'; Pattern = 'AKIA[0-9A-Z]{16}'; Why = '密钥泄漏' },
  @{ Name = '私钥块'; Pattern = '-----BEGIN [A-Z ]*PRIVATE KEY-----'; Why = '私钥泄漏' },
  @{ Name = '赋值型口令'; Pattern = '(?i)(password|passwd|pass|secret|api[_-]?key|access[_-]?key|auth[_-]?token)\s*[:=]\s*[''"][^''"]{8,}[''"]'; Why = '明文口令/密钥' },
  @{ Name = '中国手机号'; Pattern = '(?<!\d)1[3-9]\d{9}(?!\d)'; Why = '手机号属个人信息' },
  @{ Name = '本机机器名/账号'; Pattern = '(?i)desktop-7iu5elm|yqsgqmov|GALSAIKOU|zgcwork|zgc_theshorekeeper'; Why = '本机身份标识' }
)

# 规则自检：每条正则必须在其样例上命中（防止规则静默失效后整轮扫描假绿）。
# 本文件在 allowList 中，样例不会触发自身告警。
$selfTestSamples = @{
  'Windows 用户目录绝对路径' = 'C:\Users\demo\project\file.txt'
  'macOS 用户目录绝对路径'   = '/Users/demo/project/file.txt'
  '邮箱地址'                 = 'someone@example.com'
  '内网 IPv4'                = '192.168.1.10'
  'OpenAI 风格密钥'          = 'sk-abcdefghijklmnop1234'
  'GitHub token'             = 'ghp_abcdefghijklmnopqrstuvwx'
  'AWS access key'           = 'AKIAABCDEFGHIJKLMNOP'
  '私钥块'                   = '-----BEGIN RSA PRIVATE KEY-----'
  '赋值型口令'               = 'password = "hunter2hunter2"'
  '中国手机号'               = '13800138000'
  '本机机器名/账号'          = 'desktop-7iu5elm'
}
$selfTestFail = 0
foreach ($rule in $rules) {
  $sample = $selfTestSamples[$rule.Name]
  if (-not $sample) { Write-Host "  （无自检样例：$($rule.Name)）"; continue }
  if ($sample -match $rule.Pattern) {
    Add-Pass "规则自检：$($rule.Name)"
  } else {
    $selfTestFail++
    Add-Fail "规则自检失败（正则匹配不到样例）：$($rule.Name)"
  }
}

# 允许名单：文件相对路径（小写、反斜杠）→ 规则名数组；仅用于确实无害的固定样例
$allowList = @{
  'tests\check-pii.ps1' = @('邮箱地址', '中国手机号', '本机机器名/账号', 'Windows 用户目录绝对路径', 'macOS 用户目录绝对路径', 'OpenAI 风格密钥', 'GitHub token', 'AWS access key', '私钥块', '赋值型口令', '内网 IPv4')
}

$files = @()
foreach ($root in $scanRoots) {
  $files += Get-ChildItem -LiteralPath $root -Recurse -File |
    Where-Object { $exts -contains $_.Extension -and $excludeNames -notcontains $_.Name }
}
# 根级文档
foreach ($name in @('README.md', '.gitignore', 'AGENTS.md', 'MEMORY.md', 'NOTES.md')) {
  $p = Join-Path $repo $name
  if (Test-Path -LiteralPath $p) { $files += Get-Item -LiteralPath $p }
}

$hits = New-Object System.Collections.Generic.List[string]
$scanned = 0
foreach ($file in $files) {
  $rel = $file.FullName.Substring($repo.Length + 1).ToLowerInvariant()
  $scanned++
  $lineNo = 0
  foreach ($line in Get-Content -LiteralPath $file.FullName -Encoding UTF8) {
    $lineNo++
    foreach ($rule in $rules) {
      if ($allowList.ContainsKey($rel) -and $allowList[$rel] -contains $rule.Name) { continue }
      if ($line -match $rule.Pattern) {
        $hits.Add("[$($rule.Name)] $rel`:$lineNo  -> $($line.Trim())")
      }
    }
  }
}

Write-Host "  扫描 $scanned 个文本文件，命中 $($hits.Count) 处"
if ($hits.Count -eq 0) {
  Add-Pass '未发现个人信息 / 凭证泄漏'
} else {
  foreach ($hit in $hits) { Add-Fail $hit }
}
if ($ShowClean -and $hits.Count -eq 0) {
  Write-Host '  （规则：绝对用户路径 / 邮箱 / 内网 IP / 三类密钥形态 / 私钥块 / 赋值型口令 / 手机号 / 本机机器名）'
}

exit (Write-Summary 'PII 扫描')