'use strict';
/* 7 条反馈一次性落地 */
const fs = require('fs');
const W = 'D:/03_code_list/project-git-项目知识时间轴/desktop/web/';
const D = 'D:/03_code_list/project-git-项目知识时间轴/desktop/';

/* ---------- 1) 卡片：类型移右下、日期放大、标题占满 ---------- */
let s = fs.readFileSync(W + 'app.js', 'utf8');
const a0 = s.indexOf('function drawCard(it, hot) {');
const a1 = s.indexOf('function hexA(');
const CARD = `function drawCard(it, hot) {
  const { x, y, w, h, n } = it;
  const dead = n.status === 'abandoned' || n.status === 'superseded';
  const col = dead ? '#B9C2CB' : (COLOR[n.type] || '#8A97A5');
  const x0 = x - w / 2, y0 = y - h / 2, r = 10;
  const two = h >= 110;
  const padX = x0 + 16, innerW = w - 32;

  ctx.save(); ctx.fillStyle = 'rgba(16,24,40,0.06)';
  roundRect(x0 + 1, y0 + 4, w, h, r); ctx.fill(); ctx.restore();
  roundRect(x0, y0, w, h, r);
  ctx.fillStyle = dead ? '#FBFCFD' : '#FFFFFF'; ctx.fill();
  ctx.lineWidth = hot ? 2.2 : 1.2;
  ctx.strokeStyle = dead ? '#D5DCE4' : '#D9E1EA';
  if (dead) ctx.setLineDash([5, 4]);
  ctx.stroke(); ctx.setLineDash([]);

  ctx.fillStyle = col;
  roundRect(x0 + 1, y0 + 10, 4, h - 20, 2); ctx.fill();

  // 状态（右上）
  const stLabel = n.status === 'abandoned' ? '已放弃' : (n.status === 'superseded' ? '已取代' : (n.status === 'draft' ? '草稿' : ''));
  if (stLabel) {
    ctx.font = '600 11.5px "Microsoft YaHei"';
    const sw = ctx.measureText(stLabel).width;
    const sx = x0 + w - 14;
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.beginPath(); ctx.arc(sx - sw - 8, y0 + 20, 3, 0, 7);
    ctx.fillStyle = '#B9C2CB'; ctx.fill();
    ctx.fillStyle = '#7C8794';
    ctx.fillText(stLabel, sx, y0 + 20.5);
    ctx.textAlign = 'left';
  }

  // 标题：占满宽度
  const titleTop = y0 + 14;
  ctx.font = '700 18px "Microsoft YaHei"';
  const lines = wrapText(n.title || '未命名节点', innerW, '700 18px "Microsoft YaHei"', two ? 2 : 1);
  ctx.fillStyle = dead ? '#8A939D' : '#172033';
  ctx.textAlign = 'left'; ctx.textBaseline = 'top';
  lines.forEach((ln, i) => ctx.fillText(ln, padX, titleTop + i * 25));

  // 底行：日期（左，与类型同高）
  const metaY = y0 + h - 17;
  ctx.font = '600 14px "Microsoft YaHei"';
  ctx.fillStyle = '#475467';
  ctx.textBaseline = 'middle';
  const dateStr = two ? String(n.content_at || '') : String(n.content_at || '').slice(5);
  ctx.fillText(dateStr, padX, metaY);

  // 类型胶囊（右下）
  const tname = TYPE_NAME[n.type] || n.type;
  ctx.font = '600 13px "Microsoft YaHei"';
  const tw = ctx.measureText(tname).width + 16;
  const th = 20;
  const tx = x0 + w - 14 - tw;
  roundRect(tx, metaY - th / 2, tw, th, 5);
  ctx.fillStyle = hexA(col, dead ? 0.05 : 0.13); ctx.fill();
  ctx.fillStyle = dead ? '#9AA5B1' : col;
  ctx.textAlign = 'center';
  ctx.fillText(tname, tx + tw / 2, metaY + 0.5);
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
}

`;
s = s.slice(0, a0) + CARD + s.slice(a1);

/* ---------- 3) 衔接文字放大 ---------- */
s = s.replace("ctx.font = '500 12.5px \"Microsoft YaHei\"';", "ctx.font = '600 14px \"Microsoft YaHei\"';");

