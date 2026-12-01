'use strict';
/* 把 app.js 的几何层换成 PGLayout，并把连线绘制改为读 model.links */
const fs = require('fs');
const p = process.argv[2] || 'app.js';
let s = fs.readFileSync(p, 'utf8');

const REBUILD = `function rebuild() {
  const vn = S.nodes.filter((n) => n.status !== 'deleted' && n.project === curProject);
  if (!vn.length) { model = { items: [], byId: new Map(), trunk: [], binfo: [], boxes: [], links: [], mats: [] }; draw(); return; }
  const byNid = new Map(vn.map((n) => [n.id, n]));
  const ps = (n) => ((n.parents && n.parents.length) ? n.parents : (n.parent ? [n.parent] : [])).filter((x) => byNid.has(x));

  const kidsCount = new Map();
  vn.forEach((n) => ps(n).forEach((q) => kidsCount.set(q, (kidsCount.get(q) || 0) + 1)));
  const hasKid = (n) => (kidsCount.get(n.id) || 0) > 0;

  // 终止尝试：已放弃且无后继 → 侧枝（画 ×）
  vn.forEach((n) => {
    if (n.status === 'abandoned' && (n.branch || 'main') === 'main' && !hasKid(n)) n.branch = 'feat/abandoned-' + n.id;
  });

  const TRUNK_TYPES = new Set(['decision', 'output']);
  const trunk = vn
    .filter((n) => (TRUNK_TYPES.has(n.type) || ((n.type === 'plan' || n.type === 'retro') && (!ps(n).length || hasKid(n)))) && (n.branch || 'main') === 'main')
    .sort((a, b) => msOf(a.content_at) - msOf(b.content_at));
  const trunkSet = new Set(trunk.map((n) => n.id));

  // 侧枝
  const branchMap = new Map();
  vn.forEach((n) => {
    const b = n.branch || 'main';
    if (b === 'main') return;
    if (!branchMap.has(b)) branchMap.set(b, []);
    branchMap.get(b).push(n);
  });

  // 材料：不属于主干也不属于侧枝的资料/数据/代码/方案/复盘
  const MAT_TYPES = new Set(['doc', 'data', 'code', 'plan', 'retro']);
  const matOwner = new Map();
  vn.forEach((n) => {
    if (!MAT_TYPES.has(n.type) || trunkSet.has(n.id)) return;
    if ([...branchMap.values()].some((l) => l.includes(n))) return;
    let q = byNid.get(ps(n)[0]), guard = 0, owner = null;
    while (q && guard++ < 20) { if (trunkSet.has(q.id)) { owner = q.id; break; } q = byNid.get(ps(q)[0]); }
    if (!owner) {
      const t = msOf(n.content_at); let best = null, bd = Infinity;
      trunk.forEach((c) => { const d = Math.abs(msOf(c.content_at) - t); if (d < bd) { bd = d; best = c; } });
      owner = best && best.id;
    }
    if (!owner) return;
    if (!matOwner.has(owner)) matOwner.set(owner, []);
    matOwner.get(owner).push(n);
  });

  // ---- 组装布局输入 ----
  const chain = trunk.map((n) => ({ id: n.id, w: CARD_W, h: cardHeight(n.title) }));

  const branches = [];
  [...branchMap.entries()].forEach(([, list]) => {
    const sorted = list.slice().sort((a, b) => msOf(a.content_at) - msOf(b.content_at));
    let parentId = null;
    for (const n of sorted) { const q = ps(n)[0]; if (q && trunkSet.has(q)) { parentId = q; break; } }
    if (!parentId) {
      const t = msOf(sorted[0].content_at); let best = null, bd = Infinity;
      trunk.forEach((c) => { const d = Math.abs(msOf(c.content_at) - t); if (d < bd) { bd = d; best = c; } });
      parentId = best && best.id;
    }
    sorted.forEach((n, i) => {
      branches.push({
        id: n.id, parentId,
        w: Math.round(CARD_W * 0.84),
        h: Math.max(84, cardHeight(n.title) - 8),
        dead: n.status === 'abandoned' && !hasKid(n),
        order: i,
      });
    });
  });

  const materials = {};
  matOwner.forEach((list, ownerId) => {
    materials[ownerId] = list.slice(0, 3).map((n) => ({ id: n.id, w: CARD_W - 52, h: MAT_H - 12 }));
  });

  const L = PGLayout.layout({ chain, branches, materials });
  const nodeOf = (id) => byNid.get(id);
  const items = [];
  const byId = new Map();
  L.items.forEach((r) => {
    const n = nodeOf(r.id);
    const it = {
      id: r.id, n, kind: r.kind === 'material' ? 'material' : 'commit',
      x: r.x + r.w / 2, y: r.y + r.h / 2, w: r.w, h: r.h,
      side: r.kind === 'branch' || r.kind === 'branchDead',
      dead: r.kind === 'branchDead',
      more: 0,
    };
    items.push(it); byId.set(r.id, it);
  });
  // 材料「+N」
  matOwner.forEach((list, ownerId) => {
    const host = byId.get(ownerId);
    if (host && list.length > 3) {
      const extra = list.slice(3);
      extra.forEach((n) => { byId.delete(n.id); });
    }
  });

  model = { items, byId, trunk: [], binfo: [], boxes: [], links: L.links, mats: L.mats };
  draw(); fit();
  const cnt = document.getElementById('st-count');
  if (cnt) cnt.textContent = vn.length + ' 条记录 · ' + L.links.length + ' 条关系';
}`;

