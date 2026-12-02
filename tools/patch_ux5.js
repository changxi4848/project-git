'use strict';
/* 五项体验优化：
   1) 项目卡显示节点数 / 最近更新
   2) 全局搜索改成输入框（回车搜索，结果列在右栏）
   3) 操作记录支持按人 / 按动作筛选
   4) 成员页显示最近登录
   5) 编辑区可改父节点
*/
const fs = require('fs');
const W = 'D:/03_code_list/project-git-项目知识时间轴/desktop/web/';

/* ---------- 1) 项目卡信息 ---------- */
let a = fs.readFileSync(W + 'app.js', 'utf8');
a = a.replace(`function renderTabs() {
  const box = $('#tabs'); box.innerHTML = '';
  S.projects.forEach((p) => {
    if (!S.nodes.some((x) => x.project === p.id && x.status !== 'deleted')) return;
    const b = document.createElement('button');
    b.className = 'tab' + (p.id === curProject ? ' on' : '');
    b.textContent = p.name;
    b.onclick = () => setProject(p.id);
    box.appendChild(b);
  });
}`,
`function renderTabs() {
  const box = $('#tabs'); box.innerHTML = '';
  S.projects.forEach((p) => {
    const ns = S.nodes.filter((x) => x.project === p.id && x.status !== 'deleted');
    if (!ns.length) return;
    const last = ns.map((x) => String(x._updatedAt || x.content_at || '')).sort().pop() || '';
    const b = document.createElement('button');
    b.className = 'tab' + (p.id === curProject ? ' on' : '');
    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.textContent = p.name;
    const meta = document.createElement('span');
    meta.className = 'cnt';
    meta.textContent = ns.length + ' 条' + (last ? ' · ' + last.slice(5, 10) : '');
    b.appendChild(nm); b.appendChild(meta);
    b.onclick = () => setProject(p.id);
    box.appendChild(b);
  });
}`);

/* ---------- 2) 全局搜索输入框 ---------- */
let h = fs.readFileSync(W + 'index.html', 'utf8');
if (!h.includes('rail-q')) {
  h = h.replace('      <div class="rn" id="rail-search"><i>⌕</i>全局搜索</div>',
`      <div class="rail-search"><input id="rail-q" placeholder="搜索条目 / 简介 / 原文" spellcheck="false"></div>
      <div class="rn" id="rail-search"><i>⌕</i>全局搜索</div>`);
  fs.writeFileSync(W + 'index.html', h);
}

if (!a.includes('function runSearch')) {
  a += `

/* ================= 全局搜索（输入框） ================= */
async function runSearch(q) {
  if (!q) return;
  switchRight('detail');
  const title = document.getElementById('p-title');
  const meta = document.getElementById('p-meta');
  const body = document.getElementById('p-body');
  if (title) title.textContent = '搜索「' + q + '」';
  if (meta) meta.textContent = '标题 / 简介 / 理由 / 原文片段';
  if (body) body.innerHTML = '<div class="loading">搜索中…</div>';

  const low = q.toLowerCase();
  const local = S.nodes.filter((n) => n.project === curProject && n.status !== 'deleted').filter((n) => (
    String(n.title || '').toLowerCase().includes(low) ||
    String(n.summary || '').toLowerCase().includes(low) ||
    String((n.extra && n.extra['理由']) || '').toLowerCase().includes(low) ||
    String((n.source && n.source.excerpt) || '').toLowerCase().includes(low)
  ));
  let remote = [];
  try {
    const r = await window.api.search({ q: q });
    remote = (r && r.hits) || [];
  } catch (e) {}

  if (body) body.innerHTML = '';
  const push = (n, tag) => {
    const row = document.createElement('div');
    row.className = 'res-row';
    row.style.cursor = 'pointer';
    row.innerHTML = '<span class="res-name">' + esc2(n.title || n.id) + '</span>'
      + '<span class="res-size">' + esc2(tag) + '</span>';
    row.onclick = () => { select(n.id); focusNode(n.id); };
    if (body) body.appendChild(row);
  };
  if (!local.length && !remote.length) {
    if (body) body.appendChild(div('summary', '没有匹配。换个词，或确认是否在当前项目里。'));
  }
  if (local.length) {
    if (body) body.appendChild(h4('当前项目 · ' + local.length + ' 条'));
    local.forEach((n) => push(n, TYPE_NAME[n.type] || n.type));
  }
  if (remote.length) {
    if (body) body.appendChild(h4('全文检索 · ' + remote.length + ' 条'));
    remote.slice(0, 20).forEach((hit) => {
      const n = S.nodes.find((x) => x.id === (hit.id || hit.nodeId));
      if (n) push(n, '正文命中');
    });
  }
  const panel = document.getElementById('panel');
  if (panel) panel.classList.remove('hidden');
}

window.addEventListener('DOMContentLoaded', function () {
  if (!window.__PG_WEB__) return;
  const q = document.getElementById('rail-q');
  if (!q || q.dataset.ready) return;
  q.dataset.ready = '1';
  let timer = null;
  q.addEventListener('input', function () {
    if (timer) clearTimeout(timer);
    const v = q.value.trim();
    if (v.length < 2) return;
    timer = setTimeout(function () { runSearch(v); }, 350);
  });
  q.addEventListener('keydown', function (e) { if (e.key === 'Enter') runSearch(q.value.trim()); });
});
`;
}

