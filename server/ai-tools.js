'use strict';
/* 项目共知 服务端 AI 专用工具层
   目的：把「文件 → 卡片 → 引用 → 文件夹」的固定操作预置好，
   AI 不需要每次现想怎么建卡/挂文件/放哪个目录，直接调用这些确定性操作。 */
const crypto = require('crypto');

const TYPE_TEMPLATES = {
  decision: { label: '决策', folder: '30_产出', extra: { 理由: '', 方案取舍: '' } },
  plan: { label: '方案', folder: '30_产出', extra: { 目标: '', 步骤: '' } },
  retro: { label: '复盘', folder: '30_产出', extra: { 做对了: '', 待改进: '' } },
  doc: { label: '资料', folder: '10_资料', extra: { 来源: '' } },
  data: { label: '数据', folder: '50_数据', extra: { 口径: '' } },
  code: { label: '代码', folder: '40_代码', extra: { 语言: '' } },
  output: { label: '产出', folder: '30_产出', extra: { 交付物: '' } },
};

const FOLDERS = {
  note: '20_纪要',
  image: '10_资料',
  data: '50_数据',
  code: '40_代码',
  deliverable: '30_产出',
  doc: '10_资料',
  output: '30_产出',
};

function today() { return new Date().toISOString().slice(0, 10); }
function newId(prefix) { return prefix + crypto.randomBytes(8).toString('hex'); }

function safeName(name) {
  return String(name || 'file')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'file';
}

