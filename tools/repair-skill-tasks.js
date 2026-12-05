'use strict';
/* 修复历史 agent 上传任务：把 needs_review / 已传完但未 commit 的文件落进项目并建卡
   用法：node tools/repair-skill-tasks.js <dataDir>
   规则：按文件内容结构建项目（优先使用 payload 下唯一的顶层目录名），不是按上传批次。 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const dataDir = process.argv[2] || path.join(ROOT, 'data');
const dbFile = path.join(dataDir, 'app.db');
if (!fs.existsSync(dbFile)) { console.log('数据库不存在：' + dbFile); process.exit(1); }

const DB = require(path.join(ROOT, 'server', 'db.js'));
const FILES = require(path.join(ROOT, 'server', 'files.js'));
const AI = require(path.join(ROOT, 'server', 'ai-tools.js'));
const AUTH = require(path.join(ROOT, 'server', 'auth.js'));

FILES.init(dataDir);
const db = new DatabaseSync(dbFile);
FILES.ensure(db);
const ctx = { DB, db, FILES, AI };

function nowIso() { return new Date().toISOString(); }
function safeRel(p) { return String(p || '').replace(/^payload\//, '').replace(/\\/g, '/').replace(/^\/+/, ''); }
function typeOf(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (['md', 'txt', 'doc', 'docx', 'pdf'].includes(ext)) return 'doc';
  if (['csv', 'xlsx', 'xls', 'json'].includes(ext)) return 'data';
  if (['js', 'ts', 'py', 'go', 'java', 'sh', 'ps1'].includes(ext)) return 'code';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) return 'doc';
  return 'doc';
}

let fixed = 0;
const tasks = db.prepare("SELECT id, user_id, manifest_json, uploaded_json, status FROM skill_tasks WHERE status IN ('needs_review','uploading')").all();
for (const t of tasks) {
  let mf = {}; let up = {};
  try { mf = JSON.parse(t.manifest_json || '{}'); } catch (e) { continue; }
  try { up = JSON.parse(t.uploaded_json || '{}'); } catch (e) { up = {}; }
  const files = (mf.files || []).filter((f) => up[safeRel(f.path)]);
  const totalFiles = (mf.files || []).length;
  const partial = files.length > 0 && files.length < totalFiles;
  if (!files.length) {
    console.log('跳过（没有已上传文件）：' + t.id);
    continue;
  }
  const tops = Array.from(new Set(files.map((f) => {
    const segs = safeRel(f.path).split('/');
    return segs.length > 1 ? segs[0] : '';
  }).filter(Boolean)));
  let name = tops.length === 1 ? tops[0] : String(mf.taskTitle || '').replace(/^.*?[-–—]\s*/, '').trim();
  if (!name) name = 'agent 上传 ' + String(t.id).slice(3, 8);
  name = name.slice(0, 40);
  let proj = db.prepare('SELECT id, name FROM projects WHERE lower(name) = lower(?)').get(name);
  if (!proj) {
    const pid = 'p_' + crypto.randomBytes(8).toString('hex');
    db.prepare('INSERT INTO projects (id, name, description, created_at, updated_at) VALUES (?,?,?,?,?)')
      .run(pid, name, 'agent 上传自动创建：' + (mf.summary || mf.taskTitle || ''), nowIso(), nowIso());
    proj = { id: pid, name };
    console.log('新建项目：' + name);
  }
  const user = db.prepare('SELECT id, name, email FROM users WHERE id = ?').get(t.user_id) || null;
  const groups = new Map();
  let ok = 0;
  for (const f of files) {
    const rel = safeRel(f.path);
    const segs = rel.split('/');
    const top = tops.length === 1 ? segs[0] : null;
    const target = top ? segs.slice(1).join('/') : rel;
    if (!target) continue;
    const r = FILES.upsertFile(db, {
      projectId: proj.id, path: target, sha256: f.sha256, size: f.size || 0,
      mime: FILES.mimeOf(target), user: user || null, origin: 'skill-repair',
    });
    if (!r || !r.file) continue;
    ok++;
    const dir = target.includes('/') ? target.split('/')[0] : '（根目录）';
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(r.file.id);
  }
  let cardCount = 0;
  groups.forEach((ids, dir) => {
    const title = dir === '（根目录）' ? name : dir;
    let card = null;
    const exists = db.prepare("SELECT id, json FROM nodes WHERE project_id = ?").all(proj.id)
      .map((r) => { try { return JSON.parse(r.json); } catch (e) { return null; } })
      .find((n) => n && n.title === title && n.project === proj.id);
    if (exists) card = exists;
    else {
      const c = AI.createCard(ctx, {
        project: proj.id, type: typeOf(title), title: title.slice(0, 100),
        summary: '从 agent 上传恢复：' + name + '（' + ids.length + ' 个文件）',
        autoParent: false, extra: { recovered: true },
        user: user || null,
      });
      if (c && c.node) card = c.node;
    }
    if (!card) return;
    cardCount++;
    ids.forEach((fid) => { try { AI.attachFileToCard(ctx, { nodeId: card.id, fileId: fid, user: user || null }); } catch (e) {} });
  });
  const msg = (partial ? '文件不完整（' + files.length + '/' + totalFiles + '），已恢复 ' + ok + ' 个文件到「' + proj.name + '」，建议 agent 重新上传剩余文件'
    : '已恢复：归入项目「' + proj.name + '」，' + ok + ' 个文件、' + cardCount + ' 张卡片');
  db.prepare('UPDATE skill_tasks SET status = ?, message = ?, project_id = ?, updated_at = ? WHERE id = ?')
    .run(partial ? 'needs_review' : 'done', msg, proj.id, nowIso(), t.id);
  try { DB.writeAudit(db, { user: user || null, action: 'skill.repair', projectId: proj.id, after: { taskId: t.id, files: ok, cards: cardCount } }); } catch (e) {}
  console.log('修复：' + t.id + ' → ' + proj.name + '（' + ok + ' 文件 / ' + cardCount + ' 卡）');
  fixed++;
}
console.log('完成，修复 ' + fixed + ' 个任务');