const DRAW_LINKS = `  // ---------- 连线（全部来自布局结果） ----------
  (model.links || []).forEach((l) => {
    const dead = l.kind === 'dead';
    const pts = l.points;
    ctx.strokeStyle = dead ? '#B7C2CE' : '#C2CEDB';
    ctx.lineWidth = dead ? 1.5 : 1.8;
    if (dead) ctx.setLineDash([5, 4]);
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.stroke();
    if (dead) ctx.setLineDash([]);

    const end = pts[pts.length - 1];
    const prev = pts[pts.length - 2] || end;
    const up = Math.abs(end.y - prev.y) > Math.abs(end.x - prev.x);
    ctx.beginPath();
    if (up) { ctx.moveTo(end.x, end.y); ctx.lineTo(end.x - 4.5, end.y - 9); ctx.lineTo(end.x + 4.5, end.y - 9); }
    else { ctx.moveTo(end.x, end.y); ctx.lineTo(end.x - 9, end.y - 4.5); ctx.lineTo(end.x - 9, end.y + 4.5); }
    ctx.closePath(); ctx.fillStyle = dead ? '#B7C2CE' : '#C2CEDB'; ctx.fill();

    if (dead) {
      const tx = end.x, ty = end.y;
      ctx.strokeStyle = '#AEB8C4'; ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(tx - 5, ty - 12); ctx.lineTo(tx + 5, ty - 2);
      ctx.moveTo(tx + 5, ty - 12); ctx.lineTo(tx - 5, ty - 2);
      ctx.stroke();
      ctx.font = '400 10.5px "Microsoft YaHei"'; ctx.fillStyle = '#98A5B1';
      ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
      ctx.fillText('已放弃', tx, ty - 15);
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      return;
    }

    // 过渡说明：主干相邻节点之间显示「理由」
    const child = byId.get ? model.byId.get(l.to) : null;
    const why = (child && child.n && child.n.extra && child.n.extra['理由']) || '';
    if (!why) return;
    const a = model.byId.get(l.from), b = model.byId.get(l.to);
    if (!a || !b) return;
    const gapW = Math.min(220, Math.max(120, Math.abs(b.y - a.y) - b.h));
    const lines = wrapText(why, gapW, '400 11.5px "Microsoft YaHei"', 3);
    ctx.font = '400 11.5px "Microsoft YaHei"';
    const tw = Math.min(gapW, Math.max(...lines.map((t) => ctx.measureText(t).width))) + 20;
    const th = lines.length * 16 + 12;
    const midY = (a.y + a.h / 2 + b.y - b.h / 2) / 2;
    const mx = b.x + 78 + tw / 2;
    roundRect(mx - tw / 2, midY - th / 2, tw, th, 7);
    ctx.fillStyle = '#F4F7FB'; ctx.fill();
    ctx.strokeStyle = '#E2E8F0'; ctx.lineWidth = 0.8; ctx.stroke();
    ctx.fillStyle = '#4E5A67'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    lines.forEach((ln, k) => ctx.fillText(ln, mx, midY - th / 2 + 15 + k * 16));
    ctx.textAlign = 'left';
  });

  // 材料容器`;

/* ---- 替换 rebuild ---- */
const a0 = s.indexOf('function rebuild() {');
const a1 = s.indexOf('/* ================= 相机 ================= */');
if (a0 < 0 || a1 < 0) throw new Error('rebuild 定位失败');
s = s.slice(0, a0) + REBUILD + '\n\n' + s.slice(a1);

/* ---- 替换连线绘制 ---- */
const b0 = s.indexOf('  const trunk = model.trunk || [];');
const b1 = s.indexOf('  // 材料容器');
if (b0 < 0 || b1 < 0) throw new Error('连线定位失败');
s = s.slice(0, b0) + DRAW_LINKS + s.slice(b1 + '  // 材料容器'.length);

fs.writeFileSync(p, s);
console.log('app.js patched:', (s.length / 1024).toFixed(1) + ' KB');
