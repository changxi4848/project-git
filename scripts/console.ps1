# 项目Git 团队版 · 多仓库控制台
# 双击「项目Git-控制台.bat」打开。一级菜单选仓库，二级菜单做操作。
param(
  [switch]$StartAll,   # 启动所有仓库（开机自启用）
  [switch]$Quiet,
  [string]$Create = '',      # 非交互建仓：仓库名
  [string]$Delete = '',      # 非交互软删除：仓库名
  [switch]$List,             # 仅列出仓库（脚本/状态检查用）
  [string]$Email = 'admin@local',
  [string]$Password = ''
)
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$reposFile = Join-Path $root 'repos.json'

function Say($m, $c = 'Gray') { Write-Host $m -ForegroundColor $c }
function HR() { Say ('  ' + ('-' * 62)) 'DarkGray' }
function Pause-Key($tip = '按回车返回') { Read-Host ("  " + $tip) | Out-Null }

# ---------------- 仓库清单 ----------------
function Load-Repos {
  if (-not (Test-Path $reposFile)) {
    return [pscustomobject]@{ version = 1; repos = @() }
  }
  try {
    $raw = [IO.File]::ReadAllText($reposFile, [Text.Encoding]::UTF8)
    $obj = $raw | ConvertFrom-Json
    if (-not $obj.repos) { $obj | Add-Member -NotePropertyName repos -NotePropertyValue @() -Force }
    return $obj
  } catch {
    return [pscustomobject]@{ version = 1; repos = @() }
  }
}
function Save-Repos($obj) {
  [IO.File]::WriteAllText($reposFile, ($obj | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding($false)))
}
function New-RepoId { return 'r' + (Get-Date -Format 'yyMMddHHmmss') + (Get-Random -Maximum 99) }

# 首次运行：把老的单仓库安装迁移成仓库 #1
function Migrate-Legacy {
  $repos = Load-Repos
  if (($repos.repos | Measure-Object).Count -gt 0) { return $repos }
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
      if ($cfg.rootEmail) { $mail = $cfg.rootEmail }
      if ($cfg.rootPassword) { $pw = [string]$cfg.rootPassword }
    } catch {}
  }
  $repo = [ordered]@{
    id = (New-RepoId); name = '默认仓库'; dataDir = 'server\data'; port = [int]$port
    adminEmail = $mail; adminPassword = $pw; createdAt = (Get-Date).ToString('s'); deletedAt = $null
  }
  $repos | Add-Member -NotePropertyName repos -NotePropertyValue @($repo) -Force
  Save-Repos $repos
  return $repos
}

# ---------------- 通用工具 ----------------
function Test-Ours([int]$port) {
  if (-not $port) { return $false }
  try {
    $r = Invoke-WebRequest -Uri ("http://127.0.0.1:{0}/api/health" -f $port) -TimeoutSec 2 -UseBasicParsing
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
  foreach ($p in @(20000..29999 | Get-Random -Count 50)) { if (Test-PortFree $p) { return $p } }
  return $preferred
}
function Get-LanIP {
  try {
    return (Get-NetIPAddress -AddressFamily IPv4 |
      Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254*' } |
      Select-Object -First 1).IPAddress
  } catch { return $null }
}
function Repo-AbsPath($repo) {
  if ([IO.Path]::IsPathRooted($repo.dataDir)) { return $repo.dataDir }
  return (Join-Path $root $repo.dataDir)
}
function Repo-InfoPath($repo) {
  $p = Repo-AbsPath $repo
  $parent = Split-Path $p -Parent
  return (Join-Path $parent ('访问信息-' + $repo.name.Replace(' ', '_') + '.txt'))
}
function Repo-Running($repo) { return (Test-Ours ([int]$repo.port)) }

# ---------------- 仓库进程 ----------------
function Start-RepoProcess($repo, [switch]$OpenBrowser) {
  $abs = Repo-AbsPath $repo
  if (Repo-Running $repo) {
    Say '  仓库已经在运行。' 'Green'
    if ($OpenBrowser) { Start-Process ("http://127.0.0.1:" + $repo.port) }
    Write-RepoInfo $repo
    return $true
  }
  if (-not (Test-PortFree ([int]$repo.port))) {
    Say ("  ⚠ 端口 {0} 被占用，自动换端口" -f $repo.port) 'Yellow'
    $newPort = Find-FreePort 22000
    $repos = Load-Repos
    ($repos.repos | Where-Object { $_.id -eq $repo.id }).port = [int]$newPort
    Save-Repos $repos
    $repo.port = $newPort
  }

  $logDir = Join-Path $abs 'logs'
  if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
  $log = Join-Path $logDir ('server-' + (Get-Date -Format 'yyyyMMdd') + '.log')

  # 守护进程（崩溃自动重启）
  $serve = Join-Path $PSScriptRoot 'serve-repo.ps1'
  Say '  正在启动（后台运行，崩溃会自动重启）...' 'Gray'
  $argline = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $serve + '" -Root "' + $root + '" -RepoId ' + $repo.id
  Start-Process -FilePath 'powershell' -ArgumentList $argline -WorkingDirectory $root -WindowStyle Hidden | Out-Null

  $ok = $false
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 400
    if (Repo-Running $repo) { $ok = $true; break }
  }
  if (-not $ok) {
    Say '  ✘ 启动失败，日志：' 'Red'
    if (Test-Path $log) { Get-Content $log -Tail 12 | ForEach-Object { Say ('    ' + $_) 'DarkGray' } }
    return $false
  }
  Say '  ✔ 已启动' 'Green'
  Write-RepoInfo $repo
  if ($OpenBrowser) { Start-Process ("http://127.0.0.1:" + $repo.port) }
  return $true
}

