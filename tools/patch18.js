'use strict';
/* 模型列表：单击选中 + 选中态区分 + 每模型默认 图/文 与最大上下文 */
const fs = require('fs');
const W = 'D:/03_code_list/project-git-项目知识时间轴/desktop/web/';
const D = 'D:/03_code_list/project-git-项目知识时间轴/desktop/';

/* ---------- 主进程：返回带元数据的模型 ---------- */
let m = fs.readFileSync(D + 'main.js', 'utf8');
m = m.replace(`            const arr = j.data || j.models || j.result || [];
            const models = arr.map((x) => (typeof x === 'string' ? x : (x.id || x.name || x.model))).filter(Boolean);`,
`            const arr = j.data || j.models || j.result || [];
            const models = arr.map((x) => {
              if (typeof x === 'string') return { id: x, name: x, vision: false, text: true, context: null };
              const inp = (x.modalities && x.modalities.input) || [];
              const ctx = (x.limit && (x.limit.context || x.limit.input)) || x.context_length || null;
              return {
                id: x.id || x.name || x.model,
                name: x.name || x.id,
                vision: inp.includes('image'),
                text: inp.includes('text') || inp.length === 0,
                context: ctx,
                reasoning: !!(x.capabilities && x.capabilities.reasoning && x.capabilities.reasoning.supported),
              };
            }).filter((x) => x && x.id);`);

/* models 字段改为对象数组保存 */
m = m.replace("    if (Array.isArray(p.models)) c.models = p.models.map((x) => String(x)).filter(Boolean).slice(0, 40);",
"    if (Array.isArray(p.models)) c.models = p.models.map((x) => (typeof x === 'string' ? { id: x } : x)).filter((x) => x && x.id).slice(0, 40);");
fs.writeFileSync(D + 'main.js', m);

/* ---------- 设置 UI：行式多选 ---------- */
let h = fs.readFileSync(W + 'index.html', 'utf8');
h = h.replace('<select id="set-model-list" class="modellist" multiple size="6"></select>',
              '<div id="set-model-list" class="mlist"></div>');
h = h.replace('勾选多个模型（Ctrl/⌘ 点选），聊天窗口顶部可随时切换',
              '单击切换选中；选中的模型可在聊天窗口里切换');
fs.writeFileSync(W + 'index.html', h);

let c = fs.readFileSync(W + 'style.css', 'utf8');
c += `

/* 模型多选：行式，选中态明显 */
.mlist{flex:1; min-width:240px; max-height:186px; overflow:auto; border:1px solid #DCE2E9; border-radius:9px;
  background:#fff; padding:4px}
.mrow{display:flex; align-items:center; gap:8px; padding:5px 8px; border-radius:7px; cursor:pointer;
  font:400 12px/1.5 "Microsoft YaHei"; color:#3A4654}
.mrow:hover{background:#F3F6FA}
.mrow.on{background:#E9EEF7; color:#12305A}
.mrow .box{width:14px; height:14px; border:1.5px solid #C7D2E0; border-radius:4px; flex:0 0 14px; position:relative}
.mrow.on .box{background:#1F3A5F; border-color:#1F3A5F}
.mrow.on .box::after{content:""; position:absolute; left:3px; top:1px; width:4px; height:8px;
  border:2px solid #fff; border-top:0; border-left:0; transform:rotate(40deg)}
.mrow .nm{flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap}
.mrow .meta{font-size:10px; color:#98A5B1; white-space:nowrap}
.mrow.on .meta{color:#5B7FA6}
.mrow .chip{font-size:9.5px; padding:0 4px; border-radius:3px; background:#EEF2F7; color:#6C7A89}
.mrow.on .chip{background:#D8E4F2; color:#2C5C8F}
`;
fs.writeFileSync(W + 'style.css', c);

/* ---------- 渲染层 ---------- */
let a = fs.readFileSync(W + 'app.js', 'utf8');

