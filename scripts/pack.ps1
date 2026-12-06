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
$runtimeDirs = @(Get-ChildItem $outRoot -Directory -Filter '项目共知-团队版-*' -ErrorAction SilentlyContinue)
foreach ($d in $runtimeDirs) {
  $hasData = (Test-Path (Join-Path $d.FullName 'repos.json')) -or (Test-Path (Join-Path $d.FullName 'repos'))
  if ($hasData) {
    Write-Host ''
    Write-Host ('  ⚠ 发布目录里还有运行中的数据：' + $d.FullName) -ForegroundColor Yellow
    Write-Host '    本次打包不会删除它；但建议把整个目录复制到固定位置（如 D:\项目共知-服务端）再用。' -ForegroundColor Yellow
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
foreach ($item in @('skill', 'windows启动点这里.bat', 'linux启动点这里.sh', 'launcher.js', '运行前说明-必看.md', '示例导入文件')) {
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
foreach ($rel in @('setup.json', 'repos.json', '访问信息.txt', 'tunnel.pid')) {
  $f = Join-Path $stage $rel
  if (Test-Path $f) { Remove-Item $f -Force -ErrorAction SilentlyContinue }
}
Get-ChildItem $stage -Recurse -Include '访问信息*.txt', '*.bak*', '*.log', '*.tmp', 'bench.js' -File -ErrorAction SilentlyContinue |
  Remove-Item -Force -ErrorAction SilentlyContinue

# ps1 必须是 UTF-8 BOM，否则 Windows PowerShell 5.1 中文乱码
Get-ChildItem $stage -Recurse -Filter *.ps1 -File -ErrorAction SilentlyContinue | ForEach-Object {
  $txt = [IO.File]::ReadAllText($_.FullName, [Text.Encoding]::UTF8)
  [IO.File]::WriteAllText($_.FullName, $txt, (New-Object Text.UTF8Encoding($true)))
}

# Linux/mac 启动脚本必须是 LF
Get-ChildItem $stage -Recurse -Filter *.sh -File -ErrorAction SilentlyContinue | ForEach-Object {
  $txt = [IO.File]::ReadAllText($_.FullName, [Text.Encoding]::UTF8) -replace "`r`n", "`n"
  [IO.File]::WriteAllText($_.FullName, $txt, (New-Object Text.UTF8Encoding($false)))
}

# ---------- 5) 压缩：内网版（Windows） ----------
$zip = Join-Path $outRoot ('项目共知-团队版-' + $stamp + '.zip')
if (Test-Path $zip) { Remove-Item $zip -Force -ErrorAction SilentlyContinue }
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -CompressionLevel Optimal
$mb = [math]::Round((Get-Item $zip).Length / 1MB, 2)

# ---------- 6) 公网版（Linux，不含 Windows 脚本） ----------
$stagePub = Join-Path $buildRoot ('stage-public-' + $stamp)
New-Item -ItemType Directory -Path $stagePub -Force | Out-Null
robocopy (Join-Path $root 'server') (Join-Path $stagePub 'server') /E /XD (Join-Path $root 'server\data') (Join-Path $root 'server\test') /NFL /NDL /NJH /NJS /NP | Out-Null
$desktopPub = Join-Path $stagePub 'desktop'
New-Item -ItemType Directory -Path $desktopPub -Force | Out-Null
foreach ($f in @('qa.js', 'engine.js', 'export-template.js')) {
  $src = Join-Path $root ('desktop\' + $f)
  if (Test-Path $src) { Copy-Item $src -Destination $desktopPub -Force }
}
foreach ($d in @('web', 'assets', 'seed')) {
  $src = Join-Path $root ('desktop\' + $d)
  if (Test-Path $src) { Copy-Item $src -Destination (Join-Path $desktopPub $d) -Recurse -Force }
}
foreach ($item in @('skill', 'deploy')) {
  $src = Join-Path $root $item
  if (Test-Path $src) { Copy-Item $src -Destination $stagePub -Recurse -Force }
}
foreach ($doc in @('运行前说明-必看.md', '示例导入文件')) {
  $src = Join-Path $root $doc
  if (!(Test-Path $src)) { continue }
  if ((Get-Item $src).PSIsContainer) { Copy-Item $src -Destination $stagePub -Recurse -Force }
  else { Copy-Item $src -Destination $stagePub -Force }
}
$toolsPub = Join-Path $stagePub 'tools'
New-Item -ItemType Directory -Path $toolsPub -Force | Out-Null
foreach ($t in @('reset-root.js', 'set-public-defaults.js')) {
  $src = Join-Path $root ('tools\' + $t)
  if (Test-Path $src) { Copy-Item $src -Destination $toolsPub -Force }
}
# Linux 脚本必须是 LF 换行，不能被 Windows 的 CRLF 破坏
Get-ChildItem $stagePub -Recurse -Filter *.sh -File -ErrorAction SilentlyContinue | ForEach-Object {
  $txt = [IO.File]::ReadAllText($_.FullName, [Text.Encoding]::UTF8) -replace "`r`n", "`n"
  [IO.File]::WriteAllText($_.FullName, $txt, (New-Object Text.UTF8Encoding($false)))
}
$zipPub = Join-Path $outRoot ('项目共知-公网版-Linux-' + $stamp + '.zip')
if (Test-Path $zipPub) { Remove-Item $zipPub -Force -ErrorAction SilentlyContinue }
Compress-Archive -Path (Join-Path $stagePub '*') -DestinationPath $zipPub -CompressionLevel Optimal
$mbPub = [math]::Round((Get-Item $zipPub).Length / 1MB, 2)

Remove-Item $buildRoot -Recurse -Force -ErrorAction SilentlyContinue

Write-Host ''
Write-Host ("✔ 内网版（Windows）：{0}  ({1} MB)" -f $zip, $mb) -ForegroundColor Green
Write-Host ("✔ 公网版（Linux）：  {0}  ({1} MB)" -f $zipPub, $mbPub) -ForegroundColor Green
Write-Host '  内网版：Windows 双击「windows启动点这里.bat」；Linux/mac 运行 bash linux启动点这里.sh。' -ForegroundColor Gray
Write-Host '  公网版：上传到 Linux 服务器，sudo bash deploy/linux/install.sh（详见 部署说明-公网版.md）。' -ForegroundColor Gray
Start-Process explorer.exe $outRoot
Read-Host '按回车退出'
