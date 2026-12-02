'use strict';
/* 从备份恢复数据库
   用法：
     node tools/restore-backup.js --list
     node tools/restore-backup.js --file app-20261202.db [--data server/data] [--force]
   安全措施：
     1) 服务在运行（pid 文件对应进程还活着）时拒绝执行，除非 --force
     2) 覆盖前把当前库另存为 app.db.before-restore-<时间>
     3) 一并清理 -wal / -shm，避免旧日志和新库混用
     4) 加 --with-files 时，连 files-<标签> 文件快照一起还原（原目录先改名保留）
*/
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const args = process.argv.slice(2);
const get = (name, def) => {
  const i = args.indexOf('--' + name);
  if (i < 0) return def;
  const v = args[i + 1];
  return v && !v.startsWith('--') ? v : true;
};

const ROOT = path.resolve(__dirname, '..');
const dataDir = path.resolve(ROOT, get('data', 'server/data'));
const backupDir = path.join(dataDir, 'backups');

function listBackups() {
  if (!fs.existsSync(backupDir)) return [];
  return fs.readdirSync(backupDir).filter((f) => f.endsWith('.db')).sort().reverse();
}

if (get('list', false)) {
  const items = listBackups();
  if (!items.length) { console.log('没有备份。'); process.exit(0); }
  items.forEach((f) => {
    const st = fs.statSync(path.join(backupDir, f));
    console.log(f.padEnd(34) + String(Math.round(st.size / 1024)).padStart(6) + ' KB   ' + st.mtime.toISOString().slice(0, 19));
  });
  process.exit(0);
}

const file = get('file', null);
if (!file || file === true) {
  console.error('用法：node tools/restore-backup.js --file <备份文件名> [--data <目录>] [--force]');
  console.error('先看有哪些备份：node tools/restore-backup.js --list');
  process.exit(2);
}

const src = path.join(backupDir, String(file));
if (!fs.existsSync(src)) {
  console.error('备份不存在：' + src);
  process.exit(2);
}

// 1) 服务是否在跑
const pidFile = path.join(dataDir, 'server.pid');
let running = null;
if (fs.existsSync(pidFile)) {
  const pid = String(fs.readFileSync(pidFile, 'utf8')).trim();
  if (pid) {
    try {
      const out = execFileSync('tasklist', ['/FI', 'PID eq ' + pid, '/NH'], { encoding: 'utf8' });
      if (out.includes(pid)) running = pid;
    } catch (e) { /* tasklist 不可用就跳过检查 */ }
  }
}
if (running && get('force', false) !== true) {
  console.error('服务正在运行（PID ' + running + '）。请先停止服务再恢复；确实要在运行时恢复请加 --force。');
  process.exit(3);
}

// 2) 先备份当前库
const dbFile = path.join(dataDir, 'app.db');
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
if (fs.existsSync(dbFile)) {
  const keep = path.join(dataDir, 'app.db.before-restore-' + stamp);
  fs.copyFileSync(dbFile, keep);
  console.log('当前库已另存：' + path.basename(keep));
}

// 3) 覆盖 + 清理日志
fs.copyFileSync(src, dbFile);
['app.db-wal', 'app.db-shm'].forEach((f) => {
  const p = path.join(dataDir, f);
  if (fs.existsSync(p)) { fs.unlinkSync(p); console.log('已删除 ' + f); }
});

// 4) 可选：还原上传文件
if (get('with-files', false) === true) {
  const label = 'files-' + String(file).replace(/^app-/, '').replace(/^manual-/, '').replace(/\.db$/, '');
  const srcFiles = path.join(backupDir, label);
  if (!fs.existsSync(srcFiles)) {
    console.error('找不到文件快照：' + label + '（只恢复了数据库）');
  } else {
    const liveDir = path.join(dataDir, 'files');
    const aside = path.join(dataDir, 'files.before-restore-' + stamp);
    if (fs.existsSync(liveDir)) { fs.renameSync(liveDir, aside); console.log('原文件目录已改名保留：' + path.basename(aside)); }
    fs.cpSync(srcFiles, liveDir, { recursive: true });
    console.log('已还原上传文件：' + label);
  }
}

console.log('已从备份恢复：' + file);
console.log('数据库：' + dbFile + '（' + Math.round(fs.statSync(dbFile).size / 1024) + ' KB）');
console.log('下一步：重新启动服务（双击 server/启动.vbs）');
