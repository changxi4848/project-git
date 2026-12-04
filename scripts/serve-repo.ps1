# 单个仓库的守护进程：node 退出后 5 秒自动重启
param(
  [string]$Root = '',
  [string]$RepoId = ''
)
$ErrorActionPreference = 'Continue'
if (-not $Root) { $Root = Split-Path -Parent $PSScriptRoot }
Set-Location $Root

$reposFile = Join-Path $Root 'repos.json'
function Load-Repo {
  if (-not (Test-Path $reposFile)) { return $null }
  try {
    $obj = ([IO.File]::ReadAllText($reposFile, [Text.Encoding]::UTF8)) | ConvertFrom-Json
    return ($obj.repos | Where-Object { $_.id -eq $RepoId } | Select-Object -First 1)
  } catch { return $null }
}

$repo = Load-Repo
if (-not $repo) { exit 1 }
$abs = if ([IO.Path]::IsPathRooted($repo.dataDir)) { $repo.dataDir } else { Join-Path $Root $repo.dataDir }
$logDir = Join-Path $abs 'logs'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$stopFlag = Join-Path $abs 'stop.flag'
if (Test-Path $stopFlag) { Remove-Item $stopFlag -Force }

$env:PG_DATA_DIR = $abs
$env:PG_WEB_HOST = '0.0.0.0'
$env:PG_WEB_PORT = [string]$repo.port
if ($repo.adminEmail) { $env:PG_ROOT_EMAIL = [string]$repo.adminEmail }
if ($repo.adminPassword) { $env:PG_ROOT_PASSWORD = [string]$repo.adminPassword }

while ($true) {
  $log = Join-Path $logDir ('server-' + (Get-Date -Format 'yyyyMMdd') + '.log')
  $ts = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  Add-Content -Path $log -Value ("[{0}] 启动仓库 {1}（端口 {2}）" -f $ts, $repo.name, $repo.port) -Encoding UTF8
  try {
    & node server/index.js *>> $log
  } catch {
    Add-Content -Path ($log + '.err') -Value ("[{0}] {1}" -f $ts, $_.Exception.Message) -Encoding UTF8
  }
  if (Test-Path $stopFlag) {
    Remove-Item $stopFlag -Force -ErrorAction SilentlyContinue
    Add-Content -Path $log -Value ("[{0}] 收到停止标记，守护退出" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')) -Encoding UTF8
    break
  }
  Add-Content -Path $log -Value ("[{0}] 进程退出，5 秒后重启" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')) -Encoding UTF8
  Start-Sleep -Seconds 5
  # 配置可能被改（端口/账号），重新读取
  $again = Load-Repo
  if (-not $again) { break }
  $repo = $again
  $env:PG_WEB_PORT = [string]$repo.port
}
