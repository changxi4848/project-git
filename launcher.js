#!/usr/bin/env node
'use strict';
/* 项目共知 · 启动器（Windows / Linux / macOS 通用）
   管理本机多个仓库：新建、启动/停止/重启、访问信息、备份、重置密码、软删除、开机自启。
   用法：node launcher.js           交互菜单
        node launcher.js --start-all  启动所有未删除仓库（开机自启用）
        node launcher.js --list       只打印仓库状态
        node launcher.js --stop-all   停止所有仓库
*/
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const cp = require('child_process');
const net = require('net');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');

const ROOT = __dirname;
const REPOS_FILE = path.join(ROOT, 'repos.json');
const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';
const VERSION = '1.0.0';
const DEFAULT_PORT = 21700;

if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error('需要 Node.js 24+（当前 ' + process.version + '）。请到 https://nodejs.org 安装 24 LTS。');
  process.exit(1);
}

/* ---------- 小工具 ---------- */
const c = (code, s) => (process.stdout.isTTY ? '\x1b[' + code + 'm' + s + '\x1b[0m' : s);
const green = (s) => c(32, s);
const yellow = (s) => c(33, s);
const red = (s) => c(31, s);
const gray = (s) => c(90, s);
const bold = (s) => c(1, s);

function ask(rl, q, def) {
  return new Promise((resolve) => {
    rl.question(q + (def != null ? ' [' + def + ']' : '') + '：', (a) => resolve(String(a || '').trim() || (def != null ? String(def) : '')));
  });
}
function askHidden(rl, q) {
  return new Promise((resolve) => {
    process.stdout.write(q + '：');
    const onData = (ch) => {
      ch = ch.toString();
      if (ch === '\n' || ch === '\r' || ch === '\u0004') {
        process.stdin.removeListener('data', onData);
        process.stdin.setRawMode && process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdout.write('\n');
        resolve(buf.join(''));
        buf.length = 0;
        rl.resume();
      } else if (ch === '\u0003') {
        process.stdout.write('\n'); process.exit(0);
      } else if (ch === '\u007f' || ch === '\b') {
        if (buf.length) { buf.pop(); process.stdout.write('\b \b'); }
      } else { buf.push(ch); process.stdout.write('*'); }
    };
    const buf = [];
    rl.pause();
    process.stdin.setRawMode && process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', onData);
  });
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/* ---------- 仓库配置 ---------- */
function loadRepos() {
  try {
    const j = JSON.parse(fs.readFileSync(REPOS_FILE, 'utf8'));
    return Array.isArray(j.repos) ? j : { version: 1, repos: [] };
  } catch (e) { return { version: 1, repos: [] }; }
}
function saveRepos(j) {
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(REPOS_FILE, JSON.stringify({ version: 1, repos: j.repos }, null, 2), 'utf8');
}
function repoRoot(repo) { return path.join(ROOT, 'repos', repo.id); }
function repoData(repo) { return path.join(repoRoot(repo), 'data'); }
function repoPidFile(repo) { return path.join(repoRoot(repo), 'server.pid'); }
function repoLog(repo) { return path.join(repoRoot(repo), 'server.log'); }
function readPid(repo) {
  try { return Number(fs.readFileSync(repoPidFile(repo), 'utf8').trim()) || 0; } catch (e) { return 0; }
}
function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return false; }
}
let __portPidCache = new Map();
function findPidByPort(port) {
  const hit = __portPidCache.get(port);
  if (hit && Date.now() - hit.t < 3000) return hit.pid;
  let pid = 0;
  try {
    if (IS_WIN) {
      const r = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true });
      (r.stdout || '').split(/\r?\n/).forEach((line) => {
        if (!pid && /LISTENING/i.test(line) && new RegExp(':' + port + '\\s').test(line)) {
          const m = line.trim().split(/\s+/);
          const p = Number(m[m.length - 1]);
          if (p > 4) pid = p;
        }
      });
    } else if (IS_LINUX) {
      const r = spawnSync('ss', ['-ltnp'], { encoding: 'utf8' });
      (r.stdout || '').split(/\r?\n/).forEach((line) => {
        if (pid) return;
        if (new RegExp(':' + port + '\\s').test(line)) {
          const m = /pid=(\d+)/.exec(line);
          if (m) pid = Number(m[1]);
        }
      });
    } else {
      const r = spawnSync('lsof', ['-ti', 'tcp:' + port], { encoding: 'utf8' });
      pid = Number(String(r.stdout || '').trim().split(/\s+/)[0]) || 0;
    }
  } catch (e) {}
  __portPidCache.set(port, { pid, t: Date.now() });
  return pid;
}
function isRunning(repo) {
  const pid = readPid(repo);
  if (alive(pid)) return true;
  const byPort = findPidByPort(repo.port);
  if (byPort) {
    try { fs.mkdirSync(repoRoot(repo), { recursive: true }); fs.writeFileSync(repoPidFile(repo), String(byPort)); } catch (e) {}
    return true;
  }
  return false;
}
function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '0.0.0.0');
  });
}
async function pickPort() {
  let p = DEFAULT_PORT;
  while (p < DEFAULT_PORT + 500) { if (await portFree(p)) return p; p++; }
  return DEFAULT_PORT + Math.floor(Math.random() * 400);
}
function health(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 1500 }, (res) => {
      let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve(res.statusCode === 200));
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}
function lanIPs() {
  const out = [];
  const nets = os.networkInterfaces();
  Object.keys(nets).forEach((name) => (nets[name] || []).forEach((ni) => {
    if (ni.family === 'IPv4' && !ni.internal) out.push({ name, address: ni.address });
  }));
  return out;
}

