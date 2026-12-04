# 完全清空数据并重启（危险操作，会删除所有项目/卡片/文件）
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$data = Join-Path $root 'server\data'

Write-Host ''
Write-Host '  ⚠ 这一步会删除全部数据：项目、卡片、上传的文件、账号、操作记录' -ForegroundColor Red
Write-Host '  ⚠ 删除后无法恢复（除非先备份）' -ForegroundColor Red
Write-Host ''
$ans = Read-Host '  确认继续请输入大写 YES'
if ($ans -ne 'YES') { Write-Host '  已取消。' -ForegroundColor Yellow; Read-Host '按回车退出'; exit 0 }

$doBackup = Read-Host '  删除前先备份一份？(Y/n，默认 Y)'
if ($doBackup -eq '' -or $doBackup -match '^[Yy]') {
  & (Join-Path $PSScriptRoot 'backup.ps1') 6>$null | Out-Null
  Write-Host '  已备份到 server\data\backups\' -ForegroundColor Green
}

# 1) 停服务
$procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*server/index.js*' }
if ($procs) {
  $procs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Write-Host '  已停止服务' -ForegroundColor Gray
  Start-Sleep -Seconds 1
}

# 2) 删除数据（保留备份目录）
if (Test-Path $data) {
  $backupDir = Join-Path $data 'backups'
  if (Test-Path $backupDir) {
    $keep = Join-Path $root '_backup-before-reset'
    if (Test-Path $keep) { Remove-Item $keep -Recurse -Force }
    Move-Item $backupDir $keep -Force
  }
  Remove-Item $data -Recurse -Force
  Write-Host '  ✔ 数据已清空' -ForegroundColor Green
  if (Test-Path (Join-Path $root '_backup-before-reset')) {
    Write-Host '  备份已移到：_backup-before-reset\' -ForegroundColor Gray
  }
}

# 3) 是否连配置一起重置
$resetCfg = Read-Host '  是否也重置端口/管理员账号配置？(y/N，默认 N，保留则用原账号密码重建)'
$cfg = Join-Path $root 'setup.json'
if ($resetCfg -match '^[Yy]' -and (Test-Path $cfg)) {
  Remove-Item $cfg -Force
  Write-Host '  已删除 setup.json，下次启动会重新询问端口和管理员账号' -ForegroundColor Yellow
} else {
  Write-Host '  保留 setup.json：重启后 0 号账户仍是原来的邮箱/密码' -ForegroundColor Gray
}

Write-Host ''
Write-Host '  现在双击「一键启动.bat」或「项目Git-控制台.bat」即可从空白状态重新开始。' -ForegroundColor Cyan
$go = Read-Host '  现在就启动？(Y/n，默认 Y)'
if ($go -eq '' -or $go -match '^[Yy]') {
  & (Join-Path $PSScriptRoot 'console.ps1') -Start
}
