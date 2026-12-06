'use strict';
/* 项目文件夹的版本管理（参考 git 的逻辑，但不依赖 git 命令、零外部依赖）
   - 每次文件变更记录一个"提交"：路径 → sha256/链接 的完整清单
   - 提交可回溯：可以查看历史、回退到任意版本（回退后同步回 files 表）
   - 版本之间只记录清单，文件内容本身由内容寻址的 blob 存储复用 */
const crypto = require('crypto');

let READY = false;
function ensure(db) {
  if (READY) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS pg_commits (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      parent TEXT,
      message TEXT,
      author TEXT,
      created_at TEXT NOT NULL,
      files_json TEXT NOT NULL,
      file_count INTEGER NOT NULL DEFAULT 0,
      changed_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_pg_commits_project ON pg_commits(project_id, created_at DESC);
  `);
  READY = true;
}
function init() { /* 兼容旧调用；表在 ensure 中创建 */ }

function liveManifest(db) {
  return function (projectId) {
    const rows = db.prepare(`SELECT path, sha256, size, kind, url, name, mime
      FROM files WHERE project_id = ? AND deleted_at IS NULL ORDER BY path`).all(projectId);
    return rows.map((r) => ({ path: r.path, sha: r.sha256 || null, size: r.size || 0, kind: r.kind || 'file', url: r.url || null }));
  };
}
function hashManifest(list) { return crypto.createHash('sha256').update(JSON.stringify(list)).digest('hex'); }
function head(db, projectId) {
  ensure(db);
  return db.prepare('SELECT * FROM pg_commits WHERE project_id = ? ORDER BY rowid DESC LIMIT 1').get(projectId) || null;
}

function snapshot(db, FILES, projectId, message, user) {
  ensure(db);
  const manifest = liveManifest(db)(projectId);
  const parent = head(db, projectId);
  const manifestHash = hashManifest(manifest);
  if (parent && parent.files_json === JSON.stringify(manifest)) {
    return { ok: true, skipped: true, hash: parent.id, files: manifest.length };
  }
  const parentManifest = parent ? JSON.parse(parent.files_json || '[]') : [];
  const prev = new Map(parentManifest.map((x) => [x.path, x]));
  const added = manifest.filter((x) => !prev.has(x.path)).length;
  const removed = parentManifest.filter((x) => !manifest.some((y) => y.path === x.path)).length;
  const modified = manifest.filter((x) => prev.has(x.path) && (prev.get(x.path).sha !== x.sha || prev.get(x.path).url !== x.url)).length;
  const changed = added + removed + modified;
  if (parent && changed === 0) {
    return { ok: true, skipped: true, hash: parent.id, files: manifest.length };
  }
  const id = hashManifest([parent ? parent.id : 'root', manifest]).slice(0, 40);
  const exists = db.prepare('SELECT 1 FROM pg_commits WHERE id = ?').get(id);
  if (exists) return { ok: true, skipped: true, hash: id, files: manifest.length };
  db.prepare('INSERT INTO pg_commits (id, project_id, parent, message, author, created_at, files_json, file_count, changed_count) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, projectId, parent ? parent.id : null, String(message || '更新').slice(0, 300),
      user ? (user.name || user.email) : 'system', new Date().toISOString(),
      JSON.stringify(manifest), manifest.length, changed);
  return { ok: true, hash: id, files: manifest.length, changed, added, removed, modified };
}

function log(db, projectId, limit) {
  ensure(db);
  const rows = db.prepare('SELECT id, parent, message, author, created_at, file_count, changed_count FROM pg_commits WHERE project_id = ? ORDER BY rowid DESC LIMIT ?')
    .all(projectId, Math.min(500, Math.max(1, Number(limit) || 100)));
  return rows.map((r) => ({ hash: r.id, parent: r.parent, message: r.message, author: r.author, at: r.created_at, files: r.file_count, changed: r.changed_count }));
}

function getCommit(db, projectId, id) {
  ensure(db);
  return db.prepare('SELECT * FROM pg_commits WHERE project_id = ? AND id = ?').get(projectId, id) || null;
}

function diff(db, projectId, id) {
  ensure(db);
  const c = getCommit(db, projectId, id);
  if (!c) return { error: '版本不存在' };
  const parent = c.parent ? getCommit(db, projectId, c.parent) : null;
  const cur = JSON.parse(c.files_json || '[]');
  const prev = parent ? JSON.parse(parent.files_json || '[]') : [];
  const prevMap = new Map(prev.map((x) => [x.path, x]));
  const curMap = new Map(cur.map((x) => [x.path, x]));
  const added = cur.filter((x) => !prevMap.has(x.path)).map((x) => x.path);
  const removed = prev.filter((x) => !curMap.has(x.path)).map((x) => x.path);
  const modified = cur.filter((x) => {
    const p = prevMap.get(x.path);
    return p && (p.sha !== x.sha || p.url !== x.url);
  }).map((x) => x.path);
  return { hash: c.id, parent: c.parent, message: c.message, at: c.created_at, added, removed, modified,
    counts: { added: added.length, removed: removed.length, modified: modified.length } };
}

function restore(db, FILES, projectId, id, user) {
  ensure(db);
  const commit = getCommit(db, projectId, id);
  if (!commit) return { error: '找不到这个版本' };
  const target = JSON.parse(commit.files_json || '[]');
  const targetMap = new Map(target.map((x) => [x.path, x]));
  const current = db.prepare('SELECT * FROM files WHERE project_id = ? AND deleted_at IS NULL').all(projectId);
  const currentMap = new Map(current.map((r) => [r.path, r]));
  let added = 0, updated = 0, skipped = 0;
  const missing = [];
  for (const item of target) {
    const cur = currentMap.get(item.path);
    if (cur && (cur.sha256 || null) === (item.sha || null) && (cur.kind || 'file') === item.kind && (cur.url || null) === (item.url || null)) {
      skipped++;
      continue;
    }
    if (item.kind === 'link') {
      FILES.upsertLink(db, { projectId, path: item.path, name: item.path.split('/').pop(), url: item.url, user });
      updated++;
      continue;
    }
    if (!FILES.hasBlob(item.sha)) { missing.push(item.path); continue; }
    const r = FILES.upsertFile(db, { projectId, path: item.path, sha256: item.sha, size: item.size, mime: FILES.mimeOf(item.path), user });
    if (r.error) { missing.push(item.path); continue; }
    if (cur) updated++; else added++;
  }
  let removed = 0;
  for (const row of current) {
    if (!targetMap.has(row.path)) {
      const r = FILES.softDelete(db, row.id, user);
      if (!r.error) removed++;
    }
  }
  const after = snapshot(db, FILES, projectId, '回退到版本 ' + id.slice(0, 8), user);
  return { ok: true, hash: id, added, updated, removed, skipped, missing, commit: after };
}

module.exports = { init, ensure, snapshot, log, restore, head, getCommit , diff };