function Stop-RepoProcess($repo) {
  $abs = Repo-AbsPath $repo
  $flag = Join-Path $abs 'stop.flag'
  if (Test-Path $abs) { New-Item -ItemType File -Path $flag -Force | Out-Null }
  $port = [int]$repo.port
  $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
  $conn | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
  $sup = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like ('*serve-repo.ps1*' + $repo.id + '*') }
  $sup | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 800
  Remove-Item $flag -Force -ErrorAction SilentlyContinue
  if ((Repo-Running $repo)) { Say '  ✘ 停止失败' 'Red'; return $false }
  Say '  ✔ 已关闭' 'Green'
  return $true
}

function Write-RepoInfo($repo) {
  $lan = Get-LanIP
  $local = "http://127.0.0.1:$($repo.port)"
  $remote = if ($lan) { "http://${lan}:$($repo.port)" } else { '（未检测到内网 IP）' }
  $txt = @"
项目Git 团队版 · 仓库访问信息
仓库名称：$($repo.name)
生成时间：$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')

本机访问：$local
同事访问：$remote

管理员邮箱：$($repo.adminEmail)
管理员密码：见 仓库配置（repos.json）或首次创建时记录
端口：$($repo.port)（固定）
数据目录：$($repo.dataDir)

重启仓库：控制台 → 选中仓库 → 4) 重启
关闭仓库：控制台 → 选中仓库 → 3) 关闭
"@
  $info = Repo-InfoPath $repo
  [IO.File]::WriteAllText($info, $txt, (New-Object Text.UTF8Encoding($false)))
  return $info
}

# ---------------- 一级菜单 ----------------
function Show-Level1($selected = 0) {
  Clear-Host
  Say ''
  Say '  ============================================================' 'Cyan'
  Say '   项目Git · 团队版 控制台' 'Cyan'
  Say '  ============================================================' 'Cyan'
  $repos = Load-Repos
  $list = @($repos.repos | Where-Object { -not $_.deletedAt })
  if ($list.Count -eq 0) {
    Say '   还没有仓库。' 'Yellow'
  } else {
    Say '   编号  仓库名称                 端口     状态' 'DarkGray'
    HR
    for ($i = 0; $i -lt $list.Count; $i++) {
      $r = $list[$i]
      $running = Repo-Running $r
      $state = if ($running) { '运行中 ●' } else { '已关闭 ○' }
      $color = if ($running) { 'Green' } else { 'DarkGray' }
      $name = $r.name
      if ($name.Length -gt 18) { $name = $name.Substring(0, 17) + '…' }
      Say ('   {0,-4} {1,-20} {2,-8} {3}' -f ($i + 1), $name, $r.port, $state) $color
    }
  }
  HR
  Say '   N) 新建仓库'
  Say '   S) 设置'
  Say '   0) 退出'
  HR
}