/* ---------- 进程管理 ---------- */
function startRepo(repo) {
  if (isRunning(repo)) return { ok: true, already: true };
  fs.mkdirSync(repoData(repo), { recursive: true });
  fs.mkdirSync(repoRoot(repo), { recursive: true });
  const log = fs.openSync(repoLog(repo), 'a');
  fs.writeSync(log, '\n===== ' + new Date().toISOString() + ' 启动 =====\n');
  const env = Object.assign({}, process.env, {
    PG_DATA_DIR: repoData(repo),
    PG_WEB_HOST: '0.0.0.0',
    PG_WEB_PORT: String(repo.port),
    PG_ROOT_EMAIL: repo.adminEmail || '0',
    PG_ROOT_PASSWORD: repo.adminPassword || '',
  });
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT, env, detached: true, windowsHide: true,
    stdio: ['ignore', log, log],
  });
  child.unref();
  fs.writeFileSync(repoPidFile(repo), String(child.pid), 'utf8');
  return { ok: true, pid: child.pid };
}
function stopRepo(repo) {
  const pid = readPid(repo);
  if (!pid || !alive(pid)) { try { fs.unlinkSync(repoPidFile(repo)); } catch (e) {} return { ok: true, notRunning: true }; }
  try {
    if (IS_WIN) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    else process.kill(pid, 'SIGTERM');
  } catch (e) {}
  for (let i = 0; i < 20; i++) { if (!alive(pid)) break; spawnSync(IS_WIN ? 'cmd' : 'sleep', IS_WIN ? ['/c', 'timeout', '/t', '1', '>nul'] : ['1']); }
  if (alive(pid) && !IS_WIN) { try { process.kill(pid, 'SIGKILL'); } catch (e) {} }
  try { fs.unlinkSync(repoPidFile(repo)); } catch (e) {}
  return { ok: true };
}
async function waitHealthy(repo, seconds) {
  const n = seconds || 20;
  for (let i = 0; i < n; i++) { if (await health(repo.port)) return true; await sleep(1000); }
  return false;
}

/* ---------- 备份 / 重置密码 ---------- */
function backupRepo(repo) {
  const dbFile = path.join(repoData(repo), 'app.db');
  if (!fs.existsSync(dbFile)) return { error: '还没有数据库，先启动一次' };
  const dir = path.join(repoData(repo), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const out = path.join(dir, 'manual-' + stamp + '.db');
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbFile);
    db.exec("VACUUM INTO '" + out.replace(/'/g, "''") + "'");
    db.close();
    return { file: out, kb: Math.round(fs.statSync(out).size / 1024) };
  } catch (e) { return { error: String(e.message || e) }; }
}
function resetPassword(repo, pw) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'reset-root.js'), pw], {
    cwd: ROOT, env: Object.assign({}, process.env, { PG_DATA_DIR: repoData(repo) }), encoding: 'utf8', windowsHide: true,
  });
  return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') };
}

