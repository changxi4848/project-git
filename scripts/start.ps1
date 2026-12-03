# 项目Git · 团队版 —— 启动脚本
# 双击「一键启动.bat」即可；首次运行会引导生成配置（端口 / 管理员账号）
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Say($msg, $color = 'Gray') { Write-Host $msg -ForegroundColor $color }

Say ''
Say '  项目Git · 团队版 服务端' 'Cyan'
Say '  ----------------------------------------' 'DarkGray'

# ---------- 1. 配置 ----------
$setupPath = Join-Path $root 'setup.json'
if (-not (Test-Path $setupPath)) {
  Say ''
  Say '  首次运行：生成服务配置（回车即用默认值）' 'Yellow'
  $port = Read-Host '  服务端口 [8787]'
  if (-not $port) { $port = '8787' }
  $mail = Read-Host '  管理员邮箱 [admin@local]'
  if (-not $mail) { $mail = 'admin@local' }
  $pw = Read-Host '  管理员密码（至少 8 位，留空=自动生成）'
  if (-not $pw) {
    $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
    $pw = -join (1..12 | ForEach-Object { $chars[(Get-Random -Maximum $chars.Length)] })
  }
  if ($pw.Length -lt 8) {
    Say '  密码至少 8 位，已改为自动生成的密码' 'Yellow'
    $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
    $pw = -join (1..12 | ForEach-Object { $chars[(Get-Random -Maximum $chars.Length)] })
  }
  $cfg = [ordered]@{
    host         = '0.0.0.0'
    port         = [int]$port
    rootEmail    = $mail
    rootPassword = $pw
  }
  ($cfg | ConvertTo-Json) | Set-Content -Path $setupPath -Encoding UTF8
  Say ''
  Say '  ✔ 配置已保存到 setup.json' 'Green'
  Say ("  管理员账号：{0}" -f $mail) 'Green'
  Say ("  管理员密码：{0}" -f $pw) 'Green'
  Say '  请把这两行记下来（之后可在 setup.json 里改）' 'Yellow'
}

$cfg = Get-Content $setupPath -Raw -Encoding UTF8 | ConvertFrom-Json
$port = if ($cfg.port) { [int]$cfg.port } else { 8787 }

# ---------- 2. Node ----------
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Say ''
  Say '  ✘ 没有检测到 Node.js' 'Red'
  Say '    需要先安装 Node.js 24（只需装一次），装完再双击本脚本。' 'Yellow'
  Say '    即将打开下载页...' 'Yellow'
  Start-Sleep -Seconds 2
  Start-Process 'https://nodejs.org/zh-cn/download'
  Read-Host '  安装完成后按回车退出'
  exit 1
}
$ver = (& node -v).Trim()
Say ("  Node.js {0}" -f $ver) 'DarkGray'

# ---------- 3. 已在运行？ ----------
function Test-Running {
  try {
    $r = Invoke-WebRequest -Uri ("http://127.0.0.1:{0}/api/health" -f $port) -TimeoutSec 2 -UseBasicParsing
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

if (Test-Running) {
  Say '  服务已在运行，直接打开页面。' 'Green'
} else {
  # ---------- 4. 启动 ----------
  $logDir = Join-Path $root 'server\data\logs'
  if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
  $stamp = Get-Date -Format 'yyyyMMdd'
  $log = Join-Path $logDir ("server-{0}.log" -f $stamp)
  Say '  正在启动服务...' 'Gray'
  Start-Process -FilePath 'node' -ArgumentList 'server/index.js' -WorkingDirectory $root -WindowStyle Hidden `
    -RedirectStandardOutput $log -RedirectStandardError ($log + '.err') | Out-Null

  $ok = $false
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 400
    if (Test-Running) { $ok = $true; break }
  }
  if (-not $ok) {
    Say ''
    Say '  ✘ 启动失败，最近的日志：' 'Red'
    if (Test-Path $log) { Get-Content $log -Tail 20 | ForEach-Object { Say ("    " + $_) 'DarkGray' } }
    if (Test-Path ($log + '.err')) { Get-Content ($log + '.err') -Tail 20 | ForEach-Object { Say ("    " + $_) 'DarkRed' } }
    Read-Host '  按回车退出'
    exit 1
  }
  Say '  ✔ 服务已启动' 'Green'
}

# ---------- 5. 地址 ----------
$lan = $null
try {
  $lan = (Get-NetIPAddress -AddressFamily IPv4 |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254*' } |
    Select-Object -First 1).IPAddress
} catch {}

Say ''
Say ("  本机访问：http://127.0.0.1:{0}" -f $port) 'White'
if ($lan) { Say ("  同事访问：http://{0}:{1}" -f $lan, $port) 'White' }
Say '  ----------------------------------------' 'DarkGray'
Say '  停止服务：双击「停止服务.bat」' 'DarkGray'
Say '  放行防火墙：双击「放行防火墙.bat」（同事打不开时才需要）' 'DarkGray'
Say ''

Start-Process ("http://127.0.0.1:{0}" -f $port)
Start-Sleep -Seconds 2
