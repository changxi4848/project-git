#!/usr/bin/env node
'use strict';
/* 项目Git 本地 Agent 接入 CLI（零依赖，Node 18+）
   配置：~/.projectgit/config.json
   用法：见 SKILL.md */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const CONF_DIR = path.join(os.homedir(), '.projectgit');
const CONF = path.join(CONF_DIR, 'config.json');
const VERSION = '1.0.0';

function die(msg) { console.error('✘ ' + msg); process.exit(1); }
function ok(msg) { console.log(msg); }
function loadCfg() {
  try { return JSON.parse(fs.readFileSync(CONF, 'utf8')); } catch (e) { return null; }
}
function saveCfg(c) {
  if (!fs.existsSync(CONF_DIR)) fs.mkdirSync(CONF_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONF, JSON.stringify(c, null, 2), { mode: 0o600 });
}
function args() {
  const a = process.argv.slice(2);
  const cmd = a.shift() || '';
  const pos = [];
  const opt = {};
  while (a.length) {
    const x = a.shift();
    const isOpt = x.startsWith('--') || (x.length === 2 && x[0] === '-');
    if (isOpt) {
      const k = x.replace(/^--?/, '');
      const v = (a.length && !(a[0].startsWith('--') || (a[0].length === 2 && a[0][0] === '-'))) ? a.shift() : true;
      opt[k] = v;
    } else pos.push(x);
  }
  return { cmd, pos, opt };
}
function api(cfg, p, o = {}) {
  const url = cfg.server.replace(/\/+$/, '') + p;
  const headers = Object.assign({ authorization: 'Bearer ' + cfg.token }, o.headers || {});
  return fetch(url, { method: o.method || 'GET', headers, body: o.body }).then(async (r) => {
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { json = { raw: text }; }
    if (!r.ok) {
      const err = new Error((json && json.error) || ('HTTP ' + r.status));
      err.status = r.status;
      err.body = json;
      throw err;
    }
    return json;
  });
}
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

const SKIP_DIR = new Set(['.git', 'node_modules', '.projectgit', '__pycache__', '.idea', '.vscode']);
const SKIP_FILE = [/^\.env/i, /\.key$/i, /\.pem$/i, /^id_rsa/i, /\.pyc$/i, /\.DS_Store$/i];
const MAX_FILE = 50 * 1024 * 1024;

function walk(dir, base, out, ignore) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const rel = base ? base + '/' + name : name;
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      if (SKIP_DIR.has(name)) continue;
      walk(full, rel, out, ignore);
    } else if (st.isFile()) {
      if (SKIP_FILE.some((re) => re.test(name))) { out.skipped.push(rel + '（敏感）'); continue; }
      if (ignore.some((x) => rel === x || rel.startsWith(x.replace(/\/$/, '') + '/'))) { out.skipped.push(rel + '（.pgignore）'); continue; }
      if (st.size > MAX_FILE) { out.skipped.push(rel + '（>50MB）'); continue; }
      out.files.push({ full, rel, size: st.size });
    }
  }
  return out;
}