/* ---------- 开机自启 ---------- */
const TASK_NAME = 'ProjectCommonLauncher';
function autoStartQuery() {
  if (IS_WIN) {
    const r = spawnSync('schtasks', ['/Query', '/TN', TASK_NAME], { encoding: 'utf8', windowsHide: true });
    return r.status === 0;
  }
  if (IS_LINUX) return fs.existsSync('/etc/systemd/system/gongzhi-launcher.service');
  return false;
}
function autoStartSet(on) {
  if (IS_WIN) {
    if (!on) { spawnSync('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'], { windowsHide: true }); return { ok: true }; }
    const tr = '"' + process.execPath + '" "' + path.join(ROOT, 'launcher.js') + '" --start-all';
    const r = spawnSync('schtasks', ['/Create', '/TN', TASK_NAME, '/SC', 'ONSTART', '/RL', 'HIGHEST', '/TR', tr, '/F'], { encoding: 'utf8', windowsHide: true });
    return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') };
  }
  if (IS_LINUX) {
    const file = '/etc/systemd/system/gongzhi-launcher.service';
    if (!on) {
      spawnSync('systemctl', ['disable', '--now', 'gongzhi-launcher']);
      try { fs.unlinkSync(file); } catch (e) {}
      spawnSync('systemctl', ['daemon-reload']);
      return { ok: true };
    }
    if (process.getuid && process.getuid() !== 0) return { ok: false, out: '需要 sudo 运行启动器才能设置开机自启' };
    const unit = '[Unit]\nDescription=ProjectCommon Launcher (start all repos)\nAfter=network.target\n\n[Service]\nType=simple\nExecStart="' +
      process.execPath + '" "' + path.join(ROOT, 'launcher.js') + '" --start-all\nRestart=no\n\n[Install]\nWantedBy=multi-user.target\n';
    fs.writeFileSync(file, unit);
    spawnSync('systemctl', ['daemon-reload']);
    const r = spawnSync('systemctl', ['enable', 'gongzhi-launcher'], { encoding: 'utf8' });
    return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') };
  }
  return { ok: false, out: '当前系统暂不支持一键开机自启' };
}

/* ---------- 展示 ---------- */
function statusText(repo) {
  if (repo.deletedAt) return gray('已删除');
  return isRunning(repo) ? green('运行中') : gray('已停止');
}
async function printRepoList(repos) {
  console.log('');
  console.log(bold('  项目共知 仓库'));
  console.log('  ' + '-'.repeat(64));
  if (!repos.length) { console.log('  还没有仓库，输入 N 新建一个'); console.log(''); return; }
  repos.forEach((r, i) => {
    const url = 'http://127.0.0.1:' + r.port;
    console.log('  ' + String(i + 1).padStart(2) + ') ' + (r.name || r.id).padEnd(14) + ' ' + statusText(r) + '  ' + gray(url) + (r.deletedAt ? '' : '  账号 ' + (r.adminEmail || '0')));
  });
  console.log('');
}
function printAccess(repo) {
  console.log('');
  console.log(bold('  ' + (repo.name || repo.id) + ' 访问信息'));
  console.log('  ' + '-'.repeat(50));
  console.log('  管理员账号：' + (repo.adminEmail || '0'));
  lanIPs().forEach((x) => console.log('  局域网：http://' + x.address + ':' + repo.port + '  (' + x.name + ')'));
  console.log('  本机：  http://127.0.0.1:' + repo.port);
  console.log('  数据：  ' + repoData(repo));
  console.log('');
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      cp.spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      cp.spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      cp.spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
    return true;
  } catch (e) { return false; }
}

