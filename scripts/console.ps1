# 项目Git 团队版 · 控制台（单入口）
# 用法：双击「项目Git-控制台.bat」；或 一键启动.bat（= 直接启动）
param(
  [switch]$Start,      # 直接启动，不进菜单
  [switch]$Quiet       # 启动后不等待回车（给计划任务用）
)
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$setupPath = Join-Path $root 'setup.json'
$infoPath = Join-Path $root '访问信息.txt'

function Say($m, $c = 'Gray') { Write-Host $m -ForegroundColor $c }
function Line() { Say '  ------------------------------------------------------------' 'DarkGray' }
function Pause-Key($tip = '按回车返回菜单') { Read-Host ("  " + $tip) | Out-Null }

function Get-Cfg {
  if (-not (Test-Path $setupPath)) { return $null }
  try { return (Get-Content $setupPath -Raw -Encoding UTF8).TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { return $null }
}

function Test-Ours([int]$p) {
  try {
    $r = Invoke-WebRequest -Uri ("http://127.0.0.1:{0}/api/health" -f $p) -TimeoutSec 2 -UseBasicParsing
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

function Test-PortFree([int]$p) {
  $conns = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
  if ($conns) { return $false }
  try {
    $l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Any, $p)
    $l.Start(); $l.Stop(); return $true
  } catch { return $false }
}

function Find-FreePort([int]$preferred) {
  if (Test-PortFree $preferred) { return $preferred }
  foreach ($p in @(20000..29999 | Get-Random -Count 40)) { if (Test-PortFree $p) { return $p } }
  return $preferred
}

function Get-LanIP {
  try {
    return (Get-NetIPAddress -AddressFamily IPv4 |
      Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254*' } |
      Select-Object -First 1).IPAddress
  } catch { return $null }
}

# ---------------- 首次配置 ----------------
function Ensure-Config {
  if (Test-Path $setupPath) { return (Get-Cfg) }
  Say ''
  Say '  首次运行：生成配置（端口自动挑选，之后固定不变）' 'Yellow'
  $port = Find-FreePort 8787
  $mail = Read-Host '  管理员邮箱 [admin@local]'
  if (-not $mail) { $mail = 'admin@local' }
  $pw = Read-Host '  管理员密码（至少 8 位，留空=自动生成）'
  if (-not $pw -or $pw.Length -lt 8) {
    $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
    $pw = -join (1..12 | ForEach-Object { $chars[(Get-Random -Maximum $chars.Length)] })
    Say '  已生成 12 位随机密码（下面会写进 访问信息.txt）' 'Yellow'
  }
  $cfg = [ordered]@{ host = '0.0.0.0'; port = [int]$port; rootEmail = $mail; rootPassword = $pw }
  [IO.File]::WriteAllText($setupPath, ($cfg | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
  Say ''
  Say ('  ✔ 端口：{0}（已写入 setup.json，以后固定）' -f $port) 'Green'
  Say ("  管理员：{0} / {1}" -f $mail, $pw) 'Green'
  return (Get-Cfg)
}

# ---------------- 启动 ----------------
function Start-Server {
  $cfg = Ensure-Config
  if (-not $cfg) { Say '  配置读取失败' 'Red'; return $false }
  $port = [int]$cfg.port
  if (-not $port) { $port = 8787 }

  # 端口被别的程序占用 → 自动换
  if (-not (Test-Ours $port) -and -not (Test-PortFree $port)) {
    $np = Find-FreePort 8787
    Say ("  ⚠ 端口 {0} 被其它程序占用，改用 {1}" -f $port, $np) 'Yellow'
    $cfg.port = [int]$np
    [IO.File]::WriteAllText($setupPath, ($cfg | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
    $port = $np
  }

  if (Test-Ours $port) {
    Say '  服务已经在运行。' 'Green'
  } else {
    $logDir = Join-Path $root 'server\data\logs'
    if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
    $stamp = Get-Date -Format 'yyyyMMdd'
    $log = Join-Path $logDir ("server-{0}.log" -f $stamp)
    Say '  正在启动服务（后台运行，关掉这个窗口不影响）...' 'Gray'
    Start-Process -FilePath 'node' -ArgumentList 'server/index.js' -WorkingDirectory $root -WindowStyle Hidden `
      -RedirectStandardOutput $log -RedirectStandardError ($log + '.err') | Out-Null
    $ok = $false
    for ($i = 0; $i -lt 25; $i++) {
      Start-Sleep -Milliseconds 400
      if (Test-Ours $port) { $ok = $true; break }
    }
    if (-not $ok) {
      Say '  ✘ 启动失败，最近日志：' 'Red'
      if (Test-Path $log) { Get-Content $log -Tail 15 | ForEach-Object { Say ("    " + $_) 'DarkGray' } }
      if (Test-Path ($log + '.err')) { Get-Content ($log + '.err') -Tail 15 | ForEach-Object { Say ("    " + $_) 'DarkRed' } }
      return $false
    }
    Say '  ✔ 服务已启动' 'Green'
  }
  Write-Info $cfg $port
  return $true
}

# ---------------- 访问信息 ----------------
function Write-Info($cfg, [int]$port) {
  $lan = Get-LanIP
  $local = "http://127.0.0.1:$port"
  $remote = if ($lan) { "http://${lan}:$port" } else { '（未检测到内网 IP）' }
  $txt = @"
项目Git 团队版 · 访问信息
生成时间：$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')

本机访问：$local
同事访问：$remote

管理员邮箱：$($cfg.rootEmail)
管理员密码：$($cfg.rootPassword)
端口：$port（固定，改 setup.json 后重启生效）
数据目录：server\data
配置文件：setup.json（里面也有账号密码）

重启服务：打开「项目Git-控制台.bat」→ 选 3
停止服务：控制台菜单 2
查看状态：控制台菜单 3
开机自启：控制台菜单 6
"@
  [IO.File]::WriteAllText($infoPath, $txt, (New-Object Text.UTF8Encoding($false)))

  Say ''
  Line
  Say ("  端口（固定）：{0}" -f $port) 'DarkGray'
  Say ("  本机访问：{0}" -f $local) 'White'
  Say ("  同事访问：{0}" -f $remote) 'White'
  Say ("  管理员：{0}" -f $cfg.rootEmail) 'DarkGray'
  Say ("  访问信息已写入：{0}" -f $infoPath) 'DarkGray'
  Line
}

# ---------------- 停止 ----------------
function Stop-Server {
  $flag = Join-Path $root 'server\data\stop.flag'
  New-Item -ItemType File -Path $flag -Force | Out-Null
  $procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*server/index.js*' }
  $sup = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*serve.ps1*' }
  if (-not $procs -and -not $sup) { Say '  服务没有在运行。' 'Yellow'; return }
  $procs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  $sup | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 1
  Remove-Item $flag -Force -ErrorAction SilentlyContinue
  Say '  ✔ 已停止服务' 'Green'
}

# ---------------- 状态 ----------------
function Show-Status {
  $cfg = Get-Cfg
  Say ''
  Line
  if (-not $cfg) {
    Say '  还没有配置（首次启动会自动生成）' 'Yellow'
    Line
    return
  }
  $port = [int]$cfg.port
  $running = Test-Ours $port
  Say ("  运行状态：{0}" -f ($(if ($running) { '运行中 ✔' } else { '未运行 ✘' }))) ($(if ($running) { 'Green' } else { 'Yellow' }))
  Say ("  端口：{0}（固定）" -f $port)
  Say ("  管理员邮箱：{0}" -f $cfg.rootEmail)
  Say ("  监听地址：{0}" -f $cfg.host)
  Say ("  数据目录：{0}" -f (Join-Path $root 'server\data'))
  Say ("  配置文件：{0}" -f $setupPath)
  $lan = Get-LanIP
  if ($lan) { Say ("  同事访问：http://{0}:{1}" -f $lan, $port) 'White' }
  if (Test-Path $infoPath) { Say ("  访问信息：{0}" -f $infoPath) 'DarkGray' }
  $task = schtasks /Query /TN 'ProjectGitServer' 2>$null
  Say ("  开机自启：{0}" -f ($(if ($LASTEXITCODE -eq 0) { '已安装' } else { '未安装' })))
  Line
}

# ---------------- 其它动作 ----------------
function Do-Firewall {
  & (Join-Path $PSScriptRoot 'firewall.ps1')
}

function Do-Autostart {
  $cfg = Get-Cfg
  if (-not $cfg) { Say '  先启动一次生成配置。' 'Yellow'; return }
  Say ''
  Say '  1) 安装开机自启（随系统启动，不需要登录，推荐服务器用）'
  Say '  2) 安装登录自启（当前用户登录后启动）'
  Say '  3) 卸载开机自启'
  Say '  0) 返回'
  $c = Read-Host '  选择'
  if ($c -eq '1') {
    $ps = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $ps.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
      Say '  需要管理员权限，正在提权...' 'Yellow'
      $cmd = "schtasks /Create /TN ProjectGitServer /TR `"powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File '$PSScriptRoot\serve.ps1' -Root '$root'`" /SC ONSTART /RU SYSTEM /RL HIGHEST /F"
      Start-Process powershell -Verb RunAs -ArgumentList @('-NoProfile', '-Command', $cmd + '; Read-Host "按回车关闭"') | Out-Null
      Say '  已在管理员窗口里执行，请查看那个窗口的结果。' 'Gray'
      return
    }
    schtasks /Create /TN ProjectGitServer /TR ("powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File '{0}\serve.ps1' -Root '{1}'" -f $PSScriptRoot, $root) /SC ONSTART /RU SYSTEM /RL HIGHEST /F | Out-Null
    if ($LASTEXITCODE -eq 0) { Say '  ✔ 已安装系统级开机自启（开机即运行，无需登录）' 'Green' } else { Say '  ✘ 安装失败' 'Red' }
  } elseif ($c -eq '2') {
    $bat = Join-Path $root '一键启动.bat'
    schtasks /Create /TN ProjectGitServer /TR ('"' + $bat + '"') /SC ONLOGON /RL LIMITED /F | Out-Null
    if ($LASTEXITCODE -eq 0) { Say '  ✔ 已安装登录自启' 'Green' } else { Say '  ✘ 安装失败' 'Red' }
  } elseif ($c -eq '3') {
    schtasks /Delete /TN ProjectGitServer /F *> $null
    if ($LASTEXITCODE -eq 0) { Say '  ✔ 已卸载开机自启' 'Green' } else { Say '  没有找到自启任务' 'Yellow' }
  }
}

function Do-ResetPassword {
  Say ''
  $pw = Read-Host '  输入新的管理员密码（至少 8 位）'
  if (-not $pw -or $pw.Length -lt 8) { Say '  密码太短，已取消' 'Yellow'; return }
  & node (Join-Path $root 'tools\reset-root.js') $pw
  if (Test-Path $setupPath) {
    $cfg = Get-Cfg
    $cfg.rootPassword = $pw
    [IO.File]::WriteAllText($setupPath, ($cfg | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
  }
  Say '  ✔ 密码已更新（setup.json 也同步了）' 'Green'
}

function Do-ResetData {
  & (Join-Path $PSScriptRoot 'reset-data.ps1')
}

# ---------------- 菜单 ----------------
function Show-Menu {
  $cfg = Get-Cfg
  $port = if ($cfg) { [int]$cfg.port } else { 8787 }
  $running = if ($cfg) { Test-Ours $port } else { $false }
  Clear-Host
  Say ''
  Say '  ============================================================' 'Cyan'
  Say '   项目Git · 团队版 控制台' 'Cyan'
  Say '  ============================================================' 'Cyan'
  if ($cfg) {
    $lan = Get-LanIP
    Say ("   状态：{0}   端口：{1}   管理员：{2}" -f ($(if ($running) { '运行中' } else { '已停止' })), $port, $cfg.rootEmail) ($(if ($running) { 'Green' } else { 'Yellow' }))
    if ($lan) { Say ("   同事访问：http://{0}:{1}" -f $lan, $port) 'White' }
  } else {
    Say '   状态：尚未初始化（选 1 开始）' 'Yellow'
  }
  Say '  ------------------------------------------------------------' 'DarkGray'
  Say '   1) 启动服务'
  Say '   2) 停止服务'
  Say '   3) 重启服务'
  Say '   4) 查看状态与配置（访问地址 / 端口 / 账号）'
  Say '   5) 放行防火墙（同事打不开时用）'
  Say '   6) 开机自启设置'
  Say '   7) 立即备份数据'
  Say '   8) 重置管理员密码'
  Say '   9) 完全清空重来'
  Say '   0) 退出'
  Say '  ------------------------------------------------------------' 'DarkGray'
}

# ---------------- 入口 ----------------
if ($Start) {
  $ok = Start-Server
  if (-not $Quiet) {
    Say ''
    Say '  服务在后台运行，关掉这个窗口不影响。' 'DarkGray'
    if ($ok) { Start-Process ("http://127.0.0.1:" + (Get-Cfg).port) }
    Pause-Key '按回车关闭窗口'
  }
  exit 0
}

while ($true) {
  Show-Menu
  $c = Read-Host '   请选择'
  switch ($c) {
    '1' { $ok = Start-Server; if ($ok) { Start-Process ("http://127.0.0.1:" + (Get-Cfg).port) }; Pause-Key }
    '2' { Stop-Server; Pause-Key }
    '3' { Stop-Server; Start-Sleep -Seconds 1; $ok = Start-Server; if ($ok) { Start-Process ("http://127.0.0.1:" + (Get-Cfg).port) }; Pause-Key }
    '4' { Show-Status; if (Test-Path $infoPath) { Say ''; Get-Content $infoPath | ForEach-Object { Say ("    " + $_) 'DarkGray' } }; Pause-Key }
    '5' { Do-Firewall; Pause-Key }
    '6' { Do-Autostart; Pause-Key }
    '7' { & (Join-Path $PSScriptRoot 'backup.ps1'); Pause-Key }
    '8' { Do-ResetPassword; Pause-Key }
    '9' { Do-ResetData; Pause-Key }
    '0' { exit 0 }
    default { }
  }
}