function extOf(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}
function typeByRole(role, name) {
  const r = String(role || '');
  const ext = extOf(name);
  if (r === 'code' || ['js', 'ts', 'py', 'java', 'go', 'sh', 'ps1', 'c', 'cpp', 'h'].includes(ext)) return 'code';
  if (r === 'data' || ['csv', 'xlsx', 'xls', 'json', 'tsv'].includes(ext)) return 'data';
  if (r === 'deliverable' || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf', 'fig', 'sketch'].includes(ext)) return 'output';
  if (r === 'image') return 'doc';
  return 'doc';
}
function folderByType(type) { return (TYPE_TEMPLATES[type] || TYPE_TEMPLATES.doc).folder; }

/* ---------- 卡片 ---------- */
function createCard(ctx, opts) {
  const { DB, db } = ctx;
  const o = opts || {};
  if (!o.project) return { error: '缺少 project' };
  const type = TYPE_TEMPLATES[o.type] ? o.type : 'doc';
  const tpl = TYPE_TEMPLATES[type];
  const id = o.id || newId('n_');
  const parent = o.parent || null;
  const extra = Object.assign({}, tpl.extra, o.extra || {});
  Object.keys(extra).forEach((k) => { if (extra[k] == null) extra[k] = ''; });
  const node = {
    id,
    project: o.project,
    type,
    title: String(o.title || '未命名').slice(0, 120),
    summary: String(o.summary || '').slice(0, 600),
    content_at: o.date || today(),
    ingest_at: new Date().toISOString(),
    status: 'active',
    confidence: 1,
    auto: true,
    placement: 'grow',
    branch: o.branch || 'main',
    parents: parent ? [parent] : [],
    parent: parent,
    extra,
    source: o.source || undefined,
    resourceIds: [],
  };
  const version = DB.upsertNode(db, node, o.user || null);
  return { ok: true, node, version };
}

/* 文件 → 资源行（时间轴引用依赖 resources 表） */
function ensureResource(ctx, projectId, file, user) {
  const { db, FILES } = ctx;
  let rid = db.prepare('SELECT id FROM resources WHERE file_id = ? LIMIT 1').get(file.id);
  if (rid && rid.id) return rid.id;
  rid = 'r_' + crypto.createHash('sha1').update(file.id + projectId).digest('hex').slice(0, 12);
  const json = {
    id: rid, project: projectId, absPath: FILES.blobPath(file.sha256),
    relPath: file.path, name: file.name, ext: FILES.extOf(file.name),
    size: file.size, mtime: Date.now(), sha256: file.sha256,
    kind: file.kind || 'file', url: file.url || null,
    origin: 'ai', createdAt: Date.now(), fileId: file.id,
  };
  db.prepare('INSERT OR REPLACE INTO resources (id, project_id, json, file_id) VALUES (?, ?, ?, ?)')
    .run(rid, projectId, JSON.stringify(json), file.id);
  return rid;
}

/* 把文件挂到卡片上（幂等） */
function attachFileToCard(ctx, opts) {
  const { DB, db, FILES } = ctx;
  const o = opts || {};
  const node = o.nodeId ? DB.getNode(db, o.nodeId) : null;
  if (!node) return { error: '卡片不存在' };
  let file = null;
  if (o.fileId) file = FILES.getFile(db, o.fileId);
  else if (o.path) file = FILES.findLive(db, node.project, o.path);
  if (!file || file.deletedAt) return { error: '文件不存在' };
  const rid = ensureResource(ctx, node.project, file, o.user);
  const refId = 'rf_' + crypto.createHash('sha1').update(rid + '|' + node.id).digest('hex').slice(0, 12);
  const ref = { id: refId, projectId: node.project, nodeId: node.id, resourceId: rid, locator: { kind: 'whole' }, excerpt: '', createdAt: Date.now() };
  db.prepare('INSERT OR REPLACE INTO refs (id, project_id, node_id, resource_id, json) VALUES (?, ?, ?, ?, ?)')
    .run(refId, node.project, node.id, rid, JSON.stringify(ref));
  const ids = Array.from(new Set([].concat(node.resourceIds || [], [rid])));
  const patch = Object.assign({}, node, { resourceIds: ids });
  if (!node.source || !node.source.file) {
    patch.source = { file: file.name, path: file.path, locator: { kind: 'file' } };
  }
  DB.upsertNode(db, patch, o.user || null);
  return { ok: true, resourceId: rid, refId, fileId: file.id, path: file.path };
}

/* ---------- 文件落位 ---------- */
/* 读取文件正文，按内容和现有目录/文件名相似度决定放哪个文件夹 */
function chooseFolderByContent(ctx, file) {
  const { db, FILES } = ctx;
  let text = '';
  try {
    const ext = String(file.name || '').split('.').pop().toLowerCase();
    const TEXT = ['md', 'markdown', 'txt', 'csv', 'json', 'yml', 'yaml', 'html', 'js', 'ts', 'py', 'go', 'java', 'sql'];
    if (TEXT.indexOf(ext) >= 0 && file.sha256) {
      const bp = FILES.blobPath(file.sha256);
      if (fs.existsSync(bp)) text = fs.readFileSync(bp).slice(0, 20000).toString('utf8');
    }
  } catch (e) {}
  const src = (String(file.name || '') + '\n' + text).toLowerCase();
  if (!src.trim()) return { folder: '00_收件箱', reason: '空文件或二进制，先放收件箱' };

  // 现有文件夹
  const folderSet = new Set();
  try {
    db.prepare('SELECT path FROM folders WHERE project_id = ? AND deleted_at IS NULL').all(file.project).forEach((r) => folderSet.add(String(r.path || '')));
    db.prepare('SELECT dir FROM files WHERE project_id = ? AND deleted_at IS NULL').all(file.project).forEach((r) => {
      let d = String(r.dir || '');
      while (d) { folderSet.add(d); const i = d.lastIndexOf('/'); d = i >= 0 ? d.slice(0, i) : ''; }
    });
  } catch (e) {}
  folderSet.delete('');
  const folders = Array.from(folderSet).filter((p) => p !== '00_收件箱');
  // 每个文件夹里已有文件的文件名
  const namesByFolder = new Map();
  try {
    db.prepare('SELECT dir, name FROM files WHERE project_id = ? AND deleted_at IS NULL').all(file.project).forEach((r) => {
      const d = String(r.dir || '');
      if (!namesByFolder.has(d)) namesByFolder.set(d, []);
      namesByFolder.get(d).push(String(r.name || '').toLowerCase());
    });
  } catch (e) {}
  const tokensOf = (s2) => {
    const out = new Set();
    String(s2).replace(/[a-z0-9]+/g, (m) => { if (m.length >= 2) out.add(m); return ' '; });
    const zh = String(s2).match(/[\u4e00-\u9fa5]{2,8}/g) || [];
    zh.forEach((x) => out.add(x));
    return out;
  };
  const titleTokens = tokensOf(String(file.name || ''));
  let best = { folder: '00_收件箱', score: 0, reason: '没有找到匹配的文件夹，先放收件箱', matched: '' };
  folders.forEach((folder) => {
    const segs = folder.split('/').filter(Boolean);
    let score = 0;
    const matched = [];
    const SYN = { '会议': ['会议', '例会', '评审', '纪要', '启动会', '复盘会', '周会'], '需求': ['需求', '验收', 'prd', '用户故事'], '测试': ['测试', '用例', 'bug', '质量'], '数据': ['数据', '指标', '周报', '复盘', '结案', '曝光', 'gmv', 'cpm'], '交付': ['交付', '验收', '终版', '交付物'], '策略': ['策略', '定位', '信息屋', '主张'], '创意': ['创意', 'kv', '脚本', '视觉'], '媒介': ['媒介', '投放', '小红书', '抖音', '预算'], '财务': ['合同', '报价', '付款', '预算', '发票'], '运营': ['运营', '活动', '排期'] };
    segs.forEach((seg) => {
      const t = String(seg).toLowerCase().replace(/^\d+[-_]/, '');
      if (t.length >= 2 && src.indexOf(t) >= 0) { score += 4; matched.push(seg); }
      Object.keys(SYN).forEach(function (key) {
        if (t.indexOf(key) >= 0 || key.indexOf(t) >= 0) {
          SYN[key].forEach(function (w) { if (src.indexOf(w) >= 0) { score += 3; matched.push(seg); } });
        }
      });
      const segTokens = tokensOf(t);
      segTokens.forEach((tok) => { if (src.indexOf(tok) >= 0 && tok.length >= 2) { score += 2; matched.push(seg); } });
    });
    (namesByFolder.get(folder) || []).forEach((nm) => {
      const toks = tokensOf(nm);
      let hit = 0;
      toks.forEach((tok) => { if (tok.length >= 2 && titleTokens.has(tok)) hit++; });
      if (hit) score += hit;
    });
    if (score > best.score) best = { folder: folder, score: score, reason: matched.length ? ('内容匹配「' + Array.from(new Set(matched)).join('、') + '」') : '与已有文件相近', matched: Array.from(new Set(matched)).join('、') };
  });
  if (best.score < 4) best = { folder: '00_收件箱', score: best.score, reason: '内容特征不足，先放收件箱待整理', matched: '' };
  return best;
}

function placeFile(ctx, opts) {
  const { db, FILES } = ctx;
  const o = opts || {};
  const file = o.fileId ? FILES.getFile(db, o.fileId) : FILES.findLive(db, o.projectId, o.path);
  if (!file || file.deletedAt) return { error: '文件不存在' };
  const type = o.type || typeByRole(o.role, file.name);
  const folder = o.folder || folderByType(type);
  const base = safeName(file.name);
  let target = folder + '/' + base;
  const clash = FILES.findLive(db, file.project, target);
  if (clash && clash.id !== file.id) {
    const ext = extOf(base);
    const stem = ext ? base.slice(0, -(ext.length + 1)) : base;
    let i = 2;
    while (FILES.findLive(db, file.project, folder + '/' + stem + '_v' + i + (ext ? '.' + ext : ''))) i++;
    target = folder + '/' + stem + '_v' + i + (ext ? '.' + ext : '');
  }
  if (file.path === target) return { ok: true, path: target, moved: false, type };
  const r = FILES.moveFile(db, file.id, target, o.user || null);
  if (r && r.error) return { error: r.error };
  return { ok: true, path: target, moved: true, type };
}

/* 保证「每个文件都有一张卡」：建卡 + 落位 + 挂载；返回卡片与最终路径 */
function ensureCardForFile(ctx, opts) {
  const { DB, db, FILES } = ctx;
  const o = opts || {};
  const file = o.fileId ? FILES.getFile(db, o.fileId) : FILES.findLive(db, o.projectId, o.path);
  if (!file || file.deletedAt) return { error: '文件不存在' };
  // 已经有卡片关联这个文件 → 直接复用，避免每次更新都新建卡
  if (!o.forceNew && !o.parent) {
    const linked = db.prepare('SELECT r.node_id AS id FROM refs r JOIN resources s ON s.id = r.resource_id WHERE s.file_id = ? AND r.node_id IS NOT NULL LIMIT 1').get(file.id);
    if (linked && linked.id) {
      const node = DB.getNode(db, linked.id);
      if (node) return { ok: true, existing: true, card: node, fileId: file.id, path: file.path, type: node.type };
    }
  }
  const type = typeByRole(o.role, file.name);
  const stem = (function () {
    const n = file.name;
    const ext = extOf(n);
    return ext ? n.slice(0, -(ext.length + 1)) : n;
  })();
  let placed = { path: file.path, moved: false, type };
  if (o.place !== false && file.kind !== 'link') {
    placed = placeFile(ctx, { fileId: file.id, type, role: o.role, user: o.user });
    if (placed.error) return placed;
  }
  const after = FILES.getFile(db, file.id) || file;
  const card = createCard(ctx, {
    project: after.project,
    type,
    title: o.title || stem,
    summary: o.summary || '',
    parent: o.parent || null,
    date: o.date,
    extra: o.extra,
    user: o.user,
    source: { file: after.name, path: after.path, locator: { kind: 'file' } },
  });
  if (card.error) return card;
  const att = attachFileToCard(ctx, { nodeId: card.node.id, fileId: after.id, user: o.user });
  if (att.error) return { error: att.error, card: card.node };
  return { ok: true, card: card.node, fileId: after.id, path: after.path, type };
}

/* 外链 → 文件条目 + 卡片 + 引用（链接也必须挂卡片） */
function ensureCardForLink(ctx, opts) {
  const { db, FILES } = ctx;
  const o = opts || {};
  const name = String(o.name || '链接').slice(0, 100);
  const targetPath = o.path || ('30_产出/' + safeName(name) + '.url');
  const r = FILES.upsertLink(db, { projectId: o.project, path: targetPath, name, url: o.url, user: o.user });
  if (r.error) return r;
  const file = r.file;
  const type = o.type && TYPE_TEMPLATES[o.type] ? o.type : 'output';
  const card = createCard(ctx, {
    project: o.project, type, title: o.title || name, summary: o.summary || String(o.url),
    parent: o.parent || null, date: o.date, user: o.user,
    source: { file: file.name, path: file.path, locator: { kind: 'link' } },
  });
  if (card.error) return card;
  const att = attachFileToCard(ctx, { nodeId: card.node.id, fileId: file.id, user: o.user });
  if (att.error) return { error: att.error, card: card.node };
  return { ok: true, card: card.node, fileId: file.id, path: file.path, url: file.url };
}

/* 修复：给所有未关联文件补建卡片（不移动文件） */
function repairUnlinked(ctx, projectId, user) {
  const { db, FILES } = ctx;
  const items = unlinkedFiles(ctx, projectId);
  const done = [];
  items.forEach((it) => {
    const r = ensureCardForFile(ctx, { fileId: it.id, place: false, user });
    done.push(r.error ? { path: it.path, error: r.error } : { path: it.path, cardId: r.card.id });
  });
  return { total: done.length, done };
}

/* ---------- 读取 ---------- */
const TEXT_EXT = new Set(['md', 'markdown', 'txt', 'csv', 'tsv', 'json', 'js', 'mjs', 'cjs', 'ts', 'py', 'go', 'java', 'c', 'h', 'cpp', 'sh', 'ps1', 'yaml', 'yml', 'toml', 'ini', 'html', 'css', 'xml', 'sql', 'log']);
function readFileText(ctx, opts) {
  const { db, FILES } = ctx;
  const o = opts || {};
  let file = null;
  if (o.fileId) file = FILES.getFile(db, o.fileId);
  else if (o.projectId && o.path) file = FILES.findLive(db, o.projectId, o.path);
  if (!file || file.deletedAt) return { error: '文件不存在' };
  const ext = extOf(file.name);
  const offset = Math.max(0, Number(o.offset || 0));
  const limit = Math.min(40000, Math.max(500, Number(o.limit || 20000)));
  const blob = FILES.blobPath(file.sha256);
  const fs = require('fs');
  if (!fs.existsSync(blob)) return { error: '文件内容缺失' };
  const meta = { fileId: file.id, name: file.name, path: file.path, size: file.size, mime: file.mime, type: file.mime };
  if (!TEXT_EXT.has(ext)) {
    return Object.assign(meta, { binary: true, hint: '这是二进制/富文本文件（' + ext + '），请用文件页面预览或下载后查看；需要摘要时可以只依据文件名与大小。' });
  }
  const stat = fs.statSync(blob);
  const text = fs.readFileSync(blob, 'utf8');
  const total = text.length;
  const chunk = text.slice(offset, offset + limit);
  return Object.assign(meta, {
    binary: false, totalChars: total, offset, limit,
    truncated: offset + limit < total,
    nextOffset: offset + limit < total ? offset + limit : null,
    text: chunk,
  });
}

/* ---------- 列表 / 概览 ---------- */
function flattenTree(node, out) {
  (node.children || []).forEach((c) => {
    if (c.type === 'file') out.push({ id: c.id, path: c.path, name: c.name, size: c.size, mime: c.mime, updatedAt: c.updatedAt });
    else flattenTree(c, out);
  });
  return out;
}
function listFiles(ctx, opts) {
  const { db, FILES } = ctx;
  const o = opts || {};
  const t = FILES.tree(db, o.projectId);
  let files = flattenTree(t, []);
  if (o.path) {
    const p = String(o.path).replace(/^\/+/, '');
    files = files.filter((f) => f.path === p || f.path.startsWith(p.replace(/\/$/, '') + '/'));
  }
  const total = files.length;
  const offset = Math.max(0, Number(o.offset || 0));
  const limit = Math.min(200, Math.max(1, Number(o.limit || 50)));
  return { total, offset, limit, items: files.slice(offset, offset + limit), truncated: offset + limit < total };
}
function unlinkedFiles(ctx, projectId) {
  const { db } = ctx;
  const rows = db.prepare(`SELECT f.* FROM files f LEFT JOIN resources r ON r.file_id = f.id
    WHERE f.project_id = ? AND f.deleted_at IS NULL AND r.id IS NULL ORDER BY f.path`).all(projectId);
  return rows.map((f) => ({ id: f.id, path: f.path, name: f.name, size: f.size }));
}
function overview(ctx, projectId) {
  const { db, FILES } = ctx;
  const proj = db.prepare('SELECT id, name, description FROM projects WHERE id = ?').get(projectId);
  if (!proj) return { error: '仓库不存在' };
  const files = FILES.listFlat ? null : null;
  const t = FILES.tree(db, projectId);
  const flat = flattenTree(t, []);
  const cardCount = db.prepare('SELECT COUNT(*) c FROM nodes WHERE project_id = ?').get(projectId).c;
  const refCount = db.prepare('SELECT COUNT(*) c FROM refs WHERE project_id = ?').get(projectId).c;
  const unlinked = unlinkedFiles(ctx, projectId);
  const recent = db.prepare('SELECT json FROM nodes WHERE project_id = ? ORDER BY updated_at DESC LIMIT 5').all(projectId)
    .map((r) => { try { const n = JSON.parse(r.json); return { id: n.id, title: n.title, type: n.type, date: n.content_at }; } catch (e) { return null; } }).filter(Boolean);
  const folders = Array.from(new Set(flat.map((f) => f.path.includes('/') ? f.path.split('/')[0] : '/'))).sort();
  return {
    project: proj, folders, files: flat.length, cards: cardCount, refs: refCount,
    unlinkedFiles: unlinked.length, unlinkedSample: unlinked.slice(0, 10), recentCards: recent,
    note: unlinked.length ? '有 ' + unlinked.length + ' 个文件还没有对应卡片，请用 attach_file / create_card 建立关联' : '所有文件都已有卡片关联',
  };
}

module.exports = {
  chooseFolderByContent,
  TYPE_TEMPLATES, folderByType, typeByRole, createCard, attachFileToCard,
  placeFile, ensureCardForFile, ensureCardForLink, repairUnlinked, readFileText, listFiles, unlinkedFiles, overview, flattenTree,
};
