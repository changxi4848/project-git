'use strict';
/* 卡片 UI 重做 + 右栏「条目 / 对话」双页签 */
const fs = require('fs');
const W = 'D:/03_code_list/project-git-项目知识时间轴/desktop/web/';

/* ---------------- 1) 卡片 ---------------- */
let s = fs.readFileSync(W + 'app.js', 'utf8');
const a0 = s.indexOf('function drawCard(it, hot) {');
const a1 = s.indexOf('function drawMaterial(it) {');
if (a0 < 0 || a1 < 0) throw new Error('drawCard 定位失败');

const CARD = `function drawCard(it, hot) {
  const { x, y, w, h, n } = it;
  const dead = n.status === 'abandoned' || n.status === 'superseded';
  const col = dead ? '#B9C2CB' : (COLOR[n.type] || '#8A97A5');
  const x0 = x - w / 2, y0 = y - h / 2, r = 11;

  // 底部阴影
  ctx.save();
  ctx.fillStyle = 'rgba(16,24,40,0.07)';
  roundRect(x0 + 1, y0 + 4, w, h, r); ctx.fill();
  ctx.restore();

  // 卡体
  roundRect(x0, y0, w, h, r);
  ctx.fillStyle = dead ? '#FBFCFD' : '#FFFFFF'; ctx.fill();
  ctx.lineWidth = hot ? 2.2 : 1.4;
  ctx.strokeStyle = col;
  if (dead) ctx.setLineDash([5, 4]);
  ctx.stroke(); ctx.setLineDash([]);

  // 左侧类型色条（贴边，4px）
  ctx.save();
  ctx.fillStyle = col;
  roundRect(x0 + 1, y0 + 10, 4, h - 20, 2); ctx.fill();
  ctx.restore();

  const padL = x0 + 18;
  let cursor = y0 + 12;

  // 类型胶囊
  const tname = TYPE_NAME[n.type] || n.type;
  ctx.font = '600 11.5px "Microsoft YaHei"';
  const tw = ctx.measureText(tname).width;
  const chipW = tw + 16, chipH = 19;
  roundRect(padL, cursor, chipW, chipH, 5);
  ctx.fillStyle = hexA(col, dead ? 0.06 : 0.13); ctx.fill();
  ctx.fillStyle = dead ? '#9AA5B1' : col;
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.fillText(tname, padL + 8, cursor + chipH / 2 + 0.5);

  // 状态徽标（跟在类型后面）
  let chipX = padL + chipW + 6;
  if (dead || n.status === 'draft') {
    const label = n.status === 'abandoned' ? '已放弃' : (n.status === 'superseded' ? '已取代' : '草稿');
    ctx.font = '500 10.5px "Microsoft YaHei"';
    const lw = ctx.measureText(label).width + 12;
    roundRect(chipX, cursor + 2, lw, chipH - 4, 4);
    ctx.fillStyle = '#F1F3F6'; ctx.fill();
    ctx.fillStyle = '#98A5B1';
    ctx.fillText(label, chipX + 6, cursor + chipH / 2 + 0.5);
    chipX += lw + 6;
  }

  // tag（右上）
  if (n.tag) {
    const label = 'tag ' + n.tag;
    ctx.font = '500 10px Consolas,monospace';
    const lw = ctx.measureText(label).width + 12;
    roundRect(x0 + w - lw - 10, y0 + 9, lw, 17, 4);
    ctx.fillStyle = '#FFF7E8'; ctx.fill();
    ctx.strokeStyle = '#E7C98A'; ctx.lineWidth = 0.8; ctx.stroke();
    ctx.fillStyle = '#A5751E'; ctx.textAlign = 'center';
    ctx.fillText(label, x0 + w - lw / 2 - 10, y0 + 18);
    ctx.textAlign = 'left';
  }

  // 标题
  cursor += chipH + 9;
  const avail = w - 36;
  ctx.font = '700 16.5px "Microsoft YaHei"';
  const lines = wrapText(n.title, avail, '700 16.5px "Microsoft YaHei"', 2);
  ctx.fillStyle = dead ? '#8A939D' : '#111827';
  ctx.textBaseline = 'top'; ctx.textAlign = 'left';
  lines.forEach((ln, i) => ctx.fillText(ln, padL, cursor + i * 22));

  // 底行：日期 · 摘要
  const metaY = y0 + h - 14;
  ctx.font = '400 11.5px "Microsoft YaHei"';
  ctx.fillStyle = dead ? '#A8B2BD' : '#8A97A5';
  ctx.textBaseline = 'middle';
  const dateStr = String(n.content_at || '').slice(5);
  ctx.fillText(dateStr, padL, metaY);
  const dw = ctx.measureText(dateStr).width;
  const summary = (n.summary || '').replace(/\\s+/g, ' ').trim();
  if (summary) {
    ctx.fillStyle = dead ? '#B3BBC4' : '#9AA5B1';
    ctx.fillText('· ' + fitText(summary, w - 36 - dw - 14), padL + dw + 7, metaY);
  }
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
}

`;
s = s.slice(0, a0) + CARD + s.slice(a1);
fs.writeFileSync(W + 'app.js', s);

