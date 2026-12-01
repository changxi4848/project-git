'use strict';
/* 左拖跳 / 只过渡位置 / 复位按钮 / 工具条下移 / 权限语义 */
const fs = require('fs');
const W = 'D:/03_code_list/project-git-项目知识时间轴/desktop/web/';

let a = fs.readFileSync(W + 'app.js', 'utf8');

/* ---------- 1) 冻结时钉在屏幕上（fixed + 当时的视口坐标） ---------- */
a = a.replace(`function freezeCanvas() {
  if (!canvas) return;
  const st = document.querySelector('.stage');
  window.__PG_FREEZE_LEFT__ = st ? st.getBoundingClientRect().left : 0;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  canvas.style.width = w + 'px';
  canvas.style.height = h + 'px';
  canvas.style.position = 'absolute';
  canvas.style.left = '0';
  canvas.style.top = '0';
}`,
`function freezeCanvas() {
  if (!canvas) return;
  const r = canvas.getBoundingClientRect();
  window.__PG_FREEZE_LEFT__ = r.left;
  window.__PG_FREEZE_TOP__ = r.top;
  canvas.style.position = 'fixed';
  canvas.style.left = r.left + 'px';
  canvas.style.top = r.top + 'px';
  canvas.style.width = r.width + 'px';
  canvas.style.height = r.height + 'px';
  canvas.style.zIndex = '5';
}`);

a = a.replace(`function unfreezeCanvas() {
  if (!canvas) return;
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  canvas.style.left = '0';
  canvas.style.top = '0';
}`,
`function unfreezeCanvas() {
  if (!canvas) return;
  canvas.style.position = 'absolute';
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  canvas.style.left = '0';
  canvas.style.top = '0';
  canvas.style.zIndex = '';
}`);

/* ---------- 2) 松手只过渡位置，不改缩放 ---------- */
a = a.replace(`        unfreezeCanvas();
        resize();
        const st = document.querySelector('.stage');
        const dx = (st ? st.getBoundingClientRect().left : 0) - (window.__PG_FREEZE_LEFT__ || 0);
        if (dx) cam.x -= dx;
        draw();
        fit(true);`,
`        unfreezeCanvas();
        resize();
        const st = document.querySelector('.stage');
        const dx = (st ? st.getBoundingClientRect().left : 0) - (window.__PG_FREEZE_LEFT__ || 0);
        if (dx) cam.x -= dx;
        draw();
        glideToCenter();     // 只平移，不动缩放`);

/* ---------- 2b) 只做位置过渡 ---------- */
if (!a.includes('function glideToCenter')) {
  a = a.replace("function fit(animate) {",
`function glideToCenter(ms) {
  if (!model.items.length) return;
  const b = bounds();
  const target = {
    k: cam.k,                                    // 缩放保持不变
    x: W / 2 - ((b.x0 + b.x1) / 2) * cam.k,
    y: H / 2 - ((b.y0 + b.y1) / 2) * cam.k,
  };
  animateCam(target, ms || 300);
}

function fit(animate) {`);
}

/* ---------- 3) 复位按钮 ---------- */
a = a.replace("window.addEventListener('DOMContentLoaded', () => {\n  loadRails();",
`window.addEventListener('DOMContentLoaded', () => {
  const resetBtn = document.getElementById('btn-reset-view');
  if (resetBtn) resetBtn.onclick = () => { fit(false); };
  loadRails();`);

/* ---------- 4/5) 工具条移到输入框下面 + 权限语义 ---------- */
a = a.replace("  bar.parentNode.insertBefore(wrap, bar);", "  bar.parentNode.insertBefore(wrap, bar.nextSibling);");
a = a.replace("+ '<span class=\"lab\">权限</span>'\n    + '<select id=\"composer-perm\"><option value=\"read\">只读</option><option value=\"write\">可写</option></select>';",
"+ '<span class=\"lab\">权限</span>'\n    + '<select id=\"composer-perm\"><option value=\"workspace\">工作区</option><option value=\"global\">全局</option></select>';");
a = a.replace("  if (saved.perm) permSel.value = saved.perm;", "  if (saved.perm === 'global' || saved.perm === 'workspace') permSel.value = saved.perm;");

fs.writeFileSync(W + 'app.js', a);

/* ---------- 复位按钮 UI ---------- */
let h = fs.readFileSync(W + 'index.html', 'utf8');
if (!h.includes('btn-reset-view')) {
  h = h.replace('      <div id="dbg" class="dbg hidden"></div>',
`      <button id="btn-reset-view" class="btn ghost small view-reset" title="复位视图（回到默认缩放与位置）">复位</button>
      <div id="dbg" class="dbg hidden"></div>`);
  fs.writeFileSync(W + 'index.html', h);
}

let c = fs.readFileSync(W + 'style.css', 'utf8');
c += `

/* 复位按钮：画布右下角 */
.view-reset{position:absolute; right:12px; bottom:12px; z-index:20; height:26px; padding:0 10px;
  background:rgba(255,255,255,.92); border:1px solid #DCE4EE; color:#5B6673; font-size:11px;
  backdrop-filter:blur(4px)}
.view-reset:hover{color:#1F3A5F; border-color:#B9CBE0}

/* 工具条在输入框下方，横向不占宽 */
#ask .floating-composer{order:9; padding:6px 12px 12px; border-top:1px solid #F3F6FA}
#ask{display:flex; flex-direction:column}
#ask .ask-bar{order:8}
`;
fs.writeFileSync(W + 'style.css', c);
console.log('5 items patched');
