'use strict';
/* 1/2 拖动不闪不跳 · 3 待归类 · 4 删上下游 · 5 搜索可用 · 6 新建项目 · 7 AI 厂商预设 */
const fs = require('fs');
const W = 'D:/03_code_list/project-git-项目知识时间轴/desktop/web/';

let a = fs.readFileSync(W + 'app.js', 'utf8');

/* ---------- 1) 拖动期间完全不 resize（避免清屏闪） ---------- */
a = a.replace("const ro = new ResizeObserver(() => { resize(); if (window.__PG_DRAGGING__) { scheduleDraw(); return; } applyRails(); if (userMovedCam) scheduleDraw(); else fit(true); });",
"let afterDrag = 0;\nconst ro = new ResizeObserver(() => { if (window.__PG_DRAGGING__) { return; } if (Date.now() < afterDrag) { return; } resize(); applyRails(); if (userMovedCam) scheduleDraw(); else fit(true); });");

/* ---------- 2) 松手后只做一次动画，且不被 RO 打断 ---------- */
a = a.replace("        window.__PG_DRAGGING__ = false;\n        fit(true);",
"        window.__PG_DRAGGING__ = false;\n        afterDrag = Date.now() + 420;\n        resize();\n        fit(true);");

/* ---------- 3) 待归类：只认"没有出处且没有摘要"的条目，并列出清单 ---------- */
a = a.replace(`  const ri = document.getElementById('rail-inbox');
  if (ri) ri.onclick = () => {
    const vn = S.nodes.filter((n) => n.project === curProject && n.status !== 'deleted');
    const noSrc = vn.filter((n) => !n.source || !n.source.file);
    const badge = document.getElementById('inbox-n');
    if (badge) badge.textContent = noSrc.length ? String(noSrc.length) : '';
    if (!noSrc.length) return toast('没有待归类的条目');
    select(noSrc[0].id); switchRight('detail'); focusNode(noSrc[0].id);
    toast('待归类 ' + noSrc.length + ' 条（没有出处的条目）');
  };`,
`  const ri = document.getElementById('rail-inbox');
  if (ri) ri.onclick = () => {
    const vn = S.nodes.filter((n) => n.project === curProject && n.status !== 'deleted');
    const pending = vn.filter((n) => (!n.source || !n.source.file) && !String(n.summary || '').trim());
    const badge = document.getElementById('inbox-n');
    if (badge) badge.textContent = pending.length ? String(pending.length) : '';
    switchRight('detail');
    const body = document.getElementById('p-body');
    const title = document.getElementById('p-title');
    const meta = document.getElementById('p-meta');
    if (title) title.textContent = pending.length ? '待归类 ' + pending.length + ' 条' : '没有待归类条目';
    if (meta) meta.textContent = '既没有出处原文、也没有简介的条目';
    if (body) {
      body.innerHTML = '';
      if (!pending.length) {
        body.appendChild(div('summary', '全部条目都有出处或简介。'));
      } else {
        pending.forEach((n) => {
          const row = document.createElement('div');
          row.className = 'rel-row';
          row.style.cursor = 'pointer';
          row.innerHTML = '<span class="rel-name">' + esc2(n.title) + '</span>';
          row.onclick = () => { select(n.id); focusNode(n.id); };
          body.appendChild(row);
        });
      }
    }
    const panel = document.getElementById('panel');
    if (panel) panel.classList.remove('hidden');
  };`);

/* 初始化计数同口径 */
a = a.replace("  const n0 = vn0.filter((n) => !n.source || !n.source.file).length;",
"  const n0 = vn0.filter((n) => (!n.source || !n.source.file) && !String(n.summary || '').trim()).length;");

/* ---------- 4) 详情里删掉「与上下节点的联系」 ---------- */
a = a.replace(/  \/\/ 与上下节点的联系[\s\S]*?body\.appendChild\(relBox\);\n/, '');

/* ---------- 5) 全局搜索：本地搜，出清单 ---------- */
a = a.replace(`  const rs = document.getElementById('rail-search');
  if (rs) rs.onclick = async () => {
    const q = prompt('搜索条目标题、摘要或原文：');
    if (!q) return;
    try {
      const r = await window.api.search({ q, project: curProject });
      const list = (r && (r.hits || r.items || r.results)) || [];
      if (!list.length) return toast('没有匹配结果');
      const first = list[0];
      const id = first.id || first.nodeId;
      if (id) { select(id); switchRight('detail'); focusNode(id); }
      toast('找到 ' + list.length + ' 条，已跳到第一条');
    } catch (e) { toast('搜索失败：' + e.message); }
  };`,
`  const rs = document.getElementById('rail-search');
  if (rs) rs.onclick = () => {
    const q = (prompt('搜索条目标题、简介或原文片段：') || '').trim();
    if (!q) return;
    const vn = S.nodes.filter((n) => n.project === curProject && n.status !== 'deleted');
    const low = q.toLowerCase();
    const hits = vn.filter((n) => (
      String(n.title || '').toLowerCase().includes(low) ||
      String(n.summary || '').toLowerCase().includes(low) ||
      String((n.extra && n.extra['理由']) || '').toLowerCase().includes(low) ||
      String((n.source && n.source.excerpt) || '').toLowerCase().includes(low)
    ));
    switchRight('detail');
    const title = document.getElementById('p-title');
    const meta = document.getElementById('p-meta');
    const body = document.getElementById('p-body');
    if (title) title.textContent = hits.length ? '搜索「' + q + '」· ' + hits.length + ' 条' : '没有匹配「' + q + '」';
    if (meta) meta.textContent = '标题 / 简介 / 理由 / 原文片段';
    if (body) {
      body.innerHTML = '';
      hits.forEach((n) => {
        const row = document.createElement('div');
        row.className = 'rel-row';
        row.style.cursor = 'pointer';
        row.innerHTML = '<span class="rel-tag">' + (TYPE_NAME[n.type] || n.type) + '</span><span class="rel-name">' + esc2(n.title) + '</span>';
        row.onclick = () => { select(n.id); focusNode(n.id); };
        body.appendChild(row);
      });
      if (!hits.length) body.appendChild(div('summary', '换个词试试，或检查是否在当前项目里。'));
    }
    const panel = document.getElementById('panel');
    if (panel) panel.classList.remove('hidden');
  };`);

/* ---------- 6) 左栏「＋」新建项目 ---------- */
if (!a.includes('rail-new')) {
  a = a.replace("  const rs = document.getElementById('rail-search');",
`  const rnAdd = document.getElementById('rail-new');
  if (rnAdd) rnAdd.onclick = async () => {
    const name = (prompt('新项目名称：') || '').trim();
    if (!name) return;
    const r = await window.api.createProject({ name });
    if (r.error) return toast(r.error);
    S = await window.api.state();
    setProject(r.id);
    toast('已新建：' + r.name);
  };

  const rs = document.getElementById('rail-search');`);
}
fs.writeFileSync(W + 'app.js', a);
console.log('items 1-6 patched');