async function main() {
  const { cmd, pos, opt } = args();
  if (cmd === 'config') {
    if (pos[0] !== 'set') die('用法：pg config set --server URL --token pg_xxx [--agent codex]');
    if (!opt.server || !opt.token) die('需要 --server 和 --token');
    saveCfg({ server: String(opt.server), token: String(opt.token), agent: String(opt.agent || 'local-agent'), savedAt: new Date().toISOString() });
    ok('✔ 已保存配置：' + CONF);
    return;
  }
  const cfg = loadCfg();
  if (!cfg || !cfg.token) die('还没有配置，先执行：pg config set --server URL --token pg_xxx');

  if (cmd === 'me') {
    const d = await api(cfg, '/api/skill/me');
    ok(`账号 ${d.account}（${d.name}）角色 ${d.role} 权限 ${d.scopes}`);
    return;
  }
  if (cmd === 'repos') {
    const d = await api(cfg, '/api/skill/repos');
    (d.items || []).forEach((r) => ok(`${r.name}\t${r.cards} 卡 / ${r.files} 文件\t${r.id}`));
    if (!(d.items || []).length) ok('（没有可访问的仓库）');
    return;
  }
  if (cmd === 'ls') {
    const repo = pos[0];
    if (!repo) die('用法：pg ls <仓库名或id> [路径]');
    const repoId = await resolveRepo(cfg, repo);
    const q = pos[1] ? '?path=' + encodeURIComponent(pos[1].replace(/^\/+/, '')) : '';
    const d = await api(cfg, `/api/skill/repos/${encodeURIComponent(repoId)}/tree${q}`);
    paintTree(d.tree, 0);
    return;
  }
  if (cmd === 'pull') {
    const repo = pos[0];
    if (!repo) die('用法：pg pull <仓库> [路径] -o ./dir [--since 日期]');
    const repoId = await resolveRepo(cfg, repo);
    const outDir = path.resolve(String(opt.o || './pg-download'));
    const sub = pos[1] ? '?path=' + encodeURIComponent(pos[1].replace(/^\/+/, '')) : '';
    const d = await api(cfg, `/api/skill/repos/${encodeURIComponent(repoId)}/tree${sub}`);
    const files = [];
    collectFiles(d.tree, files);
    ok(`将下载 ${files.length} 个文件到 ${outDir}`);
    for (const f of files) {
      const r = await fetch(cfg.server.replace(/\/+$/, '') + '/api/skill/repos/' + encodeURIComponent(repoId) + '/files/' + encodeURIComponent(f.id), { headers: { authorization: 'Bearer ' + cfg.token } });
      if (!r.ok) { console.error('  跳过 ' + f.path + '（HTTP ' + r.status + '）'); continue; }
      const buf = Buffer.from(await r.arrayBuffer());
      const dest = path.join(outDir, f.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf);
      ok('  ↓ ' + f.path);
    }
    ok('✔ 完成');
    return;
  }
  /* upload / sync / import 共用：打包 → 预览 → 用户确认 → 上传 → commit */
  async function collectLocal(dir) {
    const abs = path.resolve(dir);
    if (!fs.existsSync(abs)) die('目录不存在：' + abs);
    let ignore = [];
    const ig = path.join(abs, '.pgignore');
    if (fs.existsSync(ig)) ignore = fs.readFileSync(ig, 'utf8').split(/\r?\n/).map((x) => x.trim()).filter((x) => x && !x.startsWith('#'));
    return { abs, out: walk(abs, '', { files: [], skipped: [] }, ignore) };
  }
  async function flattenRemote(repoId) {
    const d = await api(cfg, `/api/skill/repos/${encodeURIComponent(repoId)}/tree`);
    const map = new Map();      // 全路径 → sha
    const byName = new Map();   // 文件名 → sha（服务器会把文件整理进分类目录，用文件名兜底匹配）
    const rec = (node) => {
      if (node.type === 'file') {
        const p = String(node.path).replace(/\\/g, '/');
        map.set(p, node.sha256 || '');
        byName.set(p.split('/').pop(), node.sha256 || '');
        return;
      }
      (node.children || []).forEach(rec);
    };
    rec(d.tree);
    map.byName = byName;
    return map;
  }
  async function runUpload(files, opts2) {
    const { out, mode, title, note, repo, summary } = opts2;
    if (!files.length) { ok('没有需要上传的文件（和服务器一致）'); return; }
    const totalMb = files.reduce((s, f) => s + f.size, 0) / 1048576;
    console.log(`${mode === 'sync' ? '同步' : (mode === 'history' ? '历史导入' : '上传')} ${files.length} 个文件（${totalMb.toFixed(1)} MB）→ 仓库提示：${repo || '（未指定）'}`);
    files.forEach((f) => console.log('  + ' + f.rel + '  ' + (f.size / 1024).toFixed(1) + ' KB'));
    if (out && out.skipped.length) { console.log('已跳过：'); out.skipped.forEach((s) => console.log('  - ' + s)); }
    if (!opts2.yes) {
      console.log('\n⚠ 还没有上传。请向用户确认上面这份清单，用户同意后再加 --yes 重新执行。');
      process.exit(2);
    }
    const me = await api(cfg, '/api/skill/me');
    if (me.scopes.indexOf('upload') < 0) die('当前令牌只有读取权限，不能上传');
    const manifest = {
      schema: 'pg.upload/v1',
      mode,
      taskTitle: String(title || ('上传 ' + path.basename(opts2.abs || '.'))),
      summary: String(summary || path.basename(opts2.abs || '.')),
      instruction: String(note || ''),
      projectHint: String(repo || ''),
      agent: { name: cfg.agent || 'local-agent', version: VERSION },
      uploader: { account: me.account },
      consent: { userApproved: true, approvedAt: new Date().toISOString() },
      files: [],
    };
    for (const f of files) {
      const buf = fs.readFileSync(f.full);
      manifest.files.push({
        path: 'payload/' + f.rel, role: guessRole(f.rel), sha256: sha256(buf), size: buf.length,
        mtime: fs.statSync(f.full).mtimeMs,
      });
      f.buf = buf;
    }
    const t = await api(cfg, '/api/skill/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ manifest }) });
    ok('任务已创建：' + t.taskId + '，开始上传…');
    for (const f of files) {
      const rel = 'payload/' + f.rel;
      await api(cfg, `/api/skill/tasks/${encodeURIComponent(t.taskId)}/files?path=${encodeURIComponent(rel)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: f.buf,
      });
      ok('  ↑ ' + f.rel);
    }
    const r = await api(cfg, `/api/skill/tasks/${encodeURIComponent(t.taskId)}/commit`, { method: 'POST' });
    ok('✔ ' + (r.message || r.status));
    ok('任务号：' + t.taskId + '（可用 pg status 查询后续处理结果）');
  }

  if (cmd === 'upload') {
    const dir = pos[0];
    if (!dir) die('用法：pg upload <目录> --repo <仓库> --title "标题" [--note "说明"] --yes');
    const { abs, out } = await collectLocal(dir);
    if (!out.files.length) die('目录里没有可上传的文件');
    await runUpload(out.files, { out, abs, mode: 'upload', title: opt.title, note: opt.note, repo: opt.repo, summary: opt.summary, yes: opt.yes });
    return;
  }
  if (cmd === 'sync') {
    const dir = pos[0];
    if (!dir) die('用法：pg sync <目录> --repo <仓库> [--note "说明"] --yes（只上传新增/改过的文件）');
    const { abs, out } = await collectLocal(dir);
    if (!out.files.length) die('目录里没有可上传的文件');
    const repoId = await resolveRepo(cfg, opt.repo || '');
    const remote = await flattenRemote(repoId);
    const changed = [];
    out.files.forEach((f) => {
      const buf = fs.readFileSync(f.full);
      f.sha = sha256(buf);
      const remoteSha = remote.get(f.rel) || (remote.byName && remote.byName.get(f.rel.split('/').pop()));
      if (remoteSha !== f.sha) changed.push(f);
    });
    ok(`本地 ${out.files.length} 个文件，其中 ${changed.length} 个新增/变更`);
    await runUpload(changed, { out, abs, mode: 'sync', title: opt.title || ('同步 ' + path.basename(abs)), note: opt.note, repo: opt.repo, summary: opt.summary, yes: opt.yes });
    return;
  }
  if (cmd === 'import') {
    const dir = pos[0];
    if (!dir) die('用法：pg import <目录> --repo <仓库> [--title "标题"] --yes（把已有项目历史一次性导入）');
    const { abs, out } = await collectLocal(dir);
    if (!out.files.length) die('目录里没有可上传的文件');
    await runUpload(out.files, { out, abs, mode: 'history', title: opt.title || ('历史导入 ' + path.basename(abs)), note: opt.note || '历史项目导入：卡片日期按文件修改时间', repo: opt.repo, summary: opt.summary, yes: opt.yes });
    return;
  }
  if (cmd === 'status') {
    const id = pos[0];
    if (!id) die('用法：pg status <taskId>');
    const d = await api(cfg, '/api/skill/tasks/' + encodeURIComponent(id));
    ok(`状态：${d.status}\n提示：${d.message || '-'}\n项目：${d.projectId || '-'}\n已上传：${d.uploaded}`);
    return;
  }
  console.log('可用命令：me / repos / ls / pull / upload / sync / import / status / config set');
}

function guessRole(rel) {
  const n = rel.toLowerCase();
  if (/\.(png|jpg|jpeg|gif|webp|svg|pdf)$/.test(n)) return 'image';
  if (/\.(csv|xlsx|xls|json)$/.test(n)) return 'data';
  if (/\.(js|ts|py|go|java|sh|ps1|c|cpp|h)$/.test(n)) return 'code';
  if (/(纪要|会议|记录|meeting)/.test(n)) return 'note';
  if (/(设计|方案|报告|交付|图片)/.test(n)) return 'deliverable';
  return 'note';
}
function paintTree(node, depth) {
  const pad = '  '.repeat(depth);
  if (node.type === 'file') { console.log(pad + '- ' + node.name + '  ' + (node.size / 1024).toFixed(1) + ' KB'); return; }
  console.log(pad + '[ ' + (node.name || '/') + ' ]' + (node.files ? '  ' + node.files + ' 文件' : ''));
  (node.children || []).forEach((c) => paintTree(c, depth + 1));
}
function collectFiles(node, into) {
  if (node.type === 'file') { into.push({ id: node.id, path: node.path }); return; }
  (node.children || []).forEach((c) => collectFiles(c, into));
}
async function resolveRepo(cfg, nameOrId) {
  const d = await api(cfg, '/api/skill/repos');
  const items = d.items || [];
  let hit = items.find((r) => r.id === nameOrId || r.name === nameOrId);
  if (!hit) hit = items.find((r) => r.name.indexOf(nameOrId) >= 0);
  if (!hit) die('找不到仓库：' + nameOrId + '（可用：' + items.map((r) => r.name).join(' / ') + '）');
  return hit.id;
}

main().catch((e) => {
  if (e.status === 401) die('令牌无效或已过期，请到网页重新生成');
  if (e.status === 403) die('没有权限：' + (e.body && e.body.error ? e.body.error : ''));
  die(e.message || String(e));
});
