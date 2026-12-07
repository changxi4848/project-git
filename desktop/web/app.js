window.__err=null;window.onerror=function(m,src,l,c,e){window.__err=(m+' @'+l+':'+c);};
'use strict';
/* 项目共知 · 卡片式提交图（固定布局）+ 详情 + 预览 + AI 指令总线 */

function pgLoadScript(src) {
  if (!window.__pgScripts) window.__pgScripts = {};
  if (window.__pgScripts[src]) return window.__pgScripts[src];
  window.__pgScripts[src] = new Promise(function (resolve, reject) {
    const s = document.createElement('script');
    s.src = src; s.async = true;
    s.onload = function () { resolve(true); };
    s.onerror = function () { reject(new Error('加载失败：' + src)); };
    document.head.appendChild(s);
  });
  return window.__pgScripts[src];
}
const $ = (s) => document.querySelector(s);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const COLOR = {
  decision: '#B5473C', output: '#8A5A13', plan: '#2C6E91', retro: '#6C5CA5',
  doc: '#7B5B43', data: '#26766D', code: '#536A7D',
};
const TYPE_NAME = { decision: '决策', output: '产出', plan: '方案', retro: '复盘', doc: '资料', data: '数据', code: '代码' };

const CARD_W = 230, CARD_H1 = 136, CARD_H2 = 158, CARD_R = 10;
const MAT_H = 46, MAT_GAP = 6;
const GAP_X = 176, GAP_Y = 150;

let S = { projects: [], types: [], nodes: [], edges: [] };
let lastSearchTerm = '';
let editorState = { id: null, dirty: false };
let editorOpen = false;
let model = { items: [], links: [], byId: new Map(), bounds: null };
let canvas, ctx, W = 0, H = 0, dpr = 1;
const cam = { x: 0, y: 0, k: 1 };
let curProject = null, selected = null, hovered = null, pvNode = null;
let selectedSet = new Set();
let panning = null, lastPointer = { x: 0, y: 0 };
let userMovedCam = false;
let LOCKED = true;   // 固定布局：不可拖动节点

/* AI 问答状态：历史唯一真源在服务端会话（ai_messages），这里只缓存当前表面用于渲染 */
let askState = {
  project: null,
  sessionId: null,
  items: [],
  accounting: null,
  token: 0,
  loading: false,
  sending: false,
  abort: null,
  retry: null,      // { q, requestId }：传输失败后同一问题重试复用 requestId
};

const msOf = (s) => { const t = Date.parse((s || '').length <= 7 ? s + '-01' : (s || '').replace('T', ' ')); return isNaN(t) ? 0 : t; };
const typeName = (id) => (S.types.find((t) => t.id === id) || { name: TYPE_NAME[id] || id }).name;

function toast(t, ms = 1800) {
  const e = $('#toast'); e.textContent = t; e.classList.remove('hidden');
  clearTimeout(e._t); e._t = setTimeout(() => e.classList.add('hidden'), ms);
}

/* ================= 启动 ================= */
async function boot() {
  canvas = $('#c'); ctx = canvas.getContext('2d');
  bindUI();
  S = await window.api.state();
  const first = S.projects.find((p) => S.nodes.some((n) => n.project === p.id && n.status !== 'deleted'));
  curProject = (S.projects.find((p) => p.id === 'p_relay') || first || S.projects[0] || {}).id;
  renderTabs(); resize(); rebuild();
  try { activateTab(activeTab); } catch (e) {}
  window.addEventListener('resize', () => { resize(); draw(); });
  installAI();
  loadAiHistory(curProject);
}

function renderTabs() {
  const box = $('#tabs'); box.innerHTML = '';
  const seenPid = {};
  S.projects = (S.projects || []).filter(function (p) { if (!p || seenPid[p.id]) return false; seenPid[p.id] = 1; return true; });
  S.projects.forEach((p) => {
    const ns = S.nodes.filter((x) => x.project === p.id && x.status !== 'deleted');
    const last = ns.map((x) => String(x._updatedAt || x.content_at || '')).sort().pop() || '';
    const b = document.createElement('button');
    b.className = 'tab' + (p.id === curProject ? ' on' : '');
    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.textContent = p.name;
    const meta = document.createElement('span');
    meta.className = 'cnt';
    const unread = ns.filter((x) => x._unread).length;
    meta.textContent = String(p.files != null ? p.files : ns.length);
    meta.title = (p.files != null ? p.files : ns.length) + ' 个文件' + (unread ? (' · ' + unread + ' 条更新') : '');
    b.appendChild(nm); b.appendChild(meta);
    if (!b.querySelector('.tab-more')) {
      const more = document.createElement('b');
      more.className = 'tab-more';
      more.textContent = '⋯';
      more.title = '更多操作';
      more.onclick = function (e) {
        e.stopPropagation();
        const r = more.getBoundingClientRect();
        showProjectMenu(r.left - 60, r.bottom + 4, p);
      };
      b.appendChild(more);
    }
    b.dataset.project = p.id;
    b.onclick = () => {
      setProject(p.id);
      try { if (typeof activateTab === 'function') activateTab('structure'); } catch (e) {}
    };
    box.appendChild(b);
  });
}

function setProject(id) {
  // 切换项目后从服务端拉该项目的会话历史（旧项目的响应由递增 token 丢弃）
  setTimeout(function () { if (window.__PG_WEB__) loadAiHistory(id); }, 60);
  setTimeout(function () { if (window.__PG_RAIL_BADGES__) window.__PG_RAIL_BADGES__(); }, 400);
  if (window.__PG_WEB__ && editorState.dirty && id !== curProject) {
    if (!window.confirm('这条还有未保存的修改，切换项目就丢了。仍要切换吗？')) return;
    editorState = { id: editorState.id, dirty: false };
  }
  try {
    const st = document.querySelector('.stage');
    if (st && window.__PG_WEB__) {
      let el = document.getElementById('pg-loading');
      if (!el) {
        el = document.createElement('div');
        el.id = 'pg-loading';
        el.className = 'pg-loading';
        el.textContent = '加载中…';
        st.appendChild(el);
      }
      el.style.display = 'flex';
      setTimeout(function () { if (el) el.style.display = 'none'; }, 700);
    }
  } catch (e) {}

  try {
    clearTimeout(window.__PG_CAM_T__);
    if (curProject === id) { /* 同一项目不用存 */ } else if (curProject) { saveCam(curProject); }
  } catch (e) {}
  curProject = id; selected = null; selectedSet.clear(); hovered = null;
  $('#panel').classList.add('hidden');
  renderTabs(); rebuild();
  try { if (restoreCam()) draw(); } catch (e) {}
  try { if (String((document.getElementById('p-title') || {}).textContent || '') === '最近改动') renderRecent(!!window.__PG_RECENT_ALL__); } catch (e) {}
  try { onProjectSwitched(); } catch (e) {}
  if (activeTab === 'structure') { try { renderFolderTree(); } catch (e) {} }
}

/* ================= 布局（固定、确定性） ================= */
function wrapText(text, maxW, font, maxLines) {
  const LIMIT = maxLines || 2;
  ctx.save(); ctx.font = font;
  const lines = []; let cur = '';
  for (const ch of text) {
    const t = cur + ch;
    if (ctx.measureText(t).width > maxW && cur) {
      if (/[A-Za-z0-9]$/.test(cur) && /[A-Za-z0-9-]/.test(ch)) {
        const cut = cur.lastIndexOf(' ');
        if (cut > 0) { lines.push(cur.slice(0, cut)); cur = cur.slice(cut + 1) + ch; continue; }
      }
      lines.push(cur); cur = ch;
      if (lines.length >= LIMIT) { cur = ''; break; }
    } else cur = t;
  }
  if (cur && lines.length < LIMIT) lines.push(cur);
  // 避免末行只剩一个字（"规则" 被拆成 "规" / "则"）
  if (lines.length > 1) {
    const lastLine = lines[lines.length - 1];
    if (Array.from(lastLine).length === 1) {
      const prevChars = Array.from(lines[lines.length - 2]);
      if (prevChars.length > 3) {
        const moved = prevChars.pop();
        lines[lines.length - 2] = prevChars.join('');
        lines[lines.length - 1] = moved + lastLine;
      }
    }
  }
  ctx.restore();
  return lines.length ? lines : [text];
}

function cardHeight(title) {
  const lines = wrapText(title, CARD_W - 62, '600 15px "Microsoft YaHei"');
  return lines.length > 1 ? CARD_H2 : CARD_H1;
}

function rebuild(keepCam) {
  // 清理残留遮罩
  try { document.querySelectorAll('#pg-loading').forEach(function (n) { n.remove(); }); } catch (e) {}
  const vn = S.nodes.filter((n) => n.status !== 'deleted' && n.project === curProject);
  if (!vn.length) {
    model = { items: [], byId: new Map(), links: [], labels: [], trunk: [], binfo: [], boxes: [] };
    draw(); return;
  }
  // 主线步序：非材料类、按日期排序，给出「第 N 步 / 共 M 步」
  const MATS = new Set(['doc', 'data', 'code']);
  const trunkList = vn.filter((n) => !MATS.has(n.type))
    .sort((p, q) => String(p.content_at || '').localeCompare(String(q.content_at || '')));
  trunkList.forEach((n, i) => { n._step = i + 1; n._steps = trunkList.length; });

  const byNid = new Map(vn.map((n) => [n.id, n]));
  const ps = (n) => ((n.parents && n.parents.length) ? n.parents : (n.parent ? [n.parent] : [])).filter((x) => byNid.has(x));

  const kidsCount = new Map();
  vn.forEach((n) => ps(n).forEach((q) => kidsCount.set(q, (kidsCount.get(q) || 0) + 1)));
  const hasKid = (n) => (kidsCount.get(n.id) || 0) > 0;

  vn.forEach((n) => {
    if (n.status === 'abandoned' && (n.branch || 'main') === 'main' && !hasKid(n)) n.branch = 'feat/abandoned-' + n.id;
  });

  const TRUNK_TYPES = new Set(['decision', 'output']);
  // 先标记：曾经在主干上的节点保持主干身份，换类型不跳枝
  vn.forEach((n) => { n._trunk = !!(n._trunk || (TRUNK_TYPES.has(n.type) && (n.branch || 'main') === 'main')); });
  const trunk = vn
    .filter((n) => (n._trunk || TRUNK_TYPES.has(n.type) || ((n.type === 'plan' || n.type === 'retro') && (!ps(n).length || hasKid(n)))) && (n.branch || 'main') === 'main')
    .sort((a, b) => msOf(a.content_at) - msOf(b.content_at));

  const mainPath = trunk.map((n) => n.id);
  const MAT_TYPE = { doc: 'document', data: 'data', code: 'code' };
  const nodes = vn.map((n) => ({
    id: n.id,
    parent: ps(n)[0] || null,
    type: MAT_TYPE[n.type] || 'decision',
    status: n.status === 'abandoned' ? 'abandoned' : 'active',
    title: n.title,
    date: n.content_at,
    edgeLabel: (n.extra && n.extra['理由']) || '',
  }));

  const res = PGLayout.layout({ nodes, mainPath: mainPath.length ? mainPath : [vn[0].id] });

  const items = [], byId = new Map();
  Object.keys(res.rects).forEach((id) => {
    const r = res.rects[id];
    const it = {
      id, n: byNid.get(id),
      kind: res.roles[id] === 'material' ? 'material' : 'commit',
      unread: !!((byNid.get(id) || {})._unread),
      x: r.x + r.w / 2, y: r.y + r.h / 2, w: r.w, h: r.h,
      dead: (byNid.get(id) || {}).status === 'abandoned',
    };
    items.push(it); byId.set(id, it);
  });

  model = { items, byId, links: res.edges, labels: res.labels, trunk: [], binfo: [], boxes: [] };

  const cnt = document.getElementById('st-count');
  if (cnt) cnt.textContent = vn.length + ' 条记录 · ' + res.edges.length + ' 条关系';

  draw();
  if (!keepCam) fit();
  scheduleExport();
  window.__PG_KICK__ = true;
  requestAnimationFrame(function () { resize(); draw(); });
  setTimeout(function () { resize(); draw(); }, 260);
}

/* ================= 相机 ================= */
function resize() {
  dpr = window.devicePixelRatio || 1;
  const nw = canvas.clientWidth, nh = canvas.clientHeight;
  if (nw === W && nh === H && canvas.width === Math.round(nw * dpr)) return false;
  W = nw; H = nh;
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  drawBody();       // resize 清屏后立刻补画，避免首屏空白
  return true;
}

let drawQueued = false;
function scheduleDraw() {
  if (drawQueued) return;
  drawQueued = true;
  const run = function () { if (!drawQueued) return; drawQueued = false; draw(); };
  requestAnimationFrame(run);
  setTimeout(run, 120);   // 双保险：rAF 未触发时也能画上
}

function bounds() {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  model.items.forEach((it) => {
    x0 = Math.min(x0, it.x - it.w / 2); x1 = Math.max(x1, it.x + it.w / 2);
    y0 = Math.min(y0, it.y - it.h / 2); y1 = Math.max(y1, it.y + it.h / 2);
  });
  model.boxes.forEach((b) => { if (isFinite(b.top) && isFinite(b.h)) y1 = Math.max(y1, b.top + b.h); });
  return { x0, x1, y0, y1 };
}

let camAnim = null;
function animateCam(target, ms) {
  if (camAnim) cancelAnimationFrame(camAnim);
  const s = { k: cam.k, x: cam.x, y: cam.y }, t0 = performance.now(), dur = ms || 220;
  const step = (now) => {
    const p = Math.min(1, (now - t0) / dur);
    const e = 1 - Math.pow(1 - p, 3);
    cam.k = s.k + (target.k - s.k) * e;
    cam.x = s.x + (target.x - s.x) * e;
    cam.y = s.y + (target.y - s.y) * e;
    draw();
    if (p < 1) camAnim = requestAnimationFrame(step); else camAnim = null;
  };
  camAnim = requestAnimationFrame(step);
}

function glideToCenterX(ms) {
  if (!model.items.length) return;
  const b = bounds();
  animateCam({ k: cam.k, x: W / 2 - ((b.x0 + b.x1) / 2) * cam.k, y: cam.y }, ms || 300);
}

function glideToCenter(ms) {
  if (!model.items.length) return;
  const b = bounds();
  const target = {
    k: cam.k,                                    // 缩放保持不变
    x: W / 2 - ((b.x0 + b.x1) / 2) * cam.k,
    y: H / 2 - ((b.y0 + b.y1) / 2) * cam.k,
  };
  animateCam(target, ms || 300);
}

/* 相机按项目记忆（位置 + 倍率） */
function camKey(pid) { return 'pg.cam.' + ((pid || curProject) || '_'); }
function saveCam(pid) {
  try {
    const p = pid || curProject;
    if (!p) return;
    localStorage.setItem(camKey(p), JSON.stringify({ x: cam.x, y: cam.y, k: cam.k }));
  } catch (e) {}
}
function restoreCam() {
  try {
    const raw = localStorage.getItem(camKey());
    if (!raw) return false;
    const c = JSON.parse(raw);
    if (!c || !isFinite(c.x) || !isFinite(c.y) || !isFinite(c.k)) return false;
    if (c.k < 0.2 || c.k > 2.2) return false;
    cam.x = c.x; cam.y = c.y; cam.k = c.k;
    try { userMovedCam = true; } catch (e) {}
    return true;
  } catch (e) { return false; }
}

function fit(animate, force) {
  if (!model.items.length) return;
  if (!force) {
    if (restoreCam()) { draw(); return; }
  } else {
    try { localStorage.removeItem(camKey()); } catch (e) {}
  }
  const b = bounds();
  const padX = 70, padY = 90;
  const k = clamp(Math.min(W / (b.x1 - b.x0 + padX * 2), H / (b.y1 - b.y0 + padY * 2)), 0.32, 1.25);
  const target = {
    k,
    x: W / 2 - ((b.x0 + b.x1) / 2) * k,
    y: H / 2 - ((b.y0 + b.y1) / 2) * k,
  };
  if (animate) { animateCam(target, 340); setTimeout(function () { try { if (window.__PG_SAVE_CAM__) window.__PG_SAVE_CAM__(); } catch (e) {} }, 380); return; }
  cam.k = target.k; cam.x = target.x; cam.y = target.y;
  if (force) { try { if (window.__PG_SAVE_CAM__) window.__PG_SAVE_CAM__(); } catch (e) {} }
  draw();
}

function toWorld(sx, sy) { return [(sx - cam.x) / cam.k, (sy - cam.y) / cam.k]; }

function drawEmpty() {
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = '#8A97A5';
  ctx.font = '600 16px "Microsoft YaHei"';
  ctx.fillText('这个项目还没有条目', W / 2, H / 2 - 26);
  ctx.font = '400 13px "Microsoft YaHei"';
  ctx.fillStyle = '#A8B2BD';
  ctx.fillText(window.__PG_WEB__
    ? '从左栏「待归类」粘贴一段原文，或在右侧对话框里说「把这段收进来」'
    : '点右上角「收进来」粘一段，或用 tools/ingest.js 批量导入', W / 2, H / 2 + 6);
  if (window.__PG_WEB__) {
    ctx.font = '400 12px "Microsoft YaHei"';
    ctx.fillStyle = '#B7C1CB';
    ctx.fillText('也可以先在「成员 → 数据同步」里把桌面版的内容导入', W / 2, H / 2 + 32);
  }
}

/* ================= 绘制 ================= */
function icon(kind, x, y, s, color) {
  ctx.save(); ctx.fillStyle = color; ctx.strokeStyle = color;
  if (kind === 'decision') {
    ctx.beginPath();
    ctx.moveTo(x, y - s); ctx.lineTo(x + s, y); ctx.lineTo(x, y + s); ctx.lineTo(x - s, y);
    ctx.closePath(); ctx.fill();
  } else if (kind === 'data') {
    ctx.beginPath(); ctx.ellipse(x, y - s * 0.55, s * 0.8, s * 0.3, 0, 0, 7); ctx.fill();
    ctx.fillRect(x - s * 0.8, y - s * 0.55, s * 1.6, s * 1.1);
    ctx.beginPath(); ctx.ellipse(x, y + s * 0.55, s * 0.8, s * 0.3, 0, 0, 7); ctx.fill();
  } else if (kind === 'doc') {
    ctx.beginPath();
    ctx.moveTo(x - s * 0.8, y + s); ctx.lineTo(x + s * 0.25, y + s);
    ctx.lineTo(x + s * 0.8, y + s * 0.3); ctx.lineTo(x + s * 0.8, y - s);
    ctx.lineTo(x - s * 0.8, y - s); ctx.closePath(); ctx.fill();
  } else if (kind === 'code') {
    ctx.lineWidth = s * 0.3; ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x - s * 0.25, y - s * 0.5); ctx.lineTo(x - s * 0.7, y); ctx.lineTo(x - s * 0.25, y + s * 0.5);
    ctx.moveTo(x + s * 0.25, y - s * 0.5); ctx.lineTo(x + s * 0.7, y); ctx.lineTo(x + s * 0.25, y + s * 0.5);
    ctx.stroke();
  } else {
    ctx.beginPath(); ctx.arc(x, y, s * 0.75, 0, 7); ctx.fill();
  }
  ctx.restore();
}

function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/* 缩得很小时只画轮廓与色条，避免文字糊成一片 */
function tnameWpFor(n) {
  const t = TYPE_NAME[n.type] || n.type || '';
  const prev = ctx.font;
  ctx.font = '600 13px "Microsoft YaHei"';
  const w = ctx.measureText(t).width + 16;
  ctx.font = prev;
  return w;
}

function drawCardLod(it, hot) {
  const { x, y, w, h, n } = it;
  const dead = n.status === 'abandoned' || n.status === 'superseded';
  const col = dead ? '#A9AFB5' : (COLOR[n.type] || '#536A7D');
  const x0 = x - w / 2, y0 = y - h / 2, r = 10;
  ctx.save();
  roundRect(x0, y0, w, h, r);
  ctx.shadowColor = 'rgba(16,40,80,0.10)'; ctx.shadowBlur = 2; ctx.shadowOffsetY = 1;
  ctx.fillStyle = dead ? '#F7F7F5' : '#FFFFFF'; ctx.fill();
  ctx.restore();
  // 悬停/选中在简化视图里也要有反馈
  ctx.strokeStyle = hot ? '#1A6BD1' : (dead ? '#D5DEEA' : '#DDE5EF');
  ctx.lineWidth = hot ? 2.2 : 1.2;
  ctx.stroke();
  if (hot) {
    roundRect(x0 - 2, y0 - 2, w + 4, h + 4, r + 2);
    ctx.strokeStyle = '#B7CFEA'; ctx.lineWidth = 3; ctx.stroke();
  }
  ctx.fillStyle = col;
  roundRect(x0 + 1, y0 + 10, 4, h - 20, 2); ctx.fill();
  // 简化视图：不丢标题，只把次要信息（日期、标签、出处徽标）省掉
  const screenW = w * cam.k;
  const padScreen = 10;
  const maxLabelW = screenW - padScreen * 2 - 6;
  if (maxLabelW > 18) {
    ctx.save();
    ctx.translate(x0 + padScreen / cam.k, y);
    ctx.scale(1 / cam.k, 1 / cam.k);
    const fs = screenW > 150 ? 12 : 11;
    ctx.font = '700 ' + fs + 'px "Microsoft YaHei"';
    ctx.fillStyle = dead ? '#6B7076' : '#20242A';
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    let t = String(n.title || '未命名');
    if (ctx.measureText(t).width > maxLabelW) {
      while (t.length > 1 && ctx.measureText(t + '…').width > maxLabelW) t = t.slice(0, -1);
      t += '…';
    }
    ctx.fillText(t, 0, 0);
    ctx.restore();
  }
  if (it.unread) {
    ctx.beginPath();
    ctx.arc(x0 + w - 12, y0 + 12, 3.6, 0, Math.PI * 2);
    ctx.fillStyle = '#E4572E'; ctx.fill();
  }
}

function drawCard(it, hot) {
  const { x, y, w, h, n } = it;
  const dead = n.status === 'abandoned' || n.status === 'superseded';
  const col = dead ? '#B9C2CB' : (COLOR[n.type] || '#8A97A5');
  const x0 = x - w / 2, y0 = y - h / 2, r = 10;
  const two = h >= 110;
  const padX = x0 + 16, innerW = w - 32;

  // 双层轻阴影（扩散 0）：近边切割 + 远景空间
  ctx.save();
  roundRect(x0, y0, w, h, r);
  ctx.shadowColor = 'rgba(28,38,31,0.10)';
  ctx.shadowBlur = 2; ctx.shadowOffsetY = 1;
  ctx.fillStyle = dead ? '#F7F7F5' : '#FFFFFF';
  ctx.fill();
  ctx.shadowColor = 'rgba(16,40,80,0.07)';
  ctx.shadowBlur = 14; ctx.shadowOffsetY = 5;
  ctx.fill();
  ctx.restore();
  roundRect(x0, y0, w, h, r);
  const isSel = !!hot;
  ctx.lineWidth = isSel ? 2 : 1;
  ctx.strokeStyle = isSel ? '#1A6BD1' : (dead ? '#D5DEEA' : '#DDE5EF');
  if (dead) ctx.setLineDash([5, 4]);
  ctx.stroke(); ctx.setLineDash([]);
  if (it.unread) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(x0 + w - 12, y0 + 12, 3.6, 0, Math.PI * 2);
    ctx.fillStyle = '#E4572E';
    ctx.fill();
    ctx.restore();
  }
  if (linkedHighlight && linkedHighlight.has(n.id)) {
    roundRect(x0 - 3, y0 - 3, w + 6, h + 6, r + 3);
    ctx.strokeStyle = '#B7CFEA'; ctx.lineWidth = 3; ctx.stroke();
    roundRect(x0 - 2, y0 - 2, w + 4, h + 4, r + 2);
    ctx.strokeStyle = '#1A6BD1'; ctx.lineWidth = 1.4; ctx.stroke();
  }
  if (isSel) {
    // 选中：外扩一圈淡蓝底 + 左上角实心小点
    roundRect(x0 - 2, y0 - 2, w + 4, h + 4, r + 2);
    ctx.strokeStyle = 'rgba(31,58,95,.18)'; ctx.lineWidth = 3; ctx.stroke();
    ctx.beginPath(); ctx.arc(x0 + 7, y0 - 2, 3.2, 0, 7); ctx.fillStyle = '#1A6BD1'; ctx.fill();
  }

  ctx.fillStyle = col;
  roundRect(x0 + 1, y0 + 10, 4, h - 20, 2); ctx.fill();

  // 状态（右上）
  const stLabel = n.status === 'abandoned' ? '已放弃' : (n.status === 'superseded' ? '已取代' : (n.status === 'draft' ? '草稿' : ''));
  if (stLabel) {
    ctx.font = '600 11.5px "Microsoft YaHei"';
    const sw = ctx.measureText(stLabel).width;
    const sx = x0 + w - 14;
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    const abandoned = n.status === 'abandoned' || n.status === 'superseded';
    ctx.beginPath(); ctx.arc(sx - sw - 8, y0 + 20, 3, 0, 7);
    ctx.fillStyle = abandoned ? '#C98D87' : '#B9C2CB'; ctx.fill();
    ctx.fillStyle = abandoned ? '#A65D57' : '#7C8794';
    ctx.fillText(stLabel, sx, y0 + 20.5);
    ctx.textAlign = 'left';
  }

  // 标题：占满宽度
  const titleTop = y0 + 14;
  ctx.font = '700 18px "Microsoft YaHei"';
  const lines = wrapText(n.title || '未命名节点', innerW, '700 18px "Microsoft YaHei"', two ? 2 : 1);
  ctx.fillStyle = dead ? '#6F7A86' : '#172033';
  ctx.textAlign = 'left'; ctx.textBaseline = 'top';
  lines.forEach((ln, i) => ctx.fillText(ln, padX, titleTop + i * 25));

  // 摘要：标题下方最多两行，直接说明这条讲什么
  const sumTop0 = titleTop + lines.length * 25 + 4;
  const footY = y0 + h - 17;
  const room = footY - 16 - sumTop0;                 // 去掉底行占位
  const maxSumLines = Math.max(0, Math.min(2, Math.floor(room / 17)));
  if (maxSumLines > 0) {
    const summaryLines = wrapText(String(n.summary || '').replace(/\s+/g, ' ').trim(), innerW, '400 12px "Microsoft YaHei"', maxSumLines);
    if (summaryLines.length && summaryLines[0]) {
      ctx.font = '400 12px "Microsoft YaHei"';
      ctx.fillStyle = dead ? '#7D838A' : '#515B66';
      summaryLines.forEach((ln, i) => ctx.fillText(ln, padX, sumTop0 + i * 17));
    }
  }

  // 出处标识（右下，类型胶囊左侧）
  const hasSrc = !!(n.source && n.source.file);
  const badge = hasSrc ? '原文' : '无原文';
  ctx.font = '500 10px "Microsoft YaHei"';
  const bw = ctx.measureText(badge).width + 14;
  ctx.font = '600 13px "Microsoft YaHei"';
  const tnameW = ctx.measureText(TYPE_NAME[n.type] || n.type).width + 16;
  ctx.font = '500 10px "Microsoft YaHei"';
  const bx = x0 + w - 14 - tnameW - 8 - bw;
  const by = (y0 + h - 17) - 9;
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (hasSrc) {
    roundRect(bx, by, bw, 18, 4);
    ctx.fillStyle = '#EAF2FC'; ctx.fill();
    ctx.strokeStyle = '#CFE0F5'; ctx.lineWidth = 0.8; ctx.stroke();
    ctx.fillStyle = '#2C5C8F';
    ctx.fillText(badge, bx + bw / 2, by + 9.5);
  } else {
    ctx.setLineDash([3, 3]);
    roundRect(bx, by, bw, 18, 4);
    ctx.fillStyle = '#F8FAFC'; ctx.fill();
    ctx.strokeStyle = '#C9D3DE'; ctx.lineWidth = 1; ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#7A8794';
    ctx.fillText(badge, bx + bw / 2, by + 9.5);
  }
  ctx.restore();

  // 底行：日期（左，与类型同高）
  const metaY = y0 + h - 17;
  ctx.font = '600 14px "Microsoft YaHei"';
  ctx.fillStyle = '#20242A';
  ctx.textBaseline = 'middle';
  const dateStr = two ? String(n.content_at || '') : String(n.content_at || '').slice(5);
  // 底行合成一条：日期 · 第N步 · 创建人（统一字号，避免多次测量错位）
  let footStr = dateStr;
  if (n._step) footStr += ' · 第 ' + n._step + '/' + n._steps + ' 步';
  const creator = String(n._createdByName || '').trim();

  ctx.font = '500 13px "Microsoft YaHei"';
  const srcName = !!(n.source && n.source.file) ? '原文' : '无原文';
  ctx.font = '500 10px "Microsoft YaHei"';
  const srcBadgeW = ctx.measureText(srcName).width + 14;
  const footLimit = x0 + w - 14 - tnameWpFor(n) - srcBadgeW - 12 - padX;
  ctx.font = '500 13px "Microsoft YaHei"';
  const short = creator.length > 4 ? creator.slice(0, 4) : creator;
  if (short) {
    const withWho = footStr + ' · ' + short;
    if (ctx.measureText(withWho).width <= footLimit) footStr = withWho;
  }
  if (ctx.measureText(footStr).width > footLimit) {
    while (footStr.length > 4 && ctx.measureText(footStr + '…').width > footLimit) footStr = footStr.slice(0, -1);
    footStr += '…';
  }
  ctx.fillStyle = '#5F6973';
  ctx.fillText(footStr, padX, metaY);


  // 类型胶囊（右下）
  const tname = TYPE_NAME[n.type] || n.type;
  ctx.font = '600 13px "Microsoft YaHei"';
  const tw = ctx.measureText(tname).width + 16;
  const th = 20;
  const tx = x0 + w - 14 - tw;
  roundRect(tx, metaY - th / 2, tw, th, 5);
  ctx.fillStyle = dead ? '#F0F0EE' : '#F4F4F1'; ctx.fill();
  ctx.fillStyle = dead ? '#78838F' : col;
  ctx.textAlign = 'center';
  ctx.fillText(tname, tx + tw / 2, metaY + 0.5);
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
}

function hexA(hex, a) {
  const h = String(hex).replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
}

function drawMaterial(it, hot) {
  // 选中 / 联动高亮：和主卡保持同样的视觉语言
  if (hot || (linkedHighlight && linkedHighlight.has(it.id))) {
    const br = 8;
    roundRect(it.x - it.w / 2 - 3, it.y - it.h / 2 - 3, it.w + 6, it.h + 6, br + 2);
    ctx.strokeStyle = hot ? '#1F3A5F' : 'rgba(31,58,95,.55)';
    ctx.lineWidth = hot ? 2.4 : 2;
    ctx.stroke();
  }
  const { x, y, w, h, n } = it;
  if (false) {
    const col0 = COLOR[n.type] || '#8A97A5';
    const xm = x - w / 2, ym = y - h / 2;
    roundRect(xm, ym, w, h, 5);
    ctx.fillStyle = '#FFFFFF'; ctx.fill();
    ctx.strokeStyle = '#E1E8F0'; ctx.lineWidth = 1; ctx.stroke();
    ctx.fillStyle = col0;
    roundRect(xm, ym, 3, h, 1.5); ctx.fill();
    const sw = w * cam.k - 14;
    if (sw > 16) {
      ctx.save();
      ctx.translate(xm + 7 / cam.k, y);
      ctx.scale(1 / cam.k, 1 / cam.k);
      ctx.font = '400 11px "Microsoft YaHei"';
      ctx.fillStyle = '#3A4654';
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      let t2 = String(n.title || '材料');
      if (ctx.measureText(t2).width > sw) {
        while (t2.length > 1 && ctx.measureText(t2 + '…').width > sw) t2 = t2.slice(0, -1);
        t2 += '…';
      }
      ctx.fillText(t2, 0, 0);
      ctx.restore();
    }
    return;
  }
  const col = COLOR[n.type] || '#8A97A5';
  const x0 = x - w / 2, y0 = y - h / 2;
  roundRect(x0, y0, w, h, 7);
  ctx.fillStyle = '#FFFFFF'; ctx.fill();
  ctx.strokeStyle = '#DDE6EF'; ctx.lineWidth = 1; ctx.stroke();
  icon(n.type, x0 + 14, y, 6, col);
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.font = '400 12px "Microsoft YaHei"';
  ctx.fillStyle = '#111827';
  ctx.fillText(fitText(n.title, w - 34), x0 + 26, y - 7);
  ctx.font = '700 10.5px "Microsoft YaHei"';
  const tn = TYPE_NAME[n.type] || n.type;
  ctx.fillStyle = col;
  ctx.fillText(tn, x0 + 26, y + 9);
  const tw = ctx.measureText(tn).width;
  ctx.font = '400 10px "Microsoft YaHei"';
  ctx.fillStyle = '#8A97A5';
  ctx.fillText('· ' + n.content_at.slice(5), x0 + 26 + tw + 5, y + 9);
}

function fitText(s, maxW) {
  if (ctx.measureText(s).width <= maxW) return s;
  let t = s;
  while (t.length > 2 && ctx.measureText(t + '…').width > maxW) t = t.slice(0, -1);
  return t + '…';
}

/* 绘制包装：记录单帧耗时（真实浏览器里可用 __DRAW_MS__ 观察） */
function draw() {
  // 相机自愈：异常值（NaN/超大/负数）会让整棵树画到看不见的地方
  if (!isFinite(cam.k) || !isFinite(cam.x) || !isFinite(cam.y) || cam.k < 0.15 || cam.k > 1.4) {
    const bad = { k: cam.k, x: cam.x, y: cam.y };
    cam.k = 1; cam.x = 0; cam.y = 0;
    if (model && model.items && model.items.length) { try { fit(false); } catch (e) {} }
    // 记录一次（便于统计频率），并给用户一个轻提示
    try {
      fetch('/api/clientlog', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ kind: 'cam-reset', bad: bad, k: cam.k }),
      }).catch(function () {});
    } catch (e) {}
    const zm2 = document.getElementById('st-zoom');
    if (zm2) { zm2.textContent = '视图已重置'; setTimeout(function () { draw(); }, 1200); }
  }
  const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  drawBody();
  window.__DRAW_MS__ = +((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0).toFixed(2);
  const zm = document.getElementById('st-zoom');
  if (zm) {
    const pct = Math.round(cam.k * 100) + '%';
    zm.textContent = pct;
    zm.title = '';
  }
}

function drawBody() {
  if (!ctx) return;
  window.__DRAWN__ = (window.__DRAWN__ || 0) + 1;
  const __t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#E9EEF6'; ctx.fillRect(0, 0, W, H);
  // 点阵：空间提示，随缩放变稀并淡出；一次 path 填充，避免逐点开销
  (function drawDots() {
    const step = 24 * cam.k;
    if (step < 8) return;
    const alpha = Math.min(0.12, 0.10 * Math.min(1, (step - 8) / 8));
    if (alpha <= 0.01) return;
    const ox = ((cam.x % step) + step) % step;
    const oy = ((cam.y % step) + step) % step;
    const r = Math.max(0.6, Math.min(1.3, 0.75 * cam.k));
    ctx.save();
    ctx.beginPath();
    for (let x = ox - step; x < W + step; x += step) {
      for (let y = oy - step; y < H + step; y += step) {
        ctx.rect(x, y, r, r);
      }
    }
    ctx.fillStyle = 'rgba(30,70,130,' + alpha.toFixed(3) + ')';
    ctx.fill();
    ctx.restore();
  })();
  if (!model.items || !model.items.length) { drawEmpty(); return; }

  ctx.save();
  ctx.translate(cam.x, cam.y); ctx.scale(cam.k, cam.k);

  // ---------- 连线 ----------
  (model.links || []).forEach((l) => {
    const dead = l.status === 'abandoned';
    const material = l.kind === 'material';
    const pts = l.points || [];
    if (pts.length < 2) return;

    ctx.strokeStyle = material ? '#DCE4EE' : (dead ? '#B7C2CE' : '#C2CEDB');
    ctx.lineWidth = material ? 1.2 : (dead ? 1.5 : 1.8);
    if (dead) ctx.setLineDash([5, 4]);
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.stroke();
    if (dead) ctx.setLineDash([]);

    if (material) {
      const s0 = pts[0];
      ctx.beginPath(); ctx.arc(s0.x, s0.y, 2.4, 0, 7); ctx.fillStyle = '#C6D2E0'; ctx.fill();
      return;
    }

    const end = pts[pts.length - 1];
    const prev = pts[pts.length - 2] || end;
    const vertical = Math.abs(end.x - prev.x) < 0.5;
    ctx.beginPath();
    if (vertical) { ctx.moveTo(end.x, end.y); ctx.lineTo(end.x - 4.5, end.y - 9); ctx.lineTo(end.x + 4.5, end.y - 9); }
    else { ctx.moveTo(end.x, end.y); ctx.lineTo(end.x - 9, end.y - 4.5); ctx.lineTo(end.x - 9, end.y + 4.5); }
    ctx.closePath(); ctx.fillStyle = dead ? '#B7C2CE' : '#C2CEDB'; ctx.fill();

    if (dead) {
      ctx.strokeStyle = '#AEB8C4'; ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(end.x - 5, end.y - 13); ctx.lineTo(end.x + 5, end.y - 3);
      ctx.moveTo(end.x + 5, end.y - 13); ctx.lineTo(end.x - 5, end.y - 3);
      ctx.stroke();
    }
  });

  // ---------- 衔接文字（引擎算好位置，这里只画） ----------
  (model.labels || []).forEach((L0) => {
    const r = L0.rect;
    roundRect(r.x, r.y, r.w, r.h, 6);
    ctx.fillStyle = 'rgba(255,255,255,.94)'; ctx.fill();
    ctx.strokeStyle = '#DCE4EE'; ctx.lineWidth = 0.9; ctx.stroke();
    ctx.fillStyle = '#33404D';
    ctx.font = '600 12.5px "Microsoft YaHei"';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const lns = L0.lines || [L0.text];
    const lh = 16;
    const top = r.y + r.h / 2 - (lns.length - 1) * lh / 2;
    lns.forEach((ln, i) => ctx.fillText(ln, r.x + r.w / 2, top + i * lh + 0.5));
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  });

  // 材料衔接：材料右缘 → 宿主左缘
  (model.mats || []).forEach((m) => {
    const owner = model.byId.get(m.ownerId);
    if (!owner) return;
    const cy = m.y + m.h / 2;
    ctx.strokeStyle = '#DCE4EE'; ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(m.x + m.w, cy);
    ctx.lineTo(owner.x - owner.w / 2, cy);
    ctx.stroke();
    ctx.beginPath(); ctx.arc(m.x + m.w, cy, 2.4, 0, 7); ctx.fillStyle = '#C6D2E0'; ctx.fill();
    ctx.beginPath(); ctx.arc(owner.x - owner.w / 2, cy, 2, 0, 7); ctx.fill();
  });

  // 材料容器
  (model.boxes || []).forEach((b) => {
    const its = (b.items || []).map((n) => model.byId.get(n.id)).filter(Boolean);
    if (!its.length) return;
    const xs = its.map((i) => i.x), ys = its.map((i) => i.y);
    const hw0 = its[0].w / 2;
    const x0 = Math.min(...xs) - hw0 - 12, x1 = Math.max(...xs) + hw0 + 12;
    const y0 = Math.min(...ys) - its[0].h / 2 - 10, y1 = Math.max(...ys) + its[0].h / 2 + (b.more > 0 ? 22 : 10);
    roundRect(x0, y0, x1 - x0, y1 - y0, 8);
    ctx.fillStyle = '#FBFCFD'; ctx.fill();
    ctx.strokeStyle = '#E6ECF3'; ctx.lineWidth = 1; ctx.stroke();
    const owner = model.byId.get(b.ownerId);
    if (owner) {
      ctx.strokeStyle = '#E1E8F0';
      ctx.beginPath(); ctx.moveTo(owner.x, owner.y + owner.h / 2); ctx.lineTo(owner.x, y0); ctx.stroke();
    }
    if (b.more > 0) {
      const label = '+' + b.more + ' 项';
      ctx.font = '400 10px "Microsoft YaHei"';
      const lw2 = ctx.measureText(label).width + 14;
      roundRect(x1 - lw2 - 8, y1 - 20, lw2, 16, 5);
      ctx.fillStyle = '#F1F4F7'; ctx.fill();
      ctx.fillStyle = '#8A97A5'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(label, x1 - lw2 / 2 - 8, y1 - 12);
      ctx.textAlign = 'left';
    }
  });

  function it_w(i) { return i.w; }

  // 项目内所有条目（只画视口内的，3000 条时省掉绝大部分绘制）
  const viewWorld = {
    x: (-cam.x) / cam.k - 40,
    y: (-cam.y) / cam.k - 40,
    w: W / cam.k + 80,
    h: H / cam.k + 80,
  };
  let drawnCards = 0;
  model.items.forEach((it) => {
    const box = { x: it.x - it.w / 2, y: it.y - it.h / 2, w: it.w, h: it.h };
    if (window.PGLayout && PGLayout.visible && !PGLayout.visible(box, viewWorld, 24)) return;
    drawnCards++;
    const isSel = hovered === it.id || selected === it.id || selectedSet.has(it.id);
    if (it.kind === 'material') drawMaterial(it, isSel);
    else drawCard(it, isSel);
  });
  window.__DRAWN_CARDS__ = drawnCards;
  window.__DRAW_INFO__ = { items: model.items.length, drawn: drawnCards, cam: { x: Math.round(cam.x), y: Math.round(cam.y), k: +cam.k.toFixed(3) }, view: { x: Math.round(viewWorld.x), y: Math.round(viewWorld.y), w: Math.round(viewWorld.w), h: Math.round(viewWorld.h) }, first: model.items[0] ? { x: Math.round(model.items[0].x), y: Math.round(model.items[0].y), w: model.items[0].w } : null };

  // 高亮环
  const hl = (window.PGTree && window.PGTree._highlight && window.PGTree._highlight()) || [];
  hl.forEach((id) => {
    const it = model.byId.get(id);
    if (!it) return;
    roundRect(it.x - it.w / 2 - 3, it.y - it.h / 2 - 3, it.w + 6, it.h + 6, 12);
    ctx.strokeStyle = '#8D7CF0'; ctx.lineWidth = 2.4; ctx.stroke();
    ctx.strokeStyle = 'rgba(141,124,240,.20)'; ctx.lineWidth = 8; ctx.stroke();
  });

  ctx.restore();
}

/* ================= 交互 ================= */
function pick(sx, sy) {
  const [wx, wy] = toWorld(sx, sy);
  const list = model.items;
  for (let i = list.length - 1; i >= 0; i--) {
    const it = list[i];
    if (wx >= it.x - it.w / 2 && wx <= it.x + it.w / 2 && wy >= it.y - it.h / 2 && wy <= it.y + it.h / 2) return it;
  }
  return null;
}

/* 把流程图里选中的卡片同步成 AI 输入框上方的 @ 标签 */
function updateAskMentions() {
  let box = document.getElementById('ask-mentions');
  if (!box) {
    const ask = document.getElementById('ask');
    if (!ask) return;
    box = document.createElement('div');
    box.id = 'ask-mentions';
    box.className = 'ask-mentions';
    const anchor = ask.querySelector('.floating-composer') || ask.querySelector('.ask-bar');
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(box, anchor);
    else ask.appendChild(box);
  }
  const cardNodes = Array.from(selectedSet).map((id) => (S.nodes || []).find((x) => x.id === id)).filter(Boolean);
  const structs = (window.__PG_STRUCT_PICKED__ || []).slice();
  const key = cardNodes.map((x) => 'c:' + x.id).join(',') + '|' + structs.map((x) => 's:' + x.id).join(',');
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  let html = '';
  cardNodes.forEach((x) => { html += '<span class="ask-mention" data-kind="card" data-id="' + esc2(x.id) + '" title="点击取消选中">@' + esc2(x.title || '卡片') + ' ×</span>'; });
  structs.forEach((x) => { html += '<span class="ask-mention" data-kind="struct" data-id="' + esc2(x.id) + '" title="点击取消选中">@' + esc2(x.title || '部分') + ' ×</span>'; });
  box.innerHTML = html;
  box.querySelectorAll('[data-kind]').forEach((el) => {
    el.onclick = () => {
      if (el.dataset.kind === 'card') {
        selectedSet.delete(el.dataset.id);
        if (selected === el.dataset.id) selected = null;
        try { draw(); } catch (e) {}
      } else {
        const arr = window.__PG_STRUCT_PICKED__ || [];
        const i = arr.findIndex((x) => x.id === el.dataset.id);
        if (i >= 0) arr.splice(i, 1);
        try { if (window.__PG_STRUCT_REFRESH__) window.__PG_STRUCT_REFRESH__(); } catch (e) {}
      }
      updateAskMentions(); updateSelStatus();
    };
  });
  box.style.display = (cardNodes.length || structs.length) ? 'flex' : 'none';
}
function updateSelStatus() {
  const selEl = document.getElementById('st-sel');
  if (!selEl) return;
  const nodes = Array.from(selectedSet).map((id) => (S.nodes || []).find((x) => x.id === id)).filter(Boolean);
  selEl.textContent = nodes.length ? ('已选 ' + nodes.length + ' 张：' + nodes.slice(0, 3).map((x) => x.title).join('、') + (nodes.length > 3 ? '…' : '')) : '';
}

function bindUI() {
  canvas.addEventListener('wheel', (e) => {
    clearTimeout(window.__PG_CAM_T__);
    const camPid = curProject;
    window.__PG_CAM_T__ = setTimeout(() => { if (window.__PG_SAVE_CAM__) window.__PG_SAVE_CAM__(camPid); }, 400);
    userMovedCam = true;
    e.preventDefault();
    const k2 = clamp(cam.k * Math.exp(-e.deltaY * 0.0012), 0.2, 3);
    const [wx, wy] = toWorld(e.offsetX, e.offsetY);
    cam.k = k2; cam.x = e.offsetX - wx * k2; cam.y = e.offsetY - wy * k2;
    draw();
  }, { passive: false });

  canvas.addEventListener('mousedown', (e) => {
    lastPointer = { x: e.offsetX, y: e.offsetY };
    const it = pick(e.offsetX, e.offsetY);
    if (it) { onCardClick(it.id, e); return; }
    if (selected || selectedSet.size) { selected = null; selectedSet.clear(); updateAskMentions(); draw(); const sEl = document.getElementById('st-sel'); if (sEl) sEl.textContent = ''; }
    const pnEl = document.getElementById('panel'), pvEl = document.getElementById('preview');
    if (pnEl) pnEl.classList.add('hidden');
    if (pvEl) pvEl.classList.add('hidden');
    panning = { x: e.offsetX - cam.x, y: e.offsetY - cam.y };
    userMovedCam = true;
  });

  window.addEventListener('mousemove', (e) => {
    const r = canvas.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    if (panning) { cam.x = sx - panning.x; cam.y = sy - panning.y; draw(); return; }
    const it = pick(sx, sy);
    const id = it ? it.id : null;
    if (id !== hovered) {
      hovered = id;
      canvas.style.cursor = id ? 'pointer' : 'default';
      draw();
    }
  });

  window.addEventListener('mouseup', () => { panning = null; if (window.__PG_SAVE_CAM__) window.__PG_SAVE_CAM__(); });
window.addEventListener('blur', () => { if (window.__PG_SAVE_CAM__) window.__PG_SAVE_CAM__(); });
window.addEventListener('beforeunload', () => { if (window.__PG_SAVE_CAM__) window.__PG_SAVE_CAM__(); });

  canvas.addEventListener('contextmenu', (e) => {
    const it = pick(e.offsetX, e.offsetY);
    if (!it) return;
    e.preventDefault();
    showNodeMenu(e.clientX, e.clientY, it.id);
  });

  canvas.addEventListener('dblclick', (e) => {
    const it = pick(e.offsetX, e.offsetY);
    if (it) {
      // 双击只做选中，不自动跳到节点详情（详情要靠右栏 tab）
      try { onCardClick(it.id, e); } catch (err) {}
      return;
    }
    // 空白处双击：回到整棵树（强制，忽略记忆）
    userMovedCam = false;
    fit(true);
    toast('已回到全图');
  });

  const exportBtn = $('#set-export');
  if (exportBtn) exportBtn.onclick = exportPng;
  const setBtn = $('#btn-set');
  if (setBtn) setBtn.onclick = () => { if (window.__PG_WEB__) openPageTab('settings'); else openSettings(); };
  const newGo = $('#set-newgo');
  if (newGo) newGo.onclick = async () => {
    const name = ($('#set-newproj').value || '').trim();
    if (!name) return toast('先填项目名');
    const r = await window.api.createProject({ name });
    if (r.error) return toast(r.error);
    S = await window.api.state();
    curProject = r.id; renderTabs(); rebuild();
    $('#set').classList.add('hidden');
    toast('已新建：' + r.name);
  };
  const newInput = $('#set-newproj');
  if (newInput) newInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') newGo && newGo.click(); });

  const delProj = $('#set-delproj');
  if (delProj) delProj.onclick = async () => {
    const p = S.projects.find((x) => x.id === curProject);
    if (!p) return toast('没有可删的项目');
    if (!confirm('删除项目「' + p.name + '」及其全部条目与关系？\n（会先备份为 state.before-delete.json）')) return;
    const r = await window.api.deleteProject({ id: curProject });
    if (r.error) return toast(r.error);
    S = await window.api.state();
    curProject = (S.projects[0] || {}).id || null;
    renderTabs(); rebuild();
    $('#set').classList.add('hidden');
    toast('已删除「' + r.name + '」：' + r.removedNodes + ' 条记录');
  };

  const clearAll = $('#set-clear');
  if (clearAll) clearAll.onclick = async () => {
    if (!confirm('清空所有项目、条目与关系？\n（会先备份为 state.before-clear.json）')) return;
    const r = await window.api.clearAll();
    if (r.error) return toast(r.error);
    S = await window.api.state();
    curProject = null; selected = null;
    renderTabs(); rebuild();
    $('#set').classList.add('hidden');
    toast('已清空：' + r.removedNodes + ' 条记录');
  };

  const setSave = $('#set-save');
  if (setSave) setSave.onclick = saveSettings;
  const setReset = $('#set-reset');
  if (setReset) setReset.onclick = async () => {
    if (!confirm('用演示数据覆盖当前数据？（会先备份为 state.bak.json）')) return;
    const r = await window.api.resetState();
    if (r && r.ok) { S = await window.api.state(); renderTabs(); rebuild(); toast('已重置'); $('#set').classList.add('hidden'); }
    else toast('重置失败');
  };
  document.querySelectorAll('[data-set-close]').forEach((b) => { b.onclick = () => $('#set').classList.add('hidden'); });
  const askBtn = $('#btn-ask');
  if (askBtn) askBtn.onclick = () => openAsk();
  const askGo = $('#ask-go');
  if (askGo) askGo.onclick = submitAsk;
  const askCompactBtn = $('#ask-compact');
  if (askCompactBtn) askCompactBtn.onclick = compactAiHistory;
  const askClose = $('#ask-close');
  if (askClose) askClose.onclick = closeAsk;
  const askInput = $('#ask-input');
  if (askInput) {
    const grow = () => {
      askInput.style.height = 'auto';
      askInput.style.height = Math.min(150, Math.max(34, askInput.scrollHeight)) + 'px';
    };
    askInput.addEventListener('input', grow);
    askInput.addEventListener('keyup', grow);
    askInput.addEventListener('paste', () => setTimeout(grow, 30));
    askInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitAsk(); setTimeout(grow, 30); return; }
      if (e.key === 'Escape') closeAsk();
    });
    setTimeout(grow, 50);
    window.__PG_GROW_ASK__ = grow;
  }
  $('#btn-capture').onclick = () => { $('#modal').classList.remove('hidden'); $('#m-date').valueAsDate = new Date(); $('#m-text').focus(); };
  $('#m-go').onclick = function () {
    if (typeof doCapture === 'function') return doCapture.apply(null, arguments);
    toast(window.__PG_WEB__ ? '团队版暂不支持在网页里录入，请在桌面版录入后再同步' : '录入功能不可用');
  };
  document.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => $('#modal').classList.add('hidden'); });

  const pvc = document.getElementById('pv-close');
  if (pvc) pvc.onclick = closePreview;
  const pve = document.getElementById('pv-extern');
  if (pve) pve.onclick = () => { if (pvNode) window.api.openFileExtern({ nodeId: pvNode.id }); };
  const pc = document.getElementById('p-close');
  if (pc) pc.onclick = () => { selected = null; $('#panel').classList.add('hidden'); draw(); };

  $('#search').addEventListener('input', (e) => { clearTimeout(window._st); window._st = setTimeout(() => doSearch(e.target.value), 200); });
  $('#search').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.target.value = ''; $('#search-hint').classList.remove('on'); draw(); }
  });

  document.addEventListener('keydown', (e) => {
    if (['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
    if (e.key === '/') { e.preventDefault(); $('#search').focus(); }
    if (e.key === 'Escape') { $('#panel').classList.add('hidden'); $('#preview').classList.add('hidden'); selected = null; draw(); }
    if (e.key === 'f' || e.key === 'F') fit(true, true);
  });
}

/* ================= 详情 ================= */
function relation(id) {
  const n = S.nodes.find((x) => x.id === id);
  if (!n) return { prev: null, next: null };
  const parents = (n.parents && n.parents.length) ? n.parents : (n.parent ? [n.parent] : []);
  const prevId = parents[0];
  const prev = prevId ? S.nodes.find((x) => x.id === prevId) : null;
  const nextCandidates = S.edges.filter((e) => e.kind === 'derived' && e.to === id)
    .map((e) => S.nodes.find((x) => x.id === e.from))
    .filter((x) => x && x.project === n.project)
    .sort((a, b) => msOf(a.content_at) - msOf(b.content_at));
  const next = nextCandidates[0] || null;
  return { prev, next };
}

window.addEventListener('DOMContentLoaded', function () {
  if (!window.__PG_WEB__ || window.__PG_CLICK_BOUND__) return;
  window.__PG_CLICK_BOUND__ = true;
  canvas.addEventListener('click', function (e) {
    const it = pick(e.offsetX, e.offsetY);
    // 单击选中由 mousedown 处理（这里不再重复）
  });
  // 双击行为统一由主处理器负责（打开应用内预览 / 空白处复位），这里不再重复绑定
});

function select(id) {
  if (id !== editorState.id) editorOpen = false;
  if (window.__PG_WEB__ && editorState.dirty && editorState.id && editorState.id !== id) {
    const ok = window.confirm('这条还有未保存的修改，离开就丢了。仍要打开另一条吗？');
    if (!ok) return;
    editorState = { id: editorState.id, dirty: false };
  }
  try {
    if (window.__PG_WEB__ && id) {
      const node = S.nodes.find((x) => x.id === id);
      if (node && node._unread) {
        node._unread = false;
        const it = model && model.items && model.items.find((x) => x.id === id);
        if (it) it.unread = false;
        if (window.api && window.api.read) window.api.read({ nodeId: id });
        scheduleDraw();
      }
    }
  } catch (e) {}

  const _selEl0 = document.getElementById('st-sel'); if (_selEl0 && !id) _selEl0.textContent = '';
  if (window.showPanel) showPanel(true);
  if (window.PGDebug && window.PGDebug.setSel) window.PGDebug.setSel(id);
  const n = S.nodes.find((x) => x.id === id);
  if (!n) return;
  selected = id; selectedSet = new Set([id]); updateAskMentions(); updateSelStatus(); draw();
  if (window.__PG_WEB__ && typeof renderDetailV2 === 'function' && n) { renderDetailV2(n); return; }

  $('#p-title').textContent = n.title;
  $('#p-meta').textContent = `${TYPE_NAME[n.type] || n.type} · ${n.content_at}` +
    (n.tag ? ` · tag ${n.tag}` : '') + (n.status === 'abandoned' ? ' · 已放弃' : '');

  const body = $('#p-body'); body.innerHTML = '';

  // 上游链：从起点到这条
  const parentOf2 = (x) => x.parent || (x.parents && x.parents[0]) || null;
  const chain = [];
  let cur = n, guard = 0;
  while (cur && guard++ < 20) {
    const pid = parentOf2(cur);
    const p = pid ? S.nodes.find((x) => x.id === pid) : null;
    if (!p) break;
    chain.unshift(p);
    cur = p;
  }
  if (chain.length) {
    const chainBox = document.createElement('div');
    chainBox.className = 'pg-chain';
    const label = document.createElement('span');
    label.className = 'pg-chain-l';
    label.textContent = '从这来';
    chainBox.appendChild(label);
    chain.slice(-6).forEach((x, i) => {
      if (i > 0) {
        const sep = document.createElement('span');
        sep.className = 'pg-chain-sep';
        sep.textContent = '›';
        chainBox.appendChild(sep);
      }
      const link = document.createElement('a');
      link.className = 'pg-chain-a';
      link.href = 'javascript:void 0';
      link.textContent = x.title;
      link.onclick = () => gotoNode(x.id);
      chainBox.appendChild(link);
    });
    body.appendChild(chainBox);
  }

  // 前后关系：后来接了什么 / 有没有后继
  const childOf = (x) => x.parent || (x.parents && x.parents[0]) || null;
  const kids = S.nodes
    .filter((x) => x.project === n.project && x.status !== 'deleted' && childOf(x) === n.id)
    .sort((p, q) => String(p.content_at || '').localeCompare(String(q.content_at || '')));
  const succ = kids[0];
  const succBox = document.createElement('div');
  succBox.className = 'pg-succ';
  if (succ) {
    succBox.innerHTML = '<span class="pg-succ-l">后来</span><a class="pg-succ-a" href="javascript:void 0">' + esc2(succ.title) + '</a>'
      + (kids.length > 1 ? '<span class="pg-succ-more">等 ' + kids.length + ' 条</span>' : '');
    succBox.querySelector('a').onclick = () => gotoNode(succ.id);
  } else if (n.status !== 'active') {
    succBox.innerHTML = '<span class="pg-succ-l">后来</span><span class="pg-succ-none">这条终止了，没有后继</span>';
  }
  if (succBox.innerHTML) body.appendChild(succBox);

  // 简介
  body.appendChild(h4('简介'));
  const sumMeta = document.createElement('div');
  sumMeta.className = 'pg-sum-meta';
  sumMeta.textContent = (n._step ? ('主线第 ' + n._step + ' / ' + n._steps + ' 步') : '')
    + (n.content_at ? ('　·　' + n.content_at) : '')
    + (n.status && n.status !== 'active' ? ('　·　' + (n.status === 'abandoned' ? '已放弃' : '已取代')) : '');
  if (sumMeta.textContent) body.appendChild(sumMeta);

  const sumText = String(n.summary || '').trim();
  const sumEl = div('summary pg-sum-block', sumText || '（没有摘要）');
  if (!sumText) sumEl.classList.add('empty');
  body.appendChild(sumEl);
  if (lastSearchTerm) highlightInDom(sumEl, lastSearchTerm);
  if (sumText && sumText.length < 18) {
    body.appendChild(div('pg-tip', '摘要偏短：补一句「为什么这么做 / 结论是什么」，别人才能一眼看懂'));
  }


  // 出处
  const src = n.source || {};
  body.appendChild(h4('出处'));
  if (src.file) {
    const box = div('src', '');
    box.innerHTML = `<div class="src-file">${src.file}</div>` + (src.manual ? '<span class="pg-manual-badge" id="pg-manual-badge">手工摘录</span>' : '');
    const pathEl = document.createElement('div');
    pathEl.className = 'src-path';
    pathEl.textContent = src.path || ('data/files/' + src.file);
    if (window.__PG_WEB__) {
      pathEl.title = '服务器上的存放路径';
      pathEl.style.cursor = 'default';
    } else {
      pathEl.title = '点击在文件夹中显示';
      pathEl.onclick = async () => {
        const r = await window.api.reveal({ nodeId: n.id });
        if (r && r.error) toast(r.error);
        else toast('已在文件夹中选中');
      };
    }
    box.appendChild(pathEl);
    const loc = src.locator || {};
    const locTxt = loc.kind === 'pdf' ? `第 ${loc.page} 页` : (loc.start != null ? `第 ${loc.start}–${loc.end} 字` : '');
    if (locTxt) box.appendChild(div('src-loc', locTxt + (window.__PG_WEB__ ? '' : ' · 点击路径在文件夹中显示')));
    const ex = div('src-ex', ''); ex.textContent = src.excerpt || '';
    if (src.excerpt) {
      box.appendChild(ex);
      if (lastSearchTerm) highlightInDom(ex, lastSearchTerm);
    }
    body.appendChild(box);

    const row = document.createElement('div'); row.className = 'btn-row';
    const b1 = document.createElement('button');
    b1.className = 'btn primary small'; b1.textContent = '在应用内打开';
    b1.onclick = () => { if (window.__PG_WEB__) openNodeFiles(n.id); else openPreview(n); };
    const b2 = document.createElement('button');
    b2.className = 'btn ghost small'; b2.textContent = '在文件夹中显示';
    b2.onclick = async () => {
      const r = await window.api.reveal({ nodeId: n.id });
      if (r && r.error) toast(r.error);
    };
    row.appendChild(b1);
    if (!window.__PG_WEB__) row.appendChild(b2);
    body.appendChild(row);
  } else {
    body.appendChild(div('summary', '粘贴输入，没有原始文件。'));
  }

  // 字段
  const ex = n.extra || {};
  if (Object.keys(ex).length) {
    body.appendChild(h4('字段'));
    const kv = div('kv', '');
    Object.entries(ex).forEach(([k, v]) => {
      kv.appendChild(div('k', k));
      const raw = String(v == null ? '' : v);
      const vEl = div('', raw.trim() ? raw : '—');
      if (!raw.trim()) vEl.style.color = '#B7C1CB';
      kv.appendChild(vEl);
      if (lastSearchTerm) highlightInDom(vEl, lastSearchTerm);
    });
    body.appendChild(kv);
  }

  const selEl = document.getElementById('st-sel');
  if (selEl) selEl.textContent = '已选中：' + (n.title || n.id);
  if (window.__PG_WEB__) {
    const ed = webEditor(n);
    if (ed) body.insertBefore(ed, body.firstChild);
  }
  $('#panel').classList.remove('hidden');
}

function h4(t) { return Object.assign(document.createElement('h4'), { textContent: t }); }
function div(cls, txt) { const d = document.createElement('div'); if (cls) d.className = cls; d.textContent = txt; return d; }

function relRow(tag, other, self) {
  const row = document.createElement('div');
  row.className = 'rel-row';
  const t = document.createElement('span'); t.className = 'rel-tag'; t.textContent = tag;
  const name = document.createElement('span'); name.className = 'rel-name'; name.textContent = other.title;
  const why = document.createElement('div'); why.className = 'rel-why';
  why.textContent = (other.extra && other.extra['理由']) ? other.extra['理由'] : '（没有记录原因）';
  row.appendChild(t); row.appendChild(name); row.appendChild(why);
  row.onclick = () => {
    select(other.id);
    const it = model.byId.get(other.id);
    if (it) { cam.x = W / 2 - it.x * cam.k; cam.y = H / 2 - it.y * cam.k; draw(); }
  };
  return row;
}

/* ================= 导出图片 ================= */
function exportPng() {
  try {
    const url = canvas.toDataURL('image/png');
    const a2 = document.createElement('a');
    a2.href = url;
    a2.download = (curProject || 'graph') + '-' + new Date().toISOString().slice(0, 10) + '.png';
    document.body.appendChild(a2); a2.click(); a2.remove();
    toast('已导出 PNG');
  } catch (e) { toast('导出失败：' + e.message); }
}

/* ================= 设置 ================= */
async function openSettings() {
  const el = $('#set');
  el.classList.remove('hidden');
  try {
    const c = await window.api.qaConfig();
    $('#set-base').value = c.baseURL || c.base || '';
    $('#set-base').dispatchEvent(new Event('input'));
    $('#set-model').value = c.model || '';
    $('#set-key').value = '';
    $('#set-key').placeholder = c.hasKey ? ('已保存：' + c.keyMask + '（留空则不修改）') : 'sk-...';
    const er = document.getElementById('set-err'); if (er) er.textContent = '';
    const saved = Array.isArray(c.models) ? c.models.map((x) => (typeof x === 'string' ? { id: x } : x)) : [];
    renderModelList(saved.length ? saved : (c.model ? [{ id: c.model, name: c.model }] : []),
      saved.map((x) => x.id));
    if (c.hasKey && !window.__PG_WEB__ && !window.__PG_MODELS_LOADED__) {
      setTimeout(() => {
        const b = document.getElementById('set-models');
        if (b) b.click();
        window.__PG_MODELS_LOADED__ = true;
      }, 120);
    }
    if (window.__PG_WEB__) {
      $('#set-tip').textContent = c.hasKey
        ? ('服务端已配置模型：' + String(c.model || '').replace(/^opencode-go\//, ''))
        : '服务端尚未配置模型 Key（见 server/data/qa_config.json）';
    } else {
      $('#set-tip').textContent = c.hasKey
        ? '已配置模型：' + c.model + '。保存后立即生效。'
        : '未配置时使用本地规划器（离线可用，准确率较低）';
    }
  } catch (e) {}
}
async function saveSettings() {
  const baseURL = $('#set-base').value.trim();
  const model = $('#set-model').value.trim();
  const apiKey = $('#set-key').value.trim();
  const payload = { baseURL, model };
  if (apiKey) payload.apiKey = apiKey;
  const r = await window.api.setQaConfig(payload);
  if (r && r.ok) { toast('已保存'); $('#set').classList.add('hidden'); }
  else toast('保存失败');
}

/* ================= 问一问 ================= */
function esc2(s) { return String(s || '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])); }

function openAsk(preset) {
  const el = $('#ask'); if (!el) return;
  el.classList.remove('hidden');
  const inp = $('#ask-input');
  if (preset) inp.value = preset;
  inp.focus();
  try { if (typeof updateAskMentions === 'function') updateAskMentions(); } catch (e) {}
  window.api.qaInfo().then((info) => {
    $('#ask-hintline').textContent =
      info.mode === 'model'
        ? `模型：${info.model}（API）· 工具：${info.tools.length} 个`
        : '离线模式：本地规划器（未配置 API key）。答案只基于结构化条目，可评估。';
  }).catch(() => {});
}

function closeAsk() { const el = $('#ask'); if (el) el.classList.add('hidden'); }

function askAppend(block) {
  const body = $('#ask-body');
  if (!body) return;
  const empty = body.querySelector('.ask-empty');
  if (empty && empty.textContent.indexOf('正在查') < 0) empty.remove();
  body.appendChild(block);
  body.scrollTop = body.scrollHeight;
}

async function submitAsk() {
  const input = $('#ask-input');
  if (!input) return;
  if (askState.sending) return; // 发送期间禁止重复提交
  let q = String(input.value || '').trim();
  const picked = Array.from(selectedSet).map((id) => (S.nodes || []).find((x) => x.id === id)).filter(Boolean);
  const pickedStruct = (window.__PG_STRUCT_PICKED__ || []).slice();
  if (!q && picked.length) q = '请结合我选中的这些卡片说明一下当前情况。';
  if (!q) return;

  // 本次请求固定引用：结构图选中的文件/文件夹（卡片单独走 cards）
  const refs = pickedStruct.map(function (x) {
    return { id: String(x.id), title: String(x.title || ''), kind: x.type === 'file' ? 'file' : 'folder', path: String(x.path || '') };
  });

  askState.sending = true;
  const compactBtn = $('#ask-compact');
  if (compactBtn) compactBtn.disabled = true;
  input.value = '';
  try { input.style.height = '34px'; input.dispatchEvent(new Event('input')); } catch (e) {}
  const body = $('#ask-body');
  if (!body) { askState.sending = false; return; }
  const empty = body.querySelector('.ask-empty');
  if (empty) empty.remove();

  // requestId：同一问题传输失败后重试会复用，服务端据此幂等，不重复执行模型
  const requestId = (askState.retry && askState.retry.q === q) ? askState.retry.requestId
    : ('req_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8));

  // 乐观 UI：服务端 start 事件返回后用真实 user 消息替换
  const optimistic = buildUserBubble(q, picked, pickedStruct);
  body.appendChild(optimistic);
  const waitEl = document.createElement('div');
  waitEl.className = 'ask-a wait';
  waitEl.textContent = '正在查…';
  body.appendChild(waitEl);
  body.scrollTop = body.scrollHeight;

  if (window.__PG_STRUCT_PICKED__) window.__PG_STRUCT_PICKED__.length = 0;
  try { updateAskMentions(); } catch (e) {}

  const payload = {
    project: curProject,
    q: q,
    model: ((document.getElementById('composer-model') || {}).value || ''),
    cards: picked.map(function (x) { return x.id; }),
    structure: refs.filter(function (x) { return x.kind === 'folder'; }).map(function (x) { return x.id; }),
    files: refs.filter(function (x) { return x.kind === 'file'; }).map(function (x) { return { id: x.id, name: x.title, path: x.path }; }),
    requestId: requestId,
  };

  const TOOL_CN = {
    list_projects: '列项目', search: '检索正文', get_node: '读条目',
    get_timeline: '取时间线', get_citations: '取出处', list_resources: '查资源',
  };
  const steps = [];
  let live = null;
  let result = null;
  try {
    if (window.__PG_WEB__ && typeof askStream === 'function') {
      result = await askStream(payload, function (ev) {
        if (!ev) return;
        if (ev.type === 'start') {
          if (ev.userMessage) {
            try { optimistic.replaceWith(buildAskItem(ev.userMessage)); } catch (e) {}
          }
          body.scrollTop = body.scrollHeight;
          return;
        }
        if (ev.type === 'compact') {
          toast('已压缩第 ' + ev.from + '–' + ev.to + ' 条早期对话，原始记录仍保留', 2600);
          return;
        }
        if (ev.type === 'reset') {
          // 清空本轮临时 delta，等重试结果
          if (live) { live.textContent = ''; live = null; }
          waitEl.className = 'ask-a wait';
          waitEl.textContent = '上下文超限，正在压缩重试…';
          return;
        }
        if (ev.type === 'delta') {
          if (!live) {
            waitEl.textContent = '';
            waitEl.className = 'ask-a live';
            live = document.createElement('span');
            waitEl.appendChild(live);
          }
          live.textContent += ev.text;
          body.scrollTop = body.scrollHeight;
          return;
        }
        if (ev.type === 'tool') {
          if (live) { live.textContent = ''; live = null; }
          steps.push(TOOL_CN[ev.tool] || ev.tool);
          waitEl.className = 'ask-a wait';
          waitEl.textContent = '正在查：' + steps.join(' → ') + '（第 ' + steps.length + ' 步）';
        } else if (ev.type === 'final') {
          waitEl.textContent = '正在整理答案…';
        }
        body.scrollTop = body.scrollHeight;
      });
    } else {
      result = await window.api.qa({ q: q, project: curProject, cards: picked.map(function (x) { return x.id; }) });
    }
  } catch (e) {
    const msg = String((e && e.message) || e);
    waitEl.className = 'ask-a err';
    waitEl.innerHTML = askErrorHtml(msg);
    toast('提问失败：' + msg);
    askState.retry = { q: q, requestId: requestId };
    askState.sending = false;
    if (compactBtn) compactBtn.disabled = false;
    if (window.__PG_WEB__) loadAiHistory(curProject); // 失败后重新拉历史对账，不再自动回退 /api/ask
    return;
  }

  if (!result || result.error) {
    const msg = (result && result.error) || '未知错误';
    waitEl.className = 'ask-a err';
    waitEl.innerHTML = askErrorHtml(msg);
    toast('提问失败：' + msg);
    askState.retry = { q: q, requestId: requestId };
    askState.sending = false;
    if (compactBtn) compactBtn.disabled = false;
    if (window.__PG_WEB__) loadAiHistory(curProject);
    return;
  }

  const assistantItem = result.assistantMessage || {
    role: 'assistant', kind: 'message', content: result.answer || '',
    citations: result.citations || [], meta: { mode: result.mode || '', accounting: result.accounting || null },
  };
  waitEl.replaceWith(buildAskItem(assistantItem));
  refreshAfterAi();
  body.scrollTop = body.scrollHeight;
  askState.retry = null;
  askState.sending = false;
  if (compactBtn) compactBtn.disabled = false;
  // 完成后只根据 primaryRef 定位（file/folder；card 用现有跳转，不把卡片 id 传给定位器）
  locateByPrimaryRef(result.primaryRef);
}


function esc(s) { return String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function sanitize(h) {
  return h.replace(/<script[\s\S]*?<\/script>/gi, '')
          .replace(/\son\w+\s*=\s*"[^"]*"/gi, '')
          .replace(/\son\w+\s*=\s*'[^']*'/gi, '')
          .replace(/javascript:/gi, '');
}

async function openPreview(n, fromTab) {
  if (!fromTab) { openTab(n); return; }
  if (!n) return;
  pvNode = n;
  const r = await window.api.preview({ nodeId: n.id });
  const box = $('#pv-body'), nameEl = $('#pv-name'), pv = $('#preview');
  pv.classList.remove('hidden');
  nameEl.textContent = r.name || n.title;
  box.innerHTML = '';
  if (r.error) { box.innerHTML = '<div class="summary">' + esc(r.error) + '</div>'; return; }

  if (r.kind === 'image') {
    const img = document.createElement('img'); img.src = r.dataUrl; box.appendChild(img); return;
  }
  if (r.kind === 'pdf') {
    box.appendChild(div('summary', 'PDF 暂不支持应用内预览（下一版接独立 PDF 视图），先用「外部打开」。'));
    const b = document.createElement('button');
    b.className = 'btn primary small'; b.style.marginTop = '10px'; b.textContent = '外部打开';
    b.onclick = () => window.api.openFileExtern({ nodeId: n.id });
    box.appendChild(b); return;
  }
  if (r.kind === 'docx') {
    box.innerHTML = '<div class="summary">正在解析 Word…</div>';
    try {
      const bin = atob(String(r.dataUrl).split(',')[1] || '');
      const buf = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
      if (!window.mammoth) await pgLoadScript('./vendor/mammoth.browser.min.js');
      const out = await window.mammoth.convertToHtml({ arrayBuffer: buf.buffer });
      const wrap = document.createElement('div');
      wrap.className = 'md docx';
      wrap.innerHTML = sanitize(out.value || '');
      box.innerHTML = '';
      box.appendChild(wrap);
      if (out.messages && out.messages.length) {
        const tip = div('summary', '（有 ' + out.messages.length + ' 处格式未能完全还原）');
        tip.style.marginTop = '10px'; tip.style.fontSize = '11.5px';
        box.appendChild(tip);
      }
    } catch (e) {
      box.innerHTML = '<div class="summary">Word 解析失败：' + esc(e.message) + '</div>';
    }
    return;
  }
  if (r.kind === 'xlsx') {
    box.appendChild(div('summary', '表格暂不支持应用内预览，先用「外部打开」。'));
    const b = document.createElement('button');
    b.className = 'btn primary small'; b.style.marginTop = '10px'; b.textContent = '外部打开';
    b.onclick = () => window.api.openFileExtern({ nodeId: n.id });
    box.appendChild(b);
    return;
  }
  if (r.kind === 'markdown') {
    const wrap = document.createElement('div'); wrap.className = 'md';
    wrap.innerHTML = sanitize(marked.parse(r.text || ''));
    if (r.excerpt) highlightInDom(wrap, r.excerpt);
    box.appendChild(wrap);
    scrollToMark(box); return;
  }
  if (r.kind === 'code') { box.appendChild(buildCode(r.text || '', r.start, r.end)); scrollToMark(box); return; }
  const pre = document.createElement('div'); pre.className = 'plain';
  const t = r.text || '';
  if (r.start != null && r.end != null && r.start >= 0) {
    pre.innerHTML = esc(t.slice(0, r.start)) + '<mark>' + esc(t.slice(r.start, r.end)) + '</mark>' + esc(t.slice(r.end));
  } else pre.textContent = t;
  box.appendChild(pre); if (r.start != null) scrollToMark(box);
}

function buildCode(text, start, end) {
  const wrap = document.createElement('div'); wrap.className = 'codewrap';
  const lines = text.split('\n');
  const ln = document.createElement('div'); ln.className = 'ln';
  const code = document.createElement('div'); code.className = 'code';
  let offset = 0;
  const parts = lines.map((line) => {
    const s0 = offset, s1 = offset + line.length;
    offset = s1 + 1;
    if (start != null && end != null && start < s1 && end > s0) {
      const a = Math.max(0, start - s0), b = Math.min(line.length, end - s0);
      return esc(line.slice(0, a)) + '<mark>' + esc(line.slice(a, b)) + '</mark>' + esc(line.slice(b));
    }
    return esc(line);
  });
  ln.innerHTML = lines.map((_, i) => i + 1).join('<br>');
  code.innerHTML = parts.join('\n');
  wrap.appendChild(ln); wrap.appendChild(code);
  return wrap;
}

function highlightInDom(root, needle) {
  const key = String(needle).slice(0, 30);
  if (!key) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const i = node.nodeValue.toLowerCase().indexOf(key.toLowerCase());
    if (i >= 0) {
      const range = document.createRange();
      range.setStart(node, i); range.setEnd(node, Math.min(node.nodeValue.length, i + key.length));
      const m = document.createElement('mark');
      try { range.surroundContents(m); } catch (e) {}
      return;
    }
  }
}
function scrollToMark(box) {
  const m = box.querySelector('mark');
  if (m) setTimeout(() => m.scrollIntoView({ block: 'center', behavior: 'smooth' }), 60);
}
function closePreview() { $('#preview').classList.add('hidden'); pvNode = null; }

/* =================================================================
   AI 指令总线：window.__PG__.exec(cmd, args)
   - 所有命令都返回纯 JSON，可被外部脚本 / MCP / 自动化直接调用
   - main 进程里的 ai:exec 也转发到这里
   ================================================================= */
const AI_COMMANDS = {
  ping: () => ({ ok: true, ts: Date.now() }),

  graph: () => ({
    project: curProject,
    projects: S.projects.map((p) => ({ id: p.id, name: p.name })),
    nodes: model.items.map((it) => ({
      id: it.id, kind: it.kind, title: it.n.title, type: it.n.type,
      date: it.n.content_at, status: it.n.status, tag: it.n.tag || null,
      x: Math.round(it.x), y: Math.round(it.y),
    })),
    trunk: model.trunk.map((n) => n.id),
    branches: model.binfo.map((b) => ({ name: b.name, items: b.items ? b.items.map((i) => i.id) : [] })),
    links: S.edges.filter((e) => e.kind !== 'uses').map((e) => ({ from: e.from, to: e.to, kind: e.kind })),
  }),

  node: ({ id }) => {
    const n = S.nodes.find((x) => x.id === id);
    if (!n) return { ok: false, error: 'no such node: ' + id };
    const rel = relation(id);
    return { ok: true, node: n, prev: rel.prev && rel.prev.id, next: rel.next && rel.next.id };
  },

  focus: ({ id }) => {
    const it = model.byId.get(id);
    if (!it) return { ok: false, error: 'no such node: ' + id };
    select(id);
    cam.x = W / 2 - it.x * cam.k; cam.y = H / 2 - it.y * cam.k; draw();
    return { ok: true, id };
  },

  open: async ({ id }) => {
    const n = S.nodes.find((x) => x.id === id);
    if (!n) return { ok: false, error: 'no such node: ' + id };
    await openPreview(n);
    return { ok: true, id };
  },

  search: async ({ q }) => {
    const r = await window.api.search({ q });
    return { ok: true, ...r };
  },

  project: ({ id }) => { setProject(id); return { ok: true, project: id }; },

  fit: () => { fit(true, true); return { ok: true, k: cam.k }; },

  capture: async ({ text, date }) => {
    const r = await window.api.capture({ text, date: date || null });
    S = await window.api.state();
    renderTabs(); rebuild();
    return { ok: true, ...r };
  },

  reveal: async ({ id }) => window.api.reveal({ nodeId: id }),

  select: ({ id }) => { select(id); return { ok: true, id }; },

  state: () => ({ ok: true, project: curProject, selected, locked: LOCKED, k: cam.k }),

  ask: async ({ q }) => {
    const r = await window.api.qa({ q: q, project: curProject });
    return { ok: true, ...r };
  },

  commands: () => ({ ok: true, commands: Object.keys(AI_COMMANDS) }),
};

function installAI() {
  window.__PG__ = {
    exec(cmd, args) {
      const fn = AI_COMMANDS[cmd];
      if (!fn) return { ok: false, error: 'unknown command: ' + cmd, available: Object.keys(AI_COMMANDS) };
      try { return fn(args || {}); } catch (e) { return { ok: false, error: String(e.message || e) }; }
    },
    commands: () => Object.keys(AI_COMMANDS),
    // 便捷方法
    focus: (id) => window.__PG__.exec('focus', { id }),
    node: (id) => window.__PG__.exec('node', { id }),
    graph: () => window.__PG__.exec('graph'),
  };
}

boot().catch(function (e) {
  window.__err = String((e && e.stack) || e);
  try { console.error('BOOT_FAIL ' + window.__err); } catch (x) {}
  try { document.dispatchEvent(new CustomEvent('pg:bootfail', { detail: { error: window.__err } })); } catch (x) {}
});



/* ================= 文件预览（标签页内） ================= */
function fileKind(f) {
  const m = String((f && f.mime) || '');
  const n = String((f && f.name) || '').toLowerCase();
  if (m.indexOf('image/') === 0 || /\.(svg|webp|bmp|ico)$/.test(n)) return 'image';
  if (m === 'application/pdf' || /\.pdf$/.test(n)) return 'pdf';
  if (m.indexOf('video/') === 0) return 'video';
  if (m.indexOf('audio/') === 0) return 'audio';
  if (/\.(docx|xlsx|pptx)$/.test(n)) return 'office';
  if (m === 'application/json' || /\.json$/.test(n)) return 'json';
  if (/\.(md|markdown)$/.test(n) || m === 'text/markdown') return 'markdown';
  if (/\.csv$/.test(n) || m === 'text/csv') return 'csv';
  if (m.indexOf('text/') === 0 || /\.(txt|log|js|mjs|cjs|ts|tsx|jsx|vue|py|go|rs|java|kt|php|rb|c|cpp|h|hpp|cs|swift|sql|html|htm|css|scss|less|xml|yml|yaml|ini|conf|toml|sh|bat|ps1|mdx|rst|tex)$/.test(n)) return 'text';
  return 'binary';
}

function rawUrl(id) { return '/api/files/' + encodeURIComponent(id) + '/raw'; }

function sanitizeHtml(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  tpl.content.querySelectorAll('script,iframe,object,embed,link,style,form').forEach((n) => n.remove());
  tpl.content.querySelectorAll('*').forEach((n) => {
    Array.prototype.slice.call(n.attributes).forEach((a) => {
      if (/^on/i.test(a.name)) n.removeAttribute(a.name);
      if (/^(href|src)$/i.test(a.name) && /^\s*javascript:/i.test(a.value || '')) n.removeAttribute(a.name);
    });
  });
  return tpl.innerHTML;
}

function renderFilePreview(f, box, nameEl) {
  const pvBodyMode2 = document.getElementById('pv-body');
  if (pvBodyMode2) pvBodyMode2.classList.remove('pv-msg-mode');
  const externBtn1 = document.getElementById('pv-extern');
  if (externBtn1) externBtn1.style.display = '';
  const closeBtn1 = document.getElementById('pv-close');
  if (closeBtn1) closeBtn1.style.display = '';
  if (nameEl) nameEl.textContent = f.name || '文件';
  box.innerHTML = '';
  const kind = fileKind(f);
  const sizeMb = (Number(f.size) || 0) / 1048576;

  const meta = document.createElement('div');
  meta.className = 'fp-meta';
  meta.innerHTML = '<span>' + esc2(f.path || f.name) + '</span><span>' + fsize(f.size) + '</span>'
    + '<span>' + esc2(f.ownerName || '') + '</span>'
    + (f.updatedAt ? '<span>' + esc2(String(f.updatedAt).replace('T', ' ').slice(0, 16)) + '</span>' : '');
  box.appendChild(meta);

  if (kind === 'image') {
    const img = document.createElement('img');
    img.className = 'fp-img';
    img.src = rawUrl(f.id);
    box.appendChild(img);
    return;
  }
  if (kind === 'pdf') {
    const fr = document.createElement('iframe');
    fr.className = 'fp-frame';
    fr.src = rawUrl(f.id);
    box.appendChild(fr);
    return;
  }
  if (kind === 'video' || kind === 'audio') {
    const el = document.createElement(kind === 'video' ? 'video' : 'audio');
    el.controls = true;
    el.className = 'fp-media';
    el.src = rawUrl(f.id);
    box.appendChild(el);
    return;
  }

  if (kind === 'office') {
    const tip = document.createElement('div');
    tip.className = 'pg-tip';
    tip.textContent = '以下是从 Office 文件提取的文字（不保留原排版），完整样式请下载查看。';
    box.appendChild(tip);
    const pre = document.createElement('pre');
    pre.className = 'fp-pre';
    pre.textContent = '正在提取…';
    box.appendChild(pre);
    fetch('/api/files/' + encodeURIComponent(f.id) + '/text', { credentials: 'same-origin' })
      .then((r) => r.json())
      .then((d) => { if (d.error) throw new Error(d.error); pre.textContent = d.text || '（空）'; })
      .catch((e) => { pre.remove(); box.appendChild(fallbackCard(f, '提取失败：' + e.message)); });
    return;
  }
  if ((kind === 'text' || kind === 'markdown' || kind === 'json' || kind === 'csv') && sizeMb < 3) {
    const pre = document.createElement('div');
    pre.className = 'fp-loading';
    pre.textContent = '加载中…';
    box.appendChild(pre);
    fetch(rawUrl(f.id), { credentials: 'same-origin' })
      .then((r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then((txt) => {
        pre.remove();
        if (kind === 'markdown' && window.marked) {
          const art = document.createElement('div');
          art.className = 'fp-md';
          art.innerHTML = sanitizeHtml(window.marked.parse(txt));
          box.appendChild(art);
          return;
        }
        if (kind === 'json') {
          let pretty = txt;
          try { pretty = JSON.stringify(JSON.parse(txt), null, 2); } catch (e) {}
          const pre2 = document.createElement('pre');
          pre2.className = 'fp-pre';
          pre2.textContent = pretty;
          box.appendChild(pre2);
          return;
        }
        if (kind === 'csv') {
          box.appendChild(renderCsvTable(txt));
          return;
        }
        const pre3 = document.createElement('pre');
        pre3.className = 'fp-pre';
        pre3.textContent = txt;
        box.appendChild(pre3);
      })
      .catch((e) => {
        pre.remove();
        box.appendChild(fallbackCard(f, '读取失败：' + e.message));
      });
    return;
  }

  box.appendChild(fallbackCard(f, kind === 'binary'
    ? '这种格式不能在页面里预览（Word / Excel / PPT / 压缩包等），请下载后用本机程序打开。'
    : '文件较大（' + fsize(f.size) + '），建议下载后查看。'));
}

function renderCsvTable(txt) {
  const wrap = document.createElement('div');
  wrap.className = 'fp-csv';
  const rows = txt.split(/\r?\n/).filter((l) => l.length).slice(0, 500).map((l) => l.split(','));
  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const trh = document.createElement('tr');
  (rows[0] || []).slice(0, 30).forEach((c) => {
    const th = document.createElement('th');
    th.textContent = c;
    trh.appendChild(th);
  });
  thead.appendChild(trh);
  table.appendChild(thead);
  const tb = document.createElement('tbody');
  rows.slice(1).forEach((r) => {
    const tr = document.createElement('tr');
    r.slice(0, 30).forEach((c) => {
      const td = document.createElement('td');
      td.textContent = c;
      tr.appendChild(td);
    });
    tb.appendChild(tr);
  });
  table.appendChild(tb);
  wrap.appendChild(table);
  if (rows.length >= 500) wrap.appendChild(div('pg-tip', '只显示前 500 行'));
  return wrap;
}

function fallbackCard(f, why) {
  const card = document.createElement('div');
  card.className = 'fp-fallback';
  card.innerHTML = '<div class="fp-ico">📄</div>'
    + '<div class="fp-name">' + esc2(f.name) + '</div>'
    + '<div class="fp-why">' + esc2(why) + '</div>'
    + '<div class="fp-acts"></div>';
  const acts = card.querySelector('.fp-acts');
  const dl = document.createElement('a');
  dl.className = 'btn primary small';
  dl.textContent = '下载文件';
  dl.href = rawUrl(f.id) + '?download=1';
  dl.setAttribute('download', f.name);
  const open = document.createElement('a');
  open.className = 'btn ghost small';
  open.textContent = '在新标签打开';
  open.href = rawUrl(f.id);
  open.target = '_blank';
  open.rel = 'noopener';
  acts.appendChild(dl);
  acts.appendChild(open);
  return card;
}

/* 打开（或切换）一个文件标签页 */
function openFileTab(f) {
  if (!f) return;
  const key = 'f:' + f.id;
  if (!tabList.some((t) => t.key === key)) {
    tabList.push({ kind: 'file', key, title: f.name || '文件', file: f, closable: true });
  } else {
    const t = tabList.find((x) => x.key === key);
    t.file = f; t.title = f.name || '文件';
  }
  activateTab(key);
}

/* ================= 标签页 ================= */
let tabList = [{ kind: 'structure', key: 'structure', title: '结构图', closable: false }];
let activeTab = 'structure';

function renderTabbar() {
  const bar = document.getElementById('tabbar');
  if (!bar) return;
  bar.innerHTML = '';
  setTimeout(() => { try { if (window.__PG_INSTALL_COLLAPSE__) window.__PG_INSTALL_COLLAPSE__(); } catch (e) {} }, 0);
  tabList.forEach((t) => {
    const el = document.createElement('div');
    el.className = 'ftab' + (t.key === activeTab ? ' on' : '');
    el.dataset.kind = t.kind;
    el.innerHTML = '<span class="ic">' + (t.kind === 'structure' ? '◈' : (t.kind === 'graph' ? '⌘' : '▤')) + '</span><span class="nm">' + esc2(t.title) + '</span>' +
      (t.closable ? '<span class="x">×</span>' : '');
    el.onclick = (e) => {
      if (e.target.classList.contains('x')) { closeTab(t.key); return; }
      activateTab(t.key);
    };
    bar.appendChild(el);
  });
}

function activateTab(key) {
  const t = tabList.find((x) => x.key === key);
  if (!t) return;
  activeTab = key;
  renderTabbar();
  const cv = document.getElementById('c');
  const pv = document.getElementById('preview');
  const sv = document.getElementById('struct-view');
  if (sv) sv.classList.toggle('hidden', t.kind !== 'structure');
  if (t.kind === 'structure') {
    if (cv) cv.style.visibility = 'hidden';
    if (pv) pv.classList.add('hidden');
    try { renderFolderTree(); } catch (e) {}
    try { const rb=document.getElementById('btn-reset-view'); if (rb) rb.style.display='none'; } catch (e) {}
    try { const sb=document.querySelector('.statusbar'); if (sb) sb.style.display='none'; } catch (e) {}
    return;
  }
  if (t.kind === 'graph') {
    if (cv) cv.style.visibility = 'visible';
    if (pv) pv.classList.add('hidden');
    draw();
  } else {
    if (cv) cv.style.visibility = 'hidden';
    if (t.page) { renderPage(t.page); }
    else if (t.file) {
      const pv = document.getElementById('preview');
      if (pv) pv.classList.remove('hidden');
      const box = document.getElementById('pv-body');
      const nameEl = document.getElementById('pv-name');
      if (box) renderFilePreview(t.file, box, nameEl);
    } else if (t.node) {
      openPreview(t.node, true);
    }
  }
}

function openTab(node) {
  if (!node) return;
  const key = 'n:' + node.id;
  if (!tabList.some((t) => t.key === key)) {
    const name = (node.source && node.source.file) || node.title;
    tabList.push({ kind: 'file', key, title: name, node, closable: true });
  } else {
    const t = tabList.find((x) => x.key === key); t.node = node;
  }
  activateTab(key);
}

function closeTab(key) {
  const i = tabList.findIndex((t) => t.key === key);
  if (i < 0 || !tabList[i].closable) return;
  tabList.splice(i, 1);
  if (activeTab === key) activateTab('structure');
  else renderTabbar();
}

function closeAllFileTabs() {
  tabList = tabList.filter((t) => t.kind === 'graph');
  activeTab = 'graph';
  renderTabbar();
}

/* ---------- 3) 控制器注入 ---------- */
window.__PG_SELECTED = () => selected;
if (window.PGTree) {
  PGTree.install({
    getNodes: () => S.nodes,
    getProject: () => curProject,
    rebuild: (keep) => rebuild(keep !== false),
    model: () => model,
    focus: (it) => { cam.x = W / 2 - it.x * cam.k; cam.y = H / 2 - it.y * cam.k; draw(); },
  });
}
if (window.PGDebug) PGDebug.build();

/* 快捷键：⌘/Ctrl+Shift+D 开关调试面板 */
window.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'd') {
    e.preventDefault();
    if (window.PGDebug) PGDebug.toggle();
  }
});


/* ================= 右栏互斥与拖宽 ================= */
function showPanel(on) {
  const p = document.getElementById('panel');
  const a = document.getElementById('ask');
  if (!p || !a) return;
  p.classList.toggle('hidden', !on);
  a.style.display = on ? 'none' : 'flex';
}


/* 三栏按视口比例分配：左 14%~18%，右 22%~26%，中栏吃掉剩余；
   拖动改的是「比例」，换设备/改窗口自动重算，不写死像素。 */
const RAIL = {
  leftPct: 16,
  rightPct: 26,
  MIN_LEFT: 188, MAX_LEFT: 560,
  MIN_RIGHT: 240, MAX_RIGHT: 860,
};

function railWidths() {
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const l = clamp((vw * RAIL.leftPct) / 100, RAIL.MIN_LEFT, RAIL.MAX_LEFT);
  const r = clamp((vw * RAIL.rightPct) / 100, RAIL.MIN_RIGHT, RAIL.MAX_RIGHT);
  return { vw, l, r };
}

let dragFrame = null;
function applyRailsLive() {
  if (dragFrame) return;
  dragFrame = requestAnimationFrame(() => {
    dragFrame = null;
    resize();
    draw();
  });
}

function freezeCanvas() {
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
}

function unfreezeCanvas() {
  if (!canvas) return;
  canvas.style.position = 'absolute';
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  canvas.style.left = '0';
  canvas.style.top = '0';
  canvas.style.zIndex = '';
}

function applyRails() {
  const left = document.querySelector('.left');
  const right = document.getElementById('right');
  const { vw, l, r } = railWidths();
  if (left) { left.style.flex = '0 0 ' + l + 'px'; left.style.width = l + 'px'; }
  if (right && !right.classList.contains('collapsed')) {
    right.style.flex = '0 0 ' + r + 'px';
    right.style.width = r + 'px';
  }
  if (window.__PG_DRAGGING__) {
    if (!dragFrame) {
      dragFrame = requestAnimationFrame(() => {
        dragFrame = null;
        resize();
        const st = document.querySelector('.stage');
        if (st && window.__PG_ANCHOR__) {
          const r = st.getBoundingClientRect();
          cam.x -= (r.left - window.__PG_ANCHOR__.left);
          cam.y -= (r.top - window.__PG_ANCHOR__.top);
          window.__PG_ANCHOR__ = { left: r.left, top: r.top };
        }
        draw();
      });
    }
  } else { resize(); scheduleDraw(); }
  return { vw, l, r };
}

function saveRails() {
  try { localStorage.setItem('pg.rails', JSON.stringify({ leftPct: RAIL.leftPct, rightPct: RAIL.rightPct })); } catch (e) {}
}
function loadRails() {
  try {
    const s = JSON.parse(localStorage.getItem('pg.rails') || '{}');
    if (typeof s.leftPct === 'number') RAIL.leftPct = clamp(s.leftPct, 8, 36);
    if (typeof s.rightPct === 'number') RAIL.rightPct = clamp(s.rightPct, 10, 52);
  } catch (e) {}
}

function setRailSide(side, px) {
  const { vw } = railWidths();
  const pct = (px / vw) * 100;
  if (side === 'left') RAIL.leftPct = clamp(pct, 8, 36);
  else RAIL.rightPct = clamp(pct, 10, 52);
  applyRails(); saveRails();
}

function initSplitters() {
  const left = document.querySelector('.left');
  const right = document.getElementById('right');
  const sl = document.getElementById('sp-left');
  const sr = document.getElementById('sp-right');

  function drag(el, onMove) {
    let dragging = false;
    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      dragging = true; window.__PG_DRAGGING__ = true;
      const st0 = document.querySelector('.stage');
      const r0 = st0 ? st0.getBoundingClientRect() : { left: 0, top: 0 };
      window.__PG_ANCHOR__ = { left: r0.left, top: r0.top };
      document.body.style.cursor = 'col-resize';
      const move = (ev) => { if (dragging) onMove(ev); };
      const up = () => {
        dragging = false;
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        document.body.style.cursor = '';
        window.__PG_DRAGGING__ = false;
        afterDrag = Date.now() + 420;
        resize();
        draw();
        glideToCenterX();    // 只调横向，Y 与倍率都不动            // 松手后平滑归位
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
  }

  if (sl) drag(sl, (e) => {
    const w = Math.max(RAIL.MIN_LEFT, Math.min(RAIL.MAX_LEFT, e.clientX));
    setRailSide('left', w);
  });
  if (sr) drag(sr, (e) => { setRailSide('right', window.innerWidth - e.clientX); });

  const col = document.getElementById('right-collapse');
  function showReopen() {
    let btn = document.getElementById('pg-reopen');
    if (!btn) {
      btn = document.createElement('div');
      btn.id = 'pg-reopen';
      btn.textContent = '⟨';
      btn.title = '展开右栏';
      btn.style.cssText = 'position:fixed;right:0;top:50%;transform:translateY(-50%);width:28px;height:76px;' +
        'display:flex;align-items:center;justify-content:center;background:#1A6BD1;border:0;' +
        'border-radius:10px 0 0 10px;color:#fff;font-size:16px;font-weight:700;cursor:pointer;z-index:9999;' +
        'box-shadow:-4px 0 16px rgba(26,107,209,.35)';
      btn.onclick = () => reopen();
      document.body.appendChild(btn);
    }
    btn.style.display = 'flex';
  }
  function reopen() {
    right.classList.remove('collapsed');
    right.style.display = '';
    const b = document.getElementById('pg-reopen');
    if (b) b.style.display = 'none';
    if (sr) sr.style.display = '';
    if (open) open.classList.add('hidden');
    setTimeout(() => { resize(); draw(); glideToCenter(320); console.log('RAIL_OPEN', W); }, 80);
  }
  if (col) col.onclick = () => {
    right.classList.add('rail-anim');
    right.style.flex = '0 0 0px';
    right.style.width = '0px';
    right.classList.add('collapsed');
    setTimeout(() => right.classList.remove('rail-anim'), 340);
    if (sr) sr.style.display = 'none';
    showReopen();
    setTimeout(() => { right.classList.remove('rail-anim'); resize(); draw(); glideToCenter(320); }, 320);
  };
  if (open) open.onclick = () => reopen();
}

function watchCanvasSize() {
  const stage = document.querySelector('.stage');
  if (!stage) return;
  let afterDrag = 0;
const ro = new ResizeObserver(() => { if (window.__PG_DRAGGING__) { return; } if (Date.now() < afterDrag) { return; } resize(); applyRails(); if (userMovedCam) scheduleDraw(); else fit(true); });
  ro.observe(stage);
  window.addEventListener('resize', () => { resize(); draw(); });
}

window.addEventListener('DOMContentLoaded', () => {
  watchCanvasSize();
  try { if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { try { drawBody(); } catch (e) {} }); } catch (e) {}
  // 首屏补画：字体/布局稳定后各画一次，避免首次绘制被清空
  window.__PG_BURST__ = true;
  [80, 200, 450, 900, 1600].forEach(function (t) { setTimeout(function () { try { resize(); draw(); } catch (e) {} }, t); });
  const dbgBtn = document.getElementById('btn-dbg');
  if (dbgBtn) dbgBtn.onclick = () => {
    if (!window.PGDebug) { toast('这个环境没有调试面板'); return; }
    PGDebug.build();
    const el = document.getElementById('dbg');
    if (!el) return;
    const hidden = el.classList.toggle('hidden');
    dbgBtn.classList.toggle('on', !hidden);
    dbgBtn.setAttribute('aria-pressed', String(!hidden));
  };
  loadRails();
  initSplitters();
  applyRails();
  const resetBtn = document.getElementById('btn-reset-view');
  if (resetBtn) resetBtn.onclick = () => { userMovedCam = false; fit(true, true); };
  // 关闭详情 → 回到聊天
  const pc = document.getElementById('p-close');
  if (pc) pc.onclick = () => {
    if (window.__PG_WEB__ && editorState.dirty && !window.confirm('这条还有未保存的修改，关闭就丢了。仍要关闭吗？')) return;
    editorState = { id: editorState.id, dirty: false };
    showPanel(false); if (selected) { selected = null; draw(); }
  };
});


/* ================= 右栏切换与点击语义 ================= */
function showDetailEmpty() {
  const title = document.getElementById('p-title');
  const meta = document.getElementById('p-meta');
  const body = document.getElementById('p-body');
  if (title) title.textContent = '节点详情';
  if (meta) meta.textContent = '还没有选中记录';
  if (!body) return;
  body.innerHTML = '';
  body.appendChild(emptyState('在画布上点一条记录', '这里会显示它的简介、出处、字段和修改历史'));
}

function onProjectSwitched() {
  const tab = rightTab();
  if (tab === 'files') renderFiles();
  else if (tab === 'inbox') renderInboxPanel();
}

/* 搜索框是 textarea：Enter 提交、Esc 清空 */
function bindSearchBox() {
  const q = document.getElementById('rail-q');
  if (!q || q.dataset.bound) return;
  q.dataset.bound = '1';
  const scope = document.getElementById('rail-scope');
  const submit = () => {
    const v = q.value.trim();
    if (!v) return;
    doRailSearch(v, !!(scope && scope.value === 'all'));
    q.blur();
  };
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
    if (e.key === 'Escape') { q.value = ''; q.blur(); }
  });
  if (scope) scope.onchange = () => { if (q.value.trim()) submit(); };
}

function clearRightTabs() {
  document.querySelectorAll('.rtabs .rt').forEach((el) => el.classList.remove('on'));
}

function switchRight(which, opts) {
  const right = document.getElementById('right');
  if (right && right.classList.contains('collapsed')) {
    right.classList.remove('collapsed');
    const op = document.getElementById('right-open');
    if (op) op.classList.add('hidden');
    setTimeout(() => { resize(); draw(); }, 60);
  }
  const panel = document.getElementById('panel');
  const ask = document.getElementById('ask');
  const filesEl = document.getElementById('files');
  const inboxEl = document.getElementById('inbox');
  if (inboxEl) inboxEl.classList.toggle('hidden', which !== 'inbox');
  if (panel) panel.classList.toggle('hidden', which !== 'detail');
  if (filesEl) filesEl.classList.toggle('hidden', which !== 'files');
  if (which === 'detail' && !selected) showDetailEmpty();
  document.body.classList.toggle('files-open', which === 'files');
  if (which === 'inbox') renderInboxPanel();
  if (which === 'files') { try { if (window.__PG_FILES_SYNC_RESET__) window.__PG_FILES_SYNC_RESET__(); } catch (e) {} if (!(opts && opts.skipFilesRender)) { renderFiles().then(function () { if (selected) filesOfNode(selected).then(function (fs2) { if (fs2.length) highlightFileRows(fs2.map(function (x) { return x.id; })); }); }); try { setTimeout(function(){ resize(); draw(); }, 80); } catch (e) {} } }
  if (ask) ask.style.display = which === 'chat' ? 'flex' : 'none';
  if (which === 'chat') { try { updateAskMentions(); } catch (e) {} }
  if (window.__PG_NO_TAB__) {
    clearRightTabs();
  } else {
    document.querySelectorAll('.rtabs .rt').forEach((el) => {
      el.classList.toggle('on', el.dataset.rt === which);
    });
  }
}

window.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('.rtabs .rt').forEach((el) => {
    el.onclick = () => {
      window.__PG_NO_TAB__ = false;
      if (el.dataset.rt === 'recent') {
        renderRecent(false);
        document.querySelectorAll('.rtabs .rt').forEach((x) => x.classList.toggle('on', x.dataset.rt === 'recent'));
        return;
      }
      switchRight(el.dataset.rt);
    };
  });
  const askBtn = document.getElementById('btn-ask');
  if (askBtn) askBtn.onclick = () => switchRight('chat');
  renderTabbar();
  switchRight('chat');
});


/* ================= 导出给 AI 的文本结构 ================= */
function treeDepthOf(n, byId) {
  let d = 0, p = byId.get(n.parent || (n.parents && n.parents[0]));
  while (p && d < 60) { d++; p = byId.get(p.parent || (p.parents && p.parents[0])); }
  return d;
}

function buildExport(projectId) {
  const vn = S.nodes.filter((n) => n.project === projectId && n.status !== 'deleted');
  const byId = new Map(vn.map((n) => [n.id, n]));
  const proj = (S.projects.find((p) => p.id === projectId) || {});
  const parentOf = (n) => n.parent || (n.parents && n.parents[0]) || null;
  const kidsOf = (id) => vn.filter((x) => parentOf(x) === id)
    .sort((p, q) => String(p.content_at).localeCompare(String(q.content_at)));
  const MAT = new Set(['doc', 'data', 'code']);
  const roots = vn.filter((n) => !byId.has(parentOf(n)))
    .sort((p, q) => String(p.content_at).localeCompare(String(q.content_at)));

  const nodeModel = (n, withChildren) => {
    const m = {
      id: n.id, title: n.title, type: n.type, typeName: TYPE_NAME[n.type] || n.type,
      status: n.status, statusMark: n.status === 'abandoned' ? '【已放弃】' : (n.status === 'superseded' ? '【已取代】' : ''),
      date: String(n.content_at || '').slice(0, 10),
      summary: n.summary || '', reason: (n.extra && n.extra['理由']) || '',
      parent: parentOf(n), parentTitle: (byId.get(parentOf(n)) || {}).title || '',
      source: n.source ? { file: n.source.file, locator: n.source.locator || null } : null,
      branch: n.branch || 'main',
    };
    if (withChildren) {
      m.children = kidsOf(n.id)
        .filter((k) => !MAT.has(k.type) && (k.branch || 'main') === 'main')
        .map((k) => nodeModel(k, true));
    }
    return m;
  };

  const trunkNodes = vn.filter((n) => !MAT.has(n.type) && (n.branch || 'main') === 'main')
    .sort((p, q) => String(p.content_at).localeCompare(String(q.content_at)));
  const abandonedNodes = vn.filter((n) => n.status === 'abandoned');
  const materialNodes = vn.filter((n) => MAT.has(n.type));
  const dates = vn.map((n) => String(n.content_at || '').slice(0, 10)).filter(Boolean).sort();

  return {
    project: { id: projectId, name: proj.name || projectId },
    generatedAt: new Date().toISOString(),
    stats: { total: vn.length, trunk: trunkNodes.length, materials: materialNodes.length, abandoned: abandonedNodes.length },
    span: dates.length ? { from: dates[0], to: dates[dates.length - 1] } : null,
    overview: {
      start: trunkNodes[0] ? { title: trunkNodes[0].title, date: String(trunkNodes[0].content_at).slice(0, 10), summary: trunkNodes[0].summary || '' } : null,
      current: trunkNodes.length ? { title: trunkNodes[trunkNodes.length - 1].title, date: String(trunkNodes[trunkNodes.length - 1].content_at).slice(0, 10), summary: trunkNodes[trunkNodes.length - 1].summary || '' } : null,
    },
    mainline: roots.filter((n) => !MAT.has(n.type)).map((n) => nodeModel(n, true)),
    abandoned: abandonedNodes.map((n) => nodeModel(n, false)),
    materials: materialNodes.map((n) => Object.assign(nodeModel(n, false), {
      file: (n.source && n.source.file) || n.title,
      hostTitle: (byId.get(parentOf(n)) || {}).title || '',
    })),
    nodes: vn.map((n) => nodeModel(n, false)),
  };
}

let exportTimer = null;
function scheduleExport() {
  if (exportTimer) clearTimeout(exportTimer);
  exportTimer = setTimeout(() => {
    if (!curProject || !window.api || !window.api.exportTree) return;
    try {
      const model = buildExport(curProject);
      window.api.exportTree({ project: curProject, model }).then((r) => { if (r && r.error) console.error('EXPORT_RPC', r.error); });
    } catch (e) { console.error('EXPORT_FAIL', e && e.message); }
  }, 900);
}


/* ================= 左栏按钮 ================= */
window.addEventListener('DOMContentLoaded', () => {
  const rnAdd = document.getElementById('rail-new');
  if (rnAdd) rnAdd.onclick = async () => {
    if (!(window.PGPerm ? PGPerm.can('project.create') : window.__PG_CAN_WRITE__())) return toast('只读账号不能新建项目');
    const v = await pgDialog({
      title: '新建项目',
      sub: '一条时间轴讲一件事的来龙去脉；创建后可以往里放卡片、文件和讨论',
      fields: [
        { key: 'name', label: '项目名称', placeholder: '例如：TourBox 蓝牙化' },
        { key: 'desc', label: '一句话说明', placeholder: '可选，例如：什么时候、为什么做这件事' },
      ],
      okText: '创建项目',
    });
    if (!v) return;
    const name = String(v.name || '').trim();
    if (!name) return toast('项目名称不能为空');
    const exists = (S.projects || []).some((p) => String(p.name).trim() === name);
    if (exists) return toast('已经有同名项目了，换个名字吧');
    const r = await window.api.createProject({ name, desc: String(v.desc || '').trim() });
    if (r.error) return toast(r.error);
    S = await window.api.state();
    if (typeof renderTabs === 'function') renderTabs();
    if (typeof rebuild === 'function') rebuild();
    setProject(r.id);
    toast('已新建项目：' + name);
  };

  const rs = null;
  if (rs) rs.onclick = () => {
    pgDialog({
      title: '搜索',
      sub: '搜标题、简介、理由和原文摘录',
      fields: [
        { key: 'q', label: '关键词', placeholder: '例如：串口 / 放弃 / 8ms' },
        { key: 'scope', label: '范围', type: 'select', value: 'cur', options: [{ value: 'cur', label: '当前项目' }, { value: 'all', label: '全部项目' }] },
      ],
    }).then(function (r) {
      if (!r || !String(r.q || '').trim()) return;
      doRailSearch(String(r.q).trim(), r.scope === 'all');
    });
    return;
    const vn = S.nodes.filter((n) => n.project === curProject && n.status !== 'deleted');
    const low = q.toLowerCase();
    const hits = vn.filter((n) => (!onlySource || !!(n.source && n.source.file)) && (
      String(n.title || '').toLowerCase().includes(low) ||
      String(n.summary || '').toLowerCase().includes(low) ||
      String((n.extra && n.extra['理由']) || '').toLowerCase().includes(low) ||
      String((n.source && n.source.excerpt) || '').toLowerCase().includes(low)
    ));
    switchRight('detail');
    const title = document.getElementById('p-title');
    const meta = document.getElementById('p-meta');
    const body = document.getElementById('p-body');
    if (title) title.textContent = hits.length ? '搜索「' + q + '」· ' + hits.length + ' 条' : '没有匹配「' + q + '」';
    if (meta) meta.textContent = '标题 / 简介 / 理由 / 原文片段';
    if (body) {
      body.innerHTML = '';
      hits.forEach((n) => {
        const row = document.createElement('div');
        row.className = 'rel-row';
        row.style.cursor = 'pointer';
        row.innerHTML = '<span class="rel-tag">' + (TYPE_NAME[n.type] || n.type) + '</span><span class="rel-name">' + esc2(n.title) + '</span>';
        row.onclick = () => { select(n.id); focusNode(n.id); };
        body.appendChild(row);
      });
      if (!hits.length) body.appendChild(div('summary', '换个词试试，或检查是否在当前项目里。'));
    }
    const panel = document.getElementById('panel');
    if (panel) panel.classList.remove('hidden');
  };

  const rr = document.getElementById('rail-recent');
  if (rr) rr.onclick = () => { clearRightTabs(); renderRecent(false); setTimeout(function () { markRecentSeen(curProject); }, 400); };

  const ri = document.getElementById('rail-inbox');
  if (ri) ri.onclick = () => switchRight('inbox');

  // 初始化待归类计数
  const vn0 = S.nodes.filter((n) => n.project === curProject && n.status !== 'deleted');
  const n0 = vn0.filter((n) => (!n.source || !n.source.file) && !String(n.summary || '').trim()).length;
  const b0 = document.getElementById('inbox-n');
  if (b0) b0.textContent = n0 ? String(n0) : '';
});

function focusNode(id) {
  const it = model.byId.get(id);
  if (!it) return;
  cam.x = W / 2 - it.x * cam.k;
  cam.y = H / 2 - it.y * cam.k;
  animateCam({ k: cam.k, x: cam.x, y: cam.y });
}


/* ================= AI 厂商预设与模型抓取 ================= */
const PG_VENDORS = [
  { id: 'deepseek', name: 'DeepSeek 官方', base: 'https://api.deepseek.com', hint: 'deepseek-chat', protocol: 'openai', models: ['deepseek-chat', 'deepseek-reasoner'] },
  { id: 'dashscope', name: '通义千问 · 阿里百炼', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', hint: 'qwen-plus', protocol: 'openai', models: ['qwen-plus', 'qwen-max', 'qwen-turbo', 'qwen-long'] },
  { id: 'moonshot', name: '月之暗面 Kimi', base: 'https://api.moonshot.cn/v1', hint: 'kimi-k2-0711-preview', protocol: 'openai', models: ['kimi-k2-0711-preview', 'moonshot-v1-8k'] },
  { id: 'zhipu', name: '智谱 GLM', base: 'https://open.bigmodel.cn/api/paas/v4', hint: 'glm-4-plus', protocol: 'openai', models: ['glm-4-plus', 'glm-4-air', 'glm-4-flash'] },
  { id: 'siliconflow', name: '硅基流动 SiliconFlow', base: 'https://api.siliconflow.cn/v1', hint: 'deepseek-ai/DeepSeek-V3', protocol: 'openai', models: ['deepseek-ai/DeepSeek-V3.1', 'Qwen/Qwen3-235B-A22B'] },
  { id: 'ark', name: '火山方舟 · 豆包', base: 'https://ark.cn-beijing.volces.com/api/v3', hint: 'doubao-1-5-pro-32k', protocol: 'openai', models: ['doubao-1-5-pro-32k', 'doubao-1-5-lite-32k'] },
  { id: 'minimax', name: 'MiniMax', base: 'https://api.minimaxi.com/v1', hint: 'MiniMax-Text-01', protocol: 'openai', models: ['MiniMax-Text-01'] },
  { id: 'openai', name: 'OpenAI', base: 'https://api.openai.com/v1', hint: 'gpt-4o-mini', protocol: 'openai', models: ['gpt-4o', 'gpt-4o-mini', 'o3-mini'] },
  { id: 'anthropic', name: 'Anthropic Claude', base: 'https://api.anthropic.com', hint: 'claude-sonnet-4-5', protocol: 'anthropic', models: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-4-1'] },
  { id: 'gemini', name: 'Google Gemini', base: 'https://generativelanguage.googleapis.com/v1beta', hint: 'gemini-2.5-pro', protocol: 'gemini', models: ['gemini-2.5-pro', 'gemini-2.5-flash'] },
  { id: 'xai', name: 'xAI Grok', base: 'https://api.x.ai/v1', hint: 'grok-4', protocol: 'openai', models: ['grok-4', 'grok-3'] },
  { id: 'groq', name: 'Groq', base: 'https://api.groq.com/openai/v1', hint: 'llama-3.3-70b-versatile', protocol: 'openai', models: ['llama-3.3-70b-versatile'] },
  { id: 'openrouter', name: 'OpenRouter', base: 'https://openrouter.ai/api/v1', hint: 'deepseek/deepseek-chat', protocol: 'openai', models: ['deepseek/deepseek-chat', 'anthropic/claude-sonnet-4'] },
  { id: 'together', name: 'Together AI', base: 'https://api.together.ai/v1', hint: 'deepseek-ai/DeepSeek-V3', protocol: 'openai', models: [] },
  { id: 'mistral', name: 'Mistral', base: 'https://api.mistral.ai/v1', hint: 'mistral-large-latest', protocol: 'openai', models: ['mistral-large-latest'] },
  { id: 'opencode', name: 'OpenCode Go（订阅）', base: 'https://opencode.ai/inference/go/openai/v1', hint: 'deepseek-v4.1-flash', protocol: 'openai', models: [] },
  { id: 'custom', name: '自定义（兼容 OpenAI）', base: '', hint: '', protocol: 'openai', models: [] },
];

function initVendorUI() {
  const sel = document.getElementById('set-vendor');
  const base = document.getElementById('set-base');
  const model = document.getElementById('set-model');
  const btn = document.getElementById('set-models');
  const list = document.getElementById('set-model-options');
  if (!sel || sel.dataset.ready) return;
  sel.dataset.ready = '1';

  PG_VENDORS.forEach((v) => {
    const o = document.createElement('option');
    o.value = v.id; o.textContent = v.name;
    sel.appendChild(o);
  });

  const matchVendor = () => {
    const cur = (base && base.value || '').replace(/\s/g, '');
    const hit = PG_VENDORS.find((v) => v.base && cur && cur.startsWith(v.base.replace(/\/v1$/, '')));
    sel.value = hit ? hit.id : 'custom';
  };

  if (base) base.addEventListener('input', () => { try { matchVendor(); } catch (e) {} });

  sel.onchange = () => {
    const v = PG_VENDORS.find((x) => x.id === sel.value);
    if (v && v.base && base) base.value = v.base;
    if (v && v.hint && model && !model.value) model.placeholder = v.hint;
  };

  const errEl = () => document.getElementById('set-err');
  if (btn) btn.onclick = async () => {
    const b = (base.value || '').trim().replace(/\/$/, '');
    const raw = (document.getElementById('set-key').value || '').trim();
    const looksMasked = !raw || raw.includes('****') || raw.startsWith('已保存');
    const k = looksMasked ? '' : raw;
    if (errEl()) errEl().textContent = '';
    if (!b) { if (errEl()) errEl().textContent = '先填接口地址'; return; }
    // 先把当前输入存盘，保证后续提问也用同一把 Key
    if (!looksMasked) {
      try { await window.api.setQaConfig({ baseURL: b, model: (model.value || '').trim(), apiKey: k }); } catch (e) {}
    }
    btn.disabled = true; btn.textContent = '拉取中…';
    try {
      const r = await window.api.aiModels({ base: b, key: k });
      if (r.error) throw new Error(r.error);
      if (r.url && base) { const m2 = r.url.replace(/\/models$/, ''); if (m2) base.value = m2; }
      const ids = r.models.slice().sort();
      list.innerHTML = '';
      ids.forEach((id) => { const o = document.createElement('option'); o.value = id; list.appendChild(o); });
      // 当前值不在列表里就清空，否则 datalist 会按它过滤，只剩一条
      const cur = (model.value || '').trim();
      if (!ids.includes(cur)) {
        model.value = '';
        model.placeholder = '点这里选（共 ' + ids.length + ' 个）';
      }
      renderModelList(r.models, modelSel.map((x) => x.id).concat(cur ? [cur] : []));
      model.setAttribute('list', 'set-model-options');
      toast('拉到 ' + ids.length + ' 个模型，可多选');
    } catch (e) {
      const v = PG_VENDORS.find((x) => x.id === sel.value);
      if (v && Array.isArray(v.models) && v.models.length) {
        list.innerHTML = '';
        v.models.forEach((id) => { const o = document.createElement('option'); o.value = id; list.appendChild(o); });
        if (!model.value) model.value = v.models[0];
        const msg = '该地址不支持列模型（' + e.message + '），已填入 ' + v.name + ' 的常见模型，可直接选';
        if (errEl()) errEl().textContent = msg;
        toast('已用预设模型');
      } else {
        const msg = '拉取失败：' + e.message;
        if (errEl()) errEl().textContent = msg;
        toast(msg);
      }
    } finally {
      btn.disabled = false; btn.textContent = '拉取';
    }
  };

  matchVendor();
}

window.addEventListener('DOMContentLoaded', () => {
  initVendorUI();
  const setBtn = document.getElementById('btn-set');
  if (setBtn) setBtn.addEventListener('click', () => setTimeout(() => { matchVendorSafe(); }, 30));
});
function matchVendorSafe() {
  const sel = document.getElementById('set-vendor');
  if (!sel || !sel.dataset.ready) initVendorUI();
}


/* ================= 聊天工具条 ================= */
function initComposer() {
  const bar = document.querySelector('#ask .ask-bar');
  if (!bar || bar.dataset.ready) return;
  bar.dataset.ready = '1';
  const wrap = document.createElement('div');
  wrap.className = 'floating-composer';
  wrap.innerHTML = ''
    + '<span class="lab">模型</span>'
    + '<select id="composer-model"><option value="">默认</option></select>'
    + '<span class="lab">思考</span>'
    + '<select id="composer-effort"><option value="low">低</option><option value="medium" selected>中</option><option value="high">高</option></select>';
  bar.parentNode.insertBefore(wrap, bar.nextSibling);

  const modelSel = document.getElementById('composer-model');
  const effSel = document.getElementById('composer-effort');

  const saved = JSON.parse(localStorage.getItem('pg.composer') || '{}');
  if (saved.effort) effSel.value = saved.effort;

  const shortModel = (id) => {
    let x = String(id || '').replace(/^opencode-go\//, '').replace(/^opencode\//, '');
    return x.length > 16 ? x.slice(0, 16) + '…' : x;
  };

  const fill = (models, current, defaultModel) => {
    const defLabel = '默认';
    modelSel.innerHTML = '<option value="">' + defLabel + '</option>';
    (models || []).forEach((id) => {
      const o = document.createElement('option'); o.value = id; o.textContent = shortModel(id); o.title = id;
      modelSel.appendChild(o);
    });
    if (current) {
      if (![...modelSel.options].some((o) => o.value === current)) {
        const o = document.createElement('option'); o.value = current; o.textContent = shortModel(current); o.title = current; modelSel.appendChild(o);
      }
      modelSel.value = current;
    }
  };
  fill([], saved.model || '');
  const refreshComposerModels = () => {
    if (!window.api || !window.api.qaInfo) return;
    window.api.qaInfo().then((info) => {
      if (!info) return;
      const ids = (Array.isArray(info.models) && info.models.length)
        ? info.models.map((x) => (typeof x === 'string' ? x : x.id)).filter(Boolean)
        : (info.model ? [info.model] : []);
      fill(ids, saved.model || info.model || ids[0], info.model || ids[0]);
    }).catch(() => {});
  };
  window.addEventListener('pg:models-changed', refreshComposerModels);

  const save = () => {
    localStorage.setItem('pg.composer', JSON.stringify({
      model: modelSel.value, effort: effSel.value,
    }));
  };
  [modelSel, effSel].forEach((el) => el.onchange = save);

  refreshComposerModels();
  modelSel.addEventListener('change', () => {
    // 普通成员：只改自己的选择；管理员：同时改默认模型
    if (window.__PG_IS_ADMIN__ && window.__PG_IS_ADMIN__() && modelSel.value && window.api && window.api.setQaConfig) {
      window.api.setQaConfig({ model: modelSel.value });
    }
  });
}

window.addEventListener('DOMContentLoaded', () => setTimeout(initComposer, 300));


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
    row.innerHTML = '<span class="mck"></span>'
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


/* ================= 资源视图（清单 / 覆盖率 / 孤儿） ================= */
async function renderResources() {
  window.__PG_NO_TAB__ = true;
  try { clearRightTabs(); } catch (e) {}
  switchRight('detail');
  const title = document.getElementById('p-title');
  const meta = document.getElementById('p-meta');
  const body = document.getElementById('p-body');
  if (title) title.textContent = '项目资源';
  if (meta) meta.textContent = '';

  const cov = await window.api.resourceCoverage({ project: curProject });
  const list = (await window.api.resourceList({ project: curProject })).items || [];
  const allRefs = (await window.api.resourceRefs({ projectId: curProject })).refs || [];
  const refsByRes = new Map();
  allRefs.forEach((r) => {
    if (!refsByRes.has(r.resourceId)) refsByRes.set(r.resourceId, []);
    refsByRes.get(r.resourceId).push(r);
  });
  const used = list.filter((x) => (refsByRes.get(x.id) || []).length);
  used.sort((p, q) => (refsByRes.get(q.id) || []).length - (refsByRes.get(p.id) || []).length);

  if (body) {
    body.innerHTML = '';
    const bar = document.createElement('div');
    bar.className = 'res-cov';
    bar.innerHTML = '<div class="res-bar"><i style="width:' + (cov.ratio == null ? 0 : Math.round(cov.ratio * 100)) + '%"></i></div>'
      + '<div class="res-stat">共 ' + cov.total + ' · 引用 ' + cov.used + ' · 孤儿 ' + cov.orphan + '</div>';
    body.appendChild(bar);

    const scanRow = document.createElement('div');
    scanRow.className = 'btn-row';
    const scanBtn = document.createElement('button');
    scanBtn.className = 'btn primary small';
    scanBtn.textContent = '扫描文件夹…';
    scanBtn.onclick = async () => {
      const root = prompt('要登记的项目文件夹路径：');
      if (!root) return;
      const r = await window.api.resourceScan({ root });
      if (r.error) return toast(r.error);
      if (!r.total) return toast('这个目录里没有文件');
      if (!confirm('扫到 ' + r.total + ' 个文件，全部登记到当前项目？')) return;
      const items = r.items.map((x) => ({
        absPath: x.absPath, relPath: x.relPath, name: x.name, ext: x.ext, size: x.size, mtime: x.mtime,
        origin: 'linked',
      }));
      const ok = await window.api.resourceRegister({ project: curProject, items });
      toast('已登记 ' + (ok.added || 0) + ' 个文件');
      renderResources();
    };
    const verifyBtn = document.createElement('button');
    verifyBtn.className = 'btn ghost small';
    verifyBtn.textContent = '检查文件';
    verifyBtn.onclick = async () => {
      const v = await window.api.resourceVerify({ project: curProject });
      if (!v.missing.length) return toast('全部 ' + v.total + ' 个文件都在');
      toast('有 ' + v.missing.length + ' 个文件找不到：' + v.missing.slice(0, 2).map((x) => x.name).join('、'));
    };
    if (window.__PG_WEB__) {
      const upBtn = document.createElement('button');
      upBtn.className = 'btn primary small';
      upBtn.id = 'pg-res-upload';
      upBtn.textContent = '上传文件…';
      upBtn.onclick = () => {
        const inp = document.createElement('input');
        inp.type = 'file';
        inp.multiple = true;
        inp.onchange = async () => {
          const files = Array.prototype.slice.call(inp.files || []);
          if (!files.length) return;
          let ok = 0, fail = 0;
          let idx = 0;
          for (const f of files) {
            idx++;
            if (files.length > 1) toast('上传中 ' + idx + '/' + files.length + '：' + f.name);
            if (f.size > 30 * 1024 * 1024) { fail++; continue; }
            const up = await window.api.upload(f.name, f);
            if (up && !up.error) ok++; else fail++;
          }
          toast('上传完成：成功 ' + ok + (fail ? '，失败 ' + fail : ''));
          renderResources();
          refreshRailBadges();
        };
        inp.click();
      };
      scanRow.appendChild(upBtn);
    } else {
      scanRow.appendChild(scanBtn);
    }
    scanRow.appendChild(verifyBtn);
    body.appendChild(scanRow);

    const filterRow = document.createElement('div');
    filterRow.className = 'pg-row';
    filterRow.style.margin = '4px 0 2px';
    filterRow.innerHTML = '<input id="pg-res-filter" class="pg-filter" placeholder="过滤文件名">';
    body.appendChild(filterRow);
    const applyFilter = () => {
      const q = (filterRow.querySelector('#pg-res-filter').value || '').trim().toLowerCase();
      const check = (wrapId, emptyId) => {
        const wrap = document.getElementById(wrapId);
        const empty = document.getElementById(emptyId);
        if (!wrap) return;
        let shown = 0;
        wrap.querySelectorAll('.res-filterable').forEach((row) => {
          const hit = !q || (row.dataset.name || '').includes(q);
          row.style.display = hit ? '' : 'none';
          if (hit) shown++;
        });
        if (empty) empty.classList.toggle('hidden', !(q && shown === 0));
      };
      check('pg-orphan-wrap', 'pg-orphan-empty');
      check('pg-used-wrap', 'pg-used-empty');
    };
    filterRow.querySelector('#pg-res-filter').oninput = applyFilter;

    const selNode = S.nodes.find((x) => x.id === selected);
    body.appendChild(h4('未被引用'));

    const batchBar = document.createElement('div');
    batchBar.className = 'pg-row batch-bar';
    batchBar.innerHTML = '<span class="pg-tip" id="pg-batch-count">已选 0</span>'
      + '<select id="pg-batch-node" class="pg-mini"></select>'
      + '<button class="btn primary small" id="pg-batch-attach">批量挂载</button>';
    body.appendChild(batchBar);

    const batchSel = batchBar.querySelector('#pg-batch-node');
    S.nodes.filter((x) => x.project === curProject && x.status !== 'deleted').forEach((n) => {
      const o = document.createElement('option');
      o.value = n.id; o.textContent = n.title;
      if (n.id === selected) o.selected = true;
      batchSel.appendChild(o);
    });
    const picked = new Set();
    const updateCount = () => {
      const el = document.getElementById('pg-batch-count');
      if (el) el.textContent = '已选 ' + picked.size;
    };
    batchBar.querySelector('#pg-batch-attach').onclick = async () => {
      if (!picked.size) return toast('先勾选要挂载的文件');
      const nodeId = batchSel.value;
      if (!nodeId) return toast('没有可挂载的条目');
      const r = await window.api.resourceBatch({ nodeId: nodeId, resourceIds: Array.from(picked) });
      if (r && r.error) return toast(r.error);
      const n = S.nodes.find((x) => x.id === nodeId);
      if (n) {
        n.resourceIds = Array.from(new Set([].concat(n.resourceIds || [], Array.from(picked))));
      }
      toast('已把 ' + (r.attached || 0) + ' 个文件挂到：' + (r.nodeTitle || (n && n.title) || nodeId));
      rebuild(true);
      renderResources();
    };
    if (!cov.orphans.length) {
      body.appendChild(div('pg-tip', '没有未被引用的文件'));
    } else {
      const projNodes = S.nodes.filter((x) => x.project === curProject && x.status !== 'deleted');
      const orphanWrap = document.createElement('div');
      orphanWrap.id = 'pg-orphan-wrap';
      body.appendChild(orphanWrap);
      const orphanEmpty = document.createElement('div');
      orphanEmpty.className = 'pg-tip hidden';
      orphanEmpty.id = 'pg-orphan-empty';
      orphanEmpty.textContent = '没有匹配的文件';
      body.appendChild(orphanEmpty);
      cov.orphans.slice(0, 40).forEach((o) => {
        const row = document.createElement('div');
        row.className = 'res-row orphan-row res-filterable';
        row.dataset.name = String(o.name || '').toLowerCase();

        // 第一行：勾选 + 文件名 + 大小 + 预览
        const head = document.createElement('label');
        head.className = 'or-head';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.onchange = () => {
          if (cb.checked) picked.add(o.id); else picked.delete(o.id);
          updateCount();
        };
        head.appendChild(cb);
        const nm = document.createElement('span');
        nm.className = 'res-name';
        nm.title = o.relPath || o.name;
        nm.textContent = o.name;
        head.appendChild(nm);
        const sz = document.createElement('span');
        sz.className = 'res-size';
        sz.textContent = Math.max(1, Math.round(o.size / 1024)) + ' KB';
        head.appendChild(sz);
        const view = document.createElement('button');
        view.type = 'button';
        view.className = 'btn ghost small';
        view.textContent = '预览';
        view.onclick = (e) => {
          e.preventDefault();
          window.open('/viewer.html?id=' + encodeURIComponent(o.id), '_blank');
        };
        head.appendChild(view);
        const btn = document.createElement('button');
        btn.className = 'btn primary small';
        btn.textContent = '挂载';
        btn.title = '挂到上方下拉选中的条目';
        btn.onclick = async () => {
          const nodeId = batchSel.value;
          if (!nodeId) return toast('这个项目还没有可挂载的条目');
          const rr = await window.api.resourceAttach({ projectId: curProject, resourceId: o.id, nodeId: nodeId, locator: { kind: 'whole' } });
          if (rr && rr.error) return toast(rr.error);
          const n = S.nodes.find((x) => x.id === nodeId);
          if (n) {
            n.resourceIds = Array.from(new Set([].concat(n.resourceIds || [], [o.id])));
            if (!n.source) n.source = { file: o.name, locator: { kind: 'file' } };
          }
          rebuild(true);
          toast('已挂到：' + (n ? n.title : nodeId));
          renderResources();
        };
        head.appendChild(btn);
        row.appendChild(head);

        orphanWrap.appendChild(row);
      });
    }

    body.appendChild(h4('已引用'));
    if (!used.length) {
      body.appendChild(div('pg-tip', '还没有被引用的文件'));
    } else {
      const usedWrap = document.createElement('div');
      usedWrap.id = 'pg-used-wrap';
      body.appendChild(usedWrap);
      const usedEmpty = document.createElement('div');
      usedEmpty.className = 'pg-tip hidden';
      usedEmpty.id = 'pg-used-empty';
      usedEmpty.textContent = '没有匹配的文件';
      body.appendChild(usedEmpty);

      used.forEach((res) => {
        const refs = refsByRes.get(res.id) || [];
        const wrap = document.createElement('div');
        wrap.className = 'res-item res-filterable';
        wrap.dataset.name = String(res.name || '').toLowerCase();
        const head = document.createElement('div');
        head.className = 'res-row res-head';
        head.innerHTML = '<i class="pg-caret">▶</i><span class="res-name" title="' + esc2(res.name) + '">' + esc2(res.name) + '</span>'
          + '<span class="res-size">' + refs.length + ' 处引用</span>';
        head.title = '点开看它被哪些条目引用';
        const list = document.createElement('div');
        list.className = 'res-refs hidden';
        refs.forEach((rf) => {
          const n = S.nodes.find((x) => x.id === rf.nodeId);
          const row = document.createElement('div');
          row.className = 'res-ref';
          const loc = rf.locator || {};
          const at = loc.kind === 'text' ? ('第 ' + loc.start + '–' + loc.end + ' 字') : (loc.kind === 'pdf' ? ('第 ' + loc.page + ' 页') : '整份');
          row.innerHTML = '<span class="res-ref-t">' + esc2(n ? n.title : rf.nodeId) + '</span><span class="res-size">' + at + '</span>';
          row.onclick = () => { select(rf.nodeId); focusNode(rf.nodeId); };
          list.appendChild(row);
        });
        head.onclick = () => {
          const hidden = list.classList.toggle('hidden');
          const car = head.querySelector('.pg-caret');
          if (car) car.textContent = hidden ? '▶' : '▼';
        };
        wrap.appendChild(head); wrap.appendChild(list);
        usedWrap.appendChild(wrap);
      });
    }
  }
  const panel = document.getElementById('panel');
  if (panel) panel.classList.remove('hidden');
}

window.addEventListener('DOMContentLoaded', () => {
  const rr = document.getElementById('rail-res');
  if (rr) rr.onclick = () => { clearRightTabs(); renderResources(); };
});


/* 诊断钩子（桌面版与 Web 版通用） */
window.__PG_DIAG__ = () => ({
  W: W, H: H,
  items: (model && model.items || []).length,
  links: (model && model.links || []).length,
  k: cam && cam.k, camX: cam && Math.round(cam.x), camY: cam && Math.round(cam.y),
  project: curProject, projects: (S && S.projects || []).length, nodes: (S && S.nodes || []).length,
  drawn: window.__DRAWN__ || 0, hasCtx: !!ctx,
  first: (model && model.items && model.items[0]) ? { x: Math.round(model.items[0].x), y: Math.round(model.items[0].y), w: model.items[0].w, kind: model.items[0].kind } : null,
  canvasAttr: canvas ? { w: canvas.width, h: canvas.height, dpr: dpr } : null,
  rect: canvas ? (function(){var r=canvas.getBoundingClientRect();return {x:Math.round(r.left),y:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height)};})() : null,
  style: canvas ? (function(){var c=getComputedStyle(canvas);return {op:c.opacity,vis:c.visibility,disp:c.display,z:c.zIndex,bg:c.backgroundColor};})() : null,
  firstScreen: (model && model.items && model.items[0]) ? { x: Math.round(model.items[0].x * cam.k + cam.x), y: Math.round(model.items[0].y * cam.k + cam.y) } : null,
  canvasW: canvas ? canvas.clientWidth : null, canvasH: canvas ? canvas.clientHeight : null,
});


/* ================= Web 版：账号与编辑 ================= */
function webUserBar() {
  if (!window.__PG_WEB__) return;
  const foot = document.querySelector('.rail-foot');
  if (!foot || foot.dataset.web) return;
  foot.dataset.web = '1';
  const me = window.__PG_ME__ ? window.__PG_ME__() : null;
  const roleLabel = me ? ({ admin: '管理员', editor: '可编辑', viewer: '只读' }[me.role] || me.role) : '';

  // 头像 + 名字：点开个人页（退出也在里面）
  const box = document.createElement('div');
  box.className = 'rail-me';
  box.id = 'rail-me';
  box.title = me ? (me.name + ' · ' + roleLabel + ' · ' + me.email) : '未登录';
  const ava = document.createElement('span');
  ava.className = 'me-ava';
  ava.textContent = String((me && (me.name || me.email)) || '员').slice(0, 1);
  const nm = document.createElement('span');
  nm.className = 'me-name';
  nm.textContent = me ? (me.name || me.email) : '未登录';
  const caret = document.createElement('span');
  caret.className = 'me-caret';
  caret.textContent = '›';
  box.appendChild(ava); box.appendChild(nm); box.appendChild(caret);
  box.onclick = () => openPageTab('profile');
  const bar = foot.querySelector('.rail-foot-bar');
  if (bar && bar !== foot) foot.insertBefore(box, bar);
  else foot.insertBefore(box, foot.firstChild);

  // 底部只剩设置与版本，退出已进个人页
  foot.querySelectorAll('button').forEach((b) => {
    if (b.textContent.trim() === '退出') b.remove();
  });
}
function webEditor(n) {
  if (!window.__PG_WEB__ || !(window.PGPerm ? PGPerm.can('node.edit') : window.__PG_CAN_WRITE__()) || !n) return null;

  if (!editorOpen) {
    editorState.id = n.id;   // 记住当前节点，避免点「编辑」时被误判为切换节点
    const bar = document.createElement('div');
    bar.className = 'pg-editbar';
    const btn = document.createElement('button');
    btn.className = 'btn ghost small';
    btn.id = 'pg-e-open';
    btn.textContent = '✎ 编辑这条';
    btn.onclick = () => { editorOpen = true; select(n.id); };
    const hint = document.createElement('span');
    hint.className = 'pg-tip';
    hint.textContent = (n._createdByName ? ('创建人：' + n._createdByName + '　') : '') + (n._updatedAt ? ('最后修改：' + (n._updatedBy || '-') + ' · ' + String(n._updatedAt).replace('T', ' ').slice(0, 16)) : '');
    bar.appendChild(btn);
    bar.appendChild(hint);
    return bar;
  }
  const box = document.createElement('div');
  box.className = 'pg-editor';
  editorState = { id: n.id, dirty: false };
  box.innerHTML = ''
    + '<h4>编辑<span class="pg-dirty" id="pg-e-dirty" style="display:none">● 未保存</span>'
    + (n.updatedBy ? '' : '') + '<button class="btn ghost small pg-discard" id="pg-e-discard" style="display:none">放弃修改</button>'
    + '<button class="btn ghost small pg-collapse" id="pg-e-collapse">收起</button></h4>'
    + '<label class="pg-l">标题<input id="pg-e-title" value="' + esc2(n.title || '') + '"></label>'
    + '<div class="pg-row">'
    + '<label class="pg-l">类型<select id="pg-e-type">'
    + ['decision','plan','retro','doc','data','code','output'].map(function (t) {
        return '<option value="' + t + '"' + (n.type === t ? ' selected' : '') + '>' + (TYPE_NAME[t] || t) + '</option>';
      }).join('') + '</select></label>'
    + '<label class="pg-l">状态<select id="pg-e-status">'
    + [['active','有效'],['abandoned','已放弃'],['superseded','已取代']].map(function (p) {
        return '<option value="' + p[0] + '"' + (n.status === p[0] ? ' selected' : '') + '>' + p[1] + '</option>';
      }).join('') + '</select></label>'
    + '</div>'
    + '<div class="pg-row">'
    + '<button class="btn primary small" id="pg-e-save">保存修改</button>'
    + '<button class="btn ghost small" id="pg-diff-btn">看看改了啥</button>'
    + '<span class="pg-more"><button class="btn ghost small" id="pg-e-more">更多 ⋯</button>'
    + '<span class="pg-menu inline hidden" id="pg-e-menu">'
    + '<button class="pg-mi" id="pg-e-upload">上传材料</button>'
    + '<button class="pg-mi" id="pg-e-addchild">＋ 子节点</button>'
    + '<button class="pg-mi danger" id="pg-e-del">删除这条</button>'
    + '</span></span>'
    + '</div>'
    + '<div class="pg-tip" id="pg-e-tip"></div>';

  // 改父节点（排除自己与后代，避免成环）
  const kidsOf = (id) => S.nodes.filter((x) => (x.parent || (x.parents && x.parents[0])) === id).map((x) => x.id);
  const banned = new Set([n.id]);
  const walk = (id) => kidsOf(id).forEach((k) => { if (!banned.has(k)) { banned.add(k); walk(k); } });
  walk(n.id);
  const options = S.nodes.filter((x) => x.project === n.project && x.status !== 'deleted' && !banned.has(x.id));
  const parentRow = document.createElement('label');
  parentRow.className = 'pg-l';
  parentRow.innerHTML = '父节点<select id="pg-e-parent"><option value="">（作为根节点）</option>' +
    options.map((x) => '<option value="' + esc2(x.id) + '"' + ((n.parent || (n.parents && n.parents[0])) === x.id ? ' selected' : '') + '>' + esc2(x.title) + '</option>').join('') +
    '</select>';
  box.appendChild(parentRow);

  // 简介
  const sumRow = document.createElement('label');
  sumRow.className = 'pg-l';
  sumRow.innerHTML = '简介<textarea id="pg-e-summary" rows="3" placeholder="一句话结论"></textarea>';
  box.appendChild(sumRow);
  box.querySelector('#pg-e-summary').value = n.summary || '';

  // 可编辑字段（理由/目标等）
  const extraWrap = document.createElement('div');
  extraWrap.className = 'pg-extra';
  extraWrap.innerHTML = '<div class="pg-l">字段（可改）</div><div id="pg-e-extra"></div>'
    + '<button class="btn ghost small" id="pg-e-add-extra">＋ 加字段</button>';
  box.appendChild(extraWrap);

  const extraList = extraWrap.querySelector('#pg-e-extra');
  function addExtraRow(k, v) {
    const row = document.createElement('div');
    row.className = 'pg-extra-row';
    const keyIn = document.createElement('input');
    keyIn.placeholder = '字段名（如 理由）';
    keyIn.value = k || '';
    keyIn.className = 'pg-extra-k';
    const valIn = document.createElement('input');
    valIn.placeholder = '内容';
    valIn.value = v || '';
    valIn.className = 'pg-extra-v';
    const del = document.createElement('button');
    del.className = 'btn ghost small';
    del.textContent = '×';
    del.title = '删除这个字段';
    del.onclick = () => row.remove();
    row.appendChild(keyIn); row.appendChild(valIn); row.appendChild(del);
    extraList.appendChild(row);
  }
  Object.entries(n.extra || {}).forEach(([k, v]) => addExtraRow(k, String(v)));
  extraWrap.querySelector('#pg-e-add-extra').onclick = () => addExtraRow('', '');

  // 已挂载的材料
  const filesBox = document.createElement('div');
  filesBox.className = 'pg-files';
  box.appendChild(filesBox);
  fetch('/api/node-files?node=' + encodeURIComponent(n.id), { credentials: 'same-origin' })
    .then((r) => r.json())
    .then((j) => {
      const fs2 = j.files || [];
      if (!fs2.length) return;
      const h = document.createElement('div');
      h.className = 'pg-l pg-fold-h';
      h.innerHTML = '<i class="pg-caret">▼</i>已挂载材料 <span class="pg-count">' + fs2.length + '</span>';
      filesBox.appendChild(h);
      const wrap = document.createElement('div');
      filesBox.appendChild(wrap);
      h.onclick = () => {
        const hidden = wrap.classList.toggle('hidden');
        h.querySelector('.pg-caret').textContent = hidden ? '▶' : '▼';
      };
      fs2.forEach((f) => {
        const row = document.createElement('div');
        row.className = 'res-row';
        row.style.cursor = 'pointer';
        row.innerHTML = '<span class="res-name">' + esc2(f.name) + '</span>'
          + '<span class="res-size">' + Math.max(1, Math.round(f.size / 1024)) + ' KB</span>';
        row.onclick = () => window.open('/viewer.html?id=' + encodeURIComponent(f.id), '_blank');
        wrap.appendChild(row);
      });
    }).catch(function () {});

  const lastLine = document.createElement('div');
  lastLine.className = 'pg-tip';

  const hist = document.createElement('div');
  hist.className = 'pg-hist';
  hist.innerHTML = '<div class="pg-hist-h"><i class="pg-caret">▶</i>修改历史 <span class="pg-hist-toggle">展开</span></div><div class="pg-hist-body hidden"></div>';
  box.appendChild(hist);
  hist.querySelector('.pg-hist-h').onclick = async function () {
    const body = hist.querySelector('.pg-hist-body');
    const caret = hist.querySelector('.pg-caret');
    const toggle = hist.querySelector('.pg-hist-toggle');
    if (!body.classList.contains('hidden')) {
      body.classList.add('hidden');
      if (caret) caret.textContent = '▶';
      if (toggle) toggle.textContent = '展开';
      return;
    }
    if (caret) caret.textContent = '▼';
    if (toggle) toggle.textContent = '收起';
    body.classList.remove('hidden');
    body.textContent = '加载中…';
    const r = await fetch('/api/audit?node=' + encodeURIComponent(n.id), { credentials: 'same-origin' }).then((x) => x.json());
    const items = (r.items || []).slice(0, 20);
    body.innerHTML = '';
    if (!items.length) { body.textContent = '没有记录'; return; }
    items.forEach((it) => {
      const row = document.createElement('div');
      row.className = 'pg-hist-row';
      const when = String(it.at || '').replace('T', ' ').slice(5, 16);
      const act = (typeof ACT_CN !== 'undefined' ? ACT_CN[it.action] : '') || it.action;
      const head = document.createElement('div');
      head.className = 'pg-hist-line1';
      head.innerHTML = '<span>' + esc2(when) + '</span><span class="pg-hist-act">' + esc2(act) + '</span>'
        + '<span>' + esc2(it.user_name || '-') + '</span>';
      row.appendChild(head);
      if ((typeof PGPerm !== 'undefined' ? PGPerm.can('node.edit') : window.__PG_CAN_WRITE__()) && it.before_json && it.action !== 'node.create') {
        const back = document.createElement('button');
        back.className = 'btn ghost small pg-hist-back';
        back.textContent = '恢复到这一步';
        back.title = '把这条恢复成这一步之前的内容（会先给你看差异）';
        back.onclick = async (ev) => {
          ev.stopPropagation();
          const pv = await fetch('/api/rollback/preview?auditId=' + it.id, { credentials: 'same-origin' }).then((x) => x.json());
          if (pv.error) return toast(pv.error);
          showRollbackDialog(pv, async () => {
            const r = await fetch('/api/rollback', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              credentials: 'same-origin', body: JSON.stringify({ auditId: it.id }),
            }).then((x) => x.json());
            if (r.error) return toast(r.error);
            await refreshState();
            select(n.id);
            toast('已回滚（版本 ' + r.version + '）');
          });
        };
        row.appendChild(back);
      }
      body.appendChild(row);
    });
  };

  lastLine.textContent = n._updatedAt
    ? ('最后修改：' + (n._updatedBy || '-') + ' · ' + String(n._updatedAt).replace('T', ' ').slice(0, 16))
    : '还没有被修改过';
  box.appendChild(lastLine);

  const collapse = box.querySelector('#pg-e-collapse');
  if (collapse) collapse.onclick = () => {
    if (editorState.dirty && !window.confirm('还有未保存的修改，收起就丢了。仍要收起吗？')) return;
    editorState = { id: editorState.id, dirty: false };
    editorOpen = false;
    select(n.id);
  };

  const markDirty = () => {
    editorState.dirty = true;
    const d = box.querySelector('#pg-e-dirty');
    if (d) d.style.display = 'inline';
    const disc = box.querySelector('#pg-e-discard');
    if (disc) disc.style.display = 'inline';
  };
  box.addEventListener('input', markDirty);
  box.addEventListener('change', markDirty);

  const discBtn = box.querySelector('#pg-e-discard');
  if (discBtn) discBtn.onclick = () => {
    if (!editorState.dirty) return;
    if (!window.confirm('放弃这次未保存的修改？')) return;
    editorState = { id: n.id, dirty: false };
    select(n.id);
    toast('已放弃修改');
  };

  function collectDraft() {
    const extra = {};
    box.querySelectorAll('#pg-e-extra .pg-extra-row').forEach((row) => {
      const k = (row.querySelector('.pg-extra-k').value || '').trim();
      const v = row.querySelector('.pg-extra-v').value;
      if (k) extra[k] = v;
    });
    return {
      title: (box.querySelector('#pg-e-title').value || '').trim(),
      type: box.querySelector('#pg-e-type').value,
      status: box.querySelector('#pg-e-status').value,
      summary: (box.querySelector('#pg-e-summary').value || '').trim(),
      parent: box.querySelector('#pg-e-parent').value || '',
      extra: extra,
    };
  }

  function diffDraft() {
    const d = collectDraft();
    const cur = {
      title: n.title || '',
      type: n.type || '',
      status: n.status || '',
      summary: n.summary || '',
      parent: n.parent || (n.parents && n.parents[0]) || '',
      extra: n.extra || {},
    };
    const LABEL = { title: '标题', type: '类型', status: '状态', summary: '简介', parent: '父节点' };
    const rows = [];
    ['title', 'type', 'status', 'summary', 'parent'].forEach((k) => {
      if (String(d[k]) !== String(cur[k])) {
        const show = (k === 'parent')
          ? (v) => (v ? ((S.nodes.find((x) => x.id === v) || {}).title || v) : '（作为根节点）')
          : (v) => String(v || '（空）');
        rows.push({ label: LABEL[k], now: show(cur[k]), to: show(d[k]) });
      }
    });
    const keys = new Set([].concat(Object.keys(cur.extra || {}), Object.keys(d.extra || {})));
    keys.forEach((k) => {
      const a2 = String((cur.extra || {})[k] || '');
      const b2 = String((d.extra || {})[k] || '');
      if (a2 !== b2) rows.push({ label: '字段·' + k, now: a2 || '（空）', to: b2 || '（已删除）' });
    });
    return rows;
  }

  const moreBtn = box.querySelector('#pg-e-more');
  const moreMenu = box.querySelector('#pg-e-menu');
  moreBtn.onclick = (ev) => {
    ev.stopPropagation();
    moreMenu.classList.toggle('hidden');
  };
  document.addEventListener('click', function closeMenu() { moreMenu.classList.add('hidden'); }, { once: true });

  box.querySelector('#pg-diff-btn').onclick = () => {
    const rows = diffDraft();
    showDraftDiff(rows);
  };

  box.querySelector('#pg-e-save').onclick = async () => {
    const extra = {};
    box.querySelectorAll('#pg-e-extra .pg-extra-row').forEach((row) => {
      const k = (row.querySelector('.pg-extra-k').value || '').trim();
      const v = row.querySelector('.pg-extra-v').value;
      if (k) extra[k] = v;
    });
    const patch = {
      extra: extra,
      summary: (box.querySelector('#pg-e-summary').value || '').trim(),
      title: box.querySelector('#pg-e-title').value.trim(),
      type: box.querySelector('#pg-e-type').value,
      status: box.querySelector('#pg-e-status').value,
    };
    const newParent = box.querySelector('#pg-e-parent').value;
    const curParent = n.parent || (n.parents && n.parents[0]) || '';
    if (newParent !== curParent) {
      patch.parent = newParent || null;
      patch.parents = newParent ? [newParent] : [];
    }
    const btn = box.querySelector('#pg-e-save');
    btn.disabled = true; btn.textContent = '保存中…';
    const r = await window.api.edit({ id: n.id, patch: patch, version: n._version });
    const tip = box.querySelector('#pg-e-tip');
    btn.disabled = false; btn.textContent = '保存修改';
    if (r && r.error) {
      tip.className = 'pg-tip err';
      tip.textContent = r.error;
      if (r.error.indexOf('已被别人修改') >= 0) {
        const re = document.createElement('button');
        re.className = 'btn ghost small'; re.textContent = '重新载入最新';
        re.style.marginLeft = '6px';
        re.onclick = async () => { await refreshState(); if (selected) select(selected); };
        tip.appendChild(re);
      }
      return;
    }
    editorState.dirty = false;
    const d0 = box.querySelector('#pg-e-dirty');
    if (d0) d0.style.display = 'none';
    tip.textContent = '已保存（版本 ' + (r.version || '?') + '）' + (r.warning ? ' · ' + r.warning : '');
    tip.className = r.warning ? 'pg-tip warn' : 'pg-tip ok';
    await refreshState();
    setTimeout(function () { if (selected) select(selected); }, 30);
  };

  box.querySelector('#pg-e-addchild').onclick = async () => {
    const title = (prompt('新节点的标题：') || '').trim();
    if (!title) return;
    const node = {
      id: 'n_' + Date.now().toString(36),
      project: n.project,
      type: 'decision',
      title: title,
      summary: '',
      content_at: new Date().toISOString().slice(0, 10),
      status: 'active',
      branch: 'main',
      parents: [n.id],
      parent: n.id,
      extra: {},
    };
    const r = await window.api.saveNode({ node: node });
    if (r && r.error) return toast(r.error);
    await refreshState();
    select(node.id);
    toast('已新增：' + title);
  };

  box.querySelector('#pg-e-upload').onclick = () => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.onchange = async () => {
      const f = inp.files && inp.files[0];
      if (!f) return;
      if (f.size > 30 * 1024 * 1024) { toast('文件超过 30MB，先压缩或拆分'); return; }
      const tip = box.querySelector('#pg-e-tip');
      tip.textContent = '上传中…'; tip.className = 'pg-tip';
      const up = await window.api.upload(f.name, f);
      if (!up || up.error) { tip.textContent = (up && up.error) || '上传失败'; tip.className = 'pg-tip err'; return; }
      await window.api.resourceAttach({ projectId: curProject, nodeId: n.id, resourceId: up.resource.id, locator: { kind: 'whole' } });
      tip.textContent = '已上传并挂载：' + f.name; tip.className = 'pg-tip ok';
      await refreshState();
    };
    inp.click();
  };

  box.querySelector('#pg-e-del').onclick = async () => {
    const downstream = S.nodes.filter(function (x) {
      const pid = x.parent || (x.parents && x.parents[0]);
      return pid === n.id;
    });
    const extra = downstream.length
      ? ('\n\n注意：它有 ' + downstream.length + ' 条下游记录，删除后这些记录会变成「父节点不存在」。')
      : '';
    if (!(await pgConfirm('删除「' + (n.title || n.id) + '」？　删除后可以从「操作记录 → 回滚」恢复。' + extra, true))) return;
    const r = await window.api.deleteNode(n.id);
    if (r && r.error) return toast(r.error);
    selected = null; showPanel(false); await refreshState(); toast('已删除');
  };

  return box;
}

async function refreshState() {
  S = await window.api.state();
  rebuild(true);
  refreshRailBadges();
  if (window.__PG_RECENT_BADGE__) window.__PG_RECENT_BADGE__();
  if (selected) select(selected);
}

window.addEventListener('DOMContentLoaded', () => {
  if (!window.__PG_WEB__) return;
  setTimeout(webUserBar, 600);
  document.addEventListener('pg:me', webUserBar);
});


/* ================= Web 版：成员 / 操作记录 / 新建项目 ================= */
/* 待审核注册：批准（可定角色）/ 驳回（填理由） */
async function renderPending(box) {
  const d = await fetch('/api/users/pending', { credentials: 'same-origin' }).then((x) => x.json()).catch(() => ({}));
  const list = d.users || [];
  const sec = document.createElement('div');
  sec.className = 'pg-editor';
  sec.innerHTML = '<h4>待审核（' + list.length + '）</h4>'
    + (list.length ? '' : '<div class="pg-tip">没有待审核的申请</div>');
  box.appendChild(sec);
  list.forEach((u) => {
    const row = document.createElement('div');
    row.className = 'pending-row';
    row.innerHTML = '<div class="pr-line1"><span class="pr-mail" title="' + esc2(u.email) + '">' + esc2(u.email) + '</span>'
      + '<span class="pr-name">' + esc2(u.name || '') + '</span></div>'
      + '<div class="pr-line2"><select class="pg-mini pr-role"><option value="viewer">只读</option><option value="editor">可编辑</option><option value="admin">管理员</option></select></div>';
    const line2 = row.querySelector('.pr-line2');
    const ok = document.createElement('button');
    ok.className = 'btn primary small';
    ok.textContent = '批准';
    ok.onclick = async () => {
      const role = row.querySelector('.pr-role').value;
      const r = await fetch('/api/users/' + encodeURIComponent(u.id) + '/approve', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin', body: JSON.stringify({ role }),
      }).then((x) => x.json());
      if (r.error) return toast(r.error);
      toast('已批准：' + u.email + '（' + (TYPE_NAME[role] || role) + '）');
      renderMembers();
    };
    const no = document.createElement('button');
    no.className = 'btn ghost small';
    no.textContent = '驳回';
    no.onclick = async () => {
      const reason = prompt('驳回理由（会显示给对方）：', '');
      if (reason == null) return;
      const r = await fetch('/api/users/' + encodeURIComponent(u.id) + '/reject', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin', body: JSON.stringify({ reason }),
      }).then((x) => x.json());
      if (r.error) return toast(r.error);
      toast('已驳回');
      renderMembers();
    };
    line2.appendChild(ok); line2.appendChild(no);
    sec.appendChild(row);
  });
}

async function renderMembers() {
  window.__PG_NO_TAB__ = true;
  try { clearRightTabs(); } catch (e) {}
  if (!(window.PGPerm ? PGPerm.can('member.view') : window.__PG_IS_ADMIN__())) return toast('只有管理员能看成员');
  switchRight('detail');
  const title = document.getElementById('p-title');
  const meta = document.getElementById('p-meta');
  const body = document.getElementById('p-body');
  const [usersResp, pendingResp] = await Promise.all([
    fetch('/api/users', { credentials: 'same-origin' }).then((x) => x.json()).catch(() => ({})),
    fetch('/api/users/pending', { credentials: 'same-origin' }).then((x) => x.json()).catch(() => ({})),
  ]);
  const users = usersResp.users || [];
  const pending = pendingResp.users || [];
  if (title) title.textContent = '成员';
  if (meta) meta.textContent = '待审核 ' + pending.length + ' · 已加入 ' + users.length;
  if (!body) return;
  body.innerHTML = '';

  /* 1) 新增申请入口（有人申请就带红点） */
  const applyBar = document.createElement('div');
  applyBar.className = 'mem-apply' + (pending.length ? ' has-new' : '');
  applyBar.innerHTML = '<span class="ma-ic">📥</span>'
    + '<span class="ma-t">新增申请</span>'
    + '<span class="ma-n">' + pending.length + '</span>'
    + (pending.length ? '<i class="ma-dot"></i>' : '')
    + '<span class="ma-arrow">›</span>';
  applyBar.title = pending.length ? ('有 ' + pending.length + ' 个新申请，点开处理') : '暂无新申请';
  applyBar.onclick = () => openApplicationsDialog();
  body.appendChild(applyBar);

  /* 2) 已有账号 */
  body.appendChild(h4('已有账号'));
  if (!users.length) {
    body.appendChild(div('pg-tip', '还没有账号'));
  } else {
    const list = document.createElement('div');
    list.className = 'mem-list';
    users.forEach((u) => {
      const row = document.createElement('div');
      row.className = 'mem-row';
      const initial = String(u.name || u.email || '?').slice(0, 1);
      const roleName = ({ admin: '管理员', editor: '可编辑', viewer: '只读' })[u.role] || u.role;
      row.innerHTML = '<span class="mem-ava">' + esc2(initial) + '</span>'
        + '<span class="mem-main"><b>' + esc2(u.name || u.email) + '</b></span>'
        + '<span class="mem-role">' + esc2(roleName) + '</span><span class="mem-arrow">›</span>';
      row.onclick = () => {
        msgState.view = 'thread';
        msgState.with = { id: u.id, name: u.name || u.email, user: u };
        openPageTab('messages');
      };
      list.appendChild(row);
    });
    body.appendChild(list);
  }
}

/* 申请处理窗口 */
async function openApplicationsDialog() {
  const [pendingResp, fieldsResp] = await Promise.all([
    fetch('/api/users/pending', { credentials: 'same-origin' }).then((x) => x.json()).catch(() => ({})),
    fetch('/api/account-fields', { credentials: 'same-origin' }).then((x) => x.json()).catch(() => ({})),
  ]);
  const pending = pendingResp.users || [];
  const fields = fieldsResp.fields || [];
  const isRoot = !!fieldsResp.isRoot;

  const mask = document.createElement('div');
  mask.className = 'pg-mask';
  const box = document.createElement('div');
  box.className = 'pg-dlg pg-dlg3';
  box.innerHTML = '<h3>新增申请（' + pending.length + '）</h3>'
    + '<div class="pg-dlg-sub">有人注册后就会出现在这里；批准时决定角色，驳回可写理由</div>'
    + '<div class="pg-dlg-body" id="ap-list"></div>'
    + '<div class="pg-dlg-actions">'
    + (isRoot ? '<button class="btn ghost small" data-a="req">修改申请要求</button>' : '')
    + '<button class="btn ghost small" data-a="close">关闭</button></div>';
  mask.appendChild(box);
  document.body.appendChild(mask);
  const list = box.querySelector('#ap-list');
  const close = () => mask.remove();
  box.querySelector('[data-a="close"]').onclick = close;
  mask.onclick = (e) => { if (e.target === mask) close(); };
  const reqBtn = box.querySelector('[data-a="req"]');
  if (reqBtn) reqBtn.onclick = () => openAccountFieldsDialog(() => { close(); openApplicationsDialog(); });

  if (!pending.length) {
    list.appendChild(div('pg-tip', '暂时没有新的申请'));
  }
  for (const u of pending) {
    const card = document.createElement('div');
    card.className = 'ap-card';
    let values = {};
    try {
      const d = await fetch('/api/users/' + encodeURIComponent(u.id) + '/fields', { credentials: 'same-origin' }).then((x) => x.json());
      values = d.values || {};
    } catch (e) {}
    const extra = fields.filter((f) => values[f.id]).map((f) =>
      '<span class="ap-kv"><i>' + esc2(f.label) + '</i>' + esc2(values[f.id]) + '</span>').join('');
    card.innerHTML = '<div class="ap-head"><b>' + esc2(u.name || u.email) + '</b>'
      + '<span class="ap-acc">' + esc2(u.email) + '</span>'
      + '<span class="pg-tip">' + esc2(String(u.createdAt || u.created_at || '').replace('T', ' ').slice(0, 16)) + '</span></div>'
      + (extra ? '<div class="ap-fields">' + extra + '</div>' : '')
      + '<div class="ap-actions">'
      + '<select class="pg-mini ap-role"><option value="viewer">只读</option><option value="editor">可编辑</option><option value="admin">管理员</option></select>'
      + '<button class="btn primary small" data-a="ok">批准</button>'
      + '<button class="btn ghost small" data-a="no">驳回</button></div>';
    card.querySelector('[data-a="ok"]').onclick = async () => {
      const role = card.querySelector('.ap-role').value;
      const r = await fetch('/api/users/' + encodeURIComponent(u.id) + '/approve', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin', body: JSON.stringify({ role }),
      }).then((x) => x.json());
      if (r.error) return toast(r.error);
      toast('已批准：' + (u.name || u.email));
      close(); renderMembers(); openApplicationsDialog();
    };
    card.querySelector('[data-a="no"]').onclick = async () => {
      const reason = prompt('驳回理由（会显示给对方）：', '');
      if (reason == null) return;
      const r = await fetch('/api/users/' + encodeURIComponent(u.id) + '/reject', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin', body: JSON.stringify({ reason }),
      }).then((x) => x.json());
      if (r.error) return toast(r.error);
      toast('已驳回');
      close(); renderMembers(); openApplicationsDialog();
    };
    list.appendChild(card);
  }
}

/* 账号信息标签管理（0 号） */
async function openAccountFieldsDialog(after) {
  const d = await fetch('/api/account-fields', { credentials: 'same-origin' }).then((x) => x.json()).catch(() => ({}));
  if (!d.isRoot) return toast('只有 0 号管理员能改申请要求');
  const fields = d.fields || [];
  const mask = document.createElement('div');
  mask.className = 'pg-mask';
  const box = document.createElement('div');
  box.className = 'pg-dlg pg-dlg3';
  box.innerHTML = '<h3>账号信息标签 / 申请要求</h3>'
    + '<div class="pg-dlg-sub">打勾的标签会成为新成员注册时必填项；固定选项用「，」分隔</div>'
    + '<div class="pg-dlg-body">'
    + '<div id="af-list" class="af-list"></div>'
    + '<div class="af-add">'
    + '<input id="af-label" class="pg-mini" placeholder="标签名，如 性别">'
    + '<select id="af-type" class="pg-mini"><option value="text">文本</option><option value="select">固定选项</option><option value="number">数字</option><option value="email">邮箱</option></select>'
    + '<input id="af-options" class="pg-mini af-only-select" placeholder="选项：男，女" style="display:none">'
    + '<input id="af-len" class="pg-mini af-len af-only-number" placeholder="位数" type="number" min="1" max="20" style="display:none">'
    + '<label class="pd-f-chk"><input type="checkbox" id="af-req" checked><span>必填</span></label>'
    + '<button class="btn primary small" id="af-add-btn">新增标签</button>'
    + '</div>'
    + '<div class="pg-tip" id="af-tip"></div>'
    + '</div>'
    + '<div class="pg-dlg-actions"><button class="btn ghost small" data-a="close">关闭</button></div>';
  mask.appendChild(box);
  document.body.appendChild(mask);
  const list = box.querySelector('#af-list');
  const tip = box.querySelector('#af-tip');
  const close = () => { mask.remove(); if (after) after(); };
  box.querySelector('[data-a="close"]').onclick = close;
  mask.onclick = (e) => { if (e.target === mask) close(); };

  let dragId = null;
  const draw = () => {
    list.innerHTML = '';
    // 内置标签：账号、姓名（不可删除，作为默认账号信息）
    [['账号', '注册时填写，不可修改'], ['姓名', '内置必填，注册与个人页都可编辑']].forEach((pair) => {
      const row = document.createElement('div');
      row.className = 'af-row af-builtin';
      row.innerHTML = '<span class="af-handle af-handle-off">—</span>'
        + '<span class="af-builtin-name">' + esc2(pair[0]) + '</span>'
        + '<span class="af-type">' + esc2(pair[1]) + '</span>'
        + '<span class="af-builtin-tag">内置</span>';
      list.appendChild(row);
    });
    if (!fields.length) { list.appendChild(div('pg-tip', '还没有自定义标签')); return; }
    fields.forEach((f) => {
      const row = document.createElement('div');
      row.className = 'af-row';
      const typeName = { text: '文本', select: '固定选项', number: '数字', email: '邮箱' }[f.type] || f.type;
      row.draggable = true;
      row.dataset.fid = f.id;
      row.innerHTML = '<span class="af-handle" title="拖动排序">≡</span>'
        + '<label class="pd-f-chk"><input type="checkbox"' + (f.required ? ' checked' : '') + '><span>' + esc2(f.label) + '</span></label>'
        + '<span class="af-type">' + esc2(typeName) + (f.options && f.options.length ? '：' + esc2(f.options.join(' / ')) : '') + (f.length ? ' · ' + f.length + ' 位' : '') + '</span>'
        + '<button class="btn ghost small" data-a="del">删除</button>';
      row.addEventListener('dragstart', (e) => {
        dragId = f.id;
        row.classList.add('dragging');
        try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', f.id); } catch (err) {}
      });
      row.addEventListener('dragend', () => { dragId = null; row.classList.remove('dragging'); list.querySelectorAll('.af-row').forEach((r2) => r2.classList.remove('drag-over')); });
      row.addEventListener('dragover', (e) => { e.preventDefault(); row.classList.add('drag-over'); });
      row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
      row.addEventListener('drop', async (e) => {
        e.preventDefault();
        row.classList.remove('drag-over');
        const fromId = dragId || e.dataTransfer.getData('text/plain');
        if (!fromId || fromId === f.id) return;
        const from = fields.findIndex((x) => x.id === fromId);
        const to = fields.findIndex((x) => x.id === f.id);
        if (from < 0 || to < 0) return;
        const moved = fields.splice(from, 1)[0];
        fields.splice(to, 0, moved);
        draw();
        for (let i = 0; i < fields.length; i++) {
          await fetch('/api/account-fields/' + encodeURIComponent(fields[i].id), {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin', body: JSON.stringify({ sort: i + 1 }),
          }).catch(function () {});
        }
        toast('顺序已保存');
      });
      row.querySelector('input[type=checkbox]').onchange = async (e) => {
        await fetch('/api/account-fields/' + encodeURIComponent(f.id), {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin', body: JSON.stringify({ required: e.target.checked }),
        });
        f.required = e.target.checked;
        toast(e.target.checked ? ('「' + f.label + '」改为必填') : ('「' + f.label + '」改为选填'));
      };
      row.querySelector('[data-a="del"]').onclick = async () => {
        if (!confirm('删除标签「' + f.label + '」？已填的内容也会删除')) return;
        await fetch('/api/account-fields/' + encodeURIComponent(f.id), { method: 'DELETE', credentials: 'same-origin' });
        const idx = fields.indexOf(f);
        if (idx >= 0) fields.splice(idx, 1);
        draw();
      };
      list.appendChild(row);
    });
  };
  draw();

  const typeSel = box.querySelector('#af-type');
  const syncTypeFields = () => {
    const t = typeSel.value;
    const optEl = box.querySelector('#af-options');
    const lenEl = box.querySelector('#af-len');
    if (optEl) optEl.style.display = t === 'select' ? '' : 'none';
    if (lenEl) lenEl.style.display = t === 'number' ? '' : 'none';
  };
  typeSel.onchange = syncTypeFields;
  syncTypeFields();

  const addBtn = box.querySelector('#af-add-btn');
  addBtn.onclick = async () => {
    const label = box.querySelector('#af-label').value.trim();
    const type = box.querySelector('#af-type').value;
    const optionsRaw = box.querySelector('#af-options').value;
    const len = box.querySelector('#af-len').value;
    const required = box.querySelector('#af-req').checked;
    if (!label) { tip.textContent = '标签名不能为空'; return; }
    const payload = { label, type, required };
    if (type === 'select') {
      payload.options = optionsRaw.split(/[，,]/).map((x) => x.trim()).filter(Boolean);
      if (payload.options.length < 2) { tip.textContent = '固定选项至少填两个，用「，」分隔'; return; }
    }
    if (type === 'number') {
      payload.length = Number(len || 0);
      if (!payload.length) { tip.textContent = '数字类型要填写位数'; return; }
    }
    const r = await fetch('/api/account-fields', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', body: JSON.stringify(payload),
    }).then((x) => x.json());
    if (r.error) { tip.textContent = r.error; return; }
    tip.textContent = '';
    fields.push(r.field);
    box.querySelector('#af-label').value = '';
    box.querySelector('#af-options').value = '';
    box.querySelector('#af-len').value = '';
    syncTypeFields();
    draw();
    toast('已新增标签：' + r.field.label);
  };
}

/* 单个账号设置窗口 */
async function openUserDialog(u) {
  const isRootTarget = !!u.isRoot;
  const me = (window.__PG_ME__ && window.__PG_ME__()) || {};
  const myIsRoot = !!me.isRoot;
  const [fieldsResp] = await Promise.all([
    fetch('/api/users/' + encodeURIComponent(u.id) + '/fields', { credentials: 'same-origin' }).then((x) => x.json()).catch(() => ({})),
  ]);
  const fields = fieldsResp.fields || [];
  const values = fieldsResp.values || {};
  const mask = document.createElement('div');
  mask.className = 'pg-mask';
  const box = document.createElement('div');
  box.className = 'pg-dlg pg-dlg3';
  box.innerHTML = '<h3>' + esc2(u.name || u.email) + (isRootTarget ? '（0 号）' : '') + '</h3>'
    + '<div class="pg-dlg-sub">账号：' + esc2(u.email) + '</div>'
    + '<div class="pg-dlg-body">'
    + (isRootTarget ? '<div class="pg-tip">0 号账户的角色不可修改</div>'
      : '<label class="pd-f"><span>角色</span><select id="ud-role" class="pg-mini">'
        + '<option value="viewer"' + (u.role === 'viewer' ? ' selected' : '') + '>只读</option>'
        + '<option value="editor"' + (u.role === 'editor' ? ' selected' : '') + '>可编辑</option>'
        + '<option value="admin"' + (u.role === 'admin' ? ' selected' : '') + '>管理员</option>'
        + '</select></label>'
        + '<div class="pg-tip">只有 0 号能授予/撤销管理员</div>')
    + (isRootTarget ? '' : '<div class="pd-f"><span>状态</span><select id="ud-status" class="pg-mini">'
      + '<option value="active"' + (u.status === 'active' ? ' selected' : '') + '>启用</option>'
      + '<option value="disabled"' + (u.status === 'disabled' ? ' selected' : '') + '>停用</option></select></div>')
    + (fields.length ? '<h4>账号信息</h4><div class="ud-fields">'
      + fields.map((f) => '<div class="pd-f"><span>' + esc2(f.label) + '</span>' + fieldControlHtml(f, values[f.id], 'ud') + '</div>').join('')
      + '</div>' : '')
    + '<h4>密码</h4><div class="pg-row"><button class="btn ghost small" data-a="pw">重置密码</button>'
    + '<span class="pg-tip" id="ud-pwtip"></span></div>'
    + '</div>'
    + '<div class="pg-dlg-actions">'
    + '<button class="btn ghost small" data-a="msg">发消息</button>'
    + '<button class="btn primary small" data-a="save">保存</button>'
    + (isRootTarget ? '' : '<button class="btn ghost small danger" data-a="del">删除账号</button>')
    + '<button class="btn ghost small" data-a="close">关闭</button></div>';
  mask.appendChild(box);
  document.body.appendChild(mask);
  const close = () => mask.remove();
  box.querySelector('[data-a="close"]').onclick = close;
  mask.onclick = (e) => { if (e.target === mask) close(); };

  box.querySelector('[data-a="save"]').onclick = async () => {
    const roleSel = box.querySelector('#ud-role');
    const statusSel = box.querySelector('#ud-status');
    if (roleSel) {
      const role = roleSel.value;
      if (role !== u.role) {
        const r = await fetch('/api/users/' + encodeURIComponent(u.id), {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin', body: JSON.stringify({ role }),
        }).then((x) => x.json());
        if (r.error) return toast(r.error);
      }
    }
    if (statusSel && statusSel.value !== (u.status || 'active')) {
      const r = await fetch('/api/users/' + encodeURIComponent(u.id) + '/status', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin', body: JSON.stringify({ status: statusSel.value }),
      }).then((x) => x.json());
      if (r.error) return toast(r.error);
    }
    const vals = {};
    box.querySelectorAll('[data-fid]').forEach((inp) => { vals[inp.dataset.fid] = inp.value; });
    if (Object.keys(vals).length) {
      const r = await fetch('/api/users/' + encodeURIComponent(u.id) + '/fields', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin', body: JSON.stringify({ values: vals }),
      }).then((x) => x.json());
      if (r.error) return toast(r.error);
    }
    toast('已保存');
    close();
    renderMembers();
  };
  box.querySelector('[data-a="pw"]').onclick = async () => {
    const r = await fetch('/api/users/' + encodeURIComponent(u.id) + '/password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: '{}',
    }).then((x) => x.json());
    const tip = box.querySelector('#ud-pwtip');
    if (r.error) { if (tip) tip.textContent = r.error; return; }
    if (tip) tip.textContent = '临时密码：' + (r.password || r.tempPassword || '（见返回）');
    toast('已重置密码');
  };
  const msgBtn = box.querySelector('[data-a="msg"]');
  if (msgBtn) msgBtn.onclick = () => {
    close();
    msgState.with = { id: u.id, name: u.name || u.email };
    openPageTab('messages');
  };
  const delBtn = box.querySelector('[data-a="del"]');
  if (delBtn) delBtn.onclick = async () => {
    if (!confirm('删除账号「' + (u.name || u.email) + '」？该账号将无法登录')) return;
    const r = await fetch('/api/users/' + encodeURIComponent(u.id), { method: 'DELETE', credentials: 'same-origin' }).then((x) => x.json());
    if (r.error) return toast(r.error);
    toast('已删除');
    close();
    renderMembers();
  };
}

async function renderAudit() {
  window.__PG_NO_TAB__ = true;
  try { clearRightTabs(); } catch (e) {}
  switchRight('detail');
  const title = document.getElementById('p-title');
  const meta = document.getElementById('p-meta');
  const body = document.getElementById('p-body');
  const r = await fetch('/api/audit?scope=system', { credentials: 'same-origin' }).then((x) => x.json());
  if (title) title.textContent = '操作记录';
  if (meta) meta.textContent = '非项目内操作：新建/删除项目、成员与权限、模型配置、备份等；项目内的改动看「最近改动」';
  if (!body) return;
  body.innerHTML = '';
  const items = r.items || [];
  if (!items.length) body.appendChild(emptyState('还没有系统操作记录', '新建/删除项目、成员或模型变更后会出现在这里'));

  const bar = document.createElement('div');
  bar.className = 'audit-filter';
  const acts = Array.from(new Set(items.map((x) => x.action)));
  const users = Array.from(new Set(items.map((x) => x.user_name || '-')));
  bar.innerHTML = '<select id="af-act"><option value="">全部动作</option>' +
    acts.map((x) => '<option value="' + esc2(x) + '">' + esc2(ACT_CN[x] || x) + '</option>').join('') + '</select>' +
    '<select id="af-user"><option value="">全部人</option>' +
    users.map((x) => '<option>' + esc2(x) + '</option>').join('') + '</select>';
  body.appendChild(bar);

  const list = document.createElement('div');
  body.appendChild(list);
  const paint = () => {
    const fa = bar.querySelector('#af-act').value;
    const fu = bar.querySelector('#af-user').value;
    list.innerHTML = '';
    items.filter((it) => (!fa || it.action === fa) && (!fu || (it.user_name || '-') === fu)).forEach((it) => {
      const row = document.createElement('div');
      row.className = 'audit-row';
      const when = String(it.at || '').replace('T', ' ').slice(5, 16);
      const target = auditTargetTitle(it);
      row.innerHTML = '<span class="audit-when">' + when + '</span>'
        + '<span class="audit-who">' + esc2(it.user_name || '-') + '</span>'
        + '<span class="audit-act">' + esc2(ACT_CN[it.action] || it.action) + '</span>'
        + '<span class="audit-id" title="' + esc2(target || '') + '">' + esc2(target ? '《' + target + '》' : '') + '</span>';
      const line2 = document.createElement('span');
      line2.className = 'audit-ops';
      row.appendChild(line2);

      if (it.action !== 'node.create' && (it.before_json || it.after_json)) {
        const b = document.createElement('button');
        b.className = 'btn ghost small audit-op';
        b.textContent = '详情';
        b.title = '查看这次记录的详细信息';
        b.onclick = function (e) {
          e.stopPropagation();
          showAuditDetail(it);
        };
        line2.appendChild(b);
      }
      if (it.node_id && (typeof PGPerm !== 'undefined' ? PGPerm.can('node.edit') : window.__PG_CAN_WRITE__()) && it.before_json && it.action !== 'node.create') {
        const rb = document.createElement('button');
        rb.className = 'btn ghost small audit-op';
        rb.textContent = '滚';
        rb.title = '回滚';
        rb.onclick = function (e) { e.stopPropagation(); showRollbackDialog(it); };
        line2.appendChild(rb);
      }
      list.appendChild(row);
    });
    if (!list.children.length) list.appendChild(div('summary', '这个筛选下没有记录。'));
  };
  bar.querySelector('#af-act').onchange = paint;
  bar.querySelector('#af-user').onchange = paint;
  paint();


  const panel = document.getElementById('panel');
  if (panel) panel.classList.remove('hidden');
}

window.addEventListener('DOMContentLoaded', () => {
  if (!window.__PG_WEB__) return;
async function bundleExport(mode) {
    if (!curProject) return toast('先选一个项目');
    const chk = await fetch('/api/export-check?project=' + encodeURIComponent(curProject), { credentials: 'same-origin' }).then((x) => x.json()).catch(() => null);
    if (chk && chk.missing > 0) {
      const names = (chk.items || []).slice(0, 5).map((x) => x.name).join('、');
      if (!confirm('有 ' + chk.missing + ' 个原文文件在服务器上找不到：\n' + names + (chk.missing > 5 ? ' 等' : '') + '\n\n包会缺这些文件（清单里会标注），仍要导出吗？')) return;
    }
    if (!mode) {
      bundleModeDialog((pick) => {
        toast('正在打包…');
        window.open('/api/export/' + encodeURIComponent(curProject) + '?bundle=1' + (pick === 'referenced' ? '&referenced=1' : ''), '_blank');
      });
      return;
    }
    toast('正在打包…');
    window.open('/api/export/' + encodeURIComponent(curProject) + '?bundle=1' + (mode === 'referenced' ? '&referenced=1' : ''), '_blank');
}

  const rx = document.getElementById('rail-export');
  if (rx) rx.onclick = () => {
    if (!curProject) return toast('先选一个项目');
    showExportMenu(rx);
  };
  const rxOld = null;
  if (rxOld) {
    window.open('/api/export/' + encodeURIComponent(curProject) + '?download=1', '_blank');
  };

  const ra = document.getElementById('rail-audit');
  if (ra) ra.onclick = renderAudit;
  const rmsg = document.getElementById('rail-msgs');
  if (rmsg) rmsg.onclick = () => { clearRightTabs(); openPageTab('messages'); };
  refreshMsgsBadge();
  const rp = document.getElementById('rail-pending');
  if (rp) rp.onclick = () => openPageTab('pending');
  const meBox = document.getElementById('rail-me');
  if (meBox) meBox.onclick = () => openPageTab('profile');
  const me0 = (window.__PG_ME__ && window.__PG_ME__()) || null;
  if (me0) {
    const nm = document.getElementById('me-name');
    const av = document.getElementById('me-ava');
    if (nm) nm.textContent = me0.name || me0.email || '未登录';
    if (av) av.textContent = String(me0.name || me0.email || '员').slice(0, 1);
  }
  const rm = document.getElementById('rail-members');
  if (rm) {
    rm.onclick = () => { if (window.PGPerm ? PGPerm.can('member.view') : window.__PG_IS_ADMIN__()) renderMembers(); else toast('只有管理员能看成员'); };
  }
});


/* ================= 权限模型（前端） =================
   与服务端 AUTH.can 对齐：read / write / admin。
   后端永远是最终裁决，这里只负责"把不能用的东西藏起来"。
*/
const PGPerm = {
  role() {
    const me = window.__PG_ME__ ? window.__PG_ME__() : null;
    return me ? me.role : 'guest';
  },
  can(action) {
    const caps = window.__PG_CAPS__;
    if (Array.isArray(caps) && caps.length) {
      if (caps.indexOf('*') >= 0) return true;
      return caps.indexOf(action) >= 0;
    }
    const r = this.role();
    const M = {
      'view.tree': ['admin', 'editor', 'viewer'],
      'view.ask': ['admin', 'editor', 'viewer'],
      'view.resources': ['admin', 'editor', 'viewer'],
      'view.export': ['admin', 'editor', 'viewer'],
      'node.edit': ['admin', 'editor'],
      'node.create': ['admin', 'editor'],
      'node.delete': ['admin', 'editor'],
      'resource.upload': ['admin', 'editor'],
      'project.create': ['admin', 'editor'],
      'project.delete': ['admin'],
      'audit.view': ['admin', 'editor'],
      'member.view': ['admin'],
      'member.manage': ['admin'],
      'data.reimport': ['admin'],
    };
    return (M[action] || []).includes(r);
  },
};

/* 调试/截图用：选中最先出现的主干节点并打开详情 */
window.__PG_SELECT_FIRST__ = function () {
  try {
    const it = (model.items || []).find(function (x) { return x.kind === 'commit'; });
    if (!it) return null;
    select(it.id);
    switchRight('detail');
    return it.id;
  } catch (e) { return null; }
};

/* 按权限隐藏左栏入口与编辑区 */
function applyPermissions() {
  if (!window.__PG_WEB__) return;
  const hide = (id, ok) => {
    const el = document.getElementById(id);
    if (el) el.style.display = ok ? '' : 'none';
  };
  hide('rail-members', PGPerm.can('member.view'));
  hide('rail-audit', PGPerm.can('audit.view'));
  hide('rail-new', PGPerm.can('project.create'));
  hide('rail-res', PGPerm.can('view.resources'));
}

window.addEventListener('DOMContentLoaded', () => {
  if (!window.__PG_WEB__) return;
  setTimeout(applyPermissions, 900);
  document.addEventListener('pg:me', applyPermissions);
});


/* ================= 键盘 ================= */
window.addEventListener('DOMContentLoaded', function () {
  if (!window.__PG_WEB__ || window.__PG_KEYS__) return;
  window.__PG_KEYS__ = true;
  window.addEventListener('keydown', function (e) {
    const tag = (e.target && e.target.tagName || '').toLowerCase();
    const typing = tag === 'input' || tag === 'textarea' || tag === 'select';
    if (e.key === 'Escape') {
      const p = document.getElementById('panel');
      if (p && !p.classList.contains('hidden')) {
        if (editorState.dirty && !window.confirm('这条还有未保存的修改，关闭就丢了。仍要关闭吗？')) return;
        editorState = { id: editorState.id, dirty: false };
        showPanel(false); selected = null; draw();
      }
      return;
    }
    if ((e.metaKey || e.ctrlKey) && (e.key === 's' || e.key === 'S')) {
      const btn = document.querySelector('#pg-e-save');
      if (btn) { e.preventDefault(); btn.click(); }
      return;
    }
    if (!typing && e.key === 'Enter' && selected) { switchRight('detail'); }
  });
});


/* ================= 设置：删除项目（管理员，Web） ================= */
window.addEventListener('DOMContentLoaded', function () {
  if (!window.__PG_WEB__) return;
  const box = document.querySelector('#set .box');
  if (!box || box.dataset.danger) return;
  box.dataset.danger = '1';
  const row = document.createElement('div');
  row.className = 'set-actions pg-danger';
  row.innerHTML = '<button class="btn ghost small" id="pg-del-project">删除当前项目（不可恢复）</button>';
  const rowEl = box.querySelector('.row');
  if (rowEl) box.insertBefore(row, rowEl);
  row.querySelector('#pg-del-project').onclick = async () => {
    if (!(window.PGPerm ? PGPerm.can('project.delete') : false)) return toast('只有管理员能删项目');
    const p = S.projects.find(function (x) { return x.id === curProject; });
    if (!p) return toast('没有选中的项目');
    if (!confirm('删除项目「' + p.name + '」及其全部条目？此操作不可恢复。')) return;
    const r = await window.api.deleteProject({ id: curProject });
    if (r && r.error) return toast(r.error);
    await refreshState();
    curProject = (S.projects[0] || {}).id || null;
    renderTabs(); rebuild();
    document.getElementById('set').classList.add('hidden');
    toast('已删除项目');
  };
});


/* ================= 全局搜索（输入框） ================= */
async function runSearch(q, scopeAll, onlyActive) {
  if (!q) return;
  lastSearchTerm = q;
  switchRight('detail');
  const title = document.getElementById('p-title');
  const meta = document.getElementById('p-meta');
  const body = document.getElementById('p-body');
  if (title) title.textContent = '搜索「' + q + '」';
  if (meta) meta.textContent = scopeAll ? '全部项目' : '当前项目';
  if (body) body.innerHTML = '<div class="loading">搜索中…</div>';

  let hits = [];
  try {
    const r = await window.api.search({ q: q, project: scopeAll ? '' : curProject, onlyActive: !!onlyActive });
    hits = (r && r.hits) || [];
  } catch (e) {
    hits = [];
  }

  const FIELD_CN = { title: '标题', summary: '简介', reason: '理由', excerpt: '原文' };
  const esc = (x) => esc2(x).replace(new RegExp(escapeReg(q), 'gi'), (m) => '<mark>' + m + '</mark>');

  if (body) body.innerHTML = '';
  const bar = document.createElement('div');
  bar.className = 'pg-row';
  bar.style.marginBottom = '6px';
  bar.innerHTML = '<label style="font-size:11.5px;color:#5B6673;display:flex;align-items:center;gap:6px">'
    + '<input type="checkbox" id="pg-s-all"' + (scopeAll ? ' checked' : '') + '> 搜索全部项目</label>'
    + '<label style="font-size:11.5px;color:#5B6673;display:flex;align-items:center;gap:6px;margin-left:10px">'
    + '<input type="checkbox" id="pg-s-active"' + (onlyActive ? ' checked' : '') + '> 只看有效</label>';
  if (body) body.appendChild(bar);
  const all = bar.querySelector('#pg-s-all');
  all.onchange = () => runSearch(q, all.checked, onlyActive);
  const act = bar.querySelector('#pg-s-active');
  act.onchange = () => runSearch(q, scopeAll, act.checked);

  if (!hits.length) {
    if (body) body.appendChild(div('summary', onlyActive ? '没有匹配。可以取消「只看有效」再试——命中的可能都是已放弃的结论。' : '没有匹配。换个词，或勾选"搜索全部项目"。'));
  } else if (body) {
    body.appendChild(h4(hits.length + ' 条结果'));
  }
  hits.forEach((h) => {
    const row = document.createElement('div');
    row.className = 'res-row search-hit';
    const badges = [];
    if (h.unread) badges.push('<span class="hit-badge unread">未读</span>');
    if (h.status === 'abandoned') badges.push('<span class="hit-badge dead">已放弃</span>');
    if (h.status === 'superseded') badges.push('<span class="hit-badge dead">已取代</span>');
    if (h.type) badges.push('<span class="hit-badge type">' + esc2(TYPE_NAME[h.type] || h.type) + '</span>');
    row.innerHTML = '<span class="res-name">' + esc(h.title || h.id) + '</span>'
      + '<span class="hit-badges">' + badges.join('') + '</span>'
      + '<span class="res-size">' + (FIELD_CN[h.field] || h.field) + '</span>';
    const sub = document.createElement('div');
    sub.className = 'search-snippet';
    const dupTitle = (h.field === 'title') && String(h.snippet || '').trim() === String(h.title || '').trim();
    const snippetText = dupTitle ? '标题命中' : esc(h.snippet || '');
    sub.innerHTML = snippetText + (scopeAll && h.projectName ? '<span class="search-proj">· ' + esc2(h.projectName) + '</span>' : '');
    const wrap = document.createElement('div');
    wrap.className = 'search-item';
    wrap.appendChild(row);
    wrap.appendChild(sub);
    wrap.onclick = () => { lastSearchTerm = q; if (typeof gotoNode === 'function') gotoNode(h.id); else select(h.id); };
    if (body) body.appendChild(wrap);
  });
  // 搜索完成后如果已经选着某条，重渲染一次让详情也高亮
  if (selected) { try { select(selected); } catch (e) {} }
  const panel = document.getElementById('panel');
  if (panel) panel.classList.remove('hidden');
}

window.__PG_SEARCH__ = runSearch;

function escapeReg(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

window.addEventListener('DOMContentLoaded', function () {
  if (!window.__PG_WEB__) return;
  const q = document.getElementById('rail-q');
  if (!q || q.dataset.ready) return;
  q.dataset.ready = '1';
  let timer = null;
  q.addEventListener('input', function () {
    if (timer) clearTimeout(timer);
    const v = q.value.trim();
    if (v.length < 2) return;
    timer = setTimeout(function () { runSearch(v); }, 350);
  });
  q.addEventListener('keydown', function (e) { if (e.key === 'Enter') runSearch(q.value.trim()); });
});


/* ================= 项目卡右键菜单 ================= */
window.addEventListener('DOMContentLoaded', function () {
  if (!window.__PG_WEB__) return;
  const tabs = document.getElementById('tabs');
  if (!tabs || tabs.dataset.ctx) return;
  tabs.dataset.ctx = '1';
  tabs.addEventListener('contextmenu', function (e) {
    const btn = e.target.closest('.tab');
    if (!btn) return;
    e.preventDefault();
    const p = S.projects.find(function (x) { return x.name === (btn.querySelector('.nm') || btn).textContent.trim(); });
    if (!p) return;
    showProjectMenu(e.clientX, e.clientY, p);
  });
});

function showProjectMenu(x, y, p) {
  document.querySelectorAll('.pg-menu').forEach(function (n) { n.remove(); });
  const m = document.createElement('div');
  m.className = 'pg-menu';
  m.style.left = x + 'px'; m.style.top = y + 'px';
  const perm = (action, fallback) => (typeof PGPerm !== 'undefined' ? PGPerm.can(action) : (fallback ? fallback() : false));
  const canWrite = perm('project.create', window.__PG_CAN_WRITE__);
  const canDel = perm('project.delete', window.__PG_IS_ADMIN__);
  m.innerHTML = '<div data-a="files">打开文件夹</div>' + '<div data-a="open">打开</div>'
    + (canWrite ? '<div data-a="rename">重命名</div>' : '')
    + (canDel ? '<div data-a="delete" class="danger">删除项目</div>' : '');
  document.body.appendChild(m);
  m.onclick = async function (e) {
    const a = e.target.dataset.a;
    m.remove();
    if (a === 'files') { setProject(p.id); setTimeout(function () { switchRight('files'); }, 120); }
    if (a === 'open') setProject(p.id);
    if (a === 'rename') {
      const name = (prompt('新的项目名：', p.name) || '').trim();
      if (!name || name === p.name) return;
      const r = await fetch('/api/projects/' + encodeURIComponent(p.id), {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin', body: JSON.stringify({ name }),
      }).then((x) => x.json());
      if (r.error) return toast(r.error);
      await refreshState(); renderTabs(); toast('已重命名');
    }
    if (a === 'delete') {
      if (!confirm('删除项目「' + p.name + '」及其全部条目？不可恢复。')) return;
      const r = await fetch('/api/projects/' + encodeURIComponent(p.id), { method: 'DELETE', credentials: 'same-origin' }).then((x) => x.json());
      if (r.error) return toast(r.error);
      await refreshState();
      curProject = (S.projects[0] || {}).id || null;
      renderTabs(); rebuild(true); toast('已删除');
    }
  };
  setTimeout(function () {
    document.addEventListener('click', function closeMenu() {
      m.remove();
      document.removeEventListener('click', closeMenu);
    }, { once: true });
  }, 0);
}


/* ================= 流式提问（SSE，只做传输） ================= */
async function askStream(payload, onEvent) {
  const r = await fetch('/api/ask-stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(payload || {}),
  });
  if (!r.ok || !r.body) {
    let msg = 'HTTP ' + r.status;
    try { const j = await r.json(); if (j && j.error) msg = j.error; } catch (e) {}
    throw new Error(msg);
  }
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let result = null;
  let streamError = null;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i).trim();
      buf = buf.slice(i + 2);
      if (!chunk.startsWith('data:')) continue;
      let ev;
      try { ev = JSON.parse(chunk.slice(5).trim()); } catch (e) { continue; }
      if (ev.type === 'done') { result = ev.result; continue; }
      if (ev.type === 'error') { streamError = ev; continue; }
      if (onEvent) { try { onEvent(ev); } catch (e) {} }
    }
  }
  if (streamError) {
    const err = new Error(streamError.error || '提问失败');
    err.status = streamError.status;
    err.code = streamError.code;
    throw err;
  }
  if (!result) throw new Error('没有拿到结果');
  return result;
}




/* ================= 回滚差异预览 ================= */
function showRollbackDialog(data, onConfirm) {
  const mask = document.createElement('div');
  mask.className = 'pg-mask';
  const box = document.createElement('div');
  box.className = 'pg-dlg';
  const rows = (data.diffs || []).map((d) =>
    '<tr><td class="f">' + esc2(d.label) + '</td>'
    + '<td class="now">' + esc2(d.now) + '</td>'
    + '<td class="to">' + esc2(d.target) + '</td></tr>').join('');
  box.innerHTML = ''
    + '<h3>回滚预览</h3>'
    + '<div class="pg-dlg-sub">' + esc2(data.title || '') + ' · 恢复到 ' + esc2(data.when || '') + ' 之前</div>'
    + (rows
      ? '<table class="pg-diff"><thead><tr><th>字段</th><th>现在</th><th>将恢复为</th></tr></thead><tbody>' + rows + '</tbody></table>'
      : '<div class="pg-dlg-sub">没有任何差异（内容已经和那时一致）。</div>')
    + '<div class="pg-dlg-actions"><button class="btn ghost small" data-a="cancel">取消</button>'
    + '<button class="btn primary small" data-a="ok"' + (rows ? '' : ' disabled') + '>确认回滚</button></div>';
  mask.appendChild(box);
  document.body.appendChild(mask);
  box.querySelector('[data-a="cancel"]').onclick = () => mask.remove();
  mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
  box.querySelector('[data-a="ok"]').onclick = async () => {
    const btn = box.querySelector('[data-a="ok"]');
    btn.disabled = true; btn.textContent = '回滚中…';
    await onConfirm();
    mask.remove();
  };
}


/* ================= 统一错误处理 ================= */
function toastAction(msg, label, fn, ms) {
  document.querySelectorAll('.tox.act').forEach(function (n) { n.remove(); });
  const t = document.createElement('div');
  t.className = 'tox act';
  const s = document.createElement('span');
  s.textContent = msg;
  t.appendChild(s);
  const b = document.createElement('button');
  b.textContent = label;
  b.onclick = function () { t.remove(); fn(); };
  t.appendChild(b);
  document.body.appendChild(t);
  setTimeout(function () { t.remove(); }, ms || 8000);
}

window.addEventListener('DOMContentLoaded', function () {
  if (!window.__PG_WEB__) return;
  document.addEventListener('pg:error', function (e) {
    const d = (e && e.detail) || {};
    const msg = d.error || '请求失败';
    if (d.status === 403) { toast('没有权限：' + msg); return; }
    if (d.status === 404) { toast(msg); return; }
    if (d.status === 409) { toast(msg); return; }
    if (d.status === 401) return;
    toastAction('网络或服务异常：' + msg, '重试', function () { refreshState(); });
  });
});


/* ================= 断线横幅 ================= */
function showOffline(msg) {
  let el = document.getElementById('pg-offline');
  if (!el) {
    el = document.createElement('div');
    el.id = 'pg-offline';
    el.className = 'pg-offline';
    el.innerHTML = '<span></span><button>重试</button>';
    el.querySelector('button').onclick = function () { refreshState().then(hideOffline).catch(function () {}); };
    const hostEl = document.querySelector('.stage') || document.body;
    hostEl.appendChild(el);
  }
  el.querySelector('span').textContent = '连不上服务器：' + (msg || '请检查服务是否在运行');
  el.style.display = 'flex';
}
function hideOffline() {
  const el = document.getElementById('pg-offline');
  if (el) el.style.display = 'none';
}

window.addEventListener('DOMContentLoaded', function () {
  if (!window.__PG_WEB__) return;
  document.addEventListener('pg:error', function (e) {
    const d = (e && e.detail) || {};
    if (d.status === 0) showOffline(d.error);
  });
  document.addEventListener('pg:ok', hideOffline);
});


/* ================= 压测钩子（仅 ?bench 使用） ================= */
window.__PG_BENCH__ = function (n, opts) {
  const total = Number(n) || 800;
  const nodes = [];
  const MAT = new Set(['document', 'data', 'code', 'doc']);
  let chain = [];
  for (let i = 0; i < total; i++) {
    const isMat = i % 7 === 3;
    const id = 'b' + i;
    const parent = chain.length ? chain[chain.length - 1] : null;
    const type = isMat ? ['doc', 'data', 'code'][i % 3] : ['decision', 'plan', 'retro', 'output'][i % 4];
    nodes.push({
      id, project: 'bench', type, title: '压测节点 ' + i + ' 的标题', summary: '简介文本 ' + i,
      content_at: '2026-' + String(1 + (i % 12)).padStart(2, '0') + '-' + String(1 + (i % 28)).padStart(2, '0'),
      status: i % 9 === 0 ? 'abandoned' : 'active', branch: 'main', parent,
      parents: parent ? [parent] : [], extra: { 理由: '理由 ' + i },
    });
    if (!isMat && i % 3 !== 2) chain.push(id);
    if (chain.length > 12) chain = chain.slice(-12);
  }
  const mainPath = nodes.filter((x) => !MAT.has(x.type)).map((x) => x.id);
  S = { projects: [{ id: 'bench', name: '压测项目' }], nodes, edges: [], types: [] };
  curProject = 'bench';
  const t0 = performance.now();
  rebuild();
  const tLayout = performance.now() - t0;

  const runs = (opts && opts.runs) || 12;
  const times = [];
  for (let i = 0; i < runs; i++) { draw(); times.push(window.__DRAW_MS__ || 0); }
  times.sort((x, y) => x - y);
  return {
    nodes: total,
    drawnCards: window.__DRAWN_CARDS__,
    layoutMs: +tLayout.toFixed(1),
    drawMedianMs: +times[Math.floor(times.length / 2)].toFixed(2),
    drawMaxMs: +times[times.length - 1].toFixed(2),
  };
};


/* 同步预演弹窗 */
function showSyncPlan(summary, lines, onConfirm) {
  const mask = document.createElement('div');
  mask.className = 'pg-mask';
  const box = document.createElement('div');
  box.className = 'pg-dlg';
  box.innerHTML = '<h3>导入前预演</h3><div class="pg-dlg-sub">' + esc2(summary) + '</div>'
    + '<div class="pg-sync-plan-list">' + (lines || []).map((l) => '<div class="pg-sync-row">' + esc2(l) + '</div>').join('') + '</div>'
    + '<div class="pg-dlg-actions"><button class="btn ghost small" data-a="cancel">取消</button>'
    + '<button class="btn primary small" data-a="ok">确认执行</button></div>';
  mask.appendChild(box);
  document.body.appendChild(mask);
  box.querySelector('[data-a="cancel"]').onclick = () => mask.remove();
  mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
  box.querySelector('[data-a="ok"]').onclick = async () => {
    const b = box.querySelector('[data-a="ok"]');
    b.disabled = true; b.textContent = '执行中…';
    await onConfirm();
    mask.remove();
  };
}


window.__PG_GOTO__ = null;
function gotoNode(id) {
  const n = S.nodes.find((x) => x.id === id);
  if (!n) return toast('找不到这条记录');
  if (n.project && n.project !== curProject) setProject(n.project);
  setTimeout(function () {
    try {
      select(id);
      if (typeof focusNode === 'function') focusNode(id);
      switchRight('detail');
    } catch (e) {}
  }, n.project !== curProject ? 200 : 0);
}

window.__PG_GOTO__ = gotoNode;

/* 同步回执：列出这次到底动了什么，点节点可跳过去 */
function showSyncReceipt(title, summary, rows) {
  const mask = document.createElement('div');
  mask.className = 'pg-mask';
  const box = document.createElement('div');
  box.className = 'pg-dlg';
  box.innerHTML = '<h3>' + esc2(title) + '</h3><div class="pg-dlg-sub">' + esc2(summary) + '</div>'
    + '<div class="pg-sync-plan-list"></div>'
    + '<div class="pg-dlg-actions"><button class="btn primary small" data-a="ok">知道了</button></div>';
  const list = box.querySelector('.pg-sync-plan-list');
  list.classList.add('pg-dlg-body');
  (rows || []).forEach((r) => {
    const el = document.createElement('div');
    el.className = 'pg-sync-row' + (r.nodeId ? ' add' : '');
    el.textContent = r.text;
    if (r.nodeId) {
      el.style.cursor = 'pointer';
      el.title = '点击在图上定位';
      el.onclick = () => {
        mask.remove();
        gotoNode(r.nodeId);
      };
    }
    list.appendChild(el);
  });
  mask.appendChild(box);
  document.body.appendChild(mask);
  box.querySelector('[data-a="ok"]').onclick = () => mask.remove();
  mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
}


/* 页面关闭/刷新：有未保存修改时让浏览器弹确认 */
window.addEventListener('beforeunload', function (e) {
  if (window.__PG_WEB__ && editorState && editorState.dirty) {
    e.preventDefault();
    e.returnValue = '';
    return '';
  }
});


/* 保存前的改动预览 */
function showDraftDiff(rows) {
  const mask = document.createElement('div');
  mask.className = 'pg-mask';
  const box = document.createElement('div');
  box.className = 'pg-dlg';
  if (!rows.length) {
    box.innerHTML = '<h3>没有改动</h3><div class="pg-dlg-sub">当前输入和已保存的内容一致。</div>'
      + '<div class="pg-dlg-actions"><button class="btn primary small" data-a="ok">知道了</button></div>';
  } else {
    box.innerHTML = '<h3>将要保存的改动</h3><div class="pg-dlg-sub">共 ' + rows.length + ' 处</div>'
      + '<table class="pg-diff"><thead><tr><th>字段</th><th>现在（已保存）</th><th>将改为</th></tr></thead><tbody>'
      + rows.map((r) => '<tr><td class="f">' + esc2(r.label) + '</td><td class="now">' + esc2(r.now) + '</td><td class="to">' + esc2(r.to) + '</td></tr>').join('')
      + '</tbody></table><div class="pg-dlg-actions"><button class="btn primary small" data-a="ok">知道了</button></div>';
  }
  mask.appendChild(box);
  document.body.appendChild(mask);
  box.querySelector('[data-a="ok"]').onclick = () => mask.remove();
  mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
}


/* ================= 最近改动（活动流） ================= */
const ACT_CN = {
  'skill.repair': '恢复 agent 上传',
  'node.auto_remove': '自动清理卡片',
  'admin.restore': '恢复备份',
  'user.fields': '账号标签',
  'user.name': '修改姓名',
  'config.registration': '注册开关',
  'project.git.restore': '恢复项目版本',
  'skill.upload': 'agent 上传',
  'file.drop_ai': '拖入文件',
  'file.link': '添加链接',
  'files.finalize_batch': '整理上传文件',
  'files.batch_card': '批量建卡',
  'files.repair_links': '修复文件关联',
  'admin.vacuum': '压缩数据库',
  'admin.restore.request': '请求恢复备份',
  'admin.backup': '手动备份',
  'config.public': '公开访问设置',
  'config.auto_backup_keep': '备份保留期',
  'config.auto_backup': '自动备份设置',
  'config.retention': '回收站设置',
  'config.model': '模型配置',
  'user.remove': '删除成员',
  'user.status': '修改状态',
  'user.role': '修改角色',
  'user.reject': '拒绝注册',
  'user.approve': '通过注册',
  'project.rename': '重命名项目',
  'project.delete': '删除项目',
  'project.create': '新建项目',
  undo: '撤销',
  'node.create': '新建卡片', 'node.update': '修改卡片', 'node.delete': '删除卡片',
  'file.upload': '上传文件', 'file.delete': '删除文件', 'file.restore': '恢复文件',
  'file.purge': '彻底删除文件', 'file.move': '移动文件', 'file.rename': '重命名文件',
  'pending.upload': '上传到待处理', 'pending.apply': '归档待处理', 'pending.delete': '删除待处理',
  'folder.create': '新建文件夹', 'folder.rename': '重命名文件夹', 'folder.delete': '删除文件夹',
  'project.update': '修改项目', 'account_field.create': '新增账号标签',
  'account_field.update': '修改账号标签', 'account_field.delete': '删除账号标签',
  'node.rollback': '回滚', 'resource.upload': '上传', 'resource.import': '导入文件',
  'ref.attach': '挂载文件', 'ref.detach': '清除引用', 'ref.batch': '批量挂载', 'project.create': '新建项目', 'project.rename': '重命名项目',
  'project.delete': '删除项目', 'sync.apply': '同步应用', 'login': '登录',
  'user.create': '新增成员', 'user.role': '改角色', 'user.delete': '删除成员',
  'user.approve': '批准成员', 'user.reject': '驳回申请', 'user.rename': '修改姓名',
  'admin.backup': '备份数据', 'admin.vacuum': '压缩数据库', 'admin.reimport': '导入桌面数据',
  'resource.import': '登记文件', 'message.send': '发送消息',
  'pending.upload': '上传待处理', 'pending.apply': '归档待处理', 'pending.delete': '删除待处理',
  'folder.create': '新建文件夹', 'folder.rename': '重命名文件夹', 'folder.delete': '删除文件夹',
  'project.update': '修改项目', 'account_field.create': '新增账号标签', 'account_field.update': '修改账号标签',
  'account_field.delete': '删除账号标签', 'node.restore': '恢复卡片',
};

async function renderRecent(scopeAll) {
  window.__PG_NO_TAB__ = true;
  try { clearRightTabs(); } catch (e) {}
  switchRight('detail');
  const title = document.getElementById('p-title');
  const meta = document.getElementById('p-meta');
  const body = document.getElementById('p-body');
  if (title) title.textContent = '最近改动';
  window.__PG_RECENT_ALL__ = !!scopeAll;
  if (meta) meta.textContent = (scopeAll ? '全部项目' : '当前项目') + ' · 卡片与文件的改动';
  if (body) body.innerHTML = '<div class="loading">加载中…</div>';

  const url = '/api/audit' + (scopeAll ? '' : '?project=' + encodeURIComponent(curProject || ''));
  const d = await fetch(url, { credentials: 'same-origin' }).then((x) => x.json()).catch(() => ({}));
  const me = (window.__PG_ME__ && window.__PG_ME__()) || {};
  const admin0 = !!(me.isRoot || me.role === 'admin');
  const NOISE = /^(login|logout|token\.|config\.|admin\.|user\.|project\.git)/;
  const UNDOABLE = new Set(['node.create', 'node.update', 'node.delete', 'file.upload', 'file.delete', 'ref.attach']);
  const items = (d.items || []).filter((x) => !NOISE.test(x.action));

  if (body) body.innerHTML = '';
  const bar = document.createElement('div');
  bar.className = 'pg-row';
  bar.style.marginBottom = '6px';
  bar.innerHTML = '<label style="font-size:11.5px;color:#5B6673;display:flex;align-items:center;gap:6px">'
    + '<input type="checkbox" id="pg-recent-all"' + (scopeAll ? ' checked' : '') + '> 看全部项目</label>'
    + '<span class="pg-tip" style="margin-left:8px">这是当前项目的改动；整库备份在「设置 → 存储与备份」</span>';
  if (body) body.appendChild(bar);
  bar.querySelector('#pg-recent-all').onchange = (e) => renderRecent(e.target.checked);

  if (!items.length) {
    if (body) body.appendChild(emptyState('还没有改动记录', '新建、修改文件或卡片后会出现'));
  } else {
    const nameOf = new Map((S.nodes || []).map((x) => [x.id, x.title]));
    items.forEach((it) => {
      const t = String(it.at || '').replace('T', ' ');
      let after = null;
      try { after = it.after_json ? JSON.parse(it.after_json) : null; } catch (e) {}
      let target = '';
      if (it.action === 'undo') {
        let uo = null;
        try { uo = it.after_json ? JSON.parse(it.after_json) : null; } catch (e) {}
        if (uo) target = String(uo.target || '') + (uo.original ? ('（撤销' + (ACT_CN[uo.original] || uo.original) + '）') : '');
      }
      if (!target && after && after.path) target = String(after.path);
      if (!target) target = nameOf.get(it.node_id) || auditTargetTitle(it) || '';
      if (!target) {
        let bf = null;
        try { bf = it.before_json ? JSON.parse(it.before_json) : null; } catch (e) {}
        if (bf) target = String(bf.path || bf.title || bf.name || '');
      }
      if (!target) target = '（已删除）';
      const mine = it.user_id && me.id && it.user_id === me.id;
      const canUndo = UNDOABLE.has(it.action) && (admin0 || mine);
      const row = document.createElement('div');
      row.className = 'recent-row';
      row.innerHTML = '<span class="recent-time">' + t.slice(5, 16) + '</span>'
        + '<span class="recent-act">' + esc2(ACT_CN[it.action] || it.action) + '</span>'
        + '<span class="recent-node">' + esc2(target) + '</span>'
        + '<span class="recent-who">' + esc2(it.user_name || '-') + (mine ? '（我）' : '') + '</span>'
        + (canUndo ? '<button class="btn ghost small recent-undo" data-undo="' + it.id + '">撤销</button>' : '');
      row.onclick = (e) => {
        if (e.target.closest('[data-undo]')) return;
        if (it.node_id) gotoNode(it.node_id);
      };
      const ub = row.querySelector('[data-undo]');
      if (ub) ub.onclick = async (e) => {
        e.stopPropagation();
        if (!confirm('撤销这次改动？')) return;
        const r = await fetch('/api/audit/' + encodeURIComponent(ub.dataset.undo) + '/undo', { method: 'POST', credentials: 'same-origin' }).then((x) => x.json());
        if (r.error) return toast(r.error);
        toast('已撤销');
        try { await window.__PG_REFRESH_CANVAS__ && window.__PG_REFRESH_CANVAS__(true); } catch (e2) {}
        renderRecent(scopeAll);
      };
      if (body) body.appendChild(row);
    });
    if (body) {
      const hint = div('pg-tip', '自己的改动可以撤销；管理员可以撤销任何人的改动。完整操作记录在左栏「操作记录」');
      hint.style.marginTop = '6px';
      body.appendChild(hint);
    }
  }
  const panel = document.getElementById('panel');
  if (panel) panel.classList.remove('hidden');
}


/* ================= 待归类（真实孤儿状态） ================= */
function inboxNone(text) {
  const d = document.createElement('div');
  d.className = 'ih-none';
  d.textContent = text;
  return d;
}

function inboxHead(label, n, kind) {
  const row = document.createElement('div');
  row.className = 'inbox-head inbox-' + (kind || 'info');
  row.innerHTML = '<i class="ih-dot"></i><span class="ih-t">' + esc2(label) + '</span>'
    + '<span class="ih-n">' + n + '</span>';
  return row;
}

async function renderInbox(panelBody, panelMeta) {
  const inPanel = !!panelBody;
  if (!inPanel) switchRight('detail');
  const title = document.getElementById('p-title');
  const meta = panelMeta || document.getElementById('p-meta');
  const body = panelBody || document.getElementById('p-body');
  if (title && !inPanel) title.textContent = '待归类';
  if (meta) meta.textContent = (inPanel ? '' : '没有出处 / 出处失效 / 没有简介');
  if (body) body.innerHTML = '<div class="loading">加载中…</div>';

  const d = await fetch('/api/inbox?project=' + encodeURIComponent(curProject || ''), { credentials: 'same-origin' })
    .then((x) => x.json()).catch(() => ({}));
  if (body) body.innerHTML = '';
  if (d.error) { if (body) body.appendChild(div('summary', d.error)); return; }

  const section = (label, list, render, emptyText, kind) => {
    if (body) body.appendChild(inboxHead(label, list.length, kind));
    if (!list.length) {
      if (body) body.appendChild(div('summary', emptyText || '没有这类记录。'));
      return;
    }
    list.forEach(render);
  };

  const rowOf = (x, extra) => {
    const row = document.createElement('div');
    row.className = 'res-row';
    row.style.cursor = 'pointer';
    row.innerHTML = '<span class="res-name">' + esc2(x.title || x.id) + '</span>'
      + '<span class="res-size">' + esc2(extra || '') + '</span>';
    row.onclick = () => gotoNode(x.id);
    if (body) body.appendChild(row);
  };

  if (body) body.appendChild(inboxHead('没有出处', (d.buckets.noSource || []).length, 'warn'));
  if (!(d.buckets.noSource || []).length) {
    if (body) body.appendChild(inboxNone('每条记录都有出处'));
  } else {
    (d.buckets.noSource || []).forEach((x) => {
      const row = document.createElement('div');
      row.className = 'res-row paste-row';
      const nameEl = document.createElement('span');
      nameEl.className = 'res-name';
      nameEl.style.cursor = 'pointer';
      nameEl.textContent = x.title || x.id;
      nameEl.title = '点击定位';
      nameEl.onclick = () => gotoNode(x.id);
      const paste = document.createElement('button');
      paste.className = 'btn ghost small';
      paste.textContent = '粘贴原文';
      paste.onclick = () => openPaste(row, x);
      row.appendChild(nameEl);
      row.appendChild(paste);
      if (body) body.appendChild(row);
    });
  }
  if (body) body.appendChild(inboxHead('出处失效', (d.buckets.brokenSource || []).length, 'danger'));
  if (!(d.buckets.brokenSource || []).length) {
    if (body) body.appendChild(inboxNone('没有失效的引用'));
  } else {
    (d.buckets.brokenSource || []).forEach((x) => {
      const row = document.createElement('div');
      row.className = 'res-row broken-row';
      row.innerHTML = '<span class="res-name" title="点击定位">' + esc2(x.title || x.id) + '</span>'
        + '<span class="res-size">丢 ' + x.lost + ' 个文件</span>';
      const nameEl = row.querySelector('.res-name');
      nameEl.style.cursor = 'pointer';
      nameEl.onclick = () => gotoNode(x.id);

      const re = document.createElement('button');
      re.className = 'btn ghost small';
      re.textContent = '重新上传';
      re.onclick = () => {
        const inp = document.createElement('input');
        inp.type = 'file';
        inp.onchange = async () => {
          const f = inp.files && inp.files[0];
          if (!f) return;
          if (f.size > 30 * 1024 * 1024) return toast('文件超过 30MB');
          const up = await window.api.upload(f.name, f);
          if (!up || up.error) return toast((up && up.error) || '上传失败');
          await window.api.resourceAttach({ projectId: curProject, nodeId: x.id, resourceId: up.resource.id, locator: { kind: 'whole' } });
          const det = await window.api.resourceDetach({ nodeId: x.id });
          toast('已换成新文件' + (det && det.removed ? '（清掉 ' + det.removed + ' 条旧引用）' : ''));
          await refreshState();
          renderInbox();
        };
        inp.click();
      };

      const del = document.createElement('button');
      del.className = 'btn ghost small';
      del.textContent = '清除引用';
      del.onclick = async () => {
        if (!confirm('清掉这条的失效引用？记录本身保留。')) return;
        const r = await window.api.resourceDetach({ nodeId: x.id });
        if (r && r.error) return toast(r.error);
        toast('已清除 ' + (r.removed || 0) + ' 条引用');
        await refreshState();
        renderInbox();
      };

      row.appendChild(re);
      row.appendChild(del);
      if (body) body.appendChild(row);
    });
  }
  if (body) body.appendChild(inboxHead('没有简介', (d.buckets.noSummary || []).length, 'info'));
  if (!(d.buckets.noSummary || []).length) {
    if (body) body.appendChild(inboxNone('每条都有简介'));
  } else {
    (d.buckets.noSummary || []).forEach((x) => {
      const row = document.createElement('div');
      row.className = 'res-row quick-row';
      const nameEl = document.createElement('span');
      nameEl.className = 'res-name';
      nameEl.style.cursor = 'pointer';
      nameEl.textContent = x.title || x.id;
      nameEl.title = '点击定位';
      nameEl.onclick = () => gotoNode(x.id);
      const inp = document.createElement('input');
      inp.className = 'pg-quick-sum';
      inp.placeholder = '补一句简介，回车保存';
      const save = async () => {
        const v = (inp.value || '').trim();
        if (!v) return;
        const node = S.nodes.find((n) => n.id === x.id);
        const r = await window.api.edit({ id: x.id, patch: { summary: v }, version: node ? node._version : undefined });
        if (r && r.error) return toast(r.error);
        toast('已补上简介');
        await refreshState();
        renderInbox();
      };
      inp.onkeydown = (e) => { if (e.key === 'Enter') save(); };
      const btn = document.createElement('button');
      btn.className = 'btn ghost small';
      btn.textContent = '保存';
      btn.onclick = save;
      row.appendChild(nameEl);
      row.appendChild(inp);
      row.appendChild(btn);
      if (body) body.appendChild(row);
    });
  }

  const badge = document.getElementById('inbox-n');
  if (badge) badge.textContent = d.counts && d.counts.total ? String(d.counts.total) : '';
  const panel = document.getElementById('panel');
  if (panel) panel.classList.remove('hidden');
}


/* 没有出处：就地粘贴一段原文，标为手工摘录 */
function openPaste(row, item) {
  const old = row.innerHTML;
  row.innerHTML = '';
  row.classList.add('stack');

  const ta = document.createElement('textarea');
  ta.className = 'pg-paste-area';
  ta.rows = 3;
  ta.placeholder = '把原文粘到这里（这段将作为这条的出处）';

  const file = document.createElement('input');
  file.className = 'pg-paste-file';
  file.placeholder = '来源说明，可留空（默认"手工摘录"）';

  const bar = document.createElement('div');
  bar.className = 'pg-row';
  const ok = document.createElement('button');
  ok.className = 'btn primary small';
  ok.textContent = '保存为出处';
  const cancel = document.createElement('button');
  cancel.className = 'btn ghost small';
  cancel.textContent = '取消';
  bar.appendChild(ok);
  bar.appendChild(cancel);

  row.appendChild(ta);
  row.appendChild(file);
  row.appendChild(bar);

  cancel.onclick = () => { row.innerHTML = old; row.classList.remove('stack'); };

  ok.onclick = async () => {
    const text = (ta.value || '').trim();
    if (!text) return toast('先把原文粘进来');
    const name = (file.value || '').trim() || '手工摘录';
    const node = S.nodes.find((n) => n.id === item.id);
    const source = {
      file: name,
      locator: { kind: 'text', start: 0, end: text.length },
      excerpt: text.slice(0, 400),
      manual: true,
    };
    const r = await window.api.edit({ id: item.id, patch: { source: source }, version: node ? node._version : undefined });
    if (r && r.error) return toast(r.error);
    toast('已记为出处（手工摘录）');
    await refreshState();
    renderInbox();
  };
}


/* 审计记录的字段级差异 */
function diffHtml(rows, action) {
  if (action === 'node.delete') {
    const t = (rows || []).find((x) => x.label === '标题');
    return '<div class="pg-diff2"><div class="dx del"><div class="dx-f">已删除</div>'
      + '<div class="dx-a">' + esc2(t ? t.before : '这条记录') + '</div>'
      + '<div class="pg-tip">删除操作可以用「回滚」恢复</div></div></div>';
  }
  if (!rows || !rows.length) return '<div class="pg-tip">这次改动没有可比对的字段差异</div>';
  return '<div class="pg-diff2">' + rows.map(function (x) {
    return '<div class="dx"><div class="dx-f">' + esc2(x.label) + '</div>'
      + '<div class="dx-b"><i>改前</i>' + esc2(x.before) + '</div>'
      + '<div class="dx-a"><i>改后</i>' + esc2(x.after) + '</div></div>';
  }).join('') + '</div>';
}

function diffAudit(it) {
  // 引用类动作：直接列文件名
  if (['ref.attach', 'ref.detach', 'ref.batch'].includes(it.action)) {
    const parse = (x) => { try { return x ? JSON.parse(x) : null; } catch (e) { return null; } };
    const b = parse(it.before_json), af = parse(it.after_json);
    const nameOf = (x) => (x && (x.name || x.resourceId)) || '（未知文件）';
    const short = (s) => String(s || '').slice(0, 10);
    if (it.action === 'ref.attach') {
      return [{ label: '挂载文件', before: '—', after: af ? (af.name || short(af.resourceId)) : '—' }];
    }
    if (it.action === 'ref.detach') {
      const list = Array.isArray(b) ? b : (b ? [b] : []);
      return [{ label: '清除引用', before: list.map(nameOf).join('、') || '—', after: '（已移除）' }];
    }
    const names = (af && af.names) || [];
    return [{ label: '批量挂载', before: '—', after: (af && af.count ? af.count + ' 个：' : '') + names.join('、') }];
  }

  const LABEL = { title: '标题', type: '类型', status: '状态', summary: '简介', parent: '父节点', extra: '字段' };
  let b = null, af = null;
  try { b = it.before_json ? JSON.parse(it.before_json) : null; } catch (e) {}
  try { af = it.after_json ? JSON.parse(it.after_json) : null; } catch (e) {}
  if (!b && !af) return [];
  const show = (v) => {
    if (v == null) return '（空）';
    if (typeof v === 'object') return JSON.stringify(v).slice(0, 80);
    return String(v).slice(0, 80) || '（空）';
  };
  const rows = [];
  Object.keys(LABEL).forEach((k) => {
    if (k === 'extra') return;
    const x = b ? b[k] : undefined, y = af ? af[k] : undefined;
    if (JSON.stringify(x) === JSON.stringify(y)) return;
    rows.push({ label: LABEL[k], before: show(x), after: show(y) });
  });
  // 出处（文件 / 区间 / 手工摘录）
  const sb = (b && b.source) || null, sa = (af && af.source) || null;
  const fmtLoc = (s) => {
    if (!s) return '无';
    const loc = s.locator || {};
    const at = loc.kind === 'pdf' ? ('第 ' + loc.page + ' 页')
      : (loc.start != null ? ('第 ' + loc.start + '–' + loc.end + ' 字') : '');
    return (s.file || '（无文件名）') + (at ? ' · ' + at : '') + (s.manual ? '（手工摘录）' : '');
  };
  if (JSON.stringify(sb) !== JSON.stringify(sa)) {
    rows.push({ label: '出处', before: fmtLoc(sb), after: fmtLoc(sa) });
  }

  const eb = (b && b.extra) || {}, ea = (af && af.extra) || {};
  const keys = new Set([].concat(Object.keys(eb), Object.keys(ea)));
  keys.forEach((k) => {
    if (JSON.stringify(eb[k]) === JSON.stringify(ea[k])) return;
    rows.push({ label: '字段·' + k, before: show(eb[k]), after: show(ea[k]) });
  });
  return rows;
}


/* 恢复预演：先看会丢什么、改什么 */
function showRestorePreview(pv, onConfirm) {
  const mask = document.createElement('div');
  mask.className = 'pg-mask';
  const box = document.createElement('div');
  box.className = 'pg-dlg';
  const c = pv.changes || {};
  const line = (k, n, cls) => '<div class="pg-sync-row ' + (cls || '') + '">' + k + '：<b>' + n + '</b></div>';
  box.innerHTML = '<h3>恢复预演</h3>'
    + '<div class="pg-dlg-sub">备份「' + esc2(pv.file) + '」· ' + esc2(String(pv.backup.updatedAt || '').replace('T', ' ').slice(0, 19))
    + ' · ' + pv.backup.projects + ' 个项目 / ' + pv.backup.nodes + ' 条记录 / ' + pv.backup.refs + ' 条引用</div>'
    + '<div class="pg-sync-list">'
    + line('会丢失（当前有、备份没有）', c.lost, c.lost ? 'chg' : '')
    + line('会找回（备份有、当前没有）', c.restoredOnly, c.restoredOnly ? 'add' : '')
    + line('会被改回旧版', c.changed, c.changed ? 'chg' : '')
    + '</div>'
    + '<div class="pg-dlg-sub" style="margin-top:8px">当前：' + pv.current.projects + ' 个项目 / ' + pv.current.nodes + ' 条记录</div>'
    + (c.lost ? '<div class="pg-tip err">恢复后，上面 ' + c.lost + ' 条记录会消失（会先另存当前库，可再恢复回来）</div>' : '')
    + '<div class="pg-dlg-actions"><button class="btn ghost small" data-a="cancel">取消</button>'
    + '<button class="btn primary small" data-a="ok">确认恢复（重启后生效）</button></div>';
  mask.appendChild(box);
  document.body.appendChild(mask);
  box.querySelector('[data-a="cancel"]').onclick = () => mask.remove();
  mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
  box.querySelector('[data-a="ok"]').onclick = async () => {
    const b = box.querySelector('[data-a="ok"]');
    b.disabled = true; b.textContent = '标记中…';
    await onConfirm();
    mask.remove();
  };
}


/* 打包范围选择：全部文件 / 仅已引用 */
function bundleModeDialog(onPick) {
  const mask = document.createElement('div');
  mask.className = 'pg-mask';
  const box = document.createElement('div');
  box.className = 'pg-dlg';
  box.innerHTML = '<h3>打包范围</h3>'
    + '<div class="pg-dlg-sub">已引用的文件一定包含；未引用的孤儿文件是否一起打包？</div>'
    + '<div class="pg-dlg-actions">'
    + '<button class="btn ghost small" data-a="cancel">取消</button>'
    + '<button class="btn ghost small" data-a="ref">仅已引用</button>'
    + '<button class="btn primary small" data-a="all">全部文件</button></div>';
  mask.appendChild(box);
  document.body.appendChild(mask);
  const close = () => mask.remove();
  box.querySelector('[data-a="cancel"]').onclick = close;
  mask.onclick = (e) => { if (e.target === mask) close(); };
  box.querySelector('[data-a="ref"]').onclick = () => { close(); onPick('referenced'); };
  box.querySelector('[data-a="all"]').onclick = () => { close(); onPick('all'); };
}


/* 提问空态里的示例问题：点一下直接问 */
window.addEventListener('DOMContentLoaded', function () {
  if (!window.__PG_WEB__) return;
  document.addEventListener('click', function (e) {
    const b = e.target.closest && e.target.closest('#ask-body .pg-ask-chips button');
    if (!b) return;
    const q = b.getAttribute('data-q') || b.textContent;
    const inp = document.getElementById('ask-input');
    if (!inp) return;
    const cur = inp.value.replace(/\s+$/, '');
    inp.value = cur ? (cur + ' ' + q + ' ') : (q + ' ');
    inp.focus();
    try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch (e) {}
    if (window.__PG_GROW_ASK__) window.__PG_GROW_ASK__();
  });
});


/* 备份文件名友好显示：manual-2026-12-02T09-06-56.db → 12-02 09:06 · 手动 */
function prettyBackupName(file) {
  const f = String(file);
  const daily = f.match(/^app-(\d{4})(\d{2})(\d{2})\.db$/);
  if (daily) return { stamp: daily[1] + '-' + daily[2] + '-' + daily[3], kind: '每日', full: f };
  const m = f.match(/(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})/);
  const stamp = m ? (m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5]) : String(file);
  let kind = '每日';
  if (String(file).startsWith('manual-')) kind = '手动';
  if (String(file).startsWith('app.db.before-restore-')) kind = '恢复前存档';
  if (/^app-\d{8}\.db$/.test(String(file))) kind = '每日';
  return { stamp, kind, full: String(file) };
}


/* 团队版设置：隐藏桌面版专有项，改成只读说明 */
function applyWebSettings() {
  if (!window.__PG_WEB__) return;
  const set = document.getElementById('set');
  if (!set || set.dataset.web) return;
  set.dataset.web = '1';

  // 桌面版专有：拉取模型、清空数据、重置演示、导出 PNG、保存
  [['set-models'], ['set-clear'], ['set-reset'], ['set-export'], ['set-delproj']].forEach(([id]) => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  });
  const save = document.querySelector('#set .row .btn.primary');
  if (save) { save.style.display = 'none'; }

  // 模型与 Key 只读：团队版由服务端配置
  ['set-base', 'set-model', 'set-key', 'set-vendor'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.setAttribute('readonly', 'readonly');
    if (el.tagName === 'SELECT') el.setAttribute('disabled', 'disabled');
  });
  const list = document.getElementById('set-model-list');
  if (list) list.style.pointerEvents = 'none';
  const errEl2 = document.getElementById('set-err');
  if (errEl2) { errEl2.textContent = ''; errEl2.style.display = 'none'; }

  const isAdmin = (window.__PG_CAPS__ || []).indexOf('*') >= 0
    || (window.__PG_CAPS__ || []).indexOf('config.model.edit') >= 0
    || (window.PGPerm ? PGPerm.can('config.model.edit') : false);

  if (!isAdmin) {
    // 普通成员：模型配置整块不展示
    ['set-vendor', 'set-base', 'set-model', 'set-key', 'set-model-list', 'set-models'].forEach((id) => {
      const el = document.getElementById(id);
      const row = el && el.closest ? el.closest('.set-row') : null;
      if (row) row.style.display = 'none';
      else if (el) el.style.display = 'none';
    });
    ['set-model-options'].forEach((id) => { const el = document.getElementById(id); if (el) el.style.display = 'none'; });
    document.querySelectorAll('#set .set-tip, #set .mlist').forEach((el) => { el.style.display = 'none'; });
    const skill = document.createElement('div');
    skill.className = 'set-tip';
    skill.style.color = '#8A97A5';
    skill.textContent = '模型与 API Key 由管理员统一配置，普通成员不可见也不可改。';
    const first = document.querySelector('#set .set-row');
    if (first && first.parentNode) first.parentNode.insertBefore(skill, first);
    return;
  }

  const tip = document.getElementById('set-tip');
  if (tip) {
    tip.textContent = '团队版的模型与 Key 由服务端统一配置（server/data/qa_config.json），这里仅作展示；'
      + '需要切换模型请到聊天窗口的「模型」下拉。';
    tip.style.color = '#8A97A5';
  }
}
window.addEventListener('DOMContentLoaded', function () { setTimeout(applyWebSettings, 500); });


/* 统一空状态：一行主文案 + 可选补充说明 */
function emptyState(title, sub) {
  const d = document.createElement('div');
  d.className = 'pg-empty';
  d.innerHTML = '<div class="pg-empty-t">' + esc2(title) + '</div>'
    + (sub ? '<div class="pg-empty-s">' + esc2(sub) + '</div>' : '');
  return d;
}
window.__PG_EMPTY__ = emptyState;

/* 卡片右键菜单：打开原文 / 在右栏查看 / 从这条新建 / 复制 */
function showNodeMenu(x, y, id) {
  document.querySelectorAll('.pg-menu').forEach(function (n) { n.remove(); });
  const n = (S.nodes || []).find(function (k) { return k.id === id; });
  if (!n) return;
  const m = document.createElement('div');
  m.className = 'pg-menu';
  m.style.left = x + 'px';
  m.style.top = y + 'px';
  const canWrite = window.PGPerm ? PGPerm.can('node.edit') : (window.__PG_CAN_WRITE__ ? window.__PG_CAN_WRITE__() : false);
  m.innerHTML = '<div data-a="detail">在右栏查看</div>'
    + '<div data-a="open">打开原文</div>'
    + '<div data-a="expand">展开上下游高亮</div>'
    + (canWrite ? '<div class="sep"></div><div data-a="child">从这条新建一条…</div>' : '')
    + '<div class="sep"></div>'
    + '<div data-a="copy">复制标题</div>'
    + '<div data-a="copyid">复制 ID</div>';
  document.body.appendChild(m);
  m.onclick = async function (e) {
    const a = e.target.dataset.a;
    if (!a) return;
    m.remove();
    if (a === 'detail') { select(id); switchRight('detail'); return; }
    if (a === 'open') {
      if (window.__PG_WEB__) { openNodeFiles(id); return; }
      const t = S.nodes.find(function (k) { return k.id === id; });
      openPreview(t);
      return;
    }
    if (a === 'expand') {
      const kids = S.nodes.filter(function (k) { return (k.parent === id || (k.parents || []).indexOf(id) >= 0); });
      toast(kids.length ? ('下游 ' + kids.length + ' 条：' + kids.map(function (k) { return k.title; }).slice(0, 3).join('、') + (kids.length > 3 ? ' 等' : '')) : '这条没有下游');
      return;
    }
    if (a === 'copy') { copyText(n.title || ''); return; }
    if (a === 'copyid') { copyText(n.id); return; }
    if (a === 'child') {
      const v = await pgDialog({
        title: '从这条新建一条',
        sub: '接在「' + (n.title || '') + '」后面',
        fields: [
          { key: 'title', label: '标题', placeholder: '这一步做了什么' },
          { key: 'type', label: '类型', type: 'select', value: n.type, options: [['decision', '决策'], ['plan', '方案'], ['retro', '复盘'], ['doc', '资料'], ['data', '数据'], ['code', '代码'], ['output', '产出']].map(([value, label]) => ({ value, label })) },
          { key: 'date', label: '日期', type: 'date', value: new Date().toISOString().slice(0, 10) },
          { key: 'summary', label: '简介', type: 'textarea', placeholder: '一句话说清这一步做了什么、为什么' },
        ],
        okText: '创建',
      });
      if (!v) return;
      const title = String(v.title || '').trim();
      if (!title) return toast('标题不能为空');
      const today = new Date().toISOString().slice(0, 10);
      const newId = 'n_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
      const r = await fetch('/api/nodes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ node: {
          id: newId, project: n.project, type: v.type || n.type, title: title, summary: String(v.summary || ''),
          content_at: v.date || today, status: 'active', branch: 'main', parents: [id], parent: id, extra: {},
        } }),
      }).then(function (x) { return x.json(); });
      if (r.error) return toast(r.error);
      await refreshState();
      rebuild(true);
      select(newId);
      toast('已新建：' + title);
    }
  };
}

function copyText(t) {
  const s = String(t || '');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(s).then(function () { toast('已复制'); }).catch(function () { toast('复制失败'); });
  } else {
    toast('浏览器不支持剪贴板');
  }
}

/* 调试用：从外部触发卡片右键菜单（截图/自动化验证） */
window.__PG_CTX__ = function (id) {
  if (!id) return false;
  showNodeMenu(Math.round(window.innerWidth / 2), 260, id);
  return true;
};

/* 仅用于界面检查：往对话区塞一组示例问答（不请求模型） */
window.__PG_DEMO_ASK__ = function () {
  const body = document.getElementById('ask-body');
  if (!body) return false;
  const empty = body.querySelector('.ask-empty');
  if (empty) empty.remove();
  const q = document.createElement('div');
  q.className = 'ask-q';
  q.textContent = '为什么放弃 PCB 这条路线？现在还有效吗？';
  body.appendChild(q);
  const a1 = document.createElement('div');
  a1.className = 'ask-a';
  a1.innerHTML = '这条路线<strong>已被放弃</strong>，原因是不想硬改 Console 的串口协议，改为让另一台设备读 NEO 的数据再做对外模拟。'
    + '放弃后仍然保留了「反编译 Console 拿识别规则」的成果，后续底座方案直接复用了这份按键映射。'
    + '<div class="ask-cites"><span class="cite">TourBox-协议抓取.md · 第 273–290 字</span>'
    + '<span class="cite">TourBox-Console逆向.md · 第 245–261 字</span></div>';
  body.appendChild(a1);
  body.scrollTop = body.scrollHeight;
  return true;
};

/* 仅用于界面检查：等待态 + 流式光标 */
window.__PG_WAIT_DEMO__ = function () {
  const body = document.getElementById('ask-body');
  if (!body) return false;
  const empty = body.querySelector('.ask-empty');
  if (empty) empty.remove();
  const w = document.createElement('div');
  w.className = 'ask-a wait';
  w.textContent = '正在查：检索正文 → 读条目（第 2 步）';
  body.appendChild(w);
  const live = document.createElement('div');
  live.className = 'ask-a live';
  live.innerHTML = '这条路线已被放弃，原因是不想硬改 Console 的串口协议，改为让另一台设备读<i id="pg-stream-caret" class="pg-stream-caret"></i>';
  body.appendChild(live);
  body.scrollTop = body.scrollHeight;
  return true;
};


/* 把模型/网络的报错整理成人能看懂的三段 */
function askErrorHtml(msg) {
  const raw = String(msg || '未知错误');
  let title = '出错了', hint = '';
  if (/402|Insufficient balance|余额/i.test(raw)) {
    title = '模型额度不足';
    hint = '当前 API Key 的余额或本期额度用完了，换一个 Key 或在设置里改用其它模型。';
  } else if (/401|Unauthorized|invalid.*key/i.test(raw)) {
    title = 'API Key 无效';
    hint = '服务端保存的 Key 被拒绝，请让管理员在 server/data/qa_config.json 里更新。';
  } else if (/429|rate.?limit|FreeUsageLimit/i.test(raw)) {
    title = '请求太频繁';
    hint = '等几十秒再问，或换一个模型。';
  } else if (/fetch|network|ECONN|timeout|ENOTFOUND/i.test(raw)) {
    title = '连不上模型服务';
    hint = '检查服务器能否访问外网，或确认接口地址是否正确。';
  } else if (/工具调用上限/.test(raw)) {
    title = '没能在限定步数内得出结论';
    hint = '把问题问得更具体一点，例如指定项目或条目名。';
  }
  return '<div class="ask-err-t">' + esc2(title) + '</div>'
    + (hint ? '<div class="ask-err-h">' + esc2(hint) + '</div>' : '')
    + '<div class="ask-err-raw">' + esc2(raw.slice(0, 400)) + '</div>';
}

window.__PG_ERR_DEMO__ = function () {
  const body = document.getElementById('ask-body');
  if (!body) return false;
  const empty = body.querySelector('.ask-empty');
  if (empty) empty.remove();
  const q = document.createElement('div');
  q.className = 'ask-q';
  q.textContent = '这个项目为什么选 ESP32-S3？';
  body.appendChild(q);
  const e = document.createElement('div');
  e.className = 'ask-a err';
  e.innerHTML = askErrorHtml('openai 402 Insufficient balance: your account has no remaining quota for this billing cycle');
  body.appendChild(e);
  body.scrollTop = body.scrollHeight;
  return true;
};


/* ---------- 服务端会话历史（唯一真源；前端不再存 localStorage / 内存历史） ---------- */
async function loadAiHistory(project) {
  if (!window.__PG_WEB__) return;
  const pid = project || curProject;
  if (!pid) return;
  const token = ++askState.token;
  try { if (askState.abort) askState.abort.abort(); } catch (e) {}
  const ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
  askState.abort = ctrl;
  askState.loading = true;
  askState.project = pid;
  try {
    const r = await fetch('/api/ai/history?project=' + encodeURIComponent(pid), {
      credentials: 'same-origin',
      signal: ctrl ? ctrl.signal : undefined,
    });
    const d = await r.json().catch(function () { return { error: '返回不是 JSON' }; });
    if (token !== askState.token || curProject !== pid) return; // 丢弃旧项目/旧 token 的响应
    if (!r.ok || d.error) { toast('对话历史加载失败：' + ((d && d.error) || ('HTTP ' + r.status))); return; }
    askState.sessionId = d.sessionId || null;
    askState.items = Array.isArray(d.items) ? d.items : [];
    askState.accounting = d.accounting || null;
    renderAiHistory();
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    if (token === askState.token) toast('对话历史加载失败：' + String((e && e.message) || e));
  } finally {
    if (token === askState.token) {
      askState.loading = false;
      if (askState.abort === ctrl) askState.abort = null;
    }
  }
}

function buildAskEmpty() {
  const d = document.createElement('div');
  d.className = 'ask-empty pg-ask-hero';
  const icon = document.createElement('div'); icon.className = 'pg-ask-icon'; icon.textContent = '✳';
  const title = document.createElement('div'); title.className = 'pg-ask-title'; title.textContent = '问这个项目的任意一件事';
  const sub = document.createElement('div'); sub.className = 'pg-ask-sub'; sub.textContent = '回答会带出处（文件名 + 第几字），可以点开核对';
  const chips = document.createElement('div'); chips.className = 'pg-ask-chips';
  ['为什么放弃这条路？', '现在主线走到哪一步了？', '有没有被否掉的尝试？'].forEach(function (q) {
    const b = document.createElement('button'); b.type = 'button'; b.setAttribute('data-q', q); b.textContent = q;
    chips.appendChild(b);
  });
  d.appendChild(icon); d.appendChild(title); d.appendChild(sub); d.appendChild(chips);
  return d;
}

function buildUserBubble(q, picked, structs) {
  const el = document.createElement('div');
  el.className = 'ask-q';
  const t = document.createElement('span'); t.className = 'ask-q-text'; t.textContent = String(q || '');
  el.appendChild(t);
  (picked || []).forEach(function (x) {
    const s = document.createElement('span'); s.className = 'ask-q-card'; s.textContent = '@' + (x.title || '卡片');
    el.appendChild(s);
  });
  (structs || []).forEach(function (x) {
    const s = document.createElement('span'); s.className = 'ask-q-card'; s.textContent = '@' + (x.title || '部分');
    el.appendChild(s);
  });
  return el;
}

function openCitation(c) {
  if (!c) return;
  try {
    if (c.fileId) { window.open('/api/files/' + encodeURIComponent(c.fileId) + '/raw', '_blank'); return; }
    if (c.id) {
      const n = (S.nodes || []).find(function (x) { return x.id === c.id; });
      if (n && (n.source || (n.resourceIds && n.resourceIds.length))) {
        window.open('/api/view?node=' + encodeURIComponent(c.id), '_blank');
        return;
      }
    }
    const p = String(c.path || c.file || '');
    if (p) { toast('出处文件：' + p, 2600); return; }
  } catch (e) {}
  toast('这条没有原文');
}

/* 用 textContent 重建一条会话消息（不再渲染 localStorage 里的 HTML） */
/* ================= AI 回答的轻量 Markdown 渲染（零依赖、纯 DOM、防 XSS） ================= */
function mdInline(container, text) {
  const src = String(text == null ? '' : text);
  const re = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\((https?:\/\/[^)\s]+)\))/g;
  let last = 0, m;
  while ((m = re.exec(src))) {
    if (m.index > last) container.appendChild(document.createTextNode(src.slice(last, m.index)));
    const tok = m[0];
    if (tok.slice(0, 2) === '**' && tok.slice(-2) === '**') {
      const b = document.createElement('strong'); b.textContent = tok.slice(2, -2); container.appendChild(b);
    } else if (tok.charAt(0) === '`' && tok.slice(-1) === '`') {
      const c = document.createElement('code'); c.textContent = tok.slice(1, -1); container.appendChild(c);
    } else if (tok.charAt(0) === '[') {
      const mm = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(tok);
      if (mm) {
        const link = document.createElement('a'); link.textContent = mm[1]; link.href = mm[2];
        link.target = '_blank'; link.rel = 'noopener noreferrer'; container.appendChild(link);
      } else container.appendChild(document.createTextNode(tok));
    } else {
      const em = document.createElement('em'); em.textContent = tok.slice(1, -1); container.appendChild(em);
    }
    last = m.index + tok.length;
  }
  if (last < src.length) container.appendChild(document.createTextNode(src.slice(last)));
}

function renderMarkdown(text) {
  const root = document.createElement('div');
  root.className = 'md-body';
  const lines = String(text == null ? '' : text).replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      const code = document.createElement('pre'); code.className = 'md-code';
      const codeText = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) { codeText.push(lines[i]); i++; }
      i++;
      code.textContent = codeText.join('\n');
      root.appendChild(code);
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      const el = document.createElement('h' + Math.min(4, h[1].length + 2));
      mdInline(el, h[2]);
      root.appendChild(el); i++; continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const q = document.createElement('blockquote');
      mdInline(q, line.replace(/^\s*>\s?/, ''));
      root.appendChild(q); i++; continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const ul = document.createElement('ul');
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const li = document.createElement('li');
        mdInline(li, lines[i].replace(/^\s*[-*+]\s+/, ''));
        ul.appendChild(li); i++;
      }
      root.appendChild(ul); continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const ol = document.createElement('ol');
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        const li = document.createElement('li');
        mdInline(li, lines[i].replace(/^\s*\d+[.)]\s+/, ''));
        ol.appendChild(li); i++;
      }
      root.appendChild(ol); continue;
    }
    if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const table = document.createElement('table'); table.className = 'md-table';
      const headRow = line.split('|').slice(1, -1);
      const thead = document.createElement('thead'); const trh = document.createElement('tr');
      headRow.forEach(function (c) { const th = document.createElement('th'); mdInline(th, c.trim()); trh.appendChild(th); });
      thead.appendChild(trh); table.appendChild(thead);
      const tbody = document.createElement('tbody'); i += 2;
      while (i < lines.length && /^\s*\|/.test(lines[i])) {
        const cells = lines[i].split('|').slice(1, -1);
        const tr = document.createElement('tr');
        cells.forEach(function (c) { const td = document.createElement('td'); mdInline(td, c.trim()); tr.appendChild(td); });
        tbody.appendChild(tr); i++;
      }
      table.appendChild(tbody); root.appendChild(table); continue;
    }
    if (!line.trim()) { i++; continue; }
    const p = document.createElement('p');
    mdInline(p, line);
    root.appendChild(p); i++;
  }
  return root;
}

function buildAskItem(item) {
  if (!item) return null;
  const kind = item.kind || 'message';
  if (kind === 'summary') {
    const box = document.createElement('div'); box.className = 'ask-summary';
    const rng = item.shadowedRange || {};
    const head = document.createElement('div'); head.className = 'ask-summary-head';
    head.textContent = '已压缩第 ' + (rng.from != null ? rng.from : '?') + '–' + (rng.to != null ? rng.to : '?') + ' 条，原始记录仍保留';
    box.appendChild(head);
    if (item.content) {
      const txt = document.createElement('div'); txt.className = 'ask-summary-body'; txt.textContent = item.content;
      box.appendChild(txt);
    }
    return box;
  }
  if (kind === 'error' || (item.role === 'assistant' && item.meta && item.meta.error)) {
    const box = document.createElement('div'); box.className = 'ask-a err';
    box.innerHTML = askErrorHtml(item.content || '模型调用失败');
    return box;
  }
  if (item.role === 'user') {
    const el = document.createElement('div'); el.className = 'ask-q';
    const t = document.createElement('span'); t.className = 'ask-q-text'; t.textContent = String(item.content || '');
    el.appendChild(t);
    let refs = Array.isArray(item.refs) ? item.refs : [];
    if (!refs.length && item.meta && Array.isArray(item.meta.refs)) refs = item.meta.refs;
    refs.forEach(function (r) {
      const s = document.createElement('span'); s.className = 'ask-q-card';
      s.textContent = '@' + (r.title || r.name || (r.path ? String(r.path).split('/').pop() : (r.kind === 'card' ? '卡片' : '引用')));
      if (r.inherited) s.title = '继承上一轮引用';
      el.appendChild(s);
    });
    return el;
  }
  const box = document.createElement('div'); box.className = 'ask-a';
  box.appendChild(renderMarkdown(item.content || ''));
  const citations = Array.isArray(item.citations) ? item.citations : [];
  if (citations.length) {
    const cites = document.createElement('div'); cites.className = 'ask-cites';
    const h = document.createElement('div'); h.className = 'h'; h.textContent = '引用'; cites.appendChild(h);
    citations.forEach(function (c) {
      const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'cite';
      const p = String(c.path || c.file || '');
      const nm = String(c.name || (p ? p.split('/').pop() : '文件'));
      const shortName = nm.length > 18 ? (nm.slice(0, 9) + '…' + nm.slice(-6)) : nm;
      const loc = c.locator && c.locator.kind === 'pdf'
        ? ('第 ' + c.locator.page + ' 页')
        : (c.start != null ? ('第 ' + c.start + '–' + c.end + ' 字') : '');
      btn.textContent = shortName + (loc ? ' · ' + loc : '');
      btn.title = p + (loc ? ' · ' + loc : '');
      btn.onclick = function () { openCitation(c); };
      cites.appendChild(btn);
    });
    box.appendChild(cites);
  }
  const meta = item.meta || {};
  const bits = [];
  if (meta.mode) bits.push(String(meta.mode));
  if (meta.accounting && meta.accounting.estimatedTokens) bits.push('上下文约 ' + meta.accounting.estimatedTokens + ' tokens');
  if (bits.length) {
    const m = document.createElement('div'); m.className = 'ask-meta'; m.textContent = bits.join(' · ');
    box.appendChild(m);
  }
  return box;
}

function renderAiHistory() {
  const body = $('#ask-body');
  if (!body) return;
  body.innerHTML = '';
  if (!askState.items.length) { body.appendChild(buildAskEmpty()); return; }
  askState.items.forEach(function (it) {
    const el = buildAskItem(it);
    if (el) body.appendChild(el);
  });
  body.scrollTop = body.scrollHeight;
}

/* 完成后只根据 primaryRef 调 __PG_AI_LOCATE__（file/folder）；card 用现有跳转 */
function locateByPrimaryRef(primaryRef) {
  try {
    if (!primaryRef) return;
    if ((primaryRef.kind === 'file' || primaryRef.kind === 'folder') && primaryRef.id && typeof window.__PG_AI_LOCATE__ === 'function') {
      window.__PG_AI_LOCATE__(primaryRef.kind, primaryRef.id);
      return;
    }
    if (primaryRef.kind === 'card' && primaryRef.id) {
      const n = (S.nodes || []).find(function (x) { return x.id === primaryRef.id; });
      if (n) { if (typeof select === 'function') select(primaryRef.id); if (typeof switchRight === 'function') switchRight('detail'); }
    }
  } catch (e) {}
}

/* 手动压缩早期对话：服务端同一会话队列里执行，返回最新表面 */
async function compactAiHistory() {
  if (!window.__PG_WEB__ || !curProject) return;
  const btn = $('#ask-compact');
  if (btn) { btn.disabled = true; btn.textContent = '压缩中…'; }
  try {
    const r = await fetch('/api/ai/compact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ project: curProject, model: ((document.getElementById('composer-model') || {}).value || '') }),
    }).then(function (x) { return x.json(); });
    if (r.error) { toast('压缩失败：' + r.error); return; }
    if (!r.compacted) { toast(r.reason || '没有可压缩的早期对话'); return; }
    toast('已压缩第 ' + r.from + '–' + r.to + ' 条，原始记录仍保留', 2800);
    if (Array.isArray(r.items)) {
      askState.sessionId = r.sessionId || askState.sessionId;
      askState.items = r.items;
      askState.accounting = r.accounting || null;
      renderAiHistory();
    } else if (window.__PG_WEB__) {
      loadAiHistory(curProject);
    }
  } catch (e) {
    toast('压缩失败：' + String((e && e.message) || e));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '压缩早期对话'; }
  }
}

window.__PG_RESTORE_CHAT__ = function (pid) { loadAiHistory(pid || curProject); return true; };

window.__PG_CUR_PROJECT__ = function () { return curProject; };

/* 让早期写的 window.PGPerm 判断也能拿到真实能力表 */
try { window.PGPerm = PGPerm; } catch (e) {}

/* 搜索框：Esc 清空并回到默认 */
document.addEventListener('keydown', function (e) {
  if (e.key !== 'Escape') return;
  const q = document.getElementById('q');
  if (!q || document.activeElement !== q) return;
  if (!q.value) return;
  q.value = '';
  q.dispatchEvent(new Event('input', { bubbles: true }));
  if (typeof toast === 'function') toast('已清空搜索');
});

/* 有未保存修改时，关闭/刷新页面前提醒 */
window.__PG_UNLOAD_GUARD__ = true;
window.addEventListener('beforeunload', function (e) {
  if (!window.__PG_WEB__) return undefined;
  try {
    if (typeof editorState !== 'undefined' && editorState && editorState.dirty) {
      e.preventDefault();
      e.returnValue = '这条还有未保存的修改';
      return e.returnValue;
    }
  } catch (err) {}
  return undefined;
});

/* 窄屏：右栏抽屉开关 */
window.addEventListener('DOMContentLoaded', function () {
  if (!window.__PG_WEB__) return;
  const btn = document.createElement('button');
  btn.id = 'pg-sheet-btn';
  btn.type = 'button';
  btn.textContent = '对话 / 详情';
  document.body.appendChild(btn);
  const mask = document.createElement('div');
  mask.id = 'pg-sheet-mask';
  document.body.appendChild(mask);
  const closeBtn = document.createElement('button');
  closeBtn.id = 'pg-sheet-close';
  closeBtn.type = 'button';
  closeBtn.title = '收起';
  closeBtn.textContent = '×';
  const rightEl = document.getElementById('right');
  if (rightEl) rightEl.appendChild(closeBtn);
  const close = () => { document.body.classList.remove('pg-sheet'); btn.textContent = '对话 / 详情'; };
  closeBtn.onclick = close;
  mask.onclick = close;
  const sync = () => { btn.textContent = document.body.classList.contains('pg-sheet') ? '收起' : '对话 / 详情'; };
  btn.onclick = function () { document.body.classList.toggle('pg-sheet'); sync(); };
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && document.body.classList.contains('pg-sheet')) close();
  });
});

/* 窄屏：左栏收起/展开（记住选择） */
window.addEventListener('DOMContentLoaded', function () {
  if (!window.__PG_WEB__) return;
  const KEY = 'pg.rail.off';
  if (localStorage.getItem(KEY) === '1') document.body.classList.add('pg-rail-off');
  const btn = document.createElement('button');
  btn.id = 'pg-rail-btn';
  btn.type = 'button';
  btn.textContent = '项目列表';
  document.body.appendChild(btn);
  const sync = () => {
    const off = document.body.classList.contains('pg-rail-off');
    btn.textContent = '项目列表';
    try { localStorage.setItem(KEY, off ? '1' : '0'); } catch (e) {}
  };
  btn.onclick = function () { document.body.classList.remove('pg-rail-off'); sync(); };
  sync();
});

/* 窄屏：选中卡片时自动把右栏抽屉拉出来 */
function openSheet() {
  if (!window.__PG_WEB__) return;
  if (!window.matchMedia('(max-width: 900px)').matches) return;
  document.body.classList.add('pg-sheet');
  const btn = document.getElementById('pg-sheet-btn');
  if (btn) btn.textContent = '收起';
}
function closeSheet() {
  document.body.classList.remove('pg-sheet');
  const btn = document.getElementById('pg-sheet-btn');
  if (btn) btn.textContent = '对话 / 详情';
}

/* 导出菜单：Markdown / JSON / 打包（含文件） */
function showExportMenu(anchor) {
  document.querySelectorAll('.pg-menu').forEach(function (n) { n.remove(); });
  const r = anchor.getBoundingClientRect();
  const m = document.createElement('div');
  m.className = 'pg-menu';
  m.style.left = (r.right + 8) + 'px';
  m.style.top = Math.min(r.top, window.innerHeight - 140) + 'px';
  m.innerHTML = '<div data-a="md">Markdown（给人读）</div>'
    + '<div data-a="json">JSON（给程序读）</div>'
    + '<div class="sep"></div>'
    + '<div data-a="zip">打包 zip（含原文文件）</div>'
    + '<div data-a="zipref">打包 zip（只含已引用文件）</div>';
  document.body.appendChild(m);
  m.onclick = function (e) {
    const a = e.target.dataset.a;
    if (!a) return;
    m.remove();
    if (a === 'md') window.open('/api/export/' + encodeURIComponent(curProject) + '?download=1', '_blank');
    if (a === 'json') window.open('/api/export/' + encodeURIComponent(curProject) + '?format=json&download=1', '_blank');
    if (a === 'zip') bundleExport('all');
    if (a === 'zipref') bundleExport('referenced');
  };
}


/* 左栏徽标：待归类条数、资源孤儿数 */
async function refreshRailBadges() {
  if (!window.__PG_WEB__ || !curProject) return;
  try {
    const [ib, cov] = await Promise.all([
      fetch('/api/inbox?project=' + encodeURIComponent(curProject), { credentials: 'same-origin' }).then((r) => r.json()).catch(() => null),
      fetch('/api/coverage?project=' + encodeURIComponent(curProject), { credentials: 'same-origin' }).then((r) => r.json()).catch(() => null),
    ]);
    const ibEl = document.getElementById('inbox-n');
    if (ibEl && ib) {
      const t = (ib.counts && ib.counts.total) || 0;
      ibEl.textContent = t ? String(t) : '';
      ibEl.title = t ? (t + ' 条待处理') : '';
    }
    const resEl = document.getElementById('res-n');
    if (resEl && cov) {
      const o = cov.orphan || 0;
      resEl.textContent = o ? String(o) : '';
      resEl.title = o ? (o + ' 个文件还没被引用') : '';
    }
  } catch (e) {}
}
window.__PG_RAIL_BADGES__ = refreshRailBadges;

/* boot-badges：启动后刷新左栏徽标 */
window.addEventListener('DOMContentLoaded', function () {
  setTimeout(function () { if (window.__PG_RAIL_BADGES__) window.__PG_RAIL_BADGES__(); if (window.__PG_RECENT_BADGE__) window.__PG_RECENT_BADGE__(); }, 900);
});


/* 最近改动：显示"上次查看之后"的新增条数 */
function recentSeenKey(pid) { return 'pg.recent.seen.' + (pid || 'none'); }
async function refreshRecentBadge() {
  if (!window.__PG_WEB__ || !curProject) return;
  const el = document.getElementById('recent-n');
  if (!el) return;
  let raw = null;
  try { raw = localStorage.getItem(recentSeenKey(curProject)); } catch (e) {}
  if (raw == null) {
    // 第一次访问：以"现在"为基线，不把历史改动全标成新的
    try { localStorage.setItem(recentSeenKey(curProject), String(Date.now())); } catch (e) {}
    el.textContent = '';
    el.title = '';
    return;
  }
  const seen = Number(raw || 0);
  try {
    const d = await fetch('/api/audit?project=' + encodeURIComponent(curProject), { credentials: 'same-origin' }).then((r) => r.json());
    const items = d.items || [];
    const fresh = items.filter((x) => Date.parse(x.at || 0) > seen).length;
    el.textContent = fresh ? String(fresh) : '';
    el.title = fresh ? (fresh + ' 条新改动') : '';
  } catch (e) {}
}
window.__PG_RECENT_BADGE__ = refreshRecentBadge;
function markRecentSeen(pid) {
  try { localStorage.setItem(recentSeenKey(pid), String(Date.now())); } catch (e) {}
  const el = document.getElementById('recent-n');
  if (el) { el.textContent = ''; el.title = ''; }
}

window.__PG_SETZOOM__ = function (k) {
  try { userMovedCam = true; } catch (e) {}
  cam.k = Math.max(0.2, Math.min(2, Number(k) || 1));
  draw();
  return cam.k;
};

/* 调试：进入简化视图并选中一条，用于检查低缩放的悬停/选中反馈 */
window.__PG_LOD_DEMO__ = function (k) {
  let applied = -1;
  const apply = function () {
    try {
      const n = (S.nodes || []).find(function (x) { return x.project === curProject && x.status !== 'deleted'; });
      if (n) { selected = n.id; hovered = n.id; }
      userMovedCam = true;
      cam.k = Number(k) || 0.45;
      const b = bounds();
      cam.x = (W / 2) - ((b.x0 + b.x1) / 2) * cam.k;
      cam.y = (H / 2) - ((b.y0 + b.y1) / 2) * cam.k;
      draw();
      applied = cam.k;
    } catch (e) {}
  };
  apply();
  // 面板展开/窗口重排可能会重新 fit，这里连推几次确保稳定
  let n = 0;
  const t = setInterval(function () { apply(); if (++n >= 6) clearInterval(t); }, 300);
  return applied;
};

/* ================= 项目文件（服务端统一管理） ================= */
const filesState = { dir: '', trash: false, sort: 'name', desc: false, sel: new Set(), anchor: null };

function fsize(n) {
  const b = Number(n || 0);
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  if (b < 1024 * 1024 * 1024) return (b / 1048576).toFixed(1) + ' MB';
  return (b / 1073741824).toFixed(2) + ' GB';
}

function fdate(t) {
  if (!t) return '';
  const d = new Date(t);
  return (d.getMonth() + 1) + '-' + String(d.getDate()).padStart(2, '0') + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function fjoin(dir, name) { return dir ? dir + '/' + name : name; }

async function renderFiles() {
  document.querySelectorAll('body > .fb-more-menu').forEach((x) => x.remove());
  const title = document.getElementById('files-title');
  const meta = document.getElementById('files-meta');
  const body = document.getElementById('files-body');
  if (!body) return;
  if (!curProject) { body.innerHTML = ''; body.appendChild(emptyState('先选一个项目', '')); return; }

  const proj = (S.projects || []).find((p) => p.id === curProject);
  if (title) title.textContent = (proj ? proj.name : '项目') + ' · 文件';
  body.innerHTML = '';
  body.appendChild(div('pg-tip', '加载中…'));

  if (filesState.trash) return renderTrash(body, meta);

  const q = '/api/files/list?project=' + encodeURIComponent(curProject) + '&dir=' + encodeURIComponent(filesState.dir);
  const d = await fetch(q, { credentials: 'same-origin' }).then((r) => r.json()).catch(() => ({}));
  body.innerHTML = '';
  if (d.error) { body.appendChild(div('pg-tip err', d.error)); return; }
  if (meta) {
    const dirFiles = (d.files || []).length;
    const dirCount = (d.dirs || []).length;
    const totalFiles = (proj && proj.files != null) ? proj.files : dirFiles;
    meta.textContent = '项目共 ' + totalFiles + ' 个文件 · 当前目录 ' + dirFiles + ' 个文件' + (dirCount ? (' · ' + dirCount + ' 个文件夹') : '') + ' · 磁盘剩余 ' + fsize(d.disk);
  }

  // 面包屑
  const crumb = document.createElement('div');
  crumb.className = 'fb-crumb';
  const rootBtn = document.createElement('b');
  rootBtn.textContent = '全部文件';
  rootBtn.onclick = () => { filesState.dir = ''; renderFiles(); };
  crumb.appendChild(rootBtn);
  const segs = filesState.dir ? filesState.dir.split('/') : [];
  segs.forEach((s, i) => {
    const sep = document.createElement('span'); sep.textContent = '›'; crumb.appendChild(sep);
    const b = document.createElement('b');
    b.textContent = s;
    b.onclick = () => { filesState.dir = segs.slice(0, i + 1).join('/'); renderFiles(); };
    crumb.appendChild(b);
  });
  body.appendChild(crumb);

  // 工具条
  const bar = document.createElement('div');
  bar.className = 'fb-bar';
  const up = document.createElement('button');
  up.className = 'btn primary small';
  up.textContent = '上传文件…';
  up.onclick = fileUploadHere;
  const nf = document.createElement('button');
  nf.className = 'btn ghost small';
  nf.textContent = '新建文件夹';
  nf.onclick = async () => {
    const fv = await pgDialog({ title: '新建文件夹', sub: '可以带 / 建多级目录', fields: [{ key: 'n', label: '文件夹名', placeholder: '例如：资料/2026' }], okText: '创建' });
    if (!fv) return;
    const name = String(fv.n || '').trim();
    if (!name) return;
    const r = await fetch('/api/folders', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ project: curProject, path: fjoin(filesState.dir, name) }),
    }).then((x) => x.json());
    if (r.error) return toast(r.error);
    toast('已新建文件夹');
    renderFiles();
  };
  const sortSel = document.createElement('select');
  sortSel.className = 'pg-mini fb-sort';
  [['name', '名称'], ['size', '大小'], ['time', '修改时间']].forEach(([v, l]) => {
    const o = document.createElement('option'); o.value = v; o.textContent = l;
    if (filesState.sort === v) o.selected = true;
    sortSel.appendChild(o);
  });
  sortSel.onchange = () => { filesState.sort = sortSel.value; renderFiles(); };
  const sortDir = document.createElement('button');
  sortDir.className = 'btn ghost small fb-sortdir';
  sortDir.textContent = filesState.desc ? '↓' : '↑';
  sortDir.title = filesState.desc ? '降序' : '升序';
  sortDir.onclick = () => { filesState.desc = !filesState.desc; renderFiles(); };
  const moreBtn = document.createElement('button');
  moreBtn.className = 'btn ghost small fb-more-btn';
  moreBtn.textContent = '⋯ 更多';
  const moreWrap = document.createElement('span');
  moreWrap.className = 'fb-more';
  moreWrap.appendChild(moreBtn);
  bar.appendChild(moreWrap);
  const moreMenu = document.createElement('div');
  moreMenu.className = 'fb-more-menu';
  moreMenu.appendChild(sortSel);
  moreMenu.appendChild(sortDir);
  const closeMore = () => { moreMenu.classList.remove('open'); };
  moreBtn.onclick = (e) => {
    e.stopPropagation();
    const was = moreMenu.classList.contains('open');
    closeMore();
    if (was) return;
    document.body.appendChild(moreMenu);
    const r = moreBtn.getBoundingClientRect();
    moreMenu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 150)) + 'px';
    moreMenu.style.top = (r.bottom + 4) + 'px';
    moreMenu.classList.add('open');
    setTimeout(() => document.addEventListener('click', closeMore, { once: true }), 0);
  };
  window.addEventListener('resize', closeMore);
  moreMenu.addEventListener('click', (e) => e.stopPropagation());

  // 回收站已挪到「设置 → 回收站」
  const lk = document.createElement('button');
  lk.className = 'btn ghost small';
  lk.textContent = '添加链接';
  lk.onclick = async () => {
    const v = await pgDialog({
      title: '添加链接',
      sub: 'GitHub 仓库、群公告、在线文档都可以；会自动生成一张卡片并关联',
      fields: [
        { key: 'name', label: '名称', placeholder: '例如：GitHub 仓库 / 群里那条决策' },
        { key: 'url', label: '链接', placeholder: 'https://' },
        { key: 'title', label: '卡片标题', placeholder: '可选，默认用名称' },
      ],
      okText: '添加',
    });
    if (!v) return;
    const r = await fetch('/api/files/link', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ project: curProject, name: String(v.name || '').trim(), url: String(v.url || '').trim(), title: String(v.title || '').trim() }),
    }).then((x) => x.json());
    if (r.error) return toast(r.error);
    toast('已添加链接并生成卡片');
    renderFiles();
  };
  const vh = document.createElement('button');
  vh.className = 'btn ghost small';
  vh.textContent = '版本历史';
  vh.onclick = () => showProjectHistory();
  bar.appendChild(up); bar.appendChild(nf); bar.appendChild(lk);
  moreMenu.appendChild(vh);
  body.appendChild(bar);

  const dirsSorted = (d.dirs || []).slice().sort((p, q) => (filesState.desc ? -1 : 1) * p.name.localeCompare(q.name, 'zh'));
  const filesSorted = (d.files || []).slice().sort((p, q) => {
    const k = filesState.sort;
    let r = 0;
    if (k === 'size') r = (Number(p.size) || 0) - (Number(q.size) || 0);
    else if (k === 'time') r = String(p.updatedAt || p.createdAt || '').localeCompare(String(q.updatedAt || q.createdAt || ''));
    else r = String(p.name).localeCompare(String(q.name), 'zh');
    return filesState.desc ? -r : r;
  });

  // 上级目录（单独一行，和文件行同尺寸）
  if (filesState.dir) {
    const up = document.createElement('div');
    up.className = 'fb-row fb-up';
    up.innerHTML = '<span class="fb-ico">↥</span><span class="fb-main"><span class="fb-name">..</span>'
      + '<span class="fb-meta">返回上级</span></span>';
    up.onclick = () => {
      const segs = filesState.dir.split('/');
      segs.pop();
      filesState.dir = segs.join('/');
      renderFiles();
    };
    body.appendChild(up);
  }

  // 面板窄的时候，元信息换到第二行，不再把文件名挤成省略号
  const narrow = (body.clientWidth || 420) < 400;
  const tagNarrow = (el) => { if (narrow) el.classList.add('narrow'); return el; };

  // 目录
  dirsSorted.forEach((dir) => {
    const row = document.createElement('div');
    row.className = 'fb-row fb-dir';
    tagNarrow(row);
    row.dataset.dir = dir.path;
    row.innerHTML = '<span class="fb-ico">📁</span><span class="fb-main"><span class="fb-name">' + esc2(dir.name) + '</span></span>';
    row.oncontextmenu = (e) => { e.preventDefault(); showDirMenu(e.clientX, e.clientY, dir); };
    row.onclick = () => { filesState.dir = dir.path; renderFiles(); };
    let hoverTimer = null;
    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (hoverTimer) return;
      row.classList.add('drop-hot');
      hoverTimer = setTimeout(() => {
        filesState.dir = dir.path;
        renderFiles();
      }, 1200);
    });
    row.addEventListener('dragleave', () => {
      if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
      row.classList.remove('drop-hot');
    });
    row.addEventListener('drop', async (e) => {
      const txt = String((e.dataTransfer && e.dataTransfer.getData('text/plain')) || '');
      if (txt.indexOf('pgfile:') !== 0 && txt.indexOf('pgfiles:') !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
      row.classList.remove('drop-hot');
      const paths = [];
      if (txt.indexOf('pgfile:') === 0) {
        const parts = txt.split(':'); const fid = parts[1] || ''; const p = parts.slice(2).join(':');
        const base = p.indexOf('/') >= 0 ? p.slice(p.lastIndexOf('/') + 1) : p;
        paths.push({ id: fid, to: (dir.path ? dir.path + '/' : '') + base });
      } else {
        txt.slice('pgfiles:'.length).split(';;').forEach(function (x) {
          const i = x.indexOf('|'); if (i < 0) return;
          const fid = x.slice(0, i); const p = x.slice(i + 1);
          const base = p.indexOf('/') >= 0 ? p.slice(p.lastIndexOf('/') + 1) : p;
          paths.push({ id: fid, to: (dir.path ? dir.path + '/' : '') + base });
        });
      }
      let ok = 0;
      for (const it of paths) {
        const r2 = await fetch('/api/files/' + encodeURIComponent(it.id), {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin', body: JSON.stringify({ path: it.to }),
        }).then((x) => x.json()).catch(() => ({}));
        if (!r2.error) ok++;
      }
      toast('已移动 ' + ok + ' 个文件到「' + dir.name + '」');
      renderFiles();
      try { if (window.renderFolderTree) renderFolderTree(true); } catch (e2) {}
    });
    body.appendChild(row);
  });

  // 文件
  filesSorted.forEach((f) => {
    const row = document.createElement('div');
    row.className = 'fb-row fb-file';
    if (f.kind === 'link') row.classList.add('fb-link');
    tagNarrow(row);
    const ext = String(f.ext || '').toLowerCase();
    const isImg = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].includes(ext) || /^image\//.test(f.mime || '');
    let icon = '📄';
    if (f.kind === 'link') icon = '🔗';
    else if (isImg) icon = '<img class="fb-thumb" src="/api/files/' + encodeURIComponent(f.id) + '/raw" alt="">';
    else if (ext === 'pdf') icon = '📕';
    else if (['doc', 'docx'].includes(ext)) icon = '📘';
    else if (['xls', 'xlsx', 'csv'].includes(ext)) icon = '📊';
    else if (['zip', 'rar', '7z'].includes(ext)) icon = '🗜';
    else if (['js', 'ts', 'py', 'go', 'java', 'sh', 'ps1', 'c', 'cpp', 'h'].includes(ext)) icon = '🧾';
    const metaText = f.kind === 'link'
      ? ('链接 · ' + esc2(String(f.url || '').replace(/^https?:\/\//, '').slice(0, 40)))
      : (fsize(f.size) + ' · ' + esc2((f.ownerName || '-').replace('（导入）', '')) + (f.refs ? ' · ' + f.refs + ' 引用' : ''));
    row.innerHTML = '<span class="fb-ico">' + icon + '</span>'
      + '<span class="fb-main" title="' + esc2(f.path) + '">'
      + '<span class="fb-name">' + esc2(f.name) + '</span>'
      + '<span class="fb-meta" title="' + esc2(f.ownerName || '-') + ' · ' + fdate(f.updatedAt || f.createdAt) + '">'
      + metaText + '</span></span>';
    row.dataset.file = f.id;
    row.draggable = true;
    row.addEventListener('dragstart', (e) => {
      const ids = (filesState.sel.has(f.id) && filesState.sel.size > 1) ? Array.from(filesState.sel) : [f.id];
      if (ids.length > 1) {
        const list = filesSorted.filter((x) => ids.includes(x.id)).map((x) => x.id + '|' + x.path);
        e.dataTransfer.setData('text/plain', 'pgfiles:' + list.join(';;'));
      } else {
        e.dataTransfer.setData('text/plain', 'pgfile:' + f.id + ':' + f.path);
      }
      e.dataTransfer.effectAllowed = 'copy';
    });
    if (filesState.sel.has(f.id)) row.classList.add('sel');
    row.onclick = (e) => {
      const ids = filesSorted.map((x) => x.id);
      if (e.shiftKey && filesState.anchor) {
        const i0 = ids.indexOf(filesState.anchor);
        const i1 = ids.indexOf(f.id);
        if (i0 >= 0 && i1 >= 0) {
          filesState.sel = new Set(ids.slice(Math.min(i0, i1), Math.max(i0, i1) + 1));
        }
      } else if (e.ctrlKey || e.metaKey) {
        if (filesState.sel.has(f.id)) filesState.sel.delete(f.id); else filesState.sel.add(f.id);
        filesState.anchor = f.id;
      } else {
        if (filesState.sel.size === 1 && filesState.sel.has(f.id)) {
          // 再次单击同一条：保留单选，用于高亮卡片
        } else {
          filesState.sel = new Set([f.id]);
        }
        filesState.anchor = f.id;
        onFileClick(f);
        try {
          const isMsgPage = tabList.some(function (t) { return t.key === activeTab && t.kind === 'page' && t.page === 'messages'; });
          if (isMsgPage) {
            if (window.__PG_MSG_ADD_REF__) {
              window.__PG_MSG_ADD_REF__(f);
              toast('已 @ 文件：' + f.name + '，发送后对方点击可跳转');
            }
          }
        } catch (err) {}
      }
      document.querySelectorAll('.fb-row[data-file]').forEach((r) => {
        r.classList.toggle('sel', filesState.sel.has(r.dataset.file));
      });
      if (typeof updateBatchBar === 'function') updateBatchBar();
    };
    row.ondblclick = () => {
      if (f.kind === 'link') { window.open(String(f.url || ''), '_blank'); return; }
      openFileById(f);
    };
    row.oncontextmenu = (e) => {
      e.preventDefault();
      if (!filesState.sel.has(f.id)) { filesState.sel = new Set([f.id]); document.querySelectorAll('.fb-row[data-file]').forEach((r) => r.classList.toggle('sel', r.dataset.file === f.id)); }
      if (filesState.sel.size > 1) showBatchMenu(e.clientX, e.clientY, Array.from(filesState.sel));
      else showFileMenu(e.clientX, e.clientY, f);
    };
    row.title = '单击高亮对应卡片 · 双击打开 · 右键更多';
    body.appendChild(row);
  });

  if (!(d.dirs || []).length && !(d.files || []).length) {
    body.appendChild(emptyState('这个文件夹是空的', '上传文件或新建文件夹'));
  }
  if (typeof updateBatchBar === 'function') updateBatchBar();
}

function fileUploadHere() {
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.multiple = true;
  inp.onchange = async () => {
    const files = Array.prototype.slice.call(inp.files || []);
    if (!files.length) return;
    const batchId = 'b_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const batchTitle = '上传：' + (files.length > 1 ? files.length + ' 个文件' : files[0].name);
    let ok = 0, fail = 0, i = 0;
    const entries = [];
    try { if (window.__PG_UPLOAD_UI__) window.__PG_UPLOAD_UI__.start(files.length); } catch (e) {}
    for (const f of files) {
      i++;
      try { if (window.__PG_UPLOAD_UI__) window.__PG_UPLOAD_UI__.update(i - 1, files.length, f.name); } catch (e) {}
      try {
        const r = await fetch('/api/files/upload?project=' + encodeURIComponent(curProject)
          + '&path=' + encodeURIComponent(fjoin(filesState.dir, f.name)), {
          method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(f.name),
            'X-Batch-Id': batchId, 'X-Batch-Title': encodeURIComponent(batchTitle) },
          credentials: 'same-origin', body: f,
        }).then((x) => x.json());
        if (r.error) fail++;
        else { ok++; if (r.file && r.file.id) entries.push({ fileId: r.file.id, mtime: f.lastModified || Date.now(), name: f.name }); }
      } catch (e) { fail++; }
    }
    if (entries.length) {
      const fin = await fetch('/api/files/finalize-batch', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify({ project: curProject, batchId, files: entries }),
      }).then((x) => x.json()).catch(() => ({}));
      if (fin.cards && fin.cards.length) toast('已整理成 ' + fin.cards.length + ' 张卡片');
    }
    try { if (window.__PG_UPLOAD_UI__) window.__PG_UPLOAD_UI__.finish(ok, fail); } catch (e) {}
    renderFiles();
  };
  inp.click();
}

async function renderTrash(body, meta) {
  const d = await fetch('/api/trash?project=' + encodeURIComponent(curProject), { credentials: 'same-origin' }).then((x) => x.json()).catch(() => ({}));
  body.innerHTML = '';
  if (meta) meta.textContent = '回收站 · 保留 ' + (d.retention || 30) + ' 天';
  const bar = document.createElement('div');
  bar.className = 'fb-bar';
  const back = document.createElement('button');
  back.className = 'btn ghost small';
  back.textContent = '← 回到文件';
  back.onclick = () => { filesState.trash = false; renderFiles(); };
  bar.appendChild(back);
  body.appendChild(bar);
  const items = d.items || [];
  if (!items.length) { body.appendChild(emptyState('回收站是空的', '删除的文件会出现在这里，可恢复')); return; }
  items.forEach((f) => {
    const row = document.createElement('div');
    row.className = 'fb-row';
    row.innerHTML = '<span class="fb-ico">🗑</span><span class="fb-name">' + esc2(f.path) + '</span>'
      + '<span class="fb-meta">' + fsize(f.size) + ' · ' + (f.daysLeft == null ? '永久保留' : '剩 ' + f.daysLeft + ' 天') + '</span>';
    const acts = document.createElement('span');
    acts.className = 'fb-acts';
    const rs = document.createElement('button');
    rs.className = 'btn primary small';
    rs.textContent = '恢复';
    rs.onclick = async () => {
      const r = await fetch('/api/files/' + encodeURIComponent(f.id) + '/restore', { method: 'POST', credentials: 'same-origin' }).then((x) => x.json());
      if (r.error) return toast(r.error);
      toast('已恢复');
      renderFiles();
      try { if (window.renderFolderTree) renderFolderTree(true); } catch (e) {}
    };
    const pg = document.createElement('button');
    pg.className = 'btn ghost small';
    pg.textContent = '彻底删除';
    pg.onclick = async () => {
      if (!confirm('彻底删除「' + f.name + '」？不可恢复。')) return;
      const r = await fetch('/api/files/' + encodeURIComponent(f.id) + '?purge=1', { method: 'DELETE', credentials: 'same-origin' }).then((x) => x.json());
      if (r.error) return toast(r.error);
      toast('已彻底删除');
      renderFiles();
      try { if (window.renderFolderTree) renderFolderTree(true); } catch (e) {}
    };
    acts.appendChild(rs); acts.appendChild(pg);
    row.appendChild(acts);
    body.appendChild(row);
  });
}

function showFilesDialog(title, html) {
  const mask = document.createElement('div');
  mask.className = 'pg-mask';
  const box = document.createElement('div');
  box.className = 'pg-dlg';
  box.innerHTML = '<h3>' + esc2(title) + '</h3><div class="pg-dlg-body">' + html + '</div>'
    + '<div class="pg-dlg-actions"><button class="btn ghost small" data-a="close">关闭</button></div>';
  mask.appendChild(box);
  document.body.appendChild(mask);
  box.querySelector('[data-a="close"]').onclick = () => mask.remove();
  mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
}

window.addEventListener('DOMContentLoaded', function () {
  if (window.__PG_WEB__) { initDropOverlay(); refreshDock(); }
  const c = document.getElementById('files-close');
  if (c) c.onclick = function () { switchRight('chat'); };
  const pc = document.getElementById('pending-close');
  if (pc) pc.onclick = function () { switchRight('chat'); };
});

/* ================= 卡片 ↔ 文件 联动 ================= */
let linkedHighlight = new Set();      // 需要高亮的卡片（由文件反查得到）
const nodeFilesCache = new Map();     // nodeId → files[]

function rightTab() {
  const el = document.querySelector('.rtabs .rt.on');
  return el ? el.dataset.rt : null;
}

async function filesOfNode(nodeId) {
  if (nodeFilesCache.has(nodeId)) return nodeFilesCache.get(nodeId);
  const d = await fetch('/api/nodes/' + encodeURIComponent(nodeId) + '/files', { credentials: 'same-origin' })
    .then((r) => r.json()).catch(() => ({}));
  const files = d.files || [];
  nodeFilesCache.set(nodeId, files);
  return files;
}

function fileUrl(id, download) {
  return '/api/files/' + encodeURIComponent(id) + '/raw' + (download ? '?download=1' : '');
}

function openFileById(f) {
  if (!f) return;
  try { openFileTab(f); } catch (e) { window.open(fileUrl(f.id, false), '_blank'); }
}

/* 单击卡片：只做选中 +（按当前标签页）联动，不强行切到详情 */
async function onCardClick(id, ev) {
  lastSearchTerm = '';
  const node = S.nodes.find((x) => x.id === id);
  if (!node) return;

  // 选中态：普通点击=单选；Ctrl/Cmd/Shift+点击=多选切换
  const multiKey = !!(ev && (ev.ctrlKey || ev.metaKey || ev.shiftKey));
  if (multiKey) {
    if (selectedSet.has(id)) selectedSet.delete(id);
    else selectedSet.add(id);
    if (!selectedSet.size) selected = null;
    else if (!selectedSet.has(selected)) selected = id;
  } else {
    selectedSet = new Set([id]);
    selected = id;
  }
  updateAskMentions();
  updateSelStatus();
  linkedHighlight = new Set();
  try {
    if (node._unread) {
      node._unread = false;
      const it = model && model.items && model.items.find((x) => x.id === id);
      if (it) it.unread = false;
      if (window.api && window.api.read) window.api.read({ nodeId: id });
    }
  } catch (e) {}
  updateSelStatus();
  draw();

  // 已经停留在“节点详情”页时，单击卡片就刷新到这张卡；其他页只做选中不跳转
  if (rightTab() === 'detail') {
    select(id);
  }
  // 单击不自动往输入框塞文件
  if (node.project && node.project !== curProject) {
    setProject(node.project);
    await new Promise((r) => setTimeout(r, 60));
  }
  if (rightTab() === 'files') {
    try {
      const files = await filesOfNode(id);
      await renderFiles();
      highlightFileRows(files.map((f) => f.id));
    } catch (e) {}
  }
}

function mentionFilesIntoAsk(files) {
  const inp = document.getElementById('ask-input');
  if (!inp) return;
  if (!files.length) { toast('这条还没有挂文件'); return; }
  const add = files.map((f) => '@' + f.name).filter((t) => inp.value.indexOf(t) < 0);
  if (!add.length) { inp.focus(); return; }
  inp.value = (inp.value ? inp.value.replace(/\s+$/, '') + ' ' : '') + add.join(' ') + ' ';
  inp.focus();
  try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch (e) {}
  toast('已在输入框 @ 了 ' + add.length + ' 个文件');
}

/* 双击卡片：打开它挂的文件；多个则弹选择 */
async function openNodeFiles(id) {
  const node = S.nodes.find((x) => x.id === id);
  if (!node) return;
  const files = await filesOfNode(id);
  if (!files.length) { toast('这条没有挂文件'); return; }
  if (files.length === 1) { openFileById(files[0]); return; }

  const mask = document.createElement('div');
  mask.className = 'pg-mask';
  const box = document.createElement('div');
  box.className = 'pg-dlg';
  box.innerHTML = '<h3>这条挂了 ' + files.length + ' 个文件</h3>'
    + '<div class="pg-dlg-sub">要打开哪一个？</div>'
    + '<div class="pg-dlg-body">' + files.map((f, i) =>
      '<div class="pg-sync-row file-pick" data-i="' + i + '"><b>' + esc2(f.name) + '</b>'
      + '<span class="pg-tip">' + Math.max(1, Math.round((f.size || 0) / 1024)) + ' KB</span></div>').join('')
    + '</div><div class="pg-dlg-actions"><button class="btn ghost small" data-a="close">取消</button></div>';
  mask.appendChild(box);
  document.body.appendChild(mask);
  box.querySelector('[data-a="close"]').onclick = () => mask.remove();
  mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
  box.querySelectorAll('.file-pick').forEach((row) => {
    row.onclick = () => {
      const f = files[Number(row.dataset.i)];
      mask.remove();
      openFileById(f);
    };
  });
}

/* 文件夹页面：单击文件 → 高亮对应卡片；双击 → 打开 */
async function onFileClick(f) {
  const nodes = await fetch('/api/files/' + encodeURIComponent(f.id) + '/nodes', { credentials: 'same-origin' })
    .then((r) => r.json()).catch(() => ({}));
  const ids = (nodes.nodes || []).map((n) => n.id);
  linkedHighlight = new Set(ids);
  if (ids.length) {
    selected = ids[0];
    const selEl = document.getElementById('st-sel');
    const first = (nodes.nodes || [])[0];
    if (selEl && first) selEl.textContent = '已选中：' + first.title + (ids.length > 1 ? '（等 ' + ids.length + ' 条）' : '');
  }
  draw();
  document.querySelectorAll('.fb-row').forEach((r) => r.classList.remove('hl'));
  const row = document.querySelector('.fb-row[data-file="' + f.id + '"]');
  if (row) row.classList.add('hl');
  if (!ids.length) toast('这个文件还没被任何记录引用');
}

/* 在文件夹页面里，把选中卡片对应的文件高亮出来 */
function highlightFileRows(ids) {
  const set = new Set(ids);
  let first = null;
  document.querySelectorAll('.fb-row[data-file]').forEach((row) => {
    const hit = set.has(row.dataset.file);
    row.classList.toggle('hl', hit);
    if (hit && !first) first = row;
  });
  if (!first) {
    if (ids.length) toast(ids.length + ' 个文件在别的文件夹里（点「全部文件」或在目录里找）');
    return;
  }
  const shown = document.querySelectorAll('.fb-row.hl').length;
  if (ids.length > shown) toast('还有 ' + (ids.length - shown) + ' 个文件在其它文件夹');
  try { first.scrollIntoView({ block: 'nearest' }); } catch (e) {}
}

window.__PG_TABS__ = function () { return tabList.map(function (t) { return t.kind + ':' + t.key; }).join('|') + ' active=' + activeTab; };
window.__PG_FILES_DIR__ = function (d) { filesState.dir = d; renderFiles(); };
window.__PG_OPEN_PAGE__ = openPageTab;
window.__PG_LINK__ = { onCardClick, openNodeFiles, onFileClick, highlightFileRows, openFileById, openFileTab };

/* ask-autofill-clean：浏览器可能把账号自动填进聊天输入框，启动时清掉 */
window.addEventListener('DOMContentLoaded', function () {
  setTimeout(function () {
    const inp = document.getElementById('ask-input');
    if (!inp) return;
    const v = String(inp.value || '').trim();
    const me = (window.__PG_ME__ && window.__PG_ME__()) || {};
    if (v && (v === me.email || v.indexOf('@') >= 0 && v.indexOf(' ') < 0 && v.length < 40)) {
      inp.value = '';
    }
    inp.setAttribute('autocomplete', 'off');
  }, 600);
});

/* antiAutofill：浏览器密码管理器会把账号填进普通文本框，这里在用户动手前清掉 */
function antiAutofill() {
  const ids = ['ask-input', 'q', 'rail-q'];
  const state = {};
  ids.forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    state[id] = { typed: false, el };
    const mark = () => { state[id].typed = true; };
    el.addEventListener('keydown', (ev) => {
      if (!state[id].typed && looksLikeAccount(el.value)) el.value = '';
      mark();
      if (window.__PG_GROW_ASK__ && id === 'ask-input') setTimeout(window.__PG_GROW_ASK__, 20);
    }, true);
    el.addEventListener('paste', mark, true);
    el.addEventListener('compositionstart', mark, true);
    el.addEventListener('focus', () => {
      // 聚焦瞬间若还是账号串，先清掉
      if (!state[id].typed && looksLikeAccount(el.value)) el.value = '';
    });
  });
  function looksLikeAccount(v) {
    const s = String(v || '').trim();
    if (!s) return false;
    if (s.indexOf(' ') >= 0) return false;
    return /^[^\s@]+@[^\s@]+$/.test(s) || s.length < 3;
  }
  let n = 0;
  const timer = setInterval(function () {
    n++;
    Object.keys(state).forEach((id) => {
      const s = state[id];
      if (!s.typed && looksLikeAccount(s.el.value)) s.el.value = '';
    });
    if (n >= 300) clearInterval(timer);
  }, 400);
}
window.addEventListener('DOMContentLoaded', function () { setTimeout(antiAutofill, 120); });
window.__PG_ANTIFILL__ = antiAutofill;

/* ================= 设置 / 个人页（in-app 标签页） ================= */
function openPageTab(kind) {
  const title = kind === 'settings' ? '设置' : (kind === 'pending' ? '待处理库' : (kind === 'messages' ? '消息' : '我的账号'));
  const key = 'page:' + kind;
  if (!tabList.some((t) => t.key === key)) {
    tabList.push({ kind: 'page', key, title, page: kind, closable: true });
  }
  activateTab(key);
}

function renderPage(kind) {
  const pvBodyMode = document.getElementById('pv-body');
  if (pvBodyMode) pvBodyMode.classList.toggle('pv-msg-mode', kind === 'messages');
  const cv = document.getElementById('c');
  if (cv) cv.style.visibility = 'hidden';
  const pv = document.getElementById('preview');
  if (pv) pv.classList.remove('hidden');
  const box = document.getElementById('pv-body');
  const nameEl = document.getElementById('pv-name');
  if (!box) return;
  if (nameEl) nameEl.textContent = kind === 'settings' ? '设置' : (kind === 'pending' ? '待处理库' : (kind === 'messages' ? '消息' : '我的账号'));
  const externBtn0 = document.getElementById('pv-extern');
  if (externBtn0) externBtn0.style.display = 'none';
  const closeBtn0 = document.getElementById('pv-close');
  if (closeBtn0) closeBtn0.style.display = 'none';
  const pvHead = document.querySelector('#preview .pv-head');
  if (pvHead) pvHead.style.display = (kind === 'messages') ? 'none' : '';
  box.innerHTML = '';
  if (kind === 'settings') renderSettingsPage(box);
  else if (kind === 'pending') renderPendingPage(box);
  else if (kind === 'messages') renderMessagesPage(box);
  else renderProfilePage(box);
}

function pageSection(box, title, hint) {
  const sec = document.createElement('div');
  sec.className = 'pg-page-sec';
  sec.innerHTML = '<h3>' + esc2(title) + '</h3>' + (hint ? '<div class="pg-page-hint">' + esc2(hint) + '</div>' : '');
  box.appendChild(sec);
  return sec;
}

function isAdminNow() {
  const me = (window.__PG_ME__ && window.__PG_ME__()) || {};
  if (me.isRoot || me.role === 'admin') return true;
  const caps = window.__PG_CAPS__ || [];
  return caps.indexOf('*') >= 0 || caps.indexOf('config.model.edit') >= 0;
}

function renderSettingsPage(box) {
  const me = (window.__PG_ME__ && window.__PG_ME__()) || {};


  if (!isAdminNow()) {
    // 普通成员：不显示模型配置，但有访问地址和关于
    const tips = pageSection(box, '账号', '当前账号：' + (me.role || '-'));
    tips.appendChild(div('pg-tip', '模型由管理员统一配置；需要换模型可以在对话下方选择已启用的模型。'));
    renderAccessSection(box);
    renderAboutSection(box);
    return;
  }

  const model = pageSection(box, '模型与 Key', '选择厂商自动填接口地址；拉取后可多选启用模型，并设置每个模型的文本/图片能力与上下文长度');
  model.innerHTML += ''
    + '<div class="pg-page-row"><label>厂商</label><select id="pgcfg-vendor" class="pg-mini"></select></div>'
    + '<div class="pg-page-row"><label>接口地址</label><input id="pgcfg-base" placeholder="https://api.deepseek.com/v1"></div>'
    + '<div class="pg-page-row"><label>API Key</label><input id="pgcfg-key" type="password" autocomplete="off" placeholder="sk-..."></div>'
    + '<div class="pg-subhead">模型</div>'
    + '<div class="pg-row"><button class="btn ghost small" id="pgcfg-fetch">拉取可用模型（可多选）</button>'
    + '<button class="btn ghost small" id="pgcfg-add">手动添加模型</button>'
    + '<span class="pg-tip" id="pgcfg-tip"></span></div>'
    + '<div id="pgcfg-models" class="pg-models"></div>'
    + '<div class="pg-page-row"><label>默认模型</label><select id="pgcfg-default" class="pg-mini"></select></div>'
    + '<div class="pg-row"><button class="btn primary small" id="pgcfg-save">保存模型设置</button>'
    + '<button class="btn ghost small" id="pgcfg-test">测试连接</button></div>';

  const vSel = box.querySelector('#pgcfg-vendor');
  const bInp = box.querySelector('#pgcfg-base');
  const kInp = box.querySelector('#pgcfg-key');
  const tip = box.querySelector('#pgcfg-tip');
  const listEl = box.querySelector('#pgcfg-models');
  const defSel = box.querySelector('#pgcfg-default');
  let enabled = [];   // [{id,name,vision,text,context}]

  const paintModels = (defaultId) => {
    if (!listEl) return;
    if (!enabled.length) {
      listEl.innerHTML = '<div class="pg-tip">还没有启用模型。点「拉取可用模型」或「手动添加模型」。</div>';
    } else {
      listEl.innerHTML = enabled.map((m, i) => '<div class="ml-row">'
        + '<span class="ml-id" title="' + esc2(m.id) + '">' + esc2(m.name || m.id) + '</span>'
        + '<label class="ml-chk"><input type="checkbox" data-i="' + i + '" data-k="text"' + (m.text !== false ? ' checked' : '') + '>文本</label>'
        + '<label class="ml-chk"><input type="checkbox" data-i="' + i + '" data-k="vision"' + (m.vision ? ' checked' : '') + '>图片</label>'
        + '<input class="ml-ctx" type="number" min="1000" max="20000000" step="1000" data-i="' + i + '" value="' + (m.context || 1000000) + '" placeholder="上下文（默认最大 1000000）">'
        + '<button class="btn ghost small" data-del="' + i + '">删</button></div>').join('');
      listEl.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        cb.onchange = () => {
          const m = enabled[Number(cb.dataset.i)];
          if (!m) return;
          if (cb.dataset.k === 'text') m.text = cb.checked;
          if (cb.dataset.k === 'vision') m.vision = cb.checked;
        };
      });
      listEl.querySelectorAll('.ml-ctx').forEach((inp) => {
        inp.onchange = () => { const m = enabled[Number(inp.dataset.i)]; if (m) m.context = Number(inp.value) > 0 ? Number(inp.value) : 1000000; };
      });
      listEl.querySelectorAll('[data-del]').forEach((b) => {
        b.onclick = () => { enabled.splice(Number(b.dataset.del), 1); paintModels(defSel && defSel.value); paintDefault(defSel && defSel.value); };
      });
    }
    paintDefault(defaultId || (defSel && defSel.value));
  };
  const paintDefault = (want) => {
    if (!defSel) return;
    const cur = want || defSel.value;
    defSel.innerHTML = enabled.map((m) => '<option value="' + esc2(m.id) + '">' + esc2(m.name || m.id) + '</option>').join('');
    if (cur && enabled.some((m) => m.id === cur)) defSel.value = cur;
  };
  const mergeModels = (ids) => {
    const exist = new Set(enabled.map((m) => m.id));
    (ids || []).forEach((id) => {
      if (!id || exist.has(id)) return;
      enabled.push({ id, name: id, text: true, vision: false, context: 1000000 });
      exist.add(id);
    });
    paintModels(defSel && defSel.value);
  };
  const vendorOf = () => PG_VENDORS.find((x) => x.id === (vSel ? vSel.value : '')) || PG_VENDORS[PG_VENDORS.length - 1];
  const matchVendorByBase = () => {
    const cur = (bInp && bInp.value || '').replace(/\s/g, '');
    if (!cur) return;
    const hit = PG_VENDORS.find((v) => v.base && cur.startsWith(v.base.replace(/\/v1$/, '')));
    if (hit && vSel) vSel.value = hit.id;
  };
  if (vSel) {
    PG_VENDORS.forEach((v) => {
      const o = document.createElement('option'); o.value = v.id; o.textContent = v.name; vSel.appendChild(o);
    });
    vSel.onchange = () => {
      const v = vendorOf();
      if (v.base && bInp) bInp.value = v.base;
      if (tip) tip.textContent = v.base ? ('已填入 ' + v.base + '，填 Key 后可拉取模型') : '自定义厂商：请填写兼容 OpenAI 的 /v1 地址';
    };
  }
  if (bInp) bInp.addEventListener('input', () => { try { matchVendorByBase(); } catch (e) {} });
  fetch('/api/qa-config', { credentials: 'same-origin' }).then((r) => r.json()).then((c) => {
    if (vSel) {
      let vid = c.vendor || '';
      if (!vid && c.baseURL) {
        const hit = PG_VENDORS.find((v) => v.base && String(c.baseURL).startsWith(v.base.replace(/\/v1$/, '')));
        vid = hit ? hit.id : 'custom';
      }
      vSel.value = vid || 'deepseek';
    }
    if (bInp) bInp.value = c.baseURL || '';
    enabled = (Array.isArray(c.models) ? c.models : []).map((m) => (typeof m === 'string'
      ? { id: m, name: m, text: true, vision: false, context: 1000000 }
      : { id: m.id, name: m.name || m.id, text: m.text !== false, vision: !!m.vision, context: m.context || 1000000 }));
    if (!enabled.length && c.model) enabled = [{ id: c.model, name: c.model, text: true, vision: false, context: 1000000 }];
    paintModels(c.model);
    if (kInp) {
      kInp.value = '';
      kInp.placeholder = c.hasKey
        ? ('已保存：' + (c.maskedKey || c.keyMask || 'sk-****'))
        : 'sk-...';
    }
    if (tip) {
      tip.textContent = c.hasKey
        ? ('已保存：' + vendorOf().name + ' · ' + (c.model || '-') + (enabled.length > 1 ? (' · ' + enabled.length + ' 个模型') : ''))
        : ('尚未配置 Key；选择厂商「' + vendorOf().name + '」并填入 Key 后保存');
    }
  }).catch(() => {});

  const fetchModels = async () => {
    const v = vendorOf();
    const base = (bInp && bInp.value || '').trim().replace(/\/$/, '');
    const rawKey = (kInp && kInp.value || '').trim();
    if (!base) { if (tip) tip.textContent = '先填接口地址'; return null; }
    if (tip) tip.textContent = '正在拉取模型…';
    const r = await window.api.aiModels({ base, key: rawKey, protocol: v.protocol || 'openai' });
    if (r && r.error) { if (tip) tip.textContent = '拉取失败：' + r.error; return null; }
    if (tip) tip.textContent = '拉到 ' + (r.models || []).length + ' 个模型';
    return r;
  };
  const fetchBtn = box.querySelector('#pgcfg-fetch');
  if (fetchBtn) fetchBtn.onclick = async () => {
    fetchBtn.disabled = true; fetchBtn.textContent = '拉取中…';
    const r = await fetchModels();
    fetchBtn.disabled = false; fetchBtn.textContent = '拉取可用模型（可多选）';
    if (!r) return;
    const got = (r.models || []).slice().sort();
    if (!got.length) { if (tip) tip.textContent = '没有拉到模型，可手动添加'; return; }
    const mask = document.createElement('div');
    mask.className = 'pg-mask';
    const bx = document.createElement('div');
    bx.className = 'pg-dlg';
    bx.innerHTML = '<h3>选择要启用的模型（可多选）</h3>'
      + '<div class="pg-dlg-sub">选中的模型会出现在下方列表，可逐个设置文本/图片能力与上下文长度</div>'
      + '<div class="pg-dlg-body"><div class="ml-pick">'
      + got.map((id) => '<label class="ml-pick-row"><input type="checkbox" value="' + esc2(id) + '"' + (enabled.some((m) => m.id === id) ? ' checked' : '') + '>' + esc2(id) + '</label>').join('')
      + '</div></div>'
      + '<div class="pg-dlg-actions"><button class="btn primary small" data-a="ok">加入启用列表</button>'
      + '<button class="btn ghost small" data-a="cancel">取消</button></div>';
    mask.appendChild(bx);
    document.body.appendChild(mask);
    const close = () => mask.remove();
    bx.querySelector('[data-a="cancel"]').onclick = close;
    mask.onclick = (e) => { if (e.target === mask) close(); };
    bx.querySelector('[data-a="ok"]').onclick = () => {
      const ids = Array.from(bx.querySelectorAll('input[value]:checked')).map((x) => x.value);
      mergeModels(ids);
      close();
      if (tip) tip.textContent = '已加入 ' + ids.length + ' 个模型，设置能力和上下文后保存';
    };
  };
  const addBtn = box.querySelector('#pgcfg-add');
  if (addBtn) addBtn.onclick = async () => {
    const v = await pgDialog({ title: '手动添加模型', fields: [{ key: 'id', label: '模型 ID', placeholder: '例如 deepseek-chat' }], okText: '添加' });
    if (!v || !v.id) return;
    mergeModels([String(v.id).trim()]);
  };
  paintDefault();
  paintModels('');

  const saveBtn = box.querySelector('#pgcfg-save');
  if (saveBtn) saveBtn.onclick = async () => {
    const v = vendorOf();
    const payload = {
      vendor: v.id,
      baseURL: (bInp && bInp.value || '').trim(),
      model: (defSel && defSel.value) || (enabled[0] && enabled[0].id) || '',
      apiKey: (kInp && kInp.value || '').trim(),
      models: enabled,
    };
    if (!payload.baseURL) { if (tip) tip.textContent = '接口地址不能为空'; return; }
    if (!payload.model) { if (tip) tip.textContent = '请至少启用一个模型'; return; }
    const r = await fetch('/api/qa-config', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', body: JSON.stringify(payload),
    }).then((x) => x.json());
    if (r.error) { if (tip) tip.textContent = r.error; return; }
    const saved = r.config || {};
    if (kInp) {
      kInp.value = '';
      if (saved.hasKey) kInp.placeholder = '已保存：' + (saved.maskedKey || saved.keyMask || 'sk-****');
    }
    if (tip) tip.textContent = '已保存：' + v.name + ' · ' + payload.model + ' · ' + enabled.length + ' 个模型';
    try { window.dispatchEvent(new Event('pg:models-changed')); } catch (e) {}
    toast('模型设置已保存');
  };
  const testBtn = box.querySelector('#pgcfg-test');
  if (testBtn) testBtn.onclick = async () => {
    testBtn.disabled = true; testBtn.textContent = '测试中…';
    const r = await fetch('/api/qa-test', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({
        baseURL: (bInp && bInp.value || '').trim(),
        model: (defSel && defSel.value) || (enabled[0] && enabled[0].id) || '',
        apiKey: (kInp && kInp.value || '').trim(),
      }),
    }).then((x) => x.json()).catch((e) => ({ ok: false, error: String(e.message || e) }));
    if (tip) tip.textContent = r.ok ? ('连接正常：' + (r.model || '') + ' 可以调用') : ('模型调用失败：' + (r.error || '未知原因'));
    toast(r.ok ? '模型连接正常' : '模型调用失败，原因见设置页提示');
    testBtn.disabled = false; testBtn.textContent = '测试连接';
  };

  const st = pageSection(box, '存储与备份');
  st.innerHTML += '<div class="pg-page-row pg-row-tight"><label>回收站保留</label><input id="pgcfg-retention" class="pg-in-short" type="number" min="0" max="3650">'
    + '<span class="pg-tip">天（0 = 永久）</span>'
    + '<button class="btn ghost small" id="pgcfg-retention-save">保存</button></div>'
    + '<div class="pg-tip" id="pgcfg-storage">读取中…</div>'
    + '<div class="pg-page-row"><label>自动备份</label><select id="pgcfg-autobk" class="pg-mini"><option value="1">开启（每天一份）</option><option value="0">关闭</option></select>'
    + '<select id="pgcfg-autobk-days" class="pg-mini" style="width:110px"><option value="7">保留 7 天</option><option value="30">保留 30 天</option><option value="90">保留 90 天</option><option value="365">保留 1 年</option></select></div>'
    + '<div class="pg-tip">自动备份按天存（app-日期.db），同一天多次重启不会多存；保留期外的每日备份会被清理，手动备份不会自动删除。</div>';
  fetch('/api/config/files', { credentials: 'same-origin' }).then((r) => r.json()).then((d) => {
    const inp = box.querySelector('#pgcfg-retention');
    if (inp) inp.value = d.retentionDays;
    const abkEl = box.querySelector('#pgcfg-autobk');
    if (abkEl && d.autoBackup != null) abkEl.value = d.autoBackup ? '1' : '0';
    const abkDaysEl = box.querySelector('#pgcfg-autobk-days');
    if (abkDaysEl && d.autoBackupDays) abkDaysEl.value = String(d.autoBackupDays);
    const el = box.querySelector('#pgcfg-storage');
    if (el) el.textContent = '磁盘剩余 ' + (d.diskFree ? (d.diskFree / 1073741824).toFixed(1) + ' GB' : '未知')
      + '　·　blob ' + (d.blobs ? d.blobs.c : 0) + ' 个（' + Math.round(((d.blobs && d.blobs.bytes) || 0) / 1024) + ' KB）';
  }).catch(() => {});
  const abkDays = box.querySelector('#pgcfg-autobk-days');
  if (abkDays) abkDays.onchange = async () => {
    const r = await fetch('/api/config/files', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', body: JSON.stringify({ autoBackupDays: Number(abkDays.value) }),
    }).then((x) => x.json());
    if (r.error) return toast(r.error);
    toast('自动备份保留 ' + abkDays.value + ' 天');
  };
  const abk = box.querySelector('#pgcfg-autobk');
  if (abk) abk.onchange = async () => {
    const r = await fetch('/api/config/files', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', body: JSON.stringify({ autoBackup: abk.value === '1' }),
    }).then((x) => x.json());
    if (r.error) return toast(r.error);
    toast(abk.value === '1' ? '已开启自动备份' : '已关闭自动备份');
  };
  const rs = box.querySelector('#pgcfg-retention-save');
  if (rs) rs.onclick = async () => {
    const days = Number(box.querySelector('#pgcfg-retention').value || 0);
    const r = await fetch('/api/config/files', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', body: JSON.stringify({ retentionDays: days }),
    }).then((x) => x.json());
    if (r.error) return toast(r.error);
    toast('保留期已改为 ' + r.retentionDays + ' 天');
  };

  /* ---------- 备份与恢复 ---------- */
  st.innerHTML += '<div class="pg-subhead">备份与恢复</div>'
    + '<div class="pg-tip">备份是数据库快照（卡片、成员、文件索引、聊天记录）。点某一份的「恢复」会先用它和当前数据做对比，确认后服务自动重启生效。</div>'
    + '<div class="pg-row"><button class="btn ghost small" id="pgcfg-backup">立即备份</button>'
    + '<button class="btn ghost small" id="pgcfg-vacuum">压缩数据库</button></div>'
    + '<div class="bk-path" id="pgcfg-bkdir">备份位置：读取中…</div>'
    + '<div class="bk-list" id="pgcfg-bklist"></div>';
  const fmtT = (s) => String(s || '').replace('T', ' ').slice(0, 16);
  const paintBackups = (d) => {
    const dirEl = box.querySelector('#pgcfg-bkdir');
    if (dirEl) {
      dirEl.textContent = '备份位置：' + (d.dir || '-');
      dirEl.title = d.dir || '';
    }
    const listEl = box.querySelector('#pgcfg-bklist');
    if (!listEl) return;
    const items = (d.items || []).slice(0, 8);
    const sets = (d.fileSets || []).slice(0, 5);
    let html = '';
    if (!items.length) html += '<div class="pg-tip">还没有备份，点「立即备份」生成一份</div>';
    items.forEach((x) => {
      const label = String(x.file || '').replace(/\.db$/, '').replace(/^app-/, '').replace(/^manual-/, '');
      const hasFiles = sets.some((s) => {
        const nm = typeof s === 'string' ? s : (s.file || s.name || '');
        return nm.indexOf(label) >= 0;
      });
      html += '<div class="bk-row bk-row2"><span class="bk-name" title="' + esc2(x.file) + '">' + esc2(fmtT(x.mtime)) + ' · ' + x.sizeKb + ' KB' + (hasFiles ? ' · 含文件内容' : '') + '</span>'
        + '<span class="bk-meta"><button class="btn ghost small" data-bk-restore="' + esc2(x.file) + '" data-bk-files="' + (hasFiles ? '1' : '0') + '">恢复…</button>'
        + '<button class="btn ghost small" data-bk-verify="' + esc2(x.file) + '">校验</button></span></div>';
    });
    listEl.innerHTML = html;
    listEl.querySelectorAll('[data-bk-verify]').forEach((b) => {
      b.onclick = async () => {
        const f = b.dataset.bkVerify;
        const r = await fetch('/api/admin/backup/verify?file=' + encodeURIComponent(f), { credentials: 'same-origin' }).then((x) => x.json()).catch(() => ({}));
        toast(r.ok ? '校验通过：' + f : ('校验失败：' + (r.error || r.detail || '未知')));
      };
    });
    listEl.querySelectorAll('[data-bk-restore]').forEach((b) => {
      b.onclick = () => openRestoreDialog(b.dataset.bkRestore, b.dataset.bkFiles === '1');
    });
  };
  const fetchBackups = () => fetch('/api/admin/backups', { credentials: 'same-origin' })
    .then((r) => r.json()).then(paintBackups).catch(() => {});
  fetchBackups();

  async function openRestoreDialog(file, hasFiles) {
    // 先预演：对比备份与当前数据
    let pv = null;
    try {
      pv = await fetch('/api/admin/restore/preview?file=' + encodeURIComponent(file), { credentials: 'same-origin' }).then((x) => x.json());
    } catch (e) {}
    const mask = document.createElement('div');
    mask.className = 'pg-mask';
    const bx = document.createElement('div');
    bx.className = 'pg-dlg';
    bx.innerHTML = '<h3>从备份恢复</h3>'
      + '<div class="pg-dlg-sub">' + esc2(file) + '</div>'
      + '<div class="pg-dlg-body">'
      + (pv && pv.ok
        ? '<div class="bk-preview">'
          + '<div>备份内容：' + pv.backup.projects + ' 个项目 · ' + pv.backup.nodes + ' 张卡片</div>'
          + '<div>当前内容：' + pv.current.projects + ' 个项目 · ' + pv.current.nodes + ' 张卡片</div>'
          + '<div class="pg-tip">恢复后：会丢失 ' + pv.changes.lost + ' 张（备份之后新建的）、找回 ' + pv.changes.restoredOnly + ' 张、' + pv.changes.changed + ' 张内容会变回备份时的样子</div>'
          + '</div>'
        : '<div class="pg-tip">无法读取这份备份的对比信息，仍可继续恢复</div>')
      + (hasFiles ? '<label class="ml-chk" style="margin-top:8px"><input type="checkbox" id="bk-with-files"> 同时恢复文件内容（这份备份包含文件打包）</label>' : '')
      + '<div class="pg-tip" style="margin-top:8px">恢复会覆盖当前数据库；原数据库会先另存一份 app.db.before-restore-时间 作为回滚点。恢复完成后服务需要重启，约 5 秒自动回来。</div>'
      + '</div>'
      + '<div class="pg-dlg-actions"><button class="btn primary small" data-a="ok">确认恢复</button>'
      + '<button class="btn ghost small" data-a="cancel">取消</button></div>';
    mask.appendChild(bx);
    document.body.appendChild(mask);
    const close = () => mask.remove();
    bx.querySelector('[data-a="cancel"]').onclick = close;
    mask.onclick = (e) => { if (e.target === mask) close(); };
    bx.querySelector('[data-a="ok"]').onclick = async () => {
      const withFiles = !!(bx.querySelector('#bk-with-files') && bx.querySelector('#bk-with-files').checked);
      const r = await fetch('/api/admin/restore', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify({ file, withFiles }),
      }).then((x) => x.json());
      if (r.error) { toast(r.error); return; }
      close();
      toast('已标记恢复，正在重启服务…');
      try { await fetch('/api/admin/restart', { method: 'POST', credentials: 'same-origin' }); } catch (e) {}
      // 等待服务重启后刷新
      let tries = 0;
      const timer = setInterval(async () => {
        tries++;
        try {
          const h = await fetch('/api/health', { credentials: 'same-origin' });
          if (h.ok) { clearInterval(timer); location.reload(); return; }
        } catch (e) {}
        if (tries > 30) { clearInterval(timer); toast('服务未自动回来，请到控制台重启'); }
      }, 1000);
    };
  }

  const bb = box.querySelector('#pgcfg-backup');
  if (bb) bb.onclick = async () => {
    const r = await fetch('/api/admin/backup', { method: 'POST', credentials: 'same-origin' }).then((x) => x.json());
    if (r.error) return toast(r.error);
    toast('已备份：' + r.file);
    fetchBackups();
  };
  const vb = box.querySelector('#pgcfg-vacuum');
  if (vb) vb.onclick = async () => {
    if (!confirm('压缩数据库会短暂锁库，继续？')) return;
    const r = await fetch('/api/admin/vacuum', { method: 'POST', credentials: 'same-origin' }).then((x) => x.json());
    toast(r.error ? r.error : ('已压缩：' + r.beforeKb + ' → ' + r.afterKb + ' KB'));
  };

  /* ---------- 回收站（独立卡片） ---------- */
  const trashSec = pageSection(box, '回收站', '删掉的文件先放这里，可恢复或彻底删除；超过保留期会自动清理');
  trashSec.innerHTML += '<div id="pgcfg-trash" class="pg-tip">读取中…</div>';
  const paintTrash = async () => {
    const host = box.querySelector('#pgcfg-trash');
    if (!host) return;
    if (!curProject) { host.textContent = '先在左侧选择一个项目'; return; }
    const d = await fetch('/api/trash?project=' + encodeURIComponent(curProject), { credentials: 'same-origin' }).then((r) => r.json()).catch(() => ({}));
    const items = d.items || [];
    if (!items.length) { host.innerHTML = '<div class="pg-tip">回收站是空的</div>'; return; }
    host.innerHTML = '<div class="bk-list">' + items.map((it) => {
      return '<div class="bk-row bk-row2"><span class="bk-name" title="' + esc2(it.path || it.name) + '">' + esc2(it.path || it.name) + '</span>'
        + '<span class="bk-meta">' + fsize(it.size) + ' · 删除于 ' + esc2(fmtT(it.deletedAt)) + ' · ' + esc2(it.deletedByName || it.ownerName || '-')
        + ' <button class="btn ghost small" data-tr-restore="' + esc2(it.id) + '">恢复</button>'
        + ' <button class="btn ghost small" data-tr-purge="' + esc2(it.id) + '">彻底删除</button></span></div>';
    }).join('') + '</div>'
      + '<div class="pg-tip">保留期 ' + (d.retention || 30) + ' 天（可在上面「存储与备份」里调整）</div>';
    host.querySelectorAll('[data-tr-restore]').forEach((b) => {
      b.onclick = async () => {
        const r = await fetch('/api/files/' + encodeURIComponent(b.dataset.trRestore) + '/restore', { method: 'POST', credentials: 'same-origin' }).then((x) => x.json());
        if (r.error) return toast(r.error);
        toast('已恢复'); paintTrash();
      };
    });
    host.querySelectorAll('[data-tr-purge]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('彻底删除后不可恢复，确定？')) return;
        const r = await fetch('/api/files/' + encodeURIComponent(b.dataset.trPurge) + '?purge=1', { method: 'DELETE', credentials: 'same-origin' }).then((x) => x.json());
        if (r.error) return toast(r.error);
        toast('已彻底删除'); paintTrash();
      };
    });
  };
  paintTrash();

  renderAccessSection(box);

  // 公开访问：注册开关
  const pub = pageSection(box, '公开访问', '公网/外网访问时建议关闭注册，改由管理员建号');
  pub.innerHTML += '<div class="pg-page-row"><label>开放注册</label><select id="pgcfg-reg" class="pg-mini">'
    + '<option value="1">允许（提交后需审核）</option><option value="0">关闭（只能管理员建号）</option></select>'
    + '<button class="btn ghost small" id="pgcfg-reg-save">保存</button></div>'
    + '<div class="pg-tip" id="pgcfg-pubtip">读取中…</div>';
  fetch('/api/config/public', { credentials: 'same-origin' }).then((r) => r.json()).then((d) => {
    const sel = box.querySelector('#pgcfg-reg');
    if (sel) sel.value = d.registrationOpen ? '1' : '0';
    const tip = box.querySelector('#pgcfg-pubtip');
    if (tip) tip.textContent = '当前访问地址：' + location.origin;
  }).catch(() => {});
  const regSave = box.querySelector('#pgcfg-reg-save');
  if (regSave) regSave.onclick = async () => {
    const sel = box.querySelector('#pgcfg-reg');
    const r = await fetch('/api/config/public', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', body: JSON.stringify({ registrationOpen: sel.value === '1' }),
    }).then((x) => x.json());
    if (r.error) return toast(r.error);
    toast(r.registrationOpen ? '已开放注册' : '已关闭注册');
  };

  const me0 = (window.__PG_ME__ && window.__PG_ME__()) || {};
  if (me0.isRoot) {
    const af = pageSection(box, '账号信息标签', '0 号可定义成员需要填写的标签，并决定哪些是申请必填');
    const afBtn = document.createElement('button');
    afBtn.className = 'btn ghost small';
    afBtn.textContent = '管理账号标签 / 申请要求';
    afBtn.onclick = () => openAccountFieldsDialog(function () { renderPage('settings'); });
    af.appendChild(afBtn);
  }

  renderAboutSection(box);
}

function renderProfilePage(box) {
  const me = (window.__PG_ME__ && window.__PG_ME__()) || {};
  const roleName = { admin: '管理员', editor: '可编辑', viewer: '只读' }[me.role] || me.role;

  const info = pageSection(box, '基本信息');
  info.innerHTML += '<div class="pg-page-row"><label>账号</label><span>' + esc2(me.email || '-') + '</span></div>'
    + '<div class="pg-page-row"><label>身份</label><span>' + esc2(roleName) + (me.isRoot ? '（0 号账户）' : '') + '</span></div>'
    + '<div class="pg-page-row"><label>姓名</label><input id="pgme-name" value="' + esc2(me.name || '') + '" maxlength="30"></div>';

  // 自定义账号标签（0 号定义，成员填写）：直接列在基本信息卡片里
  const extraSec = document.createElement('div');
  extraSec.className = 'pg-fields-inline';
  extraSec.innerHTML = '<div id="pg-fields" class="pg-tip">读取中…</div>';
  info.appendChild(extraSec);
  fetch('/api/me/fields', { credentials: 'same-origin' }).then((r) => r.json()).then((d) => {
    const host = extraSec.querySelector('#pg-fields');
    if (!host) return;
    const fields = d.fields || [];
    const values = d.values || {};
    host.className = '';
    host.innerHTML = (fields.length
      ? fields.map((f) => '<div class="pg-page-row"><label>' + esc2(f.label) + (f.required ? ' *' : '') + '</label>'
        + fieldControlHtml(f, values[f.id], 'pf') + '</div>').join('')
      : '<div class="pg-tip">管理员还没有定义额外的账号信息标签</div>')
      + '<div class="pg-row"><button class="btn primary small" id="pg-fields-save">保存账号信息</button><span class="pg-tip" id="pg-fields-tip"></span></div>';
    const btn = host.querySelector('#pg-fields-save');
    btn.onclick = async () => {
      // 姓名与自定义标签一起保存
      const nameInp = box.querySelector('#pgme-name');
      if (nameInp) {
        const nm = nameInp.value.trim();
        if (nm && nm !== (me.name || '')) {
          const rn = await fetch('/api/me', {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin', body: JSON.stringify({ name: nm }),
          }).then((x) => x.json());
          if (rn.error) { const tip0 = host.querySelector('#pg-fields-tip'); if (tip0) tip0.textContent = rn.error; return; }
          try { await window.api.me(); } catch (e) {}
        }
      }
      const vals = {};
      host.querySelectorAll('[data-fid]').forEach((inp) => { vals[inp.dataset.fid] = inp.value; });
      const r = await fetch('/api/me/fields', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin', body: JSON.stringify({ values: vals }),
      }).then((x) => x.json());
      const tip = host.querySelector('#pg-fields-tip');
      if (r.error) { if (tip) tip.textContent = r.error; return; }
      if (tip) tip.textContent = '已保存';
      toast('账号信息已保存');
    };
  }).catch(() => { const host = extraSec.querySelector('#pg-fields'); if (host) host.textContent = '读取失败'; });

  /* 衔接本地 Agent（API 令牌） */
  const ag = pageSection(box, '衔接本地 Agent', '给常用的本地 agent（WorkBuddy / 千问办公 / Codex 等）装一个 skill，就能方便地上传产出、抓取仓库资料。令牌是这个 agent 的身份凭证，只在你账号权限内生效，可随时撤销。');
  ag.innerHTML += '<div class="skill-install"><b>第 1 步 · 安装 skill</b>'
    + '<div class="skill-install-line">把下面这个地址贴给你的本地 agent，让它安装到全局：</div>'
    + '<div class="skill-url" id="pg-skill-url">https://github.com/changxi4848/project-git-skill</div>'
    + '<div class="pg-row" style="margin-top:4px"><button class="btn ghost small" id="pg-skill-copy">复制安装说明</button><span class="pg-tip" id="pg-skill-copytip"></span></div>'
    + '</div>'
    + '<div class="step-head" style="margin-top:10px">第 2 步 · 生成令牌</div>'
    + '<div class="pg-page-row pg-row-tight">'
    + '<input id="pg-token-name" class="pg-mini" placeholder="例如 codex-办公电脑" maxlength="40">'
    + '<select id="pg-token-days" class="pg-mini" style="width:110px">'
    + '<option value="90">90 天</option><option value="30">30 天</option><option value="365">1 年</option><option value="0">长期有效</option></select>'
    + '<button class="btn primary small" id="pg-token-add">生成令牌</button></div>'
    + '<div class="bk-list" id="pg-token-list"></div>'
    + '<div class="pg-tip" id="pg-token-tip">生成后只会显示一次；令牌可随时撤销。</div>';
  const paintTokens = (d) => {
    const list = ag.querySelector('#pg-token-list');
    const tip = ag.querySelector('#pg-token-tip');
    if (!list) return;
    const items = d.items || [];
    if (!items.length) { list.innerHTML = '<div class="pg-tip">还没有令牌</div>'; }
    else {
      list.innerHTML = items.map((t) => {
        const canUp = String(t.scopes).indexOf('upload') >= 0;
        return '<div class="tk-item">'
          + '<span class="tk-dot' + (t.revoked ? ' off' : '') + '"></span>'
          + '<span class="tk-main"><b>' + esc2(t.name) + '</b>'
          + '<span class="tk-meta">' + (t.expiresAt ? ('到期 ' + String(t.expiresAt).slice(0, 10)) : '长期有效')
          + (t.lastUsedAt ? (' · 最近使用 ' + String(t.lastUsedAt).slice(5, 16).replace('T', ' ')) : ' · 尚未使用') + '</span></span>'
          + '<span class="tk-badge' + (canUp ? ' up' : '') + '">' + (canUp ? '可上传' : '只读') + '</span>'
          + (t.revoked ? '<span class="tk-badge off">已撤销</span>' : '<button class="btn ghost small" data-tk="' + esc2(t.id) + '">撤销</button>')
          + '</div>';
      }).join('');
      list.querySelectorAll('[data-tk]').forEach((b) => b.onclick = async () => {
        if (!confirm('删除这个令牌？删除后对应 agent 立即无法访问。')) return;
        const rr = await fetch('/api/tokens/' + encodeURIComponent(b.dataset.tk), { method: 'DELETE', credentials: 'same-origin' }).then((x) => x.json());
        if (rr.error) return toast(rr.error);
        toast('令牌已删除');
        loadTokens();
      });
    }
    if (tip) tip.textContent = d.canUpload ? '当前账号可以上传（可编辑/管理员）' : '当前账号是只读：令牌只能下载，不能上传';
  };
  const loadTokens = () => fetch('/api/tokens', { credentials: 'same-origin' }).then((r) => r.json()).then(paintTokens).catch(() => {});
  loadTokens();
  const skillCopy = ag.querySelector('#pg-skill-copy');
  if (skillCopy) skillCopy.onclick = async () => {
    const txt = '帮我把这个 skill 安装到全局：https://github.com/changxi4848/project-git-skill\n'
      + '装好后告诉我，我会再给你项目共知 的服务器地址和令牌。';
    const ok = await pgCopyText(txt);
    const tp = ag.querySelector('#pg-skill-copytip');
    if (tp) tp.textContent = ok ? '已复制' : '复制失败，请手动选中地址';
  };
  const addTk = ag.querySelector('#pg-token-add');
  if (addTk) addTk.onclick = async () => {
    const name = (ag.querySelector('#pg-token-name').value || '').trim() || '本地 Agent';
    const days = Number(ag.querySelector('#pg-token-days').value || 0);
    const r = await fetch('/api/tokens', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', body: JSON.stringify({ name, days }),
    }).then((x) => x.json());
    if (r.error) return toast(r.error);
    const nameInp = ag.querySelector('#pg-token-name');
    if (nameInp) nameInp.value = '';
    loadTokens();
    const mask = document.createElement('div');
    mask.className = 'pg-mask';
    const bx = document.createElement('div');
    bx.className = 'pg-dlg';
    const promptText = 'node <skill目录>/scripts/pg.js config set --server ' + location.origin
      + ' --token ' + r.token + ' --agent ' + r.name;
    bx.innerHTML = '<h3>第 2 步 · 令牌已生成（只显示这一次）</h3>'
      + '<div class="pg-dlg-sub">' + esc2(r.name) + ' · ' + (r.expiresAt ? ('到期 ' + String(r.expiresAt).slice(0, 10)) : '长期有效') + ' · 权限 ' + esc2(r.scopes) + '</div>'
      + '<div class="pg-dlg-body"><p class="pg-tip">把这条配置命令交给已经装好 skill 的 agent（<skill目录> 换成它的安装路径）：</p>'
      + '<pre class="audit-raw" id="pg-token-cmd">' + esc2(promptText) + '</pre></div>'
      + '<div class="pg-dlg-actions"><button class="btn primary small" data-a="copy">复制这段（交给 agent）</button><button class="btn ghost small" data-a="close">关闭</button></div>';
    mask.appendChild(bx);
    document.body.appendChild(mask);
    bx.querySelector('[data-a="close"]').onclick = () => mask.remove();
    bx.querySelector('[data-a="copy"]').onclick = async () => {
      const t = bx.querySelector('#pg-token-cmd').textContent;
      const ok = await pgCopyText(t);
      toast(ok ? '已复制' : '复制失败，请手动选中文字');
    };
    mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
  };

  const pw = pageSection(box, '修改密码', '改完所有设备需要重新登录');
  pw.innerHTML += '<div class="pg-page-row"><label>原密码</label><input id="pgme-old" type="password" autocomplete="current-password"></div>'
    + '<div class="pg-page-row"><label>新密码</label><input id="pgme-new" type="password" autocomplete="new-password" placeholder="至少 8 位"></div>'
    + '<div class="pg-row"><button class="btn primary small" id="pgme-pw">改密码</button><span class="pg-tip" id="pgme-pwtip"></span></div>';

  const ss = pageSection(box, '登录与会话', '发现陌生设备就退出其它设备；也可以直接退出当前账号');
  ss.innerHTML += '<div id="pgme-sessions" class="pg-tip">读取中…</div>'
    + '<div class="pg-row"><button class="btn ghost small" id="pgme-kick">退出其它设备</button>'
    + '<button class="btn ghost small" id="pgme-logout">退出当前账号</button></div>';

  const saveName = box.querySelector('#pgme-save');
  if (saveName) saveName.onclick = async () => {
    const name = box.querySelector('#pgme-name').value.trim();
    const r = await fetch('/api/me', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', body: JSON.stringify({ name }),
    }).then((x) => x.json());
    if (r.error) return toast(r.error);
    toast('姓名已更新');
    try { await window.api.me(); } catch (e) {}
    renderPage('profile');
  };

  const pwBtn = box.querySelector('#pgme-pw');
  if (pwBtn) pwBtn.onclick = async () => {
    const tip = box.querySelector('#pgme-pwtip');
    const r = await fetch('/api/me/password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ oldPassword: box.querySelector('#pgme-old').value, newPassword: box.querySelector('#pgme-new').value }),
    }).then((x) => x.json());
    if (r.error) { if (tip) tip.textContent = r.error; return; }
    toast('密码已修改，请重新登录');
    setTimeout(() => location.reload(), 800);
  };

  fetch('/api/me/sessions', { credentials: 'same-origin' }).then((r) => r.json()).then((d) => {
    const el = box.querySelector('#pgme-sessions');
    if (!el) return;
    const items = d.items || [];
    el.innerHTML = items.map((x) => '<div class="pg-page-row"><label>' + (x.current ? '当前' : '设备')
      + '</label><span>' + esc2(String(x.created || '').replace('T', ' ').slice(0, 16))
      + '　' + esc2(x.ip || '') + '</span></div>').join('') || '没有记录';
  }).catch(() => {});

  const kick = box.querySelector('#pgme-kick');
  if (kick) kick.onclick = async () => {
    const r = await fetch('/api/me/logout-others', { method: 'POST', credentials: 'same-origin' }).then((x) => x.json());
    toast(r.error ? r.error : ('已退出 ' + (r.removed || 0) + ' 个会话'));
  };
  const logout = box.querySelector('#pgme-logout');
  if (logout) logout.onclick = async () => { await window.api.logout(); location.reload(); };
}

/* ================= 待处理库 ================= */
/* ================= 待处理库（勾选 + 批量） ================= */
const pendingSel = new Set();

async function renderPending(panelBody, panelMeta) {
  const body = panelBody || document.getElementById('pending-body');
  const meta = panelMeta || document.getElementById('pending-meta');
  if (!body) return;
  body.innerHTML = '<div class="pg-tip">加载中…</div>';
  const d = await fetch('/api/pending', { credentials: 'same-origin' }).then((r) => r.json()).catch(() => ({}));
  body.innerHTML = '';
  const items = d.items || [];
  const live = items.filter((x) => x.status !== 'applied');
  pendingSel.forEach((id) => { if (!items.some((x) => x.id === id)) pendingSel.delete(id); });
  if (meta) meta.textContent = items.length ? ('共 ' + items.length + ' 个待处理文件') : '还没有待处理文件';

  if (!items.length) {
    body.appendChild(emptyState('待处理库是空的'));
    return;
  }

  /* 批量工具条 */
  const bar = document.createElement('div');
  bar.className = 'pd-bar';
  const all = document.createElement('label');
  all.className = 'pd-all';
  const chk = document.createElement('input');
  chk.type = 'checkbox';
  chk.checked = live.length > 0 && pendingSel.size === live.length;
  chk.onchange = () => {
    pendingSel.clear();
    if (chk.checked) live.forEach((x) => pendingSel.add(x.id));
    renderPending(panelBody, panelMeta);
  };
  all.appendChild(chk);
  all.appendChild(document.createTextNode('全选'));
  bar.appendChild(all);

  const noteAll = document.createElement('textarea');
  noteAll.className = 'pd-note-all';
  noteAll.rows = 1;
  noteAll.placeholder = '统一备注';
  const growAll = () => { noteAll.style.height = 'auto'; noteAll.style.height = Math.min(72, Math.max(26, noteAll.scrollHeight)) + 'px'; };
  noteAll.addEventListener('input', growAll);
  setTimeout(growAll, 30);
  bar.appendChild(noteAll);

  const act = async (op, extra) => {
    const ids = Array.from(pendingSel);
    if (!ids.length) return toast('先勾选文件');
    const note = noteAll.value.trim();
    const btnText = { analyze: '交给 AI 处理中…', apply: '批量归档中…', delete: '删除中…' }[op];
    toast(btnText);
    const r = await fetch('/api/pending/batch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify(Object.assign({ ids, op, note }, extra || {})),
    }).then((x) => x.json());
    if (r.error) return toast(r.error);
    pendingSel.clear();
    toast(op === 'analyze' ? ('已交给 AI：' + r.done + ' 个' + (r.failed ? '，失败 ' + r.failed : ''))
      : op === 'apply' ? ('已归档 ' + r.done + ' 个' + (r.failed ? '，失败 ' + r.failed : ''))
      : ('已删除 ' + r.done + ' 个'));
    refreshDock();
    renderPending(panelBody, panelMeta);
  };

  const bAI = document.createElement('button');
  bAI.className = 'btn primary small';
  bAI.textContent = '全部交给 AI';
  bAI.onclick = () => act('analyze');
  const bApply = document.createElement('button');
  bApply.className = 'btn ghost small';
  bApply.textContent = '批量设置…';
  bApply.onclick = () => {
    if (!pendingSel.size) return toast('先勾选文件');
    showBatchSetDialog(panelBody, panelMeta, noteAll.value.trim());
  };
  const bDel = document.createElement('button');
  bDel.className = 'btn ghost small danger pd-del';
  bDel.textContent = '删除所选';
  bDel.onclick = async () => {
    if (!pendingSel.size) return toast('先勾选文件');
    if (!(await pgConfirm('从待处理库删除选中的 ' + pendingSel.size + ' 个文件？（不会动已归档的文件）', true))) return;
    act('delete');
  };
  bar.appendChild(bAI);
  bar.appendChild(bApply);
  body.appendChild(bar);
  body.appendChild(bDel);

  /* 每条：勾选 + 名称 + 状态 + 备注 + 省略号 */
  items.forEach((it) => {
    const row = document.createElement('div');
    row.className = 'pd-row' + (it.status === 'applied' ? ' applied' : '') + (pendingSel.has(it.id) ? ' sel' : '');

    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'pd-chk';
    box.checked = pendingSel.has(it.id);
    box.disabled = it.status === 'applied';
    box.onchange = () => {
      if (box.checked) pendingSel.add(it.id); else pendingSel.delete(it.id);
      row.classList.toggle('sel', box.checked);
    };

    const main = document.createElement('div');
    main.className = 'pd-main';
    const statusText = { new: '待分析', analyzing: '分析中', analyzed: '已分析', applied: '已归档', error: '需要处理' }[it.status] || it.status;
    main.innerHTML = '<div class="pd-name" title="' + esc2(it.name) + '">' + esc2(it.name) + '</div>';

    const sub = document.createElement('div');
    sub.className = 'pd-sub';
    const badge = document.createElement('span');
    badge.className = 'pc-badge';
    badge.textContent = statusText;
    const size = document.createElement('span');
    size.className = 'pc-size';
    size.textContent = fsize(it.size);
    sub.appendChild(badge);
    sub.appendChild(size);

    const dots = document.createElement('button');
    dots.className = 'pd-dots';
    dots.textContent = '⋯';
    dots.title = '单独设置';
    dots.onclick = () => showPendingDialog(it, panelBody, panelMeta);
    sub.appendChild(dots);
    main.appendChild(sub);
    if (it.error) main.appendChild(div('pc-err', it.error));

    row.appendChild(box);
    row.appendChild(main);
    body.appendChild(row);
  });
}

/* 单条：详细设置弹窗 */
function showPendingDialog(it, panelBody, panelMeta) {
  const mask = document.createElement('div');
  mask.className = 'pg-mask';
  const box = document.createElement('div');
  box.className = 'pg-dlg';
  box.innerHTML = '<h3>' + esc2(it.name) + '</h3>'
    + '<div class="pg-dlg-sub">' + fsize(it.size) + ' · 状态：' + esc2(it.status) + '</div>'
    + '<div class="pg-dlg-body">'
    + '<label class="pd-f"><span>项目</span><select id="pd-d-project" class="pg-mini"></select></label>'
    + '<label class="pd-f"><span>卡片类型</span><select id="pd-d-type" class="pg-mini"></select></label>'
    + '<label class="pd-f"><span>标题</span><input id="pd-d-title" class="pg-mini"></label>'
    + '<label class="pd-f"><span>摘要</span><input id="pd-d-sum" class="pg-mini"></label>'
    + '<label class="pd-f"><span>备注</span><input id="pd-d-note" class="pg-mini" value="' + esc2(it.note || '') + '"></label>'
    + '</div>'
    + '<div class="pg-dlg-actions">'
    + '<button class="btn ghost small" data-a="ai">让 AI 判断</button>'
    + '<button class="btn primary small" data-a="apply">归档并长卡</button>'
    + '<button class="btn ghost small" data-a="del">移除</button>'
    + '<button class="btn ghost small" data-a="close">关闭</button>'
    + '</div>';
  mask.appendChild(box);
  document.body.appendChild(mask);
  const proj = box.querySelector('#pd-d-project');
  (S.projects || []).forEach((p) => {
    const o = document.createElement('option');
    o.value = p.id; o.textContent = p.name;
    if ((it.analysis && it.analysis.project) === p.id) o.selected = true;
    proj.appendChild(o);
  });
  const type = box.querySelector('#pd-d-type');
  [['decision', '决策'], ['plan', '方案'], ['retro', '复盘'], ['doc', '资料'], ['data', '数据'], ['code', '代码'], ['output', '产出']].forEach(([v, l]) => {
    const o = document.createElement('option'); o.value = v; o.textContent = l;
    if ((it.analysis && it.analysis.type) === v) o.selected = true;
    type.appendChild(o);
  });
  const t = box.querySelector('#pd-d-title');
  t.value = (it.analysis && it.analysis.title) || String(it.name).split('/').pop().replace(/\.[^.]+$/, '');
  const s = box.querySelector('#pd-d-sum');
  s.value = (it.analysis && it.analysis.summary) || '';
  const nt = box.querySelector('#pd-d-note');

  const close = () => { mask.remove(); renderPending(panelBody, panelMeta); refreshDock(); };
  box.querySelector('[data-a="close"]').onclick = close;
  box.querySelector('[data-a="del"]').onclick = async () => {
    await fetch('/api/pending/' + encodeURIComponent(it.id), { method: 'DELETE', credentials: 'same-origin' });
    close();
  };
  box.querySelector('[data-a="ai"]').onclick = async () => {
    const btn = box.querySelector('[data-a="ai"]');
    btn.disabled = true; btn.textContent = '分析中…';
    await fetch('/api/pending/' + encodeURIComponent(it.id), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', body: JSON.stringify({ note: nt.value }),
    });
    const r = await fetch('/api/pending/' + encodeURIComponent(it.id) + '/analyze', { method: 'POST', credentials: 'same-origin' }).then((x) => x.json());
    if (r.error) toast(r.error);
    else toast(r.autoApplied ? 'AI 已自动归档' : 'AI 已判断，请确认后归档');
    close();
  };
  box.querySelector('[data-a="apply"]').onclick = async () => {
    const r = await fetch('/api/pending/' + encodeURIComponent(it.id) + '/apply', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ project: proj.value, type: type.value, title: t.value, summary: s.value }),
    }).then((x) => x.json());
    if (r.error) return toast(r.error);
    toast('已生成卡片');
    close();
    try { await refreshState(); rebuild(true); } catch (e) {}
  };
}

/* 批量归档：统一项目/类型 + 统一备注 */
function showBatchSetDialog(panelBody, panelMeta, note) {
  const mask = document.createElement('div');
  mask.className = 'pg-mask';
  const box = document.createElement('div');
  box.className = 'pg-dlg';
  const n = pendingSel.size;
  box.innerHTML = '<h3>批量设置 ' + n + ' 个文件</h3>'
    + '<div class="pg-dlg-sub">这些设置会作为 AI 的判断依据，不会立刻建卡；留空表示交给 AI</div>'
    + '<div class="pg-dlg-body">'
    + '<label class="pd-f"><span>统一项目</span><select id="pb-project" class="pg-mini"><option value="">（不设置）</option></select></label>'
    + '<label class="pd-f"><span>统一类型</span><select id="pb-type" class="pg-mini"><option value="">（不设置）</option>'
    + '<option value="decision">决策</option><option value="plan">方案</option><option value="retro">复盘</option>'
    + '<option value="doc">资料</option><option value="data">数据</option><option value="code">代码</option><option value="output">产出</option></select></label>'
    + '</div>'
    + '<div class="pg-dlg-actions"><button class="btn primary small" data-a="go">保存设置</button>'
    + '<button class="btn ghost small" data-a="close">取消</button></div>';
  mask.appendChild(box);
  document.body.appendChild(mask);
  const proj = box.querySelector('#pb-project');
  (S.projects || []).forEach((p) => {
    const o = document.createElement('option'); o.value = p.id; o.textContent = p.name; proj.appendChild(o);
  });
  box.querySelector('[data-a="close"]').onclick = () => mask.remove();
  box.querySelector('[data-a="go"]').onclick = async () => {
    const ids = Array.from(pendingSel);
    const r = await fetch('/api/pending/batch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ ids, op: 'set', note: note || '', project: proj.value || null, type: box.querySelector('#pb-type').value || null }),
    }).then((x) => x.json());
    mask.remove();
    if (r.error) return toast(r.error);
    toast('已设置 ' + r.done + ' 个文件的归档建议');
    renderPending(panelBody, panelMeta);
  };
}

/* 文件右键菜单：下载 / 改名 / 历史 / 删除 */
function showFileMenu(x, y, f) {
  const old = document.getElementById('pg-file-menu');
  if (old) old.remove();
  const m = document.createElement('div');
  m.id = 'pg-file-menu';
  m.className = 'pg-ctx';
  m.style.left = Math.min(x, window.innerWidth - 170) + 'px';
  m.style.top = Math.min(y, window.innerHeight - 190) + 'px';

  const item = (label, fn, danger) => {
    const d = document.createElement('div');
    d.className = 'pg-ctx-i' + (danger ? ' danger' : '');
    d.textContent = label;
    d.onclick = () => { m.remove(); fn(); };
    m.appendChild(d);
  };

  item('打开', () => openFileById(f));
  item('下载', () => {
    const a = document.createElement('a');
    a.href = rawUrl(f.id) + '?download=1';
    a.setAttribute('download', f.name);
    document.body.appendChild(a); a.click(); a.remove();
  });
  item('改名 / 移动', async () => {
    const v = await pgDialog({ title: '改名 / 移动', sub: f.path, fields: [{ key: 'p', label: '新路径', value: f.path }], okText: '保存' });
    if (!v) return;
    const to = String(v.p || '').trim();
    if (!to || to === f.path) return;
    const r = await fetch('/api/files/' + encodeURIComponent(f.id), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', body: JSON.stringify({ path: to }),
    }).then((x) => x.json());
    if (r.error) return toast(r.error);
    toast('已改名');
    renderFiles();
    try { if (window.renderFolderTree) renderFolderTree(true); } catch (e) {}
  });
  item('历史版本', async () => {
    const d2 = await fetch('/api/files/' + encodeURIComponent(f.id), { credentials: 'same-origin' }).then((x) => x.json());
    if (d2.error) return toast(d2.error);
    const lines = (d2.events || []).map((ev) =>
      '<div class="fb-ev"><b>' + esc2(ev.action) + '</b> · ' + esc2(ev.actor || '-') + ' · ' + esc2(String(ev.at).replace('T', ' ').slice(0, 16))
      + (ev.pathAfter && ev.pathAfter !== ev.pathBefore ? ' · ' + esc2(ev.pathAfter) : '') + '</div>').join('');
    showFilesDialog('文件历史 · ' + f.name,
      '<div class="fb-evs">' + (lines || '<div class="pg-tip">没有记录</div>') + '</div>'
      + '<div class="pg-tip" style="margin-top:8px">版本：' + (d2.versions || []).length + ' 个</div>');
  });
  item('删除', async () => {
    const warn = f.refs ? ('　注意：它被 ' + f.refs + ' 条记录引用，删除后这些引用会变成「出处失效」。') : '';
    const okDel = await pgConfirm('删除「' + f.name + '」？' + warn + '　删除后可在回收站恢复。', true);
    if (!okDel) return;
    const r = await fetch('/api/files/' + encodeURIComponent(f.id), { method: 'DELETE', credentials: 'same-origin' }).then((x) => x.json());
    if (r.error) return toast(r.error);
    toast('已移到回收站');
    renderFiles();
    try { if (window.renderFolderTree) renderFolderTree(true); } catch (e) {}
  }, true);

  document.body.appendChild(m);
  const close = (ev) => {
    if (ev && m.contains(ev.target)) return;
    m.remove();
    document.removeEventListener('mousedown', close);
    document.removeEventListener('scroll', close, true);
  };
  setTimeout(() => {
    document.addEventListener('mousedown', close);
    document.addEventListener('scroll', close, true);
  }, 0);
}

/* ================= 收件箱：AI 分类进度 + 待归类文件 ================= */
function renderPendingPage(box) {
  box.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'pg-page-sec';
  wrap.innerHTML = '<div class="inbox-head" id="inbox-head"><span class="inbox-spin"></span><span id="inbox-head-txt">正在读取收件箱…</span></div>'
    + '<div class="inbox-decisions" id="inbox-decisions"></div>'
    + '<div class="inbox-list" id="inbox-list"></div>'
    + '<div class="pg-tip" id="inbox-meta"></div>';
  box.appendChild(wrap);

  async function paint() {
    if (!document.body.contains(wrap)) return;
    let st = null;
    try { st = await fetch('/api/ai/inbox', { credentials: 'same-origin' }).then((r) => r.json()); } catch (e) {}
    const head = wrap.querySelector('#inbox-head');
    const headTxt = wrap.querySelector('#inbox-head-txt');
    const pending = st ? Number(st.pending || 0) : 0;
    const running = !!(st && st.running);
    if (running || pending > 0) {
      head.classList.add('on');
      headTxt.textContent = st.current ? ('AI 正在读取：' + st.current + '（剩余 ' + (pending || 1) + '）') : ('AI 正在整理收件箱（剩余 ' + (pending || 1) + '）');
    } else {
      head.classList.remove('on');
      headTxt.textContent = '收件箱为空，拖入文件后 AI 会自动分类';
    }
    const dec = wrap.querySelector('#inbox-decisions');
    const items = (st && st.decisions) || [];
    dec.innerHTML = items.slice(0, 5).map(function (x) {
      return '<div class="inbox-dec">· ' + esc2(x.name || '') + ' → <b>' + esc2(x.folder || '') + '</b>' + (x.reason ? '<span>' + esc2(x.reason) + '</span>' : '') + '</div>';
    }).join('');

    let files = [];
    try {
      const d = await fetch('/api/files?project=' + encodeURIComponent(curProject) + '&dir=' + encodeURIComponent('00_收件箱'), { credentials: 'same-origin' }).then((r) => r.json());
      files = (d.items || d.files || []).filter(function (f) { return f && (f.kind === 'file' || f.kind === 'link' || !f.isDir); });
    } catch (e) {}
    const list = wrap.querySelector('#inbox-list');
    list.innerHTML = '';
    if (!files.length) {
      const tip = document.createElement('div');
      tip.className = 'pg-tip';
      tip.textContent = '收件箱里没有文件';
      list.appendChild(tip);
    } else {
      files.forEach(function (f) {
        const row = document.createElement('div');
        row.className = 'inbox-row';
        row.innerHTML = '<span class="inbox-name">' + esc2(f.name || f.path || '') + '</span><span class="inbox-size">' + (f.size ? fsize(f.size) : '') + '</span>';
        row.onclick = function () { try { openFileById(f); } catch (e) {} };
        list.appendChild(row);
      });
    }
    const meta = wrap.querySelector('#inbox-meta');
    if (meta) meta.textContent = '待处理 ' + pending + ' 个 · 已自动分类 ' + (st && st.moved ? st.moved : 0) + ' 个';
  }

  paint();
  const timer = setInterval(function () {
    if (!document.body.contains(wrap)) { clearInterval(timer); return; }
    paint();
  }, 2000);
  setTimeout(function () { if (!document.body.contains(wrap)) clearInterval(timer); }, 1000 * 60 * 30);
}

function ensureDock() {
  return document.getElementById('rail-pending') || null;
}

async function refreshDock() {
  try {
    const r = await fetch('/api/ai/inbox', { credentials: 'same-origin' }).then((x) => x.json());
    const n = Number(r && r.pending || 0);
    const el = document.getElementById('pending-n');
    if (el) {
      el.textContent = n ? String(n) : '';
      el.title = r && r.running ? 'AI 正在分类收件箱' : (n ? (n + ' 个文件等待 AI 分类') : '收件箱为空');
    }
    const dock = document.getElementById('rail-pending');
    if (dock) {
      const busy = !!(r && (r.running || n > 0));
      dock.classList.toggle('inbox-busy', busy);
      const ic = dock.querySelector('i');
      if (ic) {
        if (!ic.dataset.orig) ic.dataset.orig = ic.textContent;
        ic.textContent = busy ? '◌' : ic.dataset.orig;
      }
      const lb = dock.querySelector('.inbox-label');
      if (lb) lb.textContent = busy ? '正在处理中' : '收件箱';
    }
  } catch (e) {}
}

/* 客户端诊断上报（拖拽之类拿不到错误的地方用它） */
function reportClient(kind, data) {
  try {
    fetch('/api/clientlog', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', body: JSON.stringify({ kind, data }),
    });
  } catch (e) {}
}

/* 把拖进来的目录递归展开成文件列表（支持整个文件夹） */
async function collectDropped(dt) {
  const items = dt && dt.items ? Array.prototype.slice.call(dt.items) : [];
  const out = [];
  const readAll = (reader) => new Promise((resolve) => {
    const acc = [];
    const step = () => reader.readEntries((batch) => {
      if (!batch.length) return resolve(acc);
      acc.push.apply(acc, batch);
      step();
    }, () => resolve(acc));
    step();
  });
  const walk = async (entry, prefix) => {
    if (!entry) return;
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej)).catch(() => null);
      if (file) { try { file.__relPath = prefix + file.name; } catch (e) {} out.push(file); }
      return;
    }
    if (entry.isDirectory) {
      if (out.length > 300) return;
      const kids = await readAll(entry.createReader());
      for (const k of kids) await walk(k, prefix + entry.name + '/');
    }
  };
  for (const it of items) {
    const entry = it.webkitGetAsEntry ? it.webkitGetAsEntry() : null;
    if (entry) await walk(entry, '');
  }
  return out;
}

/* 全局投放层已废弃：拖拽由具体落点处理（聊天/流程图/文件区），
   只有 AI 处理完仍不确定归属的文件才会进待处理库 */
function initDropOverlay() { /* no-op */ }

/* 文件飞向左下角停靠点的过渡动画 */
function flyToDock(files, x, y) {
  const dock = ensureDock();
  if (!dock) { uploadToPending(files); return; }
  const target = dock.getBoundingClientRect();
  const chip = document.createElement('div');
  chip.className = 'pg-fly';
  chip.textContent = files.length > 1 ? (files.length + ' 个文件') : files[0].name;
  chip.style.left = (x || window.innerWidth / 2) + 'px';
  chip.style.top = (y || window.innerHeight / 2) + 'px';
  document.body.appendChild(chip);
  const dx = target.left + target.width / 2 - (x || window.innerWidth / 2);
  const dy = target.top + target.height / 2 - (y || window.innerHeight / 2);
  requestAnimationFrame(() => {
    chip.style.transform = 'translate(' + dx + 'px,' + dy + 'px) scale(.35)';
    chip.style.opacity = '0.15';
  });
  setTimeout(() => {
    try { chip.remove(); } catch (e) {}
    try { dock.classList.add('pulse'); setTimeout(() => dock.classList.remove('pulse'), 600); } catch (e) {}
    try { uploadToPending(files); } catch (e) { reportClient('flyerr', { msg: String((e && e.message) || e) }); }
  }, 620);
}

/* 目录右键菜单 */
function showDirMenu(x, y, dir) {
  const old = document.getElementById('pg-file-menu');
  if (old) old.remove();
  const m = document.createElement('div');
  m.id = 'pg-file-menu';
  m.className = 'pg-ctx';
  m.style.left = Math.min(x, window.innerWidth - 170) + 'px';
  m.style.top = Math.min(y, window.innerHeight - 140) + 'px';
  const item = (label, fn) => {
    const d = document.createElement('div');
    d.className = 'pg-ctx-i';
    d.textContent = label;
    d.onclick = () => { m.remove(); fn(); };
    m.appendChild(d);
  };
  item('打开', () => { filesState.dir = dir.path; renderFiles(); });
  item('改名 / 移动', async () => {
    const v = await pgDialog({ title: '目录改名 / 移动', sub: dir.path, fields: [{ key: 'p', label: '新路径', value: dir.path }], okText: '保存' });
    if (!v) return;
    const to = String(v.p || '').trim();
    if (!to || to === dir.path) return;
    const r = await fetch('/api/folders', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ project: curProject, from: dir.path, to }),
    }).then((x) => x.json());
    if (r.error) return toast(r.error);
    toast('已移动 ' + r.affected + ' 项');
    renderFiles();
  });
  document.body.appendChild(m);
  const close = (ev) => { if (ev && m.contains(ev.target)) return; m.remove(); document.removeEventListener('mousedown', close); };
  setTimeout(() => document.addEventListener('mousedown', close), 0);
}

/* 右栏「待归类」：只针对当前项目 */
async function renderInboxPanel() {
  const body = document.getElementById('inbox-body');
  const meta = document.getElementById('inbox-meta');
  if (!body) return;
  body.innerHTML = '<div class="pg-tip">加载中…</div>';
  const d = await fetch('/api/inbox?project=' + encodeURIComponent(curProject || ''), { credentials: 'same-origin' })
    .then((x) => x.json()).catch(() => ({}));
  body.innerHTML = '';
  if (d.error) { body.appendChild(div('pg-tip err', d.error)); return; }
  const b = d.buckets || {};
  const all = [].concat(b.noSource || [], b.brokenSource || [], b.noSummary || []);
  if (meta) meta.textContent = '当前项目 · 共 ' + all.length + ' 处待补';
  if (!all.length) { body.appendChild(inboxNone('都补齐了')); return; }
  all.forEach((x) => {
    const row = document.createElement('div');
    row.className = 'res-row';
    row.style.cursor = 'pointer';
    row.innerHTML = '<span class="res-name">' + esc2(x.title || x.id) + '</span>'
      + '<span class="res-size">' + esc2(x.date || '') + '</span>';
    row.onclick = () => gotoNode(x.id);
    body.appendChild(row);
  });
}

/* 全局关闭浮层菜单（导出菜单、卡片右键、文件右键） */
function closeAllMenus() {
  document.querySelectorAll('.pg-menu').forEach((n) => n.remove());
  const fm = document.getElementById('pg-file-menu');
  if (fm) fm.remove();
}
document.addEventListener('mousedown', (e) => {
  document.querySelectorAll('.pg-menu').forEach((m) => { if (!m.contains(e.target)) m.remove(); });
  const fm = document.getElementById('pg-file-menu');
  if (fm && !fm.contains(e.target)) fm.remove();
}, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAllMenus(); });
window.addEventListener('scroll', () => closeAllMenus(), true);
window.addEventListener('resize', () => closeAllMenus());
window.addEventListener('DOMContentLoaded', function () { setTimeout(bindSearchBox, 200); });

/* 批量操作菜单（Ctrl/Shift 多选后右键） */
function showBatchMenu(x, y, ids) {
  const old = document.getElementById('pg-file-menu');
  if (old) old.remove();
  const m = document.createElement('div');
  m.id = 'pg-file-menu';
  m.className = 'pg-ctx';
  m.style.left = Math.min(x, window.innerWidth - 190) + 'px';
  m.style.top = Math.min(y, window.innerHeight - 160) + 'px';
  const head = document.createElement('div');
  head.className = 'pg-ctx-h';
  head.textContent = '已选 ' + ids.length + ' 个文件';
  m.appendChild(head);
  const item = (label, fn, danger) => {
    const d = document.createElement('div');
    d.className = 'pg-ctx-i' + (danger ? ' danger' : '');
    d.textContent = label;
    d.onclick = () => { m.remove(); fn(); };
    m.appendChild(d);
  };
  item('全部下载', () => {
    ids.forEach((id, i) => setTimeout(() => {
      const a = document.createElement('a');
      a.href = '/api/files/' + encodeURIComponent(id) + '/raw?download=1';
      document.body.appendChild(a); a.click(); a.remove();
    }, i * 300));
  });
  item('全部移入回收站', async () => {
    if (!(await pgConfirm('把选中的 ' + ids.length + ' 个文件移入回收站？', true))) return;
    let ok = 0, fail = 0;
    for (const id of ids) {
      const r = await fetch('/api/files/' + encodeURIComponent(id), { method: 'DELETE', credentials: 'same-origin' }).then((x) => x.json()).catch(() => ({}));
      if (r.error) fail++; else ok++;
    }
    filesState.sel = new Set();
    toast('已删除 ' + ok + (fail ? '，失败 ' + fail : ''));
    renderFiles();
    try { if (window.renderFolderTree) renderFolderTree(true); } catch (e) {}
  }, true);
  document.body.appendChild(m);
}

/* ================= 上传到待处理库 ================= */
let pendingBusy = false;
async function uploadToPending(files) {
  reportClient('upload-start', { count: files ? files.length : -1, busy: pendingBusy });
  if (!files || !files.length || pendingBusy) return;
  pendingBusy = true;
  let ok = 0, fail = 0, i = 0, firstErr = '';
  for (const f of files) {
    i++;
    try {
      const r = await fetch('/api/pending/upload', {
        method: 'POST', credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-File-Name': encodeURIComponent(f.name),
          'X-File-Path': encodeURIComponent(f.__relPath || f.name),
        },
        body: f,
      }).then((x) => x.json());
      if (r && r.error) { fail++; if (!firstErr) firstErr = r.error; }
      else ok++;
    } catch (e) {
      fail++;
      if (!firstErr) firstErr = String((e && e.message) || e);
    }
  }
  pendingBusy = false;
  reportClient('upload', { ok, fail, firstErr });
  if (fail && !ok) toast('上传失败：' + (firstErr || '原因不明'));
  else toast('已收进待处理库：' + ok + (fail ? '，失败 ' + fail : ''));
  refreshDock();
  openPageTab('pending');
  try { if (typeof renderPendingPage === 'function') renderPendingPage(document.getElementById('pv-body')); } catch (e) {}
}

/* ================= 自绘弹窗（替代浏览器 prompt/confirm/alert） ================= */
function pgDialog(opts) {
  return new Promise((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'pg-mask';
    const box = document.createElement('div');
    box.className = 'pg-dlg pg-dlg2';
    const fields = opts.fields || [];
    box.innerHTML = '<h3>' + esc2(opts.title || '') + '</h3>'
      + (opts.sub ? '<div class="pg-dlg-sub">' + esc2(opts.sub) + '</div>' : '')
      + '<div class="pg-dlg-body">' + fields.map((f) => {
        const id = 'dlg-' + f.key;
        if (f.type === 'select') {
          return '<label class="pd-f"><span>' + esc2(f.label) + '</span><select id="' + id + '" class="pg-mini">'
            + (f.options || []).map((o) => '<option value="' + esc2(o.value) + '"' + (String(o.value) === String(f.value) ? ' selected' : '') + '>' + esc2(o.label) + '</option>').join('')
            + '</select></label>';
        }
        if (f.type === 'textarea') {
          return '<label class="pd-f pd-f-tall"><span>' + esc2(f.label) + '</span><textarea id="' + id + '" rows="3" class="pg-mini">' + esc2(f.value || '') + '</textarea></label>';
        }
        if (f.type === 'checkbox') {
          return '<label class="pd-f pd-f-chk"><input type="checkbox" id="' + id + '"' + (f.value ? ' checked' : '') + '><span>' + esc2(f.label) + '</span></label>';
        }
        return '<label class="pd-f"><span>' + esc2(f.label) + '</span><input id="' + id + '" class="pg-mini" type="' + (f.type || 'text') + '" value="' + esc2(f.value || '') + '" placeholder="' + esc2(f.placeholder || '') + '"></label>';
      }).join('') + '</div>'
      + '<div class="pg-dlg-actions">'
      + '<button class="btn ' + (opts.danger ? 'ghost' : 'primary') + ' small" data-a="ok">' + esc2(opts.okText || '确定') + '</button>'
      + '<button class="btn ghost small" data-a="cancel">' + esc2(opts.cancelText || '取消') + '</button>'
      + '</div>';
    mask.appendChild(box);
    document.body.appendChild(mask);

    const values = () => {
      const out = {};
      fields.forEach((f) => {
        const el = box.querySelector('#dlg-' + f.key);
        if (!el) return;
        out[f.key] = f.type === 'checkbox' ? el.checked : el.value;
      });
      return out;
    };
    const done = (v) => { mask.remove(); resolve(v); };
    box.querySelector('[data-a="ok"]').onclick = () => done(values());
    box.querySelector('[data-a="cancel"]').onclick = () => done(null);
    mask.onclick = (e) => { if (e.target === mask) done(null); };
    const first = box.querySelector('.pg-mini');
    if (first) setTimeout(() => first.focus(), 40);
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA') { e.preventDefault(); done(values()); }
      if (e.key === 'Escape') done(null);
    });
  });
}

function pgPrompt(message, def) {
  return pgDialog({ title: message, fields: [{ key: 'v', label: '输入', value: def || '' }] }).then((r) => (r ? r.v : null));
}

function pgConfirm(message, danger) {
  return pgDialog({ title: '请确认', sub: message, danger: !!danger, okText: danger ? '删除' : '确定' }).then((r) => !!r);
}

function pgAlert(message) {
  return pgDialog({ title: message, okText: '知道了', cancelText: '关闭' }).then(() => null);
}

/* 左栏搜索：可跨项目 */
function doRailSearch(q, allProjects, onlySource) {
  const low = q.toLowerCase();
  const vn = (S.nodes || []).filter((n) => n.status !== 'deleted' && (allProjects || n.project === curProject));
  const hits = vn.filter((n) => (
    String(n.title || '').toLowerCase().indexOf(low) >= 0 ||
    String(n.summary || '').toLowerCase().indexOf(low) >= 0 ||
    String((n.extra && n.extra['理由']) || '').toLowerCase().indexOf(low) >= 0 ||
    String((n.source && n.source.excerpt) || '').toLowerCase().indexOf(low) >= 0
  ));
  window.__PG_NO_TAB__ = true;
  try { clearRightTabs(); } catch (e) {}
  switchRight('detail');
  const title = document.getElementById('p-title');
  const meta = document.getElementById('p-meta');
  const body = document.getElementById('p-body');
  if (title) title.textContent = '搜索：' + q;
  if (meta) meta.textContent = (allProjects ? '全部项目' : '当前项目') + ' · 命中 ' + hits.length + ' 条';
  if (!body) return;
  body.innerHTML = '';
  if (!hits.length) { body.appendChild(emptyState('没有命中', '换个关键词试试')); return; }
  hits.slice(0, 200).forEach((n) => {
    const row = document.createElement('div');
    row.className = 'res-row';
    row.style.cursor = 'pointer';
    const proj = (S.projects || []).find((p) => p.id === n.project);
    row.innerHTML = '<span class="res-name">' + esc2(n.title) + '</span>'
      + '<span class="res-size">' + esc2((allProjects && proj ? proj.name + ' · ' : '') + (n.content_at || '')) + '</span>';
    row.onclick = () => { if (n.project !== curProject) setProject(n.project); setTimeout(() => select(n.id), 80); };
    body.appendChild(row);
  });
}

/* ================= 节点详情（Web 版精简布局） ================= */
function renderDetailV2(n) {
  if (!n) return;
  try { showPanel(true); } catch (e) {}
  const title = document.getElementById('p-title');
  const meta = document.getElementById('p-meta');
  const body = document.getElementById('p-body');
  if (!body) return;
  if (title) title.textContent = n.title || '未命名';
  const proj = (S.projects || []).find((p) => p.id === n.project);
  if (meta) meta.textContent = [proj ? proj.name : '', TYPE_NAME[n.type] || n.type, n.content_at || '', n._step ? ('主线第 ' + n._step + '/' + n._steps + ' 步') : '']
    .filter(Boolean).join('　·　');

  body.innerHTML = '';

  /* 人 */
  const owner = String((n.extra && n.extra['负责人']) || n._createdByName || '-');
  const creator = String(n._createdByName || '-');
  const people = document.createElement('div');
  people.className = 'dt-people';
  people.innerHTML = '<span class="dt-p"><i>负责人</i>' + esc2(owner) + '</span>'
    + '<span class="dt-p"><i>创建人</i>' + esc2(creator) + '</span>'
    + '<span class="grow"></span>';
  const edit = document.createElement('button');
  edit.className = 'btn ghost small';
  edit.textContent = '修改';
  edit.onclick = () => editNodeDialog(n);
  people.appendChild(edit);
  body.appendChild(people);

  /* 简介 */
  body.appendChild(h4('简介'));
  const sum = String(n.summary || '').trim();
  const sumEl = div('dt-sum' + (sum ? '' : ' empty'), sum || '（还没有简介）');
  body.appendChild(sumEl);

  /* 关联文件：点一下就是双击文件的效果 */
  if (window.__PG_NODE_FILES__ && !window.__PG_NODE_FILES__.has(n.id)) {
    filesOfNode(n.id).then((fs0) => {
      window.__PG_NODE_FILES__.set(n.id, fs0 || []);
      if (selected === n.id && typeof renderDetailV2 === 'function') renderDetailV2(n);
    }).catch(() => { window.__PG_NODE_FILES__.set(n.id, []); });
  }
  const files = (window.__PG_NODE_FILES__ && window.__PG_NODE_FILES__.get(n.id)) || [];
  body.appendChild(h4('关联文件' + (files.length ? '（' + files.length + '）' : '')));
  if (!files.length) {
    body.appendChild(div('dt-file-none', '这条还没有挂文件'));
  } else {
    const list = document.createElement('div');
    list.className = 'dt-files';
    files.forEach((f) => {
      const row = document.createElement('div');
      row.className = 'dt-file';
      const isLink = f.kind === 'link';
      row.innerHTML = '<span class="dt-file-ic">' + (isLink ? '🔗' : '📄') + '</span><span class="dt-file-nm">' + esc2(f.name) + '</span>'
        + '<span class="dt-file-sz">' + (isLink ? '链接' : fsize(f.size)) + '</span>';
      row.title = isLink ? ('打开链接：' + (f.url || '')) : '点击打开（和文件页双击一样）';
      row.onclick = () => { if (isLink) window.open(String(f.url || ''), '_blank'); else openFileById(f); };
      list.appendChild(row);
    });
    body.appendChild(list);
    // 异步补一次真实数据
    filesOfNode(n.id).then((fs2) => {
      if (!fs2 || !fs2.length) return;
      if (JSON.stringify(fs2.map((x) => x.id)) === JSON.stringify(files.map((x) => x.id))) return;
      window.__PG_NODE_FILES__.set(n.id, fs2);
      if (selected === n.id) renderDetailV2(n);
    }).catch(() => {});
  }

  /* 前后节点 */
  const childOf = (x) => x.parent || (x.parents && x.parents[0]) || null;
  const parent = (S.nodes || []).find((x) => x.id === (n.parent || (n.parents && n.parents[0])));
  const next = (S.nodes || [])
    .filter((x) => x.project === n.project && x.status !== 'deleted' && childOf(x) === n.id)
    .sort((p, q) => String(p.content_at || '').localeCompare(String(q.content_at || '')))[0];
  const chain = document.createElement('div');
  chain.className = 'dt-chain';
  chain.innerHTML = '<div class="dt-chain-row"><i>上一步</i>'
    + (parent ? '<a href="javascript:void 0">' + esc2(parent.title) + '</a>' : '<span class="none">（这是起点）</span>') + '</div>'
    + '<div class="dt-chain-row"><i>下一步</i>'
    + (next ? '<a href="javascript:void 0">' + esc2(next.title) + '</a>' : '<span class="none">（还没接上）</span>') + '</div>';
  const links = chain.querySelectorAll('a');
  if (links[0] && parent) links[0].onclick = () => gotoNode(parent.id);
  if (links[1] && next) links[1].onclick = () => gotoNode(next.id);
  body.appendChild(chain);

  /* 设置信息 */
  body.appendChild(h4('设置信息'));
  const rows = [
    ['类型', TYPE_NAME[n.type] || n.type || '-'],
    ['状态', ({ active: '进行中', abandoned: '已放弃', superseded: '已取代', draft: '草稿' })[n.status] || n.status || '-'],
    ['日期', n.content_at || '-'],
    ['分支', n.branch || 'main'],
    ['ID', n.id],
  ];
  const kv = document.createElement('div');
  kv.className = 'dt-kv';
  rows.forEach(([k, v]) => {
    kv.innerHTML += '<div class="dt-k"><span>' + esc2(k) + '</span><b>' + esc2(String(v)) + '</b></div>';
  });
  body.appendChild(kv);
}

/* 修改卡片：所有字段在一个框里 */
async function editNodeDialog(n) {
  const v = await pgDialog({
    title: '修改卡片',
    sub: n.id,
    fields: [
      { key: 'title', label: '标题', value: n.title || '' },
      { key: 'type', label: '类型', type: 'select', value: n.type, options: [['decision', '决策'], ['plan', '方案'], ['retro', '复盘'], ['doc', '资料'], ['data', '数据'], ['code', '代码'], ['output', '产出']].map(([value, label]) => ({ value, label })) },
      { key: 'status', label: '状态', type: 'select', value: n.status || 'active', options: [{ value: 'active', label: '进行中' }, { value: 'abandoned', label: '已放弃' }, { value: 'superseded', label: '已取代' }, { value: 'draft', label: '草稿' }] },
      { key: 'content_at', label: '日期', type: 'date', value: (n.content_at || '').slice(0, 10) },
      { key: 'owner', label: '负责人', value: String((n.extra && n.extra['负责人']) || n._createdByName || '') },
      { key: 'summary', label: '简介', type: 'textarea', value: n.summary || '' },
      { key: 'reason', label: '理由', type: 'textarea', value: String((n.extra && n.extra['理由']) || '') },
    ],
    okText: '保存',
  });
  if (!v) return;
  if (!String(v.title || '').trim()) return toast('标题不能为空');
  const extra = Object.assign({}, n.extra || {});
  if (String(v.reason || '').trim()) extra['理由'] = String(v.reason).trim(); else delete extra['理由'];
  if (String(v.owner || '').trim()) extra['负责人'] = String(v.owner).trim(); else delete extra['负责人'];
  const patch = Object.assign({}, n, {
    title: String(v.title).trim(), type: v.type, status: v.status,
    content_at: v.content_at || n.content_at, summary: String(v.summary || ''), extra,
  });
  const r = await fetch('/api/nodes/' + encodeURIComponent(n.id), {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin', body: JSON.stringify({ node: patch, version: n._version }),
  }).then((x) => x.json());
  if (r.error) return toast(r.error);
  await refreshState();
  rebuild(true);
  select(n.id);
  toast('已保存');
}
window.__PG_DETAIL_V2__ = renderDetailV2;
window.__PG_NODE_FILES__ = new Map();

window.__PG_CAM_SET__ = function (dx, dy, k) {
  cam.x += dx || 0; cam.y += dy || 0;
  if (k) cam.k = k;
  saveCam();
  draw();
  return window.__PG_CAM_GET__();
};
window.__PG_CAM_GET__ = function () {
  return 'x=' + Math.round(cam.x) + ' y=' + Math.round(cam.y) + ' k=' + cam.k.toFixed(3) + ' saved=' + (localStorage.getItem('pg.cam.' + curProject) || 'none');
};

window.__PG_SWITCH__ = function (id) { setProject(id); };
window.__PG_PROJECTS__ = function () { return (S.projects || []).slice(); };

/* 相机自动落盘：800ms 检查一次，位置变了就写进当前项目的记忆 */
let camLastSig = '';
function camAutoTick() {
  try {
    const sig = curProject + '|' + Math.round(cam.x) + ',' + Math.round(cam.y) + ',' + cam.k.toFixed(3);
    if (curProject && sig !== camLastSig) {
      camLastSig = sig;
      saveCam(curProject);
    }
  } catch (e) {}
}
setInterval(camAutoTick, 800);
window.addEventListener('DOMContentLoaded', function () { setTimeout(camAutoTick, 1200); });

/* 搜索面板：点击左栏搜索入口打开 */
function openSearchPanel() {
  const mask = document.createElement('div');
  mask.className = 'pg-mask';
  const box = document.createElement('div');
  box.className = 'pg-dlg pg-dlg2 search-dlg';
  box.innerHTML = '<h3>搜索</h3>'
    + '<div class="pg-dlg-sub">在标题、简介、理由和原文摘录里找</div>'
    + '<div class="pg-dlg-body">'
    + '<label class="pd-f"><span>关键词</span><input id="sd-q" class="pg-mini" placeholder="例如：串口 / 放弃 / 8ms"></label>'
    + '<label class="pd-f"><span>范围</span><select id="sd-scope" class="pg-mini">'
    + '<option value="cur">当前项目</option><option value="all">全部项目</option></select></label>'
    + '<label class="pd-f pd-f-chk"><input type="checkbox" id="sd-src"><span>只看有原文的条目</span></label>'
    + '</div>'
    + '<div class="pg-dlg-actions"><button class="btn primary small" data-a="go">搜索</button>'
    + '<button class="btn ghost small" data-a="close">取消</button></div>';
  mask.appendChild(box);
  document.body.appendChild(mask);
  const q = box.querySelector('#sd-q');
  const scope = box.querySelector('#sd-scope');
  const onlySrc = box.querySelector('#sd-src');
  try { const last = localStorage.getItem('pg.search.scope'); if (last) scope.value = last; } catch (e) {}
  setTimeout(() => q.focus(), 40);
  const run = () => {
    const v = String(q.value || '').trim();
    if (!v) { q.focus(); return; }
    try { localStorage.setItem('pg.search.scope', scope.value); } catch (e) {}
    mask.remove();
    doRailSearch(v, scope.value === 'all', onlySrc.checked);
  };
  box.querySelector('[data-a="go"]').onclick = run;
  box.querySelector('[data-a="close"]').onclick = () => mask.remove();
  mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); run(); }
    if (e.key === 'Escape') mask.remove();
  });
}

/* 左栏搜索入口 */
window.addEventListener('DOMContentLoaded', function () {
  const open = document.getElementById('rail-search-open');
  if (open) open.onclick = openSearchPanel;
  document.addEventListener('keydown', function (e) {
    if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      openSearchPanel();
    }
  });
});

window.__PG_MEMBERS_DIALOGS__ = {
  applications: function () { openApplicationsDialog(); },
  fields: function () { openAccountFieldsDialog(function () {}); },
};

/* 账号标签控件：按类型渲染（下拉/数字/邮箱/文本） */
function fieldControlHtml(f, value, prefix) {
  const id = prefix + '-' + f.id;
  const fid = ' data-fid="' + esc2(f.id) + '"';
  const val = value == null ? '' : String(value);
  if (f.type === 'select') {
    const opts = (f.options || []);
    return '<select id="' + id + '" class="pg-mini"' + fid + '><option value="">请选择</option>'
      + opts.map((o) => '<option value="' + esc2(o) + '"' + (val === o ? ' selected' : '') + '>' + esc2(o) + '</option>').join('')
      + '</select>';
  }
  if (f.type === 'number') {
    return '<input id="' + id + '" class="pg-mini"' + fid + ' value="' + esc2(val) + '" inputmode="numeric"'
      + (f.length ? ' maxlength="' + f.length + '"' : '') + '>';
  }
  return '<input id="' + id + '" class="pg-mini"' + fid + ' value="' + esc2(val) + '">';
}

/* 审计记录里的"对象"名称：卡片标题 / 文件原名 / 项目名 */
function auditTargetTitle(it) {
  const nm = (S.nodes || []).find((k) => k.id === it.node_id);
  if (nm) return nm.title;
  const parse = (s) => { try { return JSON.parse(s || 'null'); } catch (e) { return null; } };
  for (const raw of [it.after_json, it.before_json]) {
    const o = parse(raw);
    if (o) {
      let cand = o.title || o.name || o.file || o.label || (o.node && o.node.title);
      if (!cand && o.path) cand = String(o.path).split('/').pop();
      if (cand) return String(cand);
    }
  }
  const pj = (S.projects || []).find((p) => p.id === it.project_id);
  if (pj) return pj.name;
  return '';
}


/* ================= 站内消息 ================= */
let msgState = { view: 'list', with: null, friendUser: null };
let __pgLastUnread = -1;
let __pgAudioCtx = null;
function pgBeep() {
  if (localStorage.getItem('pg.sound') === 'off') return;
  try {
    if (!__pgAudioCtx) __pgAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const ctx = __pgAudioCtx;
    if (ctx.state === 'suspended') ctx.resume();
    const t0 = ctx.currentTime;
    [880, 1320].forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0 + i * 0.13);
      g.gain.exponentialRampToValueAtTime(0.06, t0 + i * 0.13 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.13 + 0.16);
      o.connect(g); g.connect(ctx.destination);
      o.start(t0 + i * 0.13); o.stop(t0 + i * 0.13 + 0.2);
    });
  } catch (e) {}
}
async function refreshMsgsBadge() {
  try {
    const r = await fetch('/api/messages/unread', { credentials: 'same-origin' }).then((x) => x.json());
    const el = document.getElementById('msgs-n');
    const n = Number(r.unread || 0);
    if (el) { el.textContent = n ? String(n) : ''; el.title = n ? (n + ' 条未读消息') : ''; }
    if (__pgLastUnread >= 0 && n > __pgLastUnread) pgBeep();
    __pgLastUnread = n;
  } catch (e) {}
}
async function refreshMembersBadge() {
  try {
    if (!msgIsAdmin()) return;
    const r = await fetch('/api/users/pending', { credentials: 'same-origin' }).then((x) => x.json());
    const el = document.getElementById('members-n');
    if (!el) return;
    const n = (r.users || []).length;
    el.textContent = n ? String(n) : '';
    el.title = n ? (n + ' 个注册申请待审核') : '';
  } catch (e) {}
}
setInterval(() => { refreshMsgsBadge(); refreshMembersBadge(); if (window.__PG_THREAD_REFRESH__) window.__PG_THREAD_REFRESH__(); }, 6000);
window.addEventListener('focus', () => { refreshMsgsBadge(); refreshMembersBadge(); });
window.addEventListener('DOMContentLoaded', () => setTimeout(() => { refreshMembersBadge(); }, 1200));

function msgMe() { return (window.__PG_ME__ && window.__PG_ME__()) || {}; }
function msgIsAdmin() { return msgMe().isRoot || msgMe().role === 'admin'; }

async function renderMessagesPage(box) {
  box.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'msg-page';
  box.appendChild(wrap);
  if (msgState.view === 'friend' && msgState.friendUser) await paintMsgFriend(box, wrap, msgState.friendUser);
  else if (msgState.view === 'thread' && msgState.with) {
    await paintMsgThread(box, wrap);
    setTimeout(function () { try { if (window.__PG_THREAD_SCROLL_BOTTOM__) window.__PG_THREAD_SCROLL_BOTTOM__(); } catch (e) {} }, 120);
  }
  else await paintMsgList(box, wrap);
}

async function paintMsgList(box, wrap) {
  const d = await fetch('/api/messages/threads', { credentials: 'same-origin' }).then((x) => x.json()).catch(() => ({}));
  const threads = d.items || [];
  wrap.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'msg-listhead';
  head.textContent = '会话';
  wrap.appendChild(head);
  if (!threads.length) {
    wrap.appendChild(div('pg-tip', '还没有消息。到「成员」里点一个人，选「发消息」开始。'));
    return;
  }
  const list = document.createElement('div');
  list.className = 'msg-rows';
  wrap.appendChild(list);
  threads.forEach((t) => {
    const row = document.createElement('div');
    row.className = 'msg-item';
    const initial = String(t.user.name || t.user.email || '?').slice(0, 1);
    row.innerHTML = '<span class="mem-ava">' + esc2(initial) + '</span>'
      + '<span class="msg-item-main"><b>' + esc2(t.user.name || t.user.email) + '</b>'
      + '<span class="msg-item-last">' + esc2(msgPreviewText(t.last || '').slice(0, 60)) + '</span></span>'
      + '<span class="msg-item-meta">' + String(t.at || '').replace('T', ' ').slice(5, 16)
      + (t.unread ? '<i class="msg-unread">' + t.unread + '</i>' : '') + '</span>';
    row.onclick = () => {
      msgState.view = 'thread';
      msgState.with = { id: t.user.id, name: t.user.name || t.user.email, user: t.user };
      renderMessagesPage(box);
    };
    list.appendChild(row);
  });
  refreshMsgsBadge();
}

/* 选择聊天输入框：消息线程优先，其次 AI 提问框 */
function activeChatInput() {
  const mb = document.getElementById('msg-body');
  if (mb) return mb;
  return document.getElementById('ask-input');
}
function insertChatToken(token) {
  const inp = activeChatInput();
  if (!inp) return toast('先打开聊天或 AI 输入框');
  const cur = inp.value || '';
  const sep = cur && !/\s$/.test(cur) ? ' ' : '';
  inp.value = cur + sep + token + ' ';
  inp.focus();
  try { inp.dispatchEvent(new Event('input')); } catch (e) {}
}
window.__PG_INSERT_AT__ = insertChatToken;

/* 会话列表预览：把 [[file:id|名称]] 转成 @名称，避免显示原始标记 */
function msgPreviewText(body) {
  return String(body || '')
    .replace(/\[\[file:[^|\]]+\|([^\]]*)\]\]/g, function (m, name) { return '@' + (name || '文件'); })
    .replace(/\[\[dir:[^|\]]+\|([^\]]*)\]\]/g, function (m, name) { return '@' + (name || '文件夹'); });
}

/* 消息正文：@文件 / @文件夹 渲染成可点的蓝色胶囊 */
function msgBodyHtml(body) {
  let s = esc2(body || '');
  s = s.replace(/\[\[file:([^|\]]+)\|([^\]]*)\]\]/g, function (m0, id, name) {
    return '<span class="at-link" data-file="' + esc2(id) + '">@' + esc2(name || '文件') + '</span>';
  });
  s = s.replace(/\[\[dir:([^|\]]+)\|([^\]]*)\]\]/g, function (m0, dir, name) {
    return '<span class="at-link" data-dir="' + esc2(dir) + '">@' + esc2(name || dir) + '</span>';
  });
  return s;
}

/* 点击 @链接：跳到文件页对应目录并高亮 */
async function openFileAtToken(fileId) {
  try {
    const d = await fetch('/api/files/' + encodeURIComponent(fileId), { credentials: 'same-origin' }).then((r) => r.json());
    const f = d && d.file;
    if (!f) return toast('文件不存在或已被删除');
    if (f.deleted_at) return toast('这个文件在回收站里，已无法跳转');
    /* 文件可能属于别的项目：先切项目 */
    const pid = f.project_id || f.project || '';
    if (pid && pid !== curProject) {
      setProject(pid);
      for (let i = 0; i < 20; i++) {
        await new Promise(function (r) { setTimeout(r, 120); });
        if (curProject === pid) break;
      }
    }
    filesState.trash = false;
    const dir = String(f.path || '').indexOf('/') >= 0 ? String(f.path).slice(0, String(f.path).lastIndexOf('/')) : '';
    /* 先设好目录再切到文件页：switchRight 内部会渲染一次，如果先切再设目录会产生两次渲染竞态（旧目录后返回把行清空） */
    filesState.dir = dir;
    try { window.__PG_FILES_QUIET_UNTIL__ = Date.now() + 1800; } catch (e) {}
    switchRight('files', { skipFilesRender: true });
    await renderFiles();
    let row = null;
    for (let i = 0; i < 12; i++) {
      row = document.querySelector('.fb-row[data-file="' + f.id + '"]');
      if (row) break;
      await new Promise(function (r) { setTimeout(r, 100); });
    }
    if (!row) {
      /* 目录可能已变：退回上一级再试一次 */
      const up = dir.indexOf('/') >= 0 ? dir.slice(0, dir.lastIndexOf('/')) : '';
      if (up !== dir) {
        filesState.dir = up;
        await renderFiles();
        row = document.querySelector('.fb-row[data-file="' + f.id + '"]');
      }
    }
    if (row) {
      row.classList.add('sel', 'flash');
      row.scrollIntoView({ block: 'center' });
      setTimeout(function () { row.classList.remove('flash'); }, 1600);
    } else {
      toast('已切到文件页，但没找到该文件（可能已被移动或删除）');
    }
  } catch (e) { toast('打开文件失败'); }
}
async function openDirAtToken(dir) {
  switchRight('files');
  filesState.dir = String(dir || '').replace(/^\/+|\/+$/g, '');
  await renderFiles();
}

async function paintMsgThread(box, wrap) {
  const other = msgState.with;
  wrap.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'msg-thead';
  head.innerHTML = '<button class="msg-back" id="msg-back" title="返回会话列表">‹</button>'
    + '<b class="msg-name">' + esc2(other.name) + '</b>'
    + '<button class="btn ghost small" id="msg-sound" style="margin-left:auto" title="新消息提示音开关">' + (localStorage.getItem('pg.sound') === 'off' ? '🔕' : '🔔') + '</button>'
    + '<button class="btn ghost small" id="msg-friend">好友设置</button>';
  wrap.appendChild(head);
  head.querySelector('#msg-back').onclick = () => {
    msgState.view = 'list'; msgState.with = null; window.__PG_CHAT_INPUT__ = null; renderMessagesPage(box);
  };
  head.querySelector('#msg-sound').onclick = (e) => {
    const off = localStorage.getItem('pg.sound') === 'off';
    localStorage.setItem('pg.sound', off ? 'on' : 'off');
    e.currentTarget.textContent = off ? '🔔' : '🔕';
    toast(off ? '提示音已开启' : '提示音已静音');
  };
  head.querySelector('#msg-friend').onclick = async () => {
    try {
      const d = await fetch('/api/users', { credentials: 'same-origin' }).then((x) => x.json());
      const u = (d.users || []).find((x) => x.id === other.id);
      if (!u) return toast('找不到这个成员');
      msgState.friendUser = u; msgState.view = 'friend'; renderMessagesPage(box);
    } catch (e) { toast('读取成员信息失败'); }
  };

  const list = document.createElement('div');
  list.className = 'msg-list';
  wrap.appendChild(list);
  const r = await fetch('/api/messages?with=' + encodeURIComponent(other.id), { credentials: 'same-origin' })
    .then((x) => x.json()).catch(() => ({}));
  const items = r.items || [];
  const me = msgMe();
  if (!items.length) list.appendChild(div('pg-tip', '还没有消息，发一条通知吧'));
  const paintOne = (m) => {
    const mine = m.from_id === me.id;
    const b = document.createElement('div');
    b.className = 'msg-b ' + (mine ? 'mine' : 'other');
    const atts = Array.isArray(m.attach) ? m.attach : [];
    const imgs = atts.filter((x) => /^image\//.test(x.mime || ''));
    const files = atts.filter((x) => !/^image\//.test(x.mime || ''));
    let html = '';
    if (m.body) html += '<span class="msg-txt">' + msgBodyHtml(m.body) + '</span>';
    if (imgs.length) html += '<span class="msg-imgs">' + imgs.map((x) => '<a class="msg-img" href="/api/chat/attachments/' + encodeURIComponent(x.id) + '/raw" target="_blank" rel="noopener"><img src="/api/chat/attachments/' + encodeURIComponent(x.id) + '/raw" alt="' + esc2(x.name) + '"></a>').join('') + '</span>';
    if (files.length) html += '<span class="msg-files">' + files.map((x) => '<a class="msg-att" href="/api/chat/attachments/' + encodeURIComponent(x.id) + '/raw?download=1" target="_blank" rel="noopener" draggable="true" data-chat="' + esc2(x.id) + '" data-name="' + esc2(x.name) + '">📎 ' + esc2(x.name) + ' <i>' + fsize(x.size) + '</i></a>').join('') + '</span>';
    html += '<span class="msg-time">' + String(m.at || '').replace('T', ' ').slice(5, 16) + '</span>';
    b.innerHTML = html;
    b.querySelectorAll('.at-link[data-file]').forEach((el) => el.onclick = () => openFileAtToken(el.dataset.file));
    b.querySelectorAll('.at-link[data-dir]').forEach((el) => el.onclick = () => openDirAtToken(el.dataset.dir));
    b.querySelectorAll('[data-chat]').forEach((el) => {
      el.addEventListener('dragstart', (ev) => {
        ev.dataTransfer.setData('text/plain', 'pgchat:' + el.dataset.chat + ':' + el.dataset.name);
        ev.dataTransfer.effectAllowed = 'copy';
      });
    });
    list.appendChild(b);
  };
  items.forEach(paintOne);

  /* 输入区：附件队列 + 文本 + 发送 */
  const bar = document.createElement('div');
  bar.className = 'msg-input';
  bar.innerHTML = '<div class="msg-pending" id="msg-pending"></div>'
    + '<div class="msg-sendrow"><button class="btn ghost small msg-attach-btn" id="msg-attach" title="发送图片或文件">📎</button>'
    + '<textarea id="msg-body" rows="1" placeholder="输入消息，回车发送；可拖文件到这里"></textarea>'
    + '<button class="btn primary small" id="msg-send">发送</button></div>'
    + '<input type="file" id="msg-file" multiple hidden>';
  wrap.appendChild(bar);
  const ta = bar.querySelector('#msg-body');
  window.__PG_CHAT_INPUT__ = ta;
  let pending = [];
  let paintPending = () => {
    const box = bar.querySelector('#msg-pending');
    if (!box) return;
    box.innerHTML = pending.map((p, i) => {
      if (p.kind === 'image') return '<span class="msg-pend"><img src="' + p.preview + '" alt=""><b>' + esc2(p.name) + '</b><button data-x="' + i + '">×</button></span>';
      return '<span class="msg-pend file"><b>📎 ' + esc2(p.name) + '</b><i>' + fsize(p.size) + '</i><button data-x="' + i + '">×</button></span>';
    }).join('');
    box.querySelectorAll('[data-x]').forEach((x) => x.onclick = () => { pending.splice(Number(x.dataset.x), 1); paintPending(); });
  };
  const addLocalFiles = (files) => {
    Array.prototype.slice.call(files || []).forEach((f) => {
      const item = { kind: /^image\//.test(f.type) ? 'image' : 'file', name: f.name, size: f.size, file: f };
      if (item.kind === 'image') item.preview = URL.createObjectURL(f);
      pending.push(item);
    });
    paintPending();
  };
  window.__PG_MSG_ADD_FILES__ = addLocalFiles;
  const addMsgFileRef = (f) => {
    if (!window.__PG_MSG_REFS__) window.__PG_MSG_REFS__ = [];
    const name = String(f.name || '文件');
    if (!window.__PG_MSG_REFS__.some((x) => x.id === f.id)) window.__PG_MSG_REFS__.push({ id: f.id, name: name });
    const token = '@' + name + ' ';
    const start = ta.selectionStart != null ? ta.selectionStart : ta.value.length;
    const end = ta.selectionEnd != null ? ta.selectionEnd : ta.value.length;
    ta.value = ta.value.slice(0, start) + token + ta.value.slice(end);
    const pos = start + token.length;
    try { ta.setSelectionRange(pos, pos); } catch (e) {}
    ta.dispatchEvent(new Event('input'));
    ta.focus();
  };
  window.__PG_MSG_ADD_REF__ = addMsgFileRef;
  bar.querySelector('#msg-attach').onclick = () => bar.querySelector('#msg-file').click();
  bar.querySelector('#msg-file').onchange = (e) => { addLocalFiles(e.target.files); e.target.value = ''; };
  bar.querySelector('.msg-sendrow').addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); });
  bar.querySelector('.msg-sendrow').addEventListener('drop', async (e) => {
    e.preventDefault(); e.stopPropagation();
    const txt = String((e.dataTransfer && e.dataTransfer.getData('text/plain')) || '');
    if (txt.indexOf('pgfile:') === 0 || txt.indexOf('pgfiles:') === 0) {
      const items = [];
      if (txt.indexOf('pgfile:') === 0) {
        const parts = txt.split(':'); items.push({ id: parts[1] || '', path: parts.slice(2).join(':') });
      } else {
        txt.slice('pgfiles:'.length).split(';;').forEach(function (x) {
          const i = x.indexOf('|'); if (i >= 0) items.push({ id: x.slice(0, i), path: x.slice(i + 1) });
        });
      }
      let ok = 0;
      items.forEach(function (x) {
        if (!x.id) return;
        const nm = x.path && x.path.indexOf('/') >= 0 ? x.path.slice(x.path.lastIndexOf('/') + 1) : (x.path || '文件');
        try { addMsgFileRef({ id: x.id, name: nm }); ok++; } catch (e) {}
      });
      if (ok) toast('已 @ 引用 ' + ok + ' 个文件');
      return;
    }
    const fs2 = await filesFromDrop(e.dataTransfer);
    if (fs2.length) addLocalFiles(fs2);
    else toast('没有可发送的文件');
  });
  const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(132, Math.max(34, ta.scrollHeight)) + 'px'; };
  ta.addEventListener('input', grow); setTimeout(grow, 30);
  const send = async () => {
    let body = ta.value.trim();
    const has = pending.length > 0;
    const refs2 = window.__PG_MSG_REFS__ || [];
    refs2.forEach(function (r) { body = body.split('@' + r.name).join('[[file:' + r.id + '|' + r.name + ']]'); });
    if (!body && !has) return;
    const btn = bar.querySelector('#msg-send'); btn.disabled = true; btn.textContent = '发送中…';
    try {
      const ids = [];
      for (const p of pending) {
        const rr = await fetch('/api/chat/upload?name=' + encodeURIComponent(p.name), {
          method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(p.name) },
          credentials: 'same-origin', body: p.file,
        }).then((x) => x.json());
        if (rr.error) { toast(rr.error); continue; }
        ids.push(rr.id);
      }
      const rr = await fetch('/api/messages', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin', body: JSON.stringify({ to: other.id, body, attachments: ids }),
      }).then((x) => x.json());
      if (rr.error) { toast(rr.error); return; }
      pending = []; window.__PG_MSG_REFS__ = []; paintPending();
      await renderMessagesPage(box);
      setTimeout(() => { const t2 = document.getElementById('msg-body'); if (t2) { t2.focus(); } }, 60);
    } finally { btn.disabled = false; btn.textContent = '发送'; }
  };
  bar.querySelector('#msg-send').onclick = send;
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
  function scrollThreadBottom() {
    if (!list) return;
    list.scrollTop = list.scrollHeight;
    requestAnimationFrame(function () { list.scrollTop = list.scrollHeight; });
    setTimeout(function () { list.scrollTop = list.scrollHeight; }, 80);
    setTimeout(function () { list.scrollTop = list.scrollHeight; }, 240);
  }
  scrollThreadBottom();
  window.__PG_THREAD_SCROLL_BOTTOM__ = scrollThreadBottom;
  const refreshThread = async () => {
    if (document.getElementById('msg-body') !== ta) { window.__PG_THREAD_REFRESH__ = null; return; }
    try {
      const rr = await fetch('/api/messages?with=' + encodeURIComponent(other.id), { credentials: 'same-origin' }).then((x) => x.json());
      const items2 = rr.items || [];
      if (items2.length === list.querySelectorAll('.msg-b').length) return;
      list.innerHTML = '';
      items2.forEach(paintOne);
      scrollThreadBottom();
    } catch (e) {}
  };
  window.__PG_THREAD_REFRESH__ = refreshThread;
  refreshMsgsBadge();
}

/* 好友设置（消息页的下级界面，不弹窗） */
async function paintMsgFriend(box, wrap, u) {
  const me = msgMe();
  const admin = msgIsAdmin();
  const root = !!me.isRoot;
  let fields = [];
  let values = {};
  if (admin) {
    const d = await fetch('/api/users/' + encodeURIComponent(u.id) + '/fields', { credentials: 'same-origin' })
      .then((x) => x.json()).catch(() => ({}));
    fields = d.fields || [];
    values = d.values || {};
  }
  const roleName = { admin: '管理员', editor: '可编辑', viewer: '只读' }[u.role] || u.role;
  const canEdit = admin && !u.isRoot && (root || u.role !== 'admin');
  const canRole = admin && !u.isRoot && (root || u.role !== 'admin');
  const canDelete = admin && !u.isRoot && (root || u.role !== 'admin');

  wrap.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'msg-thead';
  head.innerHTML = '<button class="msg-back" id="fd-back" title="返回聊天">‹</button>'
    + '<b class="msg-name">好友设置</b>';
  wrap.appendChild(head);
  head.querySelector('#fd-back').onclick = () => {
    msgState.view = 'thread';
    renderMessagesPage(box);
  };

  const body = document.createElement('div');
  body.className = 'msg-friend';
  body.innerHTML = '<div class="pg-page-row"><label>姓名</label>'
    + (canEdit ? '<input id="fd-name" class="pg-mini" value="' + esc2(u.name || '') + '" maxlength="30">' : '<span>' + esc2(u.name || '-') + '</span>')
    + '</div>'
    + '<div class="pg-page-row"><label>账号</label><span>' + esc2(u.email || '-') + '</span></div>'
    + '<div class="pg-page-row"><label>身份</label><span>' + esc2(roleName) + (u.isRoot ? '（0 号）' : '') + '</span></div>'
    + (canRole ? '<div class="pg-page-row"><label>角色</label><select id="fd-role" class="pg-mini">'
      + '<option value="viewer"' + (u.role === 'viewer' ? ' selected' : '') + '>只读</option>'
      + '<option value="editor"' + (u.role === 'editor' ? ' selected' : '') + '>可编辑</option>'
      + (root ? '<option value="admin"' + (u.role === 'admin' ? ' selected' : '') + '>管理员</option>' : '')
      + '</select></div>' : '')
    + (!u.isRoot && canEdit ? '<div class="pg-page-row"><label>状态</label><select id="fd-status" class="pg-mini">'
      + '<option value="active"' + (u.status === 'active' ? ' selected' : '') + '>启用</option>'
      + '<option value="disabled"' + (u.status === 'disabled' ? ' selected' : '') + '>停用</option></select></div>' : '')
    + (admin && fields.length ? '<h4>账号信息</h4><div class="ud-fields">'
      + fields.map((f) => '<div class="pd-f"><span>' + esc2(f.label) + '</span>' + fieldControlHtml(f, values[f.id], 'fd') + '</div>').join('')
      + '</div>' : '')
    + (admin ? '<h4>密码</h4><div class="pg-row"><button class="btn ghost small" data-a="pw">重置密码</button><span class="pg-tip" id="fd-pwtip"></span></div>' : '')
    + '<div class="pg-row msg-friend-actions">'
    + (admin ? '<button class="btn ghost small" data-a="msg">发消息</button>' : '')
    + (canEdit ? '<button class="btn primary small" data-a="save">保存</button>' : '')
    + (canDelete ? '<button class="btn ghost small danger" data-a="del">删除账户</button>' : '')
    + '</div>';
  wrap.appendChild(body);

  const msgBtn = body.querySelector('[data-a="msg"]');
  if (msgBtn) msgBtn.onclick = () => { msgState.view = 'thread'; renderMessagesPage(box); };

  const pwBtn = body.querySelector('[data-a="pw"]');
  if (pwBtn) pwBtn.onclick = async () => {
    const r = await fetch('/api/users/' + encodeURIComponent(u.id) + '/password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: '{}',
    }).then((x) => x.json());
    const tip = body.querySelector('#fd-pwtip');
    if (r.error) { if (tip) tip.textContent = r.error; return; }
    if (tip) tip.textContent = '临时密码：' + (r.password || '（见返回）');
  };

  const saveBtn = body.querySelector('[data-a="save"]');
  if (saveBtn) saveBtn.onclick = async () => {
    const nameInp = body.querySelector('#fd-name');
    if (nameInp) {
      const r = await fetch('/api/users/' + encodeURIComponent(u.id), {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin', body: JSON.stringify({ name: nameInp.value.trim() }),
      }).then((x) => x.json());
      if (r.error) return toast(r.error);
    }
    const roleSel = body.querySelector('#fd-role');
    if (roleSel && roleSel.value !== u.role) {
      const r = await fetch('/api/users/' + encodeURIComponent(u.id), {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin', body: JSON.stringify({ role: roleSel.value }),
      }).then((x) => x.json());
      if (r.error) return toast(r.error);
    }
    const stSel = body.querySelector('#fd-status');
    if (stSel && stSel.value !== (u.status || 'active')) {
      const r = await fetch('/api/users/' + encodeURIComponent(u.id) + '/status', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin', body: JSON.stringify({ status: stSel.value }),
      }).then((x) => x.json());
      if (r.error) return toast(r.error);
    }
    const vals = {};
    body.querySelectorAll('[data-fid]').forEach((inp) => { vals[inp.dataset.fid] = inp.value; });
    if (Object.keys(vals).length) {
      const r = await fetch('/api/users/' + encodeURIComponent(u.id) + '/fields', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin', body: JSON.stringify({ values: vals }),
      }).then((x) => x.json());
      if (r.error) return toast(r.error);
    }
    toast('已保存');
  };

  const delBtn = body.querySelector('[data-a="del"]');
  if (delBtn) delBtn.onclick = async () => {
    if (!confirm('删除账户「' + (u.name || u.email) + '」？该账号将无法登录')) return;
    const r = await fetch('/api/users/' + encodeURIComponent(u.id), { method: 'DELETE', credentials: 'same-origin' }).then((x) => x.json());
    if (r.error) return toast(r.error);
    toast('已删除账户');
    msgState.view = 'list';
    msgState.with = null;
    renderMessagesPage(box);
  };
}

/* 操作记录详情弹窗 */
function showAuditDetail(it) {
  const mask = document.createElement('div');
  mask.className = 'pg-mask';
  const box = document.createElement('div');
  box.className = 'pg-dlg pg-dlg3';
  const pj = (S.projects || []).find((p) => p.id === it.project_id);
  const nm = (S.nodes || []).find((k) => k.id === it.node_id);
  const target = nm ? nm.title : (auditTargetTitle(it) || '—');
  const when = String(it.at || '').replace('T', ' ').slice(0, 19);
  const rows = diffAudit(it);
  const diffHtmlStr = rows.length ? diffHtml(rows, it.action) : '';
  box.innerHTML = '<h3>' + esc2(ACT_CN[it.action] || it.action) + '</h3>'
    + '<div class="pg-dlg-sub">' + esc2(when) + ' · ' + esc2(it.user_name || '-') + '</div>'
    + '<div class="pg-dlg-body">'
    + '<div class="pg-page-row"><label>动作</label><span>' + esc2(it.action) + '（' + esc2(ACT_CN[it.action] || it.action) + '）</span></div>'
    + '<div class="pg-page-row"><label>对象</label><span>' + esc2(target || '—') + '</span></div>'
    + '<div class="pg-page-row"><label>项目</label><span>' + esc2(pj ? pj.name : (it.project_id || '—')) + '</span></div>'
    + (diffHtmlStr ? '<h4>本次改动</h4><div class="pg-diff">' + diffHtmlStr + '</div>' : '')
    + '<h4>原始记录</h4>'
    + '<pre class="audit-raw">' + esc2(JSON.stringify({ before: safeJson(it.before_json), after: safeJson(it.after_json) }, null, 2)) + '</pre>'
    + '</div>'
    + '<div class="pg-dlg-actions"><button class="btn primary small" data-a="close">关闭</button></div>';
  mask.appendChild(box);
  document.body.appendChild(mask);
  const close = () => mask.remove();
  box.querySelector('[data-a="close"]').onclick = close;
  mask.onclick = (e) => { if (e.target === mask) close(); };
}
function safeJson(s) { try { return s ? JSON.parse(s) : null; } catch (e) { return s; } }

/* 项目文件夹版本历史 */
async function showProjectHistory() {
  const d = await fetch('/api/projects/' + encodeURIComponent(curProject) + '/git/log', { credentials: 'same-origin' })
    .then((r) => r.json()).catch(() => ({}));
  const mask = document.createElement('div');
  mask.className = 'pg-mask';
  const box = document.createElement('div');
  box.className = 'pg-dlg pg-dlg3';
  box.innerHTML = '<h3>版本历史</h3><div class="pg-dlg-sub">每次文件变更都会记录一个版本，可以回退到任意一版</div><div class="pg-dlg-body" id="gh-list"></div>'
    + '<div class="pg-dlg-actions"><button class="btn ghost small" data-a="close">关闭</button></div>';
  mask.appendChild(box);
  document.body.appendChild(mask);
  const close = () => mask.remove();
  box.querySelector('[data-a="close"]').onclick = close;
  mask.onclick = (e) => { if (e.target === mask) close(); };
  const list = box.querySelector('#gh-list');
  const items = d.items || [];
  if (!items.length) list.appendChild(div('pg-tip', '还没有版本记录'));
  items.forEach((it, i) => {
    const row = document.createElement('div');
    row.className = 'gh-row';
    row.innerHTML = '<span class="gh-hash">' + esc2(String(it.hash || '').slice(0, 8)) + '</span>'
      + '<span class="gh-main"><b>' + esc2(it.message || '') + '</b>'
      + '<span class="gh-meta">' + esc2(it.author || '-') + ' · ' + esc2(String(it.at || '').replace('T', ' ').slice(0, 16))
      + ' · ' + (it.files || 0) + ' 个文件' + (i === 0 ? ' · 当前' : '') + '</span></span>'
      + '<button class="btn ghost small" data-diff="' + esc2(it.hash) + '">变更</button>'
      + (i === 0 ? '' : '<button class="btn ghost small" data-h="' + esc2(it.hash) + '">回退</button>');
    list.appendChild(row);
    const host = document.createElement('div');
    host.className = 'gh-diff-host';
    list.appendChild(host);
    const db0 = row.querySelector('[data-diff]');
    if (db0) db0.onclick = () => loadCommitDiff(db0.getAttribute('data-diff'), host);
    const b = row.querySelector('[data-h]');
    if (b) b.onclick = async () => {
      if (!confirm('回退到这个版本？当前文件夹内容会被替换（回退本身也会记成一个新版本）。')) return;
      const r = await fetch('/api/projects/' + encodeURIComponent(curProject) + '/git/restore', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify({ hash: b.dataset.h }),
      }).then((x) => x.json());
      if (r.error) return toast(r.error);
      toast('已回退：新增 ' + r.added + ' / 更新 ' + r.updated + ' / 删除 ' + r.removed);
      close();
      renderFiles();
    };
  });
}


/* 把拖入的文件夹递归展开成文件列表 */
async function filesFromDrop(dt, maxFiles) {
  const limit = maxFiles || 200;
  const out = [];
  function readEntries(reader) {
    return new Promise((resolve) => {
      reader.readEntries((ents) => resolve(Array.from(ents || [])), () => resolve([]));
    });
  }
  async function walk(entry, depth) {
    if (!entry || out.length >= limit || depth > 6) return;
    if (entry.isFile) {
      await new Promise((resolve) => {
        entry.file((f) => {
          try { f._relPath = String(entry.fullPath || '').replace(/^\/+/, ''); } catch (e) {}
          out.push(f);
          resolve();
        }, () => resolve());
      });
      return;
    }
    if (entry.isDirectory) {
      const reader = entry.createReader();
      let batch = [];
      do {
        batch = await readEntries(reader);
        for (const it of batch) await walk(it, depth + 1);
      } while (batch.length && out.length < limit);
    }
  }
  const items = dt && dt.items ? Array.from(dt.items) : [];
  const entries = [];
  for (const it of items) {
    if (it.kind === 'file' && it.webkitGetAsEntry) {
      const en = it.webkitGetAsEntry();
      if (en) entries.push(en);
    }
  }
  if (entries.some((x) => x.isDirectory)) {
    for (const en of entries) await walk(en, 0);
    if (out.length) return out.slice(0, limit);
  }
  return Array.prototype.slice.call((dt && dt.files) || []).slice(0, limit);
}

/* ================= 全局拖拽落点矩阵 ================= */
function pgUploadOne(project, dir, file) {
  return fetch('/api/files/upload?project=' + encodeURIComponent(project) + '&path=' + encodeURIComponent(fjoin(dir, file.name)), {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
    credentials: 'same-origin', body: file,
  }).then((r) => r.json());
}
function pgAutoUpload(project, file) {
  return fetch('/api/files/auto-upload?project=' + encodeURIComponent(project) + '&name=' + encodeURIComponent(file.name), {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
    credentials: 'same-origin', body: file,
  }).then((r) => r.json());
}
function pgChatToProject(project, dir, attachId, name, auto) {
  return fetch('/api/files/from-chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
    body: JSON.stringify({ project, path: fjoin(dir, name), attachId, auto: !!auto }),
  }).then((r) => r.json());
}
function initDragMatrix() {
  let hoverTabTimer = null;
  let hintEl = null;
  const clearGlow = () => {
    ['files', 'stage', 'pv-body'].forEach((id) => { const el = document.getElementById(id); if (el) el.classList.remove('pg-drop-glow'); });
  };
  const showHint = (text, anchorEl) => {
    if (!text) { if (hintEl) hintEl.style.display = 'none'; return; }
    if (!hintEl) { hintEl = document.createElement('div'); hintEl.id = 'pg-drag-hint'; document.body.appendChild(hintEl); }
    hintEl.textContent = text;
    const el = anchorEl || null;
    if (el) {
      const r = el.getBoundingClientRect();
      hintEl.style.left = Math.max(8, Math.min(window.innerWidth - 270, r.left + Math.max(12, (r.width - 250) / 2))) + 'px';
      hintEl.style.top = (r.top + 12) + 'px';
    }
    hintEl.style.display = 'block';
  };
  document.addEventListener('dragend', () => showHint(null));
  document.addEventListener('dragover', (e) => {
    const tab = e.target.closest && e.target.closest('.ftab');
    if (tab && tab.textContent.indexOf('流程图') >= 0) {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      if (hoverTabTimer) return;
      hoverTabTimer = setTimeout(() => { activateTab('graph'); hoverTabTimer = null; }, 500);
      return;
    }
    if (hoverTabTimer) { clearTimeout(hoverTabTimer); hoverTabTimer = null; }
    const zone = e.target.closest && e.target.closest('#files-body, #stage, #c, #pv-body');
    if (zone) e.preventDefault();
    const filesZone0 = e.target.closest && e.target.closest('#files-body');
    const graphZone0 = e.target.closest && (e.target.closest('#stage') || e.target.closest('#c'));
    const msgZone0 = e.target.closest && e.target.closest('#pv-body');
    const messagesOpen0 = tabList.some((t) => t.key === activeTab && t.kind === 'page' && t.page === 'messages');
    clearGlow();
    const msgsOpenNow = tabList.some((t) => t.key === activeTab && t.kind === 'page' && t.page === 'messages');
    if (msgsOpenNow && (filesZone0 || graphZone0 || msgZone0)) {
      const el = document.getElementById('pv-body') || document.getElementById('stage');
      if (el) el.classList.add('pg-drop-glow');
      showHint('松手：发送给聊天对象', el);
    } else if (filesZone0) {
      const el = document.getElementById('files'); if (el) el.classList.add('pg-drop-glow');
      const dirRow = e.target.closest && e.target.closest('.fb-row.fb-dir');
      showHint(dirRow ? ('松手：移入「' + (dirRow.querySelector('.fb-name') || {}).textContent + '」') : '松手：放入当前文件夹', el);
    } else if (graphZone0) { const el = document.getElementById('stage') || e.target.closest('#c'); if (el) el.classList.add('pg-drop-glow'); showHint('松手：交给 AI 自动落位并建卡', el); }
    else if (msgZone0 && messagesOpen0) { const el = document.getElementById('pv-body'); if (el) el.classList.add('pg-drop-glow'); showHint('松手：暂存到聊天输入框，等待发送', el); }
    else if (hoverTabTimer === null) showHint(null);
  });
  document.addEventListener('drop', async (e) => {
    const filesZone = e.target.closest && e.target.closest('#files-body');
    const graphZone = e.target.closest && (e.target.closest('#stage') || e.target.closest('#c'));
    const msgZone = e.target.closest && e.target.closest('#pv-body');
    if (!filesZone && !graphZone && !msgZone) return;
    e.preventDefault();
    showHint(null);
    clearGlow();
    const dt = e.dataTransfer;
    const txt = String(dt.getData('text/plain') || '');
    /* 内部拖动文件/文件列表到消息页：默认发 @链接 */
    const msgsNow = tabList.some(function (t) { return t.key === activeTab && t.kind === 'page' && t.page === 'messages'; });
    if (msgsNow && window.__PG_MSG_ADD_REF__ && (txt.indexOf('pgfile:') === 0 || txt.indexOf('pgfiles:') === 0)) {
      const ids = [];
      if (txt.indexOf('pgfile:') === 0) {
        const parts = txt.split(':'); ids.push({ id: parts[1] || '', path: parts.slice(2).join(':') });
      } else {
        txt.slice('pgfiles:'.length).split(';;').forEach(function (x) {
          const i = x.indexOf('|'); if (i >= 0) ids.push({ id: x.slice(0, i), path: x.slice(i + 1) });
        });
      }
      let ok = 0;
      ids.forEach(function (x) {
        if (!x.id) return;
        const nm = x.path && x.path.indexOf('/') >= 0 ? x.path.slice(x.path.lastIndexOf('/') + 1) : (x.path || '文件');
        try { window.__PG_MSG_ADD_REF__({ id: x.id, name: nm }); ok++; } catch (e) {}
      });
      toast(ok ? ('已 @ 引用 ' + ok + ' 个文件，发送后对方可点击跳转') : '没有可引用的文件');
      return;
    }
    let localFiles = [];
    try {
      const items = dt && dt.items ? Array.from(dt.items) : [];
      if (items.some(function (it) { return it.kind === 'file'; })) localFiles = await filesFromDrop(dt);
    } catch (e) {}
    if (!localFiles.length) localFiles = Array.prototype.slice.call(dt.files || []);
    const isMessagesOpen = tabList.some((t) => t.key === activeTab && t.kind === 'page' && t.page === 'messages');
    try {
      if (localFiles.length) {
        if (isMessagesOpen && window.__PG_MSG_ADD_FILES__) {
          window.__PG_MSG_ADD_FILES__(localFiles);
          toast('已加入聊天发送队列：' + localFiles.length + ' 个文件');
          return;
        }
        if (!curProject) {
          try {
            const pr = await fetch('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ name: '默认项目' }) }).then((x) => x.json());
            if (pr && pr.id) { curProject = pr.id; try { S = await window.api.state(); renderTabs(); rebuild(); } catch (e) {} }
          } catch (e) {}
        }
        if (filesZone) {
          const batchId = 'b_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
          const batchTitle = '上传：' + (localFiles.length > 1 ? localFiles.length + ' 个文件' : localFiles[0].name);
          let ok = 0;
          const entries = [];
          try { if (window.__PG_UPLOAD_UI__) window.__PG_UPLOAD_UI__.start(localFiles.length); } catch (e) {}
          for (const f of localFiles) {
            const rel = (f && f._relPath) ? f._relPath : f.name;
            const r = await fetch('/api/files/upload?project=' + encodeURIComponent(curProject) + '&path=' + encodeURIComponent(fjoin(filesState.dir, rel)), {
              method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(f.name), 'X-Batch-Id': batchId, 'X-Batch-Title': encodeURIComponent(batchTitle) },
              credentials: 'same-origin', body: f,
            }).then((x) => x.json());
            if (!r.error) { ok++; if (r.file) entries.push({ fileId: r.file.id, mtime: f.lastModified || Date.now(), name: f.name }); }
            try { if (window.__PG_UPLOAD_UI__) window.__PG_UPLOAD_UI__.update(ok, localFiles.length, f.name); } catch (e) {}
          }
          if (entries.length) {
            const fin = await fetch('/api/files/finalize-batch', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
              body: JSON.stringify({ project: curProject, batchId, files: entries }),
            }).then((x) => x.json()).catch(() => ({}));
            if (fin.cards && fin.cards.length) toast('已按内容整理成 ' + fin.cards.length + ' 张卡片');
          }
          try { if (window.__PG_UPLOAD_UI__) window.__PG_UPLOAD_UI__.finish(ok, localFiles.length - ok); } catch (e) {}
          renderFiles();
          try { if (window.renderFolderTree) renderFolderTree(true); } catch (e) {}
        } else if (graphZone) {
          /* 拖进来的是整个文件夹：询问新建项目还是导入当前项目 */
          const rels = localFiles.map(function (f) { return f._relPath || ''; }).filter(Boolean);
          const roots = Array.from(new Set(rels.map(function (r) { return r.split('/')[0]; }).filter(Boolean)));
          const isFolderDrop = rels.some(function (r) { return r.indexOf('/') >= 0; });
          if (isFolderDrop) {
            const top = roots.length === 1 ? roots[0] : '';
            const mkNew = await pgConfirm('检测到文件夹导入。\n\n点「确定」= 新建项目「' + (top || '导入项目') + '」并保留目录结构；\n点「取消」= 导入当前项目，由 AI 分类。', false);
            if (mkNew) {
              const pr = await fetch('/api/projects', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
                body: JSON.stringify({ name: top || '导入项目', desc: '拖拽文件夹导入' }),
              }).then(function (r) { return r.json(); }).catch(function () { return null; });
              if (pr && pr.id) {
                let ok = 0;
                try { if (window.__PG_UPLOAD_UI__) window.__PG_UPLOAD_UI__.start(localFiles.length); } catch (e) {}
                for (const f of localFiles) {
                  const rel = f._relPath || f.name;
                  const parts = rel.split('/');
                  const sub = (top && parts[0] === top) ? parts.slice(1).join('/') : rel;
                  try {
                    const r = await fetch('/api/files/upload?project=' + encodeURIComponent(pr.id) + '&path=' + encodeURIComponent(sub || f.name), {
                      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(f.name) },
                      credentials: 'same-origin', body: f,
                    }).then(function (x) { return x.json(); });
                    if (!r.error) ok++;
                  } catch (e) {}
                  try { if (window.__PG_UPLOAD_UI__) window.__PG_UPLOAD_UI__.update(ok, localFiles.length, f.name); } catch (e) {}
                }
                try { if (window.__PG_UPLOAD_UI__) window.__PG_UPLOAD_UI__.finish(ok, localFiles.length - ok); } catch (e) {}
                toast('已新建项目「' + (top || '导入项目') + '」：' + ok + ' 个文件，目录结构已保留', 3000);
                try { S = await window.api.state(); renderTabs(); } catch (e) {}
                setProject(pr.id);
                return;
              }
            }
          }
          let ok = 0; let lastInfo = '';
          try { if (window.__PG_UPLOAD_UI__) window.__PG_UPLOAD_UI__.start(localFiles.length); } catch (e) {}
          for (const f of localFiles) {
            const r = await pgAutoUpload(curProject, f);
            if (!r.error) { ok++; lastInfo = '「' + (r.folder || '00_收件箱') + '」' + (r.reason ? '（' + r.reason + '）' : ''); }
            try { if (window.__PG_UPLOAD_UI__) window.__PG_UPLOAD_UI__.update(ok, localFiles.length, f.name); } catch (e) {}
          }
          try { if (window.__PG_UPLOAD_UI__) window.__PG_UPLOAD_UI__.finish(ok, localFiles.length - ok); } catch (e) {}
          toast('已放入收件箱：' + ok + ' 个文件，AI 分类中…', 2200);
          try { if (window.renderFolderTree) renderFolderTree(true); } catch (e) {}
          try { if (typeof refreshCanvasState === 'function') refreshCanvasState(); } catch (e) {}
          if (isMessagesOpen) { /* noop */ }
        } else if (msgZone && isMessagesOpen && window.__PG_MSG_ADD_FILES__) {
          window.__PG_MSG_ADD_FILES__(localFiles);
          toast('已暂存到聊天输入框，等待发送');
        }
        return;
      }
      if (txt.indexOf('pgchat:') === 0) {
        const parts = txt.split(':');
        const attachId = parts[1]; const name = parts.slice(2).join(':') || '文件';
        if (filesZone) {
          const r = await pgChatToProject(curProject, filesState.dir, attachId, name, false);
          if (r.error) return toast(r.error);
          toast('已从聊天放入当前文件夹并建卡');
          renderFiles();
        } else if (graphZone) {
          const r = await pgChatToProject(curProject, '', attachId, name, true);
          if (r.error) return toast(r.error);
          toast('已交给 AI 落位并建卡');
        }
        return;
      }
      const dirRow = e.target.closest && e.target.closest('.fb-dir');
      const targetDir = dirRow ? (dirRow.dataset.dir || '') : filesState.dir;
      if (txt.indexOf('pgfiles:') === 0) {
        if (filesZone) {
          const list = txt.slice(8).split(';;').filter(Boolean).map((s) => { const i = s.indexOf('|'); return { id: s.slice(0, i), path: s.slice(i + 1) }; });
          let ok = 0;
          for (const f of list) {
            const name = f.path.split('/').pop();
            const r = await fetch('/api/files/' + encodeURIComponent(f.id), {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
              body: JSON.stringify({ path: fjoin(targetDir, name) }),
            }).then((x) => x.json());
            if (!r.error) ok++;
          }
          toast('已移动 ' + ok + ' 个文件到 ' + (targetDir || '根目录'));
          filesState.sel.clear();
          renderFiles();
        }
        return;
      }
      if (txt.indexOf('pgfile:') === 0) {
        const parts = txt.split(':');
        const fileId = parts[1]; const srcPath = parts.slice(2).join(':');
        if (filesZone) {
          const name = srcPath.split('/').pop();
          const r = await fetch('/api/files/' + encodeURIComponent(fileId), {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
            body: JSON.stringify({ path: fjoin(targetDir, name) }),
          }).then((x) => x.json());
          if (r.error) return toast(r.error);
          toast('已移动文件');
          renderFiles();
        }
      }
    } catch (err) { toast('拖放失败：' + (err.message || err)); }
  });
}
window.addEventListener('DOMContentLoaded', () => setTimeout(initDragMatrix, 800));


/* ================= 文件与树状图同步 ================= */
let __pgStateHash = '';
async function refreshCanvasState(force) {
  try {
    const s = await window.api.state();
    if (!s || !s.nodes) return;
    const hash = JSON.stringify({ p: (s.projects || []).map((x) => [x.id, x.name]), n: (s.nodes || []).map((x) => [x.id, x._version, x.updated_at]) });
    if (!force && hash === __pgStateHash) return;
    __pgStateHash = hash;
    S = s;
    try { renderTabs(); } catch (e) {}
    try { draw(); } catch (e) {}
    // 只有右栏正在看“节点详情”时才刷新详情，避免打字/看文件时被弹到详情页
    try {
      if (typeof selected === 'string' && selected && typeof rightTab === 'function' && rightTab() === 'detail') {
        const n = (S.nodes || []).find((x) => x.id === selected);
        if (n && typeof renderDetailV2 === 'function') renderDetailV2(n);
      }
    } catch (e) {}
  } catch (e) {}
}
window.__PG_REFRESH_CANVAS__ = refreshCanvasState;
setInterval(() => { refreshCanvasState(false); }, 8000);
const __origRenderFiles = renderFiles;
renderFiles = async function () {
  const r = await __origRenderFiles.apply(this, arguments);
  try { await refreshCanvasState(true); } catch (e) {}
  return r;
};


/* ================= 文件批量处理条 ================= */
function updateBatchBar() {
  const panel = document.getElementById('files');
  if (!panel) return;
  let bar = document.getElementById('fb-batch-bar');
  const n = filesState.sel.size;
  if (n < 2) { if (bar) bar.remove(); return; }
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'fb-batch-bar';
    bar.className = 'fb-batch';
    panel.appendChild(bar);
  }
  bar.innerHTML = '<span class="fb-batch-n">已选 ' + n + ' 项</span>'
    + '<button class="btn ghost small" data-a="move">移动到…</button>'
    + '<button class="btn ghost small" data-a="card">批量建卡</button>'
    + '<button class="btn ghost small" data-a="del">删除</button>'
    + '<button class="btn ghost small" data-a="clear">取消</button>';
  bar.querySelector('[data-a="clear"]').onclick = () => { filesState.sel.clear(); renderFiles(); };
  bar.querySelector('[data-a="move"]').onclick = async () => {
    const v = await pgDialog({
      title: '批量移动到文件夹',
      sub: '输入目标文件夹（可留空 = 项目根目录）',
      fields: [{ key: 'dir', label: '目标文件夹', placeholder: '例如 10_资料/2026' }],
      okText: '移动',
    });
    if (!v) return;
    const dir = String(v.dir || '').replace(/^\/+|\/+$/g, '');
    const ids = Array.from(filesState.sel);
    let ok = 0, fail = 0;
    for (const id of ids) {
      const row = document.querySelector('.fb-row[data-file="' + id + '"]');
      const name = row ? (row.querySelector('.fb-name') || {}).textContent : '';
      const r = await fetch('/api/files/' + encodeURIComponent(id), {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify({ path: fjoin(dir, name || 'file') }),
      }).then((x) => x.json());
      if (r.error) fail++; else ok++;
    }
    toast('已移动 ' + ok + (fail ? '，失败 ' + fail : ''));
    filesState.sel.clear();
    renderFiles();
  };
  bar.querySelector('[data-a="card"]').onclick = async () => {
    const ids = Array.from(filesState.sel);
    const r = await fetch('/api/files/batch-card', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ ids }),
    }).then((x) => x.json());
    if (r.error) return toast(r.error);
    toast('已建卡 ' + r.created + ' 张');
    filesState.sel.clear();
    renderFiles();
  };
  bar.querySelector('[data-a="del"]').onclick = async () => {
    if (!confirm('删除选中的 ' + filesState.sel.size + ' 个文件？')) return;
    const ids = Array.from(filesState.sel);
    let ok = 0;
    for (const id of ids) {
      const r = await fetch('/api/files/' + encodeURIComponent(id), { method: 'DELETE', credentials: 'same-origin' }).then((x) => x.json());
      if (!r.error) ok++;
    }
    toast('已删除 ' + ok + ' 个文件');
    filesState.sel.clear();
    renderFiles();
  };
}


/* 访问地址（所有账号可见） */
function renderAccessSection(box) {
  const acc = pageSection(box, '访问地址', '别人用浏览器打开这个地址就能访问（需要在同一局域网，或已开启公网访问）');
  acc.innerHTML += '<div id="pgcfg-access" class="pg-tip">读取中…</div>';
  fetch('/api/config/access', { credentials: 'same-origin' }).then((r) => r.json()).then((d) => {
    const host = box.querySelector('#pgcfg-access');
    if (!host) return;
    const rows = [];
    (d.lan || []).forEach((x) => rows.push({ label: '局域网（' + x.name + '）', url: x.url }));
    if (!rows.length) rows.push({ label: '未检测到局域网地址', url: '' });
    host.innerHTML = rows.map((r) => '<div class="acc-row"><span class="acc-lab">' + esc2(r.label) + '</span>'
      + '<code class="acc-url">' + esc2(r.url) + '</code>'
      + (r.url ? '<button class="btn ghost small" data-copy="' + esc2(r.url) + '">复制</button>' : '') + '</div>').join('')
      + '<div class="pg-tip">' + esc2(d.publicHint || '') + '</div>';
    host.querySelectorAll('[data-copy]').forEach((b) => {
      b.onclick = async () => {
        const ok = await pgCopyText(b.dataset.copy);
        toast(ok ? '已复制' : '复制失败，请手动选中地址');
      };
    });
  }).catch(() => { const h = box.querySelector('#pgcfg-access'); if (h) h.textContent = '读取失败'; });
}

/* 关于（所有账号可见） */
function renderAboutSection(box) {
  const ab = pageSection(box, '关于', '这个程序是什么');
  ab.innerHTML += '<div class="pg-page-row"><label>项目</label><span>项目共知 团队版</span></div>'
    + '<div class="pg-page-row"><label>作者</label><span>卢长希（changxi4848）</span></div>'
    + '<div class="pg-page-row"><label>GitHub</label><span><a href="https://github.com/changxi4848" target="_blank" rel="noopener">github.com/changxi4848</a></span></div>'
    + '<div class="pg-tip" style="margin-top:6px">项目共知 是给团队用的项目知识库：每个项目一棵卡片树，记录决策、方案、产出、复盘的来龙去脉；文件夹里放全部资料，每份文件都能通过卡片找到。'
    + '内置 AI 问答、站内消息、成员与权限管理、文件版本历史与整库备份，也支持本地 agent 通过 skill 上传产出、拉取资料。</div>';
}


/* 复制：优先 Clipboard API，http（非安全上下文）回退到 execCommand */
function pgCopyText(text) {
  return new Promise((resolve) => {
    const fallback = () => {
      try {
        const ta = document.createElement('textarea');
        ta.value = String(text == null ? '' : text);
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        ta.style.top = '0';
        document.body.appendChild(ta);
        ta.focus(); ta.select();
        let ok = false;
        try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
        ta.remove();
        resolve(ok);
      } catch (e) { resolve(false); }
    };
    try {
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(String(text == null ? '' : text)).then(() => resolve(true)).catch(fallback);
      } else fallback();
    } catch (e) { fallback(); }
  });
}


/* 文件页实时同步：别的成员/agent 上传、删除后自动刷新列表 */
const __pgFilesSync = (function () {
  let lastSig = '';
  async function tick() {
    try {
      if (Date.now() < (window.__PG_FILES_QUIET_UNTIL__ || 0)) return;
      if (typeof rightTab !== 'function' || rightTab() !== 'files' || filesState.trash || !curProject) return;
      const q = '/api/files/list?project=' + encodeURIComponent(curProject) + '&dir=' + encodeURIComponent(filesState.dir);
      const d = await fetch(q, { credentials: 'same-origin' }).then((r) => r.json()).catch(() => null);
      if (!d || d.error) return;
      const sig = JSON.stringify({ f: (d.files || []).map((x) => [x.id, x.path, x.version, x.deletedAt || '']), d: (d.dirs || []).map((x) => x.path) });
      if (sig === lastSig) return;
      lastSig = sig;
      renderFiles();
    } catch (e) {}
  }
  setInterval(tick, 4000);
  setTimeout(tick, 600);
  window.addEventListener('focus', () => { lastSig = ''; tick(); });
  return { tick, reset() { lastSig = ''; } };
})();
window.__PG_FILES_SYNC_RESET__ = () => __pgFilesSync.reset();

/* ================= 结构图 v2：严格文件夹树（分级盒子 + 水平连线） ================= */
(function () {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const STORE_PREFIX = 'pg.structure.v2.';
  const ROOT_BOX = 'root';

  const BOX_W = 280;
  const ROW_H = 40;
  const PAD = 6;
  const BORDER = 1;
  const MAX_ROWS = 20;
  const GAP_X = 44;
  const ROOT_W = 220;
  const ROOT_H = 56;
  const ROOT_X = 24;
  const BOX_X0 = ROOT_X + ROOT_W + GAP_X;
  const BOX_Y0 = 44;
  const PAN0_X = 48;
  const PAN0_Y = 48;
  const ZOOM_MIN = 0.3;
  const ZOOM_MAX = 2.5;
  const SAVE_DELAY = 220;

  /* 引用列表：保持既有数组对象不变，只改内容 */
  const pickedArr = Array.isArray(window.__PG_STRUCT_PICKED__)
    ? window.__PG_STRUCT_PICKED__
    : (window.__PG_STRUCT_PICKED__ = []);

  const st = {
    project: null,
    data: null,
    tree: null,
    index: null,
    focus: {},
    scrolls: {},
    scale: 1,
    panX: PAN0_X,
    panY: PAN0_Y,
    multi: false,
    singleRef: null,
    multiRefs: [],
    token: 0,
    layout: null,
    childY: {},
    els: null,
    boxEls: null,
    drag: null,
    saveTimer: 0,
    ctrlHeld: false,
    ctrlUsed: false,
    ctrlOther: false,
  };

  function escHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function el(tag, cls, text) {
    const d = document.createElement(tag);
    if (cls) d.className = cls;
    if (text != null) d.textContent = String(text);
    return d;
  }

  /* ---------- 树索引 / 行模型 ---------- */
  function indexTree(tree) {
    const folders = new Map();
    const files = new Map();
    (function walk(n) {
      folders.set(n.id, n);
      (n.files || []).forEach(function (f) { files.set(f.id, f); });
      (n.children || []).forEach(walk);
    })(tree);
    return { folders: folders, files: files };
  }

  function rowsOf(node) {
    const rows = [];
    (node.children || []).forEach(function (c) { rows.push({ kind: 'folder', node: c }); });
    (node.files || []).forEach(function (f) { rows.push({ kind: 'file', node: f }); });
    return rows;
  }

  function boxHeight(rowCount) {
    return rowCount > 0 ? Math.min(rowCount, MAX_ROWS) * ROW_H + PAD * 2 + BORDER * 2 : 0;
  }

  function boxScrollMax(rowCount) {
    return rowCount > MAX_ROWS ? (rowCount - MAX_ROWS) * ROW_H : 0;
  }

  function clampScroll(value, max) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.min(n, max);
  }

  function folderNode(id) {
    return st.index ? st.index.folders.get(id) : null;
  }

  /* ---------- 焦点（每个盒子唯一） ---------- */
  function isFocused(boxId, kind, id) {
    const f = st.focus[boxId];
    return !!f && f.type === kind && f.id === id;
  }

  function clearFocusSubtree(node) {
    if (!node) return;
    const kill = new Set([node.id]);
    (function walk(n) {
      (n.children || []).forEach(function (c) { kill.add(c.id); walk(c); });
    })(node);
    Object.keys(st.focus).forEach(function (key) {
      if (kill.has(key)) delete st.focus[key];
    });
  }

  /* ---------- 引用列表 ---------- */
  function pickedItem(kind, node) {
    if (kind === 'folder') {
      return { id: node.id, title: node.title == null ? '' : node.title, type: 'folder', path: node.folder || '' };
    }
    return { id: node.id, title: node.name == null ? '' : node.name, type: 'file', path: node.path || '' };
  }

  function syncPicked() {
    pickedArr.length = 0;
    if (st.singleRef) pickedArr.push(st.singleRef);
    (st.multiRefs || []).forEach(function (x) {
      if (!st.singleRef || x.id !== st.singleRef.id) pickedArr.push(x);
    });
  }

  function snapshotRef(x) {
    if (!x) return null;
    return {
      id: String(x.id), title: String(x.title == null ? '' : x.title),
      type: x.type === 'file' ? 'file' : 'folder', path: String(x.path == null ? '' : x.path),
    };
  }

  function setPicked(item, multi) {
    if (multi) {
      const i = (st.multiRefs || []).findIndex(function (x) { return x && x.id === item.id; });
      if (i >= 0) st.multiRefs.splice(i, 1);
      else st.multiRefs.push(item);
    } else {
      st.singleRef = item;
    }
    syncPicked();
  }

  function isPickedId(id) {
    for (let i = 0; i < pickedArr.length; i++) {
      if (pickedArr[i] && pickedArr[i].id === id) return true;
    }
    return false;
  }

  function pickedSnapshot() {
    return pickedArr.map(function (x) {
      return {
        id: String(x && x.id != null ? x.id : ''),
        title: String(x && x.title != null ? x.title : ''),
        type: x && x.type === 'file' ? 'file' : 'folder',
        path: String(x && x.path != null ? x.path : ''),
      };
    });
  }

  /* ---------- 持久化 ---------- */
  function persistedState() {
    const expanded = [];
    Object.keys(st.focus).forEach(function (boxId) {
      const f = st.focus[boxId];
      if (f && f.type === 'folder') expanded.push(f.id);
    });
    const scrolls = {};
    Object.keys(st.scrolls).forEach(function (key) {
      const v = st.scrolls[key];
      if (Number.isFinite(v) && v >= 0) scrolls[key] = v;
    });
    return {
      version: 2,
      expanded: expanded,
      focus: st.focus,
      picked: pickedSnapshot(),
      scale: st.scale,
      panX: st.panX,
      panY: st.panY,
      scrolls: scrolls,
      multi: !!st.multi,
      pickedSingle: snapshotRef(st.singleRef),
      pickedMulti: (st.multiRefs || []).map(snapshotRef).filter(Boolean),
    };
  }

  function saveState(projectId) {
    const pid = projectId || st.project || curProject;
    if (!pid || !st.tree) return;
    try {
      localStorage.setItem(STORE_PREFIX + pid, JSON.stringify(persistedState()));
    } catch (e) {}
  }

  function saveSoon() {
    if (st.saveTimer) return;
    st.saveTimer = setTimeout(function () { st.saveTimer = 0; saveState(); }, SAVE_DELAY);
  }

  function readSaved(pid) {
    try {
      const raw = localStorage.getItem(STORE_PREFIX + pid);
      if (!raw) return null;
      const v = JSON.parse(raw);
      return v && typeof v === 'object' ? v : null;
    } catch (e) {
      return null;
    }
  }

  function validateFocusChain(savedFocus) {
    const out = {};
    if (!st.tree || !savedFocus || typeof savedFocus !== 'object') return out;
    let node = st.tree;
    let boxId = ROOT_BOX;
    while (node) {
      const raw = savedFocus[boxId];
      if (!raw || typeof raw !== 'object') break;
      const rows = rowsOf(node);
      let hit = null;
      if (raw.type === 'folder') hit = rows.find(function (r) { return r.kind === 'folder' && r.node.id === raw.id; });
      else if (raw.type === 'file') hit = rows.find(function (r) { return r.kind === 'file' && r.node.id === raw.id; });
      if (!hit) break;
      out[boxId] = { type: hit.kind, id: hit.node.id };
      if (hit.kind !== 'folder') break;
      const child = hit.node;
      node = rowsOf(child).length ? child : null;
      boxId = child.id;
    }
    return out;
  }

  function validatePicked(savedPicked, idx) {
    const out = [];
    const seen = new Set();
    (Array.isArray(savedPicked) ? savedPicked : []).forEach(function (x) {
      if (!x || !x.id) return;
      const id = String(x.id);
      if (seen.has(id)) return;
      if (x.type === 'file') {
        const f = idx.files.get(id);
        if (!f) return;
        seen.add(id);
        out.push({ id: f.id, title: f.name == null ? '' : f.name, type: 'file', path: f.path || '' });
      } else if (x.type === 'folder') {
        const n = idx.folders.get(id);
        if (!n || n.kind !== 'folder') return;
        seen.add(id);
        out.push({ id: n.id, title: n.title == null ? '' : n.title, type: 'folder', path: n.folder || '' });
      }
    });
    return out;
  }

  function restoreState(pid) {
    const idx = indexTree(st.tree);
    st.index = idx;
    st.focus = {};
    st.scrolls = {};
    st.scale = 1;
    st.panX = PAN0_X;
    st.panY = PAN0_Y;
    st.multi = false;
    pickedArr.length = 0;
    const saved = readSaved(pid);
    if (!saved) return;
    st.focus = validateFocusChain(saved.focus);
    if (saved.scrolls && typeof saved.scrolls === 'object') {
      Object.keys(saved.scrolls).forEach(function (key) {
        if (!(key === ROOT_BOX || idx.folders.has(key))) return;
        const v = Number(saved.scrolls[key]);
        if (Number.isFinite(v) && v >= 0) st.scrolls[key] = v;
      });
    }
    const sc = Number(saved.scale);
    st.scale = Number.isFinite(sc) ? Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, sc)) : 1;
    const px = Number(saved.panX);
    const py = Number(saved.panY);
    st.panX = Number.isFinite(px) ? px : PAN0_X;
    st.panY = Number.isFinite(py) ? py : PAN0_Y;
    st.multi = !!saved.multi;
    var savedMulti = validatePicked(saved.pickedMulti || [], idx);
    var savedSingle = saved.pickedSingle ? validatePicked([saved.pickedSingle], idx)[0] || null : null;
    if (!savedMulti.length && !savedSingle) {
      // 兼容旧状态：旧 picked 视为多选集合
      savedMulti = validatePicked(saved.picked || [], idx);
    }
    st.singleRef = savedSingle;
    st.multiRefs = savedMulti;
    syncPicked();
  }

  function revalidate() {
    const idx = indexTree(st.tree);
    st.index = idx;
    st.focus = validateFocusChain(st.focus);
    const keep = validatePicked(pickedArr, idx);
    st.singleRef = st.singleRef ? (keep.find(function (x) { return x.id === st.singleRef.id; }) || null) : null;
    st.multiRefs = keep.filter(function (x) { return !st.singleRef || x.id !== st.singleRef.id; });
    syncPicked();
    Object.keys(st.scrolls).forEach(function (key) {
      if (!(key === ROOT_BOX || idx.folders.has(key))) delete st.scrolls[key];
    });
  }

  function clearModule() {
    st.project = null;
    st.data = null;
    st.tree = null;
    st.index = null;
    st.focus = {};
    st.scrolls = {};
    st.scale = 1;
    st.panX = PAN0_X;
    st.panY = PAN0_Y;
    st.multi = false;
    st.layout = null;
    st.els = null;
    st.boxEls = null;
    pickedArr.length = 0;
  }

  /* ---------- 视图骨架 ---------- */
  function ensureView(host) {
    let vp = host.querySelector('.pgst-viewport');
    if (!vp) {
      host.innerHTML = '';
      vp = document.createElement('div');
      vp.className = 'pgst-viewport';
      const world = document.createElement('div');
      world.className = 'pgst-world';
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('class', 'pgst-edges');
      const boxes = document.createElement('div');
      boxes.className = 'pgst-boxes';
      world.appendChild(svg);
      world.appendChild(boxes);
      const zoom = document.createElement('div');
      zoom.className = 'pgst-zoom';
      zoom.innerHTML = '<span class="pgst-mode">单选</span><span class="pgst-pct">100%</span>';
      vp.appendChild(world);
      vp.appendChild(zoom);
      host.appendChild(vp);
      bindViewport(vp);
    }
    st.els = {
      host: host,
      vp: vp,
      world: vp.querySelector('.pgst-world'),
      svg: vp.querySelector('.pgst-edges'),
      boxes: vp.querySelector('.pgst-boxes'),
      zoom: vp.querySelector('.pgst-zoom'),
    };
  }

  function applyTransform() {
    if (!st.els || !st.els.world) return;
    st.els.world.style.transformOrigin = '0 0';
    st.els.world.style.transform = 'translate(' + st.panX + 'px,' + st.panY + 'px) scale(' + st.scale + ')';
    if (st.els.zoom) {
      const pctEl = st.els.zoom.querySelector('.pgst-pct');
      const modeEl = st.els.zoom.querySelector('.pgst-mode');
      if (pctEl) pctEl.textContent = Math.round(st.scale * 100) + '%';
      if (modeEl) {
        modeEl.textContent = st.multi ? '多选' : '单选';
        modeEl.classList.toggle('pgst-mode-multi', !!st.multi);
      }
    }
  }

  /* ---------- 布局：父行右缘中点 → 子盒左缘中点（同一 y） ---------- */
  function computeLayout() {
    const tree = st.tree;
    const rootRows = rowsOf(tree);
    const rootBoxH = boxHeight(rootRows.length);
    const rootCard = { x: ROOT_X, y: BOX_Y0 + rootBoxH / 2 - ROOT_H / 2, w: ROOT_W, h: ROOT_H };
    const boxes = [];
    const lines = [];
    if (rootRows.length) {
      placeBox(rootRows, ROOT_BOX, tree, BOX_X0, BOX_Y0, boxes, lines);
      const rootCenterY = rootCard.y + ROOT_H / 2;
      lines.unshift({ x1: rootCard.x + ROOT_W, y1: rootCenterY, x2: BOX_X0, y2: rootCenterY });
    }
    return { rootCard: rootCard, boxes: boxes, lines: lines, empty: rootRows.length === 0 };
  }

  function placeBox(rows, boxId, node, x, y, boxes, lines) {
    const maxScroll = boxScrollMax(rows.length);
    const scrollTop = clampScroll(st.scrolls[boxId], maxScroll);
    const box = {
      boxId: boxId,
      node: node,
      x: x,
      y: y,
      w: BOX_W,
      h: boxHeight(rows.length),
      rows: rows,
      scroll: rows.length > MAX_ROWS,
      scrollTop: scrollTop,
      maxScroll: maxScroll,
    };
    boxes.push(box);
    const focus = st.focus[boxId];
    if (!focus || focus.type !== 'folder') return;
    const rowIndex = rows.findIndex(function (r) { return r.kind === 'folder' && r.node.id === focus.id; });
    if (rowIndex < 0) return;
    const child = rows[rowIndex].node;
    const childRows = rowsOf(child);
    if (!childRows.length) return;
    const rawCenter = Math.round(y + BORDER + PAD + rowIndex * ROW_H - scrollTop + ROW_H / 2);
    const boxH = boxHeight(rows.length);
    // 线的父端：跟随行移动，但限制在本盒子可视范围内
    const minY = Math.round(y + BORDER + 2);
    const maxY = Math.round(y + boxH - BORDER - 2);
    const anchorY = Math.min(maxY, Math.max(minY, rawCenter));
    const childH = boxHeight(childRows.length);
    const childX = x + BOX_W + GAP_X;
    // 子盒位置：第一次展开时定死，滚动父盒不再跟着动
    if (st.childY[child.id] == null) st.childY[child.id] = rawCenter - childH / 2;
    const childY = st.childY[child.id];
    const childCenter = childY + childH / 2;
    lines.push({ x1: x + BOX_W, y1: anchorY, x2: childX, y2: childCenter });
    placeBox(childRows, child.id, child, childX, childY, boxes, lines);
  }

  function findBox(boxId) {
    if (!st.layout) return null;
    for (let i = 0; i < st.layout.boxes.length; i++) {
      if (st.layout.boxes[i].boxId === boxId) return st.layout.boxes[i];
    }
    return null;
  }

  /* ---------- DOM ---------- */
  function buildRootCard(card) {
    const box = el('div', 'pgst-box pgst-rootcard');
    box.style.left = card.x + 'px';
    box.style.top = card.y + 'px';
    box.style.width = card.w + 'px';
    box.style.height = card.h + 'px';
    box.title = st.tree && st.tree.title ? String(st.tree.title) : '';
    box.appendChild(el('span', 'pgst-rootico'));
    box.appendChild(el('span', 'pgst-rootname', st.tree && st.tree.title ? st.tree.title : '项目根'));
    const total = st.tree && st.tree.counts && st.tree.counts.total != null ? st.tree.counts.total : 0;
    box.appendChild(el('span', 'pgst-rootcnt', total + ' 个文件'));
    return box;
  }

  function buildRow(box, rowIndex, row) {
    const node = row.node;
    const isFolder = row.kind === 'folder';
    const rowEl = el('div', 'pgst-row');
    rowEl.dataset.box = box.boxId;
    rowEl.dataset.row = String(rowIndex);
    rowEl.dataset.kind = row.kind;
    if (isFolder) {
      const focused = isFocused(box.boxId, 'folder', node.id);
      rowEl.appendChild(el('span', 'pgst-chev', focused ? '▾' : '▸'));
      rowEl.appendChild(el('span', 'pgst-folder'));
      rowEl.appendChild(el('span', 'pgst-name', node.title == null ? '' : node.title));
      const total = node.counts && node.counts.total != null ? node.counts.total : '';
      rowEl.appendChild(el('span', 'pgst-count', total === '' ? '' : String(total)));
      if (focused) rowEl.classList.add('pgst-focus');
      rowEl.title = String(node.folder || '');
    } else {
      rowEl.appendChild(el('span', 'pgst-chev'));
      const ext = String(node.ext || (String(node.name || '').indexOf('.') >= 0 ? String(node.name).split('.').pop() : '') || '').toLowerCase();
      const iconText = node.url ? '↗' : (ext ? ext.slice(0, 4).toUpperCase() : 'TXT');
      rowEl.appendChild(el('span', 'pgst-ficon', iconText));
      rowEl.appendChild(el('span', 'pgst-name', node.name == null ? '' : node.name));
      const dot = el('span', 'pgst-dot');
      if (node.parseable) dot.classList.add('pgst-ok');
      rowEl.appendChild(dot);
      if (isFocused(box.boxId, 'file', node.id)) rowEl.classList.add('pgst-focus');
      rowEl.title = String(node.path || '');
    }
    if (isPickedId(node.id)) rowEl.classList.add('pgst-picked');
    rowEl.appendChild(el('span', 'pgst-pick', '@'));
    return rowEl;
  }

  function buildBox(box) {
    const boxEl = el('div', 'pgst-box' + (box.scroll ? ' pgst-scroll' : ''));
    boxEl.dataset.boxid = box.boxId;
    boxEl.style.left = box.x + 'px';
    boxEl.style.top = box.y + 'px';
    boxEl.style.width = box.w + 'px';
    boxEl.style.height = box.h + 'px';
    box.rows.forEach(function (r, i) { boxEl.appendChild(buildRow(box, i, r)); });
    if (box.scroll) boxEl.addEventListener('scroll', onBoxScroll);
    return boxEl;
  }

  function drawLines(lines) {
    const svg = st.els && st.els.svg;
    if (!svg) return;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    if (!lines || !lines.length) {
      svg.style.display = 'none';
      return;
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    lines.forEach(function (l) {
      minX = Math.min(minX, l.x1, l.x2);
      maxX = Math.max(maxX, l.x1, l.x2);
      minY = Math.min(minY, l.y1, l.y2);
      maxY = Math.max(maxY, l.y1, l.y2);
    });
    const pad = 24;
    const ox = Math.floor(minX - pad);
    const oy = Math.floor(minY - pad);
    const w = Math.max(1, Math.ceil(maxX - minX + pad * 2));
    const h = Math.max(1, Math.ceil(maxY - minY + pad * 2));
    svg.style.display = '';
    svg.style.left = ox + 'px';
    svg.style.top = oy + 'px';
    svg.setAttribute('width', String(w));
    svg.setAttribute('height', String(h));
    lines.forEach(function (l) {
      const line = document.createElementNS(SVG_NS, 'line');
      line.setAttribute('x1', String(l.x1 - ox));
      line.setAttribute('y1', String(l.y1 - oy));
      line.setAttribute('x2', String(l.x2 - ox));
      line.setAttribute('y2', String(l.y2 - oy));
      svg.appendChild(line);
    });
  }

  function paint() {
    if (!st.els || !st.tree) return;
    const layout = computeLayout();
    st.layout = layout;
    const boxesHost = st.els.boxes;
    boxesHost.innerHTML = '';
    boxesHost.appendChild(buildRootCard(layout.rootCard));
    st.boxEls = new Map();
    layout.boxes.forEach(function (box) {
      const boxEl = buildBox(box);
      boxesHost.appendChild(boxEl);
      st.boxEls.set(box.boxId, boxEl);
    });
    if (layout.empty) {
      const hint = el('div', 'pgst-hint', '这个项目还没有文件');
      hint.style.left = (ROOT_X + ROOT_W + 16) + 'px';
      hint.style.top = (layout.rootCard.y + layout.rootCard.h / 2 - 10) + 'px';
      boxesHost.appendChild(hint);
    }
    layout.boxes.forEach(function (box) {
      const boxEl = st.boxEls.get(box.boxId);
      if (!boxEl) return;
      if (box.scrollTop > 0) boxEl.scrollTop = box.scrollTop;
      if (boxEl.clientHeight > 0) st.scrolls[box.boxId] = boxEl.scrollTop;
    });
    drawLines(layout.lines);
    applyTransform();
  }

  function updateGeometry() {
    if (!st.els || !st.tree) return;
    const layout = computeLayout();
    st.layout = layout;
    layout.boxes.forEach(function (box) {
      const boxEl = st.boxEls && st.boxEls.get(box.boxId);
      if (!boxEl) return;
      boxEl.style.top = box.y + 'px';
      if (box.scrollTop > 0) boxEl.scrollTop = box.scrollTop;
    });
    drawLines(layout.lines);
  }

  /* ---------- 交互 ---------- */
  function bindViewport(vp) {
    if (vp.dataset.bound === '1') return;
    vp.dataset.bound = '1';
    vp.addEventListener('mousedown', onViewportDown);
    vp.addEventListener('wheel', onViewportWheel, { passive: false });
    vp.addEventListener('click', onViewportClick);
    vp.addEventListener('dblclick', onViewportDblClick);
  }

  function onViewportDown(ev) {
    if (ev.button !== 0) return;
    const target = ev.target;
    if (target && target.closest && target.closest('.pgst-box')) return;
    st.drag = { x: ev.clientX, y: ev.clientY, px: st.panX, py: st.panY, moved: false };
    if (st.els && st.els.vp) st.els.vp.classList.add('pgst-dragging');
    ev.preventDefault();
  }

  function onWindowMove(ev) {
    if (!st.drag) return;
    const dx = ev.clientX - st.drag.x;
    const dy = ev.clientY - st.drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 2) st.drag.moved = true;
    st.panX = st.drag.px + dx;
    st.panY = st.drag.py + dy;
    applyTransform();
  }

  function onWindowUp() {
    if (!st.drag) return;
    const moved = st.drag.moved;
    st.drag = null;
    if (st.els && st.els.vp) st.els.vp.classList.remove('pgst-dragging');
    if (moved) saveState();
  }

  function onViewportWheel(ev) {
    const target = ev.target;
    if (target && target.closest && target.closest('.pgst-box')) return; // 盒内滚轮只滚盒子
    ev.preventDefault();
    if (!st.els || !st.els.vp) return;
    const rect = st.els.vp.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const old = st.scale || 1;
    const next = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, old * Math.exp(-ev.deltaY * 0.0012)));
    if (next === old) return;
    st.panX = mx - (mx - st.panX) * (next / old);
    st.panY = my - (my - st.panY) * (next / old);
    st.scale = next;
    applyTransform();
    saveSoon();
  }

  function onBoxScroll(ev) {
    const boxEl = ev.target;
    if (!boxEl || !st.els || boxEl === st.els.vp) return;
    const boxId = boxEl.dataset ? boxEl.dataset.boxid : null;
    if (!boxId) return;
    st.scrolls[boxId] = boxEl.scrollTop;
    updateGeometry();
    saveSoon();
  }

  function onViewportClick(ev) {
    if (ev.detail > 1) return; // 双击的第二次 click 不再切换引用
    const rowEl = ev.target && ev.target.closest ? ev.target.closest('.pgst-row') : null;
    if (!rowEl) return;
    const box = findBox(rowEl.dataset.box);
    const row = box && box.rows[Number(rowEl.dataset.row)];
    if (!box || !row) return;
    st.ctrlUsed = true;
    handleRowClick(box, row, !!(ev.ctrlKey || ev.metaKey || ev.shiftKey || st.multi));
    ev.stopPropagation();
  }

  function onViewportDblClick(ev) {
    const rowEl = ev.target && ev.target.closest ? ev.target.closest('.pgst-row') : null;
    if (!rowEl || rowEl.dataset.kind !== 'file') return;
    const box = findBox(rowEl.dataset.box);
    const row = box && box.rows[Number(rowEl.dataset.row)];
    if (!row || row.kind !== 'file') return;
    const file = row.node;
    try {
      if ((file.kind === 'link' || file.url) && file.url) window.open(file.url, '_blank');
      else openFileById(file);
    } catch (e) {}
    ev.stopPropagation();
  }

  function handleRowClick(box, row, multi) {
    const node = row.node;
    if (row.kind === 'folder') {
      const cur = st.focus[box.boxId];
      const same = cur && cur.type === 'folder' && cur.id === node.id;
      if (same) {
        delete st.focus[box.boxId];
        clearFocusSubtree(node);
        delete st.childY[node.id];
      } else {
        if (cur && cur.type === 'folder') clearFocusSubtree(folderNode(cur.id));
        st.focus[box.boxId] = { type: 'folder', id: node.id };
        delete st.childY[node.id];
      }
      setPicked(pickedItem('folder', node), multi);
      saveState();
      try { updateAskMentions(); } catch (e) {}
      paint();
      try {
        if (typeof filesState !== 'undefined' && filesState) filesState.dir = node.folder || '';
        if (typeof renderFiles === 'function') renderFiles();
      } catch (e) {}
      return;
    }
    const cur = st.focus[box.boxId];
    if (cur && cur.type === 'folder') clearFocusSubtree(folderNode(cur.id));
    st.focus[box.boxId] = { type: 'file', id: node.id };
    setPicked(pickedItem('file', node), multi);
    saveState();
    try { updateAskMentions(); } catch (e) {}
    paint();
    try {
      if (typeof filesState !== 'undefined' && filesState) {
        const p = String(node.path || '');
        filesState.dir = p.indexOf('/') >= 0 ? p.slice(0, p.lastIndexOf('/')) : '';
      }
      if (typeof renderFiles === 'function') {
        const pr = renderFiles();
        if (pr && typeof pr.then === 'function') {
          pr.then(function () { try { highlightFileRows([node.id]); } catch (e) {} });
        }
      }
    } catch (e) {}
  }

  /* ---------- Ctrl：按住 Ctrl 点击 = 追加/移除；轻点 Ctrl = 切换多选模式 ---------- */
  function onDocKeyDown(ev) {
    if (ev.key !== 'Control') {
      if (st.ctrlHeld) st.ctrlOther = true;
      return;
    }
    if (ev.repeat) return;
    st.ctrlHeld = true;
    st.ctrlUsed = false;
    st.ctrlOther = false;
  }

  function onDocKeyUp(ev) {
    if (ev.key !== 'Control') return;
    if (!st.ctrlHeld) return;
    const toggle = !st.ctrlUsed && !st.ctrlOther && typeof activeTab !== 'undefined' && activeTab === 'structure';
    st.ctrlHeld = false;
    if (toggle) {
      st.multi = !st.multi;
      applyTransform();
      saveState();
    }
  }

  function onDocMouseDown() {
    if (st.ctrlHeld) st.ctrlUsed = true;
  }

  document.addEventListener('keydown', onDocKeyDown, true);
  document.addEventListener('keyup', onDocKeyUp, true);
  document.addEventListener('mousedown', onDocMouseDown, true);
  window.addEventListener('mousemove', onWindowMove);
  window.addEventListener('mouseup', onWindowUp);

  /* ---------- 对外刷新（引用列表被别处改动后重绘选中态） ---------- */
  window.__PG_STRUCT_REFRESH__ = function () {
    try {
      if (!st.tree || st.project !== curProject) return;
      if (st.singleRef && !pickedArr.some(function (x) { return x.id === st.singleRef.id; })) st.singleRef = null;
      st.multiRefs = pickedArr.filter(function (x) { return !st.singleRef || x.id !== st.singleRef.id; });
      saveState();
      paint();
    } catch (e) {}
  };

  /* ---------- 入口 ---------- */
  async function renderFolderTree(force) {
    const host = document.getElementById('struct-view');
    if (!host) return;
    if (!curProject) {
      if (st.project) saveState(st.project);
      clearModule();
      host.innerHTML = '<div class="pgst-empty">先在左侧选择一个项目</div>';
      return;
    }
    const pid = curProject;
    const same = st.project === pid && st.data && st.tree;
    if (same && !force) {
      ensureView(host);
      paint();
      return;
    }
    if (st.project && st.project !== pid) saveState(st.project);
    const token = ++st.token;
    host.innerHTML = '<div class="pgst-empty">正在读取文件夹结构…</div>';
    st.els = null;
    st.boxEls = null;
    let data = null;
    try {
      data = await fetch('/api/projects/' + encodeURIComponent(pid) + '/structure' + (force ? '?force=1' : ''), { credentials: 'same-origin' })
        .then(function (r) { return r.json(); });
    } catch (e) {
      data = { error: String(e && e.message || e) };
    }
    if (token !== st.token || curProject !== pid) return;
    if (!data || data.error || !data.tree) {
      host.innerHTML = '<div class="pgst-empty">读取失败：' + escHtml(data && data.error || '未知错误') + '</div>';
      return;
    }
    const isNewProject = st.project !== pid;
    st.project = pid;
    st.data = data;
    st.tree = data.tree;
    if (isNewProject) restoreState(pid);
    else revalidate();
    ensureView(host);
    paint();
    try { updateAskMentions(); } catch (e) {}
  }

  function aiLocatePath(n, id, chain) {
    var c = chain || [];
    if (n.id === id) return c.concat([n]);
    for (var i = 0; i < (n.children || []).length; i++) {
      var r = aiLocatePath(n.children[i], id, c.concat([n]));
      if (r) return r;
    }
    return null;
  }

  /* AI 指示位置：展开到目标、只高亮一个、动画居中；kind: 'folder'|'file' */
  window.__PG_AI_LOCATE__ = function (kind, id) {
    if (!st.tree || !id) return false;
    var path = null, fileParent = null;
    if (kind === 'folder') path = aiLocatePath(st.tree, id);
    else {
      (function walk(n) {
        if (fileParent) return;
        (n.files || []).forEach(function (f) { if (f.id === id) fileParent = n; });
        (n.children || []).forEach(walk);
      })(st.tree);
      if (!fileParent) return false;
      path = aiLocatePath(st.tree, fileParent.id);
    }
    if (!path) return false;
    st.focus = {};
    for (var i = 0; i < path.length - 1; i++) {
      var parentBoxId = i === 0 ? ROOT_BOX : path[i - 1].id;
      st.focus[parentBoxId] = { type: 'folder', id: path[i].id };
    }
    var last = path[path.length - 1];
    if (kind === 'folder') {
      var pb = path.length <= 1 ? ROOT_BOX : path[path.length - 2].id;
      st.focus[pb] = { type: 'folder', id: last.id };
    } else {
      st.focus[last.id] = { type: 'file', id: id };
    }
    st.childY = {};
    paint();
    saveState();
    setTimeout(function () {
      try {
        var rows = document.querySelectorAll('.pgst-row');
        var target = null;
        for (var j = 0; j < rows.length; j++) {
          var bid = rows[j].dataset.box;
          if (!bid) continue;
          var box = findBox(bid);
          if (!box) continue;
          var rr = box.rows[Number(rows[j].dataset.row)];
          if (rr && rr.node && rr.node.id === id) { target = rows[j]; break; }
        }
        if (!target) return;
        var rect = target.getBoundingClientRect();
        var vp = st.els.vp.getBoundingClientRect();
        var world = st.els.world;
        world.style.transition = 'transform .28s ease';
        st.panX += (vp.left + vp.width / 2) - (rect.left + rect.width / 2);
        st.panY += (vp.top + vp.height / 2) - (rect.top + rect.height / 2);
        applyTransform();
        saveSoon();
        setTimeout(function () { world.style.transition = ''; }, 340);
      } catch (e) {}
    }, 40);
    return true;
  };

  window.renderFolderTree = renderFolderTree;

  window.addEventListener('pagehide', function () { saveState(); });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') saveState();
  });
})();

/* ================= 左右栏收起 + 边缘恢复条 ================= */
(function () {
  'use strict';

  let edgeLeft = null;
  let edgeRight = null;

  function leftPanel() {
    return document.querySelector('aside.left') || document.querySelector('.left');
  }

  function rightPanel() {
    return document.getElementById('right');
  }

  function reflow() {
    try { if (typeof resize === 'function') resize(); } catch (e) {}
    try { if (typeof draw === 'function') draw(); } catch (e) {}
  }

  function ensureEdge(side) {
    if (side === 'left' && edgeLeft) return edgeLeft;
    if (side === 'right' && edgeRight) return edgeRight;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pgst-edge pgst-edge-' + side + ' pgst-hidden';
    b.id = 'pgst-edge-' + side;
    b.textContent = side === 'left' ? '›' : '‹';
    b.title = side === 'left' ? '展开项目栏' : '展开对话栏';
    b.onclick = function () { showPanel(side); };
    document.body.appendChild(b);
    if (side === 'left') edgeLeft = b;
    else edgeRight = b;
    return b;
  }

  function syncEdges() {
    const l = leftPanel();
    const r = rightPanel();
    const el = ensureEdge('left');
    const er = ensureEdge('right');
    el.classList.toggle('pgst-hidden', !(l && l.classList.contains('hidden')));
    er.classList.toggle('pgst-hidden', !(r && r.classList.contains('hidden')));
  }

  function splitterOf(side) {
    return document.getElementById(side === 'left' ? 'sp-left' : 'sp-right');
  }

  function hidePanel(side) {
    const p = side === 'left' ? leftPanel() : rightPanel();
    if (!p) return;
    p.classList.add('hidden');
    p.classList.remove('collapsed');
    const sp = splitterOf(side);
    if (sp) sp.style.display = 'none';
    syncEdges();
    reflow();
  }

  function showPanel(side) {
    const p = side === 'left' ? leftPanel() : rightPanel();
    if (!p) return;
    p.classList.remove('hidden');
    p.classList.remove('collapsed');
    const sp = splitterOf(side);
    if (sp) sp.style.display = '';
    syncEdges();
    reflow();
  }

  function makeBtn(text, title, side) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pgst-collapse-btn pgst-collapse-' + side;
    b.textContent = text;
    b.title = title;
    b.onclick = function (ev) {
      ev.stopPropagation();
      hidePanel(side);
    };
    return b;
  }

  function install() {
    const l = leftPanel();
    const r = rightPanel();
    if (l) {
      const brand = l.querySelector('.brand');
      if (brand && !brand.querySelector('.pgst-collapse-left')) {
        brand.appendChild(makeBtn('⟨', '收起项目栏', 'left'));
      }
    }
    if (r) {
      const tabs = r.querySelector('.rtabs');
      if (tabs && !tabs.querySelector('.pgst-collapse-right')) {
        tabs.appendChild(makeBtn('⟩', '收起对话栏', 'right'));
      }
    }
    syncEdges();
  }

  window.__PG_INSTALL_COLLAPSE__ = install;

  document.addEventListener('click', function (ev) {
    const l = leftPanel();
    if (!l || !l.contains(ev.target)) return;
    if (!ev.target.closest || !ev.target.closest('.rn, .rail-search-btn')) return;
    const r = rightPanel();
    if (!r) return;
    r.classList.remove('hidden');
    r.classList.remove('collapsed');
    const sp = splitterOf('right');
    if (sp) sp.style.display = '';
    syncEdges();
    reflow();
  }, true);

  install();
  window.addEventListener('load', install);
})();


/* 简单版本对比：对比该版本与其父版本的文件变更 */
async function loadCommitDiff(hash, host) {
  if (!host) return;
  if (host.dataset.open === '1') { host.dataset.open = '0'; host.innerHTML = ''; return; }
  host.dataset.open = '1';
  host.innerHTML = '<div class="pg-tip">加载中…</div>';
  try {
    const d = await fetch('/api/projects/' + encodeURIComponent(curProject) + '/git/diff?hash=' + encodeURIComponent(hash), { credentials: 'same-origin' }).then((r) => r.json());
    if (d.error) throw new Error(d.error);
    const groups = [
      ['新增', d.added || [], 'add'],
      ['修改', d.modified || [], 'mod'],
      ['删除', d.removed || [], 'del'],
    ];
    const total = groups.reduce((s, g) => s + g[1].length, 0);
    let html = '<div class="gh-diff"><div class="gh-diff-head">与上一版相比：新增 ' + (d.added || []).length + ' · 修改 ' + (d.modified || []).length + ' · 删除 ' + (d.removed || []).length + '</div>';
    if (!total) html += '<div class="pg-tip">这个版本与上一版没有文件变化</div>';
    groups.forEach((g) => {
      if (!g[1].length) return;
      html += '<div class="gh-diff-g"><b class="' + g[2] + '">' + g[0] + ' ' + g[1].length + '</b>';
      html += g[1].slice(0, 40).map((p) => '<span class="gh-diff-p">' + esc2(p) + '</span>').join('');
      html += '</div>';
    });
    html += '</div>';
    host.innerHTML = html;
  } catch (e) {
    host.innerHTML = '<div class="pg-tip">对比失败：' + esc2(e.message || e) + '</div>';
  }
}


/* 收件箱 AI 分类轮询：持续动画、当前文件、完成反馈，结构图/文件表同步刷新 */
(function () {
  let lastMoved = -1;
  function poll() {
    fetch('/api/ai/inbox', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (d) {
      if (!d || !d.ok) return;
      const pending = Number(d.pending || 0);
      const running = !!d.running;
      if (pending > 0 || running) {
        try { if (window.__PG_INBOX_STATUS__) window.__PG_INBOX_STATUS__(pending, running, null, d.current || ''); } catch (e) {}
      } else if (lastMoved >= 0 && (d.moved || 0) !== lastMoved && d.lastMoved) {
        try { if (window.__PG_INBOX_STATUS__) window.__PG_INBOX_STATUS__(0, false, d.lastMoved); } catch (e) {}
        toast('AI 已归类：' + d.lastMoved.name + ' → ' + d.lastMoved.folder, 2400);
        try { if (window.renderFolderTree) renderFolderTree(true); } catch (e) {}
        try { if (typeof renderFiles === 'function' && rightTab() === 'files') renderFiles(); } catch (e) {}
      } else {
        try { if (window.__PG_INBOX_STATUS__) window.__PG_INBOX_STATUS__(0, false, null); } catch (e) {}
      }
      lastMoved = d.moved || 0;
    }).catch(function () {});
  }
  setInterval(poll, 2000);
  setTimeout(poll, 800);
})();
;


/* AI 回答结束后：结构图与文件表都刷新（AI 可能移动/新建/删除过文件） */
function refreshAfterAi() {
  try { if (window.renderFolderTree) renderFolderTree(true); } catch (e) {}
  try {
    if (typeof renderFiles === 'function' && typeof rightTab === 'function' && rightTab() === 'files' && curProject) renderFiles();
  } catch (e) {}
}


/* 收件箱 AI 分类动画状态条 */
(function () {
  let el = null;
  function ensure() {
    if (el && document.body.contains(el)) return el;
    el = document.createElement('div');
    el.id = 'pg-inbox-status';
    el.className = 'pg-inbox-status hidden';
    el.innerHTML = '<span class="pg-inbox-spin"></span><span class="pg-inbox-txt"></span>';
    document.body.appendChild(el);
    return el;
  }
  window.__PG_INBOX_STATUS__ = function (pending, running, lastMoved, current) {
    try { if (typeof refreshDock === "function") refreshDock(); } catch (e) {}
    if (true) return;
    const box = ensure();
    const txt = box.querySelector('.pg-inbox-txt');
    box.onclick = function () {
      try {
        switchRight('files');
        filesState.dir = '00_收件箱';
        renderFiles();
        box.classList.add('hidden');
      } catch (e) {}
    };
    if (pending > 0 || running) {
      box.classList.remove('hidden');
      box.classList.remove('done');
      txt.textContent = 'AI 正在整理收件箱' + (current ? '：' + current : '') + '（剩余 ' + (pending || 1) + '）';
      return;
    }
    if (lastMoved) {
      box.classList.remove('hidden');
      box.classList.add('done');
      txt.textContent = '已归类：' + lastMoved.folder;
      setTimeout(function () { box.classList.add('hidden'); }, 2600);
      return;
    }
    box.classList.add('hidden');
  };
})();


/* 上传进度遮罩：上传期间显示文件数/当前文件/进度条 */
(function () {
  let el = null;
  function ensure() {
    if (el && document.body.contains(el)) return el;
    el = document.createElement('div');
    el.id = 'pg-upload-ov';
    el.className = 'pg-upload-ov hidden';
    el.innerHTML = '<div class="pg-up-box"><span class="pg-up-spin"></span>'
      + '<div class="pg-up-main"><div class="pg-up-title">正在上传…</div>'
      + '<div class="pg-up-sub"></div><div class="pg-up-bar"><i></i></div></div></div>';
    document.body.appendChild(el);
    return el;
  }
  window.__PG_UPLOAD_UI__ = {
    start: function (total) {
      const box = ensure();
      box.classList.remove('hidden');
      box.querySelector('.pg-up-title').textContent = '正在上传 ' + (total || 1) + ' 个文件…';
      box.querySelector('.pg-up-sub').textContent = '准备中';
      box.querySelector('.pg-up-bar i').style.width = '2%';
    },
    update: function (done, total, name) {
      const box = ensure();
      const pct = Math.max(2, Math.min(96, Math.round((done / (total || 1)) * 100)));
      box.querySelector('.pg-up-sub').textContent = (name ? name + ' ' : '') + done + ' / ' + (total || 1);
      box.querySelector('.pg-up-bar i').style.width = pct + '%';
    },
    finish: function (ok, fail) {
      const box = ensure();
      box.querySelector('.pg-up-title').textContent = '上传完成：成功 ' + (ok || 0) + (fail ? '，失败 ' + fail : '');
      box.querySelector('.pg-up-bar i').style.width = '100%';
      setTimeout(function () { box.classList.add('hidden'); }, 1200);
    },
    hide: function () { const box = ensure(); box.classList.add('hidden'); },
  };
})();


/* 上传遮罩样式（由脚本注入，避免额外 CSS 版本依赖） */
(function () {
  if (document.getElementById('pg-upload-style')) return;
  const st = document.createElement('style');
  st.id = 'pg-upload-style';
  st.textContent = '.pg-upload-ov{position:fixed;inset:0;z-index:9998;background:rgba(15,23,42,.18);display:flex;align-items:flex-end;justify-content:center;padding-bottom:70px}'
    + '.pg-upload-ov.hidden{display:none}'
    + '.pg-up-box{display:flex;gap:12px;align-items:center;background:#16283F;color:#fff;border-radius:14px;padding:14px 18px;min-width:300px;max-width:70vw;box-shadow:0 12px 30px rgba(0,0,0,.3)}'
    + '.pg-up-spin{width:18px;height:18px;border:2px solid rgba(255,255,255,.35);border-top-color:#fff;border-radius:50%;animation:pgUpSpin .8s linear infinite;flex:0 0 auto}'
    + '@keyframes pgUpSpin{to{transform:rotate(360deg)}}'
    + '.pg-up-main{flex:1;min-width:0}.pg-up-title{font-size:13px;font-weight:600}.pg-up-sub{font-size:12px;color:#B9C7D8;margin:2px 0 6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}'
    + '.pg-up-bar{height:4px;background:rgba(255,255,255,.18);border-radius:3px;overflow:hidden}.pg-up-bar i{display:block;height:100%;width:2%;background:#4FA3FF;border-radius:3px;transition:width .2s}';
  document.head.appendChild(st);
})();