function Create-Repo {
  Clear-Host
  Say ''
  Say '  --- 新建仓库 ---' 'Cyan'
  $name = Read-Host '  仓库名称（例如：市场部知识库）'
  if (-not $name) { Say '  名称不能为空' 'Red'; return }
  $mail = Read-Host '  管理员邮箱 [admin@local]'
  if (-not $mail) { $mail = 'admin@local' }
  $pw = Read-Host '  管理员密码（留空=自动生成）'
  if (-not $pw -or $pw.Length -lt 8) {
    $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
    $pw = -join (1..12 | ForEach-Object { $chars[(Get-Random -Maximum $chars.Length)] })
    Say ('  已生成密码：{0}' -f $pw) 'Yellow'
  }

  $id = New-RepoId
  $dataRel = 'repos\' + $id + '\data'
  $abs = Join-Path $root $dataRel
  New-Item -ItemType Directory -Path (Join-Path $abs 'logs') -Force | Out-Null
  $port = Find-FreePort 8787

  $repos = Load-Repos
  $repo = [ordered]@{
    id = $id; name = $name; dataDir = $dataRel; port = [int]$port
    adminEmail = $mail; adminPassword = $pw
    createdAt = (Get-Date).ToString('s'); deletedAt = $null
  }
  $repos.repos = @($repos.repos) + @([pscustomobject]$repo)
  Save-Repos $repos
  Say ''
  Say ("  ✔ 仓库已创建：{0}" -f $name) 'Green'
  Say ("    端口：{0}" -f $port) 'Green'
  Say ("    管理员：{0} / {1}" -f $mail, $pw) 'Green'

  # 首次启动会在自己的数据目录里创建 0 号账户
  $repoObj = (Load-Repos).repos | Where-Object { $_.id -eq $id }
  $ok = Start-RepoProcess $repoObj
  if ($ok) {
    $info = Write-RepoInfo $repoObj
    Say ("  访问信息：{0}" -f $info) 'DarkGray'
  }
  Pause-Key
}

