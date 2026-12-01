'use strict';
/* 1) 去掉小加号 2) 模型列表改主进程请求 3) 聊天工具条 4) 拖动不消失 */
const fs = require('fs');
const W = 'D:/03_code_list/project-git-项目知识时间轴/desktop/web/';
const D = 'D:/03_code_list/project-git-项目知识时间轴/desktop/';

/* ---------- 1) 删掉左栏加号 ---------- */
let h = fs.readFileSync(W + 'index.html', 'utf8');
h = h.replace('<div class="rail-t">项目 <b id="rail-new" title="新建项目">＋</b></div>', '<div class="rail-t">项目</div>');
fs.writeFileSync(W + 'index.html', h);

/* ---------- 2) 主进程拉模型 ---------- */
let m = fs.readFileSync(D + 'main.js', 'utf8');
if (!m.includes("ipcMain.handle('ai:models'")) {
  m = m.replace("  ipcMain.handle('export:template', async () => {",
`  ipcMain.handle('ai:models', async (e, p) => {
    const http = require(p && /^http:/.test(p.base || '') ? 'http' : 'https');
    const base = String((p && p.base) || '').replace(/\\/+$/, '');
    const key = String((p && p.key) || '');
    if (!base) return { error: '缺少接口地址' };
    const url = base + '/models';
    const headers = { Accept: 'application/json' };
    if (key) headers.Authorization = 'Bearer ' + key;
    return await new Promise((resolve) => {
      const req = http.get(url, { headers, timeout: 15000 }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { buf += c; });
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return resolve({ error: 'HTTP ' + res.statusCode + ' ' + buf.slice(0, 120) });
          }
          try {
            const j = JSON.parse(buf);
            const arr = j.data || j.models || j.result || [];
            const models = arr.map((x) => (typeof x === 'string' ? x : (x.id || x.name || x.model))).filter(Boolean);
            resolve(models.length ? { models } : { error: '返回里没有模型字段' });
          } catch (x) { resolve({ error: '返回不是 JSON：' + buf.slice(0, 80) }); }
        });
      });
      req.on('timeout', () => { req.destroy(); resolve({ error: '超时（15s）' }); });
      req.on('error', (x) => resolve({ error: x.message }));
    });
  });

  ipcMain.handle('export:template', async () => {`);
  fs.writeFileSync(D + 'main.js', m);
}

let pr = fs.readFileSync(D + 'preload.js', 'utf8');
if (!pr.includes('aiModels')) {
  pr = pr.replace("  exportTemplate: () => ipcRenderer.invoke('export:template'),",
                  "  exportTemplate: () => ipcRenderer.invoke('export:template'),\n  aiModels: (p) => ipcRenderer.invoke('ai:models', p),");
  fs.writeFileSync(D + 'preload.js', pr);
}

/* ---------- 3) 拉取改用 IPC ---------- */
let a = fs.readFileSync(W + 'app.js', 'utf8');
a = a.replace(`    btn.disabled = true; btn.textContent = '拉取中…';
    try {
      const r = await fetch(b + '/models', { headers: k ? { Authorization: 'Bearer ' + k } : {} });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      const ids = (j.data || j.models || []).map((m) => m.id || m.name).filter(Boolean).sort();
      if (!ids.length) throw new Error('返回里没有模型');`,
`    btn.disabled = true; btn.textContent = '拉取中…';
    try {
      const r = await window.api.aiModels({ base: b, key: k });
      if (r.error) throw new Error(r.error);
      const ids = r.models.slice().sort();`);

/* ---------- 4) 拖动期间不 resize：靠 CSS 拉伸，松手再对齐 ---------- */
a = a.replace("  resize();\n  if (!window.__PG_DRAGGING__) scheduleDraw();\n  return { vw, l, r };",
"  if (!window.__PG_DRAGGING__) { resize(); scheduleDraw(); }\n  return { vw, l, r };");

/* ---------- 3) 聊天工具条 ---------- */
const CHATBAR = `
/* 聊天工具条：模型 / 思考度 / 权限 */
.floating-composer{display:flex; align-items:center; gap:6px; padding:6px 12px 0; flex-wrap:wrap}
.floating-composer select{height:26px; font:400 11.5px "Microsoft YaHei"; color:#3A4654;
  border:1px solid #DCE4EE; border-radius:7px; background:#fff; padding:0 6px}
.floating-composer .lab{font-size:10.5px; color:#98A5B1}
`;
let c = fs.readFileSync(W + 'style.css', 'utf8');
c += CHATBAR;
fs.writeFileSync(W + 'style.css', c);

if (!a.includes('composer-model')) {
  a += `

/* ================= 聊天工具条 ================= */
function initComposer() {
  const bar = document.getElementById('ask-bar');
  if (!bar || bar.dataset.ready) return;
  bar.dataset.ready = '1';
  const wrap = document.createElement('div');
  wrap.className = 'floating-composer';
  wrap.innerHTML = ''
    + '<span class="lab">模型</span>'
    + '<select id="composer-model"><option value="">默认</option></select>'
    + '<span class="lab">思考</span>'
    + '<select id="composer-effort"><option value="low">低</option><option value="medium" selected>中</option><option value="high">高</option></select>'
    + '<span class="lab">权限</span>'
    + '<select id="composer-perm"><option value="read">只读</option><option value="write">可写</option></select>';
  bar.parentNode.insertBefore(wrap, bar);

  const modelSel = document.getElementById('composer-model');
  const effSel = document.getElementById('composer-effort');
  const permSel = document.getElementById('composer-perm');

  const saved = JSON.parse(localStorage.getItem('pg.composer') || '{}');
  if (saved.effort) effSel.value = saved.effort;
  if (saved.perm) permSel.value = saved.perm;

  const fill = (models, current) => {
    modelSel.innerHTML = '<option value="">默认</option>';
    (models || []).forEach((id) => {
      const o = document.createElement('option'); o.value = id; o.textContent = id;
      modelSel.appendChild(o);
    });
    if (current) {
      if (![...modelSel.options].some((o) => o.value === current)) {
        const o = document.createElement('option'); o.value = current; o.textContent = current; modelSel.appendChild(o);
      }
      modelSel.value = current;
    }
  };
  fill([], saved.model || '');

  const save = () => {
    localStorage.setItem('pg.composer', JSON.stringify({
      model: modelSel.value, effort: effSel.value, perm: permSel.value,
    }));
  };
  [modelSel, effSel, permSel].forEach((el) => el.onchange = save);

  // 从配置拉一次可用模型（有 Key 时）
  if (window.api && window.api.qaConfig) {
    window.api.qaConfig().then((cfg) => {
      if (!cfg || !cfg.hasKey) return;
      window.api.aiModels({ base: cfg.base, key: '' }).then((r) => {
        if (r && r.models) fill(r.models, cfg.model);
        else if (cfg.model) fill([], cfg.model);
      }).catch(() => {});
    }).catch(() => {});
  }
  if (window.api && window.api.setQaConfig) {
    modelSel.addEventListener('change', () => {
      if (modelSel.value) window.api.setQaConfig({ model: modelSel.value });
    });
  }
}

window.addEventListener('DOMContentLoaded', () => setTimeout(initComposer, 300));
`;
}
fs.writeFileSync(W + 'app.js', a);
console.log('1/2/3/4 patched');
