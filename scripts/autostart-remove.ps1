# 卸载开机自启
$ErrorActionPreference = 'SilentlyContinue'
$taskName = 'ProjectGitServer'
schtasks /Delete /TN $taskName /F *> $null
if ($LASTEXITCODE -eq 0) {
  Write-Host '已卸载开机自启' -ForegroundColor Green
} else {
  Write-Host '没有找到开机自启任务' -ForegroundColor Yellow
}
Read-Host '按回车退出'
