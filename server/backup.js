'use strict';
/* 数据备份：用 SQLite 的 VACUUM INTO 做一致性快照（WAL 下也安全），保留最近 N 份 */
const fs = require('fs');
const path = require('path');

function backupDir(dataDir) { return path.join(dataDir, 'backups'); }

function listBackups(dataDir) {
  const dir = backupDir(dataDir);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => /^app-\d{8}\.db$/.test(f) || /^manual-.*\.db$/.test(f))
    .map((f) => {
      const p = path.join(dir, f);
      const st = fs.statSync(p);
      return { file: f, sizeKb: Math.round(st.size / 1024), mtime: st.mtime.toISOString() };
    })
    .sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)));
}

function today() {
  const d = new Date();
  return String(d.getFullYear()) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
}

/* 创建一份备份；返回文件名 */
function createBackup(db, dataDir, name) {
  const dir = backupDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = name || ('app-' + today() + '.db');
  const target = path.join(dir, file);
  if (fs.existsSync(target)) fs.unlinkSync(target);
  // VACUUM INTO 需要单引号转义路径
  db.exec("VACUUM INTO '" + String(target).replace(/'/g, "''") + "'");
  return { file, sizeKb: Math.round(fs.statSync(target).size / 1024) };
}

function dailyBackup(db, dataDir, keep) {
  const file = 'app-' + today() + '.db';
  const exists = fs.existsSync(path.join(backupDir(dataDir), file));
  let created = null;
  if (!exists) {
    try { created = createBackup(db, dataDir, file); } catch (e) { created = null; }
  }
  const pruned = prune(dataDir, keep || 7);
  return { created, pruned, skipped: exists };
}

/* 只保留最近的 N 份"每日"备份（manual-* 不参与清理） */
function prune(dataDir, keep) {
  const dir = backupDir(dataDir);
  if (!fs.existsSync(dir)) return [];
  const dailies = fs.readdirSync(dir)
    .filter((f) => /^app-\d{8}\.db$/.test(f))
    .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  const drop = dailies.slice(keep);
  drop.forEach((x) => { try { fs.unlinkSync(path.join(dir, x.f)); } catch (e) {} });
  return drop.map((x) => x.f);
}

module.exports = { backupDir, listBackups, createBackup, dailyBackup, prune };