/* ---------- 4) 详情：去掉上下游，简介可编辑 ---------- */
const r0 = s.indexOf("  // 简介\n  body.appendChild(h4('简介'));");
const r1 = s.indexOf("  // 出处");
if (r0 > 0 && r1 > r0) {
  const NEW = `  // 简介（可编辑）
  body.appendChild(h4('简介'));
  const ta = document.createElement('textarea');
  ta.className = 'p-sum';
  ta.value = n.summary || '';
  ta.rows = 4;
  body.appendChild(ta);
  const saveRow = document.createElement('div');
  saveRow.className = 'btn-row';
  const saveBtn = document.createElement('button');
  saveBtn.className = 'btn primary small';
  saveBtn.textContent = '保存简介';
  saveBtn.onclick = async () => {
    const val = ta.value;
    const r = await window.api.edit({ id: n.id, op: 'summary', summary: val });
    if (r && r.error) { toast(r.error); return; }
    n.summary = val;
    toast('已保存');
    rebuild(true);
  };
  saveRow.appendChild(saveBtn);
  body.appendChild(saveRow);

`;
  s = s.slice(0, r0) + NEW + s.slice(r1);
}

/* ---------- 6) rebuild 不再每次 fit ---------- */
s = s.replace('function rebuild() {', 'function rebuild(keepCam) {');
s = s.replace('  draw(); fit();\n}', '  draw();\n  if (!keepCam) fit();\n}');
s = s.replace("    rebuild,\n", "    rebuild: (keep) => rebuild(keep !== false),\n");

fs.writeFileSync(W + 'app.js', s);

/* ---------- 2) 右栏互斥 + 更小最小宽 ---------- */
let c = fs.readFileSync(W + 'style.css', 'utf8');
c += `

/* 右栏：同一时刻只显示一个面板 */
#panel.hidden{display:none !important}
#ask[hidden]{display:none !important}
.right{min-width:280px}
#panel textarea.p-sum{width:100%; box-sizing:border-box; margin:6px 0 8px; padding:8px 10px; border:1px solid #DCE4EE;
  border-radius:8px; font:400 13px/1.6 "Microsoft YaHei"; color:#273448; resize:vertical; background:#FBFCFE}
#panel textarea.p-sum:focus{outline:none; border-color:#9BB0C9; background:#fff}
`;
fs.writeFileSync(W + 'style.css', c);

/* ---------- 5) 调试面板重复绑定 + 拖动偏差 ---------- */
let d = fs.readFileSync(W + 'debug-panel.js', 'utf8');
d = d.replace("  function build() {\n    const root = $('#dbg');\n    if (!root) return;",
              "  function build() {\n    const root = $('#dbg');\n    if (!root) return;\n    if (root.dataset.built === '1') { root.classList.remove('hidden'); return; }\n    root.dataset.built = '1';");
d = d.replace("      const r = root.getBoundingClientRect();\n      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };\n      root.style.right = 'auto'; root.style.bottom = 'auto';\n      root.style.left = r.left + 'px'; root.style.top = r.top + 'px';",
"      const stage = document.querySelector('.stage');\n      const sr = stage ? stage.getBoundingClientRect() : { left: 0, top: 0 };\n      const r = root.getBoundingClientRect();\n      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top, sr };\n      root.style.right = 'auto'; root.style.bottom = 'auto';\n      root.style.left = (r.left - sr.left) + 'px'; root.style.top = (r.top - sr.top) + 'px';");
d = d.replace("      const x = Math.max(4, Math.min(window.innerWidth - root.offsetWidth - 4, e.clientX - drag.dx));\n      const y = Math.max(4, Math.min(window.innerHeight - root.offsetHeight - 4, e.clientY - drag.dy));",
"      const x = Math.max(4, Math.min(window.innerWidth - root.offsetWidth - 4, e.clientX - drag.dx - drag.sr.left));\n      const y = Math.max(4, Math.min(window.innerHeight - root.offsetHeight - 4, e.clientY - drag.dy - drag.sr.top));");
fs.writeFileSync(W + 'debug-panel.js', d);

/* ---------- 5b) addChild 序号只加一次 ---------- */
let t = fs.readFileSync(W + 'tree-api.js', 'utf8');
t = t.replace("      const id = 'x' + Date.now().toString(36) + (seq++);", "      const n0 = ++seq;\n      const id = 'x' + Date.now().toString(36) + n0;");
t = t.replace("        id, project: p.project, type: 'decision', title: '新节点 ' + (++seq),", "        id, project: p.project, type: 'decision', title: '新节点 ' + n0,");
fs.writeFileSync(W + 'tree-api.js', t);

/* ---------- 4b) 主进程支持 summary 编辑 ---------- */
let m = fs.readFileSync(D + 'main.js', 'utf8');
if (!m.includes("p.op === 'summary'")) {
  m = m.replace("  else if (p.op === 'status' && n) n.status = p.status;", "  else if (p.op === 'status' && n) n.status = p.status;\n  else if (p.op === 'summary' && n) n.summary = p.summary;");
  fs.writeFileSync(D + 'main.js', m);
}

console.log('7 fixes applied');
