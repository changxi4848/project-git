# 立即备份数据（数据库 + 文件内容），放到 server\data\backups\backup-时间
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $root 'server\data'
if (-not (Test-Path $src)) {
  Write-Host '还没有数据目录，先启动一次服务。' -ForegroundColor Yellow
  Read-Host '按回车退出'
  exit 0
}
$destRoot = Join-Path $src 'backups'
if (-not (Test-Path $destRoot)) { New-Item -ItemType Directory -Path $destRoot -Force | Out-Null }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$dst = Join-Path $destRoot ('backup-' + $stamp)

Write-Host ("正在备份到 {0}" -f $dst) -ForegroundColor Gray
robocopy $src $dst /E /XD (Join-Path $src 'backups') (Join-Path $src 'logs') /NFL /NDL /NJH /NJS /NP | Out-Null
$size = (Get-ChildItem $dst -Recurse -File | Measure-Object -Property Length -Sum).Sum
Write-Host ("✔ 备份完成，约 {0} MB" -f [math]::Round($size / 1MB, 1)) -ForegroundColor Green
Write-Host ("  位置：{0}" -f $dst)
Read-Host '按回车退出'
