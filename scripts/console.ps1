# 项目共知 团队版 · 多仓库控制台
# 双击「项目共知-控制台.bat」：一级选仓库，二级做操作。
param(
  [switch]$StartAll,
  [switch]$Quiet,
  [string]$Create = '',
  [string]$Email = 'admin@local',
  [string]$Password = '',
  [string]$Delete = '',
  [switch]$ListRepos
)
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$reposFile = Join-Path $root 'repos.json'

function Say($m, $c = 'Gray') { Write-Host $m -ForegroundColor $c }
function HR() { Say ('  ' + ('-' * 62)) 'DarkGray' }
function Pause-Key($tip = '按回车返回') { Read-Host ('  ' + $tip) | Out-Null }
function Has-Text($v) { return [bool]($null -ne $v -and "$v".Trim() -ne '') }

# ---------- 仓库对象与清单 ----------
function New-RepoObject($r) {
  return [pscustomobject]@{
    id            = [string]$r.id
    name          = [string]$r.name
    dataDir       = [string]$r.dataDir
    port          = [int]$r.port
    adminEmail    = [string]$r.adminEmail
    adminPassword = [string]$r.adminPassword
    createdAt     = [string]$r.createdAt
    deletedAt     = $r.deletedAt
  }
}
function New-RepoId { return 'r' + (Get-Date -Format 'yyMMddHHmmss') + (Get-Random -Maximum 99) }

