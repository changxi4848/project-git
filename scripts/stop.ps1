# 停止项目Git 服务
$ErrorActionPreference = 'SilentlyContinue'
$procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*server/index.js*' }
if (-not $procs) {
  Write-Host '服务没有在运行。' -ForegroundColor Yellow
  Start-Sleep -Seconds 1
  exit 0
}
$ids = ($procs | ForEach-Object { $_.ProcessId }) -join ', '
$procs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Write-Host ("已停止服务（PID: {0}）" -f $ids) -ForegroundColor Green
Start-Sleep -Seconds 1