/* ---------- 菜单 ---------- */
async function repoMenu(rl, repo) {
  while (true) {
    console.log('');
    console.log(bold('  ' + (repo.name || repo.id)) + '  ' + statusText(repo) + '  ' + gray('端口 ' + repo.port));
    const running = isRunning(repo);
    const items = [
      running ? '1) 打开网页' : '1) 启动', '2) 停止', '3) 重启',
      '4) 访问信息', '5) 备份', '6) 重置管理员密码',
      '7) 软删除', '8) 已删除仓库', '9) 设置', '0) 返回',
    ];
    items.forEach(function (s) { console.log('  ' + s); });
    const a = await ask(rl, '  选择', '0');
    if (a === '1') {
      if (isRunning(repo)) {
        const url = 'http://127.0.0.1:' + repo.port;
        const ok = openBrowser(url);
        console.log(ok ? green('  ✔ 已在浏览器打开：' + url) : yellow('  请手动打开：' + url));
        logAction('打开网页', repo.name + ' ' + url);
        continue;
      }
      const r = startRepo(repo);
      if (r.ok) { const ok = await waitHealthy(repo); console.log(ok ? green('  ✔ 已启动') : yellow('  已启动，但健康检查还没通过，看日志：' + repoLog(repo))); logAction('启动仓库', repo.name + ' port=' + repo.port); }
      else { console.log(red('  启动失败')); logAction('启动仓库失败', repo.name); }
    } else if (a === '2') {
      stopRepo(repo); console.log(green('  ✔ 已停止')); logAction('停止仓库', repo.name);
    } else if (a === '3') {
      stopRepo(repo); startRepo(repo);
      const ok = await waitHealthy(repo);
      console.log(ok ? green('  ✔ 已重启') : yellow('  已重启，但健康检查未通过'));
    } else if (a === '4') {
      printAccess(repo);
    } else if (a === '5') {
      const r = backupRepo(repo);
      console.log(r.error ? red('  备份失败：' + r.error) : green('  ✔ 已备份：' + r.file + '（' + r.kb + ' KB）'));
      logAction('备份仓库', repo.name + ' -> ' + (r.file || r.error));
    } else if (a === '6') {
      const pw = await ask(rl, '  新密码（至少 8 位，输入内容会明文显示）');
      if (String(pw).length < 8) { console.log(red('  密码至少 8 位')); continue; }
      console.log(gray('  新密码：') + pw);
      const wasRunning = isRunning(repo);
      if (wasRunning) stopRepo(repo);
      const r = resetPassword(repo, pw);
      console.log(r.ok ? green('  ✔ 密码已重置') : red('  重置失败：' + r.out));
      if (wasRunning) { startRepo(repo); await waitHealthy(repo); console.log(green('  ✔ 已重新启动')); }
    } else if (a === '8') {
      await deletedMenu(rl);
    } else if (a === '9') {
      await settingsMenu(rl);
    } else if (a === '7') {
      if (!isRunning(repo)) {
        const y = await ask(rl, '  确定软删除「' + (repo.name || repo.id) + '」？可从“已删除仓库”恢复 (y/N)', 'N');
        if (y.toLowerCase() === 'y') {
          repo.deletedAt = new Date().toISOString();
          const j = loadRepos(); const t = j.repos.find((x) => x.id === repo.id); if (t) t.deletedAt = repo.deletedAt; saveRepos(j);
          console.log(green('  ✔ 已软删除')); return;
        }
      } else console.log(yellow('  先停止仓库再删除'));
    } else break;
  }
}

async function deletedMenu(rl) {
  while (true) {
    const all = loadRepos().repos;
    const list = all.filter((r) => r.deletedAt);
    console.log('');
    console.log(bold('  已删除仓库'));
    console.log('  ' + '-'.repeat(50));
    if (!list.length) { console.log('  没有已删除的仓库'); console.log(''); return; }
    list.forEach((r, i) => console.log('  ' + (i + 1) + ') ' + (r.name || r.id) + '  ' + gray('删除于 ' + String(r.deletedAt).slice(0, 16))));
    console.log('  R) 恢复   P) 彻底删除   0) 返回');
    const a = await ask(rl, '  选择', '0');
    if (a === '0') return;
    const idx = Number(a) - 1;
    if (idx >= 0 && idx < list.length) {
      const r = list[idx];
      printAccess(r);
      console.log('  该仓库已删除，先恢复才能启动。');
    } else if (/^r$/i.test(a)) {
      const i = Number(await ask(rl, '  要恢复第几个', '1')) - 1;
      if (i >= 0 && i < list.length) {
        const j = loadRepos(); const t = j.repos.find((x) => x.id === list[i].id);
        if (t) { delete t.deletedAt; saveRepos(j); console.log(green('  ✔ 已恢复')); }
      }
    } else if (/^p$/i.test(a)) {
      const i = Number(await ask(rl, '  要彻底删除第几个', '1')) - 1;
      if (i >= 0 && i < list.length) {
        const r = list[i];
        const y = await ask(rl, '  彻底删除「' + (r.name || r.id) + '」不可恢复，输入 DELETE 确认', '');
        if (y === 'DELETE') {
          const j = loadRepos(); j.repos = j.repos.filter((x) => x.id !== r.id); saveRepos(j);
          try { fs.rmSync(repoRoot(r), { recursive: true, force: true }); } catch (e) {}
          console.log(green('  ✔ 已彻底删除'));
        }
      }
    }
  }
}

