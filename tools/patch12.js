'use strict';
/* 1) 拖动不再闪 2) 收起后一定能唤出 3) 左栏三个按钮接通 */
const fs = require('fs');
const W = 'D:/03_code_list/project-git-项目知识时间轴/desktop/web/';

let a = fs.readFileSync(W + 'app.js', 'utf8');

/* ---------- 1) 重绘节流 + 尺寸未变不重设 ---------- */
a = a.replace(`function resize() {
  dpr = window.devicePixelRatio || 1;
  W = canvas.clientWidth; H = canvas.clientHeight;
  canvas.width = W * dpr; canvas.height = H * dpr;
}`,
`function resize() {
  dpr = window.devicePixelRatio || 1;
  const nw = canvas.clientWidth, nh = canvas.clientHeight;
  if (nw === W && nh === H && canvas.width === Math.round(nw * dpr)) return false;
  W = nw; H = nh;
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  return true;
}

let drawQueued = false;
function scheduleDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => { drawQueued = false; draw(); });
}`);

a = a.replace("const ro = new ResizeObserver(() => { resize(); if (window.__PG_DRAGGING__) { draw(); return; } applyRails(); if (userMovedCam) draw(); else fit(true); });",
"const ro = new ResizeObserver(() => { resize(); if (window.__PG_DRAGGING__) { scheduleDraw(); return; } applyRails(); if (userMovedCam) scheduleDraw(); else fit(true); });");
a = a.replace("  resize();\n  if (!window.__PG_DRAGGING__) draw();\n  return { vw, l, r };",
"  resize();\n  if (!window.__PG_DRAGGING__) scheduleDraw();\n  return { vw, l, r };");

/* ---------- 2) 收起后由 JS 造一个固定展开按钮，绕开所有 CSS 变量 ---------- */
const COL_START = a.indexOf('  const col = document.getElementById(\'right-collapse\');');
const COL_END = a.indexOf('  if (open) open.onclick', COL_START);
if (COL_START > 0 && COL_END > COL_START) {
  const BLOCK = `  const col = document.getElementById('right-collapse');
  function showReopen() {
    let btn = document.getElementById('pg-reopen');
    if (!btn) {
      btn = document.createElement('div');
      btn.id = 'pg-reopen';
      btn.textContent = '⟨';
      btn.title = '展开右栏';
      btn.style.cssText = 'position:fixed;right:0;top:50%;transform:translateY(-50%);width:24px;height:72px;' +
        'display:flex;align-items:center;justify-content:center;background:#EEF3FA;border:1px solid #D7E1EE;' +
        'border-right:0;border-radius:10px 0 0 10px;color:#1F3A5F;font-size:14px;cursor:pointer;z-index:9999;' +
        'box-shadow:-2px 0 10px rgba(16,24,40,.08)';
      btn.onclick = () => reopen();
      document.body.appendChild(btn);
    }
    btn.style.display = 'flex';
  }
  function reopen() {
    right.classList.remove('collapsed');
    right.style.display = '';
    const b = document.getElementById('pg-reopen');
    if (b) b.style.display = 'none';
    if (sr) sr.style.display = '';
    if (open) open.classList.add('hidden');
    setTimeout(() => { resize(); fit(true); }, 80);
  }
  if (col) col.onclick = () => {
    right.classList.add('collapsed');
    right.style.display = 'none';
    if (sr) sr.style.display = 'none';
    showReopen();
    setTimeout(() => { resize(); fit(true); }, 80);
  };
`;
  a = a.slice(0, COL_START) + BLOCK + a.slice(COL_END);
}

// 旧的 open.onclick 换成 reopen()（避免两套逻辑）
a = a.replace(/  if \(open\) open\.onclick = \(\) => \{[\s\S]*?\n  \};/, '  if (open) open.onclick = () => reopen();');

/* ---------- 3) 左栏按钮接通 ---------- */
if (!a.includes('rail-search')) {
  a += `

/* ================= 左栏按钮 ================= */
window.addEventListener('DOMContentLoaded', () => {
  const rs = document.getElementById('rail-search');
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
  };

  const rr = document.getElementById('rail-recent');
  if (rr) rr.onclick = () => {
    const vn = S.nodes.filter((n) => n.project === curProject && n.status !== 'deleted');
    if (!vn.length) return toast('这个项目还没有记录');
    const latest = vn.slice().sort((p, q) => String(q.content_at).localeCompare(String(p.content_at)))[0];
    select(latest.id); switchRight('detail'); focusNode(latest.id);
    toast('最近改动：' + latest.title);
  };

  const ri = document.getElementById('rail-inbox');
  if (ri) ri.onclick = () => {
    const vn = S.nodes.filter((n) => n.project === curProject && n.status !== 'deleted');
    const noSrc = vn.filter((n) => !n.source || !n.source.file);
    const badge = document.getElementById('inbox-n');
    if (badge) badge.textContent = noSrc.length ? String(noSrc.length) : '';
    if (!noSrc.length) return toast('没有待归类的条目');
    select(noSrc[0].id); switchRight('detail'); focusNode(noSrc[0].id);
    toast('待归类 ' + noSrc.length + ' 条（没有出处的条目）');
  };

  // 初始化待归类计数
  const vn0 = S.nodes.filter((n) => n.project === curProject && n.status !== 'deleted');
  const n0 = vn0.filter((n) => !n.source || !n.source.file).length;
  const b0 = document.getElementById('inbox-n');
  if (b0) b0.textContent = n0 ? String(n0) : '';
});

function focusNode(id) {
  const it = model.byId.get(id);
  if (!it) return;
  cam.x = W / 2 - it.x * cam.k;
  cam.y = H / 2 - it.y * cam.k;
  animateCam({ k: cam.k, x: cam.x, y: cam.y });
}
`;
}
fs.writeFileSync(W + 'app.js', a);
console.log('flicker/reopen/rail done');
