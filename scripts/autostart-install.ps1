# 安装开机自启（当前用户登录 Windows 时自动启动服务）
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$bat = Join-Path $root '一键启动.bat'
if (-not (Test-Path $bat)) {
  Write-Host '找不到 一键启动.bat' -ForegroundColor Red
  Read-Host '按回车退出'
  exit 1
}
$taskName = 'ProjectGitServer'
schtasks /Query /TN $taskName *> $null
if ($LASTEXITCODE -eq 0) {
  Write-Host ("开机自启已存在：{0}" -f $taskName) -ForegroundColor Yellow
} else {
  schtasks /Create /TN $taskName /TR ('"' + $bat + '"') /SC ONLOGON /RL LIMITED /F | Out-Null
  if ($LASTEXITCODE -eq 0) {
    Write-Host ("已安装开机自启：{0}" -f $taskName) -ForegroundColor Green
  } else {
    Write-Host '安装失败，请用管理员身份重新运行' -ForegroundColor Red
  }
}
Read-Host '按回车退出'
