# 打包发布：生成可直接发给别人的 zip
# 重要：构建目录放在 build\ 里，绝不碰 发布\ 下的任何运行数据。
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$stamp = Get-Date -Format 'yyyyMMdd'
$outRoot = Join-Path $root '发布'
$buildRoot = Join-Path $root 'build'
$stage = Join-Path $buildRoot ('stage-' + $stamp)

if (-not (Test-Path $outRoot)) { New-Item -ItemType Directory -Path $outRoot -Force | Out-Null }
if (Test-Path $buildRoot) { Remove-Item $buildRoot -Recurse -Force -ErrorAction SilentlyContinue }
New-Item -ItemType Directory -Path $stage -Force | Out-Null

# 只做提醒：发布目录里可能有人直接解压运行过，不要在那里面长期用
$runtimeDirs = @(Get-ChildItem $outRoot -Directory -Filter '项目Git-团队版-*' -ErrorAction SilentlyContinue)
foreach ($d in $runtimeDirs) {
  $hasData = (Test-Path (Join-Path $d.FullName 'repos.json')) -or (Test-Path (Join-Path $d.FullName 'repos'))
  if ($hasData) {
    Write-Host ''
    Write-Host ('  ⚠ 发布目录里还有运行中的数据：' + $d.FullName) -ForegroundColor Yellow
    Write-Host '    本次打包不会删除它；但建议把整个目录复制到固定位置（如 D:\项目Git-服务端）再用。' -ForegroundColor Yellow
  }
}

# ---------- 1) 服务端（排除运行数据） ----------
$srcServer = Join-Path $root 'server'
$serverDst = Join-Path $stage 'server'
robocopy $srcServer $serverDst /E /XD (Join-Path $srcServer 'data') (Join-Path $srcServer 'test') /NFL /NDL /NJH /NJS /NP | Out-Null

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

# ---------- 3) 启动脚本、说明、工具 ----------
foreach ($item in @('scripts', '一键启动.bat', '项目Git-控制台.bat', '公网访问.bat', '部署说明.md')) {
  $src = Join-Path $root $item
  if (-not (Test-Path $src)) { continue }
  if ((Get-Item $src).PSIsContainer) { Copy-Item $src -Destination $stage -Recurse -Force }
  else { Copy-Item $src -Destination $stage -Force }
}
$toolsDst = Join-Path $stage 'tools'
New-Item -ItemType Directory -Path $toolsDst -Force | Out-Null
$resetTool = Join-Path $root 'tools\reset-root.js'
if (Test-Path $resetTool) { Copy-Item $resetTool -Destination $toolsDst -Force }

# ---------- 4) 排除本机运行时文件 ----------
foreach ($rel in @('setup.json', 'repos.json', '访问信息.txt', 'tunnel.pid', 'scripts\pack.ps1')) {
  $f = Join-Path $stage $rel
  if (Test-Path $f) { Remove-Item $f -Force -ErrorAction SilentlyContinue }
}
Get-ChildItem $stage -Recurse -Include '访问信息*.txt', '*.bak', '*.log', '*.tmp' -File -ErrorAction SilentlyContinue |
  Remove-Item -Force -ErrorAction SilentlyContinue

# ps1 必须是 UTF-8 BOM，否则 Windows PowerShell 5.1 中文乱码
Get-ChildItem $stage -Recurse -Filter *.ps1 -File -ErrorAction SilentlyContinue | ForEach-Object {
  $txt = [IO.File]::ReadAllText($_.FullName, [Text.Encoding]::UTF8)
  [IO.File]::WriteAllText($_.FullName, $txt, (New-Object Text.UTF8Encoding($true)))
}

# ---------- 5) 压缩 ----------
$zip = Join-Path $outRoot ('项目Git-团队版-' + $stamp + '.zip')
if (Test-Path $zip) { Remove-Item $zip -Force -ErrorAction SilentlyContinue }
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -CompressionLevel Optimal
$mb = [math]::Round((Get-Item $zip).Length / 1MB, 2)
Remove-Item $buildRoot -Recurse -Force -ErrorAction SilentlyContinue

Write-Host ''
Write-Host ("✔ 打包完成：{0}  ({1} MB)" -f $zip, $mb) -ForegroundColor Green
Write-Host '  对方解压后双击「项目Git-控制台.bat」→ N 新建仓库。' -ForegroundColor Gray
Start-Process explorer.exe $outRoot
Read-Host '按回车退出'
