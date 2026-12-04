# 打包发布：生成可直接发给别人的 zip（不含本机数据、日志、备份、Electron 依赖）
# 注意：发布目录里可能有人直接解压运行过（repos.json / repos\ 就在里面）。
# 重新打包前会先把这些"运行数据"复制到 发布\_运行数据-时间\，绝不直接删除。
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$stamp = Get-Date -Format 'yyyyMMdd'
$outRoot = Join-Path $root '发布'
$stage = Join-Path $outRoot ('项目Git-团队版-' + $stamp)

if (-not (Test-Path $outRoot)) { New-Item -ItemType Directory -Path $outRoot -Force | Out-Null }

# ---------- 0) 保护"发布目录里运行过"的数据 ----------
$keepRoot = Join-Path $outRoot ('_运行数据-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
$protected = @()
$targets = @(Get-ChildItem $outRoot -Directory -Filter '项目Git-团队版-*' -ErrorAction SilentlyContinue)
foreach ($d in $targets) {
  $hasData = (Test-Path (Join-Path $d.FullName 'repos.json')) -or
             (Test-Path (Join-Path $d.FullName 'repos')) -or
             (Test-Path (Join-Path $d.FullName 'setup.json')) -or
             (Test-Path (Join-Path $d.FullName 'server\data'))
  if (-not $hasData) { continue }
  $dest = Join-Path $keepRoot $d.Name
  New-Item -ItemType Directory -Path $keepRoot -Force | Out-Null
  Copy-Item $d.FullName $dest -Recurse -Force
  $protected += $dest
}
if ($protected.Count -gt 0) {
  Write-Host ''
  Write-Host '  ⚠ 发现发布目录里有运行中的数据，已复制保存（不会被删除）：' -ForegroundColor Yellow
  foreach ($p in $protected) { Write-Host ('    ' + $p) -ForegroundColor Yellow }
  Write-Host '    需要继续使用请把整个目录复制到别处（例如 D:\项目Git-服务端）再启动。' -ForegroundColor Yellow
}

# 现在可以安全清理旧版本目录
foreach ($d in $targets) {
  try { Remove-Item $d.FullName -Recurse -Force -ErrorAction SilentlyContinue } catch {}
}

# ---------- 1) 复制服务端 ----------
New-Item -ItemType Directory -Path $stage -Force | Out-Null
$serverDst = Join-Path $stage 'server'
Copy-Item (Join-Path $root 'server') $serverDst -Recurse -Force -ErrorAction SilentlyContinue
foreach ($p in @('server\data', 'server\test')) {
  $full = Join-Path $stage $p
  if (Test-Path $full) { Remove-Item $full -Recurse -Force -ErrorAction SilentlyContinue }
}

# ---------- 2) 前端与共享模块 ----------
$desktopDst = Join-Path $stage 'desktop'
New-Item -ItemType Directory -Path $desktopDst -Force | Out-Null
foreach ($f in @('qa.js', 'engine.js', 'export-template.js')) {
  $src = Join-Path $root ('desktop\' + $f)
  if (Test-Path $src) { Copy-Item $src -Destination $desktopDst -Force }
}
foreach ($d in @('web', 'assets', 'seed')) {
  $src = Join-Path $root ('desktop\' + $d)
  if (Test-Path $src) { Copy-Item $src -Destination (Join-Path $desktopDst $d) -Recurse -Force }
}
$dbg = Join-Path $desktopDst 'web\debug-panel.js'
if (Test-Path $dbg) { Remove-Item $dbg -Force -ErrorAction SilentlyContinue }

# ---------- 3) 启动脚本与说明 ----------
foreach ($item in @('scripts', '一键启动.bat', '项目Git-控制台.bat', '部署说明.md')) {
  $src = Join-Path $root $item
  if (-not (Test-Path $src)) { continue }
  if ((Get-Item $src).PSIsContainer) {
    Copy-Item $src -Destination $stage -Recurse -Force
  } else {
    Copy-Item $src -Destination $stage -Force
  }
}

# tools：只带重置密码工具
$toolsDst = Join-Path $stage 'tools'
New-Item -ItemType Directory -Path $toolsDst -Force | Out-Null
$resetTool = Join-Path $root 'tools\reset-root.js'
if (Test-Path $resetTool) { Copy-Item $resetTool -Destination $toolsDst -Force }

# ---------- 4) 排除本机运行时文件 ----------
foreach ($rel in @('setup.json', 'repos.json', '访问信息.txt', 'scripts\pack.ps1')) {
  $f = Join-Path $stage $rel
  if (Test-Path $f) { Remove-Item $f -Force -ErrorAction SilentlyContinue }
}
Get-ChildItem $stage -Recurse -Include '访问信息*.txt', '*.bak', '*.log', '*.tmp' -File -ErrorAction SilentlyContinue |
  Remove-Item -Force -ErrorAction SilentlyContinue

# 确保 ps1 是 UTF-8 BOM（否则 Windows PowerShell 5.1 中文乱码）
Get-ChildItem $stage -Recurse -Filter *.ps1 -File -ErrorAction SilentlyContinue | ForEach-Object {
  $txt = [IO.File]::ReadAllText($_.FullName, [Text.Encoding]::UTF8)
  [IO.File]::WriteAllText($_.FullName, $txt, (New-Object Text.UTF8Encoding($true)))
}

# ---------- 5) 压缩 ----------
$zip = Join-Path $outRoot ('项目Git-团队版-' + $stamp + '.zip')
if (Test-Path $zip) { Remove-Item $zip -Force -ErrorAction SilentlyContinue }
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -CompressionLevel Optimal
$mb = [math]::Round((Get-Item $zip).Length / 1MB, 2)

Write-Host ''
Write-Host ("✔ 打包完成：{0}  ({1} MB)" -f $zip, $mb) -ForegroundColor Green
if ($protected.Count -gt 0) { Write-Host ("  运行数据已另存到：{0}" -f $keepRoot) -ForegroundColor Yellow }
Write-Host '  对方解压后双击「项目Git-控制台.bat」→ N 新建仓库。' -ForegroundColor Gray
Start-Process explorer.exe $outRoot
Read-Host '按回车退出'
