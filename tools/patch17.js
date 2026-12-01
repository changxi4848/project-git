'use strict';
/* 多选模型：设置里勾选一组，聊天窗口里快速切换 */
const fs = require('fs');
const W = 'D:/03_code_list/project-git-项目知识时间轴/desktop/web/';
const D = 'D:/03_code_list/project-git-项目知识时间轴/desktop/';

/* ---------- 1) 设置里加多选列表 ---------- */
let h = fs.readFileSync(W + 'index.html', 'utf8');
if (!h.includes('set-model-list')) {
  h = h.replace('    <datalist id="set-model-options"></datalist>',
`    <datalist id="set-model-options"></datalist>
    <div class="set-row"><label>可选模型</label>
      <select id="set-model-list" class="modellist" multiple size="6"></select>
    </div>
    <div class="set-tip" style="margin-left:82px">勾选多个模型（Ctrl/⌘ 点选），聊天窗口顶部可随时切换</div>`);
  fs.writeFileSync(W + 'index.html', h);
}

let c = fs.readFileSync(W + 'style.css', 'utf8');
c += `

/* 多选模型列表 */
.set-row select.modellist{flex:1; min-width:240px; height:auto; padding:4px; border:1px solid #DCE2E9;
  border-radius:8px; font:400 12px/1.6 "Microsoft YaHei"; color:#273448; background:#fff}
.set-row select.modellist option{padding:2px 6px; border-radius:4px}
.set-row select.modellist option:checked{background:#E9EEF7; color:#1F3A5F}
`;
fs.writeFileSync(W + 'style.css', c);

/* ---------- 2) 主进程保存 models ---------- */
let m = fs.readFileSync(D + 'main.js', 'utf8');
if (!m.includes('p.models')) {
  m = m.replace("    if (p.model) c.model = String(p.model).trim();",
`    if (p.model) c.model = String(p.model).trim();
    if (Array.isArray(p.models)) c.models = p.models.map((x) => String(x)).filter(Boolean).slice(0, 40);`);
  m = m.replace("    const qa = require('./qa');\n    return { ok: true, ...qa.configForUi() };",
`    const qa = require('./qa');
    let models = [];
    try { const c2 = JSON.parse(fs.readFileSync(path.join(store.dataDir(), 'qa_config.json'), 'utf8')); models = c2.models || []; } catch (x) {}
    return { ok: true, ...qa.configForUi(), models };`);
  fs.writeFileSync(D + 'main.js', m);
}

/* ---------- 3) 渲染层：勾选 / 保存 / 聊天切换 ---------- */
let a = fs.readFileSync(W + 'app.js', 'utf8');

/* 拉取成功后填充多选，并默认勾上当前模型与第一个 */
a = a.replace(`      // 同时把结果塞进输入框的下拉候选，保证点开就是全量
      model.setAttribute('list', 'set-model-options');
      toast('拉到 ' + ids.length + ' 个模型，点模型框选择');`,
`      // 填进多选列表（可勾多个）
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
      }
      model.setAttribute('list', 'set-model-options');
      toast('拉到 ' + ids.length + ' 个模型，可多选');`);

/* 打开设置：回显已选模型 */
a = a.replace("    $('#set-tip').textContent = c.hasKey",
`    const saved = Array.isArray(c.models) ? c.models : [];
    const ml0 = document.getElementById('set-model-list');
    if (ml0) {
      ml0.innerHTML = '';
      (saved.length ? saved : (c.model ? [c.model] : [])).forEach((id) => {
        const o = document.createElement('option'); o.value = id; o.textContent = id; o.selected = true;
        ml0.appendChild(o);
      });
    }
    $('#set-tip').textContent = c.hasKey`);

/* 保存：带上多选结果 */
a = a.replace(`  const payload = { baseURL, model };
  if (apiKey) payload.apiKey = apiKey;`,
`  const mlist = document.getElementById('set-model-list');
  const models = mlist ? [...mlist.selectedOptions].map((o) => o.value) : [];
  const payload = { baseURL, model: model || models[0] || '', models };
  if (apiKey) payload.apiKey = apiKey;`);

/* 聊天工具条：选项来自多选列表 */
a = a.replace(`      window.api.aiModels({ base: cfg.base, key: '' }).then((r) => {
        if (r && r.models) fill(r.models, cfg.model);
        else if (cfg.model) fill([], cfg.model);
      }).catch(() => {});`,
`      if (Array.isArray(cfg.models) && cfg.models.length) {
        fill(cfg.models, cfg.model || cfg.models[0]);
      } else if (cfg.model) {
        fill([cfg.model], cfg.model);
      }`);

fs.writeFileSync(W + 'app.js', a);
console.log('multi-select models wired');
