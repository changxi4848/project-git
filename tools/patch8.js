'use strict';
/* 1) 去掉顶栏三个控件 2) 修调试点不开 3) 重做右侧两块面板 4) 统一 AI 接口 */
const fs = require('fs');
const W = 'D:/03_code_list/project-git-项目知识时间轴/desktop/web/';

/* ---------- 1) 顶栏精简 ---------- */
let h = fs.readFileSync(W + 'index.html', 'utf8');
h = h.replace(`      <div class="tb-right">
        <input id="search" class="search" placeholder="搜索（⌘K）" spellcheck="false" />
        <button id="btn-capture" class="btn">＋ 收进来</button>
        <button id="btn-ask" class="btn ghost" title="折叠/展开右栏">问</button>
      </div>`, '      <div class="tb-right"></div>');
fs.writeFileSync(W + 'index.html', h);

/* ---------- 2) 调试点不开 ---------- */
let d = fs.readFileSync(W + 'debug-panel.js', 'utf8');
d = d.replace("    if (root.dataset.built === '1') { root.classList.remove('hidden'); return; }",
              "    if (root.dataset.built === '1') { return; }");
fs.writeFileSync(W + 'debug-panel.js', d);

let a = fs.readFileSync(W + 'app.js', 'utf8');
a = a.replace("  if (dbgBtn) dbgBtn.onclick = () => { if (window.PGDebug) { PGDebug.build(); PGDebug.toggle(); } };",
              "  if (dbgBtn) dbgBtn.onclick = () => { if (!window.PGDebug) return; PGDebug.build(); const el = document.getElementById('dbg'); if (el) el.classList.toggle('hidden'); };");
// 搜索/收进来 的旧引用要能容错（元素已删除）
a = a.replace("const cap = $('#btn-capture');", "const cap = $('#btn-capture');\n  if (!cap) { /* 顶栏已精简 */ }");
fs.writeFileSync(W + 'app.js', a);

/* ---------- 3) 右侧两块面板重做 ---------- */
let c = fs.readFileSync(W + 'style.css', 'utf8');
c += `

/* ===== 右栏 v2：对话 ===== */
#ask{padding:0}
#ask .ask-head{height:44px; display:flex; align-items:center; padding:0 14px; border-bottom:1px solid #EEF2F6}
#ask .ask-mode{margin-left:auto; margin-right:8px; font-size:10.5px; color:#3F9D6B;
  background:#EAF7F0; border:1px solid #CFEBDD; border-radius:10px; padding:1px 8px}
#ask .ask-body{padding:16px 14px; display:flex; flex-direction:column; gap:14px}
#ask .ask-empty{color:#98A5B1; font-size:12.5px; line-height:1.9; background:#F7F9FC;
  border:1px dashed #DCE4EE; border-radius:10px; padding:14px}
#ask .ask-a{background:#F7F9FC; border:1px solid #E8EEF5; border-radius:10px; padding:12px 14px;
  font-size:13.5px; line-height:1.85; color:#273448; white-space:pre-wrap}
#ask .ask-q{align-self:flex-end; max-width:88%; background:#EEF3FB; border:1px solid #DCE7F5;
  color:#1F3A5F; border-radius:10px; padding:9px 12px; font-size:13px; line-height:1.7}
#ask .ask-cites{margin-top:10px; padding-top:8px; border-top:1px dashed #E3EAF2}
#ask .ask-cites .h{display:none}
#ask .ask-cite{display:inline-flex; align-items:center; gap:5px; font-size:11.5px; color:#2C5C8F;
  background:#EAF2FC; border:1px solid #D3E3F5; border-radius:6px; padding:3px 8px; margin:3px 4px 0 0; cursor:pointer}
#ask .ask-bar{padding:10px 12px 12px; background:#FBFCFE; border-top:1px solid #EEF2F6}
#ask .ask-bar input{height:38px; border-radius:9px}

/* ===== 右栏 v2：节点详情 ===== */
#panel{background:#fff}
#panel .pd-head{padding:14px 16px 10px; border-bottom:1px solid #F1F4F7}
#panel .pd-tags{display:flex; align-items:center; gap:8px; margin-bottom:8px}
#panel .pd-type{font-size:11px; font-weight:600; padding:2px 8px; border-radius:5px; background:#EEF3FB; color:#2C5C8F}
#panel .pd-status{font-size:11px; color:#7C8794}
#panel .pd-title{font-size:17px; font-weight:600; line-height:1.5; color:#172033; margin:0}
#panel .pd-meta{font-size:11.5px; color:#8A97A5; margin-top:6px}
#panel .body{padding:14px 16px 24px}
#panel h2{margin:0 0 8px; font-size:18px; font-weight:600; line-height:1.5; letter-spacing:0; padding:0}
#panel .body h4{display:flex; align-items:center; gap:8px; margin:18px 0 8px; font-size:12px;
  font-weight:600; color:#5B6673; letter-spacing:.4px}
#panel .body h4::after{content:""; flex:1; height:1px; background:#EEF2F6}
#panel .body h4:first-child{margin-top:0}
#panel textarea.p-sum{border-radius:9px; background:#FBFCFE; font-size:13px; line-height:1.7}
#panel .btn-row{display:flex; gap:8px; margin-top:8px}
#panel .src{border:1px solid #EEF2F6; border-radius:9px; padding:10px 12px; background:#FBFCFE}
#panel .src-file{font-size:12.5px; font-weight:600; color:#273448}
#panel .src-path{font-size:11px; color:#8A97A5; margin-top:2px; cursor:pointer; word-break:break-all}
#panel .src-path:hover{color:#2C5C8F}
#panel .src-loc{font-size:11px; color:#A8B2BD; margin-top:4px}
#panel .src-ex{font-size:12.5px; line-height:1.85; color:#3C495A; margin-top:8px;
  border-left:2px solid #DCE4EE; padding-left:10px; max-height:112px; overflow:hidden}
#panel .kv{display:grid; grid-template-columns:88px 1fr; gap:6px 12px; font-size:12.5px; color:#273448}
#panel .kv .k{color:#8A97A5}
`;
fs.writeFileSync(W + 'style.css', c);

console.log('topbar/debug/panels done');