function Load-Repos {
  $obj = $null
  if (Test-Path $reposFile) {
    try {
      $raw = [IO.File]::ReadAllText($reposFile, [Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
      $obj = $raw | ConvertFrom-Json
    } catch { $obj = $null }
  }
  $items = @()
  if ($obj -and $obj.repos) {
    foreach ($r in @($obj.repos)) { $items += (New-RepoObject $r) }
  }
  return [pscustomobject]@{ version = 1; repos = $items }
}

function Save-Repos($obj) {
  $items = @()
  foreach ($r in @($obj.repos)) { $items += (New-RepoObject $r) }
  $parts = @()
  foreach ($it in $items) { $parts += ($it | ConvertTo-Json -Depth 5 -Compress) }
  $body = ($parts -join ",`r`n    ")
  $json = "{`r`n  `"version`": 1,`r`n  `"repos`": [`r`n    " + $body + "`r`n  ]`r`n}`r`n"
  [IO.File]::WriteAllText($reposFile, $json, (New-Object Text.UTF8Encoding($false)))
}

function Get-LiveRepos($repos) {
  $out = @()
  foreach ($r in @($repos.repos)) { if (-not $r.deletedAt) { $out += $r } }
  return , $out
}
function Get-DeletedRepos($repos) {
  $out = @()
  foreach ($r in @($repos.repos)) { if ($r.deletedAt) { $out += $r } }
  return , $out
}
function Find-RepoById($repos, $id) {
  foreach ($r in @($repos.repos)) { if ($r.id -eq $id) { return $r } }
  return $null
}

# 老的单仓库安装迁移成仓库 #1
function Migrate-Legacy {
  $repos = Load-Repos
  if (@($repos.repos).Count -gt 0) { return $repos }
  $setupPath = Join-Path $root 'setup.json'
  $dataPath = Join-Path $root 'server\data'
  if (-not (Test-Path $setupPath) -and -not (Test-Path $dataPath)) { return $repos }
  $port = 8787
  $mail = 'admin@local'
  $pw = ''
  if (Test-Path $setupPath) {
    try {
      $cfg = ([IO.File]::ReadAllText($setupPath, [Text.Encoding]::UTF8).TrimStart([char]0xFEFF)) | ConvertFrom-Json
      if ($cfg.port) { $port = [int]$cfg.port }
      if ($cfg.rootEmail) { $mail = [string]$cfg.rootEmail }
      if ($cfg.rootPassword) { $pw = [string]$cfg.rootPassword }
    } catch {}
  }
  $repos.repos = @((New-RepoObject ([pscustomobject]@{
    id = (New-RepoId); name = '默认仓库'; dataDir = 'server\data'; port = [int]$port
    adminEmail = $mail; adminPassword = $pw; createdAt = (Get-Date).ToString('s'); deletedAt = $null
  })))
  Save-Repos $repos
  return (Load-Repos)
}

# ---------- 网络与路径 ----------
function Test-Ours($port) {
  $p = 0
  if (-not [int]::TryParse("$port", [ref]$p)) { return $false }
  if ($p -le 0) { return $false }
  try {
    $r = Invoke-WebRequest -Uri ("http://127.0.0.1:{0}/api/health" -f $p) -TimeoutSec 2 -UseBasicParsing
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}
function Test-PortFree([int]$p) {
  $conn = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
  if ($conn) { return $false }
  try {
    $l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Any, $p)
    $l.Start(); $l.Stop(); return $true
  } catch { return $false }
}
function Find-FreePort([int]$preferred) {
  if (Test-PortFree $preferred) { return $preferred }
  $tries = @(20000..29999 | Get-Random -Count 50)
  foreach ($p in $tries) { if (Test-PortFree $p) { return $p } }
  return $preferred
}
function Get-LanIP {
  try {
    $ip = Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254*' } | Select-Object -First 1
    if ($ip) { return $ip.IPAddress }
    return $null
  } catch { return $null }
}
function Repo-AbsPath($repo) {
  $d = [string]$repo.dataDir
  if (-not $d) { $d = 'server\data' }
  if ([IO.Path]::IsPathRooted($d)) { return $d }
  return (Join-Path $root $d)
}
function Repo-InfoPath($repo) {
  $p = Repo-AbsPath $repo
  $base = Split-Path $p -Parent
  if (-not $base) { $base = $root }
  if (-not (Test-Path $base)) { New-Item -ItemType Directory -Path $base -Force | Out-Null }
  $safe = ([string]$repo.name).Replace('\', '_').Replace('/', '_').Replace(':', '_')
  if (-not $safe) { $safe = 'repo' }
  return (Join-Path $base ('访问信息-' + $safe + '.txt'))
}
function Repo-Running($repo) { return (Test-Ours $repo.port) }
function Repo-Links($repo) {
  $lan = Get-LanIP
  $remote = $null
  if ($lan) { $remote = "http://${lan}:$($repo.port)" }
  return [pscustomobject]@{ Local = ("http://127.0.0.1:{0}" -f $repo.port); Remote = $remote }
}

function Write-RepoInfo($repo) {
  $links = Repo-Links $repo
  $remoteText = '（未检测到内网 IP）'
  if ($links.Remote) { $remoteText = $links.Remote }
  $txt = @"
项目共知 团队版 · 仓库访问信息
仓库名称：$($repo.name)
生成时间：$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')

本机访问：$($links.Local)
同事访问：$remoteText

管理员账号：$($repo.adminEmail)
管理员密码：$($repo.adminPassword)
端口：$($repo.port)
数据目录：$($repo.dataDir)

重启仓库：控制台 → 选中仓库 → 4) 重启
关闭仓库：控制台 → 选中仓库 → 3) 关闭
"@
  $info = Repo-InfoPath $repo
  try { [IO.File]::WriteAllText($info, $txt, (New-Object Text.UTF8Encoding($false))) } catch {}
  return $info
}

function Show-AccessInline($repo) {
  $links = Repo-Links $repo
  Say ''
  Say '  ---- 访问地址 ----------------------------------------' 'DarkGray'
  Say ("   本机：{0}" -f $links.Local) 'White'
  if ($links.Remote) { Say ("   同事：{0}" -f $links.Remote) 'White' }
  Say ("   管理员：{0} / {1}" -f $repo.adminEmail, $repo.adminPassword) 'Green'
  Say '  ------------------------------------------------------' 'DarkGray'
}

