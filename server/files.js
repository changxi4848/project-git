'use strict';
/* 服务端文件系统：内容寻址（blobs）+ 每项目一棵目录树（files/folders）
   零依赖：node:fs + node:crypto + node:sqlite
   设计要点：
   - 同一份内容只存一份（按 sha256），两个项目引用同一 blob
   - 路径是逻辑的，重命名/移动只改 path，不动磁盘
   - 删除是软删，进回收站；物理回收由 GC 负责（零引用 + 超过保留期）
   - 所有动作写 file_events（只增不改） */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let DATA_DIR = path.join(__dirname, 'data');

function init(dataDir) {
  if (dataDir) DATA_DIR = path.resolve(dataDir);
  ensureDirs();
}

function blobDir() { return path.join(DATA_DIR, 'blobs'); }
function tmpDir() { return path.join(DATA_DIR, 'tmp'); }
function ensureDirs() {
  [blobDir(), tmpDir()].forEach((d) => { try { fs.mkdirSync(d, { recursive: true }); } catch (e) {} });
}

/* ---------- 数据结构 ---------- */
function ensure(db) {
  ensureDirs();
  db.exec(`
    CREATE TABLE IF NOT EXISTS blobs (
      sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL, mime TEXT,
      created_at TEXT NOT NULL, last_seen_at TEXT
    );
    CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      path TEXT NOT NULL,
      dir TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      ext TEXT,
      sha256 TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      mime TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      owner_id TEXT, owner_name TEXT,
      origin_project TEXT, origin_file_id TEXT,
      created_at TEXT NOT NULL, updated_at TEXT,
      deleted_at TEXT, deleted_by TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_files_live ON files(project_id, path) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_files_project ON files(project_id, dir);
    CREATE INDEX IF NOT EXISTS idx_files_sha ON files(sha256);

    CREATE TABLE IF NOT EXISTS folders (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, path TEXT NOT NULL,
      created_by TEXT, created_by_name TEXT, created_at TEXT NOT NULL, deleted_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_folders_live ON folders(project_id, path) WHERE deleted_at IS NULL;

    CREATE TABLE IF NOT EXISTS file_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id TEXT NOT NULL, version INTEGER NOT NULL, sha256 TEXT NOT NULL,
      size INTEGER NOT NULL, uploaded_by TEXT, uploaded_by_name TEXT,
      created_at TEXT NOT NULL, note TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_versions_file ON file_versions(file_id, version DESC);

    CREATE TABLE IF NOT EXISTS file_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL, actor_id TEXT, actor_name TEXT, action TEXT NOT NULL,
      project_id TEXT, file_id TEXT,
      path_before TEXT, path_after TEXT, sha_before TEXT, sha_after TEXT,
      size INTEGER, meta TEXT, ip TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_events_file ON file_events(file_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_events_project ON file_events(project_id, id DESC);

    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const fcols = db.prepare('PRAGMA table_info(files)').all().map((c) => c.name);
  if (fcols.indexOf('kind') < 0) db.exec("ALTER TABLE files ADD COLUMN kind TEXT NOT NULL DEFAULT 'file'");
  if (fcols.indexOf('url') < 0) db.exec('ALTER TABLE files ADD COLUMN url TEXT');
  const cols = db.prepare('PRAGMA table_info(resources)').all().map((c) => c.name);
  if (cols.indexOf('file_id') < 0) db.exec('ALTER TABLE resources ADD COLUMN file_id TEXT');
  putSetting(db, 'trash_retention_days', getSetting(db, 'trash_retention_days') || '30');
}

function putSetting(db, key, value) {
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, String(value));
}
function getSetting(db, key) {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return r ? r.value : null;
}

/* ---------- 路径 ---------- */
function normPath(p) {
  let s = String(p == null ? '' : p).replace(/\\/g, '/').trim();
  s = s.replace(/\/{2,}/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!s) return { error: '路径为空' };
  if (s.length > 400) return { error: '路径太长' };
  if (/[\u0000-\u001f]/.test(s)) return { error: '路径含非法字符' };
  const segs = s.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') return { error: '路径不合法' };
    if (seg.length > 120) return { error: '文件名太长' };
  }
  return { path: s, dir: segs.length > 1 ? segs.slice(0, -1).join('/') : '', name: segs[segs.length - 1] };
}
function extOf(name) {
  const i = String(name).lastIndexOf('.');
  return i > 0 ? String(name).slice(i).toLowerCase() : '';
}
function mimeOf(name) {
  const e = extOf(name);
  return ({ '.md': 'text/markdown', '.txt': 'text/plain', '.json': 'application/json', '.csv': 'text/csv',
    '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.zip': 'application/zip', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg' }[e] || 'application/octet-stream');
}

/* ---------- 磁盘 ---------- */
function diskFreeBytes() {
  try { const s = fs.statfsSync(DATA_DIR); return Number(s.bavail) * Number(s.bsize); } catch (e) { return null; }
}
function diskGuard() {
  const free = diskFreeBytes();
  if (free == null) return { ok: true };
  const minFree = 5 * 1024 * 1024 * 1024;
  if (free < minFree) {
    return { ok: false, error: '服务器剩余空间不足（< 5GB），请联系管理员清理', free };
  }
  return { ok: true, free };
}

/* ---------- 接收上传（流式） ---------- */
function receiveTmp(req) {
  return new Promise((resolve) => {
    ensureDirs();
    const tmp = path.join(tmpDir(), 'up_' + crypto.randomBytes(8).toString('hex'));
    const out = fs.createWriteStream(tmp);
    const h = crypto.createHash('sha256');
    let size = 0;
    let done = false;
    const fail = (msg) => { if (done) return; done = true; try { out.destroy(); fs.unlinkSync(tmp); } catch (e) {} resolve({ error: msg }); };
    req.on('data', (c) => { size += c.length; h.update(c); out.write(c); });
    req.on('error', () => fail('上传中断'));
    req.on('end', () => {
      out.end(() => {
        if (done) return;
        done = true;
        resolve({ tmp, sha256: h.digest('hex'), size });
      });
    });
  });
}

function blobPath(sha) { return path.join(blobDir(), sha.slice(0, 2), sha.slice(2, 4), sha); }
function hasBlob(sha) { return fs.existsSync(blobPath(sha)); }

function storeBlob(db, tmp, sha, size, mime) {
  const dest = blobPath(sha);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (!fs.existsSync(dest)) fs.renameSync(tmp, dest);
  else { try { fs.unlinkSync(tmp); } catch (e) {} }
  const now = new Date().toISOString();
  db.prepare('INSERT INTO blobs (sha256, size, mime, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(sha256) DO UPDATE SET last_seen_at = excluded.last_seen_at')
    .run(sha, size, mime || null, now, now);
  return dest;
}

/* ---------- 事件 ---------- */
function logEvent(db, { user, action, projectId, fileId, pathBefore, pathAfter, shaBefore, shaAfter, size, meta, ip }) {
  db.prepare(`INSERT INTO file_events (at, actor_id, actor_name, action, project_id, file_id, path_before, path_after, sha_before, sha_after, size, meta, ip)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(new Date().toISOString(), user ? user.id : null, user ? (user.name || user.email) : null,
      action, projectId || null, fileId || null, pathBefore || null, pathAfter || null,
      shaBefore || null, shaAfter || null, size == null ? null : size,
      meta ? JSON.stringify(meta) : null, ip || null);
}

/* ---------- 文件行 ---------- */
function fileRow(row) {
  if (!row) return null;
  return {
    id: row.id, project: row.project_id, path: row.path, dir: row.dir, name: row.name, ext: row.ext,
    sha256: row.sha256, size: row.size, mime: row.mime, version: row.version,
    kind: row.kind || 'file', url: row.url || null,
    ownerId: row.owner_id, ownerName: row.owner_name,
    originProject: row.origin_project, originFileId: row.origin_file_id,
    createdAt: row.created_at, updatedAt: row.updated_at,
    deletedAt: row.deleted_at, deletedBy: row.deleted_by,
  };
}
function getFile(db, id) { return fileRow(db.prepare('SELECT * FROM files WHERE id = ?').get(id)); }
function findLive(db, projectId, p) {
  return fileRow(db.prepare('SELECT * FROM files WHERE project_id = ? AND path = ? AND deleted_at IS NULL').get(projectId, p));
}

/* 上传/覆盖：同路径已存在 → 新版本；否则新建 */
function upsertFile(db, { projectId, path: rawPath, sha256, size, mime, user, origin, ip, kind, url }) {
  // origin 允许传字符串（如 'skill'）或对象 { project, fileId }
  const orgRow = (origin && typeof origin === 'object') ? origin : null;
  const n = normPath(rawPath);
  if (n.error) return { error: n.error };
  const now = new Date().toISOString();
  const exist = findLive(db, projectId, n.path);
  if (exist) {
    if (exist.sha256 === sha256) {
      return { ok: true, file: exist, version: exist.version, dedup: true, unchanged: true };
    }
    const v = exist.version + 1;
    db.prepare(`INSERT INTO file_versions (file_id, version, sha256, size, uploaded_by, uploaded_by_name, created_at, note)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(exist.id, v, sha256, size, user ? user.id : null, user ? (user.name || user.email) : null, now, '新版本');
    db.prepare(`UPDATE files SET sha256 = ?, size = ?, mime = ?, version = ?, updated_at = ? WHERE id = ?`)
      .run(sha256, size, mime || mimeOf(n.name), v, now, exist.id);
    logEvent(db, { user, action: 'new_version', projectId, fileId: exist.id, pathBefore: n.path, pathAfter: n.path, shaBefore: exist.sha256, shaAfter: sha256, size, ip });
    return { ok: true, file: getFile(db, exist.id), version: v, dedup: hasBlob(sha256) };
  }
  const id = 'f_' + crypto.randomBytes(8).toString('hex');
  db.prepare(`INSERT INTO files (id, project_id, path, dir, name, ext, sha256, size, mime, version, owner_id, owner_name,
              origin_project, origin_file_id, created_at, updated_at, kind, url)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, projectId, n.path, n.dir, n.name, extOf(n.name), sha256, size, mime || mimeOf(n.name),
      user ? user.id : null, user ? (user.name || user.email) : null,
      orgRow ? orgRow.project : null, orgRow ? orgRow.fileId : null, now, now,
      kind || 'file', url || null);
  db.prepare(`INSERT INTO file_versions (file_id, version, sha256, size, uploaded_by, uploaded_by_name, created_at, note)
              VALUES (?, 1, ?, ?, ?, ?, ?, ?)`)
    .run(id, sha256, size, user ? user.id : null, user ? (user.name || user.email) : null, now, '首次上传');
  logEvent(db, { user, action: 'upload', projectId, fileId: id, pathAfter: n.path, shaAfter: sha256, size, ip, meta: origin || null });
  return { ok: true, file: getFile(db, id), version: 1, dedup: false };
}

/* 外链条目（URL 也是一种"文件"，可在文件夹里看到、必须挂到卡片） */
function upsertLink(db, { projectId, path: rawPath, name, url, user }) {
  const n = normPath(rawPath || name || '链接');
  if (n.error) return { error: n.error };
  const linkUrl = String(url || '').trim();
  if (!/^https?:\/\//i.test(linkUrl)) return { error: '链接必须以 http(s):// 开头' };
  const exist = findLive(db, projectId, n.path);
  if (exist) {
    if (exist.kind === 'link' && exist.url === linkUrl) return { ok: true, file: exist, dedup: true };
    const v = exist.version + 1;
    db.prepare("UPDATE files SET kind='link', url=?, mime='text/uri-list', size=0, name=?, ext=?, dir=?, version=?, updated_at=? WHERE id=?")
      .run(linkUrl, n.name, extOf(n.name), n.dir, v, new Date().toISOString(), exist.id);
    return { ok: true, file: getFile(db, exist.id), version: v };
  }
  const id = 'f_' + crypto.randomBytes(8).toString('hex');
  db.prepare(`INSERT INTO files (id, project_id, path, dir, name, ext, sha256, size, mime, version,
              owner_id, owner_name, created_at, updated_at, kind, url)
              VALUES (?, ?, ?, ?, ?, ?, '', 0, 'text/uri-list', 1, ?, ?, ?, ?, 'link', ?)`)
    .run(id, projectId, n.path, n.dir, n.name, extOf(n.name),
      user ? user.id : null, user ? (user.name || user.email) : null,
      new Date().toISOString(), new Date().toISOString(), linkUrl);
  return { ok: true, file: getFile(db, id), version: 1 };
}

/* 目录树：显式空目录 + 文件路径推导出的隐式目录 */
function tree(db, projectId) {
  const rows = db.prepare('SELECT * FROM files WHERE project_id = ? AND deleted_at IS NULL ORDER BY path').all(projectId);
  const folderRows = db.prepare('SELECT * FROM folders WHERE project_id = ? AND deleted_at IS NULL ORDER BY path').all(projectId);
  const roots = [];
  const dirMap = new Map();
  function dirNode(p) {
    if (!p) return null;
    if (dirMap.has(p)) return dirMap.get(p);
    const segs = p.split('/');
    const node = { type: 'dir', name: segs[segs.length - 1], path: p, children: [], files: 0, size: 0 };
    dirMap.set(p, node);
    const parent = segs.length > 1 ? dirNode(segs.slice(0, -1).join('/')) : null;
    (parent ? parent.children : roots).push(node);
    return node;
  }
  folderRows.forEach((f) => dirNode(f.path));
  rows.forEach((r) => {
    const file = fileRow(r);
    const parent = r.dir ? dirNode(r.dir) : null;
    const item = {
      type: 'file', id: file.id, name: file.name, path: file.path, size: file.size,
      mime: file.mime, version: file.version, updatedAt: file.updatedAt,
      kind: file.kind || 'file', url: file.url || null,
      ownerId: file.ownerId, ownerName: file.ownerName, originProject: file.originProject,
      sha256: file.sha256,
    };
    (parent ? parent.children : roots).push(item);
    // 累加大小
    let cur = parent;
    while (cur) { cur.files += 1; cur.size += file.size; cur = cur.path.includes('/') ? dirMap.get(cur.path.split('/').slice(0, -1).join('/')) : null; }
  });
  const sortIn = (arr) => {
    arr.sort((a, b) => (a.type === b.type) ? a.name.localeCompare(b.name, 'zh') : (a.type === 'dir' ? -1 : 1));
    arr.forEach((x) => { if (x.children) sortIn(x.children); });
  };
  sortIn(roots);
  return { project: projectId, children: roots };
}

function listFlat(db, projectId, dir) {
  const d = dir == null ? '' : String(dir);
  const files = db.prepare('SELECT * FROM files WHERE project_id = ? AND dir = ? AND deleted_at IS NULL ORDER BY name').all(projectId, d).map(fileRow);
  const implicitDirs = new Set();
  db.prepare("SELECT DISTINCT substr(path, 1, length(path) - length(name) - 1) AS d FROM files WHERE project_id = ? AND deleted_at IS NULL AND dir LIKE ?")
    .all(projectId, (d ? d + '/' : '') + '%')
    .forEach((r) => {
      if (!r.d) return;
      const rest = r.d.slice(d ? d.length + 1 : 0);
      if (rest && rest.indexOf('/') < 0) implicitDirs.add(rest);
    });
  db.prepare('SELECT path FROM folders WHERE project_id = ? AND deleted_at IS NULL').all(projectId).forEach((r) => {
    const prefix = d ? d + '/' : '';
    if (r.path.startsWith(prefix)) {
      const rest = r.path.slice(prefix.length);
      if (rest && rest.indexOf('/') < 0) implicitDirs.add(rest);
    }
  });
  return {
    dir: d,
    dirs: Array.from(implicitDirs).sort((a, b) => a.localeCompare(b, 'zh')).map((n) => ({ name: n, path: d ? d + '/' + n : n })),
    files,
  };
}

function createFolder(db, projectId, rawPath, user) {
  const n = normPath(rawPath);
  if (n.error) return { error: n.error };
  if (db.prepare('SELECT 1 FROM folders WHERE project_id = ? AND path = ? AND deleted_at IS NULL').get(projectId, n.path)) {
    return { error: '这个文件夹已存在' };
  }
  const id = 'd_' + crypto.randomBytes(8).toString('hex');
  db.prepare('INSERT INTO folders (id, project_id, path, created_by, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, projectId, n.path, user ? user.id : null, user ? (user.name || user.email) : null, new Date().toISOString());
  logEvent(db, { user, action: 'folder.create', projectId, pathAfter: n.path });
  return { ok: true, id, path: n.path };
}

/* 重命名/移动单个文件 */
function moveFile(db, id, rawPath, user) {
  const f = getFile(db, id);
  if (!f || f.deletedAt) return { error: '文件不存在' };
  const n = normPath(rawPath);
  if (n.error) return { error: n.error };
  const clash = findLive(db, f.project, n.path);
  if (clash && clash.id !== id) return { error: '目标位置已有同名文件' };
  db.prepare('UPDATE files SET path = ?, dir = ?, name = ?, ext = ?, updated_at = ? WHERE id = ?')
    .run(n.path, n.dir, n.name, extOf(n.name), new Date().toISOString(), id);
  logEvent(db, { user, action: 'move', projectId: f.project, fileId: id, pathBefore: f.path, pathAfter: n.path });
  return { ok: true, file: getFile(db, id) };
}

/* 重命名/移动目录：级联改前缀 */
function moveFolder(db, projectId, fromPath, toPath, user) {
  const a = normPath(fromPath), b = normPath(toPath);
  if (a.error) return { error: a.error };
  if (b.error) return { error: b.error };
  const prefix = a.path + '/';
  const affected = db.prepare('SELECT id, path FROM files WHERE project_id = ? AND deleted_at IS NULL AND (path = ? OR path LIKE ?)')
    .all(projectId, a.path, prefix + '%');
  const folderRows = db.prepare('SELECT id, path FROM folders WHERE project_id = ? AND deleted_at IS NULL AND (path = ? OR path LIKE ?)')
    .all(projectId, a.path, prefix + '%');
  if (!affected.length && !folderRows.length) return { error: '目录不存在或为空' };
  const now = new Date().toISOString();
  const tx = db.prepare('UPDATE files SET path = ?, dir = ?, name = ?, ext = ?, updated_at = ? WHERE id = ?');
  affected.forEach((r) => {
    const np = b.path + r.path.slice(a.path.length);
    const segs = np.split('/');
    tx.run(np, segs.slice(0, -1).join('/'), segs[segs.length - 1], extOf(segs[segs.length - 1]), now, r.id);
  });
  const txF = db.prepare('UPDATE folders SET path = ? WHERE id = ?');
  folderRows.forEach((r) => txF.run(b.path + r.path.slice(a.path.length), r.id));
  logEvent(db, { user, action: 'folder.move', projectId, pathBefore: a.path, pathAfter: b.path, meta: { affected: affected.length + folderRows.length } });
  return { ok: true, affected: affected.length + folderRows.length };
}

function softDelete(db, id, user, ip) {
  const f = getFile(db, id);
  if (!f || f.deletedAt) return { error: '文件不存在' };
  const now = new Date().toISOString();
  db.prepare('UPDATE files SET deleted_at = ?, deleted_by = ?, updated_at = ? WHERE id = ?').run(now, user ? user.id : null, now, id);
  logEvent(db, { user, action: 'delete', projectId: f.project, fileId: id, pathBefore: f.path, size: f.size, ip });
  return { ok: true };
}

function restore(db, id, user, ip) {
  const f = getFile(db, id);
  if (!f) return { error: '文件不存在' };
  if (!f.deletedAt) return { error: '这个文件没被删' };
  if (findLive(db, f.project, f.path)) return { error: '原位置已有同名文件，请先改名再恢复' };
  db.prepare('UPDATE files SET deleted_at = NULL, deleted_by = NULL, updated_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  logEvent(db, { user, action: 'restore', projectId: f.project, fileId: id, pathAfter: f.path, size: f.size, ip });
  return { ok: true, file: getFile(db, id) };
}

function purge(db, id, user) {
  const f = getFile(db, id);
  if (!f) return { error: '文件不存在' };
  db.prepare('DELETE FROM file_versions WHERE file_id = ?').run(id);
  db.prepare('DELETE FROM files WHERE id = ?').run(id);
  logEvent(db, { user, action: 'purge', projectId: f.project, fileId: id, pathBefore: f.path, shaBefore: f.sha256, size: f.size });
  gcBlob(db, f.sha256);
  return { ok: true };
}

/* 没有任何活引用的 blob 才删 */
function gcBlob(db, sha) {
  const used = db.prepare('SELECT COUNT(*) AS c FROM files WHERE sha256 = ?').get(sha).c;
  if (used > 0) return { kept: true };
  // 历史版本（pg_commits）里仍可能引用这个 blob，不能删
  try {
    const inHistory = db.prepare("SELECT 1 FROM pg_commits WHERE files_json LIKE ? LIMIT 1").get('%' + sha + '%');
    if (inHistory) return { kept: true, history: true };
  } catch (e) {}
  try { fs.unlinkSync(blobPath(sha)); } catch (e) {}
  db.prepare('DELETE FROM blobs WHERE sha256 = ?').run(sha);
  return { removed: true };
}

/* 回收站：普通用户只看自己删的 */
function trash(db, projectId, user, isAdmin, isRoot) {
  const all = isAdmin || isRoot;
  const rows = all
    ? db.prepare('SELECT * FROM files WHERE project_id = ? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC').all(projectId)
    : db.prepare('SELECT * FROM files WHERE project_id = ? AND deleted_at IS NOT NULL AND deleted_by = ? ORDER BY deleted_at DESC').all(projectId, user ? user.id : '');
  const retention = Number(getSetting(db, 'trash_retention_days') || 30);
  const now = Date.now();
  return rows.map(fileRow).map((f) => ({
    ...f,
    daysLeft: retention > 0 ? Math.max(0, Math.ceil((retention * 864e5 - (now - Date.parse(f.deletedAt))) / 864e5)) : null,
  }));
}

/* 定时清理：超过保留期的软删文件物理删除 */
function gcTrash(db) {
  const retention = Number(getSetting(db, 'trash_retention_days') || 30);
  if (retention <= 0) return { purged: 0 };
  const cut = new Date(Date.now() - retention * 864e5).toISOString();
  const rows = db.prepare('SELECT * FROM files WHERE deleted_at IS NOT NULL AND deleted_at < ?').all(cut);
  rows.forEach((r) => purge(db, r.id, null));
  return { purged: rows.length };
}

function listVersions(db, fileId) {
  return db.prepare('SELECT * FROM file_versions WHERE file_id = ? ORDER BY version DESC').all(fileId)
    .map((v) => ({ version: v.version, sha256: v.sha256, size: v.size, uploadedBy: v.uploaded_by_name, createdAt: v.created_at, note: v.note }));
}

function listEvents(db, fileId, limit) {
  return db.prepare('SELECT * FROM file_events WHERE file_id = ? ORDER BY id DESC LIMIT ?').all(fileId, limit || 50)
    .map((e) => ({
      at: e.at, action: e.action, actor: e.actor_name, pathBefore: e.path_before, pathAfter: e.path_after,
      shaBefore: e.sha_before, shaAfter: e.sha_after, size: e.size, meta: e.meta ? JSON.parse(e.meta) : null,
    }));
}

/* 引用数：通过 resources.file_id 关联时间轴引用 */
function refCount(db, fileId) {
  try {
    return db.prepare('SELECT COUNT(DISTINCT r.node_id) AS c FROM refs r JOIN resources s ON s.id = r.resource_id WHERE s.file_id = ?').get(fileId).c;
  } catch (e) { return 0; }
}

/* 保证 files 里出现的每个 sha 都有 blobs 行（迁移或历史数据可能缺） */
function backfillBlobs(db) {
  const missing = db.prepare(`
    SELECT f.sha256, MAX(f.size) AS size, MAX(f.mime) AS mime, MIN(f.created_at) AS created_at
    FROM files f LEFT JOIN blobs b ON b.sha256 = f.sha256
    WHERE b.sha256 IS NULL GROUP BY f.sha256`).all();
  const ins = db.prepare('INSERT OR IGNORE INTO blobs (sha256, size, mime, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)');
  missing.forEach((r) => ins.run(r.sha256, r.size || 0, r.mime || null, r.created_at || new Date().toISOString(), new Date().toISOString()));
  return missing.length;
}

module.exports = {
  init, ensure, normPath, mimeOf, extOf, diskGuard, diskFreeBytes,
  receiveTmp, storeBlob, blobPath, hasBlob, logEvent,
  getFile, findLive, upsertFile, tree, listFlat, createFolder, moveFile, moveFolder,
  softDelete, restore, purge, gcBlob, trash, gcTrash, listVersions, listEvents, refCount,
  getSetting, putSetting, backfillBlobs, upsertLink,
};