async function createRepo(rl) {
  console.log('');
  const rawName = await ask(rl, '  仓库名称');
  const name = String(rawName || '').trim() || '我的仓库';
  const port = await pickPort();
  if (!(await portFree(port))) { console.log(red('  端口被占用，请重试')); return; }
  const rawAccount = await ask(rl, '  设置管理员账号');
  const account = String(rawAccount || '').trim() || '0';
  const pw = await ask(rl, '  设置管理员密码（至少 8 位，输入内容会明文显示）');
  if (String(pw).length < 8) { console.log(red('  密码至少 8 位')); return; }
  console.log(gray('  管理员密码：') + pw);
  const j = loadRepos();
  const id = 'r' + Date.now().toString(36);
  const repo = { id, name, dataDir: 'repos/' + id + '/data', port, adminEmail: account, adminPassword: pw, createdAt: new Date().toISOString(), deletedAt: null };
  fs.mkdirSync(repoData(repo), { recursive: true });
  j.repos.push(repo); saveRepos(j);
  console.log(green('  ✔ 已创建：' + name));
  // 示例导入文件：优先复制包自带的示例，保证解压后就能看到、拖进页面即可演示 AI 归类
  try {
    const demoDir = path.join(repoRoot(repo), '示例导入文件');
    const pkgDemo = path.join(ROOT, '示例导入文件');
    if (fs.existsSync(pkgDemo)) {
      fs.mkdirSync(demoDir, { recursive: true });
      for (const fn of fs.readdirSync(pkgDemo)) {
        const src = path.join(pkgDemo, fn);
        if (fs.statSync(src).isFile()) fs.copyFileSync(src, path.join(demoDir, fn));
      }
      const s0 = await ask(rl, '  现在启动？(Y/n)', 'Y');
      if (!/^n/i.test(s0)) {
        startRepo(repo);
        const ok0 = await waitHealthy(repo);
        if (ok0) {
          console.log(green('  ✔ 已启动'));
          try { await seedDemo(repo); } catch (e) {}
          console.log(green('  ✔ 示例文件：' + path.join(repoRoot(repo), '示例导入文件')));
          printAccess(repo);
        } else console.log(yellow('  启动较慢或失败，看日志：' + repoLog(repo)));
      }
      return;
    }
    fs.mkdirSync(demoDir, { recursive: true });
    fs.writeFileSync(path.join(demoDir, "客户例会纪要.md"), "# 客户例会纪要\n\n结论：确认 6 月 20 日上线，风险评审通过，按灰度 10% 发布。\n", 'utf8');
    fs.writeFileSync(path.join(demoDir, "风险评审会议纪要.md"), "# 风险评审会议纪要\n\n结论：登录改造风险可控，旧账号双写对账，灰度 10% 观察 3 天。\n", 'utf8');
    fs.writeFileSync(path.join(demoDir, "需求说明.md"), "# 需求说明\n\n需求：支持手机号验证码登录，兼容旧账号，验收标准为登录成功率 99.5%。\n", 'utf8');
    fs.writeFileSync(path.join(demoDir, "测试报告.md"), "# 测试报告\n\n用例 120 个，通过 118 个，2 个兼容性问题已修复，质量可控可以上线。\n", 'utf8');
    fs.writeFileSync(path.join(demoDir, "付款计划.csv"), "节点,比例,金额万元,时间\n首付款,30%,12,2026-01-10\n尾款,70%,28,2026-06-30\n", 'utf8');
  } catch (e) {}

  const s = await ask(rl, '  现在启动？(Y/n)', 'Y');
  if (!/^n/i.test(s)) {
    startRepo(repo);
    const ok = await waitHealthy(repo);
    if (ok) {
      console.log(green('  ✔ 已启动'));
      try { await seedDemo(repo); } catch (e) {}
      printAccess(repo);
    } else console.log(yellow('  启动较慢或失败，看日志：' + repoLog(repo)));
  }
}