# ---------- 启停 ----------
function Start-RepoProcess($repo, [switch]$OpenBrowser) {
  if (-not $repo) { Say '  x 仓库信息异常' 'Red'; return $false }
  if (-not (Has-Text $repo.id)) { Say '  x 仓库信息异常' 'Red'; return $false }
  $port = [int]$repo.port
  if ($port -le 0) { Say '  x 仓库端口无效' 'Red'; return $false }

  if (Repo-Running $repo) {
    Say '  仓库已经在运行。' 'Green'
    Show-AccessInline $repo
    if ($OpenBrowser) { Start-Process ("http://127.0.0.1:{0}" -f $port) }
    return $true
  }

  if (-not (Test-PortFree $port)) {
    $newPort = Find-FreePort 22000
    Say ("  ! 端口 {0} 被占用，改用 {1}" -f $port, $newPort) 'Yellow'
    $repos = Load-Repos
    $target = Find-RepoById $repos $repo.id
    if ($target) { $target.port = [int]$newPort; Save-Repos $repos }
    $repo.port = [int]$newPort
    $port = [int]$newPort
  }

  $abs = Repo-AbsPath $repo
  $logDir = Join-Path $abs 'logs'
  if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
  $log = Join-Path $logDir ('server-' + (Get-Date -Format 'yyyyMMdd') + '.log')

  $serve = Join-Path $PSScriptRoot 'serve-repo.ps1'
  Say '  正在启动（后台运行，崩溃自动重启）...' 'Gray'
  $argline = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $serve + '" -Root "' + $root + '" -RepoId ' + $repo.id
  Start-Process -FilePath 'powershell' -ArgumentList $argline -WorkingDirectory $root -WindowStyle Hidden | Out-Null

  $ok = $false
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 400
    if (Repo-Running $repo) { $ok = $true; break }
  }
  if (-not $ok) {
    Say '  x 启动失败，日志末尾：' 'Red'
    if (Test-Path $log) { Get-Content $log -Tail 12 | ForEach-Object { Say ('    ' + $_) 'DarkGray' } }
    return $false
  }
  Say '  OK 已启动' 'Green'
  [void](Write-RepoInfo $repo)
  Show-AccessInline $repo
  if ($OpenBrowser) { Start-Process ("http://127.0.0.1:{0}" -f $port) }
  return $true
}

function Stop-RepoProcess($repo) {
  if (-not $repo) { return $false }
  $abs = Repo-AbsPath $repo
  if (Test-Path $abs) { New-Item -ItemType File -Path (Join-Path $abs 'stop.flag') -Force | Out-Null }
  $p = 0
  if ([int]::TryParse("$($repo.port)", [ref]$p)) {
    if ($p -gt 0) {
      $conn = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
      if ($conn) { foreach ($c in @($conn)) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue } }
    }
  }
  $sup = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue
  if ($sup) {
    foreach ($s in @($sup)) {
      if ($s.CommandLine -like ('*serve-repo.ps1*' + $repo.id + '*')) { Stop-Process -Id $s.ProcessId -Force -ErrorAction SilentlyContinue }
    }
  }
  Start-Sleep -Milliseconds 900
  Remove-Item (Join-Path $abs 'stop.flag') -Force -ErrorAction SilentlyContinue
  if (Repo-Running $repo) { Say '  x 停止失败' 'Red'; return $false }
  Say '  OK 已关闭' 'Green'
  return $true
}

# ---------- 一级菜单 ----------
function Show-Level1 {
  Clear-Host
  Say ''
  Say '  ============================================================' 'Cyan'
  Say '   项目共知 · 团队版 控制台' 'Cyan'
  Say '  ============================================================' 'Cyan'
  $repos = Load-Repos
  $list = Get-LiveRepos $repos
  if (@($list).Count -eq 0) {
    Say '   还没有仓库。' 'Yellow'
  } else {
    Say '   编号  仓库名称                 端口     状态' 'DarkGray'
    HR
    $i = 0
    foreach ($r in @($list)) {
      $i = $i + 1
      $running = Repo-Running $r
      $state = '已关闭 o'
      $color = 'DarkGray'
      if ($running) { $state = '运行中 *'; $color = 'Green' }
      $name = [string]$r.name
      if ($name.Length -gt 18) { $name = $name.Substring(0, 17) + '...' }
      Say ('   {0,-4} {1,-20} {2,-8} {3}' -f $i, $name, $r.port, $state) $color
    }
  }
  HR
  Say '   N) 新建仓库'
  Say '   W) 公网访问（让外网也能连）'
  Say '   S) 设置'
  Say '   0) 退出'
  HR
}

