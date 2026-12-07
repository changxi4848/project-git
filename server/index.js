'use strict';
/* 项目共知 · 团队版服务端（零外部依赖）
   能力：登录与三角色、节点增删改（版本号冲突检测）、审计、资源上传与下载、导出、静态托管。
   启动：node server/index.js   → http://127.0.0.1:8787
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const os = require('os');
const { URL } = require('url');

const DB = require('./db');
const AUTH = require('./auth');
const PERMS = require('./perms');
const FILES = require('./files');
const BACKUP = require('./backup');
const ZIP = require('./zip');
const AI = require('./ai-tools');
const PROJECTGIT = require('./project-git');
const TREE = require('./tree-logic');
const STRUCTURE = require('./structure');
const AIC = require('./ai-context');
const OFFICE = require('./office');
const qa = require('../desktop/qa');
const engine = require('../desktop/engine');
const TPL = require('../desktop/export-template');

/* ---------- 服务配置：优先环境变量，其次仓库根目录 setup.json ---------- */
const SETUP_FILE = path.join(__dirname, '..', 'setup.json');
let SETUP = {};
try { if (fs.existsSync(SETUP_FILE)) SETUP = JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8').replace(/^\uFEFF/, '')) || {}; } catch (e) { SETUP = {}; }
const applySetup = (envKey, key) => {
  if (!process.env[envKey] && SETUP[key] != null && SETUP[key] !== '') process.env[envKey] = String(SETUP[key]);
};
applySetup('PG_WEB_HOST', 'host');
applySetup('PG_WEB_PORT', 'port');
applySetup('PG_ROOT_EMAIL', 'rootEmail');
applySetup('PG_ROOT_PASSWORD', 'rootPassword');
applySetup('PG_DATA_DIR', 'dataDir');

const PORT = Number(process.env.PG_WEB_PORT || 8787);
const HOST = process.env.PG_WEB_HOST || '127.0.0.1';
const WEB_DIR = path.resolve(__dirname, '..', 'desktop', 'web');
const REPO_ROOT = path.resolve(__dirname, '..');
const DESKTOP_DIR = process.env.PG_DESKTOP_DIR ? path.resolve(process.env.PG_DESKTOP_DIR) : path.join(REPO_ROOT, 'data');
const FILES_DIR = path.join(process.env.PG_DATA_DIR ? path.resolve(process.env.PG_DATA_DIR) : path.join(__dirname, 'data'), 'files');
fs.mkdirSync(FILES_DIR, { recursive: true });

/* ---------- 待恢复标记：重启时自动从备份还原 ---------- */
const DATA_DIR_FOR_RESTORE = process.env.PG_DATA_DIR ? path.resolve(process.env.PG_DATA_DIR) : path.join(__dirname, 'data');
const PENDING_RESTORE = path.join(DATA_DIR_FOR_RESTORE, 'restore-pending.json');

function applyPendingRestore() {
  if (!fs.existsSync(PENDING_RESTORE)) return null;
  let info = null;
  try { info = JSON.parse(fs.readFileSync(PENDING_RESTORE, 'utf8')); } catch (e) { info = null; }
  if (!info || !info.file) { try { fs.unlinkSync(PENDING_RESTORE); } catch (e) {} return null; }
  const src = BACKUP.resolveBackup(DATA_DIR_FOR_RESTORE, info.file);
  if (!src) {
    try { fs.unlinkSync(PENDING_RESTORE); } catch (e) {}
    return { ok: false, file: info.file, error: '备份文件不存在，已取消恢复' };
  }
  const dbFile = path.join(DATA_DIR_FOR_RESTORE, 'app.db');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  try {
    if (fs.existsSync(dbFile)) fs.copyFileSync(dbFile, path.join(DATA_DIR_FOR_RESTORE, 'app.db.before-restore-' + stamp));
    fs.copyFileSync(src, dbFile);
    ['app.db-wal', 'app.db-shm'].forEach((f) => {
      const p = path.join(DATA_DIR_FOR_RESTORE, f);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    });
    if (info.withFiles) {
      const label = path.basename(String(info.file)).replace(/^app-/, '').replace(/^manual-/, '').replace(/\.db$/, '');
      const snap = path.join(DATA_DIR_FOR_RESTORE, 'backups', 'files-' + label);
      if (fs.existsSync(snap)) {
        const live = path.join(DATA_DIR_FOR_RESTORE, 'files');
        if (fs.existsSync(live)) fs.renameSync(live, path.join(DATA_DIR_FOR_RESTORE, 'files.before-restore-' + stamp));
        fs.cpSync(snap, live, { recursive: true });
      }
    }
    try { fs.unlinkSync(PENDING_RESTORE); } catch (e) {}
    return { ok: true, file: info.file, at: info.at, requestedBy: info.requestedBy, withFiles: !!info.withFiles };
  } catch (e) {
    try { fs.unlinkSync(PENDING_RESTORE); } catch (e2) {}
    return { ok: false, file: info.file, error: String(e.message || e) };
  }
}

const restoreInfo = applyPendingRestore();

const db = DB.open();
const imported = DB.importLegacy(db);
const seeded = AUTH.seedAdmin(db);
FILES.init(process.env.PG_DATA_DIR ? path.resolve(process.env.PG_DATA_DIR) : path.join(__dirname, 'data'));
try { STRUCTURE.init(process.env.PG_DATA_DIR ? path.resolve(process.env.PG_DATA_DIR) : path.join(__dirname, 'data')); } catch (e) {}
FILES.ensure(db);
try { PROJECTGIT.ensure(db); } catch (e) {}
// 清理历史脏数据：已删除文件残留的资源与引用
try {
  db.prepare('DELETE FROM refs WHERE resource_id IN (SELECT r.id FROM resources r JOIN files f ON f.id = r.file_id WHERE f.deleted_at IS NOT NULL)').run();
  db.prepare('DELETE FROM resources WHERE file_id IN (SELECT id FROM files WHERE deleted_at IS NOT NULL)').run();
  db.prepare("DELETE FROM resources WHERE file_id IS NULL AND json LIKE '%absPath%' AND id NOT IN (SELECT resource_id FROM refs)").run();
} catch (e) {}
db.exec(`CREATE TABLE IF NOT EXISTS pending_files (
  id TEXT PRIMARY KEY, at TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0,
  mime TEXT, sha256 TEXT, status TEXT NOT NULL DEFAULT 'new', error TEXT,
  analysis_json TEXT, project_id TEXT, node_id TEXT, file_id TEXT,
  uploader_id TEXT, uploader_name TEXT, applied_at TEXT
)`);
try {
  const pc = db.prepare('PRAGMA table_info(pending_files)').all().map((c) => c.name);
  if (pc.indexOf('file_id') < 0) db.exec('ALTER TABLE pending_files ADD COLUMN file_id TEXT');
  if (pc.indexOf('note') < 0) db.exec('ALTER TABLE pending_files ADD COLUMN note TEXT');
} catch (e) {}
const fileMigration = migrateFilesFromResources(db);
const blobFix = FILES.backfillBlobs(db);
if (blobFix) console.log('  补齐 blob 索引：' + blobFix + ' 条');
try { const gc = FILES.gcTrash(db); if (gc.purged) console.log('  回收站清理：' + gc.purged + ' 个过期文件'); } catch (e) {}
if (restoreInfo && restoreInfo.ok) {
  try { DB.writeAudit(db, { user: null, action: 'admin.restore', after: restoreInfo }); } catch (e) {}
}
const backupInfo = (function () {
  try {
    if (String(FILES.getSetting(db, 'auto_backup') || '1') === '0') return { skipped: true };
    return BACKUP.dailyBackup(db, DB.DATA_DIR, Number(FILES.getSetting(db, 'auto_backup_keep') || 30));
  } catch (e) { return { error: String(e.message || e) }; }
})();

/* ---------- qa 适配 ---------- */
const storeAdapter = {
  dataDir: () => path.join(REPO_ROOT, 'data'),
  get: () => DB.loadState(db),
  nodeById: (id) => DB.loadState(db).nodes.find((n) => n.id === id),
  save() {}, pushUndo() {}, undo() { return false; }, redo() { return false; },
};
qa.init(storeAdapter, engine);
try { qa.setAiTools({ DB, db, FILES, AI }); } catch (e) {}
qa.setResourceRepo({
  list: (projectId) => DB.listResources(db, projectId || null),
  refsOf: (f) => DB.listRefs(db, f && f.projectId).filter((r) =>
    (!f.nodeId || r.nodeId === f.nodeId) && (!f.resourceId || r.resourceId === f.resourceId)),
  coverage(projectId) {
    const items = DB.listResources(db, projectId || null);
    const refs = DB.listRefs(db, projectId || null);
    const usedIds = new Set(refs.map((r) => r.resourceId));
    const used = items.filter((x) => usedIds.has(x.id)).length;
    return { total: items.length, used, orphan: items.length - used, refs: refs.length, ratio: items.length ? +(used / items.length).toFixed(3) : null };
  },
});

/* ---------- AI 上下文：服务端唯一会话写入口 ---------- */
const aiContext = AIC.create({ db, structure: STRUCTURE, qa, files: FILES });
const INBOX_AI = require('./inbox-ai');
const inboxWorker = INBOX_AI.start({ db, DB, FILES, qa, gitSnapshot });

/* ---------- 基础工具 ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.pdf': 'application/pdf', '.woff2': 'font/woff2',
  '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};

function send(res, code, body, type, extraHeaders) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const headers = Object.assign({
    'Content-Type': type || 'text/plain; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  }, extraHeaders || {});
  res.writeHead(code, headers);
  res.end(buf);
}
const sendJson = (res, code, obj, extra) => send(res, code, JSON.stringify(obj), 'application/json; charset=utf-8', extra);

function readJson(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 4e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (e) { resolve({}); } });
  });
}
function readRaw(req, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > (limit || 30 * 1024 * 1024)) { req.destroy(); resolve(null); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function applyProjectOrder(db, projects) {
  try {
    const raw = FILES.getSetting(db, 'project_order');
    if (!raw || !Array.isArray(projects)) return projects;
    const ids = Array.from(new Set(JSON.parse(raw)));
    if (!Array.isArray(ids) || !ids.length) return projects;
    const map = new Map(projects.map((p) => [p.id, p]));
    const out = [];
    ids.forEach((id) => { const p = map.get(id); if (p) { out.push(p); map.delete(id); } });
    projects.forEach((p) => { if (map.has(p.id)) out.push(p); });
    projects.length = 0;
    out.forEach((p) => projects.push(p));
  } catch (e) {}
  return projects;
}

/* ---------- 登录页 ---------- */
const LOGIN_HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<title>登录 · 项目共知</title><style>
*{box-sizing:border-box}body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
background:#EDF1F7;font:14px/1.6 "Microsoft YaHei",sans-serif;color:#172033}
.card{width:360px;background:#fff;border:1px solid #E3E9F0;border-radius:14px;padding:26px 24px;
box-shadow:0 18px 50px rgba(16,24,40,.08)}
h1{font-size:17px;margin:0 0 4px}p.s{color:#8A97A5;font-size:12px;margin:0 0 18px}
label{display:block;font-size:12px;color:#5B6673;margin:12px 0 6px}
input{width:100%;height:38px;border:1px solid #DCE4EE;border-radius:9px;padding:0 12px;font-size:14px}
input:focus{outline:none;border-color:#9BB0C9}
#f select{width:100%;height:38px;border:1px solid #D9E1EA;border-radius:9px;padding:0 10px;font-size:14px;background:#fff;color:#1F3A5F}
#f select:focus{outline:none;border-color:#9BB0C9}
#extra-fields label{display:block;font-size:12.5px;color:#5B6B7C;margin:12px 0 6px}
a{color:#2C5C8F;text-decoration:none}a:hover{text-decoration:underline}
button{width:100%;height:40px;margin-top:18px;border:0;border-radius:9px;background:#1F3A5F;color:#fff;
font-size:14px;cursor:pointer}
button:disabled{opacity:.6;cursor:default}
.err{color:#B42318;font-size:12px;min-height:16px;margin-top:10px}
  .notice{display:none; margin:0 0 14px; padding:8px 10px; border-radius:8px;
    background:#FFF7E6; border:1px solid #F3DFB6; color:#8A5A00; font-size:12px}
  .notice.on{display:block}
</style></head><body>
<form class="card" id="f">
  <h1>项目共知 · 团队版</h1>
  <p class="s">用账号登录；没有账号可以<a href="/register" id="reg-link">申请一个</a><span id="reg-off" style="display:none">（当前不开放注册，请联系管理员）</span></p>
  <div class="notice" id="hint"></div>
  <label>账号</label><input id="email" type="text" autocomplete="username" required>
  <label>密码</label><input id="pwd" type="password" autocomplete="current-password" required>
  <button id="go">登录</button>
  <div class="err" id="err"></div>
</form>
<script>
fetch('/api/config/public', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (d) {
  if (d && d.registrationOpen === false) {
    var a = document.getElementById('reg-link'); if (a) a.style.display = 'none';
    var o = document.getElementById('reg-off'); if (o) o.style.display = '';
  }
}).catch(function () {});
if (new URLSearchParams(location.search).get('expired')) {
    const h2 = document.getElementById('hint');
    h2.textContent = '登录已过期，请重新登录。';
    h2.classList.add('on');
  }
document.getElementById('f').onsubmit = async (e) => {
  e.preventDefault();
  const err = document.getElementById('err'); err.textContent = '';
  const go = document.getElementById('go'); go.disabled = true;
  try {
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: document.getElementById('email').value, email: document.getElementById('email').value, password: document.getElementById('pwd').value }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    location.href = '/';
  } catch (x) { err.textContent = x.message; go.disabled = false; }
};
</script></body></html>`;

/* ---------- 注册页 ---------- */
const REGISTER_HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<title>申请账号 · 项目共知</title><style>
*{box-sizing:border-box}body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
background:#EDF1F7;font:14px/1.6 "Microsoft YaHei",sans-serif;color:#172033}
.card{width:380px;background:#fff;border:1px solid #E3E9F0;border-radius:14px;padding:26px 24px;
box-shadow:0 18px 50px rgba(16,24,40,.08)}
h1{font-size:17px;margin:0 0 4px}p.s{color:#8A97A5;font-size:12px;margin:0 0 16px;line-height:1.7}
label{display:block;font-size:12px;color:#5B6673;margin:12px 0 6px}
input{width:100%;height:38px;border:1px solid #DCE4EE;border-radius:9px;padding:0 12px;font-size:14px}
input:focus{outline:none;border-color:#9BB0C9}
button{width:100%;height:40px;margin-top:18px;border:0;border-radius:9px;background:#1F3A5F;color:#fff;
font-size:14px;cursor:pointer}button:disabled{opacity:.6}
.err{color:#B42318;font-size:12px;margin-top:10px;min-height:16px}
.ok{color:#1F6B45;font-size:12.5px;margin-top:10px;line-height:1.7}
a{color:#2C5C8F;font-size:12px;text-decoration:none}a:hover{text-decoration:underline}
.foot{margin-top:14px;text-align:center}
</style></head><body>
<form class="card" id="f">
  <h1>申请账号</h1>
  <p class="s">提交后需要管理员审核，通过后即可用这个账号登录。账号可以是中文、字母或数字，不需要邮箱格式。</p>
  <label>账号</label><input id="email" type="text" autocomplete="username" required>
  <label>姓名</label><input id="name" autocomplete="name">
  <label>密码（至少 8 位）</label><input id="pwd" type="password" autocomplete="new-password" minlength="8" required>
  <div id="extra-fields"></div>
  <label>确认密码</label><input id="pwd2" type="password" autocomplete="new-password" minlength="8" required>
  <button id="go">提交申请</button>
  <div class="err" id="reg-closed" style="display:none">当前不开放注册，请联系管理员开通账号。</div>
  <div class="err" id="err"></div>
  <div class="ok" id="ok"></div>
  <div class="foot"><a href="/">返回登录</a></div>
</form>
<script>
// 动态加载管理员定义的必填标签（账号信息）
var extraFields = [];
fetch('/api/account-fields?public=1', { credentials: 'same-origin' })
  .then(function (r) { return r.json(); })
  .then(function (d) {
    extraFields = (d && d.fields) || [];
    var host = document.getElementById('extra-fields');
    if (!host) return;
    host.innerHTML = extraFields.map(function (f) {
      var id = 'xf-' + f.id;
      if (f.type === 'select') {
        return '<label>' + f.label + ' *</label><select id="' + id + '" data-fid="' + f.id + '">'
          + '<option value="">请选择</option>'
          + (f.options || []).map(function (o) { return '<option value="' + o + '">' + o + '</option>'; }).join('')
          + '</select>';
      }
      var extra = '';
      if (f.type === 'number') extra = ' inputmode="numeric"' + (f.length ? ' maxlength="' + f.length + '"' : '');
      return '<label>' + f.label + ' *</label><input id="' + id + '" data-fid="' + f.id + '"' + extra + '>';
    }).join('');
  }).catch(function () {});


document.getElementById('f').onsubmit = async (e) => {
  e.preventDefault();
  const err = document.getElementById('err'); err.textContent = '';
  const ok = document.getElementById('ok'); ok.textContent = '';
  const p1 = document.getElementById('pwd').value, p2 = document.getElementById('pwd2').value;
  if (p1 !== p2) { err.textContent = '两次输入的密码不一样'; return; }
  const go = document.getElementById('go'); go.disabled = true;
  try {
    const fields = {};
    document.querySelectorAll('#extra-fields [data-fid]').forEach(function (el) { fields[el.dataset.fid] = el.value; });
    const r = await fetch('/api/register', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: document.getElementById('email').value, email: document.getElementById('email').value, name: document.getElementById('name').value, password: p1, fields: fields }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    ok.textContent = '已提交：' + (j.message || '等管理员审核') + '。审核通过后回到登录页即可。';
    document.getElementById('f').reset();
  } catch (x) { err.textContent = x.message; }
  go.disabled = false;
};
</script></body></html>`;


/* ---------- 前端垫片 ---------- */
const SHIM = `
(function(){
  const J = (u, o) => fetch(u, Object.assign({ headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin' }, o || {}))
    .then(async (r) => {
      let j = {};
      try { j = await r.json(); } catch (e) { j = {}; }
      if (!r.ok) {
        if (!j.error) j.error = 'HTTP ' + r.status;
        j.__status = r.status;
        if (r.status === 401 && u.indexOf('/api/login') < 0 && location.search.indexOf('bench=') < 0) {
          if (!window.__PG_401__) {
            window.__PG_401__ = 1;
            setTimeout(function () { location.replace('/?expired=1'); }, 600);
          }
        } else {
          try { document.dispatchEvent(new CustomEvent('pg:error', { detail: { url: u, status: r.status, error: j.error } })); } catch (e) {}
        }
      }
      else { try { document.dispatchEvent(new CustomEvent('pg:ok')); } catch (e) {} }
      return j;
    }).catch(e => {
      const msg = String((e && e.message) || e);
      try { document.dispatchEvent(new CustomEvent('pg:error', { detail: { url: u, status: 0, error: msg } })); } catch (e2) {}
      return { error: msg, __status: 0 };
    });
  window.__PG_WEB__ = true;
  let ME = null;
  window.__PG_ME__ = () => ME;
  window.__PG_CAN_WRITE__ = () => !!ME && (ME.role === 'admin' || ME.role === 'editor');
  window.__PG_IS_ADMIN__ = () => !!ME && ME.role === 'admin';

  window.api = {
    me: () => J('/api/me').then(r => { ME = r.user || null; document.dispatchEvent(new Event('pg:me')); return r; }),
    state: () => J('/api/state'),
    qa: (p) => J('/api/ask', { method: 'POST', body: JSON.stringify(p) }),
    qaInfo: () => J('/api/qa-info'),
    qaConfig: () => J('/api/qa-config'),
    setQaConfig: (p) => J('/api/qa-config', { method: 'PATCH', body: JSON.stringify(p || {}) }),
    search: (p) => J('/api/search?q=' + encodeURIComponent((p && p.q) || '') + '&project=' + encodeURIComponent((p && p.project) || '') + ((p && p.onlyActive) ? '&onlyActive=1' : '')),
    edit: (p) => {
      const patch = p.patch || {};
      if (p.op === 'summary') patch.summary = p.summary;
      if (p.op === 'title') patch.title = p.title;
      if (p.op === 'status') patch.status = p.status;
      if (p.op === 'retype') patch.type = p.type;
      return J('/api/nodes/' + encodeURIComponent(p.id), { method: 'PATCH', body: JSON.stringify({ patch: patch, version: p.version }) });
    },
    logout: () => fetch('/api/logout', { credentials: 'same-origin' }).then(r => r.json()),
    saveNode: (p) => J('/api/nodes', { method: 'POST', body: JSON.stringify(p) }),
    deleteNode: (id) => J('/api/nodes/' + encodeURIComponent(id), { method: 'DELETE' }),
    read: (p) => J('/api/read', { method: 'POST', body: JSON.stringify(p) }),
    unread: (project) => J('/api/unread' + (project ? '?project=' + encodeURIComponent(project) : '')),
    audit: (project) => J('/api/audit' + (project ? '?project=' + encodeURIComponent(project) : '')),
    upload: (name, blob) => fetch('/api/upload?name=' + encodeURIComponent(name), { method: 'POST', body: blob, credentials: 'same-origin' }).then(r => r.json()),
    fileUrl: (id) => '/api/file/' + encodeURIComponent(id),
    exportTree: () => Promise.resolve({ ok: true }),
    resourceList: (p) => J('/api/resources' + (p && p.project ? '?project=' + encodeURIComponent(p.project) : '')),
    resourceRefs: (p) => J('/api/refs' + (p && p.projectId ? '?project=' + encodeURIComponent(p.projectId) : '')),
    resourceCoverage: (p) => J('/api/coverage' + (p && p.project ? '?project=' + encodeURIComponent(p.project) : '')),
    resourceVerify: () => ({ total: 0, missing: [] }),
    resourceScan: () => ({ error: '团队版不支持扫描本机目录' }),
    resourceRegister: () => ({ error: '团队版不支持登记本机文件' }),
    resourceAttach: (p) => J('/api/refs', { method: 'POST', body: JSON.stringify(p) }),
    resourceBatch: (p) => J('/api/refs/batch', { method: 'POST', body: JSON.stringify(p) }),
    resourceDetach: (p) => J('/api/refs/detach', { method: 'POST', body: JSON.stringify(p) }),
    createProject: (p) => J('/api/projects', { method: 'POST', body: JSON.stringify(p) }),
    deleteProject: (p) => J('/api/projects/' + encodeURIComponent(p.id), { method: 'DELETE' }),
    clearAll: () => ({ error: '不支持清空' }),
    resetState: () => ({ error: '不支持重置' }),
    reveal: () => ({ error: '团队版不支持打开本机文件夹' }),
    openFile: (p) => { if (p && p.nodeId) window.open('/api/view?node=' + encodeURIComponent(p.nodeId), '_blank'); return { ok: true }; },
    openExtern: () => ({ error: '不支持' }),
    preview: () => ({ error: '不支持' }),
    openPdf: (p) => { if (p && p.nodeId) window.open('/api/view?node=' + encodeURIComponent(p.nodeId), '_blank'); return { ok: true }; },
    aiModels: (p) => J('/api/ai/models', { method: 'POST', body: JSON.stringify({ baseURL: (p && p.base) || '', apiKey: (p && p.key) || '', protocol: (p && p.protocol) || '' }) }),
    exportTemplate: () => J('/api/export-template'),
    setExportTemplate: () => ({ error: '暂不支持' }),
    capture: () => ({ error: '暂不支持' }),
    place: () => ({ error: '暂不支持' }),
    undo: () => ({ ok: false }), redo: () => ({ ok: false }),
    onEdit: () => {},
  };

  // 首屏补画（与桌面版一致）
  [80, 200, 450, 900, 1600].forEach(function (t) { setTimeout(function () { try { if (window.__PG_KICK2__) window.__PG_KICK2__(); } catch (e) {} }, t); });

  // 诊断（?debug=1 时显示）
  setInterval(function () {
    try {
      var d = document.getElementById('pg-diag');
      if (d && window.__PG_DIAG__) d.textContent = JSON.stringify(window.__PG_DIAG__());
    } catch (e) {}
  }, 800);

  // 调试：?log=1 时把前端错误回传服务端（仅开发模式端点存在）
  if (location.search.indexOf('log=1') >= 0) {
    function send(obj) {
      try { fetch('/api/clientlog', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) }); } catch (e) {}
    }
    window.addEventListener('error', function (ev) {
      send({ kind: 'error', msg: String(ev.message), src: String(ev.filename || '').split('/').pop() + ':' + ev.lineno, stack: String((ev.error && ev.error.stack) || '').slice(0, 600) });
    });
    window.addEventListener('unhandledrejection', function (ev) {
      send({ kind: 'reject', msg: String((ev.reason && ev.reason.message) || ev.reason), stack: String((ev.reason && ev.reason.stack) || '').slice(0, 600) });
    });
    send({ kind: 'boot', ua: navigator.userAgent.slice(0, 80) });
    document.addEventListener('pg:bootfail', function (ev) {
      send({ kind: 'bootfail', error: String((ev.detail && ev.detail.error) || '').slice(0, 800) });
    });
    setTimeout(function () { if (window.__err) send({ kind: 'bootfail-late', error: String(window.__err).slice(0, 800) }); send({ kind: 'draw', info: window.__DRAW_INFO__ || null }); }, 3000);
    // 画布自证：直接读像素，判断"没画"还是"画了但没被截图抓到"
    setTimeout(function () {
      try {
        var cv = document.getElementById('c');
        if (!cv) return;
        var g = cv.getContext('2d');
        var w = Math.min(400, cv.width), h = Math.min(300, cv.height);
        var d = g.getImageData(0, 0, w, h).data;
        var nonBg = 0, total = 0;
        for (var i = 0; i < d.length; i += 4 * 7) {
          total++;
          if (Math.abs(d[i] - 237) > 6 || Math.abs(d[i + 1] - 241) > 6 || Math.abs(d[i + 2] - 247) > 6) nonBg++;
        }
        send({ kind: 'canvas', nonBgRatio: +(nonBg / total).toFixed(3), size: [cv.width, cv.height], pngLen: cv.toDataURL('image/png').length });
      } catch (e) { send({ kind: 'canvas-err', error: String(e.message) }); }
    }, 4500);
  }

  if (location.search.indexOf('log=1') >= 0) {
    const _st = window.api.state;
    window.api.state = function () {
      return _st().then(function (r) {
        try { fetch('/api/clientlog', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'state', projects: (r.projects || []).length, nodes: (r.nodes || []).length, err: r.error || null }) }); } catch (e) {}
        return r;
      });
    };
  }

  if (location.search.indexOf('res=1') >= 0) {
    setTimeout(function () { try { var b = document.getElementById('rail-res'); if (b) b.click(); } catch (e) {} }, 2400);
    const fv = new URLSearchParams(location.search).get('filter');
    if (fv) {
      setTimeout(function () {
        try {
          var el = document.getElementById('pg-res-filter');
          if (el) { el.value = fv; el.dispatchEvent(new Event('input', { bubbles: true })); }
        } catch (e) {}
      }, 3600);
    }
  }

  if (location.search.indexOf('paste=1') >= 0) {
    setTimeout(function () {
      try {
        var b = document.getElementById('rail-inbox');
        if (b) b.click();
        setTimeout(function () {
          var btn = Array.prototype.find.call(document.querySelectorAll('.paste-row button'), function (x) { return x.textContent === '粘贴原文'; });
          if (btn) btn.click();
        }, 1200);
      } catch (e) {}
    }, 2400);
  }

  if (location.search.indexOf('inbox=1') >= 0) {
    setTimeout(function () {
      try {
        var t = Array.prototype.find.call(document.querySelectorAll('.rtabs .rt'), function (x) { return x.dataset.rt === 'inbox'; });
        if (t) t.click();
      } catch (e) {}
    }, 2400);
  }

  if (location.search.indexOf('rects=1') >= 0) {
    setTimeout(function () {
      try {
        var out = Array.prototype.map.call(document.querySelectorAll('.rtabs .rt'), function (el) {
          var r = el.getBoundingClientRect();
          return el.textContent + ':' + Math.round(r.left) + ',' + Math.round(r.top) + ',' + Math.round(r.width) + 'x' + Math.round(r.height) + ',' + getComputedStyle(el).display;
        }).join(' | ');
        var panel = document.getElementById('files');
        var pr = panel ? panel.getBoundingClientRect() : null;
        out += ' || files:' + (pr ? (Math.round(pr.left) + ',' + Math.round(pr.top) + ',' + Math.round(pr.width) + 'x' + Math.round(pr.height)) : 'none');
        document.title = out;
      } catch (e) { document.title = 'ERR ' + e.message; }
    }, 3000);
  }

  if (location.search.indexOf('profile=1') >= 0) {
    setTimeout(function () { try { if (window.__PG_OPEN_PAGE__) window.__PG_OPEN_PAGE__('profile'); } catch (e) {} }, 2200);
  }

  if (location.search.indexOf('grow=1') >= 0) {
    setTimeout(function () {
      try {
        var el = document.getElementById('ask-input');
        if (!el) return;
        el.value = '这是一段很长的输入，用来检查聊天框会不会自动向上长高。'.repeat(4);
        if (window.__PG_GROW_ASK__) window.__PG_GROW_ASK__();
      } catch (e) {}
    }, 2500);
  }

  if (location.search.indexOf('preview=') >= 0) {
    setTimeout(async function () {
      try {
        var name = new URLSearchParams(location.search).get('preview');
        var r = await fetch('/api/files/list?project=' + encodeURIComponent(window.__PG_CUR_PROJECT__ ? window.__PG_CUR_PROJECT__() : ''), { credentials: 'same-origin' }).then(function (x) { return x.json(); });
        var f = (r.files || []).find(function (x) { return x.name === name; });
        if (f && window.__PG_LINK__) window.__PG_LINK__.openFileById(f);
      } catch (e) { document.title = 'ERR ' + e.message; }
    }, 2800);
  }

  if (location.search.indexOf('link=1') >= 0) {
    setTimeout(async function () {
      try {
        var t = Array.prototype.find.call(document.querySelectorAll('.rtabs .rt'), function (x) { return x.dataset.rt === 'files'; });
        if (t) t.click();
        await new Promise(function (r) { setTimeout(r, 900); });
        if (window.__PG_LINK__) window.__PG_LINK__.onCardClick('tb3');
      } catch (e) { document.title = 'ERR ' + e.message; }
    }, 2600);
  }

  if (location.search.indexOf('openpick=1') >= 0) {
    setTimeout(function () {
      try { if (window.__PG_LINK__) window.__PG_LINK__.openNodeFiles('tb3'); } catch (e) {}
    }, 3000);
  }

  if (new URLSearchParams(location.search).get('sel')) {
    setTimeout(function () {
      try {
        var id = new URLSearchParams(location.search).get('sel');
        if (window.__PG_LINK__) window.__PG_LINK__.onCardClick(id);
      } catch (e) {}
    }, 2600);
  }

  if (location.search.indexOf('simdrop=1') >= 0) {
    setTimeout(async function () {
      try {
        var dt = new DataTransfer();
        dt.items.add(new File(['模拟拖拽内容'], '模拟拖拽.md', { type: 'text/markdown' }));
        window.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true }));
        window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, clientX: 700, clientY: 400 }));
        await new Promise(function (r) { setTimeout(r, 2500); });
        var j = await fetch('/api/pending', { credentials: 'same-origin' }).then(function (x) { return x.json(); });
        document.title = 'SIM pending=' + (j.items ? j.items.length : 'err') + ' first=' + (j.items && j.items[0] ? (j.items[0].name + ':' + j.items[0].status) : 'none');
      } catch (e) { document.title = 'SIMERR ' + e.message; }
    }, 2600);
  }

  if (location.search.indexOf('dropover=1') >= 0) {
    setTimeout(function () {
      var ov = document.getElementById('pg-drop-overlay');
      if (ov) ov.classList.add('on');
      var chip = document.createElement('div');
      chip.className = 'pg-fly';
      chip.textContent = '架构评审记录.md';
      chip.style.left = (window.innerWidth / 2) + 'px';
      chip.style.top = (window.innerHeight / 2 + 120) + 'px';
      document.body.appendChild(chip);
    }, 2600);
  }

  if (location.search.indexOf('ctx=1') >= 0) {
    setTimeout(function () {
      try {
        var t = Array.prototype.find.call(document.querySelectorAll('.rtabs .rt'), function (x) { return x.dataset.rt === 'files'; });
        if (t) t.click();
        setTimeout(function () {
          var row = document.querySelector('.fb-row[data-file]');
          if (row) {
            var r = row.getBoundingClientRect();
            row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left + 120, clientY: r.bottom }));
          }
        }, 1200);
      } catch (e) {}
    }, 2400);
  }

  if (location.search.indexOf('pending=1') >= 0) {
    setTimeout(function () {
      try {
        if (window.__PG_OPEN_PAGE__) window.__PG_OPEN_PAGE__('pending');
      } catch (e) {}
    }, 2400);
  }

  if (location.search.indexOf('files=1') >= 0) {
    setTimeout(function () {
      try {
        var t = Array.prototype.find.call(document.querySelectorAll('.rtabs .rt'), function (x) { return x.dataset.rt === 'files'; });
        if (t) t.click();
      } catch (e) {}
    }, 2600);
  }

  if (location.search.indexOf('lod=1') >= 0) {
    setTimeout(function () {
      try {
        const kv = Number(new URLSearchParams(location.search).get('k') || 0.45);
        if (window.__PG_LOD_DEMO__) window.__PG_LOD_DEMO__(kv);
      } catch (e) {}
    }, 3600);
  }

  if (location.search.indexOf('zoom=') >= 0) {
    const zv = Number(new URLSearchParams(location.search).get('zoom') || 1);
    setTimeout(function () {
      try {
        if (window.__PG_SETZOOM__) window.__PG_SETZOOM__(zv);
      } catch (e) {}
    }, 4200);
  }

  if (location.search.indexOf('exportmenu=1') >= 0) {
    setTimeout(function () {
      try { var b = document.getElementById('rail-export'); if (b) b.click(); } catch (e) {}
    }, 2400);
  }

  if (location.search.indexOf('tab=detail') >= 0) {
    setTimeout(function () {
      try {
        var t = Array.prototype.find.call(document.querySelectorAll('.rtabs .rt'), function (x) { return x.textContent.indexOf('节点详情') >= 0; });
        if (t) t.click();
      } catch (e) {}
    }, 2400);
  }

  if (location.search.indexOf('railoff=1') >= 0) {
    setTimeout(function () { try { document.body.classList.add('pg-rail-off'); } catch (e) {} }, 2400);
  }

  if (location.search.indexOf('sheet=1') >= 0) {
    setTimeout(function () {
      try { document.body.classList.add('pg-sheet'); } catch (e) {}
      try { if (!document.getElementById('pg-sheet-mask')) { var m = document.createElement('div'); m.id = 'pg-sheet-mask'; document.body.appendChild(m); } } catch (e) {}
    }, 2400);
  }

  if (location.search.indexOf('hist=1') >= 0) {
    const hid = new URLSearchParams(location.search).get('hist') || location.search.split('hist=')[1];
    setTimeout(function () {
      try {
        var b = document.getElementById('pg-e-open');
        if (b) b.click();
        setTimeout(function () {
          var h = document.querySelector('.pg-hist-h');
          if (h) h.click();
        }, 700);
      } catch (e) {}
    }, 2400);
  }

  if (location.search.indexOf('auditdiff=1') >= 0) {
    setTimeout(function () {
      try {
        var b = document.getElementById('rail-audit');
        if (b) b.click();
        setTimeout(function () {
          var btn = Array.prototype.find.call(document.querySelectorAll('.audit-row button'), function (x) { return x.textContent === '看改动'; });
          if (btn) btn.click();
        }, 1400);
      } catch (e) {}
    }, 2400);
  }

  if (location.search.indexOf('audd=1') >= 0) {
    setTimeout(function () {
      try { var b = document.getElementById('rail-audit'); if (b) b.click(); } catch (e) {}
      setTimeout(function () { try { var btn = document.querySelector('.audit-row .audit-op'); if (btn) btn.click(); } catch (e) {} }, 1200);
    }, 2400);
  }
  if (location.search.indexOf('audit=1') >= 0) {
    setTimeout(function () { try { var b = document.getElementById('rail-audit'); if (b) b.click(); } catch (e) {} }, 2400);
  }

  if (location.search.indexOf('tabmore=1') >= 0) {
    setTimeout(function () {
      try {
        var tab = document.querySelector('#tabs .tab');
        if (tab) {
          var more = tab.querySelector('.tab-more');
          if (more) { more.style.opacity = '1'; more.click(); }
        }
      } catch (e) {}
    }, 2400);
  }

  if (location.search.indexOf('chatdemo=1') >= 0) {
    setTimeout(function () {
      try {
        var pid = window.__PG_CUR_PROJECT__ ? window.__PG_CUR_PROJECT__() : 'p_tourbox';
        var html = '<div class="ask-a">这条路线<strong>已被放弃</strong>，原因是改为让另一台设备读 NEO 再做对外模拟。'
          + '<div class="ask-cites"><span class="cite">TourBox-协议抓取.md · 第 273–290 字</span></div></div>';
        localStorage.setItem('pg.chat.' + pid, JSON.stringify([{ q: '为什么放弃 PCB 这条路线？', html: html, at: new Date().toISOString() }]));
        if (window.__PG_RESTORE_CHAT__) window.__PG_RESTORE_CHAT__(pid);
      } catch (e) {}
    }, 2600);
  }

  if (location.search.indexOf('errdemo=1') >= 0) {
    setTimeout(function () { try { if (window.__PG_ERR_DEMO__) window.__PG_ERR_DEMO__(); } catch (e) {} }, 2600);
  }

  if (location.search.indexOf('waitdemo=1') >= 0) {
    setTimeout(function () { try { if (window.__PG_WAIT_DEMO__) window.__PG_WAIT_DEMO__(); } catch (e) {} }, 2600);
  }

  if (location.search.indexOf('askdemo=1') >= 0) {
    setTimeout(function () { try { if (window.__PG_DEMO_ASK__) window.__PG_DEMO_ASK__(); } catch (e) {} }, 2600);
  }

  if (location.search.indexOf('menu=') >= 0) {
    const mid = new URLSearchParams(location.search).get('menu');
    setTimeout(function () {
      try { if (window.__PG_CTX__) window.__PG_CTX__(mid); } catch (e) {}
    }, 3200);
  }

  if (location.search.indexOf('focus=1') >= 0) {
    setTimeout(function () {
      try {
        var el = document.getElementById('q') || document.querySelector('.rail-search input');
        if (el) el.focus();
      } catch (e) {}
    }, 2000);
  }

  if (location.search.indexOf('settings=1') >= 0) {
    setTimeout(function () { try { var b = document.getElementById('btn-set'); if (b) b.click(); } catch (e) {} }, 2200);
  }

  if (location.search.indexOf('apdlg=1') >= 0) {
    setTimeout(function () {
      try { var b = document.getElementById('rail-members'); if (b) b.click(); } catch (e) {}
      setTimeout(function () { try { window.__PG_MEMBERS_DIALOGS__.applications(); } catch (e) {} }, 1000);
    }, 2400);
  }
  if (location.search.indexOf('afdlg=1') >= 0) {
    setTimeout(function () { try { window.__PG_MEMBERS_DIALOGS__.fields(); } catch (e) {} }, 2600);
  }

  if (location.search.indexOf('userdlg=1') >= 0) {
    setTimeout(function () {
      try { var b = document.getElementById('rail-members'); if (b) b.click(); } catch (e) {}
      setTimeout(function () { try { var r = document.querySelector('.mem-row'); if (r) r.click(); } catch (e) {} }, 1100);
    }, 2400);
  }
  if (location.search.indexOf('msgt=1') >= 0) {
    setTimeout(function () {
      try { window.__PG_OPEN_PAGE__('messages'); } catch (e) {}
      setTimeout(function () { try { var r = document.querySelector('.msg-item'); if (r) r.click(); } catch (e) {} }, 900);
    }, 2400);
  }
  if (location.search.indexOf('frdlg=1') >= 0) {
    setTimeout(function () {
      try { window.__PG_OPEN_PAGE__('messages'); } catch (e) {}
      setTimeout(function () { try { var r = document.querySelector('.msg-item'); if (r) r.click(); } catch (e) {}
        setTimeout(function () { try { var b = document.getElementById('msg-friend'); if (b) b.click(); } catch (e) {} }, 900);
      }, 900);
    }, 2400);
  }
  if (location.search.indexOf('msgs=1') >= 0) {
    setTimeout(function () { try { window.__PG_OPEN_PAGE__('messages'); } catch (e) {} }, 2400);
  }
  if (location.search.indexOf('members=1') >= 0) {
    setTimeout(function () { try { var b = document.getElementById('rail-members'); if (b) b.click(); } catch (e) {} }, 2400);
  }

  if (location.search.indexOf('recentref=1') >= 0) {
    setTimeout(function () {
      try {
        var b = document.getElementById('rail-recent');
        if (b) b.click();
        setTimeout(function () {
          var btns = Array.prototype.filter.call(document.querySelectorAll('.recent-row button'), function (x) { return x.textContent === '看改动'; });
          var target = btns.find(function (b2) { return /挂载|清除/.test((b2.closest('.recent-row') || {}).textContent || ''); });
          if (target) target.click();
        }, 1500);
      } catch (e) {}
    }, 2200);
  }

  if (location.search.indexOf('recentdiff=1') >= 0) {
    setTimeout(function () {
      try {
        var b = document.getElementById('rail-recent');
        if (b) b.click();
        setTimeout(function () {
          var btn = Array.prototype.find.call(document.querySelectorAll('.recent-row button'), function (x) { return x.textContent === '看改动'; });
          if (btn) btn.click();
        }, 1500);
      } catch (e) {}
    }, 2200);
  }

  if (location.search.indexOf('camtest2=1') >= 0) {
    setTimeout(function () {
      try {
        window.__PG_CAM_SET__(200, 120, 0.7);
        var tabs = document.querySelectorAll('#tabs .tab');
        if (tabs.length < 2) { document.title = 'CAMTEST2 need tabs'; return; }
        var before = window.__PG_CAM_GET__();
        tabs[1].click();
        setTimeout(function () {
          var mid = window.__PG_CAM_GET__();
          document.querySelectorAll('#tabs .tab')[0].click();
          setTimeout(function () {
            document.title = 'CAMTEST2 before[' + before + '] mid[' + mid + '] after[' + window.__PG_CAM_GET__() + ']';
          }, 1000);
        }, 1000);
      } catch (e) { document.title = 'CAMTEST2ERR ' + e.message; }
    }, 2800);
  }

  if (location.search.indexOf('camtest=1') >= 0) {
    setTimeout(function () {
      try {
        var A = (window.__PG_PROJECTS__ ? window.__PG_PROJECTS__() : []);
        if (A.length < 2) { document.title = 'CAMTEST need 2 projects'; return; }
        window.__PG_CAM_SET__(160, 100, 0.72);
        var before = window.__PG_CAM_GET__();
        window.__PG_SWITCH__(A[1].id);
        setTimeout(function () {
          window.__PG_SWITCH__(A[0].id);
          setTimeout(function () {
            document.title = 'CAMTEST before[' + before + '] after[' + window.__PG_CAM_GET__() + ']';
          }, 900);
        }, 900);
      } catch (e) { document.title = 'CAMTESTERR ' + e.message; }
    }, 2800);
  }

  if (location.search.indexOf('setcam=1') >= 0) {
    setTimeout(function () {
      try {
        if (window.__PG_CAM_SET__) window.__PG_CAM_SET__(140, 90, 0.78);
        document.title = 'CAMSET ' + (window.__PG_CAM_GET__ ? window.__PG_CAM_GET__() : '?');
      } catch (e) { document.title = 'ERR ' + e.message; }
    }, 2600);
  }
  if (location.search.indexOf('probecam=1') >= 0) {
    setTimeout(function () {
      try { document.title = 'CAMNOW ' + (window.__PG_CAM_GET__ ? window.__PG_CAM_GET__() : '?'); } catch (e) { document.title = 'ERR ' + e.message; }
    }, 2600);
  }

  if (location.search.indexOf('searchdlg=1') >= 0) {
    setTimeout(function () {
      try { var b = document.getElementById('rail-search-open'); if (b) b.click(); } catch (e) {}
    }, 2500);
  }

  if (location.search.indexOf('footdbg=1') >= 0) {
    setTimeout(function () {
      try {
        var f = document.querySelector('.rail-foot');
        var me = document.querySelector('.rail-me');
        var r = me ? me.getBoundingClientRect() : null;
        document.title = 'FOOT kids=' + (f ? f.children.length : 'no') + ' me=' + (me ? 'yes' : 'no')
          + (r ? (' rect=' + Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height)) : '')
          + ' html=' + (f ? f.innerHTML.replace(/\s+/g, ' ').slice(0, 160) : '');
      } catch (e) { document.title = 'FOOTERR ' + e.message; }
    }, 2600);
  }

  if (location.search.indexOf('probechat=1') >= 0) {
    setTimeout(function () {
      try {
        var pick = function (sel) {
          var el = document.querySelector(sel);
          if (!el) return sel + '=none';
          var r = el.getBoundingClientRect();
          var cs = getComputedStyle(el);
          return sel + '=' + Math.round(r.top) + '..' + Math.round(r.bottom) + ' pb' + cs.paddingBottom + ' mb' + cs.marginBottom;
        };
        var rx = function (sel) { var el = document.querySelector(sel); if (!el) return sel + '=none'; var r = el.getBoundingClientRect(); return sel + ' x' + Math.round(r.left) + '..' + Math.round(r.right) + ' w' + Math.round(r.width) + ' y' + Math.round(r.top) + '..' + Math.round(r.bottom); };
        var el = document.getElementById('ask');
        var cs = el ? getComputedStyle(el) : null;
        document.title = [rx('#ask'), rx('#right'),
          'pos=' + (cs ? cs.position : '?'),
          'left=' + (cs ? cs.left : '?'),
          'ml=' + (cs ? cs.marginLeft : '?'),
          'tf=' + (cs ? cs.transform : '?'),
          'parent=' + (el && el.parentElement ? (el.parentElement.id || el.parentElement.className) : '?'),
          'rightDir=' + (function(){var r=document.getElementById('right');return r?getComputedStyle(r).flexDirection:'?';})()
        ].join(' | ');
      } catch (e) { document.title = 'ERR ' + e.message; }
    }, 2600);
  }

  if (location.search.indexOf('recent=1') >= 0) {
    setTimeout(function () { try { var b = document.getElementById('rail-recent'); if (b) b.click(); } catch (e) {} }, 2400);
  }

  if (location.search.indexOf('edit=1') >= 0) {
    setTimeout(function () { try { var b = document.getElementById('pg-e-open'); if (b) b.click(); } catch (e) {} }, 2400);
  }

  if (location.search.indexOf('menu=1') >= 0) {
    setTimeout(function () { try { var b = document.getElementById('pg-e-more'); if (b) b.click(); } catch (e) {} }, 2400);
  }

  if (location.search.indexOf('diff=1') >= 0) {
    setTimeout(function () {
      try {
        var open = document.getElementById('pg-e-open');
        if (open) open.click();               // 先展开编辑区
        setTimeout(function () {
          var t = document.getElementById('pg-e-title');
          var sm = document.getElementById('pg-e-summary');
          var btn = document.getElementById('pg-diff-btn');
          if (t) { t.value = t.value + '（改）'; t.dispatchEvent(new Event('input', { bubbles: true })); }
          if (sm) { sm.value = (sm.value || '') + ' —— 补充一句说明'; sm.dispatchEvent(new Event('input', { bubbles: true })); }
          if (btn) btn.click();
        }, 700);
      } catch (e) {}
    }, 2200);
  }

  if (location.search.indexOf('dirty=1') >= 0) {
    setTimeout(function () {
      try {
        var el = document.getElementById('pg-e-title');
        if (el) { el.value = el.value + '（改）'; el.dispatchEvent(new Event('input', { bubbles: true })); }
      } catch (e) {}
    }, 2200);
  }

  const qParam = new URLSearchParams(location.search).get('q');
  if (qParam) {
    setTimeout(function () {
      try {
        var inp = document.getElementById('rail-q');
        if (inp) inp.value = qParam;
        window.__PG_SEARCH__ && window.__PG_SEARCH__(qParam, true, location.search.indexOf('active=1') >= 0);
      } catch (e) {}
    }, 1600);
  }

  const gotoId = new URLSearchParams(location.search).get('goto');
  if (gotoId) {
    setTimeout(function () { try { window.__PG_GOTO__ && window.__PG_GOTO__(gotoId); } catch (e) {} }, 1800);
  }

  window.api.me().catch(function () {});

  const askQ = new URLSearchParams(location.search).get('ask');
  if (askQ) {
    setTimeout(function () {
      try {
        var inp = document.getElementById('ask-input');
        if (inp) { inp.value = askQ; }
        document.getElementById('btn-ask') && document.getElementById('btn-ask').click();
      } catch (e) {}
    }, 1500);
  }

  if (location.search.indexOf('sel=1') >= 0) {
    setTimeout(function () { try { window.__PG_SELECT_FIRST__ && window.__PG_SELECT_FIRST__(); } catch (e) {} }, 1200);
  }
})();
`;

/* ---------- 鉴权 ---------- */
function authOf(req) {
  const cookies = AUTH.parseCookies(req);
  return AUTH.userFromToken(db, cookies[AUTH.COOKIE]);
}

/* ---------- AI 问答：/api/ask 与 /api/ask-stream 共享逻辑，只差传输格式 ----------
   请求体：{ project, q, model, cards, structure, files, requestId }
   忽略请求体里的 history / userId（历史由服务端会话维护，用户来自 authOf(req)）。 */
async function runAsk(reqCtx) {
  const body = reqCtx && reqCtx.body || {};
  const user = reqCtx && reqCtx.user;
  const onEvent = reqCtx && typeof reqCtx.onEvent === 'function' ? reqCtx.onEvent : null;
  if (!user) return { error: '未登录', status: 401 };
  const q = String(body.q == null ? '' : body.q).trim();
  if (!q) return { error: '缺少问题', status: 400 };
  if (!body.project) return { error: '缺少 project', status: 400 };
  const r = await aiContext.ask({
    project: body.project,
    user,
    q,
    model: body.model ? String(body.model) : '',
    cards: Array.isArray(body.cards) ? body.cards : [],
    structure: Array.isArray(body.structure) ? body.structure : [],
    files: Array.isArray(body.files) ? body.files : [],
    requestId: body.requestId ? String(body.requestId) : null,
    onEvent,
  });
  if (r.ok === false) return { error: r.error, status: r.status || 502, code: r.code || null };
  return { result: r };
}

/* ---------- 检索：打分 + 命中片段 ---------- */
function snippetAround(text, q, width) {
  const t = String(text || '');
  const i = t.toLowerCase().indexOf(String(q).toLowerCase());
  if (i < 0) return '';
  const w = width || 26;
  const start = Math.max(0, i - w);
  const end = Math.min(t.length, i + q.length + w);
  return (start > 0 ? '…' : '') + t.slice(start, end).replace(/\s+/g, ' ') + (end < t.length ? '…' : '');
}

function searchNodes(q, projectId, userId, opts) {
  const needle = String(q || '').trim();
  if (!needle) return [];
  const low = needle.toLowerCase();
  const state = DB.loadState(db);
  const projectName = new Map(state.projects.map((p) => [p.id, p.name]));
  const seen = new Map();
  if (userId) {
    db.prepare('SELECT node_id, version FROM read_state WHERE user_id = ?').all(userId)
      .forEach((r) => seen.set(r.node_id, r.version));
  }
  const out = [];
  state.nodes.forEach((n) => {
    if (projectId && n.project !== projectId) return;
    const fields = [
      ['title', n.title, 12],
      ['summary', n.summary, 6],
      ['reason', n.extra && n.extra['理由'], 4],
      ['excerpt', n.source && n.source.excerpt, 3],
    ];
    let best = null;
    fields.forEach(([name, val, weight]) => {
      const v = String(val || '');
      if (!v) return;
      const idx = v.toLowerCase().indexOf(low);
      if (idx < 0) return;
      const score = weight + (idx === 0 ? 3 : 0);
      if (!best || score > best.score) best = { field: name, score, snippet: snippetAround(v, needle) };
    });
    if (!best) return;
    out.push({
      id: n.id, title: n.title, type: n.type, status: n.status,
      projectId: n.project, projectName: projectName.get(n.project) || n.project,
      field: best.field, score: best.score, snippet: best.snippet,
      updatedAt: n._updatedAt || null,
      unread: userId ? Number(n._version || 1) > Number(seen.get(n.id) || 0) : false,
    });
  });
  const onlyActive = !!(opts && opts.onlyActive);
  const list0 = onlyActive ? out.filter((x) => x.status !== 'abandoned' && x.status !== 'superseded') : out;
  list0.sort((a, b) => (b.score - a.score) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return list0.slice(0, 50);
}


/* 把旧版 resources（平铺文件）迁移到 blobs + files
   - 只做一次（resources.file_id 为空才处理）
   - 旧目录里的文件按 sha256 搬进 blobs，原文件保留不动（可回滚）
   - resources.absPath 改指向 blob，viewer / 导出继续可用 */
function migrateFilesFromResources(db) {
  let done = 0, skipped = 0, missing = 0;
  let rows = [];
  try {
    rows = db.prepare("SELECT id, project_id, json FROM resources WHERE file_id IS NULL OR file_id = ''").all();
  } catch (e) { return { done: 0, error: String(e.message || e) }; }
  if (!rows.length) return { done: 0 };

  const root = db.prepare('SELECT id, name, email FROM users WHERE is_root = 1 LIMIT 1').get();
  const pseudoUser = root ? { id: root.id, name: '历史数据（导入）' } : { id: null, name: '历史数据（导入）' };

  rows.forEach((row) => {
    let res = null;
    try { res = JSON.parse(row.json); } catch (e) { skipped++; return; }
    const abs = res.absPath;
    let sha = res.sha256 || null;
    if (!abs || !fs.existsSync(abs)) { missing++; return; }
    if (!sha) {
      try { sha = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex'); } catch (e) { missing++; return; }
    }
    const blob = FILES.blobPath(sha);
    try {
      if (!fs.existsSync(blob)) {
        fs.mkdirSync(path.dirname(blob), { recursive: true });
        fs.copyFileSync(abs, blob);           // 复制而不是移动：旧目录保持原样，随时可回滚
      }
    } catch (e) { skipped++; return; }

    const size = res.size || (function () { try { return fs.statSync(abs).size; } catch (e) { return 0; } })();
    const r = FILES.upsertFile(db, {
      projectId: row.project_id,
      path: res.relPath || res.name || path.basename(abs),
      sha256: sha, size, mime: FILES.mimeOf(res.name || abs),
      user: pseudoUser,
    });
    if (r.error) { skipped++; return; }
    // 归属标成历史数据
    db.prepare('UPDATE files SET owner_id = ?, owner_name = ? WHERE id = ?').run(root ? root.id : null, '历史数据（导入）', r.file.id);
    db.prepare('UPDATE resources SET file_id = ? WHERE id = ?').run(r.file.id, row.id);
    // 旧记录指向 blob，viewer 与导出继续可读
    res.absPath = blob;
    res.fileId = r.file.id;
    db.prepare('UPDATE resources SET json = ? WHERE id = ?').run(JSON.stringify(res), row.id);
    done++;
  });
  if (done || skipped || missing) {
    console.log('  文件迁移：完成 ' + done + ' 个，跳过 ' + skipped + '，找不到源文件 ' + missing + '（旧目录保留未删）');
  }
  return { done, skipped, missing };
}

/* 待处理库：AI 归类 + 自动长卡 */

const PENDING_TYPES = ['decision', 'plan', 'retro', 'doc', 'data', 'code', 'output'];

function pendingPrompt(db, row) {
  const st = DB.loadState(db);
  const projects = st.projects.map((x) => ({ id: x.id, name: x.name }));
  const sample = st.nodes.slice(0, 12).map((n) => ({ project: n.project, type: n.type, title: n.title }));
  return [
    '把下面这个文件归档到某个项目，并判断它在时间轴里属于哪种卡片。',
    '',
    '可选项目：' + JSON.stringify(projects),
    '可选卡片类型：decision(决策) / plan(方案) / retro(复盘) / doc(资料) / data(数据) / code(代码) / output(产出)',
    '已有条目示例：' + JSON.stringify(sample),
    '',
    '文件信息：文件名=' + row.name + '，大小=' + row.size + ' 字节，类型=' + (row.mime || '未知'),
    (row.note ? ('用户备注：' + row.note) : ''),
    '',
    '只输出一个 JSON 对象，字段：',
    '{"project":"项目 id","type":"卡片类型","title":"不超过 20 字的标题","summary":"40-60 字，说明这是什么、为什么进这个项目","confidence":0-1,"reason":"一句话判断依据"}',
  ].join('\n');
}

async function analyzePending(db, row, user) {
  if (!qa.classify) return { error: '模型模块不支持分类' };
  const r = await qa.classify(pendingPrompt(db, row));
  if (r.error) {
    db.prepare("UPDATE pending_files SET status = 'error', error = ? WHERE id = ?").run(r.error.slice(0, 300), row.id);
    return { error: r.error };
  }
  let plan = null;
  const txt = String(r.text || '');
  const m = txt.match(/\{[\s\S]*\}/);
  try { plan = JSON.parse(m ? m[0] : txt); } catch (e) { plan = null; }
  if (!plan || !plan.project) {
    db.prepare("UPDATE pending_files SET status = 'error', error = ? WHERE id = ?").run('模型没有返回可用的 JSON', row.id);
    return { error: '模型没有返回可用的 JSON', raw: txt.slice(0, 300) };
  }
  // 校验项目与类型
  const st = DB.loadState(db);
  if (!st.projects.some((x) => x.id === plan.project)) {
    db.prepare("UPDATE pending_files SET status = 'error', error = ? WHERE id = ?").run('模型给的项目不存在', row.id);
    return { error: '模型给的项目不存在：' + plan.project, plan };
  }
  if (PENDING_TYPES.indexOf(plan.type) < 0) plan.type = 'doc';
  plan.title = String(plan.title || row.name).slice(0, 40);
  plan.summary = String(plan.summary || '').slice(0, 200);
  db.prepare("UPDATE pending_files SET status = 'analyzed', analysis_json = ?, project_id = ?, error = NULL WHERE id = ?")
    .run(JSON.stringify(plan), plan.project, row.id);

  // 高置信度直接落卡
  if (Number(plan.confidence || 0) >= 0.55) {
    const applied = applyPending(db, row, plan, user);
    return { ok: true, plan, autoApplied: !applied.error, applied };
  }
  return { ok: true, plan, autoApplied: false };
}

function applyPending(db, row, plan, user) {
  const st = DB.loadState(db);
  const proj = plan.project;
  if (!st.projects.some((x) => x.id === proj)) return { error: '项目不存在' };
  const today = new Date().toISOString().slice(0, 10);
  const id = 'n_' + crypto.randomBytes(6).toString('hex');
  // 挂到该项目主线最后一个非材料节点后面
  const MATS = new Set(['doc', 'data', 'code']);
  const trunk = st.nodes.filter((n) => n.project === proj && n.status !== 'deleted' && !MATS.has(n.type))
    .sort((a, b) => String(a.content_at || '').localeCompare(String(b.content_at || '')));
  const parent = trunk.length ? trunk[trunk.length - 1].id : null;
  const node = {
    id, project: proj, type: plan.type || 'doc', title: plan.title || row.name,
    summary: plan.summary || '', content_at: today, status: 'active', branch: 'main',
    parents: parent ? [parent] : [], parent, extra: {},
    source: null, resourceIds: [],
  };
  DB.upsertNode(db, node, user);
  DB.writeAudit(db, { user, action: 'node.create', projectId: proj, nodeId: id, after: node });

  // 文件 → 资源 → 挂到新卡片
  let attached = null;
  try {
    attached = attachFileToNode(db, row, id, proj, user);
  } catch (e) {
    attached = { error: String(e.message || e) };
  }

  db.prepare("UPDATE pending_files SET status = 'applied', node_id = ?, applied_at = ? WHERE id = ?")
    .run(id, new Date().toISOString(), row.id);
  return { ok: true, nodeId: id, project: proj, attached, attachError: attached && attached.error ? attached.error : null };
}

/* 把待处理文件变成一条资源并挂到节点上 */
function attachFileToNode(db, row, nodeId, projectId, user) {
  // 1) 先在项目里建一个文件条目（内容已在 blob 里，不会重复存）
  const up = FILES.upsertFile(db, {
    projectId, path: row.name, sha256: row.sha256, size: row.size,
    mime: row.mime || FILES.mimeOf(row.name), user,
  });
  if (up.error) return { error: up.error };
  const fileId = up.file.id;
  db.prepare('UPDATE pending_files SET file_id = ? WHERE id = ?').run(fileId, row.id);

  // 2) 资源行（时间轴引用依赖 resources）
  let rid = db.prepare('SELECT id FROM resources WHERE file_id = ? LIMIT 1').get(fileId);
  rid = rid && rid.id;
  if (!rid) {
    rid = 'r_' + crypto.createHash('sha1').update(fileId + projectId).digest('hex').slice(0, 12);
    const json = {
      id: rid, project: projectId, absPath: FILES.blobPath(row.sha256),
      relPath: up.file.path, name: up.file.name, ext: FILES.extOf(up.file.name),
      size: row.size, mtime: Date.now(), sha256: row.sha256,
      origin: 'pending', createdAt: Date.now(), fileId,
    };
    db.prepare('INSERT OR REPLACE INTO resources (id, project_id, json, file_id) VALUES (?, ?, ?, ?)')
      .run(rid, projectId, JSON.stringify(json), fileId);
  }

  // 3) 引用 + 节点出处
  const refId = 'rf_' + crypto.createHash('sha1').update(rid + '|' + nodeId).digest('hex').slice(0, 12);
  const ref = { id: refId, projectId, nodeId, resourceId: rid, locator: { kind: 'whole' }, excerpt: '', createdAt: Date.now() };
  db.prepare('INSERT OR REPLACE INTO refs (id, project_id, node_id, resource_id, json) VALUES (?, ?, ?, ?, ?)')
    .run(refId, projectId, nodeId, rid, JSON.stringify(ref));
  const n = DB.getNode(db, nodeId);
  if (n && (!n.source || !n.source.file)) {
    DB.upsertNode(db, Object.assign({}, n, { source: { file: up.file.name, locator: { kind: 'file' } } }), user);
  }
  return { resourceId: rid, fileId, name: up.file.name, path: up.file.path };
}
/* ---------- 导出模型（与桌面版同构） ---------- */
function buildExportModel(project, nodes, resources) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const parentOf = (n) => n.parent || (n.parents && n.parents[0]) || null;
  const MAT = new Set(['doc', 'data', 'code']);
  const kids = (id) => nodes.filter((x) => parentOf(x) === id).sort((a, b) => String(a.content_at).localeCompare(String(b.content_at)));
  const trunk = nodes.filter((n) => !MAT.has(n.type) && (n.branch || 'main') === 'main')
    .sort((a, b) => String(a.content_at).localeCompare(String(b.content_at)));
  const dates = nodes.map((n) => String(n.content_at || '').slice(0, 10)).filter(Boolean).sort();
  const TYPE = { decision: '决策', plan: '方案', retro: '复盘', doc: '资料', data: '数据', code: '代码', output: '产出' };
  const model = (n, withKids) => ({
    id: n.id, title: n.title, type: n.type, typeName: TYPE[n.type] || n.type,
    status: n.status, statusMark: n.status === 'abandoned' ? '【已放弃】' : '',
    date: String(n.content_at || '').slice(0, 10),
    summary: n.summary || '', reason: (n.extra && n.extra['理由']) || '',
    parent: parentOf(n), parentTitle: (byId.get(parentOf(n)) || {}).title || '',
    source: n.source ? { file: n.source.file, locator: n.source.locator || null, manual: !!n.source.manual } : null,
    sourceKind: (function () {
      const src = n.source || {};
      if (src.manual) return 'manual';
      if (src.file) return 'file';
      return 'none';
    })(),
    children: withKids ? kids(n.id).filter((k) => !MAT.has(k.type)).map((k) => model(k, true)) : undefined,
  });
  return {
    project: { id: project.id, name: project.name },
    generatedAt: new Date().toISOString(),
    stats: {
      total: nodes.length, trunk: trunk.length,
      materials: nodes.filter((n) => MAT.has(n.type)).length,
      abandoned: nodes.filter((n) => n.status === 'abandoned').length,
      sourceFile: nodes.filter((n) => n.source && n.source.file && !n.source.manual).length,
      sourceManual: nodes.filter((n) => n.source && n.source.manual).length,
      sourceNone: nodes.filter((n) => !n.source || !n.source.file).length,
      resourceTotal: (resources || []).length,
      resourceUsed: (function () {
        const ids = new Set(DB.listRefs(db, project.id).map((r) => r.resourceId));
        return (resources || []).filter((r) => ids.has(r.id)).length;
      })(),
      brokenRefs: (function () {
        const resById = new Map((resources || []).map((r) => [r.id, r]));
        return DB.listRefs(db, project.id).filter((r) => {
          const res = resById.get(r.resourceId);
          return !res || !res.absPath || !fs.existsSync(res.absPath);
        }).length;
      })(),
    },
    span: dates.length ? { from: dates[0], to: dates[dates.length - 1] } : null,
    overview: {
      start: trunk[0] ? { title: trunk[0].title, date: String(trunk[0].content_at).slice(0, 10), summary: trunk[0].summary || '' } : null,
      current: trunk.length ? { title: trunk[trunk.length - 1].title, date: String(trunk[trunk.length - 1].content_at).slice(0, 10), summary: trunk[trunk.length - 1].summary || '' } : null,
    },
    mainline: nodes.filter((n) => !parentOf(n) && !MAT.has(n.type)).map((n) => model(n, true)),
    abandoned: nodes.filter((n) => n.status === 'abandoned').map((n) => model(n, false)),
    materials: nodes.filter((n) => MAT.has(n.type)).map((n) => Object.assign(model(n, false), {
      file: (n.source && n.source.file) || n.title,
      hostTitle: (byId.get(parentOf(n)) || {}).title || '',
    })),
    nodes: nodes.map((n) => model(n, false)),
    resources,
  };
}

/* ---------- API ---------- */
async function handleApi(req, res, url, user) {
  const p = url.pathname;
  const need = (ok, msg) => { if (!ok) { sendJson(res, 403, { error: msg || '没有权限' }); return false; } return true; };

  /* 健康检查：不需要登录，便于启动脚本与监控探测 */
  if (p === '/api/health') {
    const st = DB.loadState(db);
    let dbSize = 0;
    try { dbSize = fs.statSync(DB.DB_FILE).size; } catch (e) {}
    const mem = process.memoryUsage();
    return sendJson(res, 200, {
      ok: true,
      version: '1.0.0',
      pid: process.pid,
      port: PORT,
      startedAt: new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString(),
      uptimeSec: Math.round(process.uptime()),
      db: { file: path.basename(DB.DB_FILE), sizeKb: Math.round(dbSize / 1024), projects: st.projects.length, nodes: st.nodes.length },
      memMb: Math.round(mem.rss / 1048576),
    });
  }

  /* 认证 */
  if (p === '/api/login' && req.method === 'POST') {
    const b = await readJson(req);
    const r = AUTH.login(db, b.account || b.email, b.password, {
      ip: (req.socket && req.socket.remoteAddress) || null,
      ua: String(req.headers['user-agent'] || '').slice(0, 200),
    });
    if (r.error) return sendJson(res, r.status ? 403 : 401, { error: r.error, status: r.status || null });
    // 首次登录：把当前所有条目标记为已读，之后才显示"新增/变更"
    const has = db.prepare('SELECT COUNT(*) AS c FROM read_state WHERE user_id = ?').get(r.user.id).c;
    if (!has) {
      db.prepare("INSERT OR IGNORE INTO read_state (user_id, node_id, version, at) SELECT ?, id, version, ? FROM nodes")
        .run(r.user.id, new Date().toISOString());
    }
    DB.writeAudit(db, { user: r.user, action: 'login' });
    return sendJson(res, 200, { user: r.user }, { 'Set-Cookie': AUTH.cookieHeader(r.token) });
  }
  if (p === '/api/logout') {
    const tok = AUTH.parseCookies(req)[AUTH.COOKIE];
    AUTH.logout(db, tok);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': AUTH.clearCookie() });
  }
  if (p === '/api/devlogin' && process.env.PG_DEV_LOGIN === '1') {
    const email = url.searchParams.get('email') || 'admin@local';
    const password = url.searchParams.get('password') || process.env.PG_ADMIN_PASSWORD || 'admin12345';
    const r = AUTH.login(db, email, password);
    if (r.error) return sendJson(res, 401, r);
    const nextUrl = url.searchParams.get('next') || '/';
    const safeNext = JSON.stringify(nextUrl);
    return send(res, 200,
      '<!DOCTYPE html><meta charset="utf-8"><title>正在跳转…</title><body>ok<script>location.replace(' + safeNext + ')</script>',
      'text/html; charset=utf-8',
      { 'Set-Cookie': AUTH.cookieHeader(r.token) });
  }

  if (p === '/api/clientlog' && req.method === 'POST' && process.env.PG_DEV_LOGIN === '1') {
    const b = await readJson(req);
    fs.appendFileSync(path.join(__dirname, 'data', 'client.log'), new Date().toISOString() + ' ' + JSON.stringify(b).slice(0, 2000) + '\n');
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/me' && req.method === 'GET') {
    if (!user) return sendJson(res, 200, { user: null, caps: [] });
    return sendJson(res, 200, {
      user: AUTH.publicUser(user),
      isRoot: PERMS.isRoot(user),
      caps: PERMS.capsOf(user),
    });
  }

  /* 公开配置：是否允许注册 */
  if (p === '/api/config/public' && req.method === 'GET') {
    return sendJson(res, 200, { registrationOpen: String(FILES.getSetting(db, 'registration_open') || '1') !== '0' });
  }

  /* 注册：公开，落库为 pending，等管理员审核 */
  if (p === '/api/register' && req.method === 'POST') {
    if (String(FILES.getSetting(db, 'registration_open') || '1') === '0') {
      return sendJson(res, 403, { error: '当前不开放注册，请联系管理员开通账号' });
    }
    const b = await readJson(req);
    const r = AUTH.register(db, {
      email: b.account || b.email, name: b.name, password: b.password, fields: b.fields || {},
      ip: (req.socket && req.socket.remoteAddress) || null,
    });
    return sendJson(res, r.error ? 400 : 200, r);
  }

  if (p === '/api/me' && req.method === 'PATCH') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    const b = await readJson(req);
    const r = AUTH.updateName(db, user.id, b.name);
    if (r.error) return sendJson(res, 400, r);
    DB.writeAudit(db, { user, action: 'user.rename', nodeId: user.id, after: { name: r.name } });
    return sendJson(res, 200, { ok: true, user: AUTH.publicUser(AUTH.userFromToken(db, AUTH.parseCookies(req)[AUTH.COOKIE]) || user) });
  }
  if (p === '/api/me/sessions' && req.method === 'GET') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    const cur = AUTH.parseCookies(req)[AUTH.COOKIE];
    const items = AUTH.listSessions(db, user.id).map((x) => Object.assign(x, { current: x.token === cur }));
    items.forEach((x) => { delete x.token; });
    return sendJson(res, 200, { items });
  }
  if (p === '/api/me/logout-others' && req.method === 'POST') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    const cur = AUTH.parseCookies(req)[AUTH.COOKIE];
    const r = AUTH.logoutOthers(db, user.id, cur);
    return sendJson(res, 200, r);
  }

  /* 自助改密 */
  if (p === '/api/me/password' && req.method === 'POST') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    const b = await readJson(req);
    const r = AUTH.changePassword(db, user.id, b.oldPassword, b.newPassword);
    return sendJson(res, r.error ? 400 : 200, r, r.ok ? { 'Set-Cookie': AUTH.clearCookie() } : undefined);
  }

  /* 公开：注册页需要的必填账号标签（不带登录） */
  if (p === '/api/account-fields' && req.method === 'GET' && url.searchParams.get('public') === '1') {
    return sendJson(res, 200, {
      fields: AUTH.listAccountFields(db).filter((f) => f.required)
        .map((f) => ({ id: f.id, label: f.label, type: f.type, options: f.options, length: f.length })),
    });
  }

  /* ================= 本地 Agent（skill）接口：只开「读 + 上传 + 回执」 ================= */
  if (p.startsWith('/api/skill/')) {
    const ctx = skillCtx(db, req);
    if (!ctx) return sendJson(res, 401, { error: '令牌无效或已过期，请重新生成' });
    const su = ctx.user;
    const scopes = String(ctx.token.scopes || '');
    const hasUpload = scopes.split(',').indexOf('upload') >= 0;

    /* 令牌信息（skill 用来确认账号） */
    if (p === '/api/skill/me' && req.method === 'GET') {
      return sendJson(res, 200, { account: su.email, name: su.name || su.email, role: su.role, scopes, agentName: ctx.token.name });
    }

    /* 仓库列表 */
    if (p === '/api/skill/repos' && req.method === 'GET') {
      const rows = db.prepare('SELECT * FROM projects ORDER BY updated_at DESC').all();
      const counts = db.prepare("SELECT project_id, COUNT(*) c FROM files WHERE deleted_at IS NULL GROUP BY project_id").all();
      const cmap = {};
      counts.forEach((x) => { cmap[x.project_id] = x.c; });
      const nodes = db.prepare("SELECT project_id, COUNT(*) c FROM nodes GROUP BY project_id").all();
      const nmap = {};
      nodes.forEach((x) => { nmap[x.project_id] = x.c; });
      return sendJson(res, 200, {
        items: rows.map((r) => ({ id: r.id, name: r.name, description: r.description || '', updatedAt: r.updated_at, files: cmap[r.id] || 0, cards: nmap[r.id] || 0 })),
      });
    }

    /* 目录树 */
    let m = /^\/api\/skill\/repos\/([^/]+)\/tree$/.exec(p);
    if (m && req.method === 'GET') {
      const proj = skillProject(db, decodeURIComponent(m[1]));
      if (!proj) return sendJson(res, 404, { error: '仓库不存在' });
      const t = FILES.tree(db, proj.id);
      const want = url.searchParams.get('path') || '';
      if (!want) return sendJson(res, 200, { project: proj, tree: t });
      const clean = want.replace(/^\/+|\/+$/g, '');
      const find = (node) => {
        if (node.type === 'dir' && node.path === clean) return node;
        if (node.children) { for (const c of node.children) { const r = find(c); if (r) return r; } }
        return null;
      };
      const node = find({ type: 'dir', path: '', children: t.children });
      if (!node) return sendJson(res, 404, { error: '路径不存在' });
      return sendJson(res, 200, { project: proj, tree: node });
    }

    /* 按路径下载 */
    m = /^\/api\/skill\/repos\/([^/]+)\/raw$/.exec(p);
    if (m && req.method === 'GET') {
      const proj = skillProject(db, decodeURIComponent(m[1]));
      if (!proj) return sendJson(res, 404, { error: '仓库不存在' });
      const p2 = skillSafeRel(url.searchParams.get('path') || '');
      if (!p2) return sendJson(res, 400, { error: '路径不合法' });
      const file = FILES.findLive(db, proj.id, p2);
      if (!file) return sendJson(res, 404, { error: '文件不存在' });
      AUTH.logAuth(db, 'skill.download', { email: su.email, userId: su.id, ip: (req.socket && req.socket.remoteAddress) || null, meta: { project: proj.id, path: p2, via: ctx.token.name } });
      return skillStreamFile(res, file, db);
    }

    /* 按 fileId 下载 */
    m = /^\/api\/skill\/repos\/([^/]+)\/files\/([^/]+)$/.exec(p);
    if (m && req.method === 'GET') {
      const proj = skillProject(db, decodeURIComponent(m[1]));
      if (!proj) return sendJson(res, 404, { error: '仓库不存在' });
      const file = FILES.getFile(db, decodeURIComponent(m[2]));
      if (!file || file.project !== proj.id) return sendJson(res, 404, { error: '文件不存在' });
      AUTH.logAuth(db, 'skill.download', { email: su.email, userId: su.id, ip: (req.socket && req.socket.remoteAddress) || null, meta: { project: proj.id, fileId: file.id, via: ctx.token.name } });
      return skillStreamFile(res, file, db);
    }

    /* 整目录/整仓库打包下载 */
    m = /^\/api\/skill\/repos\/([^/]+)\/archive$/.exec(p);
    if (m && req.method === 'GET') {
      const proj = skillProject(db, decodeURIComponent(m[1]));
      if (!proj) return sendJson(res, 404, { error: '仓库不存在' });
      const base = (url.searchParams.get('path') || '').replace(/^\/+|\/+$/g, '');
      const prefix = base ? base + '/' : '';
      const rows = db.prepare('SELECT * FROM files WHERE project_id = ? AND deleted_at IS NULL ORDER BY path').all(proj.id);
      const picked = rows.filter((r) => !base || r.path === base || r.path.startsWith(prefix));
      if (!picked.length) return sendJson(res, 404, { error: '没有可打包的文件' });
      if (picked.length > 2000) return sendJson(res, 400, { error: '文件太多，请按目录分批下载' });
      let total = 0;
      const entries = [];
      for (const r of picked) {
        const bp = FILES.blobPath(r.sha256);
        if (!fs.existsSync(bp)) continue;
        total += r.size || 0;
        if (total > 300 * 1024 * 1024) return sendJson(res, 400, { error: '打包内容超过 300MB，请按目录下载' });
        entries.push({ name: base ? r.path.slice(prefix.length) : r.path, data: fs.readFileSync(bp) });
      }
      const buf = ZIP.buildZip(entries);
      AUTH.logAuth(db, 'skill.download', { email: su.email, userId: su.id, ip: (req.socket && req.socket.remoteAddress) || null, meta: { project: proj.id, archive: base || '/', files: entries.length, via: ctx.token.name } });
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': buf.length,
        'Content-Disposition': 'attachment; filename="' + encodeURIComponent(proj.name) + '.zip"; filename*=UTF-8\'\'' + encodeURIComponent(proj.name) + '.zip',
        'Cache-Control': 'no-store',
      });
      return res.end(buf);
    }

    /* 建上传任务 */
    if (p === '/api/skill/tasks' && req.method === 'POST') {
      if (!hasUpload) return sendJson(res, 403, { error: '这个令牌只有读取权限' });
      if (!skillCanUpload(su)) return sendJson(res, 403, { error: '只读账号不能上传' });
      const b = await readJson(req);
      const mf = b && b.manifest ? b.manifest : b;
      if (!mf || mf.schema !== 'pg.upload/v1') return sendJson(res, 400, { error: 'manifest.schema 必须是 pg.upload/v1' });
      const title = String(mf.taskTitle || '').trim();
      if (!title) return sendJson(res, 400, { error: 'manifest.taskTitle 必填' });
      if (!mf.consent || mf.consent.userApproved !== true) return sendJson(res, 403, { error: '缺少用户确认（consent.userApproved）' });
      const uploader = mf.uploader && String(mf.uploader.account || '').trim().toLowerCase();
      if (!uploader || (uploader !== String(su.email || '').toLowerCase())) {
        return sendJson(res, 403, { error: 'manifest.uploader.account 与令牌账号不一致' });
      }
      const files = Array.isArray(mf.files) ? mf.files : [];
      if (!files.length) return sendJson(res, 400, { error: 'manifest.files 不能为空' });
      if (files.length > 200) return sendJson(res, 400, { error: '单次最多 200 个文件，请分批上传' });
      const seen = {};
      for (const f of files) {
        const rel = skillSafeRel(f.path);
        if (!rel) return sendJson(res, 400, { error: '文件路径不合法：' + f.path });
        if (seen[rel]) return sendJson(res, 400, { error: '文件路径重复：' + rel });
        if (!/^[a-f0-9]{64}$/i.test(String(f.sha256 || ''))) return sendJson(res, 400, { error: '文件缺少 sha256：' + rel });
        if (Number(f.size || 0) > 50 * 1024 * 1024) return sendJson(res, 400, { error: '单文件超过 50MB：' + rel });
        seen[rel] = 1;
        f.__rel = rel;
      }
      const agent = (mf.agent && mf.agent.name) ? String(mf.agent.name).slice(0, 40) : 'agent';
      const id = 'sk_' + crypto.randomBytes(8).toString('hex');
      db.prepare('INSERT INTO skill_tasks (id, user_id, agent, manifest_json, uploaded_json, status, message, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, su.id, agent, JSON.stringify(mf), '{}', 'uploading', '等待文件上传', new Date().toISOString(), new Date().toISOString());
      return sendJson(res, 200, {
        taskId: id, status: 'uploading', message: '任务已创建，请逐个上传文件后 commit',
        files: files.map((f) => ({ path: f.__rel, sha256: f.sha256, size: f.size || 0 })),
      });
    }

    /* 上传单个文件 */
    m = /^\/api\/skill\/tasks\/([^/]+)\/files$/.exec(p);
    if (m && req.method === 'POST') {
      if (!hasUpload) return sendJson(res, 403, { error: '这个令牌只有读取权限' });
      if (!skillCanUpload(su)) return sendJson(res, 403, { error: '只读账号不能上传' });
      const task = db.prepare('SELECT * FROM skill_tasks WHERE id = ? AND user_id = ?').get(decodeURIComponent(m[1]), su.id);
      if (!task) return sendJson(res, 404, { error: '任务不存在' });
      if (task.status !== 'uploading') return sendJson(res, 409, { error: '任务状态不是上传中：' + task.status });
      const rel = skillSafeRel(url.searchParams.get('path') || '');
      if (!rel) return sendJson(res, 400, { error: 'path 不合法' });
      const mf = JSON.parse(task.manifest_json);
      const wanted = (mf.files || []).find((f) => skillSafeRel(f.path) === rel);
      if (!wanted) return sendJson(res, 400, { error: '这个文件不在 manifest 里：' + rel });
      const up = await FILES.receiveTmp(req);
      if (up.error) return sendJson(res, 400, { error: up.error });
      if (!up.size) { try { fs.unlinkSync(up.tmp); } catch (e) {} return sendJson(res, 400, { error: '空文件' }); }
      if (String(up.sha256) !== String(wanted.sha256).toLowerCase()) {
        try { fs.unlinkSync(up.tmp); } catch (e) {}
        return sendJson(res, 400, { error: 'sha256 与 manifest 不一致：' + rel });
      }
      FILES.storeBlob(db, up.tmp, up.sha256, up.size, FILES.mimeOf(rel));
      const uploaded = JSON.parse(task.uploaded_json || '{}');
      uploaded[rel] = { sha256: up.sha256, size: up.size, mime: FILES.mimeOf(rel) };
      db.prepare('UPDATE skill_tasks SET uploaded_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(uploaded), new Date().toISOString(), task.id);
      return sendJson(res, 200, { ok: true, path: rel, size: up.size, uploaded: Object.keys(uploaded).length });
    }

    /* 提交任务：校验完整 → 归档到项目收件箱 */
    m = /^\/api\/skill\/tasks\/([^/]+)\/commit$/.exec(p);
    if (m && req.method === 'POST') {
      if (!hasUpload) return sendJson(res, 403, { error: '这个令牌只有读取权限' });
      if (!skillCanUpload(su)) return sendJson(res, 403, { error: '只读账号不能上传' });
      const task = db.prepare('SELECT * FROM skill_tasks WHERE id = ? AND user_id = ?').get(decodeURIComponent(m[1]), su.id);
      if (!task) return sendJson(res, 404, { error: '任务不存在' });
      if (task.status !== 'uploading') return sendJson(res, 200, { ok: true, status: task.status, message: task.message || '' });
      const mf = JSON.parse(task.manifest_json);
      const uploaded = JSON.parse(task.uploaded_json || '{}');
      const missing = (mf.files || []).filter((f) => !uploaded[skillSafeRel(f.path)]);
      if (missing.length) return sendJson(res, 400, { error: '还有 ' + missing.length + ' 个文件没上传', missing: missing.map((f) => skillSafeRel(f.path)) });

      const agentName = (mf.agent && mf.agent.name) || 'agent';
      const mode = String(mf.mode || 'upload');
      const batchTitle = (mode === 'history' ? '历史导入：' : (mode === 'sync' ? '同步：' : '')) + (mf.taskTitle || ('上传 ' + task.id));

      function findOrCreateProject(name, desc) {
        const pname = String(name || 'agent 上传').slice(0, 40);
        let hit = db.prepare('SELECT id, name FROM projects WHERE lower(name) = lower(?)').get(pname);
        if (!hit) {
          const pid = 'p_' + crypto.randomBytes(8).toString('hex');
          db.prepare('INSERT INTO projects (id, name, description, created_at, updated_at) VALUES (?,?,?,?,?)')
            .run(pid, pname, desc || ('agent 上传自动创建'), new Date().toISOString(), new Date().toISOString());
          hit = { id: pid, name: pname };
          DB.writeAudit(db, { user: su, action: 'project.create', projectId: pid, after: { name: pname, by: 'agent-upload' } });
        }
        return hit;
      }

      /* 解析文件：一次上传视为一个项目，内部目录结构原样保留 */
      const parsed = [];
      for (const f of mf.files || []) {
        const rel = skillSafeRel(f.path);
        if (!rel) continue;
        const segs = rel.split('/');
        parsed.push({ f, rel, segs, name: segs[segs.length - 1] });
      }
      const buckets = new Map();
      (function () {
        let proj = null;
        const hint = String(mf.projectHint || '').trim();
        if (hint) {
          proj = db.prepare('SELECT id, name FROM projects WHERE id = ? OR lower(name) = lower(?)').get(hint, hint);
          if (!proj) proj = db.prepare('SELECT id, name FROM projects WHERE name LIKE ? ORDER BY length(name) LIMIT 1').get('%' + hint + '%');
        }
        if (!proj) {
          /* 没指定项目：为这次上传新建一个专属项目，名字来自标题，说明来自 note/summary */
          const rawTitle = String(mf.taskTitle || '').replace(/^(上传|同步|历史导入)[：:]\s*/, '').trim();
          const autoName = (rawTitle || '本地 Agent 上传').slice(0, 40);
          const autoDesc = String(mf.instruction || mf.summary || '').slice(0, 300);
          {
            const existsById = null;
            const pid2 = 'p_' + crypto.randomBytes(8).toString('hex');
            db.prepare('INSERT INTO projects (id, name, description, created_at, updated_at) VALUES (?,?,?,?,?)')
              .run(pid2, autoName, autoDesc || ('本地 Agent 上传：' + autoName), new Date().toISOString(), new Date().toISOString());
            proj = { id: pid2, name: autoName };
          }
          DB.writeAudit(db, { user: su, action: 'skill.project_created', projectId: proj.id, after: { taskId: task.id, name: autoName } });
        }
        buckets.set('', { project: proj, entries: [] });
      })();
      const multi = false; // 兼容后续文案：上传永远只有一个项目
      for (const item of parsed) {
        const { f, rel, segs, top, name } = item;
        const bucket = buckets.get(multi ? top : '');
        if (!bucket) continue;
        const proj = bucket.project;
        const uploadedInfo = uploaded[rel] || {};
        const hasDirs = rel.indexOf('/') >= 0;
        const target = hasDirs ? rel : ('00_收件箱/' + rel);
        const r = FILES.upsertFile(db, {
          projectId: proj.id, path: target, sha256: f.sha256, size: uploadedInfo.size || f.size || 0,
          mime: uploadedInfo.mime || FILES.mimeOf(name), user: su, origin: 'skill',
          ip: (req.socket && req.socket.remoteAddress) || null,
        });
        if (!r || !r.file) { if (r && r.error) console.error('[skill.commit] upsert failed', rel, r.error); continue; }
        let targetFile = r.file;
        if (mode === 'sync') {
          const existing = db.prepare("SELECT * FROM files WHERE project_id = ? AND deleted_at IS NULL AND name = ? AND path NOT LIKE '00_收件箱/%' ORDER BY rowid LIMIT 1").get(proj.id, r.file.name);
          if (existing && existing.id !== r.file.id) {
            const upd = FILES.upsertFile(db, {
              projectId: proj.id, path: existing.path, sha256: f.sha256, size: uploadedInfo.size || f.size || 0,
              mime: uploadedInfo.mime || FILES.mimeOf(existing.name), user: su, origin: 'skill',
            });
            if (upd && upd.file) { targetFile = upd.file; FILES.softDelete(db, r.file.id, su); }
          }
        }
        bucket.entries.push({ fileId: targetFile.id, role: f.role, mtime: f.mtime || 0 });
      }

      const cards = [];
      const placements = [];
      const projectResults = [];
      for (const bucket of buckets.values()) {
        let cardCount = 0;
        let fileCount = 0;
        for (const entry of bucket.entries) {
          try {
            const ensured = AI.ensureCardForFile({ DB, db, FILES }, { fileId: entry.fileId, user: su, place: false });
            if (ensured && ensured.card) { cardCount++; cards.push(Object.assign({ projectId: bucket.project.id }, ensured.card)); }
            if (ensured && ensured.path) { placements.push({ projectId: bucket.project.id, fileId: ensured.fileId || entry.fileId, path: ensured.path }); }
            if (!ensured || !ensured.path) placements.push({ projectId: bucket.project.id, fileId: entry.fileId });
            fileCount++;
          } catch (e) { console.error('[skill.commit] card', e); }
        }
        projectResults.push({ project: bucket.project, cards: cardCount, files: fileCount });
        DB.writeAudit(db, { user: su, action: 'skill.upload', projectId: bucket.project.id, after: { taskId: task.id, agent: task.agent, files: fileCount } });
        try { PROJECTGIT.snapshot(db, FILES, bucket.project.id, 'agent 上传：' + (mf.taskTitle || task.id), su); } catch (e) {}
      }
      const firstProject = projectResults.length ? projectResults[0].project : null;
      const message = multi
        ? ('已按内容拆成 ' + projectResults.length + ' 个项目：' + projectResults.map((x) => '「' + x.project.name + '」' + x.files + ' 文件/' + x.cards + ' 卡').join('、'))
        : ('已归入「' + (firstProject ? firstProject.name : '') + '」：' + cards.length + ' 张卡片、' + placements.length + ' 个文件'
          + (mode === 'sync' ? '（同步更新）' : (mode === 'history' ? '（历史导入）' : '')));
      db.prepare('UPDATE skill_tasks SET status = ?, message = ?, project_id = ?, plan_json = ?, updated_at = ? WHERE id = ?')
        .run('done', message, firstProject ? firstProject.id : null, JSON.stringify({ projects: projectResults, cards, placements }), new Date().toISOString(), task.id);
      try {
        const notice = '🤖 本地 agent「' + agentName + '」上传了 ' + placements.length + ' 个文件，' + (multi ? ('已按内容拆成 ' + projectResults.length + ' 个项目') : ('已归入项目「' + (firstProject ? firstProject.name : '') + '」'))
          + '，生成 ' + cards.length + ' 张卡片（任务号 ' + task.id + '）。目录结构已原样保留，扁平文件在收件箱等待 AI 读内容分类。';
        /* 本地 agent 上传只写审计/回执，不再发站内消息（避免像"别人发消息"打扰） */
        DB.writeAudit(db, { user: su, action: 'skill.upload_notice', projectId: firstProject ? firstProject.id : null, after: { taskId: task.id, text: notice } });
      } catch (e) {}
      return sendJson(res, 200, {
        ok: true, status: 'done', taskId: task.id, message,
        project: firstProject,
        projects: projectResults.map((x) => ({ project: x.project, cards: x.cards, files: x.files })),
        files: placements,
      });
    }

    /* 任务状态 */
    m = /^\/api\/skill\/tasks\/([^/]+)$/.exec(p);
    if (m && req.method === 'GET') {
      const task = db.prepare('SELECT * FROM skill_tasks WHERE id = ? AND user_id = ?').get(decodeURIComponent(m[1]), su.id);
      if (!task) return sendJson(res, 404, { error: '任务不存在' });
      const uploaded = JSON.parse(task.uploaded_json || '{}');
      return sendJson(res, 200, {
        taskId: task.id, status: task.status, message: task.message || '', agent: task.agent,
        projectId: task.project_id || null,
        uploaded: Object.keys(uploaded).length,
        plan: task.plan_json ? JSON.parse(task.plan_json) : null,
        createdAt: task.created_at, updatedAt: task.updated_at,
      });
    }

    return sendJson(res, 404, { error: '未知接口: ' + p });
  }

  /* 仅开发模式：直接调用 AI 工具，便于验证（PG_DEV_LOGIN=1 时存在） */
  if (p === '/api/dev/ai-tool' && req.method === 'POST' && process.env.PG_DEV_LOGIN) {
    const b = await readJson(req);
    return sendJson(res, 200, { result: qa.runTool(String(b.name || ''), b.args || {}) });
  }

  /* 以下都需要登录 */
  if (!user && p !== '/api/clientlog') return sendJson(res, 401, { error: '未登录' });

  if (p === '/api/state') {
    const st = DB.loadState(db, user.id);
    applyProjectOrder(db, st.projects || []);
    try {
      const fc = new Map(db.prepare('SELECT project_id, COUNT(*) c FROM files WHERE deleted_at IS NULL GROUP BY project_id').all().map((r) => [r.project_id, r.c]));
      (st.projects || []).forEach((pr) => { pr.files = fc.get(pr.id) || 0; });
    } catch (e) {}
    return sendJson(res, 200, st);
  }
  if (p === '/api/projects' && req.method === 'GET') return sendJson(res, 200, DB.loadState(db).projects);

  if (p === '/api/projects/order' && req.method === 'POST') {
    if (!AUTH.can.write(user)) return sendJson(res, 403, { error: '只读账号不能排序' });
    const b = await readJson(req);
    const ids = Array.from(new Set((Array.isArray(b.ids) ? b.ids : []).map(String)));
    const live = db.prepare('SELECT id FROM projects').all().map((r) => r.id);
    const clean = ids.filter((id) => live.indexOf(id) >= 0);
    live.forEach((id) => { if (clean.indexOf(id) < 0) clean.push(id); });
    FILES.putSetting(db, 'project_order', JSON.stringify(clean));
    DB.writeAudit(db, { user, action: 'project.reorder', after: { ids: clean } });
    return sendJson(res, 200, { ok: true, ids: clean });
  }

  if (p === '/api/projects' && req.method === 'POST') {
    if (!need(AUTH.can.write(user), '只读账号不能新建项目')) return;
    const b = await readJson(req);
    const name = String(b.name || '').trim();
    if (!name) return sendJson(res, 400, { error: '项目名必填' });
    const desc = String(b.desc || '').trim().slice(0, 200);
    const id = 'p_' + name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').slice(0, 20) + '_' + crypto.randomBytes(3).toString('hex');
    db.prepare('INSERT INTO projects (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, name, desc || null, new Date().toISOString(), new Date().toISOString());
    DB.writeAudit(db, { user, action: 'project.create', projectId: id, after: { name, desc } });
    return sendJson(res, 200, { ok: true, id, name, desc });
  }

  if (p.startsWith('/api/projects/') && req.method === 'PATCH') {
    if (!need(AUTH.can.write(user), '只读账号不能改项目')) return;
    const id = decodeURIComponent(p.slice('/api/projects/'.length));
    const b = await readJson(req);
    const name = String(b.name || '').trim();
    if (!name) return sendJson(res, 400, { error: '项目名不能为空' });
    const row = db.prepare('SELECT name FROM projects WHERE id = ?').get(id);
    if (!row) return sendJson(res, 404, { error: '项目不存在' });
    db.prepare('UPDATE projects SET name = ?, updated_at = ? WHERE id = ?').run(name, new Date().toISOString(), id);
    DB.writeAudit(db, { user, action: 'project.rename', projectId: id, before: { name: row.name }, after: { name } });
    return sendJson(res, 200, { ok: true, name });
  }

  if (p.startsWith('/api/projects/') && req.method === 'DELETE') {
    if (!need(AUTH.can.admin(user), '只有管理员能删项目')) return;
    const id = decodeURIComponent(p.slice('/api/projects/'.length));
    db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    db.prepare('DELETE FROM nodes WHERE project_id = ?').run(id);
    db.prepare('DELETE FROM edges WHERE project_id = ?').run(id);
    DB.writeAudit(db, { user, action: 'project.delete', projectId: id });
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/tree') {
    const id = url.searchParams.get('project');
    const st = DB.loadState(db, user.id);
    if (!id) return sendJson(res, 200, st);
    return sendJson(res, 200, {
      project: st.projects.find((x) => x.id === id) || null,
      nodes: st.nodes.filter((n) => n.project === id),
      edges: st.edges.filter((e) => st.nodes.some((n) => n.id === e.from && n.project === id)),
    });
  }

  /* 节点写操作 */
  /* 父节点比子节点晚：允许，但提示（图上连线会往回折，容易看错） */
  function parentWarning(node) {
    const pid = node.parent || (node.parents && node.parents[0]);
    if (!pid) return null;
    const pn = DB.getNode(db, pid);
    if (!pn) return null;
    const a = String(pn.content_at || '').slice(0, 10);
    const b = String(node.content_at || '').slice(0, 10);
    if (a && b && a > b) return '父节点「' + (pn.title || pid) + '」的日期（' + a + '）晚于这条（' + b + '），图上连线会往回折';
    return null;
  }

  if (p === '/api/nodes' && req.method === 'POST') {
    if (!need(AUTH.can.write(user), '只读账号不能改')) return;
    const b = await readJson(req);
    const node = b.node || b;
    if (!node || !node.id || !node.project) return sendJson(res, 400, { error: '缺少 id 或 project' });
    const before = DB.getNode(db, node.id);
    if (before && b.version != null && Number(b.version) !== before._version) {
      return sendJson(res, 409, { error: '这条记录已被别人修改', current: before, yourVersion: Number(b.version) });
    }
    const version = DB.upsertNode(db, node, user);
    DB.writeAudit(db, { user, action: before ? 'node.update' : 'node.create', projectId: node.project, nodeId: node.id, before, after: node });
    return sendJson(res, 200, { ok: true, version, warning: parentWarning(node) });
  }

  if (p.startsWith('/api/nodes/') && req.method === 'PATCH') {
    if (!need(AUTH.can.write(user), '只读账号不能改')) return;
    const id = decodeURIComponent(p.slice('/api/nodes/'.length));
    const b = await readJson(req);
    const before = DB.getNode(db, id);
    if (!before) return sendJson(res, 404, { error: '记录不存在' });
    if (b.version != null && Number(b.version) !== before._version) {
      return sendJson(res, 409, { error: '这条记录已被别人修改', current: before, yourVersion: Number(b.version) });
    }
    const patch = b.patch || {};
    const after = Object.assign({}, before, patch);
    delete after._version; delete after._project;
    const version = DB.upsertNode(db, after, user);
    DB.writeAudit(db, { user, action: 'node.update', projectId: after.project, nodeId: id, before, after });
    return sendJson(res, 200, { ok: true, version, node: after, warning: parentWarning(after) });
  }

  if (p.startsWith('/api/nodes/') && req.method === 'DELETE') {
    if (!need(AUTH.can.write(user), '只读账号不能删')) return;
    const id = decodeURIComponent(p.slice('/api/nodes/'.length));
    const before = DB.getNode(db, id);
    if (!before) return sendJson(res, 404, { error: '记录不存在' });
    if (!PERMS.canDeleteOwn(user, before._createdBy)) {
      return sendJson(res, 403, { error: '这条是「' + (before._createdByName || '别人') + '」建的，只有管理员能删' });
    }
    DB.deleteNode(db, id);
    DB.writeAudit(db, { user, action: 'node.delete', projectId: before.project, nodeId: id, before });
    return sendJson(res, 200, { ok: true });
  }

  /* 审计 */
  if (p === '/api/rollback/preview') {
    const row = DB.getAudit(db, Number(url.searchParams.get('auditId')));
    if (!row) return sendJson(res, 404, { error: '找不到这条历史记录' });
    if (!row.before_json) return sendJson(res, 400, { error: '这条历史没有可回滚的内容' });
    const cur = DB.getNode(db, row.node_id);
    if (!cur) return sendJson(res, 404, { error: '条目已不存在' });
    let before;
    try { before = JSON.parse(row.before_json); } catch (e) { return sendJson(res, 400, { error: '历史内容已损坏' }); }
    const FIELDS = [
      ['title', '标题'], ['type', '类型'], ['status', '状态'],
      ['summary', '简介'], ['parent', '父节点'], ['content_at', '日期'],
    ];
    const fmt = (k, v) => {
      if (v == null || v === '') return '（空）';
      if (k === 'parent') {
        const n = DB.getNode(db, String(v));
        return n ? n.title : String(v);
      }
      return String(v).replace(/\s+/g, ' ').slice(0, 80);
    };
    const diffs = [];
    FIELDS.forEach(([k, label]) => {
      const a = cur[k] == null ? '' : cur[k];
      const b = before[k] == null ? '' : before[k];
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        diffs.push({ field: k, label, now: fmt(k, a), target: fmt(k, b) });
      }
    });
    return sendJson(res, 200, {
      ok: true, nodeId: row.node_id, title: cur.title,
      when: String(row.at || '').replace('T', ' ').slice(0, 16),
      user: row.user_name || '-', action: row.action, diffs,
    });
  }

  if (p === '/api/rollback' && req.method === 'POST') {
    if (!need(AUTH.can.write(user), '只读账号不能回滚')) return;
    const b = await readJson(req);
    const row = DB.getAudit(db, Number(b.auditId));
    if (!row) return sendJson(res, 404, { error: '找不到这条历史记录' });
    if (!row.before_json) return sendJson(res, 400, { error: '这条历史没有可回滚的内容（例如新建或删除）' });
    let before;
    try { before = JSON.parse(row.before_json); } catch (e) { return sendJson(res, 400, { error: '历史内容已损坏' }); }
    const cur = DB.getNode(db, row.node_id);
    if (!cur) return sendJson(res, 404, { error: '条目已不存在，无法回滚' });
    const restored = Object.assign({}, before);
    delete restored._version; delete restored._project;
    const version = DB.upsertNode(db, restored, user);
    DB.writeAudit(db, { user, action: 'node.rollback', projectId: restored.project, nodeId: restored.id, before: cur, after: restored });
    return sendJson(res, 200, { ok: true, version, node: restored });
  }

  if (p === '/api/read' && req.method === 'POST') {
    const b = await readJson(req);
    const ids = Array.isArray(b.nodes) ? b.nodes : (b.nodeId ? [b.nodeId] : []);
    ids.forEach((id) => {
      const n = DB.getNode(db, id);
      if (n) DB.markRead(db, user.id, id, n._version);
    });
    return sendJson(res, 200, { ok: true, marked: ids.length });
  }

  if (p === '/api/unread') {
    const pid = url.searchParams.get('project');
    return sendJson(res, 200, { count: DB.unreadCount(db, user.id, pid) });
  }

  if (p === '/api/inbox') {
    const pid = url.searchParams.get('project') || null;
    const st = DB.loadState(db, user.id);
    const refs = DB.listRefs(db, pid);
    const byNode = new Map();
    refs.forEach((r) => {
      if (!byNode.has(r.nodeId)) byNode.set(r.nodeId, []);
      byNode.get(r.nodeId).push(r);
    });
    const resById = new Map(DB.listResources(db, pid).map((r) => [r.id, r]));

    const buckets = { noSource: [], brokenSource: [], noSummary: [] };
    st.nodes.filter((n) => !pid || n.project === pid).forEach((n) => {
      const rs = byNode.get(n.id) || [];
      const hasFile = !!(n.source && n.source.file);
      if (!hasFile && !rs.length) {
        buckets.noSource.push({ id: n.id, title: n.title, project: n.project, date: n.content_at });
      }
      const broken = rs.filter((r) => {
        const res = resById.get(r.resourceId);
        return !res || !res.absPath || !fs.existsSync(res.absPath);
      });
      if (broken.length) {
        buckets.brokenSource.push({ id: n.id, title: n.title, project: n.project, lost: broken.length });
      }
      if (!String(n.summary || '').trim()) {
        buckets.noSummary.push({ id: n.id, title: n.title, project: n.project });
      }
    });

    return sendJson(res, 200, {
      ok: true,
      counts: {
        noSource: buckets.noSource.length,
        brokenSource: buckets.brokenSource.length,
        noSummary: buckets.noSummary.length,
        total: buckets.noSource.length + buckets.brokenSource.length + buckets.noSummary.length,
      },
      buckets,
    });
  }

  if (/^\/api\/audit\/[^/]+\/undo$/.test(p) && req.method === 'POST') {
    if (!need(AUTH.can.write(user), '只读账号不能撤销')) return;
    const aid = Number(decodeURIComponent(p.split('/')[3]));
    const row = DB.getAudit(db, aid);
    if (!row) return sendJson(res, 404, { error: '记录不存在' });
    const isAdminUser0 = AUTH.can.admin(user);
    if (!isAdminUser0 && row.user_id !== user.id) return sendJson(res, 403, { error: '只能撤销自己的改动' });
    const parse = (s0) => { try { return s0 ? JSON.parse(s0) : null; } catch (e) { return null; } };
    const before = parse(row.before_json);
    const after = parse(row.after_json);
    try {
      if (row.action === 'node.create') {
        if (!after || !after.id) return sendJson(res, 400, { error: '这条记录无法撤销' });
        DB.deleteNode(db, after.id);
      } else if (row.action === 'node.update' || row.action === 'node.delete') {
        if (!before || !before.id || !before.project) return sendJson(res, 400, { error: '这条记录无法撤销' });
        DB.upsertNode(db, before, user);
      } else if (row.action === 'file.upload') {
        if (!after || !after.path) return sendJson(res, 400, { error: '这条记录无法撤销' });
        const f = FILES.findLive(db, row.project_id, after.path);
        if (!f) return sendJson(res, 400, { error: '文件已经不存在' });
        FILES.softDelete(db, f.id, user, clientIp);
        cleanupCardsForFile(db, FILES, f.id, user);
      } else if (row.action === 'file.delete') {
        if (!after || !after.path) return sendJson(res, 400, { error: '这条记录无法撤销' });
        const f = db.prepare('SELECT * FROM files WHERE project_id = ? AND path = ? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 1').get(row.project_id, after.path);
        if (!f) return sendJson(res, 400, { error: '回收站里已经找不到这个文件' });
        FILES.restore(db, f.id, user);
      } else if (row.action === 'ref.attach') {
        if (!after || !after.id) return sendJson(res, 400, { error: '这条记录无法撤销' });
        db.prepare('DELETE FROM refs WHERE id = ?').run(after.id);
      } else {
        return sendJson(res, 400, { error: '这类操作暂不支持撤销' });
      }
    } catch (e) { return sendJson(res, 400, { error: String(e.message || e) }); }
    let undoTarget = '';
    try {
      const parse0 = (x) => { try { return x ? JSON.parse(x) : null; } catch (e) { return null; } };
      const o = parse0(row.after_json) || parse0(row.before_json) || {};
      undoTarget = String(o.title || o.path || o.name || (o.node && o.node.title) || '');
    } catch (e) {}
    DB.writeAudit(db, { user, action: 'undo', projectId: row.project_id, nodeId: row.node_id, after: { undoOf: aid, original: row.action, target: undoTarget } });
    try { gitSnapshot(row.project_id, '撤销：' + row.action, user); } catch (e) {}
    return sendJson(res, 200, { ok: true, undoOf: aid });
  }
  if (p === '/api/audit') {
    const pid = url.searchParams.get('project');
    const nid = url.searchParams.get('node');
    const scope = url.searchParams.get('scope') || '';
    let items = DB.listAudit(db, pid, 500);
    if (nid) items = items.filter((x) => x.node_id === nid);
    if (scope === 'system') {
      // 操作记录只放“非项目内”的动作：项目增删、成员、模型、备份、登录等
      items = items.filter((x) => !x.project_id || /^(login|logout|token\.|config\.|user\.|admin\.|project\.)/.test(x.action));
    }
    return sendJson(res, 200, { items });
  }

  /* 用户管理 */
  /* ---------- 账号信息标签（0 号维护字段定义，成员填自己的值） ---------- */
  if (p === '/api/account-fields' && req.method === 'GET') {
    const pub = url.searchParams.get('public') === '1';
    if (pub) {
      return sendJson(res, 200, {
        fields: AUTH.listAccountFields(db).filter((f) => f.required)
          .map((f) => ({ id: f.id, label: f.label, type: f.type, options: f.options, length: f.length })),
      });
    }
    if (!user) return sendJson(res, 401, { error: '未登录' });
    return sendJson(res, 200, {
      fields: AUTH.listAccountFields(db),
      isRoot: PERMS.isRoot(user),
    });
  }
  if (p === '/api/account-fields' && req.method === 'POST') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    if (!PERMS.isRoot(user)) return sendJson(res, 403, { error: '只有 0 号管理员能管理账号标签' });
    const b = await readJson(req);
    const r = AUTH.createAccountField(db, b);
    if (r.error) return sendJson(res, 400, r);
    DB.writeAudit(db, { user, action: 'account_field.create', after: r.field });
    return sendJson(res, 200, r);
  }
  if (/^\/api\/account-fields\/[^/]+$/.test(p) && req.method === 'PATCH') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    if (!PERMS.isRoot(user)) return sendJson(res, 403, { error: '只有 0 号管理员能管理账号标签' });
    const id = decodeURIComponent(p.split('/')[3]);
    const b = await readJson(req);
    const r = AUTH.updateAccountField(db, id, b);
    if (r.error) return sendJson(res, 400, r);
    return sendJson(res, 200, r);
  }
  if (/^\/api\/account-fields\/[^/]+$/.test(p) && req.method === 'DELETE') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    if (!PERMS.isRoot(user)) return sendJson(res, 403, { error: '只有 0 号管理员能管理账号标签' });
    const id = decodeURIComponent(p.split('/')[3]);
    AUTH.deleteAccountField(db, id);
    return sendJson(res, 200, { ok: true });
  }
  /* ---------- 站内消息 ---------- */
  if (p === '/api/messages/threads' && req.method === 'GET') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    return sendJson(res, 200, { items: AUTH.listThreads(db, user.id), unread: AUTH.unreadMessageCount(db, user.id) });
  }
  if (p === '/api/chat/upload' && req.method === 'POST') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    const name = decodeURIComponent(String(req.headers['x-file-name'] || url.searchParams.get('name') || 'file'));
    const up = await FILES.receiveTmp(req);
    if (up.error) return sendJson(res, 400, { error: up.error });
    if (!up.size) { try { fs.unlinkSync(up.tmp); } catch (e) {} return sendJson(res, 400, { error: '空文件' }); }
    FILES.storeBlob(db, up.tmp, up.sha256, up.size, FILES.mimeOf(name));
    const id = 'ca_' + crypto.randomBytes(8).toString('hex');
    db.prepare('INSERT INTO chat_attachments (id, owner_id, name, mime, size, sha256, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, user.id, name, FILES.mimeOf(name), up.size, up.sha256, new Date().toISOString());
    return sendJson(res, 200, { ok: true, id, name, mime: FILES.mimeOf(name), size: up.size });
  }
  if (/^\/api\/chat\/attachments\/[^/]+\/raw$/.test(p) && req.method === 'GET') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    const id = decodeURIComponent(p.split('/')[4]);
    const row = db.prepare('SELECT * FROM chat_attachments WHERE id = ?').get(id);
    if (!row) return sendJson(res, 404, { error: '附件不存在' });
    const bp = FILES.blobPath(row.sha256);
    if (!fs.existsSync(bp)) return sendJson(res, 404, { error: '附件内容丢失' });
    res.writeHead(200, {
      'Content-Type': row.mime || 'application/octet-stream',
      'Content-Length': fs.statSync(bp).size,
      'Content-Disposition': 'inline; filename*=UTF-8\'\'' + encodeURIComponent(row.name),
      'Cache-Control': 'private, max-age=86400',
    });
    return fs.createReadStream(bp).pipe(res);
  }
  if (p === '/api/messages/unread' && req.method === 'GET') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    return sendJson(res, 200, { unread: AUTH.unreadMessageCount(db, user.id) });
  }
  if (p === '/api/messages' && req.method === 'GET') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    const otherId = url.searchParams.get('with') || '';
    if (!otherId) return sendJson(res, 400, { error: '缺少 with' });
    AUTH.markMessagesRead(db, user.id, otherId);
    const other = db.prepare('SELECT id,name,email,role,is_root FROM users WHERE id = ?').get(otherId);
    return sendJson(res, 200, { with: other ? AUTH.publicUser(other) : { id: otherId, name: '（已删除）' }, items: AUTH.listMessages(db, user.id, otherId) });
  }
  if (p === '/api/messages' && req.method === 'POST') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    const b = await readJson(req);
    const r = AUTH.sendMessage(db, user, b.to, b.body, b.attachments);
    if (r.error) return sendJson(res, 400, r);
    DB.writeAudit(db, { user, action: 'message.send', nodeId: null, after: { to: b.to } });
    return sendJson(res, 200, r);
  }

  /* ---------- 本地 Agent 访问令牌（网页内管理） ---------- */
  if (p === '/api/tokens' && req.method === 'GET') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    return sendJson(res, 200, { items: AUTH.listApiTokens(db, user.id), canUpload: user.role === 'admin' || user.role === 'editor' });
  }
  if (p === '/api/tokens' && req.method === 'POST') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    const b = await readJson(req);
    const days = Math.max(0, Math.min(3650, Number(b.days || 0)));
    const r = AUTH.createApiToken(db, user, { name: b.name, days });
    if (r.error) return sendJson(res, 400, r);
    AUTH.logAuth(db, 'token.create', { email: user.email, userId: user.id, meta: { name: r.name, scopes: r.scopes, expiresAt: r.expiresAt } });
    return sendJson(res, 200, r);
  }
  if (/^\/api\/tokens\/[^/]+$/.test(p) && req.method === 'DELETE') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    const id = decodeURIComponent(p.split('/')[3]);
    const r = AUTH.revokeApiToken(db, user.id, id);
    if (r.error) return sendJson(res, 400, r);
    return sendJson(res, 200, r);
  }
  if (p === '/api/me/fields' && req.method === 'GET') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    return sendJson(res, 200, {
      fields: AUTH.listAccountFields(db),
      values: AUTH.getUserFieldValues(db, user.id),
      isRoot: PERMS.isRoot(user),
    });
  }
  if (p === '/api/me/fields' && req.method === 'PATCH') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    const b = await readJson(req);
    const r = AUTH.setUserFieldValues(db, user.id, b.values || {});
    if (r.error) return sendJson(res, 400, r);
    return sendJson(res, 200, { ok: true, values: AUTH.getUserFieldValues(db, user.id) });
  }
  if (/^\/api\/users\/[^/]+\/fields$/.test(p)) {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    const target = decodeURIComponent(p.split('/')[3]);
    const isAdminUser = PERMS.isRoot(user) || user.role === 'admin';
    if (!isAdminUser && target !== user.id) return sendJson(res, 403, { error: '只能看自己的账号信息' });
    if (req.method === 'PATCH') {
      if (!isAdminUser) return sendJson(res, 403, { error: '只有管理员能改别人的账号信息' });
      const b = await readJson(req);
      const r = AUTH.setUserFieldValues(db, target, b.values || {});
      if (r.error) return sendJson(res, 400, r);
      return sendJson(res, 200, { ok: true, values: AUTH.getUserFieldValues(db, target) });
    }
    return sendJson(res, 200, {
      fields: AUTH.listAccountFields(db),
      values: AUTH.getUserFieldValues(db, target),
    });
  }

  if (p === '/api/users/pending' && req.method === 'GET') {
    if (!PERMS.can(user, 'member.approve')) return sendJson(res, 403, { error: '只有管理员能看待审核' });
    return sendJson(res, 200, { users: AUTH.listPending(db) });
  }
  if (p.startsWith('/api/users/') && req.method === 'POST') {
    const m = p.match(/^\/api\/users\/([^/]+)\/(approve|reject|password|status|root)$/);
    if (!m) return sendJson(res, 404, { error: '没有这个操作' });
    const id = decodeURIComponent(m[1]);
    const act = m[2];
    const b = await readJson(req);

    if (act === 'approve' || act === 'reject') {
      if (!PERMS.can(user, 'member.approve')) return sendJson(res, 403, { error: '只有管理员能审核注册' });
      const r = act === 'approve'
        ? AUTH.approve(db, id, b.role || 'viewer', user)
        : AUTH.reject(db, id, b.reason, user);
      if (r.error) return sendJson(res, 400, r);
      DB.writeAudit(db, { user, action: act === 'approve' ? 'user.approve' : 'user.reject', nodeId: id, after: { role: b.role, reason: b.reason } });
      return sendJson(res, 200, r);
    }
    if (act === 'password') {
      if (!PERMS.can(user, 'member.manage')) return sendJson(res, 403, { error: '只有管理员能重置密码' });
      const r = AUTH.resetPassword(db, id, user);
      if (r.error) return sendJson(res, 400, r);
      DB.writeAudit(db, { user, action: 'user.resetpw', nodeId: id });
      return sendJson(res, 200, r);
    }
    if (act === 'status') {
      if (!PERMS.can(user, 'member.manage')) return sendJson(res, 403, { error: '只有管理员能停用账号' });
      const r = AUTH.setStatus(db, id, b.status, user);
      if (r.error) return sendJson(res, 400, r);
      DB.writeAudit(db, { user, action: 'user.status', nodeId: id, after: { status: b.status } });
      return sendJson(res, 200, r);
    }
    if (act === 'root') {
      if (!PERMS.isRoot(user)) return sendJson(res, 403, { error: '只有 0 号账户能转交' });
      const r = AUTH.transferRoot(db, id, user);
      if (r.error) return sendJson(res, 400, r);
      DB.writeAudit(db, { user, action: 'root.transfer', nodeId: id });
      return sendJson(res, 200, r);
    }
  }

  if (p === '/api/users' && req.method === 'GET') {
    if (!need(AUTH.can.admin(user), '只有管理员能看成员')) return;
    const users = AUTH.listUsers(db).map((u) => {
      const row = db.prepare('SELECT MAX(created_at) AS t FROM sessions WHERE user_id = ?').get(u.id);
      return Object.assign({}, u, { last_login: row && row.t ? row.t : null });
    });
    return sendJson(res, 200, { users });
  }
  if (p === '/api/users' && req.method === 'POST') {
    if (!need(AUTH.can.admin(user), '只有管理员能加人')) return;
    const b = await readJson(req);
    const r = AUTH.createUser(db, b);
    if (r.error) return sendJson(res, 400, r);
    DB.writeAudit(db, { user, action: 'user.create', after: r.user });
    return sendJson(res, 200, r);
  }
  if (p.startsWith('/api/users/') && req.method === 'PATCH') {
    if (!need(AUTH.can.admin(user), '只有管理员能改成员信息')) return;
    const id = decodeURIComponent(p.slice('/api/users/'.length));
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    if (!target) return sendJson(res, 404, { error: '用户不存在' });
    const isRootActor = PERMS.isRoot(user);
    if (Number(target.is_root) === 1 && !isRootActor) return sendJson(res, 403, { error: '不能修改 0 号账户' });
    if (Number(target.is_root) !== 1 && target.role === 'admin' && !isRootActor) {
      return sendJson(res, 403, { error: '只有 0 号账户能修改管理员资料' });
    }
    const b = await readJson(req);
    if (b.name != null) {
      const rn = AUTH.updateName(db, id, b.name);
      if (rn.error) return sendJson(res, 400, rn);
      DB.writeAudit(db, { user, action: 'user.rename', nodeId: id, after: { name: rn.name } });
    }
    if (b.role != null) {
      const rr = AUTH.setRole(db, id, b.role, user);
      if (rr.error) return sendJson(res, 400, rr);
      DB.writeAudit(db, { user, action: 'user.role', nodeId: id, after: { role: b.role } });
    }
    return sendJson(res, 200, { ok: true });
  }
  if (p.startsWith('/api/users/') && req.method === 'DELETE') {
    if (!need(AUTH.can.admin(user), '只有管理员能删人')) return;
    const id = decodeURIComponent(p.slice('/api/users/'.length));
    const r = AUTH.removeUser(db, id, user);
    if (r.error) return sendJson(res, 400, r);
    DB.writeAudit(db, { user, action: 'user.delete', nodeId: id });
    return sendJson(res, 200, r);
  }

  /* ---------- 待处理库：上传 → AI 归类 → 自动长成卡片 ---------- */
  if (p === '/api/pending/upload' && req.method === 'POST') {
    if (!PERMS.can(user, 'file.upload')) return sendJson(res, 403, { error: '只读账号不能上传' });
    const guard = FILES.diskGuard();
    if (!guard.ok) return sendJson(res, 507, { error: guard.error });
    const name = decodeURIComponent(String(req.headers['x-file-name'] || url.searchParams.get('name') || ''));
    let rel = '';
    try { rel = decodeURIComponent(String(req.headers['x-file-path'] || '')); } catch (e) { rel = ''; }
    const storedPath = (rel || name).replace(/^\/+/, '').slice(0, 400);
    if (!name) return sendJson(res, 400, { error: '缺少文件名' });
    const up = await FILES.receiveTmp(req);
    if (up.error) return sendJson(res, 400, { error: up.error });
    if (!up.size) { try { fs.unlinkSync(up.tmp); } catch (e) {} return sendJson(res, 400, { error: '空文件' }); }
    FILES.storeBlob(db, up.tmp, up.sha256, up.size, FILES.mimeOf(name));
    const id = 'pf_' + crypto.randomBytes(8).toString('hex');
    db.prepare(`INSERT INTO pending_files (id, at, name, size, mime, sha256, status, uploader_id, uploader_name)
                VALUES (?, ?, ?, ?, ?, ?, 'new', ?, ?)`)
      .run(id, new Date().toISOString(), storedPath, up.size, FILES.mimeOf(name), up.sha256, user.id, user.name || user.email);
    FILES.logEvent(db, { user, action: 'pending.upload', fileId: null, size: up.size, meta: { name } });
    return sendJson(res, 200, { ok: true, id, name, size: up.size, status: 'new' });
  }

  if (p === '/api/pending' && req.method === 'GET') {
    if (!PERMS.can(user, 'file.upload')) return sendJson(res, 403, { error: '没有权限' });
    const rows = db.prepare('SELECT * FROM pending_files ORDER BY at DESC LIMIT 100').all();
    return sendJson(res, 200, {
      items: rows.map((r) => ({
        id: r.id, at: r.at, name: r.name, size: r.size, mime: r.mime, status: r.status,
        uploader: r.uploader_name, error: r.error, nodeId: r.node_id, project: r.project_id, note: r.note || '',
        analysis: r.analysis_json ? JSON.parse(r.analysis_json) : null,
      })),
    });
  }

  if (/^\/api\/pending\/[^/]+$/.test(p) && req.method === 'PATCH') {
    if (!PERMS.can(user, 'file.upload')) return sendJson(res, 403, { error: '没有权限' });
    const id = decodeURIComponent(p.split('/')[3]);
    const b = await readJson(req);
    db.prepare('UPDATE pending_files SET note = ? WHERE id = ?').run(String(b.note || '').slice(0, 300), id);
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/pending/batch' && req.method === 'POST') {
    if (!PERMS.can(user, 'file.upload')) return sendJson(res, 403, { error: '没有权限' });
    const b = await readJson(req);
    const ids = Array.isArray(b.ids) ? b.ids.slice(0, 200) : [];
    if (!ids.length) return sendJson(res, 400, { error: '没有选中文件' });
    if (b.note) {
      const up = db.prepare('UPDATE pending_files SET note = ? WHERE id = ?');
      ids.forEach((id) => up.run(String(b.note).slice(0, 300), id));
    }
    let ok = 0, fail = 0, results = [];
    for (const id of ids) {
      const row = db.prepare('SELECT * FROM pending_files WHERE id = ?').get(id);
      if (!row) { fail++; continue; }
      if (b.op === 'delete') { db.prepare('DELETE FROM pending_files WHERE id = ?').run(id); ok++; continue; }
      if (b.op === 'analyze') {
        const r = await analyzePending(db, row, user);
        if (r.error) fail++; else ok++;
        results.push({ id, plan: r.plan || null, error: r.error || null });
        continue;
      }
      if (b.op === 'set') {
        let plan = row.analysis_json ? JSON.parse(row.analysis_json) : {};
        if (b.project) plan.project = String(b.project);
        if (b.type) plan.type = String(b.type);
        if (b.note) plan.summary = String(b.note).slice(0, 200);
        plan.manual = true;
        db.prepare("UPDATE pending_files SET analysis_json = ?, project_id = ?, status = CASE WHEN status='new' THEN 'analyzed' ELSE status END WHERE id = ?")
          .run(JSON.stringify(plan), plan.project || null, id);
        ok++;
        continue;
      }
      if (b.op === 'apply') {
        let plan = row.analysis_json ? JSON.parse(row.analysis_json) : null;
        if (b.project) {
          plan = Object.assign({}, plan || {}, {
            project: String(b.project), type: String(b.type || (plan && plan.type) || 'doc'),
            title: String((plan && plan.title) || row.name.split('/').pop()).slice(0, 40),
            summary: String((plan && plan.summary) || row.note || '').slice(0, 200), manual: true,
          });
        }
        if (!plan) { fail++; continue; }
        const r = applyPending(db, row, plan, user);
        if (r.error) fail++; else ok++;
        continue;
      }
      fail++;
    }
    return sendJson(res, 200, { ok: true, done: ok, failed: fail, results });
  }

  if (/^\/api\/pending\/[^/]+$/.test(p) && req.method === 'DELETE') {
    if (!PERMS.can(user, 'file.upload')) return sendJson(res, 403, { error: '没有权限' });
    const id = decodeURIComponent(p.split('/')[3]);
    db.prepare('DELETE FROM pending_files WHERE id = ?').run(id);
    return sendJson(res, 200, { ok: true });
  }

  if (/^\/api\/pending\/[^/]+\/analyze$/.test(p) && req.method === 'POST') {
    if (!PERMS.can(user, 'file.upload')) return sendJson(res, 403, { error: '没有权限' });
    const id = decodeURIComponent(p.split('/')[3]);
    const row = db.prepare('SELECT * FROM pending_files WHERE id = ?').get(id);
    if (!row) return sendJson(res, 404, { error: '待处理文件不存在' });
    const result = await analyzePending(db, row, user);
    return sendJson(res, result.error ? 400 : 200, result);
  }

  if (/^\/api\/pending\/[^/]+\/apply$/.test(p) && req.method === 'POST') {
    if (!PERMS.can(user, 'file.upload')) return sendJson(res, 403, { error: '没有权限' });
    const id = decodeURIComponent(p.split('/')[3]);
    const row = db.prepare('SELECT * FROM pending_files WHERE id = ?').get(id);
    if (!row) return sendJson(res, 404, { error: '待处理文件不存在' });
    const body = await readJson(req);
    let plan = row.analysis_json ? JSON.parse(row.analysis_json) : null;
    // 允许人工指定（模型没配置/判断不对时）
    if (body && body.project) {
      plan = Object.assign({}, plan || {}, {
        project: String(body.project), type: String(body.type || (plan && plan.type) || 'doc'),
        title: String(body.title || (plan && plan.title) || row.name).slice(0, 40),
        summary: String(body.summary || (plan && plan.summary) || '').slice(0, 200),
        manual: true,
      });
      db.prepare("UPDATE pending_files SET analysis_json = ?, project_id = ? WHERE id = ?")
        .run(JSON.stringify(plan), plan.project, row.id);
    }
    if (!plan) return sendJson(res, 400, { error: '还没有分析结果，请先选项目和卡片类型' });
    const applied = applyPending(db, row, plan, user);
    return sendJson(res, applied.error ? 400 : 200, applied);
  }

  /* ---------- 文件系统（服务端统一管理） ---------- */
  const isAdminUser = PERMS.isRoot(user) || user.role === 'admin';
  const isOwner = (f) => !!f && !!f.ownerId && f.ownerId === user.id;
  const canTouchFile = (f) => isAdminUser || isOwner(f);
  const clientIp = (req.socket && req.socket.remoteAddress) || null;

  /* 节点 ↔ 文件 的双向查询（单选高亮、双击打开都用它） */
  if (/^\/api\/nodes\/[^/]+\/files$/.test(p) && req.method === 'GET') {
    if (!PERMS.can(user, 'file.download')) return sendJson(res, 403, { error: '没有权限' });
    const nodeId = decodeURIComponent(p.split('/')[3]);
    const rows = db.prepare(`
      SELECT DISTINCT f.id, f.name, f.path, f.size, f.mime, f.sha256, f.updated_at, f.owner_name, f.kind, f.url
      FROM refs r JOIN resources s ON s.id = r.resource_id JOIN files f ON f.id = s.file_id
      WHERE r.node_id = ? AND f.deleted_at IS NULL`).all(nodeId);
    return sendJson(res, 200, {
      files: rows.map((r) => ({
        id: r.id, name: r.name, path: r.path, size: r.size, mime: r.mime, sha256: r.sha256,
        updatedAt: r.updated_at, ownerName: r.owner_name, kind: r.kind || 'file', url: r.url || null,
      })),
    });
  }

  if (/^\/api\/files\/[^/]+\/nodes$/.test(p) && req.method === 'GET') {
    const fileId = decodeURIComponent(p.split('/')[3]);
    const rows = db.prepare(`
      SELECT DISTINCT r.node_id AS id
      FROM refs r JOIN resources s ON s.id = r.resource_id
      WHERE s.file_id = ?`).all(fileId);
    const byId = new Map(DB.loadState(db).nodes.map((n) => [n.id, n]));
    return sendJson(res, 200, {
      nodes: rows.map((r) => byId.get(r.id)).filter(Boolean).map((n) => ({ id: n.id, title: n.title, project: n.project })),
    });
  }

  if (/^\/api\/projects\/[^/]+\/git\/log$/.test(p) && req.method === 'GET') {
    if (!PERMS.can(user, 'file.download')) return sendJson(res, 403, { error: '没有权限' });
    const pid = decodeURIComponent(p.split('/')[3]);
    return sendJson(res, 200, { items: PROJECTGIT.log(db, pid, Number(url.searchParams.get('limit') || 100)) });
  }
  if (/^\/api\/projects\/[^/]+\/git\/restore$/.test(p) && req.method === 'POST') {
    if (!need(PERMS.can(user, 'file.move'), '没有权限回退版本')) return;
    const pid = decodeURIComponent(p.split('/')[3]);
    const b = await readJson(req);
    const r = PROJECTGIT.restore(db, FILES, pid, String(b.hash || ''), user);
    if (r.error) return sendJson(res, 400, r);
    DB.writeAudit(db, { user, action: 'project.git.restore', projectId: pid, after: { hash: r.hash, added: r.added, updated: r.updated, removed: r.removed } });
    return sendJson(res, 200, r);
  }
  if (/^\/api\/projects\/[^/]+\/structure$/.test(p) && req.method === 'GET') {
    if (!PERMS.can(user, 'file.download')) return sendJson(res, 403, { error: '没有权限' });
    const pid = decodeURIComponent(p.split('/')[3]);
    const force = url.searchParams.get('force') === '1';
    const r = STRUCTURE.get(db, pid, { force });
    if (r && r.error) return sendJson(res, 400, r);
    return sendJson(res, 200, r);
  }
  if (/^\/api\/files\/[^/]+\/text$/.test(p) && req.method === 'GET') {
    if (!AUTH.can(user, 'file.download')) return sendJson(res, 403, { error: '没有权限' });
    const fid = decodeURIComponent(p.split('/')[3]);
    const f = FILES.getFile(db, fid);
    if (!f || f.deleted_at) return sendJson(res, 404, { error: '文件不存在' });
    if (user.role !== 'admin' && !user.is_root) {
      const proj = db.prepare('SELECT id FROM projects WHERE id = ?').get(f.project_id);
      if (!proj) return sendJson(res, 403, { error: '没有权限' });
    }
    try {
      const r = OFFICE.extract(FILES.blobPath(f.sha256), f.name);
      if (r && r.error) return sendJson(res, 400, r);
      return sendJson(res, 200, r);
    } catch (e) { return sendJson(res, 500, { error: String(e.message || e) }); }
  }
  if (p === '/api/files/tree') {
    const pid = String(url.searchParams.get('project') || '');
    if (!PERMS.can(user, 'file.download')) return sendJson(res, 403, { error: '没有查看文件的权限' });
    return sendJson(res, 200, FILES.tree(db, pid));
  }

  if (p === '/api/files/list') {
    if (!PERMS.can(user, 'file.download')) return sendJson(res, 403, { error: '没有查看文件的权限' });
    const pid = String(url.searchParams.get('project') || '');
    const dir = String(url.searchParams.get('dir') || '');
    const d = FILES.listFlat(db, pid, dir);
    return sendJson(res, 200, {
      dir: d.dir,
      dirs: d.dirs,
      files: d.files.map((f) => Object.assign(f, { refs: FILES.refCount(db, f.id), canDelete: canTouchFile(f) })),
      retention: Number(FILES.getSetting(db, 'trash_retention_days') || 30),
      disk: FILES.diskFreeBytes(),
    });
  }

  if (p === '/api/files/upload' && req.method === 'POST') {
    if (!PERMS.can(user, 'file.upload')) return sendJson(res, 403, { error: '只读账号不能上传' });
    const pid = String(url.searchParams.get('project') || '');
    let target = url.searchParams.get('path') || url.searchParams.get('name') || '';
    if (!target) target = decodeURIComponent(String(req.headers['x-file-name'] || ''));
    if (!pid) return sendJson(res, 400, { error: '缺少 project' });
    if (!target) return sendJson(res, 400, { error: '缺少文件名' });
    const guard = FILES.diskGuard();
    if (!guard.ok) return sendJson(res, 507, { error: guard.error });
    const up = await FILES.receiveTmp(req);
    if (up.error) return sendJson(res, 400, { error: up.error });
    if (!up.size) { try { fs.unlinkSync(up.tmp); } catch (e) {} return sendJson(res, 400, { error: '空文件' }); }
    const existed = FILES.hasBlob(up.sha256);
    FILES.storeBlob(db, up.tmp, up.sha256, up.size, FILES.mimeOf(target));
    const r = FILES.upsertFile(db, {
      projectId: pid, path: target, sha256: up.sha256, size: up.size,
      mime: FILES.mimeOf(target), user, ip: clientIp,
    });
    if (r.error) return sendJson(res, 400, r);
    DB.writeAudit(db, { user, action: 'file.upload', projectId: pid, nodeId: null, after: { path: r.file.path, size: up.size } });
    // 约束：文件夹里的每个文件都必须能通过卡片找到；同批上传共用一张卡
    let cardId = null;
    try {
      const batchId = String(req.headers['x-batch-id'] || '').trim();
      // 带批次的上传先只落文件，等客户端 finalize-batch 统一做逻辑分组后建卡
      if (batchId) {
        return sendJson(res, 200, { ok: true, file: r.file, dedup: existed, version: r.version, unchanged: !!r.unchanged, pendingBatch: batchId, cardId: null });
      }
      if (!cardId) {
        const linked = db.prepare('SELECT 1 FROM resources WHERE file_id = ? LIMIT 1').get(r.file.id);
        if (!linked) {
          const ensured = AI.ensureCardForFile({ DB, db, FILES }, {
            fileId: r.file.id, place: false, title: r.file.name, summary: '上传文件：' + r.file.path, user,
          });
          if (ensured && ensured.card) cardId = ensured.card.id;
        }
      }
    } catch (e) {}
    try { gitSnapshot(pid, '上传 ' + r.file.path, user); } catch (e) {}
    return sendJson(res, 200, { ok: true, file: r.file, dedup: existed, version: r.version, unchanged: !!r.unchanged, cardId });
  }

  if (p === '/api/files/finalize-batch' && req.method === 'POST') {
    if (!need(AUTH.can.write(user), '只读账号不能整理文件')) return;
    const b = await readJson(req);
    const pid = String(b.project || '');
    if (!pid) return sendJson(res, 400, { error: '缺少 project' });
    const entries = Array.isArray(b.files) ? b.files.slice(0, 200) : [];
    if (!entries.length) return sendJson(res, 400, { error: '没有文件' });
    let r = { cards: [], placements: [] };
    try {
      r = TREE.createCardsForFiles({ DB, db, FILES, AI }, {
        projectId: pid, batchId: String(b.batchId || ''), files: entries, user,
      });
    } catch (e) { console.error('[finalize-batch]', e); }
    if (!r.cards || !r.cards.length) {
      // 兜底：至少保证每个文件有卡（同批一张）
      const bc = ensureBatchCard(db, pid, String(b.batchId || ('auto_' + Date.now())), user, String(b.title || ''));
      (entries || []).forEach((e) => {
        const f = FILES.getFile(db, e.fileId);
        if (bc && f) AI.attachFileToCard({ DB, db, FILES }, { nodeId: bc.id, fileId: f.id, user });
      });
      r = { cards: bc ? [{ id: bc.id, title: (bc.node && bc.node.title) || '上传', files: entries.length }] : [], placements: [] };
    }
    DB.writeAudit(db, { user, action: 'files.finalize_batch', projectId: pid, after: { cards: r.cards.length, files: entries.length } });
    try { gitSnapshot(pid, '整理上传文件：' + r.cards.length + ' 张卡', user); } catch (e) {}
    return sendJson(res, 200, { ok: true, cards: r.cards, placements: r.placements, groups: r.groups });
  }
  if (p === '/api/files/batch-card' && req.method === 'POST') {
    if (!need(AUTH.can.write(user), '只读账号不能建卡')) return;
    const b = await readJson(req);
    const ids = Array.isArray(b.ids) ? b.ids.slice(0, 200) : [];
    if (!ids.length) return sendJson(res, 400, { error: '没有选中文件' });
    const done = [];
    for (const id of ids) {
      const f = FILES.getFile(db, id);
      if (!f || f.deletedAt) continue;
      const ensured = AI.ensureCardForFile({ DB, db, FILES }, { fileId: id, place: false, user });
      if (ensured && ensured.card) done.push({ fileId: id, cardId: ensured.card.id, title: ensured.card.title });
    }
    DB.writeAudit(db, { user, action: 'files.batch_card', projectId: (FILES.getFile(db, ids[0]) || {}).project, after: { count: done.length } });
    return sendJson(res, 200, { ok: true, created: done.length, items: done });
  }
  if (p === '/api/files/auto-upload' && req.method === 'POST') {
    if (!PERMS.can(user, 'file.upload')) return sendJson(res, 403, { error: '只读账号不能上传' });
    const pid = String(url.searchParams.get('project') || '');
    const name = decodeURIComponent(String(req.headers['x-file-name'] || url.searchParams.get('name') || 'file'));
    if (!pid) return sendJson(res, 400, { error: '缺少 project' });
    const up = await FILES.receiveTmp(req);
    if (up.error) return sendJson(res, 400, { error: up.error });
    if (!up.size) { try { fs.unlinkSync(up.tmp); } catch (e) {} return sendJson(res, 400, { error: '空文件' }); }
    FILES.storeBlob(db, up.tmp, up.sha256, up.size, FILES.mimeOf(name));
    const r = FILES.upsertFile(db, { projectId: pid, path: '00_收件箱/' + name, sha256: up.sha256, size: up.size, mime: FILES.mimeOf(name), user, ip: clientIp, origin: 'drop' });
    if (r.error) return sendJson(res, 400, r);
    // 拖入的文件一律先放收件箱，由后台 AI 慢慢读内容再分类
    try { FILES.createFolder(db, pid, '00_收件箱', user); } catch (e) {}
    const decision = { folder: '00_收件箱', reason: '先放收件箱，等待 AI 分类' };
    const batchId = String(req.headers['x-batch-id'] || '').trim();
    let ensured = null;
    if (batchId) ensured = AI.ensureCardForFile({ DB, db, FILES }, { fileId: r.file.id, user, place: false });
    else ensured = AI.ensureCardForFile({ DB, db, FILES }, { fileId: r.file.id, user, place: false });
    if (batchId) return sendJson(res, 200, { ok: true, file: r.file.id, path: (ensured && ensured.path) || r.file.path, folder: decision.folder, reason: decision.reason, cardId: null, pendingBatch: batchId });
    DB.writeAudit(db, { user, action: (decision.folder === '00_收件箱' ? 'file.drop_ai_pending' : 'file.drop_ai'), projectId: pid, after: { path: (ensured && ensured.path) || r.file.path, folder: decision.folder, reason: decision.reason } });
    if (decision.folder === '00_收件箱') {
      try {
        const card = (ensured && ensured.card) || null;
        if (card && card.id) db.prepare("UPDATE nodes SET extra = json_set(COALESCE(extra,'{}'), '$.pendingClassify', 1) WHERE id = ?").run(card.id);
      } catch (e) {}
    }
    try { gitSnapshot(pid, '拖入文件 ' + name, user); } catch (e) {}
    return sendJson(res, 200, { ok: true, file: (ensured && ensured.fileId) ? ensured.fileId : r.file.id, path: (ensured && ensured.path) || r.file.path, folder: decision.folder, reason: decision.reason, cardId: (ensured && ensured.card && ensured.card.id) || null });
  }
  /* 聊天附件 → 项目文件（从聊天拖到文件夹） */
  if (p === '/api/files/from-chat' && req.method === 'POST') {
    if (!PERMS.can(user, 'file.upload')) return sendJson(res, 403, { error: '只读账号不能上传' });
    const b = await readJson(req);
    const att = db.prepare('SELECT * FROM chat_attachments WHERE id = ?').get(String(b.attachId || ''));
    if (!att) return sendJson(res, 404, { error: '附件不存在' });
    const pid = String(b.project || '');
    const target = String(b.path || att.name);
    const r = FILES.upsertFile(db, { projectId: pid, path: target, sha256: att.sha256, size: att.size, mime: att.mime, user, ip: clientIp, origin: 'chat' });
    if (r.error) return sendJson(res, 400, r);
    const ensured = AI.ensureCardForFile({ DB, db, FILES }, { fileId: r.file.id, place: !!b.auto, title: att.name, user });
    try { gitSnapshot(pid, '聊天附件入库 ' + target, user); } catch (e) {}
    return sendJson(res, 200, { ok: true, fileId: r.file.id, path: r.file.path, cardId: (ensured && ensured.card && ensured.card.id) || null });
  }
  if (p === '/api/files/link' && req.method === 'POST') {
    if (!PERMS.can(user, 'file.upload')) return sendJson(res, 403, { error: '只读账号不能添加链接' });
    const b = await readJson(req);
    const pid = String(b.project || '');
    if (!pid) return sendJson(res, 400, { error: '缺少 project' });
    const url = String(b.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return sendJson(res, 400, { error: '链接必须以 http(s):// 开头' });
    const name = String(b.name || url).slice(0, 120);
    let nodeId = b.nodeId || null;
    let cardId = null;
    if (!nodeId) {
      const created = AI.createCard({ DB, db, FILES }, {
        project: pid, type: b.type || 'output', title: String(b.title || name),
        summary: String(b.summary || url), user,
      });
      if (created.error) return sendJson(res, 400, created);
      cardId = created.node.id;
      nodeId = cardId;
    }
    const result = AI.ensureCardForLink({ DB, db, FILES }, {
      project: pid, name, url, title: String(b.title || name), summary: String(b.summary || url),
      parent: nodeId && !cardId ? null : (b.parent || null), user,
    });
    if (result.error) return sendJson(res, 400, result);
    if (cardId) {
      // 已有卡片时把链接挂到该卡片
      const att = AI.attachFileToCard({ DB, db, FILES }, { nodeId: cardId, fileId: result.fileId, user });
      if (att.error) return sendJson(res, 400, att);
      DB.writeAudit(db, { user, action: 'file.link', projectId: pid, nodeId: cardId, after: { url, path: result.path } });
      try { gitSnapshot(pid, '添加链接 ' + result.path, user); } catch (e) {}
      return sendJson(res, 200, { ok: true, file: result.fileId, path: result.path, cardId, url });
    }
    DB.writeAudit(db, { user, action: 'file.link', projectId: pid, nodeId: result.card.id, after: { url, path: result.path } });
    try { gitSnapshot(pid, '添加链接 ' + result.path, user); } catch (e) {}
    return sendJson(res, 200, { ok: true, file: result.fileId, path: result.path, cardId: result.card.id, url });
  }

  if (p === '/api/files/reuse' && req.method === 'POST') {
    if (!PERMS.can(user, 'file.reuse')) return sendJson(res, 403, { error: '没有引用文件的权限' });
    const b = await readJson(req);
    const src = FILES.getFile(db, b.fileId);
    if (!src || src.deletedAt) return sendJson(res, 404, { error: '源文件不存在' });
    const target = String(b.path || src.name);
    const r = FILES.upsertFile(db, {
      projectId: String(b.project || ''), path: target, sha256: src.sha256, size: src.size, mime: src.mime,
      user, ip: clientIp, origin: { project: src.project, fileId: src.id },
    });
    if (r.error) return sendJson(res, 400, r);
    FILES.logEvent(db, { user, action: 'reuse', projectId: b.project, fileId: r.file.id, pathAfter: r.file.path, meta: { from: src.project, fromFile: src.id } });
    return sendJson(res, 200, { ok: true, file: r.file });
  }

  if (/^\/api\/files\/[^/]+$/.test(p) && req.method === 'GET') {
    const id = decodeURIComponent(p.slice('/api/files/'.length));
    const f = FILES.getFile(db, id);
    if (!f) return sendJson(res, 404, { error: '文件不存在' });
    if (!PERMS.can(user, 'file.download')) return sendJson(res, 403, { error: '没有权限' });
    return sendJson(res, 200, {
      file: Object.assign(f, { refs: FILES.refCount(db, id), canDelete: canTouchFile(f) }),
      versions: FILES.listVersions(db, id),
      events: FILES.listEvents(db, id, 50),
    });
  }

  if (/^\/api\/files\/[^/]+\/raw$/.test(p) && req.method === 'GET') {
    if (!PERMS.can(user, 'file.download')) return sendJson(res, 403, { error: '没有权限' });
    const id = decodeURIComponent(p.split('/')[3]);
    const f = FILES.getFile(db, id);
    if (!f) return sendJson(res, 404, { error: '文件不存在' });
    if ((f.kind || 'file') === 'link') {
      res.writeHead(302, { Location: String(f.url || '') });
      return res.end();
    }
    const bp = FILES.blobPath(f.sha256);
    if (!fs.existsSync(bp)) return sendJson(res, 404, { error: '内容已丢失，请从备份恢复' });
    const total = fs.statSync(bp).size;
    let mime = f.mime || FILES.mimeOf(f.name);
    if (/^(text\/|application\/(json|xml|javascript))/.test(mime) && !/charset/i.test(mime)) mime += '; charset=utf-8';
    const range = req.headers.range;
    const dl = url.searchParams.get('download') === '1';
    const disp = dl ? ("attachment; filename*=UTF-8''" + encodeURIComponent(f.name)) : 'inline';
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range) || [];
      let start = m[1] ? parseInt(m[1], 10) : 0;
      let end = m[2] ? parseInt(m[2], 10) : total - 1;
      if (isNaN(start) || start < 0) start = 0;
      if (isNaN(end) || end >= total) end = total - 1;
      if (start > end) return sendJson(res, 416, { error: '范围不合法' });
      res.writeHead(206, {
        'Content-Type': mime, 'Content-Length': end - start + 1,
        'Content-Range': 'bytes ' + start + '-' + end + '/' + total,
        'Accept-Ranges': 'bytes', 'Content-Disposition': disp, 'Cache-Control': 'no-store',
      });
      fs.createReadStream(bp, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, {
      'Content-Type': mime, 'Content-Length': total, 'Accept-Ranges': 'bytes',
      'Content-Disposition': disp, 'Cache-Control': 'no-store',
    });
    fs.createReadStream(bp).pipe(res);
    return;
  }

  if (/^\/api\/files\/[^/]+\/restore$/.test(p) && req.method === 'POST') {
    const id = decodeURIComponent(p.split('/')[3]);
    const f = FILES.getFile(db, id);
    if (!f) return sendJson(res, 404, { error: '文件不存在' });
    if (!canTouchFile(f)) return sendJson(res, 403, { error: '这是「' + (f.ownerName || '别人') + '」上传的，只有本人或管理员能恢复' });
    if (!(isAdminUser || PERMS.can(user, 'file.restore.own'))) return sendJson(res, 403, { error: '只读账号不能恢复文件' });
    const r = FILES.restore(db, id, user, clientIp);
    if (r.error) return sendJson(res, 400, r);
    DB.writeAudit(db, { user, action: 'file.restore', projectId: f.project, after: { path: f.path } });
    return sendJson(res, 200, r);
  }

  if (/^\/api\/files\/[^/]+$/.test(p) && req.method === 'PATCH') {
    const id = decodeURIComponent(p.slice('/api/files/'.length));
    const f = FILES.getFile(db, id);
    if (!f || f.deletedAt) return sendJson(res, 404, { error: '文件不存在' });
    if (!canTouchFile(f)) return sendJson(res, 403, { error: '这是「' + (f.ownerName || '别人') + '」上传的，只有本人或管理员能改' });
    if (!(isAdminUser || (f.path !== undefined && PERMS.can(user, 'file.rename')))) return sendJson(res, 403, { error: '没有权限' });
    const b = await readJson(req);
    if (!b.path) return sendJson(res, 400, { error: '缺少新路径' });
    const r = FILES.moveFile(db, id, b.path, user);
    if (r.error) return sendJson(res, 400, r);
    try { gitSnapshot(f.project, '重命名/移动 ' + b.path, user); } catch (e) {}
    return sendJson(res, 200, r);
  }

  if (/^\/api\/files\/[^/]+$/.test(p) && req.method === 'DELETE') {
    const id = decodeURIComponent(p.slice('/api/files/'.length));
    const f = FILES.getFile(db, id);
    if (!f) return sendJson(res, 404, { error: '文件不存在' });
    if (url.searchParams.get('purge') === '1') {
      if (!PERMS.can(user, 'file.purge')) return sendJson(res, 403, { error: '只有管理员能彻底删除' });
      const r = FILES.purge(db, id, user);
      cleanupCardsForFile(db, FILES, id, user);
      DB.writeAudit(db, { user, action: 'file.purge', projectId: f.project, after: { path: f.path } });
      try { gitSnapshot(f.project, '彻底删除 ' + f.path, user); } catch (e) {}
      return sendJson(res, 200, r);
    }
    if (!canTouchFile(f)) return sendJson(res, 403, { error: '这是「' + (f.ownerName || '别人') + '」上传的，只有本人或管理员能删' });
    if (!(isAdminUser || PERMS.can(user, 'file.delete.own'))) return sendJson(res, 403, { error: '只读账号不能删文件' });
    const r = FILES.softDelete(db, id, user, clientIp);
    if (r.error) return sendJson(res, 400, r);
    // 先按“文件已删除”清掉只关联它的自动卡片，再移除资源与引用（列表/AI 都不能再看到）
    cleanupCardsForFile(db, FILES, id, user);
    try {
      db.prepare('DELETE FROM refs WHERE resource_id IN (SELECT id FROM resources WHERE file_id = ?)').run(id);
      db.prepare('DELETE FROM resources WHERE file_id = ?').run(id);
    } catch (e) {}
    DB.writeAudit(db, { user, action: 'file.delete', projectId: f.project, after: { path: f.path } });
    try { gitSnapshot(f.project, '删除 ' + f.path, user); } catch (e) {}
    return sendJson(res, 200, r);
  }

  if (p === '/api/folders' && req.method === 'POST') {
    if (!PERMS.can(user, 'file.upload')) return sendJson(res, 403, { error: '没有权限' });
    const b = await readJson(req);
    const r = FILES.createFolder(db, String(b.project || ''), b.path, user);
    if (r.error) return sendJson(res, 400, r);
    return sendJson(res, 200, r);
  }
  if (p === '/api/folders' && req.method === 'PATCH') {
    if (!PERMS.can(user, 'file.move')) return sendJson(res, 403, { error: '没有权限' });
    const b = await readJson(req);
    const r = FILES.moveFolder(db, String(b.project || ''), b.from, b.to, user);
    if (r.error) return sendJson(res, 400, r);
    return sendJson(res, 200, r);
  }

  if (p === '/api/trash') {
    const pid = String(url.searchParams.get('project') || '');
    const staff = isAdminUser || PERMS.isRoot(user);
    return sendJson(res, 200, {
      items: FILES.trash(db, pid, user, staff, PERMS.isRoot(user)),
      retention: Number(FILES.getSetting(db, 'trash_retention_days') || 30),
    });
  }

  if (p === '/api/config/access') {
    const port = Number(process.env.PG_WEB_PORT || 8787);
    const nets = os.networkInterfaces();
    const lan = [];
    Object.keys(nets).forEach((name) => {
      (nets[name] || []).forEach((ni) => {
        if (ni.family === 'IPv4' && !ni.internal) {
          lan.push({ name, address: ni.address, url: 'http://' + ni.address + ':' + port });
        }
      });
    });
    return sendJson(res, 200, {
      port, lan,
      local: 'http://127.0.0.1:' + port,
      hostHeader: req.headers.host || '',
      publicHint: '公网访问：在服务器上运行「项目共知-控制台.bat → W) 公网访问」开启 Cloudflare Tunnel，会得到一个公网网址',
    });
  }
  if (p === '/api/config/public') {
    if (req.method === 'PATCH') {
      if (!need(AUTH.can.admin(user), '只有管理员能修改注册开关')) return;
      const b = await readJson(req);
      const open = b.registrationOpen ? '1' : '0';
      FILES.putSetting(db, 'registration_open', open);
      DB.writeAudit(db, { user, action: 'config.registration', after: { open: open === '1' } });
      return sendJson(res, 200, { ok: true, registrationOpen: open === '1' });
    }
    return sendJson(res, 200, { registrationOpen: String(FILES.getSetting(db, 'registration_open') || '1') !== '0' });
  }
  if (p === '/api/config/files') {
    if (!PERMS.can(user, 'config.system.view')) return sendJson(res, 403, { error: '只有管理员能看存储设置' });
    if (req.method === 'PATCH') {
      if (!PERMS.can(user, 'config.system.edit')) return sendJson(res, 403, { error: '只有管理员能改存储设置' });
      const b = await readJson(req);
      if (b.retentionDays != null) {
        const n = Math.max(0, Math.min(3650, Number(b.retentionDays) || 0));
        FILES.putSetting(db, 'trash_retention_days', String(n));
        DB.writeAudit(db, { user, action: 'config.retention', after: { retentionDays: n } });
      }
      if (b.autoBackup != null) {
        FILES.putSetting(db, 'auto_backup', b.autoBackup ? '1' : '0');
        DB.writeAudit(db, { user, action: 'config.auto_backup', after: { autoBackup: !!b.autoBackup } });
      }
      if (b.autoBackupDays != null) {
        const kd = Math.max(7, Math.min(365, Number(b.autoBackupDays) || 30));
        FILES.putSetting(db, 'auto_backup_keep', String(kd));
        DB.writeAudit(db, { user, action: 'config.auto_backup_keep', after: { days: kd } });
      }
    }
    return sendJson(res, 200, {
      retentionDays: Number(FILES.getSetting(db, 'trash_retention_days') || 30),
      diskFree: FILES.diskFreeBytes(),
      blobs: db.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(size),0) AS bytes FROM blobs').get(),
      autoBackup: String(FILES.getSetting(db, 'auto_backup') || '1') !== '0',
      autoBackupDays: Number(FILES.getSetting(db, 'auto_backup_keep') || 30),
    });
  }

  /* 问答 / 检索 */
  if (p === '/api/qa-info') {
    const d = qa.describe();
    let mu = { model: d.model, models: [] };
    try { mu = qa.modelsForUi(); } catch (e) {}
    return sendJson(res, 200, { mode: d.mode, model: d.model, models: mu.models || [], tools: d.tools.map((t) => t.name) });
  }
  if (p === '/api/qa-config' && req.method === 'GET') {
    if (!PERMS.can(user, 'config.model.view')) return sendJson(res, 403, { error: '只有管理员能看模型配置' });
    return sendJson(res, 200, qa.configForUi());
  }
  if (p === '/api/qa-config' && req.method === 'PATCH') {
    if (!PERMS.can(user, 'config.model.edit')) return sendJson(res, 403, { error: '只有管理员能改模型配置' });
    const b = await readJson(req);
    const r = qa.saveConfig({
      baseURL: b.baseURL, model: b.model, vendor: b.vendor, apiKey: b.apiKey, models: b.models,
    });
    DB.writeAudit(db, { user, action: 'config.model', after: { vendor: r.vendor, baseURL: r.baseURL, model: r.model, hasKey: r.hasKey } });
    return sendJson(res, 200, { ok: true, config: r });
  }
  if (p === '/api/qa-test' && req.method === 'POST') {
    if (!PERMS.can(user, 'config.model.edit')) return sendJson(res, 403, { error: '只有管理员能测试模型' });
    const b = await readJson(req);
    const r = await qa.testModel({ baseURL: b.baseURL, model: b.model, apiKey: b.apiKey });
    return sendJson(res, 200, r);
  }
  if (p === '/api/ai/models' && req.method === 'POST') {
    if (!PERMS.can(user, 'config.model.edit')) return sendJson(res, 403, { error: '只有管理员能拉取模型列表' });
    const b = await readJson(req);
    const base = String(b.baseURL || '').trim().replace(/\/+$/, '');
    if (!base) return sendJson(res, 400, { error: '先填接口地址' });
    let key = String(b.apiKey || '').trim();
    if (!key) { try { key = String((qa.getConfig() || {}).apiKey || '').trim(); } catch (e) {} }
    if (!key) return sendJson(res, 400, { error: '缺少 API Key' });
    const protocol = String(b.protocol || '') || (/anthropic/i.test(base) ? 'anthropic' : (/generativelanguage|googleapis/i.test(base) ? 'gemini' : 'openai'));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    let urls = [];
    let headers = {};
    if (protocol === 'anthropic') {
      urls = [base + '/v1/models?limit=1000'];
      headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
    } else if (protocol === 'gemini') {
      urls = [base + '/models?key=' + encodeURIComponent(key)];
    } else {
      urls = [base + '/models'];
      headers = { Authorization: 'Bearer ' + key };
    }
    let lastErr = '';
    try {
      for (const u of urls) {
        try {
          const r = await fetch(u, { headers, signal: ctrl.signal });
          const txt = await r.text();
          if (!r.ok) { lastErr = 'HTTP ' + r.status + '：' + String(txt).replace(/\s+/g, ' ').slice(0, 140); continue; }
          let j = null;
          try { j = JSON.parse(txt); } catch (e) { lastErr = '返回不是 JSON'; continue; }
          const arr = Array.isArray(j) ? j : (j.data || j.models || []);
          if (!Array.isArray(arr)) { lastErr = '返回格式不认识'; continue; }
          const ids = arr.map((x) => (typeof x === 'string' ? x : (x.id || x.name || x.model))).filter(Boolean)
            .map((x) => String(x).replace(/^models\//, ''));
          return sendJson(res, 200, { models: Array.from(new Set(ids)), url: u, protocol });
        } catch (e) {
          lastErr = (e && e.name === 'AbortError') ? '拉取超时（20 秒）' : String((e && e.message) || e);
        }
      }
    } finally { clearTimeout(timer); }
    return sendJson(res, 400, { error: lastErr || '拉取失败' });
  }
  /* AI 会话历史 / 手动压缩 */
  if (p === '/api/ai/inbox' && req.method === 'GET') {
    const st = inboxWorker && inboxWorker.state ? inboxWorker.state : { moved: 0, decisions: [] };
    let livePending = 0;
    try { livePending = db.prepare("SELECT COUNT(*) c FROM files WHERE deleted_at IS NULL AND path LIKE '00_收件箱/%'").get().c; } catch (e) {}
    const items = st.items || [];
    return sendJson(res, 200, {
      ok: true, running: !!st.running, current: st.current || '', pending: livePending,
      moved: st.moved || 0, manual: 0, items: items.slice(0, 20),
      lastMoved: st.lastMoved, lastAt: st.lastAt, decisions: st.decisions || [],
    });
  }
  if (p === '/api/ai/history' && req.method === 'GET') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    const r = aiContext.history({ project: url.searchParams.get('project'), user });
    if (r.error) return sendJson(res, r.status || 400, r);
    return sendJson(res, 200, r);
  }
  if (p === '/api/ai/compact' && req.method === 'POST') {
    if (!user) return sendJson(res, 401, { error: '未登录' });
    const b = await readJson(req);
    if (!b.project) return sendJson(res, 400, { error: '缺少 project' });
    const r = await aiContext.compact({ project: b.project, user, model: b.model ? String(b.model) : '' });
    if (r.error) return sendJson(res, r.status || 400, r);
    return sendJson(res, 200, r);
  }

  /* 问答：流式与普通共用 runAsk，这里只做传输格式 */
  if (p === '/api/ask-stream' && req.method === 'POST') {
    const b = await readJson(req);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const sendEvent = (obj) => { try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch (e) {} };
    try {
      const r = await runAsk({ body: b, user, onEvent: sendEvent });
      if (r.error) sendEvent({ type: 'error', error: r.error, status: r.status || 400, code: r.code || null });
      else sendEvent({ type: 'done', result: r.result });
    } catch (e) {
      sendEvent({ type: 'error', error: String((e && e.message) || e) });
    }
    return res.end();
  }
  if (p === '/api/ask' && req.method === 'POST') {
    const b = await readJson(req);
    const r = await runAsk({ body: b, user, onEvent: null });
    if (r.error) return sendJson(res, r.status || 400, { error: r.error, code: r.code || null });
    return sendJson(res, 200, r.result);
  }
  if (p === '/api/search') {
    const q = String(url.searchParams.get('q') || '');
    const pid = url.searchParams.get('project') || null;
    const onlyActive = url.searchParams.get('onlyActive') === '1';
    return sendJson(res, 200, { q, onlyActive, hits: searchNodes(q, pid, user.id, { onlyActive }) });
  }

  /* 资源 */
  if (p === '/api/resources') return sendJson(res, 200, { items: DB.listResources(db, url.searchParams.get('project')) });
  if (p === '/api/refs' && req.method === 'GET') return sendJson(res, 200, { refs: DB.listRefs(db, url.searchParams.get('project')) });
  if (p === '/api/refs' && req.method === 'POST') {
    if (!need(AUTH.can.write(user), '只读账号不能挂文件')) return;
    const b = await readJson(req);
    const resRow = db.prepare('SELECT json FROM resources WHERE id = ?').get(b.resourceId);
    if (!resRow) return sendJson(res, 404, { error: '资源不存在' });
    const r = JSON.parse(resRow.json);
    const id = 'rf_' + crypto.createHash('sha1').update(b.resourceId + '|' + b.nodeId).digest('hex').slice(0, 12);
    const ref = { id, projectId: b.projectId || r.project, nodeId: b.nodeId, resourceId: b.resourceId, locator: b.locator || { kind: 'whole' }, excerpt: b.excerpt || '', createdAt: Date.now() };
    db.prepare('INSERT OR REPLACE INTO refs (id, project_id, node_id, resource_id, json) VALUES (?, ?, ?, ?, ?)')
      .run(id, ref.projectId, ref.nodeId, ref.resourceId, JSON.stringify(ref));
    DB.writeAudit(db, { user, action: 'ref.attach', projectId: ref.projectId, nodeId: ref.nodeId, after: Object.assign({}, ref, { name: r.name }) });
    return sendJson(res, 200, { ok: true, ref });
  }
  if (p === '/api/refs/batch' && req.method === 'POST') {
    if (!need(AUTH.can.write(user), '只读账号不能挂文件')) return;
    const b = await readJson(req);
    const ids = Array.isArray(b.resourceIds) ? b.resourceIds : [];
    if (!b.nodeId) return sendJson(res, 400, { error: '缺少 nodeId' });
    if (!ids.length) return sendJson(res, 400, { error: '没有选中文件' });
    const node = DB.getNode(db, b.nodeId);
    if (!node) return sendJson(res, 404, { error: '条目不存在' });
    const attached = [];
    ids.forEach((rid) => {
      const row = db.prepare('SELECT json FROM resources WHERE id = ?').get(rid);
      if (!row) return;
      const res0 = JSON.parse(row.json);
      const id = 'rf_' + crypto.createHash('sha1').update(rid + '|' + b.nodeId).digest('hex').slice(0, 12);
      const ref = {
        id, projectId: res0.project || node.project, nodeId: b.nodeId, resourceId: rid,
        locator: { kind: 'whole' }, excerpt: '', createdAt: Date.now(),
      };
      db.prepare('INSERT OR REPLACE INTO refs (id, project_id, node_id, resource_id, json) VALUES (?, ?, ?, ?, ?)')
        .run(id, ref.projectId, ref.nodeId, ref.resourceId, JSON.stringify(ref));
      attached.push({ id: rid, name: res0.name });
    });
    if (attached.length) {
      DB.writeAudit(db, { user, action: 'ref.batch', projectId: node.project, nodeId: b.nodeId, after: { count: attached.length, names: attached.map((x) => x.name) } });
    }
    return sendJson(res, 200, { ok: true, attached: attached.length, items: attached, nodeTitle: node.title });
  }

  if (p === '/api/refs/detach' && req.method === 'POST') {
    if (!need(AUTH.can.write(user), '只读账号不能改引用')) return;
    const b = await readJson(req);
    if (!b.nodeId) return sendJson(res, 400, { error: '缺少 nodeId' });
    const before = DB.listRefs(db, null).filter((r) => r.nodeId === b.nodeId && (!b.resourceId || r.resourceId === b.resourceId));
    let removed = 0;
    before.forEach((r) => {
      db.prepare('DELETE FROM refs WHERE id = ?').run(r.id);
      removed++;
    });
    if (removed) {
      const names = before.map((r) => {
        const row = db.prepare('SELECT json FROM resources WHERE id = ?').get(r.resourceId);
        return { resourceId: r.resourceId, name: row ? JSON.parse(row.json).name : r.resourceId };
      });
      DB.writeAudit(db, { user, action: 'ref.detach', projectId: before[0].projectId, nodeId: b.nodeId, before: names });
    }
    return sendJson(res, 200, { ok: true, removed });
  }

  if (p === '/api/coverage') {
    const pid = url.searchParams.get('project');
    const items = DB.listResources(db, pid);
    const refs = DB.listRefs(db, pid);
    const usedIds = new Set(refs.map((r) => r.resourceId));
    const used = items.filter((x) => usedIds.has(x.id)).length;
    return sendJson(res, 200, {
      total: items.length, used, orphan: items.length - used, refs: refs.length,
      ratio: items.length ? +(used / items.length).toFixed(3) : null,
      orphans: items.filter((x) => !usedIds.has(x.id)).map((x) => ({ id: x.id, name: x.name, size: x.size })),
    });
  }

  /* 上传与下载 */
  if (p === '/api/upload' && req.method === 'POST') {
    if (!need(AUTH.can.write(user), '只读账号不能上传')) return;
    const name = String(url.searchParams.get('name') || 'upload.bin').replace(/[\\/:*?"<>|]/g, '_');
    const projectId = String(url.searchParams.get('project') || '');
    const buf = await readRaw(req);
    if (!buf) return sendJson(res, 413, { error: '文件太大（上限 30MB）' });
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const id = 'r_' + crypto.createHash('sha1').update(String(projectId) + '|' + sha).digest('hex').slice(0, 12);
    const stored = id + '_' + name;
    fs.writeFileSync(path.join(FILES_DIR, stored), buf);
    const resource = {
      id, project: projectId, name, relPath: name, ext: path.extname(name).toLowerCase(),
      size: buf.length, sha256: sha, absPath: path.join(FILES_DIR, stored), origin: 'copied',
      createdAt: Date.now(), revisions: [{ id: 'rv_' + sha.slice(0, 12), sha256: sha, size: buf.length, createdAt: Date.now() }],
      currentRevisionId: 'rv_' + sha.slice(0, 12),
    };
    db.prepare('INSERT OR REPLACE INTO resources (id, project_id, json) VALUES (?, ?, ?)')
      .run(id, projectId, JSON.stringify(resource));
    DB.writeAudit(db, { user, action: 'resource.upload', projectId, after: { id, name, size: buf.length } });
    return sendJson(res, 200, { ok: true, resource });
  }

  if (p === '/api/node-files') {
    const nid = url.searchParams.get('node') || '';
    const refs = DB.listRefs(db, null).filter((x) => x.nodeId === nid);
    const out = refs.map((rf) => {
      const row = db.prepare('SELECT json FROM resources WHERE id = ?').get(rf.resourceId);
      if (!row) return null;
      const r = JSON.parse(row.json);
      return { id: r.id, name: r.name, ext: r.ext || '', size: r.size || 0, locator: rf.locator || null };
    }).filter(Boolean);
    return sendJson(res, 200, { files: out });
  }

  if (p === '/api/resource') {
    const id = url.searchParams.get('id') || '';
    const row = db.prepare('SELECT json FROM resources WHERE id = ?').get(id);
    if (!row) return sendJson(res, 404, { error: '资源不存在' });
    const r = JSON.parse(row.json);
    return sendJson(res, 200, { id: r.id, name: r.name, ext: r.ext || '', size: r.size || 0, sha256: r.sha256 || null });
  }

  if (p.startsWith('/api/file/')) {
    const id = decodeURIComponent(p.slice('/api/file/'.length));
    const row = db.prepare('SELECT json FROM resources WHERE id = ?').get(id);
    if (!row) return sendJson(res, 404, { error: '文件不存在' });
    const r = JSON.parse(row.json);
    if (!r.absPath || !fs.existsSync(r.absPath)) return sendJson(res, 404, { error: '文件已丢失' });
    const ext = path.extname(r.name).toLowerCase();
    res.setHeader('Content-Disposition', 'inline; filename="' + encodeURIComponent(r.name) + '"');
    return send(res, 200, fs.readFileSync(r.absPath), MIME[ext] || 'application/octet-stream');
  }

  if (p === '/api/view') {
    const nodeId = url.searchParams.get('node');
    const refs = DB.listRefs(db, null).filter((x) => x.nodeId === nodeId);
    if (refs.length) return send(res, 302, '', 'text/plain', { Location: '/viewer.html?id=' + encodeURIComponent(refs[0].resourceId) });
    const n = DB.getNode(db, nodeId);
    if (n && n.source && n.source.file) {
      const row = db.prepare('SELECT json FROM resources WHERE json LIKE ?').get('%' + n.source.file + '%');
      if (row) return send(res, 302, '', 'text/plain', { Location: '/viewer.html?id=' + encodeURIComponent(JSON.parse(row.json).id) });
    }
    return sendJson(res, 404, { error: '这条记录没有可打开的文件' });
  }

  if (p === '/api/open') {
    const nodeId = url.searchParams.get('node');
    const n = DB.getNode(db, nodeId);
    if (!n || !n.source || !n.source.file) return sendJson(res, 404, { error: '这条记录没有出处' });
    const refs = DB.listRefs(db, null).filter((x) => x.nodeId === nodeId);
    if (refs.length) return send(res, 302, '', 'text/plain', { Location: '/api/file/' + refs[0].resourceId });
    const r = db.prepare('SELECT json FROM resources WHERE json LIKE ?').get('%' + n.source.file + '%');
    if (!r) return sendJson(res, 404, { error: '找不到对应文件' });
    return send(res, 302, '', 'text/plain', { Location: '/api/file/' + JSON.parse(r.json).id });
  }

  /* 导出 */
  if (p === '/api/export-check') {
    const pid = String(url.searchParams.get('project') || '');
    const resources = DB.listResources(db, pid || null);
    const missing = resources.filter((r) => !r.absPath || !fs.existsSync(r.absPath)).map((r) => ({ id: r.id, name: r.name }));
    return sendJson(res, 200, { ok: true, total: resources.length, missing: missing.length, items: missing.slice(0, 50) });
  }

  if (p.startsWith('/api/export/') && url.searchParams.get('bundle') === '1') {
    const pid = decodeURIComponent(p.slice('/api/export/'.length));
    const st = DB.loadState(db);
    const project = st.projects.find((x) => x.id === pid);
    if (!project) return sendJson(res, 404, { error: '项目不存在' });
    const nodes = st.nodes.filter((n) => n.project === pid);
    const resources = DB.listResources(db, pid);
    const out = TPL.render(buildExportModel(project, nodes, resources), null);

    const referencedOnly = url.searchParams.get('referenced') === '1';
    const safe = (s2) => String(s2).replace(/[\\/:*?"<>|]/g, '_');
    const entries = [];
    entries.push({ name: safe(project.name) + '.md', data: Buffer.from(out.md, 'utf8') });
    entries.push({ name: 'project.json', data: Buffer.from(out.json, 'utf8') });

    const lines = ['# ' + project.name + ' · 资源清单', ''];
    const refs = DB.listRefs(db, pid);
    const usedIds = new Set(refs.map((r) => r.resourceId));
    let included = 0;
    const missing = [];
    resources.filter((r) => (referencedOnly ? usedIds.has(r.id) : true)).forEach((r) => {
      const used = usedIds.has(r.id);
      lines.push('- ' + r.name + '（' + Math.max(1, Math.round((r.size || 0) / 1024)) + ' KB）' + (used ? ' · 已引用' : ' · 未引用'));
      if (r.absPath && fs.existsSync(r.absPath)) {
        entries.push({ name: 'files/' + safe(r.name), data: fs.readFileSync(r.absPath) });
        included++;
      } else {
        missing.push(r.name);
      }
    });
    if (referencedOnly) {
      lines.push('');
      lines.push('> 本包只包含「已被引用」的文件（未引用的孤儿文件未打包）。');
    }
    // 按条目列出引用，方便收件人核对
    const resById = new Map(resources.map((r) => [r.id, r]));
    const refsByNode = new Map();
    refs.forEach((rf) => {
      if (!refsByNode.has(rf.nodeId)) refsByNode.set(rf.nodeId, []);
      refsByNode.get(rf.nodeId).push(rf);
    });
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const cited = nodes.filter((n) => (refsByNode.get(n.id) || []).length);
    if (cited.length) {
      lines.push('');
      lines.push('## 按条目看引用（' + cited.length + ' 条记录有出处）');
      cited.forEach((n) => {
        lines.push('');
        lines.push('### ' + n.title);
        (refsByNode.get(n.id) || []).forEach((rf) => {
          const rs = resById.get(rf.resourceId) || {};
          const loc = rf.locator || {};
          const at = loc.kind === 'pdf' ? ('第 ' + loc.page + ' 页') : (loc.start != null ? ('第 ' + loc.start + '–' + loc.end + ' 字') : '整份');
          const ex = String(rf.excerpt || '').replace(/\s+/g, ' ').slice(0, 60);
          lines.push('- ' + (rs.name || rf.resourceId) + ' · ' + at + (ex ? '：「' + ex + '」' : ''));
        });
      });
    }

    if (missing.length) {
      lines.push('');
      lines.push('## ⚠ 缺失文件（' + missing.length + '）');
      missing.forEach((n) => lines.push('- ' + n + '（服务器上找不到，未打进包）'));
    }
    entries.push({ name: 'manifest.md', data: Buffer.from(lines.join(String.fromCharCode(10)) + String.fromCharCode(10), 'utf8') });

    // 给收件人的说明
    const readmeLines = [];
    readmeLines.push('# ' + project.name + ' · 交付包');
    readmeLines.push('');
    readmeLines.push('导出时间：' + new Date().toISOString().slice(0, 19).replace('T', ' '));
    readmeLines.push('项目：' + project.name + '（' + nodes.length + ' 条记录）');
    readmeLines.push('');
    readmeLines.push('## 包里有什么');
    readmeLines.push('');
    readmeLines.push('| 文件 | 用途 |');
    readmeLines.push('| --- | --- |');
    readmeLines.push('| ' + safe(project.name) + '.md | 给人读的项目说明：概况、主线、放弃的路、材料索引 |');
    readmeLines.push('| project.json | 给程序读的全量数据（节点、关系、资源、统计） |');
    readmeLines.push('| manifest.md | 资源清单：哪些文件被引用、哪些没被引用、有没有缺失 |');
    readmeLines.push('| files/ | 原文文件（Markdown / PDF / Word 等），文件名与清单一致 |');
    readmeLines.push('');
    readmeLines.push('## 怎么读');
    readmeLines.push('');
    readmeLines.push('1. 先看「一、这个项目在做什么」，了解起点与现状；');
    readmeLines.push('2. 再顺「二、主线」按时间读（有目录可跳转）；');
    readmeLines.push('3. 「三、放弃过的路」是失败尝试，不要当成现行方案；');
    readmeLines.push('4. 「四、材料」给的是原文文件名与字符区间，配合 files/ 核对。');
    readmeLines.push('');
    readmeLines.push('## 数据的可信度');
    readmeLines.push('');
    readmeLines.push('- 文件可查证：有原文文件 + 字符区间，可核对；');
    readmeLines.push('- 手工摘录：只有一段自述文本，不可核对；');
    readmeLines.push('- 无出处：只有结论。');
    readmeLines.push('');
    readmeLines.push(missing.length ? ('⚠ 本包缺失 ' + missing.length + ' 个原文文件（见 manifest.md）。') : '本包原文文件齐全。');
    readmeLines.push('');
    readmeLines.push('## project.json 字段');
    readmeLines.push('');
    readmeLines.push('- project：项目 id 与名称；');
    readmeLines.push('- stats：条数、主线数、材料数、放弃数、三档出处计数；');
    readmeLines.push('- mainline：主线树（children 递归）；');
    readmeLines.push('- abandoned：放弃的尝试及理由；');
    readmeLines.push('- materials：材料与所属节点；');
    readmeLines.push('- nodes：扁平全量节点；');
    readmeLines.push('- resources：登记的文件（含 sha256 与版本）。');
    entries.push({ name: 'README.md', data: Buffer.from(readmeLines.join(String.fromCharCode(10)) + String.fromCharCode(10), 'utf8') });

    const zip = ZIP.buildZip(entries);
    res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(safe(project.name)) + '.zip"');
    res.setHeader('X-Missing-Count', String(missing.length));
    res.setHeader('X-Bundle-Mode', referencedOnly ? 'referenced' : 'all');
    return send(res, 200, zip, 'application/zip');
  }

  if (p.startsWith('/api/export/')) {
    const pid = decodeURIComponent(p.slice('/api/export/'.length));
    const st = DB.loadState(db);
    const project = st.projects.find((x) => x.id === pid);
    if (!project) return sendJson(res, 404, { error: '项目不存在' });
    const nodes = st.nodes.filter((n) => n.project === pid);
    const out = TPL.render(buildExportModel(project, nodes, DB.listResources(db, pid)), null);
    if (url.searchParams.get('download') === '1') {
      const ext = url.searchParams.get('format') === 'json' ? '.json' : '.md';
      const d = new Date();
      const stamp = String(d.getFullYear()) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
      res.setHeader('Content-Disposition', 'attachment; filename*=UTF-8\'\'' + encodeURIComponent(project.name + '-' + stamp + ext));
    }
    if (url.searchParams.get('format') === 'json') return send(res, 200, out.json, 'application/json; charset=utf-8');
    return send(res, 200, out.md, 'text/markdown; charset=utf-8');
  }

  if (p === '/api/sync/diff') {
    if (!AUTH.can.admin(user)) return sendJson(res, 403, { error: '只有管理员能看同步差异' });
    const file = path.join(DESKTOP_DIR, 'state.json');
    if (!fs.existsSync(file)) return sendJson(res, 404, { error: '找不到桌面版数据 data/state.json' });
    let desk;
    try { desk = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { return sendJson(res, 400, { error: '桌面版数据无法解析：' + e.message }); }

    const st = DB.loadState(db);
    const dbById = new Map(st.nodes.map((n) => [n.id, n]));
    const FIELDS = ['title', 'type', 'status', 'summary', 'content_at', 'parent'];
    const norm = (n, k) => {
      const v = n[k];
      if (k === 'parent') return n.parent || (n.parents && n.parents[0]) || null;
      return v == null ? '' : v;
    };

    const added = [], changed = [], missing = [];
    (desk.nodes || []).filter((n) => n.status !== 'deleted').forEach((n) => {
      const cur = dbById.get(n.id);
      if (!cur) { added.push({ id: n.id, title: n.title, project: n.project }); return; }
      const diffs = FIELDS.filter((f) => JSON.stringify(norm(n, f)) !== JSON.stringify(norm(cur, f)));
      if (JSON.stringify(n.extra || {}) !== JSON.stringify(cur.extra || {})) diffs.push('extra');
      if (diffs.length) {
        changed.push({
          id: n.id, title: n.title, project: n.project,
          fields: diffs.map((f) => ({
          field: f,
          desktop: f === 'extra' ? JSON.stringify(n.extra || {}).slice(0, 60) : String(norm(n, f)).slice(0, 60),
          server: f === 'extra' ? JSON.stringify(cur.extra || {}).slice(0, 60) : String(norm(cur, f)).slice(0, 60),
        })),
          desktopVersion: 1, serverVersion: cur._version,
        });
      }
    });
    const deskIds = new Set((desk.nodes || []).map((n) => n.id));
    st.nodes.forEach((n) => {
      if (!deskIds.has(n.id)) missing.push({ id: n.id, title: n.title, project: n.project, version: n._version });
    });

    return sendJson(res, 200, {
      ok: true,
      desktop: { nodes: (desk.nodes || []).length, mtime: fs.statSync(file).mtime.toISOString() },
      server: { nodes: st.nodes.length },
      counts: { added: added.length, changed: changed.length, missing: missing.length },
      added: added.slice(0, 100), changed: changed.slice(0, 100), missing: missing.slice(0, 100),
    });
  }

  if (p === '/api/sync/resources') {
    if (!AUTH.can.admin(user)) return sendJson(res, 403, { error: '只有管理员能看资源差异' });
    const file = path.join(DESKTOP_DIR, 'resources.json');
    let desk = { items: [], refs: [] };
    try { if (fs.existsSync(file)) desk = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {}

    const srvItems = DB.listResources(db, null);
    const srvRefs = DB.listRefs(db, null);
    const bySha = new Map(srvItems.filter((x) => x.sha256).map((x) => [x.sha256, x]));
    const deskShas = new Set((desk.items || []).map((x) => x.sha256).filter(Boolean));

    const srvByName = new Map(srvItems.map((x) => [x.name, x]));
    const onlyDesktop = (desk.items || []).filter((x) => !bySha.has(x.sha256)).map((x) => ({
      id: x.id, name: x.name, size: x.size || 0, sha256: (x.sha256 || '').slice(0, 12),
      refs: (desk.refs || []).filter((r) => r.resourceId === x.id).length,
      conflict: (function () {
        const hit = srvByName.get(x.name);
        if (!hit) return null;
        return { serverId: hit.id, serverSize: hit.size || 0, reason: '同名不同内容' };
      })(),
    }));
    const onlyServer = srvItems.filter((x) => x.sha256 && !deskShas.has(x.sha256)).map((x) => ({
      id: x.id, name: x.name, size: x.size || 0, sha256: (x.sha256 || '').slice(0, 12),
      refs: srvRefs.filter((r) => r.resourceId === x.id).length,
    }));

    // 引用差异：同一 sha 下，桌面版挂了哪些节点、团队版挂了哪些节点
    const deskIdToSha = new Map((desk.items || []).map((x) => [x.id, x.sha256]));
    const deskRefMap = new Map();
    (desk.refs || []).forEach((r) => {
      const sha = deskIdToSha.get(r.resourceId);
      if (!sha) return;
      if (!deskRefMap.has(sha)) deskRefMap.set(sha, new Set());
      deskRefMap.get(sha).add(r.nodeId);
    });
    const srvRefMap = new Map();
    srvRefs.forEach((r) => {
      const it = srvItems.find((x) => x.id === r.resourceId);
      if (!it || !it.sha256) return;
      if (!srvRefMap.has(it.sha256)) srvRefMap.set(it.sha256, new Set());
      srvRefMap.get(it.sha256).add(r.nodeId);
    });
    const refDiff = [];
    deskRefMap.forEach((nodes, sha) => {
      if (!bySha.has(sha)) return;
      const other = srvRefMap.get(sha) || new Set();
      const missing = [...nodes].filter((n) => !other.has(n));
      if (missing.length) refDiff.push({ sha256: sha.slice(0, 12), name: (bySha.get(sha) || {}).name, missingRefs: missing });
    });

    return sendJson(res, 200, {
      ok: true,
      desktop: { items: (desk.items || []).length, refs: (desk.refs || []).length },
      server: { items: srvItems.length, refs: srvRefs.length },
      counts: { onlyDesktop: onlyDesktop.length, onlyServer: onlyServer.length, refDiff: refDiff.length },
      onlyDesktop: onlyDesktop.slice(0, 100),
      onlyServer: onlyServer.slice(0, 100),
      refDiff: refDiff.slice(0, 100),
    });
  }

  if (p === '/api/sync/resources/plan' && req.method === 'POST') {
    if (!AUTH.can.admin(user)) return sendJson(res, 403, { error: '只有管理员能预演同步' });
    const b = await readJson(req);
    const ids = Array.isArray(b.ids) ? b.ids : [];
    const strategy = ['skip', 'replace', 'keep-both'].includes(b.onConflict) ? b.onConflict : 'skip';
    if (!ids.length) return sendJson(res, 400, { error: '没有选中任何文件' });
    const file = path.join(DESKTOP_DIR, 'resources.json');
    let desk = { items: [], refs: [] };
    try { desk = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {}
    const srvItems = DB.listResources(db, null);
    const srvRefs = DB.listRefs(db, null);

    const steps = [];
    let affectedTotal = 0;
    ids.forEach((rid) => {
      const it = (desk.items || []).find((x) => x.id === rid);
      if (!it) { steps.push({ id: rid, action: 'skip', reason: '桌面版没有这个资源' }); return; }
      const conflict = srvItems.find((r) => r.name === it.name && r.sha256 !== it.sha256);
      const oldRefs = conflict ? srvRefs.filter((r) => r.resourceId === conflict.id) : [];
      const nodeTitle = (nid) => {
        const n = DB.getNode(db, nid);
        return n ? n.title : nid;
      };
      const affected = oldRefs.map((r) => ({ nodeId: r.nodeId, title: nodeTitle(r.nodeId), effect: strategy === 'replace' ? '引用迁到新文件' : '不受影响' }));
      let action = 'import';
      if (conflict && strategy === 'skip') action = 'blocked';
      if (conflict && strategy === 'replace') action = 'replace';
      if (conflict && strategy === 'keep-both') action = 'keep-both';
      if (action === 'replace') affectedTotal += affected.length;
      steps.push({
        id: rid, name: it.name, size: it.size || 0, action,
        conflict: conflict ? { serverId: conflict.id, serverName: conflict.name } : null,
        affectedNodes: action === 'replace' ? affected : [],
      });
    });

    return sendJson(res, 200, {
      ok: true, strategy,
      counts: {
        import: steps.filter((x) => x.action === 'import').length,
        replace: steps.filter((x) => x.action === 'replace').length,
        keepBoth: steps.filter((x) => x.action === 'keep-both').length,
        blocked: steps.filter((x) => x.action === 'blocked').length,
        affectedRefs: affectedTotal,
      },
      steps,
    });
  }

  if (p === '/api/sync/resources/import' && req.method === 'POST') {
    if (!AUTH.can.admin(user)) return sendJson(res, 403, { error: '只有管理员能导入' });
    const b = await readJson(req);
    const ids = Array.isArray(b.ids) ? b.ids : [];
    if (!ids.length) return sendJson(res, 400, { error: '没有选中任何文件' });
    const strategy = ['skip', 'replace', 'keep-both'].includes(b.onConflict) ? b.onConflict : 'skip';
    const file = path.join(DESKTOP_DIR, 'resources.json');
    let desk = { items: [], refs: [] };
    try { desk = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {}
    const imported = [], skipped = [];
    ids.forEach((rid) => {
      const it = (desk.items || []).find((x) => x.id === rid);
      if (!it) { skipped.push({ id: rid, reason: '桌面版没有这个资源' }); return; }
      const conflict = db.prepare('SELECT id, json FROM resources WHERE json LIKE ?').all('%"name":' + JSON.stringify(it.name || '') + '%')
        .map((r) => JSON.parse(r.json)).find((r) => r.name === it.name && r.sha256 !== it.sha256);
      if (conflict && strategy === 'skip') {
        skipped.push({ id: rid, reason: '团队版已有同名但内容不同的文件（' + (it.name || '') + '），按当前策略跳过' });
        return;
      }
      let oldRefs = [];
      if (conflict && strategy === 'replace') {
        // 记下旧资源的引用，稍后迁到新资源上（不能直接删，否则引用会掉档）
        oldRefs = DB.listRefs(db, null).filter((r) => r.resourceId === conflict.id);
      }
      const src = it.absPath && fs.existsSync(it.absPath) ? it.absPath : path.join(DESKTOP_DIR, 'files', it.name || '');
      if (!fs.existsSync(src)) { skipped.push({ id: rid, reason: '找不到文件：' + (it.name || rid) }); return; }
      const sha = it.sha256 || crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex');
      const newId = 'r_' + crypto.createHash('sha1').update((it.project || '') + '|' + sha).digest('hex').slice(0, 12);
      const finalName = (conflict && strategy === 'keep-both')
        ? (it.name || 'file.bin').replace(/(\.[^.]+)$/, '（桌面版）$1')
        : (it.name || 'file.bin');
      const stored = newId + '_' + finalName;
      fs.copyFileSync(src, path.join(FILES_DIR, stored));
      const row = Object.assign({}, it, { id: newId, name: finalName, sha256: sha, absPath: path.join(FILES_DIR, stored), origin: 'copied' });
      db.prepare('INSERT OR REPLACE INTO resources (id, project_id, json) VALUES (?, ?, ?)')
        .run(newId, row.project || '', JSON.stringify(row));
      // 一并搬引用（把桌面版 resourceId 换成新 id）
      (desk.refs || []).filter((r) => r.resourceId === rid).forEach((r) => {
        const nid = 'rf_' + crypto.createHash('sha1').update(newId + '|' + r.nodeId).digest('hex').slice(0, 12);
        const ref = Object.assign({}, r, { id: nid, resourceId: newId });
        db.prepare('INSERT OR REPLACE INTO refs (id, project_id, node_id, resource_id, json) VALUES (?, ?, ?, ?, ?)')
          .run(nid, ref.projectId || row.project || '', ref.nodeId, newId, JSON.stringify(ref));
      });
      oldRefs.forEach((r) => {
        const nid = 'rf_' + crypto.createHash('sha1').update(newId + '|' + r.nodeId).digest('hex').slice(0, 12);
        const ref = Object.assign({}, r, { id: nid, resourceId: newId });
        db.prepare('INSERT OR REPLACE INTO refs (id, project_id, node_id, resource_id, json) VALUES (?, ?, ?, ?, ?)')
          .run(nid, ref.projectId || row.project || '', ref.nodeId, newId, JSON.stringify(ref));
      });
      if (conflict && strategy === 'replace') {
        db.prepare('DELETE FROM refs WHERE resource_id = ?').run(conflict.id);
        db.prepare('DELETE FROM resources WHERE id = ?').run(conflict.id);
        try { if (conflict.absPath && fs.existsSync(conflict.absPath)) fs.unlinkSync(conflict.absPath); } catch (e) {}
      }
      DB.writeAudit(db, { user, action: 'resource.import', projectId: row.project, after: { id: newId, name: row.name } });
      imported.push({
        id: newId, name: row.name, size: row.size || 0,
        movedRefs: oldRefs.map((r) => ({ nodeId: r.nodeId, title: (DB.getNode(db, r.nodeId) || {}).title || r.nodeId })),
        newRefs: (desk.refs || []).filter((r) => r.resourceId === rid).length,
      });
    });
    return sendJson(res, 200, { ok: true, strategy, imported: imported.length, skipped: skipped.length, items: imported, skippedItems: skipped });
  }

  if (p === '/api/sync/apply' && req.method === 'POST') {
    if (!AUTH.can.admin(user)) return sendJson(res, 403, { error: '只有管理员能应用同步' });
    const b = await readJson(req);
    const ids = Array.isArray(b.ids) ? b.ids.filter((x) => typeof x === 'string') : [];
    if (!ids.length) return sendJson(res, 400, { error: '没有选中任何条目' });
    const file = path.join(DESKTOP_DIR, 'state.json');
    let desk;
    try { desk = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { return sendJson(res, 400, { error: '桌面版数据无法解析' }); }
    const byId = new Map((desk.nodes || []).map((n) => [n.id, n]));

    const applied = [], skipped = [];
    ids.forEach((id) => {
      const n = byId.get(id);
      if (!n) { skipped.push({ id, title: id, reason: '桌面版没有这条' }); return; }
      const before = DB.getNode(db, id);
      const payload = Object.assign({}, n);
      delete payload._version; delete payload._project;
      const version = DB.upsertNode(db, payload, user);
      DB.writeAudit(db, { user, action: 'sync.apply', projectId: payload.project, nodeId: id, before, after: payload });
      applied.push({ id, title: payload.title || id, version, project: payload.project });
    });
    return sendJson(res, 200, { ok: true, applied: applied.length, skipped: skipped.length, items: applied, skippedItems: skipped });
  }

  if (p === '/api/admin/vacuum' && req.method === 'POST') {
    if (!AUTH.can.admin(user)) return sendJson(res, 403, { error: '只有管理员能压缩数据库' });
    const sizeOf = () => {
      let kb = 0;
      ['app.db', 'app.db-wal', 'app.db-shm'].forEach((f) => {
        const q = path.join(DB.DATA_DIR, f);
        if (fs.existsSync(q)) kb += Math.round(fs.statSync(q).size / 1024);
      });
      return kb;
    };
    const before = sizeOf();
    try {
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) {}
      db.exec('VACUUM');
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) {}
    } catch (e) {
      return sendJson(res, 500, { error: '压缩失败：' + e.message });
    }
    const after = sizeOf();
    DB.writeAudit(db, { user, action: 'admin.vacuum', after: { beforeKb: before, afterKb: after } });
    return sendJson(res, 200, { ok: true, beforeKb: before, afterKb: after, savedKb: Math.max(0, before - after) });
  }

  if (p === '/api/admin/storage') {
    if (!AUTH.can.admin(user)) return sendJson(res, 403, { error: '只有管理员能看存储占用' });
    const dirSize = (dir) => {
      let count = 0, size = 0;
      if (!fs.existsSync(dir)) return { count, kb: 0 };
      const walk = (p) => {
        fs.readdirSync(p, { withFileTypes: true }).forEach((e) => {
          const full = path.join(p, e.name);
          if (e.isDirectory()) walk(full);
          else { count++; try { size += fs.statSync(full).size; } catch (err) {} }
        });
      };
      walk(dir);
      return { count, kb: Math.round(size / 1024) };
    };
    const dataDir = DB.DATA_DIR;
    let dbKb = 0;
    try {
      ['app.db', 'app.db-wal', 'app.db-shm'].forEach((f) => {
        const p = path.join(dataDir, f);
        if (fs.existsSync(p)) dbKb += Math.round(fs.statSync(p).size / 1024);
      });
    } catch (e) {}
    const backups = dirSize(path.join(dataDir, 'backups'));
    const snap = fs.existsSync(dataDir)
      ? fs.readdirSync(dataDir).filter((f) => /^app.db.before-restore-.*.db$/.test(f))
      : [];
    let snapKb = 0;
    snap.forEach((f) => { try { snapKb += fs.statSync(path.join(dataDir, f)).size / 1024; } catch (e) {} });
    const files = dirSize(path.join(dataDir, 'files'));
    const total = dbKb + backups.kb + Math.round(snapKb) + files.kb;
    const warnKb = Number(process.env.PG_STORAGE_WARN_MB || 200) * 1024;
    return sendJson(res, 200, {
      ok: true,
      db: { kb: dbKb },
      backups: { count: backups.count, kb: backups.kb },
      snapshots: { count: snap.length, kb: Math.round(snapKb) },
      files: { count: files.count, kb: files.kb },
      totalKb: total,
      warnKb,
      overWarn: total > warnKb,
    });
  }

  if (p === '/api/admin/link-files' && req.method === 'POST') {
    if (!need(AUTH.can.admin(user), '只有管理员能修复关联')) return;
    const b = await readJson(req);
    const projectId = String(b.project || '');
    if (!projectId) return sendJson(res, 400, { error: '缺少 project' });
    const r = AI.repairUnlinked({ DB, db, FILES }, projectId, user);
    DB.writeAudit(db, { user, action: 'files.repair_links', projectId, after: { total: r.total } });
    return sendJson(res, 200, { ok: true, total: r.total, done: r.done });
  }
  if (p === '/api/admin/seed-demo' && req.method === 'POST') {
    if (!PERMS.isRoot(user)) return sendJson(res, 403, { error: '只有 0 号管理员可以生成示例' });
    const crypto = require('crypto');
    function put(projectId, rel, content) {
      const buf = Buffer.from(content, 'utf8');
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      const bp = FILES.blobPath(sha);
      fs.mkdirSync(path.dirname(bp), { recursive: true });
      if (!fs.existsSync(bp)) fs.writeFileSync(bp, buf);
      return FILES.upsertFile(db, { projectId, path: rel, sha256: sha, size: buf.length, mime: FILES.mimeOf(rel), user, origin: 'demo' });
    }
    function ensureProject(name, desc) {
      let p = db.prepare('SELECT id FROM projects WHERE name = ?').get(name);
      if (p) return p.id;
      const pid = 'p_' + crypto.randomBytes(8).toString('hex');
      db.prepare('INSERT INTO projects (id,name,description,created_at,updated_at) VALUES (?,?,?,?,?)')
        .run(pid, name, desc, new Date().toISOString(), new Date().toISOString());
      return pid;
    }
    const p1 = ensureProject('示例项目 · 新品上市', '示例项目：演示结构图、文件库与 AI 问答');
    put(p1, '00-客户简报/01_品牌背景.md', '# 品牌背景\n\n示例品牌，主打夏季新品。目标人群 18–30 岁。\n');
    put(p1, '00-客户简报/02_竞品扫描.md', '# 竞品扫描\n\n竞品 A 主打 0 糖，竞品 B 主打真果肉。\n');
    put(p1, '01-策略/01_核心策略.md', '# 核心策略\n\n用“真果肉”做差异化，通过小红书+抖音完成声量与转化。\n');
    put(p1, '02-执行/01_排期.md', '# 执行排期\n\n5/20 首波上线，6/01 大促爆发。\n');
    put(p1, '01-策略/02_核心信息屋.md', '# 核心信息屋\n\n主张：真果肉，才叫白桃气泡。\n支撑：看得见、喝得爽、拍得美。\n');
    put(p1, '02-创意/01_KV方向.md', '# KV 创意方向\n\nA：果肉特写；B：夏日野餐场景。\n');
    put(p1, '03-媒介/01_媒介计划.csv', '平台,形式,预算万元\n小红书,KOC,180\n抖音,挑战赛,400\n');
    put(p1, '04-数据/01_周报_W1.md', '# 第 1 周数据周报\n\n曝光 8600 万，互动率 3.6%，CPM 偏高需优化定向。\n');
    put(p1, '04-数据/02_结案报告.md', '# 结案报告\n\n总曝光 8.6 亿，GMV 4680 万，新客占比 58%。\n');
    put(p1, '05-会议/01_启动会纪要.md', '# 启动会纪要\n\n结论：围绕“真果肉”传播，6 月大促为硬节点。\n');
    put(p1, '05-会议/02_复盘会纪要.md', '# 复盘会纪要\n\n做对了：拧开动作适合短视频；待改进：库存预警不及时。\n');
    put(p1, '06-交付/01_验收清单.md', '# 验收清单\n\n- 素材终版确认\n- 大促价格校验\n- 客服话术同步\n');
    put(p1, '01-策略/03_用户洞察.md', '# 用户洞察\n\n18–30 岁用户更在意“真果肉”的口感证据，短视频开箱内容转化最高。\n');
    put(p1, '02-创意/02_短视频脚本.md', '# 短视频脚本\n\n开场 3 秒拧开瓶盖特写，中段展示果肉，结尾引导大促下单。\n');
    put(p1, '03-媒介/02_投放复盘.csv', '平台,预算万元,曝光万,CPM\n小红书,180,1200,15\n抖音,400,5200,8\n');
    put(p1, '04-数据/03_用户反馈.md', '# 用户反馈\n\n正向：果肉多、包装好看；负向：甜度偏高、冰镇后气泡感下降。\n');
    put(p1, '05-会议/03_客户周会.md', '# 客户周会\n\n客户要求 6 月 10 日前确认终版 KV，预算不做追加。\n');
    put(p1, '06-交付/02_最终素材清单.md', '# 最终素材清单\n\n- KV 终版 3 张\n- 短视频 2 条\n- 电商主图 5 张\n');
    put(p1, '07-归档/01_项目总结.md', '# 项目总结\n\n项目按期上线，曝光与 GMV 达标，复盘沉淀 3 条可复用经验。\n');
    const p2 = ensureProject('示例项目 · 内部系统改造', '示例项目：演示会议纪要、需求与迭代');
    put(p2, '01-需求/01_需求说明.md', '# 需求说明\n\n登录改造：支持手机号+验证码，兼容旧账号。\n');
    put(p2, '02-迭代/01_迭代计划.md', '# 迭代计划\n\n迭代 1：登录接口；迭代 2：权限迁移。\n');
    put(p2, '01-需求/02_验收标准.md', '# 验收标准\n\n登录成功率 ≥ 99.5%，旧账号兼容率 100%。\n');
    put(p2, '02-迭代/02_发布说明.md', '# 发布说明\n\n首期灰度 10%，观察 3 天后全量。\n');
    put(p2, '03-会议/01_评审纪要.md', '# 评审纪要\n\n结论：登录改造分两期上线，先灰度 10%。\n');
    put(p2, '03-会议/02_风险评审.md', '# 风险评审\n\n风险：旧系统账号数据迁移；预案：双写 + 对账。\n');
    put(p2, '04-质量/01_测试报告.md', '# 测试报告\n\n用例 120 个，通过 118，2 个兼容性问题已修复。\n');
    put(p2, '01-需求/03_用户故事.md', '# 用户故事\n\n作为旧账号用户，我希望用原密码继续登录，避免重新注册。\n');
    put(p2, '02-迭代/03_灰度方案.md', '# 灰度方案\n\n按用户尾号分批灰度 10% → 50% → 100%，每阶段观察 3 天。\n');
    put(p2, '03-会议/03_复盘会.md', '# 复盘会\n\n做对了：双写对账；待改进：回滚脚本演练不足。\n');
    put(p2, '04-质量/02_缺陷清单.csv', '编号,描述,严重度,状态\nBUG-01,旧账号验证码收不到,高,已修复\nBUG-02,断网重试无提示,中,待修复\n');
    put(p2, '05-运维/01_上线检查表.md', '# 上线检查表\n\n- 数据库备份完成\n- 回滚脚本演练\n- 监控告警配置\n');
    put(p2, '06-归档/01_验收记录.md', '# 验收记录\n\n验收通过，遗留 1 个中危缺陷进入下个迭代。\n');
    return sendJson(res, 200, { ok: true, projects: ['示例项目 · 新品上市', '示例项目 · 内部系统改造'] });
  }

  if (p === '/api/admin/restart' && req.method === 'POST') {
    if (!AUTH.can.admin(user)) return sendJson(res, 403, { error: '只有管理员能重启服务' });
    sendJson(res, 200, { ok: true, message: '服务正在重启，约 5 秒后自动恢复' });
    setTimeout(() => { try { console.log('  [restart] 管理员请求重启'); } catch (e) {} process.exit(0); }, 300);
    return;
  }
  if (p === '/api/admin/backups') {
    if (!AUTH.can.admin(user)) return sendJson(res, 403, { error: '只有管理员能看备份' });
    return sendJson(res, 200, { dir: BACKUP.backupDir(DB.DATA_DIR), items: BACKUP.listBackups(DB.DATA_DIR), snapshots: BACKUP.listSnapshots(DB.DATA_DIR), fileSets: BACKUP.listFileBackups(DB.DATA_DIR) });
  }

  if (p === '/api/admin/restore/preview') {
    if (!AUTH.can.admin(user)) return sendJson(res, 403, { error: '只有管理员能预演恢复' });
    const f = path.basename(String(url.searchParams.get('file') || ''));
    if (!f) return sendJson(res, 400, { error: '缺少 file' });
    const brief = BACKUP.readBackupBrief(DB.DATA_DIR, f);
    if (!brief.ok) return sendJson(res, 422, { error: brief.error });
    const cur = DB.loadState(db);
    const curById = new Map(cur.nodes.map((n) => [n.id, n]));
    const bakIds = new Set(brief.nodes.map((n) => n.id));
    const lost = cur.nodes.filter((n) => !bakIds.has(n.id)).map((n) => ({ id: n.id, title: n.title }));
    const back = brief.nodes.filter((n) => !curById.has(n.id)).map((n) => ({ id: n.id, title: n.title }));
    const changed = brief.nodes.filter((n) => {
      const c = curById.get(n.id);
      return c && (c.title !== n.title || c.status !== n.status || String(c.summary || '') !== String(n.summary || ''));
    }).map((n) => ({ id: n.id, title: n.title, nowTitle: (curById.get(n.id) || {}).title }));
    return sendJson(res, 200, {
      ok: true, file: f,
      backup: { projects: brief.projects, nodes: brief.nodes.length, refs: brief.refs, updatedAt: brief.updatedAt },
      current: { projects: cur.projects.length, nodes: cur.nodes.length },
      changes: { lost: lost.length, restoredOnly: back.length, changed: changed.length },
      samples: { lost: lost.slice(0, 5), restoredOnly: back.slice(0, 5), changed: changed.slice(0, 5) },
    });
  }

  if (p === '/api/admin/restore' && req.method === 'POST') {
    if (!AUTH.can.admin(user)) return sendJson(res, 403, { error: '只有管理员能恢复备份' });
    const b = await readJson(req);
    const f = path.basename(String(b.file || ''));
    if (!f) return sendJson(res, 400, { error: '缺少 file' });
    const v = BACKUP.verifyBackup(DB.DATA_DIR, f);
    if (!v.ok) return sendJson(res, 422, { error: '这份备份校验不通过：' + (v.detail || v.error || '未知') });
    fs.writeFileSync(PENDING_RESTORE, JSON.stringify({
      file: f, withFiles: !!b.withFiles, at: new Date().toISOString(), requestedBy: user.email,
    }, null, 1), 'utf8');
    DB.writeAudit(db, { user, action: 'admin.restore.request', after: { file: f, withFiles: !!b.withFiles } });
    return sendJson(res, 200, { ok: true, pending: f, message: '已标记，重启服务后生效' });
  }

  if (p === '/api/admin/backup/verify') {
    if (!AUTH.can.admin(user)) return sendJson(res, 403, { error: '只有管理员能校验备份' });
    const f = String(url.searchParams.get('file') || '');
    if (!f) return sendJson(res, 400, { error: '缺少 file 参数' });
    if (f.includes('/') || f.includes('\\')) return sendJson(res, 400, { error: '文件名不合法' });
    const r = BACKUP.verifyBackup(DB.DATA_DIR, f);
    return sendJson(res, r.ok ? 200 : 422, Object.assign({ file: f }, r));
  }

  if (p === '/api/admin/backup' && req.method === 'POST') {
    if (!AUTH.can.admin(user)) return sendJson(res, 403, { error: '只有管理员能备份' });
    try {
      const name = 'manual-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.db';
      const r = BACKUP.createBackup(db, DB.DATA_DIR, name);
      const files = BACKUP.backupFiles(DB.DATA_DIR, name.replace(/^manual-/, '').replace(/\.db$/, ''));
      DB.writeAudit(db, { user, action: 'admin.backup', after: Object.assign({}, r, files) });
      return sendJson(res, 200, { ok: true, ...r, files, items: BACKUP.listBackups(DB.DATA_DIR) });
    } catch (e) {
      return sendJson(res, 500, { error: '备份失败：' + e.message });
    }
  }

  if (p === '/api/admin/reimport' && req.method === 'POST') {
    if (!AUTH.can.admin(user)) return sendJson(res, 403, { error: '只有管理员能导入' });
    const st = JSON.parse(fs.readFileSync(path.join(DESKTOP_DIR, 'state.json'), 'utf8'));
    const now = new Date().toISOString();
    let n = 0, pj = 0;
    (st.projects || []).forEach((pr) => {
      const exists = db.prepare('SELECT 1 FROM projects WHERE id = ?').get(pr.id);
      if (!exists) { db.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(pr.id, pr.name, now, now); pj++; }
      else db.prepare('UPDATE projects SET name = ?, updated_at = ? WHERE id = ?').run(pr.name, now, pr.id);
    });
    (st.nodes || []).forEach((node) => {
      if (node.status === 'deleted') return;
      DB.upsertNode(db, node, user);
      n++;
    });
    DB.writeAudit(db, { user, action: 'admin.reimport', after: { nodes: n, projects: pj } });
    return sendJson(res, 200, { ok: true, projects: pj, nodes: n });
  }

  if (p === '/api/export-template') return sendJson(res, 200, { template: TPL.DEFAULT_TEMPLATE });

  return sendJson(res, 404, { error: '未知接口: ' + p });
}

/* ---------- 静态 ---------- */
const PUBLIC_DIR = path.join(__dirname, 'public');
function servePublic(res, rel) {
  const f = path.join(PUBLIC_DIR, rel);
  if (!f.startsWith(PUBLIC_DIR) || !fs.existsSync(f)) return send(res, 404, 'not found');
  return send(res, 200, fs.readFileSync(f), MIME[path.extname(f).toLowerCase()] || 'text/html; charset=utf-8');
}

function serveStatic(req, res, url, user) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/register') return send(res, 200, REGISTER_HTML, MIME['.html']);
  if (rel === '/viewer.html') return servePublic(res, 'viewer.html');
  // 公开目录里的其它静态页（目前用于样式预览页）
  if (/\.html$/i.test(rel) && fs.existsSync(path.join(PUBLIC_DIR, rel))) return servePublic(res, rel.slice(1));
  if (rel === '/' || rel === '') {
    const isBench = !!url.searchParams.get('bench');   // 压测页用合成数据，不读库
    if (!user && !isBench) return send(res, 200, LOGIN_HTML, MIME['.html']);
    rel = '/index.html';
  }
  const file = path.join(WEB_DIR, rel);
  if (!file.startsWith(WEB_DIR)) return send(res, 403, 'forbidden');
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'not found');

  const ext = path.extname(file).toLowerCase();
  if (ext === '.html') {
    let html = fs.readFileSync(file, 'utf8');
    html = html.replace(/<script([^>]*)src="\.\/app\.js/, function (m, attrs) { return '<script src="/__pg_shim.js?v=' + Date.now() + '"></script>\n<script' + attrs + 'src="./app.js'; });
    if (url.searchParams.get('bench')) {
      html = html.replace('</body>', '<script src="./bench.js?v=' + Date.now() + '"></script></body>');
    }
    if (url.searchParams.get('debug') === '1') {
      html = html.replace('</body>', '<div id="pg-diag" style="position:fixed;left:8px;bottom:8px;z-index:9999;font:11px monospace;background:#fff;padding:4px;border:1px solid #ccc;max-width:90vw"></div></body>');
    }
    return send(res, 200, html, MIME['.html']);
  }
  const buf = fs.readFileSync(file);
  const mime = MIME[ext] || 'application/octet-stream';
  const isText = /^text\//i.test(mime) || /^(application\/(javascript|json|xml|svg))/i.test(mime) || ['.js', '.css', '.html', '.svg', '.json', '.md'].indexOf(ext) >= 0;
  const versioned = !!url.searchParams.get('v');
  const headers = {
    'Content-Type': mime,
    'Cache-Control': versioned ? 'public, max-age=31536000, immutable' : 'no-cache',
    Vary: 'Accept-Encoding',
  };
  let body = buf;
  if (isText && buf.length > 1024 && /gzip/i.test(String(req.headers['accept-encoding'] || ''))) {
    try { body = zlib.gzipSync(buf, { level: 6 }); headers['Content-Encoding'] = 'gzip'; } catch (e) {}
  }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  return res.end(body);
}

/* ---------- 本地 Agent（skill）接入：令牌鉴权与文件流 ---------- */
function skillCtx(db, req) {
  const raw = req.headers['authorization'] || req.headers['x-pg-token'] || '';
  return AUTH.verifyApiToken(db, raw);
}
function skillCanUpload(user) {
  return !!user && (user.role === 'admin' || user.role === 'editor');
}
function skillProject(db, id) {
  return db.prepare('SELECT id, name FROM projects WHERE id = ?').get(id) || null;
}
function skillSafeRel(p) {
  const s = String(p || '').replace(/\\/g, '/').replace(/^payload\//, '').replace(/^\/+/, '');
  if (!s || s.indexOf('..') >= 0 || /^[a-zA-Z]:/.test(s)) return null;
  if (s.length > 400) return null;
  return s;
}
function skillStreamFile(res, file, db) {
  const blob = FILES.blobPath(file.sha256);
  if (!fs.existsSync(blob)) { res.writeHead(404); res.end('missing blob'); return; }
  const total = fs.statSync(blob).size;
  const range = String(res.req && res.req.headers ? res.req.headers.range : '');
  const name = file.name || 'file';
  const asciiName = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  const disp = 'attachment; filename="' + asciiName + '"; filename*=UTF-8\'\'' + encodeURIComponent(name);
  let start = 0; let end = total - 1; let code = 200;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      if (m[1]) start = Number(m[1]);
      if (m[2]) end = Math.min(Number(m[2]), total - 1);
      if (!m[1] && m[2]) { start = Math.max(0, total - Number(m[2])); end = total - 1; }
      if (start > end || start >= total) { res.writeHead(416, { 'Content-Range': 'bytes */' + total }); res.end(); return; }
      code = 206;
    }
  }
  const headers = {
    'Content-Type': file.mime || 'application/octet-stream',
    'Content-Length': end - start + 1,
    'Content-Disposition': disp,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  };
  if (code === 206) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total;
  res.writeHead(code, headers);
  fs.createReadStream(blob, { start, end }).pipe(res);
}

/* 同一批上传的文件共用一张卡（不互相连成上下级） */
function ensureBatchCard(db, projectId, batchId, user, titleHint) {
  if (!batchId) return null;
  const hit = db.prepare("SELECT id, json FROM nodes WHERE project_id = ? AND json LIKE ? LIMIT 1").get(projectId, '%"batchId":"' + String(batchId).replace(/["\\]/g, '') + '"%');
  if (hit) { return { id: hit.id, node: (function () { try { return JSON.parse(hit.json); } catch (e) { return null; } })() }; }
  const title = String(titleHint || ('上传 ' + new Date().toISOString().slice(0, 10)));
  const r = AI.createCard({ DB, db, FILES }, {
    project: projectId, type: 'output', title: title.slice(0, 100),
    summary: '同一批上传的文件（' + String(batchId).slice(0, 20) + '）',
    extra: { batchId: String(batchId), files: 0 }, user, autoParent: false,
  });
  if (r.error) return null;
  return { id: r.node.id, node: r.node };
}
function cleanupCardsForFile(db, FILES, fileId, user) {
  try {
    const nodeIds = db.prepare('SELECT DISTINCT r.node_id AS id FROM refs r JOIN resources s ON s.id = r.resource_id WHERE s.file_id = ? AND r.node_id IS NOT NULL').all(fileId).map((x) => x.id);
    nodeIds.forEach((nid) => {
      const node = DB.getNode(db, nid);
      if (!node || !node.auto) return;
      const alive = db.prepare(`SELECT COUNT(*) c FROM refs r JOIN resources s ON s.id = r.resource_id
        JOIN files f ON f.id = s.file_id WHERE r.node_id = ? AND f.deleted_at IS NULL`).get(nid).c;
      const kids = db.prepare('SELECT COUNT(*) c FROM nodes WHERE project_id = ? AND json LIKE ?').get(node.project, '%"parent":"' + nid + '"%').c;
      if (alive === 0 && kids === 0) {
        DB.deleteNode(db, nid);
        DB.writeAudit(db, { user, action: 'node.auto_remove', projectId: node.project, nodeId: nid, before: { title: node.title } });
      }
    });
  } catch (e) {}
}
function gitSnapshot(projectId, message, user) {
  try {
    if (!projectId) return null;
    return PROJECTGIT.snapshot(db, FILES, projectId, message || '更新', user);
  } catch (e) { return { error: String(e.message || e) }; }
}

/* 每天自动备份：服务长期运行也会在跨天时补一份 */
let __lastAutoBkDate = '';
function autoBackupTick() {
  try {
    if (String(FILES.getSetting(db, 'auto_backup') || '1') === '0') return;
    const d = new Date();
    const ds = String(d.getFullYear()) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
    if (ds === __lastAutoBkDate) return;
    __lastAutoBkDate = ds;
    BACKUP.dailyBackup(db, DB.DATA_DIR, Number(FILES.getSetting(db, 'auto_backup_keep') || 30));
  } catch (e) {}
}
setTimeout(autoBackupTick, 60 * 1000);
setInterval(autoBackupTick, 10 * 60 * 1000);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || HOST));
  try {
    if (url.pathname === '/__pg_shim.js') return send(res, 200, SHIM, MIME['.js']);
    let user = authOf(req);
    // 仅开发模式：允许 ?token= 直接带会话（用于无头浏览器截图）
    if (!user && process.env.PG_DEV_LOGIN === '1') {
      const devToken = url.searchParams.get('token');
      if (devToken) {
        user = AUTH.userFromToken(db, devToken);
        if (user) res.setHeader('Set-Cookie', AUTH.cookieHeader(devToken));
      }
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url, user);
    return serveStatic(req, res, url, user);
  } catch (e) {
    return sendJson(res, 500, { error: String(e.message || e) });
  }
});

const DATA_DIR_OF_SERVER = process.env.PG_DATA_DIR ? path.resolve(process.env.PG_DATA_DIR) : path.join(__dirname, 'data');
const PID_FILE = path.join(DATA_DIR_OF_SERVER, 'server.pid');

/* 写 PID 文件：停止脚本按 PID 精确停止，避免误杀其它 node 进程 */
function writePid() {
  try {
    fs.mkdirSync(DATA_DIR_OF_SERVER, { recursive: true });
    fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
  } catch (e) {}
}
function removePid() {
  try {
    if (fs.existsSync(PID_FILE) && String(fs.readFileSync(PID_FILE, 'utf8')).trim() === String(process.pid)) fs.unlinkSync(PID_FILE);
  } catch (e) {}
}
process.on('SIGINT', () => { removePid(); process.exit(0); });
process.on('SIGTERM', () => { removePid(); process.exit(0); });
process.on('exit', removePid);

server.listen(PORT, HOST, () => {
  writePid();
  console.log('[项目共知 团队版] http://' + HOST + ':' + PORT + '  (PID ' + process.pid + ')');
  console.log('  数据库：' + DB.DB_FILE);
  console.log('  导入：项目 ' + imported.projects + ' · 节点 ' + imported.nodes + ' · 关系 ' + imported.edges + ' · 资源 ' + imported.resources + ' · 引用 ' + imported.refs);
  if (seeded && seeded.promoted) console.log('  ⚠ 已把现有管理员升为 0 号账户：' + seeded.promoted);
  if (seeded && seeded.email) console.log('  ⚠ 已创建 0 号账户：' + seeded.email + (seeded.pass ? (' / ' + seeded.pass) : '（密码由环境变量提供）') + (seeded.mustChange ? '（首次登录请改密码）' : ''));
  const st = DB.loadState(db);
  console.log('  当前：' + st.projects.length + ' 个项目 / ' + st.nodes.length + ' 条记录');
  if (restoreInfo) {
    if (restoreInfo.ok) console.log('  ⚠ 已按标记恢复备份：' + restoreInfo.file + (restoreInfo.withFiles ? '（含文件）' : ''));
    else console.log('  ⚠ 恢复失败：' + (restoreInfo.error || '未知错误'));
  }
});
