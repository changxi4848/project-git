'use strict';
/* 按 5 条反馈改：详情占右栏、聊天输入置底且可收起、两侧可拖宽、调试面板可拖、材料衔接 */
const fs = require('fs');
const W = 'D:/03_code_list/project-git-项目知识时间轴/desktop/web/';

/* ---------- 1) index.html ---------- */
let h = fs.readFileSync(W + 'index.html', 'utf8');

// 左侧分隔条
h = h.replace('<main class="mid">', '<div class="splitter" id="sp-left"></div>\n  <main class="mid">');
// 右栏分隔条 + 收起按钮
h = h.replace('<aside class="right">', '<div class="splitter" id="sp-right"></div>\n  <aside class="right" id="right">');
h = h.replace('<div class="ask-head">\n        <div class="ask-title">问这个项目</div>',
  '<div class="ask-head">\n        <button id="right-collapse" class="btn ghost small" title="收起右栏">⟩</button>\n        <div class="ask-title">问这个项目</div>');

// 聊天结构：头 → 消息（滚动）→ 提示 → 输入（置底）
h = h.replace(`      <div class="ask-bar">
        <input id="ask-input" placeholder="为什么放弃这条路？现在还有效吗？" spellcheck="false" />
        <button id="ask-go" class="btn primary small">问</button>
      </div>
      <div id="ask-hintline" class="ask-hint"></div>
      <div id="ask-body" class="ask-body">
        <div class="ask-empty">问这个项目里的任意一件事：为什么这么定、后来怎么样了、原文在哪。</div>
      </div>`,
`      <div id="ask-body" class="ask-body">
        <div class="ask-empty">问这个项目里的任意一件事：为什么这么定、后来怎么样了、原文在哪。</div>
      </div>
      <div id="ask-hintline" class="ask-hint"></div>
      <div class="ask-bar">
        <input id="ask-input" placeholder="为什么放弃这条路？现在还有效吗？" spellcheck="false" />
        <button id="ask-go" class="btn primary small">问</button>
      </div>`);

// 详情面板搬进右栏（与聊天互斥）
h = h.replace('<div id="panel" class="panel hidden">\n        <button id="p-close" class="close">✕</button>\n        <h2 id="p-title"></h2>\n        <div id="p-meta" class="meta"></div>\n        <div id="p-body" class="body"></div>\n      </div>\n', '');

h = h.replace(`    <div id="ask" class="ask">`,
`    <div id="panel" class="panel hidden">
      <div class="panel-head">
        <span class="pt">条目</span>
        <button id="p-close" class="close">✕</button>
      </div>
      <h2 id="p-title"></h2>
      <div id="p-meta" class="meta"></div>
      <div id="p-body" class="body"></div>
    </div>
    <div id="ask" class="ask">`);

// 收起后的展开条
h = h.replace('  </aside>\n</div>\n\n<!-- ============ 弹窗 ============ -->',
`    <div id="right-open" class="right-open hidden" title="展开右栏">⟨</div>
  </aside>
</div>

<!-- ============ 弹窗 ============ -->`);

fs.writeFileSync(W + 'index.html', h);

/* ---------- 2) style.css ---------- */
let c = fs.readFileSync(W + 'style.css', 'utf8');
c += `

/* ============ 反馈修正 v3 ============ */
.splitter{flex:0 0 5px; cursor:col-resize; background:transparent; position:relative; z-index:30}
.splitter::after{content:""; position:absolute; top:0; bottom:0; left:2px; width:1px; background:#E3E9F0}
.splitter:hover::after{background:#9BB0C9}
.right{position:relative; min-width:320px; max-width:560px}
.right.collapsed{flex:0 0 0 !important; width:0 !important; border-left:0; overflow:hidden}
.right-open{position:fixed; right:0; top:50%; transform:translateY(-50%); width:20px; height:56px;
  background:#F0F4FA; border:1px solid #DCE4EE; border-right:0; border-radius:8px 0 0 8px;
  display:flex; align-items:center; justify-content:center; color:#5B6673; font-size:12px; cursor:pointer; z-index:35}
.right-open.hidden{display:none}

/* 详情面板：占满右栏，与聊天互斥 */
#panel{position:absolute; inset:0; width:auto; z-index:22; background:#fff;
  display:flex; flex-direction:column; border-left:0; overflow:hidden}
#panel.hidden{display:none}
#panel .panel-head{display:flex; align-items:center; height:40px; padding:0 12px; border-bottom:1px solid #EEF2F6}
#panel .panel-head .pt{font-size:11px; letter-spacing:1.4px; color:#98A5B1}
#panel .panel-head .close{margin-left:auto; position:static}
#panel h2{padding:12px 16px 2px; margin:0}
#panel .meta{padding:0 16px}
#panel .body{flex:1; overflow:auto; padding:12px 16px 20px}

/* 聊天：头 / 消息 / 提示 / 输入置底 */
#ask{height:100%; display:flex; flex-direction:column; min-height:0}
#ask .ask-body{flex:1 1 auto; min-height:0; overflow:auto; border-top:1px solid #F1F4F7}
#ask .ask-bar{flex:0 0 auto; border-top:1px solid #EEF2F6; padding:10px 12px 12px; background:#FBFCFE}
#ask .ask-hint{flex:0 0 auto}
#right-collapse{margin-right:6px; padding:2px 8px}

/* 调试面板可拖动 */
.dbg{bottom:auto; left:auto; right:16px; top:56px; cursor:default}
.dbg .dbg-bar{display:flex; align-items:center; gap:6px; margin:-2px -2px 6px; padding:2px 4px;
  cursor:move; user-select:none; border-radius:6px}
.dbg .dbg-bar:hover{background:#262733}
.dbg .dbg-bar h5{margin:0; flex:1}
.dbg .dbg-bar .x{color:#8A8F9A; font-size:11px; padding:0 4px}
`;
fs.writeFileSync(W + 'style.css', c);

/* ---------- 3) debug-panel.js：可拖动 ---------- */
let d = fs.readFileSync(W + 'debug-panel.js', 'utf8');
d = d.replace('<h5>树调试面板（临时）</h5>', '<div class="dbg-bar"><h5>树调试面板（临时）</h5><span class="x" data-act="hide">─</span></div>');
d = d.replace("    root.addEventListener('click', (e) => {",
`    // 拖动
    const bar = root.querySelector('.dbg-bar');
    let drag = null;
    bar.addEventListener('mousedown', (e) => {
      const r = root.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      root.style.right = 'auto'; root.style.bottom = 'auto';
      root.style.left = r.left + 'px'; root.style.top = r.top + 'px';
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!drag) return;
      const x = Math.max(4, Math.min(window.innerWidth - root.offsetWidth - 4, e.clientX - drag.dx));
      const y = Math.max(4, Math.min(window.innerHeight - root.offsetHeight - 4, e.clientY - drag.dy));
      root.style.left = x + 'px'; root.style.top = y + 'px';
    });
    window.addEventListener('mouseup', () => { drag = null; });

    root.addEventListener('click', (e) => {`);
fs.writeFileSync(W + 'debug-panel.js', d);

console.log('html/css/debug patched');
