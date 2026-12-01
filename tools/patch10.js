'use strict';
/* 1) 拖动跟手 + 松手才平滑归位 2) 收起后能展开且不重叠 3) 导出给 AI 看的文本结构 */
const fs = require('fs');
const W = 'D:/03_code_list/project-git-项目知识时间轴/desktop/web/';
const D = 'D:/03_code_list/project-git-项目知识时间轴/desktop/';

/* ---------- 1) 去掉边框过渡，拖动时不动相机 ---------- */
let c = fs.readFileSync(W + 'style.css', 'utf8');
c = c.replace('.left,.right{transition:flex-basis .18s cubic-bezier(.4,0,.2,1), width .18s cubic-bezier(.4,0,.2,1)}', '');
c += `

/* 拖动必须跟手：边框不做过渡 */
.left,.right{transition:none}
/* 收起时把分隔条也藏起来，避免挡住展开条；展开条只留一个 */
#right.collapsed ~ #sp-right, .app > .right.collapsed + .splitter{display:none}
#sp-right{z-index:28}
#right-open{position:fixed; right:0; top:50%; transform:translateY(-50%); width:22px; height:64px;
  background:#EEF3FA; border:1px solid #D7E1EE; border-right:0; border-radius:10px 0 0 10px;
  display:flex; align-items:center; justify-content:center; color:#1F3A5F; font-size:13px;
  cursor:pointer; z-index:60; box-shadow:-2px 0 8px rgba(16,24,40,.06)}
#right-open.hidden{display:none !important}
`;
fs.writeFileSync(W + 'style.css', c);

let a = fs.readFileSync(W + 'app.js', 'utf8');

/* 拖动中：只改宽度，不重算相机；松手再动画归位 */
const oldDrag = `  function drag(el, onMove) {
    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      document.body.style.cursor = 'col-resize';
      const move = (ev) => onMove(ev);
      const up = () => {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        document.body.style.cursor = '';
        draw(); fit();
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
  }`;
const newDrag = `  function drag(el, onMove) {
    let dragging = false;
    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      dragging = true;
      document.body.style.cursor = 'col-resize';
      const move = (ev) => { if (dragging) onMove(ev); };
      const up = () => {
        dragging = false;
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        document.body.style.cursor = '';
        fit(true);            // 松手后平滑归位
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
  }`;
if (a.includes(oldDrag)) a = a.replace(oldDrag, newDrag);

/* 拖动期间 ResizeObserver 不要触发 fit（否则和手抢） */
a = a.replace("const ro = new ResizeObserver(() => { applyRails(); if (userMovedCam) draw(); else fit(true); });",
              "const ro = new ResizeObserver(() => { resize(); if (window.__PG_DRAGGING__) { draw(); return; } applyRails(); if (userMovedCam) draw(); else fit(true); });");
a = a.replace("      dragging = true;", "      dragging = true; window.__PG_DRAGGING__ = true;");
a = a.replace("        document.body.style.cursor = '';\n        fit(true);", "        document.body.style.cursor = '';\n        window.__PG_DRAGGING__ = false;\n        fit(true);");
/* applyRails 里不要在拖动中 fit */
a = a.replace("  resize(); draw();\n  return { vw, l, r };", "  resize();\n  if (!window.__PG_DRAGGING__) draw();\n  return { vw, l, r };");
fs.writeFileSync(W + 'app.js', a);

/* ---------- 2) 收起/展开按钮唯一化 ---------- */
let h = fs.readFileSync(W + 'index.html', 'utf8');
if (!h.includes('id="right-open"')) {
  h = h.replace('</div>\n\n<!-- ============ 弹窗 ============ -->',
`</div>
<div id="right-open" class="right-open hidden" title="展开右栏">⟨</div>

<!-- ============ 弹窗 ============ -->`);
  fs.writeFileSync(W + 'index.html', h);
}

/* ---------- 3) 导出文本结构（给 AI 看） ---------- */
let m = fs.readFileSync(D + 'main.js', 'utf8');
if (!m.includes("'tree:export'")) {
  m = m.replace("  ipcMain.handle('state:clear',",
`  ipcMain.handle('tree:export', async (e, p) => {
    try {
      const dir = path.join(store.dataDir(), 'exports');
      fs.mkdirSync(dir, { recursive: true });
      const base = String((p && p.project) || 'project').replace(/[^\\w\\u4e00-\\u9fa5-]+/g, '_');
      fs.writeFileSync(path.join(dir, base + '.md'), String(p.md || ''), 'utf8');
      fs.writeFileSync(path.join(dir, base + '.json'), String(p.json || '{}'), 'utf8');
      return { ok: true, dir, md: base + '.md', json: base + '.json' };
    } catch (x) { return { error: x.message }; }
  });

  ipcMain.handle('state:clear',`);
  fs.writeFileSync(D + 'main.js', m);
}

let pr = fs.readFileSync(D + 'preload.js', 'utf8');
if (!pr.includes('exportTree')) {
  pr = pr.replace("  clearAll: () => ipcRenderer.invoke('state:clear'),",
                  "  clearAll: () => ipcRenderer.invoke('state:clear'),\n  exportTree: (p) => ipcRenderer.invoke('tree:export', p),");
  fs.writeFileSync(D + 'preload.js', pr);
}

console.log('drag/collapse/export wired');
