# 放行 Windows 防火墙端口（同事打不开页面时运行）
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

$cfgPath = Join-Path $root 'setup.json'
$port = 8787
if (Test-Path $cfgPath) {
  try { $port = [int](Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json).port } catch { }
}
if (-not $port) { $port = 8787 }

# 需要管理员权限：自动提权
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host '需要管理员权限，正在提权...' -ForegroundColor Yellow
  Start-Process powershell -Verb RunAs -ArgumentList @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"')
  ) | Out-Null
  exit 0
}

$name = "项目Git 团队版 $port"
if (Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue) {
  Write-Host ("防火墙规则已存在：{0}" -f $name) -ForegroundColor Green
} else {
  New-NetFirewallRule -DisplayName $name -Direction Inbound -Protocol TCP -LocalPort $port `
    -Action Allow -Profile Any | Out-Null
  Write-Host ("已放行 TCP {0}" -f $port) -ForegroundColor Green
}

$lan = $null
try {
  $lan = (Get-NetIPAddress -AddressFamily IPv4 |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254*' } |
    Select-Object -First 1).IPAddress
} catch {}
if ($lan) { Write-Host ("同事访问地址：http://{0}:{1}" -f $lan, $port) -ForegroundColor Cyan }
Read-Host '按回车退出'
