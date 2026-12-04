# 公网访问：用 Cloudflare Tunnel（免费）把本机服务映射到公网 HTTPS 地址
# 单入口：启动 / 停止 / 查看地址
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$log = Join-Path $root 'tunnel.log'
$pidFile = Join-Path $root 'tunnel.pid'

function Get-RepoPort {
  try {
    $r = Get-Content (Join-Path $root 'repos.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $repo = $r.repos | Where-Object { -not $_.deletedAt } | Select-Object -First 1
    if ($repo -and $repo.port) { return [int]$repo.port }
  } catch {}
  return 8787
}

function Get-PublicUrl {
  if (-not (Test-Path $log)) { return $null }
  $m = Select-String -Path $log -Pattern 'https://[a-z0-9\-]+\.trycloudflare\.com' | Select-Object -First 1
  if ($m) { return $m.Matches[0].Value }
  return $null
}

function Get-Cloudflared {
  $cf = Get-Command cloudflared -ErrorAction SilentlyContinue
  if ($cf) { return $cf.Source }
  $local = Join-Path $root 'cloudflared.exe'
  if (Test-Path $local) { return $local }
  return $null
}

function Show-Menu {
  Clear-Host
  Write-Host ''
  Write-Host '  ============================================' -ForegroundColor Cyan
  Write-Host '   公网访问（Cloudflare Tunnel）' -ForegroundColor Cyan
  Write-Host '  ============================================' -ForegroundColor Cyan
  Write-Host ('   本机端口：' + (Get-RepoPort))
  $running = $false
  if (Test-Path $pidFile) {
    $oldPid = (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($oldPid) { $p = Get-Process -Id $oldPid -ErrorAction SilentlyContinue; if ($p) { $running = $true } }
  }
  Write-Host ('   隧道状态：' + $(if ($running) { '运行中' } else { '未启动' }))
  $url = Get-PublicUrl
  if ($url) { Write-Host ('   公网地址：' + $url) -ForegroundColor Green }
  Write-Host '  --------------------------------------------' -ForegroundColor DarkGray
  Write-Host '   1) 启动公网访问'
  Write-Host '   2) 停止公网访问'
  Write-Host '   3) 查看公网地址 / 日志'
  Write-Host '   0) 退出'
  Write-Host '  --------------------------------------------' -ForegroundColor DarkGray
}

function Start-Tunnel {
  $exe = Get-Cloudflared
  if (-not $exe) {
    Write-Host ''
    Write-Host '  没有检测到 cloudflared（Cloudflare 隧道工具，免费，不需要域名）' -ForegroundColor Yellow
    Write-Host '  安装方式（任选一种）：'
    Write-Host '    A) 命令行：winget install --id Cloudflare.cloudflared'
    Write-Host '    B) 下载 cloudflared-windows-amd64.exe，改名 cloudflared.exe 放到本目录'
    Write-Host ''
    $ans = Read-Host '  现在打开下载页？(Y/n)'
    if ($ans -notmatch '^[Nn]') { Start-Process 'https://github.com/cloudflare/cloudflared/releases/latest' }
    Read-Host '  安装好后重新运行本脚本，回车返回'
    return
  }
  $port = Get-RepoPort
  if (Test-Path $log) { Remove-Item $log -Force -ErrorAction SilentlyContinue }
  Write-Host ("  正在为 http://127.0.0.1:{0} 建立公网地址..." -f $port) -ForegroundColor Gray
  $p = Start-Process -FilePath $exe -ArgumentList @('tunnel', '--url', ("http://127.0.0.1:$port"), '--no-autoupdate') `
    -RedirectStandardOutput $log -RedirectStandardError $log -WindowStyle Hidden -PassThru
  Set-Content -Path $pidFile -Value $p.Id -Encoding ASCII
  $url = $null
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    $url = Get-PublicUrl
    if ($url) { break }
  }
  Write-Host ''
  if ($url) {
    Write-Host ('  公网地址：' + $url) -ForegroundColor Green
    Write-Host '  任何人打开这个地址都能访问登录页（HTTPS）。' -ForegroundColor DarkGray
    Write-Host '  注意：地址是临时的，关掉隧道就失效；重启后一般会变。' -ForegroundColor Yellow
    Write-Host '  安全建议：在「设置 → 公开访问」里关闭注册，只让管理员建号。' -ForegroundColor Yellow
  } else {
    Write-Host '  没有拿到公网地址，日志末尾：' -ForegroundColor Red
    if (Test-Path $log) { Get-Content $log -Tail 15 | ForEach-Object { Write-Host ('    ' + $_) -ForegroundColor DarkGray } }
  }
}

function Stop-Tunnel {
  $stopped = $false
  if (Test-Path $pidFile) {
    $oldPid = (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($oldPid) {
      Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
      if (Get-Process -Id $oldPid -ErrorAction SilentlyContinue) { } else { $stopped = $true }
    }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
  }
  Get-Process cloudflared -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue; $stopped = $true }
  if ($stopped) { Write-Host '  已停止公网访问' -ForegroundColor Green } else { Write-Host '  隧道没有在运行' -ForegroundColor Yellow }
}

while ($true) {
  Show-Menu
  $c = Read-Host '   请选择'
  if ($c -eq '1') { Start-Tunnel; Read-Host '按回车返回菜单' }
  elseif ($c -eq '2') { Stop-Tunnel; Read-Host '按回车返回菜单' }
  elseif ($c -eq '3') {
    $u = Get-PublicUrl
    if ($u) { Write-Host ('  公网地址：' + $u) -ForegroundColor Green } else { Write-Host '  还没有公网地址' }
    if (Test-Path $log) { Write-Host '  日志末尾：' -ForegroundColor DarkGray; Get-Content $log -Tail 12 | ForEach-Object { Write-Host ('    ' + $_) -ForegroundColor DarkGray } }
    Read-Host '按回车返回菜单'
  }
  elseif ($c -eq '0') { exit 0 }
}