# ---------------- 二级菜单 ----------------
function Show-Level2($repo) {
  while ($true) {
    Clear-Host
    $running = Repo-Running $repo
    Say ''
    Say '  ============================================================' 'Cyan'
    Say ("   仓库：{0}" -f $repo.name) 'White'
    Say '  ============================================================' 'Cyan'
    Say ("   状态：{0}" -f ($(if ($running) { '运行中 ●' } else { '已关闭 ○' }))) ($(if ($running) { 'Green' } else { 'DarkGray' }))
    Say ("   端口：{0}" -f $repo.port)
    $lan = Get-LanIP
    if ($lan) { Say ("   同事访问：http://{0}:{1}" -f $lan, $repo.port) 'White' }
    Say ("   管理员：{0}" -f $repo.adminEmail)
    Say ("   数据目录：{0}" -f (Repo-AbsPath $repo))
    Say ("   创建时间：{0}" -f $repo.createdAt)
    HR
    Say '   1) 打开仓库（启动并打开浏览器）'
    Say '   2) 启动（不打开浏览器）'
    Say '   3) 关闭仓库'
    Say '   4) 重启仓库'
    Say '   5) 查看访问信息（地址/账号）'
    Say '   6) 立即备份'
    Say '   7) 重置管理员密码'
    Say '   8) 放行防火墙'
    Say '   9) 删除仓库（软删除，可恢复）'
    Say '   0) 返回上一级'
    HR
    $c = Read-Host '   请选择'
    switch ($c) {
      '1' { [void](Start-RepoProcess $repo -OpenBrowser); Pause-Key }
      '2' { [void](Start-RepoProcess $repo); Pause-Key }
      '3' { [void](Stop-RepoProcess $repo); Pause-Key }
      '4' { [void](Stop-RepoProcess $repo); Start-Sleep -Milliseconds 500; [void](Start-RepoProcess $repo); Pause-Key }
      '5' {
        $info = Write-RepoInfo $repo
        Say ''
        Get-Content $info -Encoding UTF8 | ForEach-Object { Say ('   ' + $_) 'DarkGray' }
        Pause-Key
      }
      '6' {
        $abs = Repo-AbsPath $repo
        $dest = Join-Path $abs ('backups\backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
        New-Item -ItemType Directory -Path $dest -Force | Out-Null
        robocopy $abs $dest /E /XD (Join-Path $abs 'backups') (Join-Path $abs 'logs') /NFL /NDL /NJH /NJS /NP | Out-Null
        $mb = [math]::Round(((Get-ChildItem $dest -Recurse -File | Measure-Object Length -Sum).Sum) / 1MB, 1)
        Say ("  ✔ 已备份到 {0}（约 {1} MB）" -f $dest, $mb) 'Green'
        Pause-Key
      }
      '7' {
        $pw = Read-Host '  新密码（至少 8 位）'
        if ($pw -and $pw.Length -ge 8) {
          $abs = Repo-AbsPath $repo
          $env:PG_DATA_DIR = $abs
          & node (Join-Path $root 'tools\reset-root.js') $pw
          Remove-Item Env:\PG_DATA_DIR -ErrorAction SilentlyContinue
          $repos = Load-Repos
          $target = $repos.repos | Where-Object { $_.id -eq $repo.id }
          $target | Add-Member -NotePropertyName adminPassword -NotePropertyValue $pw -Force
          Save-Repos $repos
          Say '  ✔ 密码已重置' 'Green'
        } else { Say '  密码太短，已取消' 'Yellow' }
        Pause-Key
      }
      '8' {
        & (Join-Path $PSScriptRoot 'firewall.ps1') -Port ([int]$repo.port)
        Pause-Key
      }
      '9' {
        Say ''
        Say '  删除后仓库会从列表消失，数据文件保留在 repos\ 目录下（可恢复）。' 'Yellow'
        $a = Read-Host ('  确认软删除「' + $repo.name + '」？输入 DELETE 继续')
        if ($a -ne 'DELETE') { Say '  已取消' 'Yellow'; Pause-Key; continue }
        $b = Read-Host '  再确认一次：输入仓库名称'
        if ($b -ne $repo.name) { Say '  名称不匹配，已取消' 'Red'; Pause-Key; continue }
        [void](Stop-RepoProcess $repo)
        $repos = Load-Repos
        $target = $repos.repos | Where-Object { $_.id -eq $repo.id }
        $target.deletedAt = (Get-Date).ToString('s')
        Save-Repos $repos
        Say '  ✔ 已软删除（可在 设置 → 已删除仓库 里恢复）' 'Green'
        Pause-Key
        return
      }
      '0' { return }
      default { }
    }
  }
}

# ---------------- 设置 ----------------
function Show-Settings {
  while ($true) {
    Clear-Host
    Say ''
    Say '  ============================================================' 'Cyan'
    Say '   设置' 'Cyan'
    Say '  ============================================================' 'Cyan'
    $task = schtasks /Query /TN 'ProjectGitServer' 2>$null
    $auto = if ($LASTEXITCODE -eq 0) { '已安装' } else { '未安装' }
    Say ("   开机自启（全部仓库）：{0}" -f $auto)
    Say ("   程序目录：{0}" -f $root)
    $deleted = @((Load-Repos).repos | Where-Object { $_.deletedAt })
    Say ("   已删除仓库：{0} 个" -f $deleted.Count)
    HR
    Say '   1) 安装开机自启（随系统启动，无需登录）'
    Say '   2) 卸载开机自启'
    Say '   3) 已删除仓库（恢复 / 彻底删除）'
    Say '   4) 打开程序目录'
    Say '   5) 升级提示（如何更新到新版本）'
    Say '   0) 返回'
    HR
    $c = Read-Host '   请选择'
    switch ($c) {
      '1' {
        $ps = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
        $cmd = "schtasks /Create /TN ProjectGitServer /TR `"powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File '$PSScriptRoot\console.ps1' -StartAll -Quiet`" /SC ONSTART /RU SYSTEM /RL HIGHEST /F"
        if ($ps.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
          powershell -NoProfile -Command $cmd | Out-Null
        } else {
          Say '  需要管理员权限，正在提权...' 'Yellow'
          Start-Process powershell -Verb RunAs -ArgumentList @('-NoProfile', '-Command', $cmd + '; Read-Host "按回车关闭"') | Out-Null
        }
        Say '  已尝试安装（若未成功请查看弹出的管理员窗口）' 'Gray'
        Pause-Key
      }
      '2' {
        schtasks /Delete /TN ProjectGitServer /F *> $null
        if ($LASTEXITCODE -eq 0) { Say '  ✔ 已卸载开机自启' 'Green' } else { Say '  没有找到自启任务' 'Yellow' }
        Pause-Key
      }
      '3' {
        $repos = Load-Repos
        $del = @($repos.repos | Where-Object { $_.deletedAt })
        if ($del.Count -eq 0) { Say '  没有已删除的仓库' 'Yellow'; Pause-Key; continue }
        Clear-Host
        Say '  已删除的仓库：' 'Cyan'
        for ($i = 0; $i -lt $del.Count; $i++) { Say ('   {0}) {1}  （{2} 删除）' -f ($i + 1), $del[$i].name, $del[$i].deletedAt) }
        Say '   R) 恢复某个仓库'
        Say '   P) 彻底删除某个仓库（不可恢复）'
        Say '   0) 返回'
        $c2 = Read-Host '   选择'
        if ($c2 -eq '0') { continue }
        $idx = 0
        $num = 0
        if ([int]::TryParse($c2, [ref]$num) -and $num -ge 1 -and $num -le $del.Count) { $idx = $num - 1; $op = 'restore' }
        elseif ($c2 -match '^[Rr]$') {
          $pick = Read-Host '  要恢复第几个'
          if (-not [int]::TryParse($pick, [ref]$num)) { continue }
          $idx = $num - 1; $op = 'restore'
        } elseif ($c2 -match '^[Pp]$') {
          $pick = Read-Host '  要彻底删除第几个（输入 DELETE 确认）'
          if ($pick -ne 'DELETE') { continue }
          $which = Read-Host '  编号'
          if (-not [int]::TryParse($which, [ref]$num)) { continue }
          $idx = $num - 1; $op = 'purge'
        } else { continue }

        if ($idx -lt 0 -or $idx -ge $del.Count) { continue }
        $target = $del[$idx]
        if ($op -eq 'restore') {
          $target.deletedAt = $null
          Save-Repos $repos
          Say ('  ✔ 已恢复：{0}（可在主菜单启动）' -f $target.name) 'Green'
        } else {
          $abs = Repo-AbsPath $target
          if (Test-Path $abs) { Remove-Item $abs -Recurse -Force -ErrorAction SilentlyContinue }
          $repos.repos = @($repos.repos | Where-Object { $_.id -ne $target.id })
          Save-Repos $repos
          Say ('  ✔ 已彻底删除：{0}' -f $target.name) 'Green'
        }
        Pause-Key
      }
      '4' { Start-Process explorer.exe $root; Pause-Key }
      '5' {
        Say ''
        Say '  升级方法：把新版本的 server / desktop / scripts / *.bat 覆盖到本目录，' 'Gray'
        Say '  保留 repos.json 与 repos\ 目录（数据都在那里），然后重启仓库即可。' 'Gray'
        Pause-Key
      }
      '0' { return }
      default { }
    }
  }
}

# ---------------- 非交互：列表 / 建仓 / 软删除 ----------------
[void](Migrate-Legacy)
if ($List) {
  $repos = Load-Repos
  foreach ($r in @($repos.repos)) {
    $state = if ($r.deletedAt) { '已删除' } elseif (Repo-Running $r) { '运行中' } else { '已关闭' }
    Say ("{0}`t{1}`t{2}`t{3}" -f $r.id, $r.name, $r.port, $state)
  }
  exit 0
}
if ($Delete) {
  $repos = Load-Repos
  $target = $repos.repos | Where-Object { $_.name -eq $Delete -or $_.id -eq $Delete } | Select-Object -First 1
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
  if (-not $Password -or $Password.Length -lt 8) {
    $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
    $Password = -join (1..12 | ForEach-Object { $chars[(Get-Random -Maximum $chars.Length)] })
  }
  $repo = [pscustomobject][ordered]@{
    id = $id; name = $Create; dataDir = $dataRel; port = [int]$port
    adminEmail = $Email; adminPassword = $Password
    createdAt = (Get-Date).ToString('s'); deletedAt = $null
  }
  $repos.repos = @($repos.repos) + @($repo)
  Save-Repos $repos
  Say ("  已建仓：{0}  端口 {1}  管理员 {2} / {3}" -f $Create, $port, $Email, $Password) 'Green'
  [void](Start-RepoProcess $repo)
  exit 0
}

# ---------------- 开机自启入口 ----------------
if ($StartAll) {
  $repos = Load-Repos
  foreach ($r in @($repos.repos | Where-Object { -not $_.deletedAt })) {
    [void](Start-RepoProcess $r)
  }
  exit 0
}

# ---------------- 主循环 ----------------
while ($true) {
  Show-Level1
  $c = Read-Host '   请选择'
  $repos = Load-Repos
  $list = @($repos.repos | Where-Object { -not $_.deletedAt })
  if ($c -match '^[Nn]$') { Create-Repo; continue }
  if ($c -match '^[Ss]$') { Show-Settings; continue }
  if ($c -eq '0') { exit 0 }
  $n = 0
  if ([int]::TryParse($c, [ref]$n) -and $n -ge 1 -and $n -le $list.Count) {
    Show-Level2 $list[$n - 1]
    continue
  }
}
