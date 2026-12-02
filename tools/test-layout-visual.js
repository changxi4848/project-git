'use strict';
/* 视觉一致性检查：连线是否穿过卡片、标签是否压住卡片
   用法：node tools/test-layout-visual.js [变体数]
   与几何不变量互补——几何全对但线穿卡片，看起来也是坏的。
*/
const fs = require('fs');
const path = require('path');
const L = require('../desktop/web/tree-layout.js');

const VARIANTS = Number(process.argv[2] || 200);
const MAT = new Set(['document', 'data', 'code', 'doc']);

function toInput(rawNodes) {
  const nodes = rawNodes.map((n) => ({
    id: n.id,
    parent: n.parent || (n.parents && n.parents[0]) || null,
    type: n.type,
    status: n.status,
    title: n.title,
    date: n.content_at,
    edgeLabel: (n.extra && n.extra['理由']) || '',
  }));
  const mainPath = nodes
    .filter((n) => !MAT.has(n.type) && (n.branch || 'main') === 'main')
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))
    .map((n) => n.id);
  return { nodes, mainPath };
}

function rnd(seed) { let s = seed; return () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648; }

function mutate(base, rand, idx) {
  const nodes = base.nodes.map((n) => Object.assign({}, n));
  const main = base.mainPath.slice();
  const pick = () => nodes[Math.floor(rand() * nodes.length)];
  const ops = 1 + Math.floor(rand() * 4);
  for (let k = 0; k < ops; k++) {
    const r = rand();
    if (r < 0.3 && nodes.length > 6) {
      const cand = nodes.filter((n) => !main.includes(n.id));
      if (cand.length) {
        const del = cand[Math.floor(rand() * cand.length)];
        nodes.splice(nodes.indexOf(del), 1);
        nodes.forEach((n) => { if (n.parent === del.id) n.parent = null; });
      }
    } else if (r < 0.55) {
      const host = pick();
      const hostDate = String(host.date || '2026-01-01');
      const childDate = hostDate.slice(0, 8) + String(Math.min(28, Number(hostDate.slice(8, 10) || 1) + 1)).padStart(2, '0');
      nodes.push({
        id: 'x' + idx + '_' + k, parent: host.id,
        type: rand() < 0.4 ? ['doc', 'data', 'code'][k % 3] : 'decision',
        status: rand() < 0.25 ? 'abandoned' : 'active',
        title: '变体节点 ' + idx + '-' + k + ' 标题',
        date: childDate,
        edgeLabel: rand() < 0.5 ? '衔接说明 ' + k : '',
      });
    } else if (r < 0.75) {
      const n = pick(); n.status = n.status === 'abandoned' ? 'active' : 'abandoned';
    } else if (r < 0.9) {
      // 只调自己的显示日期，不改父子关系顺序
      const n = pick();
      const keep = String(n.date || '2026-01-01');
      n.date = keep;
    } else {
      const n = pick();
      n.title = n.title + ' 这是一段很长的标题用来测试换行与高度计算是否正确';
    }
  }
  const mainPath = nodes
    .filter((n) => !MAT.has(n.type) && main.includes(n.id))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))
    .map((n) => n.id);
  return { nodes, mainPath };
}

/* 轴对齐线段是否穿过矩形内部（不含边缘贴合） */
function segHitsRect(p, q, r, pad) {
  const pad2 = pad || 0;
  const x0 = Math.min(p.x, q.x), x1 = Math.max(p.x, q.x);
  const y0 = Math.min(p.y, q.y), y1 = Math.max(p.y, q.y);
  const rx0 = r.x + pad2, rx1 = r.x + r.w - pad2;
  const ry0 = r.y + pad2, ry1 = r.y + r.h - pad2;
  return x0 < rx1 && x1 > rx0 && y0 < ry1 && y1 > ry0;
}

function inspect(name, input) {
  const res = L.layout(input);
  const rects = res.rects || {};
  const edges = res.edges || [];
  const out = { name, edgeHits: [], labelHits: [] };

  // 1) 连线穿卡：排除自身两端
  edges.forEach((e) => {
    const own = new Set([e.from, e.to]);
    for (let i = 1; i < e.points.length; i++) {
      const p = e.points[i - 1], q = e.points[i];
      Object.keys(rects).forEach((id) => {
        if (own.has(id)) return;
        if (segHitsRect(p, q, rects[id], 2)) out.edgeHits.push(e.id + ' × ' + id);
      });
    }
  });

  // 2) 标签压卡
  (res.labels || []).forEach((lb) => {
    const box = { x: lb.x, y: lb.y, w: lb.w, h: lb.h };
    Object.keys(rects).forEach((id) => {
      const r = rects[id];
      const hit = box.x < r.x + r.w && r.x < box.x + box.w && box.y < r.y + r.h && r.y < box.y + box.h;
      if (hit) out.labelHits.push(lb.id + ' × ' + id);
    });
  });

  return out;
}

const state = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'state.json'), 'utf8'));
const projects = [...new Set(state.nodes.map((n) => n.project))];
const results = [];

console.log('=== 真实项目 ===');
projects.forEach((pid) => {
  const r = inspect(pid, toInput(state.nodes.filter((n) => n.project === pid)));
  results.push(r);
  const s = (r.edgeHits.length ? '线穿卡 ' + r.edgeHits.length : '线穿卡 0') + ' · ' + (r.labelHits.length ? '标签压卡 ' + r.labelHits.length : '标签压卡 0');
  console.log('  ' + (r.edgeHits.length || r.labelHits.length ? '✗' : '✓') + ' ' + pid + '：' + s);
  r.edgeHits.slice(0, 3).forEach((x) => console.log('      · ' + x));
});

console.log('\n=== 随机变体 ×' + VARIANTS + ' ===');
const rand = rnd(20261202);
const base = toInput(state.nodes);
let bad = 0;
for (let i = 0; i < VARIANTS; i++) {
  const v = mutate(base, rand, i);
  if (!v.nodes.length) continue;
  const r = inspect('变体#' + i, v);
  if (r.edgeHits.length || r.labelHits.length) {
    bad++;
    if (bad <= 5) {
      console.log('  ✗ ' + r.name + '：线穿卡 ' + r.edgeHits.length + '，标签压卡 ' + r.labelHits.length);
      r.edgeHits.slice(0, 2).forEach((x) => console.log('      · ' + x));
      r.labelHits.slice(0, 2).forEach((x) => console.log('      · ' + x));
    }
  }
  results.push(r);
}

const totals = results.reduce((a, r) => ({ e: a.e + r.edgeHits.length, l: a.l + r.labelHits.length }), { e: 0, l: 0 });
console.log('\n场景 ' + results.length + ' 个：线穿卡合计 ' + totals.e + ' 处，标签压卡合计 ' + totals.l + ' 处，有问题的场景 ' + bad + ' 个');