/* ---------------- 2) 右栏双页签 ---------------- */
let h = fs.readFileSync(W + 'index.html', 'utf8');
h = h.replace('<button id="right-collapse" class="btn ghost small" title="收起右栏">⟩</button>\n        <div class="ask-title">问这个项目</div>',
              '<div class="ask-title">问这个项目</div>');
h = h.replace('  <aside class="right" id="right">',
`  <aside class="right" id="right">
    <div class="rtabs">
      <b class="rt on" data-rt="detail">条目</b>
      <b class="rt" data-rt="chat">对话</b>
      <span class="grow"></span>
      <button id="right-collapse" class="btn ghost small" title="收起右栏">⟩</button>
    </div>`);
fs.writeFileSync(W + 'index.html', h);

let c = fs.readFileSync(W + 'style.css', 'utf8');
c += `

/* 右栏页签 */
.rtabs{display:flex; align-items:center; gap:4px; height:40px; padding:0 8px 0 10px;
       border-bottom:1px solid #EEF2F6; background:#FBFCFE; flex:0 0 auto}
.rtabs .rt{font-size:12px; color:#8A97A5; padding:5px 10px; border-radius:7px; cursor:pointer; font-weight:500}
.rtabs .rt:hover{background:#F0F4FA; color:#3A4654}
.rtabs .rt.on{background:#E9EEF7; color:#1F3A5F; font-weight:600}
.rtabs .grow{flex:1}
#panel .panel-head{display:none}
#ask .ask-head .ask-title{display:none}
`;
fs.writeFileSync(W + 'style.css', c);

/* ---------------- 3) 交互脚本 ---------------- */
let t = fs.readFileSync(W + 'app.js', 'utf8');
if (!t.includes('switchRight')) {
  t += `

/* ================= 右栏切换与点击语义 ================= */
function switchRight(which) {
  const right = document.getElementById('right');
  if (right && right.classList.contains('collapsed')) {
    right.classList.remove('collapsed');
    const op = document.getElementById('right-open');
    if (op) op.classList.add('hidden');
    setTimeout(() => { resize(); draw(); }, 60);
  }
  const panel = document.getElementById('panel');
  const ask = document.getElementById('ask');
  if (panel) panel.classList.toggle('hidden', which !== 'detail');
  if (ask) ask.style.display = which === 'chat' ? 'flex' : 'none';
  document.querySelectorAll('.rtabs .rt').forEach((el) => {
    el.classList.toggle('on', el.dataset.rt === which);
  });
}

window.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('.rtabs .rt').forEach((el) => {
    el.onclick = () => switchRight(el.dataset.rt);
  });
  const askBtn = document.getElementById('btn-ask');
  if (askBtn) askBtn.onclick = () => switchRight('chat');
  // 双击卡片：打开原文标签页
  canvas.addEventListener('dblclick', (e) => {
    const it = pick(e.offsetX, e.offsetY);
    if (it && it.n) openTab(it.n);
  });
  switchRight('chat');
});
`;
  fs.writeFileSync(W + 'app.js', t);
}
console.log('card v2 + right tabs done');
