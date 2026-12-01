'use strict';
/* debug-panel.js —— 临时测试悬浮窗（正式版删除本文件与 index.html 里的 #dbg 即可）
   按钮全部走 window.PGTree，等价于外部接口调用
*/
(function (global) {
  const $ = (s) => document.querySelector(s);
  let cur = null;          // 当前选中节点 id

  function log(msg) {
    const el = $('#dbg-log');
    if (el) el.textContent = msg;
    else if (global.console) console.log('[dbg]', msg);
  }

  function call(name, ...args) {
    try {
      const r = global.PGTree[name](...args);
      log(name + ' → ' + JSON.stringify(r).slice(0, 90));
      return r;
    } catch (e) {
      log(name + ' ✗ ' + e.message);
    }
  }

  function selectedId() {
    const s = global.__PG_SELECTED && global.__PG_SELECTED();
    return s || cur;
  }

  function build() {
    const root = $('#dbg');
    if (!root) return;
    if (root.dataset.built === '1') { return; }
    root.dataset.built = '1';
    root.classList.add('hidden');
    root.innerHTML = `
      <div class="dbg-bar"><h5>树调试面板（临时）</h5><span class="x" data-act="hide">─</span></div>
      <div class="sel" id="dbg-sel">未选中节点</div>
      <div class="grid2">
        <button data-act="add">＋ 加子节点</button>
        <button data-act="del">－ 删除</button>
        <button data-act="type">换类型</button>
        <button data-act="status">放弃/恢复</button>
        <button data-act="branch">转侧枝</button>
        <button data-act="main">转主干</button>
        <button data-act="hl">高亮</button>
        <button data-act="unhl">取消高亮</button>
        <button data-act="focus">居中</button>
        <button data-act="dump">导出布局</button>
        <button data-act="tree" class="full">打印树结构</button>
        <button data-act="hide" class="full">隐藏面板</button>
      </div>
      <div class="sel" id="dbg-log" style="margin-top:6px;color:#9aa0aa;word-break:break-all">ready</div>
    `;

    // 拖动
    const bar = root.querySelector('.dbg-bar');
    let drag = null;
    bar.addEventListener('mousedown', (e) => {
      const stage = document.querySelector('.stage');
      const sr = stage ? stage.getBoundingClientRect() : { left: 0, top: 0 };
      const r = root.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top, sr };
      root.style.right = 'auto'; root.style.bottom = 'auto';
      root.style.left = (r.left - sr.left) + 'px'; root.style.top = (r.top - sr.top) + 'px';
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!drag) return;
      const x = Math.max(4, Math.min(window.innerWidth - root.offsetWidth - 4, e.clientX - drag.dx - drag.sr.left));
      const y = Math.max(4, Math.min(window.innerHeight - root.offsetHeight - 4, e.clientY - drag.dy - drag.sr.top));
      root.style.left = x + 'px'; root.style.top = y + 'px';
    });
    window.addEventListener('mouseup', () => { drag = null; });

    root.addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (!b) return;
      const act = b.dataset.act;
      const id = selectedId();
      if (act === 'hide') { root.classList.add('hidden'); return; }
      if (act === 'dump') { const d = call('dump'); console.log(JSON.stringify(d, null, 1)); return; }
      if (act === 'tree') { const t = call('tree'); console.log(JSON.stringify(t, null, 1)); return; }
      if (!id && act !== 'dump') { log('先在画布上点一个节点'); return; }
      if (act === 'add') { const r = call('addChild', id, { title: '新分支 ' + Math.floor(Math.random() * 90 + 10) }); if (r && r.id) setSel(r.id); return; }
      if (act === 'del') { call('remove', id); setSel(null); return; }
      if (act === 'type') { call('cycleType', id); return; }
      if (act === 'status') {
        const n = call('get', id);
        call('setStatus', id, n && n.status === 'abandoned' ? 'active' : 'abandoned');
        return;
      }
      if (act === 'branch') { call('setBranch', id, 'feat/' + id.slice(-4)); return; }
      if (act === 'main') { call('setBranch', id, 'main'); return; }
      if (act === 'hl') { call('highlight', [id]); return; }
      if (act === 'unhl') { call('clearHighlight'); return; }
      if (act === 'focus') { call('focus', id); return; }
    });
  }

  function setSel(id) {
    cur = id;
    const el = $('#dbg-sel');
    if (!el) return;
    if (!id) { el.textContent = '未选中节点'; return; }
    const n = global.PGTree.get(id);
    el.textContent = id + ' · ' + (n ? n.title : '?');
  }

  global.PGDebug = { build, setSel, toggle() { const r = $('#dbg'); if (r) r.classList.toggle('hidden'); } };

  document.addEventListener('DOMContentLoaded', () => {
    const on = location.hash.includes('debug') || location.search.includes('debug');
    if (on) build();
  });
})(window);
