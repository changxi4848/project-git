'use strict';
/* 数据备份：用 SQLite 的 VACUUM INTO 做一致性快照（WAL 下也安全），保留最近 N 份 */
const fs = require('fs');
const path = require('path');

function backupDir(dataDir) { return path.join(dataDir, 'backups'); }

function resolveBackup(dataDir, file) {
  const name = path.basename(String(file));
  const inBackups = path.join(backupDir(dataDir), name);
  if (fs.existsSync(inBackups)) return inBackups;
  const inData = path.join(dataDir, name);
  if (/^app\.db\.before-restore-/.test(name) && fs.existsSync(inData)) return inData;
  return null;
}

function listSnapshots(dataDir) {
  if (!fs.existsSync(dataDir)) return [];
  return fs.readdirSync(dataDir)
    .filter((f) => /^app\.db\.before-restore-.*\.db$/.test(f))
    .map((f) => {
      const st = fs.statSync(path.join(dataDir, f));
      return { file: f, kind: 'snapshot', sizeKb: Math.round(st.size / 1024), mtime: st.mtime.toISOString() };
    })
    .sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)));
}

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

/* 把上传的文件目录整体复制成一份快照（files-app-YYYYMMDD） */
function backupFiles(dataDir, label) {
  const src = path.join(dataDir, 'files');
  if (!fs.existsSync(src)) return { copied: 0, sizeKb: 0, skipped: true };
  const dir = backupDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, 'files-' + label);
  if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(src, dest, { recursive: true });
  let count = 0, size = 0;
  (function walk(p) {
    fs.readdirSync(p, { withFileTypes: true }).forEach((e) => {
      const full = path.join(p, e.name);
      if (e.isDirectory()) walk(full);
      else { count++; try { size += fs.statSync(full).size; } catch (err) {} }
    });
  })(dest);
  return { copied: count, sizeKb: Math.round(size / 1024) };
}

function listFileBackups(dataDir) {
  const dir = backupDir(dataDir);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.startsWith('files-')).sort().reverse();
}

/* 打开备份做完整性校验：integrity_check + 关键表计数 */
function verifyBackup(dataDir, file) {
  const { DatabaseSync } = require('node:sqlite');
  const p = resolveBackup(dataDir, file);
  if (!p) return { ok: false, error: '文件不存在' };
  let db = null;
  try {
    db = new DatabaseSync(p, { readOnly: true });
    const rows = db.prepare('PRAGMA integrity_check').all();
    const first = rows[0] || {};
    const detail = Object.values(first)[0] || '';
    const count = (t) => {
      try { return db.prepare('SELECT COUNT(*) AS c FROM ' + t).get().c; } catch (e) { return null; }
    };
    const stats = { projects: count('projects'), nodes: count('nodes'), refs: count('refs') };
    return { ok: String(detail).toLowerCase() === 'ok', detail: String(detail), stats };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  } finally {
    try { if (db) db.close(); } catch (e) {}
  }
}

/* 只读打开备份，取一份"梗概"用于恢复前预演 */
function readBackupBrief(dataDir, file) {
  const { DatabaseSync } = require('node:sqlite');
  const p = resolveBackup(dataDir, file);
  if (!p) return { ok: false, error: '备份不存在' };
  let db = null;
  try {
    db = new DatabaseSync(p, { readOnly: true });
    const projects = db.prepare('SELECT COUNT(*) AS c FROM projects').get().c;
    const rows = db.prepare('SELECT id, project_id, json FROM nodes').all();
    const nodes = rows.map((r) => {
      let j = {};
      try { j = JSON.parse(r.json); } catch (e) {}
      return { id: r.id, project: r.project_id, title: j.title || r.id, status: j.status || '', summary: j.summary || '' };
    });
    const refs = db.prepare('SELECT COUNT(*) AS c FROM refs').get().c;
    const at = (function () {
      try { return db.prepare('SELECT MAX(updated_at) AS t FROM nodes').get().t || null; } catch (e) { return null; }
    })();
    return { ok: true, projects, refs, nodes, updatedAt: at };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  } finally { try { if (db) db.close(); } catch (e) {} }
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
  const v = verifyBackup(dataDir, file);
  return { file, sizeKb: Math.round(fs.statSync(target).size / 1024), verify: v };
}

function dailyBackup(db, dataDir, keep) {
  const file = 'app-' + today() + '.db';
  const exists = fs.existsSync(path.join(backupDir(dataDir), file));
  let created = null;
  if (!exists) {
    try { created = createBackup(db, dataDir, file); } catch (e) { created = null; }
  }
  let files = null;
  if (!exists) {
    try { files = backupFiles(dataDir, file.replace(/^app-/, '').replace(/\.db$/, '')); } catch (e) { files = { error: String(e.message || e) }; }
  }
  const pruned = prune(dataDir, keep || 7);
  return { created, files, pruned, skipped: exists };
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
  drop.forEach((x) => {
    try { fs.unlinkSync(path.join(dir, x.f)); } catch (e) {}
    const label = 'files-' + x.f.replace(/^app-/, '').replace(/\.db$/, '');
    try { if (fs.existsSync(path.join(dir, label))) fs.rmSync(path.join(dir, label), { recursive: true, force: true }); } catch (e) {}
  });
  return drop.map((x) => x.f);
}

module.exports = { backupDir, resolveBackup, listSnapshots, listBackups, listFileBackups, backupFiles, readBackupBrief, createBackup, dailyBackup, prune, verifyBackup };