function Create-Repo {
  Clear-Host
  Say ''
  Say '  --- 新建仓库 ---' 'Cyan'
  $name = Read-Host '  给仓库起个名字（会显示在列表里）'
  if (-not (Has-Text $name)) { Say '  名称不能为空' 'Red'; Pause-Key; return }
  $mail = Read-Host '  设置 0 号管理员账号'
  if (-not (Has-Text $mail)) { $mail = 'admin@local' }
  $pw = Read-Host '  设置其密码（至少 8 位，留空自动生成）'
  if (-not (Has-Text $pw)) {
    $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
    $pw = -join (1..12 | ForEach-Object { $chars[(Get-Random -Maximum $chars.Length)] })
    Say ('  已自动生成密码：{0}' -f $pw) 'Yellow'
  } elseif ($pw.Length -lt 8) {
    Say '  密码少于 8 位，已改为自动生成' 'Yellow'
    $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
    $pw = -join (1..12 | ForEach-Object { $chars[(Get-Random -Maximum $chars.Length)] })
    Say ('  已自动生成密码：{0}' -f $pw) 'Yellow'
  }

  $id = New-RepoId
  $dataRel = 'repos\' + $id + '\data'
  $abs = Join-Path $root $dataRel
  New-Item -ItemType Directory -Path (Join-Path $abs 'logs') -Force | Out-Null
  $port = Find-FreePort 8787

  $repos = Load-Repos
  $repo = New-RepoObject ([pscustomobject]@{
    id = $id; name = $name; dataDir = $dataRel; port = [int]$port
    adminEmail = $mail; adminPassword = $pw; createdAt = (Get-Date).ToString('s'); deletedAt = $null
  })
  $repos.repos = @(@($repos.repos) + @($repo))
  Save-Repos $repos
  Say ''
  Say ("  OK 仓库已创建：{0}（端口 {1}）" -f $name, $port) 'Green'

  $fresh = Find-RepoById (Load-Repos) $id
  [void](Start-RepoProcess $fresh)
  Pause-Key
}

