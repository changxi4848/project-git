'use strict';
/* 只读分析：项目文件夹结构 → 思维导图式结构样张
   用法：node tools/analyze-structure.js <dataDir> <projectName> [outDir]
   输出：P01-structure-draft.json / .html（不改产品代码、不改数据库） */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const dataDir = process.argv[2];
const projectName = process.argv[3] || 'P01-xingang-crm';
const outDir = process.argv[4] || path.join(ROOT, 'docs');
if (!dataDir) { console.error('用法: node tools/analyze-structure.js <dataDir> <projectName> [outDir]'); process.exit(1); }

const db = new DatabaseSync(path.join(dataDir, 'app.db'));
const project = db.prepare('SELECT id,name FROM projects WHERE name = ?').get(projectName);
if (!project) { console.error('找不到项目：' + projectName); process.exit(1); }
const rows = db.prepare('SELECT * FROM files WHERE project_id = ? AND deleted_at IS NULL ORDER BY path').all(project.id);
const blobRoot = path.join(dataDir, 'blobs');

const TEXT_EXT = new Set(['md', 'markdown', 'txt', 'csv', 'json', 'yml', 'yaml', 'html', 'css', 'js', 'ts', 'py', 'go', 'java', 'sh', 'ps1', 'sql', 'xml']);
const extOf = (n) => { const m = /\.([A-Za-z0-9]{1,8})$/.exec(n); return m ? m[1].toLowerCase() : ''; };
function blobPath(sha) { return sha ? path.join(blobRoot, sha.slice(0, 2), sha.slice(2, 4), sha) : ''; }
function readText(f) {
  const ext = extOf(f.name);
  if (!TEXT_EXT.has(ext) || !f.sha256) return null;
  try {
    const p = blobPath(f.sha256);
    if (!fs.existsSync(p)) return null;
    return fs.readFileSync(p).slice(0, 12000).toString('utf8');
  } catch (e) { return null; }
}
function cleanText(text) {
  if (!text) return { title: '', body: '' };
  let t = String(text);
  let fmTitle = '';
  const fm = /^---\s*\n([\s\S]*?)\n---\s*\n?/.exec(t);
  if (fm) {
    const mt = /(^|\n)\s*title\s*:\s*(.+)/.exec(fm[1]);
    if (mt) fmTitle = mt[2].trim().replace(/^["']|["']$/g, '');
    t = t.slice(fm[0].length);
  }
  let h1 = '';
  const mh = /^\s*#\s+(.+)$/m.exec(t);
  if (mh) h1 = mh[1].trim().replace(/[#*`]/g, '');
  const lines = t.split(/\r?\n/).map((x) => x.trim());
  let para = '';
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (!ln) continue;
    if (/^#{1,6}\s/.test(ln)) continue;
    if (/^\|/.test(ln)) continue;
    if (/^[\[\]{}]/.test(ln)) continue;
    para = ln.replace(/^[-*+]\s+/, '').replace(/[#>*`_]{2,}/g, '').replace(/\s+/g, ' ').trim();
    if (para) break;
  }
  return { title: fmTitle || h1, body: para };
}
function firstHeading(text) { return cleanText(text).title.slice(0, 60); }
function excerpt(text) { return cleanText(text).body.slice(0, 160); }

const FOLDER_LABEL = {
  '00-inception': '立项与启动', '01-requirements': '需求与验收标准', '02-iterations': '迭代交付过程',
  '03-work': '研发与实现', '04-quality': '质量与测试', '05-release': '发布与上线',
  '06-meetings': '会议记录', '07-reports': '进展报告', '08-governance': '治理与规范',
  '09-deliverables': '交付物', '10-archive': '归档', 'attachments': '附件', 'expected': '预期基线', 'views': '视图与模板',
};
const INFO_FILE = /(README|章程|需求|计划|验收|报告|决策|复盘|总结|说明|方案|立项|里程碑|风险|规范|配置|策略|定位|渠道|预算|排期|清单|合同|报价|脚本|文案|物料|洞察|纪要|brief)/i;

const files = rows.map((r) => {
  const text = readText(r);
  return {
    id: r.id, path: r.path, name: r.name, ext: extOf(r.name), dir: r.dir, size: r.size,
    text, parseable: text != null, heading: firstHeading(text || ''), excerpt: excerpt(text || ''),
    info: INFO_FILE.test(r.name),
  };
});

function pointsOf(list, max) {
  const info = list.filter((f) => f.info && f.parseable && f.excerpt).sort((a, b) => b.excerpt.length - a.excerpt.length);
  const used = new Set();
  const pts = [];
  for (const f of info) {
    if (pts.length >= max) break;
    if (used.has(f.id)) continue;
    used.add(f.id);
    pts.push({ text: (f.heading || f.name) + '：' + f.excerpt.slice(0, 90), source: f.path });
  }
  if (!pts.length) {
    const sample = list.slice(0, 3).map((f) => f.name).join('、');
    pts.push({ text: '包含 ' + list.length + ' 个文件，如：' + sample + (list.length > 3 ? ' 等' : ''), source: (list[0] || {}).path || '' });
  }
  return pts;
}
function jsonSummary(text) {
  try {
    const j = JSON.parse(String(text).replace(/^\uFEFF/, ''));
    const parts = [];
    if (j.name) parts.push(j.name);
    if (j.client) parts.push('客户：' + j.client);
    if (j.status) parts.push('状态：' + j.status);
    if (j.methodology) parts.push(j.methodology);
    if (j.project_type) parts.push(j.project_type);
    if (j.description) parts.push(String(j.description).slice(0, 60));
    if (parts.length) return parts.join(' · ');
  } catch (e) {}
  return '';
}
function joinTitle(title, body) {
  const t = String(title || '').trim();
  const b = String(body || '').trim();
  if (!t) return b;
  if (!b) return t;
  return (b.indexOf(t) >= 0 ? '' : t + '：') + b;
}
function csvSummary(text) {
  const lines = String(text).split(/\r?\n/).filter(Boolean);
  if (!lines.length) return '';
  const head = lines[0].split(',').slice(0, 5).map((x) => x.trim()).filter(Boolean).join(' / ');
  return '数据表：' + head + '（约 ' + Math.max(0, lines.length - 1) + ' 行）';
}
function summaryOf(list) {
  const readme = list.find((f) => /README|项目简介/i.test(f.name) && f.parseable && f.excerpt);
  if (readme) return joinTitle(readme.heading, readme.excerpt.slice(0, 110));
  // 优先 md/markdown 里有信息量的文档，而不是 csv/json
  const mds = list.filter((f) => /\.(md|markdown)$/i.test(f.name) && f.parseable && f.excerpt);
  const md = mds.find((f) => f.info) || mds[0];
  if (md) return joinTitle(md.heading, md.excerpt.slice(0, 110));
  const js = list.find((f) => f.ext === 'json' && f.parseable && jsonSummary(f.text));
  if (js) return jsonSummary(js.text);
  const csv = list.find((f) => f.ext === 'csv' && f.parseable && f.text);
  if (csv) return csvSummary(csv.text);
  const info = list.find((f) => f.info && f.parseable && f.excerpt);
  if (info) return joinTitle(info.heading, info.excerpt.slice(0, 110));
  return '包含 ' + list.length + ' 个文件' + (list.some((f) => !f.parseable) ? '（含 Office/PDF/图片等二进制）' : '');
}

/* 树：项目 → 顶层目录 → 二级目录（子节点）；根目录文件单独一组 */
const root = { id: 'root', title: project.name, kind: 'root', children: [], files: [] };
const byTop = new Map();
files.forEach((f) => {
  const segs = f.path.split('/');
  const top = segs.length > 1 ? segs[0] : '（根目录文件）';
  if (!byTop.has(top)) byTop.set(top, []);
  byTop.get(top).push(f);
});
let nid = 0;
for (const [top, list] of byTop.entries()) {
  if (top === '（根目录文件）') {
    root.children.push({
      id: 'm' + String(++nid).padStart(2, '0'), title: '根目录文件', kind: 'module', folder: top,
      summary: summaryOf(list), keyPoints: pointsOf(list, 3),
      files: list, counts: { total: list.length, parseable: list.filter((f) => f.parseable).length, binary: list.filter((f) => !f.parseable).length },
      children: [],
    });
    continue;
  }
  const node = {
    id: 'm' + String(++nid).padStart(2, '0'),
    title: FOLDER_LABEL[top] || top.replace(/^\d+[-_]/, ''),
    folder: top, kind: 'module', children: [], files: list,
  };
  const subs = new Map();
  list.forEach((f) => {
    const segs = f.path.split('/');
    const sub = segs.length > 2 ? segs[1] : '';
    if (!sub) return;
    if (!subs.has(sub)) subs.set(sub, []);
    subs.get(sub).push(f);
  });
  if (subs.size >= 2 && subs.size <= 40) {
    for (const [sub, slist] of subs.entries()) {
      node.children.push({
        id: 'm' + String(++nid).padStart(2, '0'),
        title: sub, folder: top + '/' + sub, kind: 'sub', files: slist,
        summary: summaryOf(slist), keyPoints: pointsOf(slist, 2),
        counts: { total: slist.length, parseable: slist.filter((f) => f.parseable).length, binary: slist.filter((f) => !f.parseable).length },
        children: [],
      });
    }
  }
  node.summary = summaryOf(list);
  if (node.children.length >= 2) {
    const names = node.children.slice(0, 3).map((c) => c.title).join('、');
    node.summary = '含 ' + node.children.length + ' 个子部分（' + names + (node.children.length > 3 ? '…' : '') + '），共 ' + list.length + ' 个文件';
  }
  node.keyPoints = pointsOf(list, 4);
  node.counts = { total: list.length, parseable: list.filter((f) => f.parseable).length, binary: list.filter((f) => !f.parseable).length };
  root.children.push(node);
}
root.files = files;
root.counts = { total: files.length, parseable: files.filter((f) => f.parseable).length, binary: files.filter((f) => !f.parseable).length };
root.summary = summaryOf(files);
root.keyPoints = pointsOf(files, 4);

/* 跨模块引用（文本里出现其它文件的名字） */
const refs = [];
const modOf = new Map();
(function walk(n) { n.files.forEach((f) => modOf.set(f.path, n)); n.children.forEach(walk); })(root);
files.forEach((f) => {
  if (!f.parseable || !f.text) return;
  const from = modOf.get(f.path);
  files.forEach((g) => {
    if (g.path === f.path || !g.name || g.name.length < 5) return;
    if (f.text.indexOf(g.name) < 0) return;
    const to = modOf.get(g.path);
    if (!from || !to || to.id === from.id) return;
    if (refs.some((r) => r.from === from.id && r.to === to.id)) return;
    refs.push({ from: from.id, to: to.id, evidence: f.path + ' → ' + g.name });
  });
});

function flatten(n, out) { out.push(n); n.children.forEach((c) => flatten(c, out)); return out; }
const allNodes = flatten(root, []);
const total = files.length;
const stats = {
  files: total, parseable: files.filter((f) => f.parseable).length, binary: files.filter((f) => !f.parseable).length,
  topModules: root.children.filter((c) => c.kind === 'module').length,
  nodes: allNodes.length, maxNodeFiles: allNodes.reduce((a, n) => Math.max(a, n.files.length), 0),
  extensions: (function () { const e = {}; files.forEach((f) => { const k = f.ext || '(无)'; e[k] = (e[k] || 0) + 1; }); return e; })(),
};
const draft = { project: { id: project.id, name: project.name }, generatedAt: new Date().toISOString(), stats, tree: root, relations: refs.slice(0, 40) };

fs.mkdirSync(outDir, { recursive: true });
const jsonPath = path.join(outDir, 'P01-structure-draft.json');
fs.writeFileSync(jsonPath, JSON.stringify(draft, null, 2));

/* HTML：思维导图式（根在左，分支向右展开；点节点看要点/文件） */
const html = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>结构样张 · ${project.name}</title>
<style>
:root{--ink:#1F2A37;--ink2:#5B6673;--ink3:#98A5B1;--line:#D8E1EC;--bg:#F3F6FA;--acc:#1A6BD1}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:13px/1.55 "Microsoft YaHei",sans-serif}
header{padding:14px 22px;background:#fff;border-bottom:1px solid var(--line);display:flex;gap:16px;align-items:baseline;flex-wrap:wrap}
h1{font-size:17px;margin:0}.stat{font-size:11.5px;color:var(--ink2)}.stat b{color:var(--ink);font-size:13px}
main{display:grid;grid-template-columns:minmax(0,1fr) 390px;gap:12px;padding:12px 16px 20px}
.mind{background:#fff;border:1px solid var(--line);border-radius:10px;padding:16px;overflow:auto;height:calc(100vh - 110px)}
.tree,.tree ul{list-style:none;margin:0;padding:0;position:relative}
.tree>li{display:flex;align-items:center}
li{display:flex;align-items:center;position:relative;margin:4px 0}
li>ul{display:flex;flex-direction:column;margin-left:26px;position:relative}
li>ul::before{content:"";position:absolute;left:-14px;top:50%;height:calc(100% - 30px);transform:translateY(-50%);border-left:1px solid #DCE4EE}
li>ul>li::before{content:"";position:absolute;left:-14px;top:50%;width:14px;border-top:1px solid #DCE4EE}
.root > .n{background:#1A2E49;color:#fff;border-color:transparent}
.n{display:inline-block;min-width:170px;max-width:250px;background:#FBFDFF;border:1px solid var(--line);border-radius:9px;padding:7px 10px;cursor:pointer;transition:.15s;vertical-align:top}
.n:hover{border-color:#A9C4E4;box-shadow:0 3px 12px rgba(20,40,70,.08)}
.n.on{border-color:var(--acc);box-shadow:0 0 0 2px rgba(26,107,209,.15)}
.n .t{font-size:12.5px;font-weight:600;margin-bottom:2px}
.n .s{font-size:10.5px;color:var(--ink2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.n .m{font-size:9.5px;color:var(--ink3);margin-top:3px}
.n .kp{display:none}
.side{background:#fff;border:1px solid var(--line);border-radius:10px;padding:12px;height:calc(100vh - 110px);overflow:auto;position:sticky;top:10px}
.side h2{font-size:14px;margin:0 0 3px}.hint{font-size:10.5px;color:var(--ink3);margin-bottom:8px}
.kp{font-size:11.5px;color:var(--ink2);border-left:2px solid var(--acc);padding:2px 0 2px 7px;margin:5px 0}
.kp .src{display:block;font-size:9.5px;color:var(--ink3);word-break:break-all}
input.q{width:100%;padding:6px 8px;border:1px solid var(--line);border-radius:7px;margin:6px 0;font-size:12px}
.f{padding:4px 0;border-bottom:1px dashed #EEF2F7;font-size:11px}
.f .n2{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.f .b{font-size:9px;padding:0 4px;border-radius:4px;background:#EEF3F9;color:var(--ink3)}
.f .b.ok{background:#E9F5EE;color:#2F7D55}
.f .x{color:var(--ink3);font-size:9.5px}
.rel{margin-top:10px;font-size:11px;color:var(--ink2);border-top:1px solid var(--line);padding-top:8px}
</style></head><body>
<header><h1>结构样张 · ${project.name}</h1>
<span class="stat">文件 <b>${stats.files}</b></span><span class="stat">可解析 <b>${stats.parseable}</b></span>
<span class="stat">二进制 <b>${stats.binary}</b></span><span class="stat">顶层模块 <b>${stats.topModules}</b></span>
<span class="stat">单节点最多 <b>${stats.maxNodeFiles}</b> 文件</span><span class="stat">跨节点引用 <b>${draft.relations.length}</b></span></header>
<main><div class="mind"><ul class="tree root"><li><div class="n" data-id="root"><div class="t">${project.name}</div><div class="m">${stats.files} 个文件 · ${stats.topModules} 个模块</div></div><ul id="kids"></ul></li></ul></div>
<div class="side" id="side"><h2>点左侧节点</h2><div class="hint">查看该部分的要点、完整文件与原文摘录。</div></div></main>
<script>
const DATA = ${JSON.stringify({ root: draft.tree, relations: draft.relations })};
const byId = new Map();
function walk(n){ byId.set(n.id,n); (n.children||[]).forEach(walk); }
walk(DATA.root);
const kids = document.getElementById('kids');
function esc(s){return String(s==null?'':s).replace(/[&<>]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;'}[c];});}
function nodeHtml(n){
  var h = '<li><div class="n' + (n.id==='root'?'':'') + '" data-id="' + n.id + '">'
    + '<div class="t">' + esc(n.title) + '</div>'
    + '<div class="s">' + esc(n.summary || '') + '</div>'
    + '<div class="m">' + (n.counts?n.counts.total:n.files.length) + ' 个文件' + (n.counts&&n.counts.parseable!=null?(' · 可解析 ' + n.counts.parseable):'') + '</div></div>';
  if(n.children && n.children.length){ h += '<ul>' + n.children.map(nodeHtml).join('') + '</ul>'; }
  return h + '</li>';
}
kids.innerHTML = DATA.root.children.map(nodeHtml).join('');
var side = document.getElementById('side'), cur='root';
function paint(){
  var n = byId.get(cur); if(!n){return;}
  var h = '<h2>' + esc(n.title) + '</h2><div class="hint">' + esc(n.folder || '') + ' · ' + n.files.length + ' 个文件</div>';
  (n.keyPoints||[]).forEach(function(k){ h += '<div class="kp">' + esc(k.text) + '<span class="src">来源：' + esc(k.source) + '</span></div>'; });
  h += '<input class="q" id="q" placeholder="搜索这 ' + n.files.length + ' 个文件…"><div id="fl">';
  n.files.forEach(function(f){
    h += '<div class="f" data-name="' + esc(f.name) + '"><span class="n2" title="' + esc(f.path) + '">' + esc(f.name) + '</span><span class="b ' + (f.parseable?'ok':'') + '">' + (f.parseable?'文本':'二进制') + '</span>' + (f.excerpt?'<span class="x">' + esc(f.excerpt.slice(0,60)) + '</span>':'') + '</div>';
  });
  h += '</div>';
  if(DATA.relations.length){ h += '<div class="rel"><b>跨节点引用：</b><br>' + DATA.relations.slice(0,8).map(function(r){ var a=byId.get(r.from), b=byId.get(r.to); return esc(a?a.title:r.from) + ' → ' + esc(b?b.title:r.to); }).join('<br>') + '</div>'; }
  side.innerHTML = h;
  side.querySelector('#q').oninput = function(e){
    var q=e.target.value.trim().toLowerCase();
    Array.prototype.forEach.call(side.querySelectorAll('#fl .f'), function(el){ el.style.display = (!q || el.getAttribute('data-name').toLowerCase().indexOf(q)>=0)?'block':'none'; });
  };
}
Array.prototype.forEach.call(document.querySelectorAll('.n'), function(el){
  el.onclick = function(){ cur = el.getAttribute('data-id'); Array.prototype.forEach.call(document.querySelectorAll('.n'), function(x){x.classList.remove('on');}); el.classList.add('on'); paint(); };
});
document.querySelector('.n[data-id="root"]').classList.add('on');
paint();
</script></body></html>`;
const htmlPath = path.join(outDir, 'P01-structure-draft.html');
fs.writeFileSync(htmlPath, html);

console.log('项目:', project.name, '| 文件:', total, '| 可解析:', stats.parseable, '| 二进制:', stats.binary);
console.log('顶层模块:', stats.topModules, '| 节点数:', stats.nodes, '| 单节点最多:', stats.maxNodeFiles, '| 跨节点引用:', draft.relations.length);
root.children.forEach((m) => console.log('  -', m.title, '|', m.counts.total, '文件 |', (m.summary || '').slice(0, 60), m.children.length ? ('| 子节点 ' + m.children.length) : ''));
console.log('输出:', jsonPath);
console.log('输出:', htmlPath);
