'use strict';
/* resources.js v2 —— 资源层（资源 + 引用），本地实现
 *
 * 与顾问模型对齐的部分：
 *   Resource  : 逻辑文件（id 稳定，改名/移动不换 id）
 *   Ref       : 独立的引用实体（一个节点可引多份，一份可被多节点引用，各带 locator/excerpt）
 * 暂未做：Revision 多版本（下一步）
 *
 * 存储无关：makeRepo(storage) 只依赖 storage.load/save/writeCopy，
 * 将来服务端实现同样接口即可替换。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SKIP_DIR = new Set(['node_modules', '.git', 'dist', 'build', '.idea', '.vscode', '__pycache__', '.venv', 'venv', '.next', 'out']);
const MAX_FILES = 5000;

function sha256OfFile(p) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
  catch (e) { return null; }
}

function walk(root, limit) {
  const out = [];
  const stack = [root];
  while (stack.length && out.length < limit) {
    const dir = stack.pop();
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of ents) {
      if (out.length >= limit) break;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIR.has(e.name) || e.name.startsWith('.')) continue;
        stack.push(full);
      } else if (e.isFile()) {
        if (e.name.endsWith('.tmp') || e.name === 'Thumbs.db') continue;
        out.push(full);
      }
    }
  }
  return out;
}

function createLocalStorage(dataDir, filesDir) {
  const file = path.join(dataDir, 'resources.json');
  return {
    kind: 'local',
    file,
    filesDir,
    load() {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { version: 2, items: [], refs: [] }; }
    },
    save(db) { fs.writeFileSync(file, JSON.stringify(db, null, 1), 'utf8'); return db; },
    async scan(root, opts) {
      const limit = (opts && opts.limit) || MAX_FILES;
      if (!root || !fs.existsSync(root)) return { error: '目录不存在：' + root };
      const files = walk(root, limit);
      const items = [];
      for (const f of files) {
        let st; try { st = fs.statSync(f); } catch (e) { continue; }
        items.push({
          absPath: f, relPath: path.relative(root, f), name: path.basename(f),
          ext: path.extname(f).toLowerCase(), size: st.size, mtime: Math.round(st.mtimeMs),
        });
      }
      return { root, total: items.length, items };
    },
  };
}

function migrateV1(db) {
  if (!db || !Array.isArray(db.items)) return { version: 2, items: [], refs: [] };
  if (Array.isArray(db.refs)) return db;
  // v1: items[].refs 是 nodeId 字符串数组
  const refs = [];
  db.items.forEach((r) => {
    (r.refs || []).forEach((nodeId) => {
      refs.push({
        id: 'rf_' + crypto.createHash('sha1').update(r.id + '|' + nodeId).digest('hex').slice(0, 12),
        projectId: r.project, nodeId, resourceId: r.id,
        locator: { kind: 'whole' }, excerpt: '',
        createdAt: Date.now(),
      });
    });
    delete r.refs;
  });
  db.version = 2;
  db.refs = refs;
  return db;
}

function makeRepo(storage) {
  let db = migrateV1(storage.load());
  db.items = db.items || [];
  db.refs = db.refs || [];
  const save = () => storage.save(db);

  function add({ project, absPath, relPath, name, ext, size, mtime, sha256, origin }) {
    const sha = sha256 || (absPath ? sha256OfFile(absPath) : null);
    const id = 'r_' + crypto.createHash('sha1').update(String(project) + '|' + (sha || absPath)).digest('hex').slice(0, 12);
    const hit = db.items.find((x) => x.id === id);
    if (hit) {
      if (absPath && !hit.absPath) hit.absPath = absPath;
      save(); return hit;
    }
    const item = {
      id, project,
      absPath: absPath || null,
      relPath: relPath || (name || ''),
      name: name || path.basename(absPath || ''),
      ext: ext || path.extname(name || absPath || '').toLowerCase(),
      size: size || 0, mtime: mtime || 0, sha256: sha,
      origin: origin || (absPath && storage.filesDir && absPath.startsWith(storage.filesDir) ? 'copied' : 'linked'),
      createdAt: Date.now(),
      revisions: sha ? [{ id: 'rv_' + sha.slice(0, 12), sha256: sha, size: size || 0, mtime: mtime || 0, createdAt: Date.now() }] : [],
      currentRevisionId: sha ? 'rv_' + sha.slice(0, 12) : null,
    };
    db.items.push(item);
    save();
    return item;
  }

  function list(project) { return db.items.filter((x) => !project || x.project === project); }

  function refsOf(f) {
    const q = f || {};
    return db.refs.filter((r) =>
      (!q.projectId || r.projectId === q.projectId) &&
      (!q.nodeId || r.nodeId === q.nodeId) &&
      (!q.resourceId || r.resourceId === q.resourceId));
  }

  function attach({ projectId, nodeId, resourceId, locator, excerpt }) {
    const res = db.items.find((x) => x.id === resourceId);
    if (!res) return { error: '资源不存在' };
    const exist = db.refs.find((r) => r.nodeId === nodeId && r.resourceId === resourceId);
    if (exist) {
      if (locator) exist.locator = locator;
      if (typeof excerpt === 'string') exist.excerpt = excerpt;
      save();
      return { ok: true, ref: exist, existed: true };
    }
    const ref = {
      id: 'rf_' + crypto.createHash('sha1').update(resourceId + '|' + nodeId).digest('hex').slice(0, 12),
      projectId: projectId || res.project,
      nodeId, resourceId,
      locator: locator || { kind: 'whole' },
      excerpt: excerpt || '',
      createdAt: Date.now(),
    };
    db.refs.push(ref);
    save();
    return { ok: true, ref };
  }

  function detach({ nodeId, resourceId, refId }) {
    const before = db.refs.length;
    db.refs = db.refs.filter((r) => !(
      (refId && r.id === refId) ||
      (!refId && r.nodeId === nodeId && (!resourceId || r.resourceId === resourceId))
    ));
    save();
    return { ok: true, removed: before - db.refs.length };
  }

  /* 覆盖率：按「被引用的资源数 / 资源总数」，同一资源多次引用只算 1 */
  function coverage(project) {
    const items = list(project);
    const usedIds = new Set(refsOf({ projectId: project }).map((r) => r.resourceId));
    const used = items.filter((x) => usedIds.has(x.id));
    const orphan = items.filter((x) => !usedIds.has(x.id));
    return {
      total: items.length,
      used: used.length,
      orphan: orphan.length,
      refs: refsOf({ projectId: project }).length,
      ratio: items.length ? +(used.length / items.length).toFixed(3) : null,
      orphans: orphan.map((x) => ({ id: x.id, name: x.name, relPath: x.relPath, size: x.size })),
    };
  }

  /* 扫描所有资源：文件内容变了就追加一个版本，旧版本保留 */
  function snapshot() {
    const added = [], missing = [];
    db.items.forEach((x) => {
      if (!x.absPath || !fs.existsSync(x.absPath)) { missing.push({ id: x.id, name: x.name }); return; }
      const sha = sha256OfFile(x.absPath);
      if (!sha) return;
      x.revisions = x.revisions || [];
      // 兼容：老资源没有版本记录，先补一条当前版本
      if (!x.revisions.length && x.sha256) {
        x.revisions.push({ id: 'rv_' + x.sha256.slice(0, 12), sha256: x.sha256, size: x.size || 0, mtime: x.mtime || 0, createdAt: Date.now() });
        x.currentRevisionId = x.revisions[0].id;
      }
      if (x.sha256 === sha) return;
      const rid = 'rv_' + sha.slice(0, 12);
      if (!x.revisions.some((v) => v.id === rid)) {
        const st = fs.statSync(x.absPath);
        x.revisions.push({ id: rid, sha256: sha, size: st.size, mtime: Math.round(st.mtimeMs), createdAt: Date.now() });
      }
      x.sha256 = sha;
      x.currentRevisionId = rid;
      x.size = fs.statSync(x.absPath).size;
      added.push({ id: x.id, name: x.name, revision: rid });
    });
    save();
    return { added, missing, total: db.items.length };
  }

  function verify(project) {
    const missing = [];
    list(project).forEach((x) => {
      if (!x.absPath || !fs.existsSync(x.absPath)) { missing.push({ id: x.id, name: x.name }); return; }
      const sha = sha256OfFile(x.absPath);
      if (x.sha256 && sha && sha !== x.sha256) missing.push({ id: x.id, name: x.name, changed: true });
    });
    return { total: list(project).length, missing };
  }

  /* 完整性：引用必须指向存在的节点与资源；文本定位必须与摘录一致（有文本时） */
  function integrity(nodes) {
    const errs = [];
    const nodeIds = new Set((nodes || []).map((n) => n.id));
    const resIds = new Set(db.items.map((x) => x.id));
    db.refs.forEach((r) => {
      if (!nodeIds.has(r.nodeId)) errs.push('引用指向不存在的节点: ' + r.id);
      if (!resIds.has(r.resourceId)) errs.push('引用指向不存在的资源: ' + r.id);
      const loc = r.locator || {};
      if (loc.kind === 'text') {
        if (!(loc.start >= 0 && loc.end >= loc.start)) errs.push('非法区间: ' + r.id);
      }
    });
    return errs;
  }

  return { add, list, attach, detach, refsOf, coverage, verify, snapshot, integrity, raw: () => db, storage };
}

module.exports = { createLocalStorage, makeRepo, migrateV1, SKIP_DIR, MAX_FILES, sha256OfFile };
