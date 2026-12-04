# 服务进程守护：node 退出后自动重启（用于 24 小时运行的服务器）
# 由计划任务在开机时调用；也可以手动运行。
param(
  [string]$Root = ''
)
$ErrorActionPreference = 'Continue'
if (-not $Root) { $Root = Split-Path -Parent $PSScriptRoot }
Set-Location $Root

$logDir = Join-Path $Root 'server\data\logs'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$stopFlag = Join-Path $Root 'server\data\stop.flag'
if (Test-Path $stopFlag) { Remove-Item $stopFlag -Force }

while ($true) {
  $stamp = Get-Date -Format 'yyyyMMdd'
  $log = Join-Path $logDir ("server-{0}.log" -f $stamp)
  $err = $log + '.err'
  $ts = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  Add-Content -Path $log -Value ("[{0}] 启动 node server/index.js" -f $ts) -Encoding UTF8
  try {
    & node server/index.js *>> $log
  } catch {
    Add-Content -Path $err -Value ("[{0}] 启动异常：{1}" -f $ts, $_.Exception.Message) -Encoding UTF8
  }
  if (Test-Path $stopFlag) {
    Remove-Item $stopFlag -Force -ErrorAction SilentlyContinue
    Add-Content -Path $log -Value ("[{0}] 收到停止标记，守护退出" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')) -Encoding UTF8
    break
  }
  Add-Content -Path $log -Value ("[{0}] 进程退出，5 秒后重启" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')) -Encoding UTF8
  Start-Sleep -Seconds 5
}