# ---------- 二级菜单 ----------
function Show-Level2($repo) {
  if (-not $repo) { Say '  仓库数据异常，请返回重试' 'Red'; Pause-Key; return }
  $repoId = $repo.id
  while ($true) {
    $repo = Find-RepoById (Load-Repos) $repoId
    if (-not $repo) { Say '  仓库已不存在' 'Red'; Pause-Key; return }
    Clear-Host
    $running = Repo-Running $repo
    $links = Repo-Links $repo
    Say ''
    Say '  ============================================================' 'Cyan'
    Say ("   仓库：{0}" -f $repo.name) 'White'
    Say '  ============================================================' 'Cyan'
    if ($running) { Say '   状态：运行中 *' 'Green' } else { Say '   状态：已关闭 o' 'DarkGray' }
    Say ("   端口：{0}" -f $repo.port)
    Say ("   本机：{0}" -f $links.Local)
    if ($links.Remote) { Say ("   同事：{0}" -f $links.Remote) 'White' }
    Say ("   管理员：{0}" -f $repo.adminEmail)
    Say ("   数据目录：{0}" -f (Repo-AbsPath $repo))
    Say ("   创建时间：{0}" -f $repo.createdAt)
    HR
    # 菜单随运行状态变化：运行中只给「打开」，不出现「启动」
    $items = @()
    if ($running) {
      $items += @{ key = 'open'; text = '打开仓库（浏览器）' }
      $items += @{ key = 'stop'; text = '关闭仓库' }
      $items += @{ key = 'restart'; text = '重启仓库' }
    } else {
      $items += @{ key = 'start'; text = '启动仓库（打开浏览器）' }
      $items += @{ key = 'startbg'; text = '启动仓库（不打开浏览器）' }
    }
    $items += @{ key = 'info'; text = '查看访问信息（地址/账号）' }
    $items += @{ key = 'backup'; text = '立即备份' }
    $items += @{ key = 'pass'; text = '重置管理员密码' }
    $items += @{ key = 'fw'; text = '放行防火墙' }
    $items += @{ key = 'del'; text = '删除仓库（软删除，可恢复）' }
    $idx = 0
    foreach ($it in $items) { $idx = $idx + 1; Say ("   {0}) {1}" -f $idx, $it.text) }
    Say '   0) 返回上一级'
    HR
    $c = Read-Host '   请选择'
    $pick = $null
    $n2 = 0
    if ([int]::TryParse($c, [ref]$n2) -and $n2 -ge 1 -and $n2 -le @($items).Count) {
      $pick = @($items)[$n2 - 1].key
    }
    if ($c -eq '0') { return }
    if ($pick -eq 'open') { Start-Process (Repo-Links $repo).Local; Pause-Key; continue }
    if ($pick -eq 'start') { [void](Start-RepoProcess $repo -OpenBrowser); Pause-Key; continue }
    if ($pick -eq 'startbg') { [void](Start-RepoProcess $repo); Pause-Key; continue }
    if ($pick -eq 'stop') { [void](Stop-RepoProcess $repo); Pause-Key; continue }
    if ($pick -eq 'restart') {
      [void](Stop-RepoProcess $repo)
      Start-Sleep -Milliseconds 500
      [void](Start-RepoProcess $repo)
      Pause-Key
      continue
    }
    if ($pick -eq 'info') {
      Show-AccessInline $repo
      $info = Write-RepoInfo $repo
      Say ("   访问信息文件：{0}" -f $info) 'DarkGray'
      Pause-Key
      continue
    }
    if ($pick -eq 'backup') {
      $abs = Repo-AbsPath $repo
      $dest = Join-Path $abs ('backups\backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
      New-Item -ItemType Directory -Path $dest -Force | Out-Null
      robocopy $abs $dest /E /XD (Join-Path $abs 'backups') (Join-Path $abs 'logs') /NFL /NDL /NJH /NJS /NP | Out-Null
      $sum = (Get-ChildItem $dest -Recurse -File | Measure-Object Length -Sum).Sum
      Say ("  OK 已备份到 {0}（约 {1} MB）" -f $dest, [math]::Round($sum / 1MB, 1)) 'Green'
      Pause-Key
      continue
    }
    if ($pick -eq 'pass') {
      $pw = Read-Host '  新密码（至少 8 位）'
      if ((Has-Text $pw) -and $pw.Length -ge 8) {
        $env:PG_DATA_DIR = Repo-AbsPath $repo
        & node (Join-Path $root 'tools\reset-root.js') $pw
        Remove-Item Env:\PG_DATA_DIR -ErrorAction SilentlyContinue
        $repos = Load-Repos
        $target = Find-RepoById $repos $repo.id
        if ($target) { $target.adminPassword = [string]$pw; Save-Repos $repos }
        [void](Write-RepoInfo $repo)
        Say '  OK 密码已重置' 'Green'
      } else { Say '  密码太短，已取消' 'Yellow' }
      Pause-Key
      continue
    }
    if ($pick -eq 'fw') { & (Join-Path $PSScriptRoot 'firewall.ps1') -Port ([int]$repo.port); Pause-Key; continue }
    if ($pick -eq 'del') {
      Say ''
      Say '  软删除：仓库从列表消失，数据文件保留（可在 设置 里恢复）。' 'Yellow'
      $a = Read-Host ('  确认删除「' + $repo.name + '」？输入 DELETE 继续')
      if ($a -ne 'DELETE') { Say '  已取消' 'Yellow'; Pause-Key; continue }
      $b = Read-Host '  再确认一次：输入仓库名称'
      if ($b -ne $repo.name) { Say '  名称不匹配，已取消' 'Red'; Pause-Key; continue }
      [void](Stop-RepoProcess $repo)
      $repos = Load-Repos
      $target = Find-RepoById $repos $repo.id
      if ($target) { $target.deletedAt = (Get-Date).ToString('s'); Save-Repos $repos }
      Say '  OK 已软删除（设置 → 已删除仓库 可恢复）' 'Green'
      Pause-Key
      return
    }
    if ($c -eq '0') { return }
  }
}

# ---------- 设置 ----------
function Show-Settings {
  while ($true) {
    Clear-Host
    Say ''
    Say '  ============================================================' 'Cyan'
    Say '   设置' 'Cyan'
    Say '  ============================================================' 'Cyan'
    $task = schtasks /Query /TN 'ProjectCommonServer' 2>$null
    $auto = '未安装'
    if ($LASTEXITCODE -eq 0) { $auto = '已安装' }
    Say ("   开机自启（全部仓库）：{0}" -f $auto)
    Say ("   程序目录：{0}" -f $root)
    $allRepos = Load-Repos
    $deleted = Get-DeletedRepos $allRepos
    Say ("   已删除仓库：{0} 个" -f @($deleted).Count)
    HR
    Say '   1) 安装开机自启（随系统启动，无需登录）'
    Say '   2) 卸载开机自启'
    Say '   3) 已删除仓库（恢复 / 彻底删除）'
    Say '   4) 打开程序目录'
    Say '   5) 升级说明'
    Say '   0) 返回'
    HR
    $c = Read-Host '   请选择'
    if ($c -eq '1') {
      $cmd = "schtasks /Create /TN ProjectCommonServer /TR `"powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File '$PSScriptRoot\console.ps1' -StartAll -Quiet`" /SC ONSTART /RU SYSTEM /RL HIGHEST /F"
      $ps = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
      if ($ps.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        powershell -NoProfile -Command $cmd | Out-Null
      } else {
        Say '  需要管理员权限，正在提权...' 'Yellow'
        Start-Process powershell -Verb RunAs -ArgumentList @('-NoProfile', '-Command', $cmd + '; Read-Host "按回车关闭"') | Out-Null
      }
      Pause-Key
      continue
    }
    if ($c -eq '2') {
      schtasks /Delete /TN ProjectCommonServer /F *> $null
      if ($LASTEXITCODE -eq 0) { Say '  OK 已卸载' 'Green' } else { Say '  没有找到自启任务' 'Yellow' }
      Pause-Key
      continue
    }
    if ($c -eq '3') {
      $repos = Load-Repos
      $del = Get-DeletedRepos $repos
      if (@($del).Count -eq 0) { Say '  没有已删除的仓库' 'Yellow'; Pause-Key; continue }
      Clear-Host
      Say '  已删除的仓库：' 'Cyan'
      $i = 0
      foreach ($r in @($del)) {
        $i = $i + 1
        Say ('   {0}) {1}（{2} 删除）' -f $i, $r.name, $r.deletedAt)
      }
      Say '   R) 恢复    P) 彻底删除    0) 返回'
      $c2 = Read-Host '   选择'
      if ($c2 -eq '0') { continue }
      $mode = 'restore'
      if ($c2 -match '^[Pp]$') { $mode = 'purge' }
      elseif ($c2 -match '^[Rr]$') { $mode = 'restore' }
      elseif (-not ($c2 -match '^\d+$')) { continue }
      $num = 0
      if ($mode -eq 'restore' -and $c2 -match '^\d+$') { $num = [int]$c2 }
      else {
        $which = Read-Host '  输入编号'
        if (-not [int]::TryParse($which, [ref]$num)) { continue }
      }
      if ($num -lt 1 -or $num -gt @($del).Count) { continue }
      $target = @($del)[$num - 1]
      if ($mode -eq 'purge') {
        $ans = Read-Host '  彻底删除不可恢复，输入 DELETE 确认'
        if ($ans -ne 'DELETE') { continue }
        $abs = Repo-AbsPath $target
        if (Test-Path $abs) { Remove-Item $abs -Recurse -Force -ErrorAction SilentlyContinue }
        $parent = Split-Path $abs -Parent
        if ($parent) { if (Test-Path $parent) { Remove-Item $parent -Recurse -Force -ErrorAction SilentlyContinue } }
        $remain = @()
        foreach ($r in @($repos.repos)) { if ($r.id -ne $target.id) { $remain += $r } }
        $repos.repos = $remain
        Save-Repos $repos
        Say ('  OK 已彻底删除：{0}' -f $target.name) 'Green'
      } else {
        $t2 = Find-RepoById $repos $target.id
        if ($t2) { $t2.deletedAt = $null; Save-Repos $repos }
        Say ('  OK 已恢复：{0}' -f $target.name) 'Green'
      }
      Pause-Key
      continue
    }
    if ($c -eq '4') { Start-Process explorer.exe $root; Pause-Key; continue }
    if ($c -eq '5') {
      Say ''
      Say '  升级：把新版本的 server / desktop / scripts / *.bat 覆盖到本目录，' 'Gray'
      Say '  保留 repos.json 和 repos\ 目录（数据都在那里），然后重启各仓库。' 'Gray'
      Pause-Key
      continue
    }
    if ($c -eq '0') { return }
  }
}

# ---------- 非交互入口 ----------
[void](Migrate-Legacy)

if ($ListRepos) {
  $repos = Load-Repos
  foreach ($r in @($repos.repos)) {
    $state = '已关闭'
    if ($r.deletedAt) { $state = '已删除' }
    elseif (Repo-Running $r) { $state = '运行中' }
    Say ("{0}`t{1}`t{2}`t{3}" -f $r.id, $r.name, $r.port, $state)
  }
  exit 0
}

if ($Delete) {
  $repos = Load-Repos
  $target = $null
  foreach ($r in @($repos.repos)) { if ($r.name -eq $Delete -or $r.id -eq $Delete) { $target = $r; break } }
  if (-not $target) { Say ('  没有找到仓库：' + $Delete) 'Red'; exit 1 }
  [void](Stop-RepoProcess $target)
  $target.deletedAt = (Get-Date).ToString('s')
  Save-Repos $repos
  Say ('  已软删除：{0}（数据保留在 {1}）' -f $target.name, $target.dataDir) 'Green'
  exit 0
}

if ($Create) {
  $repos = Load-Repos
  $id = New-RepoId
  $dataRel = 'repos\' + $id + '\data'
  $abs = Join-Path $root $dataRel
  New-Item -ItemType Directory -Path (Join-Path $abs 'logs') -Force | Out-Null
  $port = Find-FreePort 8787
  if (-not (Has-Text $Password)) {
    $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
    $Password = -join (1..12 | ForEach-Object { $chars[(Get-Random -Maximum $chars.Length)] })
  } elseif ($Password.Length -lt 8) {
    $Password = $Password + 'x' * (8 - $Password.Length)
  }
  $repo = New-RepoObject ([pscustomobject]@{
    id = $id; name = $Create; dataDir = $dataRel; port = [int]$port
    adminEmail = $Email; adminPassword = $Password; createdAt = (Get-Date).ToString('s'); deletedAt = $null
  })
  $repos.repos = @(@($repos.repos) + @($repo))
  Save-Repos $repos
  Say ("  已建仓：{0}  端口 {1}  管理员 {2} / {3}" -f $Create, $port, $Email, $Password) 'Green'
  $fresh = Find-RepoById (Load-Repos) $id
  [void](Start-RepoProcess $fresh)
  exit 0
}

if ($StartAll) {
  $repos = Load-Repos
  $live = Get-LiveRepos $repos
  foreach ($r in @($live)) { [void](Start-RepoProcess $r) }
  exit 0
}

# ---------- 主循环 ----------
while ($true) {
  Show-Level1
  $c = Read-Host '   请选择'
  if ($c -match '^[Nn]$') { Create-Repo; continue }
  if ($c -match '^[Ww]$') {
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'tunnel.ps1')
    continue
  }
  if ($c -match '^[Ss]$') { Show-Settings; continue }
  if ($c -eq '0') { exit 0 }
  $n = 0
  if ([int]::TryParse($c, [ref]$n)) {
    $list = Get-LiveRepos (Load-Repos)
    if ($n -ge 1 -and $n -le @($list).Count) {
      Show-Level2 (@($list)[$n - 1])
    }
  }
}
