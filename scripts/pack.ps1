# 打包发布：生成可直接发给别人的 zip（不含本机数据、日志、备份、Electron 依赖）
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$stamp = Get-Date -Format 'yyyyMMdd'
$outRoot = Join-Path $root '发布'
$stage = Join-Path $outRoot ('项目Git-团队版-' + $stamp)

if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Path $stage -Force | Out-Null

function Copy-Tree($from, $to) {
  if (-not (Test-Path $from)) { return }
  New-Item -ItemType Directory -Path $to -Force | Out-Null
  Copy-Item (Join-Path $from '*') -Destination $to -Recurse -Force
}

# 1) 服务端（排除数据目录与测试）
$serverDst = Join-Path $stage 'server'
Copy-Tree (Join-Path $root 'server') $serverDst
foreach ($p in @('server\data', 'server\test')) {
  $full = Join-Path $stage $p
  if (Test-Path $full) { Remove-Item $full -Recurse -Force -ErrorAction SilentlyContinue }
}

# 2) 前端与共享模块（只要 Web 运行时需要的）
$desktopDst = Join-Path $stage 'desktop'
New-Item -ItemType Directory -Path $desktopDst -Force | Out-Null
foreach ($f in @('qa.js', 'engine.js', 'export-template.js')) {
  $src = Join-Path $root ('desktop\' + $f)
  if (Test-Path $src) { Copy-Item $src -Destination $desktopDst -Force }
}
foreach ($d in @('web', 'assets', 'seed')) {
  $src = Join-Path $root ('desktop\' + $d)
  if (Test-Path $src) { Copy-Tree $src (Join-Path $desktopDst $d) }
}
# 前端调试面板不需要发给别人
$dbg = Join-Path $desktopDst 'web\debug-panel.js'
if (Test-Path $dbg) { Remove-Item $dbg -Force }

# 3) 启动脚本与说明
foreach ($item in @('scripts', 'tools\reset-root.js',
                    '项目Git-控制台.bat', '一键启动.bat', '部署说明.md')) {
  $src = Join-Path $root $item
  if (-not (Test-Path $src)) { Write-Host ("跳过（不存在）：{0}" -f $item) -ForegroundColor DarkGray; continue }
  if ((Get-Item $src).PSIsContainer) {
    Copy-Tree $src (Join-Path $stage $item)
  } else {
    $dst = Join-Path $stage $item
    $dir = Split-Path $dst -Parent
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    Copy-Item $src -Destination $dst -Force
  }
}

# 4) 清掉不该带的东西
Get-ChildItem $stage -Recurse -Include *.bak, *.bak*, *.log, *.tmp, '访问信息*.txt' -File -ErrorAction SilentlyContinue |
  Remove-Item -Force -ErrorAction SilentlyContinue
$localSetup = Join-Path $stage 'setup.json'
if (Test-Path $localSetup) { Remove-Item $localSetup -Force }

# 4.1) 排除控制台自身与本机运行时文件
foreach ($rel in @('scripts\pack.ps1', 'setup.json', 'repos.json', '访问信息.txt')) {
  $f = Join-Path $stage $rel
  if (Test-Path $f) { Remove-Item $f -Force -ErrorAction SilentlyContinue }
}
Get-ChildItem $stage -Recurse -Include '访问信息*.txt' -File -ErrorAction SilentlyContinue | Remove-Item -Force

# 4.2) 确保所有 ps1 是 UTF-8 with BOM（Windows PowerShell 5.1 否则会把中文当 ANSI 解析出错）
Get-ChildItem $stage -Recurse -Filter *.ps1 -File -ErrorAction SilentlyContinue | ForEach-Object {
  $txt = [IO.File]::ReadAllText($_.FullName, [Text.Encoding]::UTF8)
  [IO.File]::WriteAllText($_.FullName, $txt, (New-Object Text.UTF8Encoding($true)))
}

# 5) 压缩
$zip = Join-Path $outRoot ('项目Git-团队版-' + $stamp + '.zip')
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -CompressionLevel Optimal
$mb = [math]::Round((Get-Item $zip).Length / 1MB, 1)

Write-Host ''
Write-Host ("✔ 打包完成：{0}  ({1} MB)" -f $zip, $mb) -ForegroundColor Green
Write-Host '  对方解压后双击「一键启动.bat」，按提示设置端口和管理员账号即可。' -ForegroundColor Gray
Start-Process explorer.exe $outRoot
Read-Host '按回车退出'