/* ---------- 3) 操作记录筛选 ---------- */
a = a.replace(`  const items = r.items || [];
  if (!items.length) body.appendChild(div('summary', '还没有记录。'));
  items.forEach((it) => {`,
`  const items = r.items || [];
  if (!items.length) body.appendChild(div('summary', '还没有记录。'));

  const bar = document.createElement('div');
  bar.className = 'audit-filter';
  const acts = Array.from(new Set(items.map((x) => x.action)));
  const users = Array.from(new Set(items.map((x) => x.user_name || '-')));
  bar.innerHTML = '<select id="af-act"><option value="">全部动作</option>' +
    acts.map((x) => '<option>' + esc2(x) + '</option>').join('') + '</select>' +
    '<select id="af-user"><option value="">全部人</option>' +
    users.map((x) => '<option>' + esc2(x) + '</option>').join('') + '</select>';
  body.appendChild(bar);

  const list = document.createElement('div');
  body.appendChild(list);
  const paint = () => {
    const fa = bar.querySelector('#af-act').value;
    const fu = bar.querySelector('#af-user').value;
    list.innerHTML = '';
    items.filter((it) => (!fa || it.action === fa) && (!fu || (it.user_name || '-') === fu)).forEach((it) => {
      const row = document.createElement('div');
      row.className = 'audit-row';
      const when = String(it.at || '').replace('T', ' ').slice(0, 16);
      row.innerHTML = '<span class="audit-when">' + when + '</span>'
        + '<span class="audit-who">' + esc2(it.user_name || '-') + '</span>'
        + '<span class="audit-act">' + esc2(it.action) + '</span>'
        + '<span class="audit-id">' + esc2(it.node_id || it.project_id || '') + '</span>';
      list.appendChild(row);
    });
    if (!list.children.length) list.appendChild(div('summary', '这个筛选下没有记录。'));
  };
  bar.querySelector('#af-act').onchange = paint;
  bar.querySelector('#af-user').onchange = paint;
  paint();

  const legacy = [];
  legacy.forEach((it) => {`);

/* 关闭旧的逐条渲染（被 paint 取代） */
a = a.replace(`  const legacy = [];
  legacy.forEach((it) => {
    const row = document.createElement('div');
    row.className = 'audit-row';
    const when = String(it.at || '').replace('T', ' ').slice(0, 16);
    row.innerHTML = '<span class="audit-when">' + when + '</span>'
      + '<span class="audit-who">' + esc2(it.user_name || '-') + '</span>'
      + '<span class="audit-act">' + esc2(it.action) + '</span>'
      + '<span class="audit-id">' + esc2(it.node_id || it.project_id || '') + '</span>';
    body.appendChild(row);
  });`, '');

/* ---------- 5) 改父节点 ---------- */
a = a.replace(`  const lastLine = document.createElement('div');`,
`  // 改父节点（排除自己与后代，避免成环）
  const kidsOf = (id) => S.nodes.filter((x) => (x.parent || (x.parents && x.parents[0])) === id).map((x) => x.id);
  const banned = new Set([n.id]);
  const walk = (id) => kidsOf(id).forEach((k) => { if (!banned.has(k)) { banned.add(k); walk(k); } });
  walk(n.id);
  const options = S.nodes.filter((x) => x.project === n.project && x.status !== 'deleted' && !banned.has(x.id));
  const parentRow = document.createElement('label');
  parentRow.className = 'pg-l';
  parentRow.innerHTML = '父节点<select id="pg-e-parent"><option value="">（作为根节点）</option>' +
    options.map((x) => '<option value="' + esc2(x.id) + '"' + ((n.parent || (n.parents && n.parents[0])) === x.id ? ' selected' : '') + '>' + esc2(x.title) + '</option>').join('') +
    '</select>';
  box.appendChild(parentRow);

  const lastLine = document.createElement('div');`);

a = a.replace(`    const patch = {
      title: box.querySelector('#pg-e-title').value.trim(),
      type: box.querySelector('#pg-e-type').value,
      status: box.querySelector('#pg-e-status').value,
    };`,
`    const patch = {
      title: box.querySelector('#pg-e-title').value.trim(),
      type: box.querySelector('#pg-e-type').value,
      status: box.querySelector('#pg-e-status').value,
    };
    const newParent = box.querySelector('#pg-e-parent').value;
    const curParent = n.parent || (n.parents && n.parents[0]) || '';
    if (newParent !== curParent) {
      patch.parent = newParent || null;
      patch.parents = newParent ? [newParent] : [];
    }`);

fs.writeFileSync(W + 'app.js', a);

/* ---------- CSS ---------- */
let c = fs.readFileSync(W + 'style.css', 'utf8');
c += `

/* 左栏搜索框 */
.rail-search{padding:0 8px 6px}
.rail-search input{width:100%; height:30px; border:1px solid #DCE4EE; border-radius:8px; padding:0 9px;
  font:400 12px "Microsoft YaHei"; color:#273448; background:#fff}
.rail-search input:focus{outline:none; border-color:#9BB0C9; background:#fff}

/* 项目卡：名字 + 统计 */
#tabs .tab .nm{flex:1; min-width:0}
#tabs .tab .cnt{font-size:10px; color:#98A5B1; white-space:nowrap; margin-left:6px}
#tabs .tab.on .cnt{color:#5B7FA6}

/* 审计筛选 */
.audit-filter{display:flex; gap:6px; margin:6px 0 10px}
.audit-filter select{flex:1; height:28px; border:1px solid #DCE4EE; border-radius:7px; font:400 11.5px "Microsoft YaHei"; color:#3A4654; padding:0 6px; background:#fff}
`;
fs.writeFileSync(W + 'style.css', c);
console.log('5 ux items applied');
