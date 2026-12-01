'use strict';
/* 把 rebuild 换成新引擎（tree-layout v2），并让 draw 消费 edges/labels */
const fs = require('fs');
const p = process.argv[2] || 'desktop/web/app.js';
let s = fs.readFileSync(p, 'utf8');

const REBUILD = `function rebuild() {
  const vn = S.nodes.filter((n) => n.status !== 'deleted' && n.project === curProject);
  if (!vn.length) {
    model = { items: [], byId: new Map(), links: [], labels: [], trunk: [], binfo: [], boxes: [] };
    draw(); return;
  }
  const byNid = new Map(vn.map((n) => [n.id, n]));
  const ps = (n) => ((n.parents && n.parents.length) ? n.parents : (n.parent ? [n.parent] : [])).filter((x) => byNid.has(x));

  const kidsCount = new Map();
  vn.forEach((n) => ps(n).forEach((q) => kidsCount.set(q, (kidsCount.get(q) || 0) + 1)));
  const hasKid = (n) => (kidsCount.get(n.id) || 0) > 0;

  vn.forEach((n) => {
    if (n.status === 'abandoned' && (n.branch || 'main') === 'main' && !hasKid(n)) n.branch = 'feat/abandoned-' + n.id;
  });

  const TRUNK_TYPES = new Set(['decision', 'output']);
  const trunk = vn
    .filter((n) => (TRUNK_TYPES.has(n.type) || ((n.type === 'plan' || n.type === 'retro') && (!ps(n).length || hasKid(n)))) && (n.branch || 'main') === 'main')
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
      x: r.x + r.w / 2, y: r.y + r.h / 2, w: r.w, h: r.h,
      dead: (byNid.get(id) || {}).status === 'abandoned',
    };
    items.push(it); byId.set(id, it);
  });

  model = { items, byId, links: res.edges, labels: res.labels, trunk: [], binfo: [], boxes: [] };

  const cnt = document.getElementById('st-count');
  if (cnt) cnt.textContent = vn.length + ' 条记录 · ' + res.edges.length + ' 条关系';

  draw(); fit();
}`;

const a0 = s.indexOf('function rebuild() {');
const a1 = s.indexOf('/* ================= 相机 ================= */');
if (a0 < 0 || a1 < 0) throw new Error('rebuild 定位失败');
s = s.slice(0, a0) + REBUILD + '\n\n' + s.slice(a1);

/* ---- draw：把 links 循环换成新语义，并追加标签绘制 ---- */
const d0 = s.indexOf('  // ---------- 连线（全部来自布局结果） ----------');
const d1 = s.indexOf('  // 材料衔接：材料右缘 → 宿主左缘');
if (d0 < 0 || d1 < 0) throw new Error('draw 定位失败');

const DRAW = `  // ---------- 连线 ----------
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
    ctx.fillStyle = '#F6F8FB'; ctx.fill();
    ctx.strokeStyle = '#E2E8F0'; ctx.lineWidth = 0.8; ctx.stroke();
    ctx.fillStyle = '#4E5A67';
    ctx.font = '400 11px "Microsoft YaHei"';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(L0.text, r.x + r.w / 2, r.y + r.h / 2 + 0.5);
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  });

`;
s = s.slice(0, d0) + DRAW + s.slice(d1);

fs.writeFileSync(p, s);
console.log('rebuild/draw replaced');