async function settingsMenu(rl) {
  while (true) {
    const on = autoStartQuery();
    console.log('');
    console.log(bold('  设置'));
    console.log('  ' + '-'.repeat(50));
    console.log('  1) 开机自启：' + (on ? green('已开启') : gray('未开启')));
    console.log('  2) 数据目录：' + gray(path.join(ROOT, 'repos')));
    console.log('  0) 返回');
    const a = await ask(rl, '  选择', '0');
    if (a === '1') {
      const r = autoStartSet(!on);
      console.log(r.ok ? green('  ✔ 已' + (on ? '关闭' : '开启')) : red('  设置失败：' + (r.out || '')));
    } else if (a === '2') {
      console.log('  ' + path.join(ROOT, 'repos'));
    } else return;
  }
}

function logAction(action, extra) {
  try {
    var line = '[' + new Date().toISOString().replace('T', ' ').slice(0, 19) + '] ' + action + (extra ? (' ' + extra) : '') + String.fromCharCode(10);
    fs.appendFileSync(path.join(ROOT, 'launcher.log'), line, 'utf8');
  } catch (e) {}
}

async function seedDemo(repo) {
  try {
    const lres = await fetch('http://127.0.0.1:' + repo.port + '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: repo.adminEmail, password: repo.adminPassword }),
    });
    const lr = await lres.json().catch(() => null);
    if (!lr || lr.error) return;
    const setc = lres.headers.getSetCookie ? lres.headers.getSetCookie() : [lres.headers.get('set-cookie')];
    const cookie = String(setc[0] || '').split(';')[0];
    const r = await fetch('http://127.0.0.1:' + repo.port + '/api/admin/seed-demo', {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie }, body: '{}',
    }).then((x) => x.json()).catch(() => null);
    if (r && r.ok) console.log(green('  ✔ 已生成示例项目：' + (r.projects || []).join('、')));
  } catch (e) {}
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--list')) {
    const j = loadRepos();
    const repos = j.repos.filter((r) => !r.deletedAt);
    await printRepoList(repos);
    return;
  }
  if (argv.includes('--stop-all')) {
    const j = loadRepos();
    j.repos.forEach((r) => { if (isRunning(r)) { stopRepo(r); console.log('已停止：' + (r.name || r.id)); } });
    return;
  }
  if (argv.includes('--start-all')) {
    const j = loadRepos();
    for (const r of j.repos.filter((x) => !x.deletedAt)) {
      if (!isRunning(r)) { startRepo(r); await waitHealthy(r, 15); }
    }
    return;
  }
  console.log('');
  console.log(bold('  ============================================'));
  console.log(bold('   项目共知 · 启动器  v' + VERSION));
  console.log(bold('   Windows / Linux / macOS 通用'));
  console.log(bold('  ============================================'));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  while (true) {
    const j = loadRepos();
    const repos = j.repos.filter((r) => !r.deletedAt);
    await printRepoList(repos);
    const hint = repos.length ? '  输入仓库编号直接进入，N 新建仓库，0 退出' : '  N) 新建仓库   0) 退出';
    console.log(hint);
    const a = await ask(rl, repos.length ? '  编号 / N / 0' : '  选择', '0');
    if (a === '0' || /^q$/i.test(a)) break;
    if (/^n$/i.test(a)) { await createRepo(rl); continue; }
    const idx = Number(a) - 1;
    if (Number.isInteger(idx) && idx >= 0 && idx < repos.length) { await repoMenu(rl, repos[idx]); continue; }
    if (!repos.length) { console.log(yellow('  没有仓库，输入 N 新建')); continue; }
    console.log(yellow('  无效编号'));
  }
  rl.close();
  console.log('');
}

main().catch((e) => { console.error(e); process.exit(1); });