/* 1) 拉取后渲染行式列表 */
a = a.replace(`      // 填进多选列表（可勾多个）
      const mlist = document.getElementById('set-model-list');
      if (mlist) {
        mlist.innerHTML = '';
        ids.forEach((id) => {
          const o = document.createElement('option');
          o.value = id; o.textContent = id;
          mlist.appendChild(o);
        });
        const want = [cur, ids[0]].filter(Boolean);
        [...mlist.options].forEach((o) => { if (want.includes(o.value)) o.selected = true; });
      }`,
`      renderModelList(r.models, cur ? [cur] : []);`);

/* 2) 行式渲染 + 单击切换 */
if (!a.includes('function renderModelList')) {
  a += `

/* ================= 模型行式多选 ================= */
let modelSel = [];          // 当前选中的模型对象

function fmtCtx(n) {
  if (!n) return '上下文未标';
  if (n >= 1000000) return Math.round(n / 1000000) + 'M';
  if (n >= 1000) return Math.round(n / 1000) + 'k';
  return String(n);
}

function renderModelList(models, preselectIds) {
  const box = document.getElementById('set-model-list');
  if (!box) return;
  box.innerHTML = '';
  const keep = new Set((preselectIds || modelSel.map((x) => x.id) || []).filter(Boolean));
  modelSel = [];

  models.forEach((mm) => {
    const item = typeof mm === 'string' ? { id: mm, name: mm, vision: false, text: true, context: null } : mm;
    const row = document.createElement('div');
    row.className = 'mrow' + (keep.has(item.id) ? ' on' : '');
    // 默认：图 + 文 都开，上下文取该模型最大值
    const caps = { id: item.id, name: item.name || item.id, vision: true, text: true, context: item.context || null };
    row.innerHTML = '<span class="box"></span>'
      + '<span class="nm">' + esc2(item.name || item.id) + '</span>'
      + '<span class="meta">'
      + '<span class="chip">图</span> <span class="chip">文</span> '
      + fmtCtx(caps.context) + '</span>';
    row.onclick = () => {
      row.classList.toggle('on');
      if (row.classList.contains('on')) modelSel.push(caps);
      else modelSel = modelSel.filter((x) => x.id !== caps.id);
    };
    if (row.classList.contains('on')) modelSel.push(caps);
    box.appendChild(row);
  });
}

function getSelectedModels() {
  return modelSel.slice();
}
`;
}

/* 3) 打开设置：回显已选（对象或字符串都兼容） */
a = a.replace(`    const saved = Array.isArray(c.models) ? c.models : [];
    const ml0 = document.getElementById('set-model-list');
    if (ml0) {
      ml0.innerHTML = '';
      (saved.length ? saved : (c.model ? [c.model] : [])).forEach((id) => {
        const o = document.createElement('option'); o.value = id; o.textContent = id; o.selected = true;
        ml0.appendChild(o);
      });
    }`,
`    const saved = Array.isArray(c.models) ? c.models.map((x) => (typeof x === 'string' ? { id: x } : x)) : [];
    renderModelList(saved.length ? saved : (c.model ? [{ id: c.model, name: c.model }] : []),
      saved.map((x) => x.id));`);

/* 4) 保存：对象数组 */
a = a.replace(`  const mlist = document.getElementById('set-model-list');
  const models = mlist ? [...mlist.selectedOptions].map((o) => o.value) : [];
  const payload = { baseURL, model: model || models[0] || '', models };`,
`  const models = getSelectedModels();
  const payload = { baseURL, model: model || (models[0] && models[0].id) || '', models };`);

/* 5) 聊天工具条：读对象数组 */
a = a.replace(`      if (Array.isArray(cfg.models) && cfg.models.length) {
        fill(cfg.models, cfg.model || cfg.models[0]);
      } else if (cfg.model) {
        fill([cfg.model], cfg.model);
      }`,
`      if (Array.isArray(cfg.models) && cfg.models.length) {
        const ids2 = cfg.models.map((x) => (typeof x === 'string' ? x : x.id));
        fill(ids2, cfg.model || ids2[0]);
      } else if (cfg.model) {
        fill([cfg.model], cfg.model);
      }`);

fs.writeFileSync(W + 'app.js', a);
console.log('row-style multi-select + capability defaults');
