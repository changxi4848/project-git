'use strict';
/* 按顾问规格实现：卡片重做 + 右栏「对话 / 节点详情」+ 交互模型 */
const fs = require('fs');
const W = 'D:/03_code_list/project-git-项目知识时间轴/desktop/web/';

let s = fs.readFileSync(W + 'app.js', 'utf8');

/* ---------- 0) 补回被误删的 hexA ---------- */
if (!s.includes('function hexA(')) {
  s = s.replace('function drawMaterial(it) {', `function hexA(hex, a) {
  const h = String(hex).replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
}

function drawMaterial(it) {`);
}

/* ---------- 1) 卡片：按规格重画 ---------- */
const a0 = s.indexOf('function drawCard(it, hot) {');
const a1 = s.indexOf('function hexA(');
if (a0 < 0 || a1 < 0) throw new Error('drawCard/hexA 定位失败');

const CARD = `function drawCard(it, hot) {
  const { x, y, w, h, n } = it;
  const dead = n.status === 'abandoned' || n.status === 'superseded';
  const col = dead ? '#B9C2CB' : (COLOR[n.type] || '#8A97A5');
  const x0 = x - w / 2, y0 = y - h / 2, r = 10;
  const two = h >= 110;                     // 116 高 = 两行标题
  const padX = x0 + 16, innerW = w - 32;

  // 阴影 + 卡体
  ctx.save(); ctx.fillStyle = 'rgba(16,24,40,0.06)';
  roundRect(x0 + 1, y0 + 4, w, h, r); ctx.fill(); ctx.restore();
  roundRect(x0, y0, w, h, r);
  ctx.fillStyle = dead ? '#FBFCFD' : '#FFFFFF'; ctx.fill();
  ctx.lineWidth = hot ? 2.2 : 1.2;
  ctx.strokeStyle = dead ? '#D5DCE4' : '#D9E1EA';
  if (dead) ctx.setLineDash([5, 4]);
  ctx.stroke(); ctx.setLineDash([]);

  // 左侧 4px 色带
  ctx.fillStyle = col;
  roundRect(x0 + 1, y0 + 10, 4, h - 20, 2); ctx.fill();

  const topY = two ? 12 : 8;

  // 类型标签（浅底 + 字）
  const tname = TYPE_NAME[n.type] || n.type;
  ctx.font = '600 11px "Microsoft YaHei"';
  const tw = Math.min(112, ctx.measureText(tname).width + 14);
  roundRect(padX, y0 + topY, tw, 20, 5);
  ctx.fillStyle = hexA(col, dead ? 0.05 : 0.13); ctx.fill();
  ctx.fillStyle = dead ? '#9AA5B1' : col;
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.fillText(tname, padX + 7, y0 + topY + 10.5);

  // 状态（右上：色点 + 文字）
  const stLabel = n.status === 'abandoned' ? '已放弃' : (n.status === 'superseded' ? '已取代' : (n.status === 'draft' ? '草稿' : ''));
  if (stLabel) {
    ctx.font = '600 11px "Microsoft YaHei"';
    const sw = ctx.measureText(stLabel).width;
    const sx = x0 + w - 14 - sw;
    ctx.beginPath(); ctx.arc(sx - 9, y0 + topY + 10, 3, 0, 7);
    ctx.fillStyle = '#B9C2CB'; ctx.fill();
    ctx.fillStyle = '#7C8794';
    ctx.fillText(stLabel, sx, y0 + topY + 10.5);
  }

  // 标题：84 → 1 行；116 → 2 行
  const titleY = y0 + (two ? 40 : 32);
  ctx.font = '700 18px "Microsoft YaHei"';
  const lines = wrapText(n.title || '未命名节点', innerW, '700 18px "Microsoft YaHei"', two ? 2 : 1);
  ctx.fillStyle = dead ? '#8A939D' : '#172033';
  ctx.textAlign = 'left'; ctx.textBaseline = 'top';
  lines.forEach((ln, i) => ctx.fillText(ln, padX, titleY + i * 24));

  // 底部：日期（左）…（右）
  const metaY = y0 + h - 18;
  ctx.font = '400 12px "Microsoft YaHei"';
  ctx.fillStyle = '#667085';
  ctx.textBaseline = 'middle';
  const dateStr = two ? String(n.content_at || '') : String(n.content_at || '').slice(5);
  ctx.fillText(dateStr, padX, metaY);
  ctx.textAlign = 'left';
}

`;
s = s.slice(0, a0) + CARD + s.slice(a1);
fs.writeFileSync(W + 'app.js', s);

/* ---------- 2) 卡片高度 84 / 116 ---------- */
let e = fs.readFileSync(W + 'tree-layout.js', 'utf8');
e = e.replace("return { w: C.trunkCardW, h: lines > 1 ? 106 : 84 };", "return { w: C.trunkCardW, h: lines > 1 ? 116 : 84 };");
fs.writeFileSync(W + 'tree-layout.js', e);

/* ---------- 3) 右栏页签文案 + 交互模型 ---------- */
let h = fs.readFileSync(W + 'index.html', 'utf8');
h = h.replace('<b class="rt on" data-rt="detail">条目</b>', '<b class="rt" data-rt="chat">对话</b>');
h = h.replace('<b class="rt" data-rt="chat">对话</b>\n      <span class="grow">', '<b class="rt on" data-rt="detail">节点详情</b>\n      <span class="grow">');
// 去掉重复：上面两步可能产生两个「对话」
h = h.replace('<b class="rt" data-rt="chat">对话</b>\n      <b class="rt" data-rt="chat">对话</b>', '<b class="rt" data-rt="chat">对话</b>');
fs.writeFileSync(W + 'index.html', h);

let t = fs.readFileSync(W + 'app.js', 'utf8');
// 单击只选中，不切右栏
t = t.replace("function select(id) {\n  if (window.showPanel) showPanel(true);", "function select(id) {");
// 键盘：Enter/D 详情，C 对话，Esc 关预览
if (!t.includes("e.key === 'Enter'")) {
  t += `

/* ================= 交互模型 ================= */
window.addEventListener('keydown', (e) => {
  const tag = (e.target && e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea') return;
  if (e.key === 'Enter' || e.key === 'd' || e.key === 'D') {
    if (selected) { switchRight('detail'); e.preventDefault(); }
  } else if (e.key === 'c' || e.key === 'C') {
    switchRight('chat'); e.preventDefault();
  } else if (e.key === 'Escape') {
    const pv = document.getElementById('preview');
    if (pv && !pv.classList.contains('hidden')) { activateTab('graph'); }
  }
});
`;
  fs.writeFileSync(W + 'app.js', t);
}
console.log('card per spec + interaction model');
