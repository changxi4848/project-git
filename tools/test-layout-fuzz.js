'use strict';
/* 布局不变量 · 真实数据 + 随机变体
   用法：node tools/test-layout-fuzz.js [变体数]
   对每个场景跑同一组不变量，任一失败即退出码 1。
*/
const fs = require('fs');
const path = require('path');
const L = require('../desktop/web/tree-layout.js');

const VARIANTS = Number(process.argv[2] || 200);
const MAT = new Set(['document', 'data', 'code', 'doc']);

/* ---------- 从真实项目构造 layout 输入 ---------- */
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

/* ---------- 变体生成 ---------- */
function rnd(seed) { let s = seed; return () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648; }

function mutate(base, rand, idx) {
  const nodes = base.nodes.map((n) => Object.assign({}, n));
  const main = base.mainPath.slice();
  const pick = () => nodes[Math.floor(rand() * nodes.length)];
  const ops = 1 + Math.floor(rand() * 4);

  for (let k = 0; k < ops; k++) {
    const r = rand();
    if (r < 0.3 && nodes.length > 6) {
      // 删一个非主干节点
      const cand = nodes.filter((n) => !main.includes(n.id));
      if (cand.length) {
        const del = cand[Math.floor(rand() * cand.length)];
        nodes.splice(nodes.indexOf(del), 1);
        nodes.forEach((n) => { if (n.parent === del.id) n.parent = null; });
      }
    } else if (r < 0.55) {
      // 加一个侧枝节点
      const host = pick();
      nodes.push({
        id: 'x' + idx + '_' + k,
        parent: host.id,
        type: rand() < 0.4 ? ['doc', 'data', 'code'][k % 3] : 'decision',
        status: rand() < 0.25 ? 'abandoned' : 'active',
        title: '变体节点 ' + idx + '-' + k + ' 标题',
        date: '2026-' + String(1 + Math.floor(rand() * 12)).padStart(2, '0') + '-01',
        edgeLabel: rand() < 0.5 ? '一条衔接说明文字 ' + k : '',
      });
    } else if (r < 0.75) {
      // 改状态
      const n = pick(); n.status = n.status === 'abandoned' ? 'active' : 'abandoned';
    } else if (r < 0.9) {
      // 改日期（打乱顺序）
      const n = pick();
      n.date = '2026-' + String(1 + Math.floor(rand() * 12)).padStart(2, '0') + '-' + String(1 + Math.floor(rand() * 28)).padStart(2, '0');
    } else {
      // 加一个很长的标题（触发换行/高度变化）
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

/* ---------- 不变量 ---------- */
function checkScene(name, input) {
  const failures = [];
  const fail = (what, extra) => failures.push(what + (extra ? '：' + extra : ''));
  let res;
  try { res = L.layout(input); }
  catch (e) { return ['layout 抛错：' + e.message]; }

  const ids = input.nodes.map((n) => n.id);
  const rects = res.rects || {};

  // 1. 每个节点都有矩形
  const byIdIn = new Map(input.nodes.map((n) => [n.id, n]));
  const missing = ids.filter((id) => !rects[id]);
  if (missing.length) {
    const detail = missing.slice(0, 3).map((id) => {
      const n = byIdIn.get(id) || {};
      const p = byIdIn.get(n.parent) || {};
      return id + '(type=' + n.type + ', parent=' + n.parent + '/' + (p.type || '无') + ')';
    }).join(', ');
    fail('有节点没有矩形', detail);
  }

  // 2. 主干 X 对齐
  const trunkX = (input.mainPath || []).filter((id) => rects[id]).map((id) => rects[id].x);
  if (trunkX.length > 1) {
    const bad = trunkX.some((x) => Math.abs(x - trunkX[0]) > 0.01);
    if (bad) fail('主干左边界不齐', trunkX.slice(0, 4).join(','));
  }

  // 3. 卡片不重叠
  const arr = Object.keys(rects).map((id) => ({ id, r: rects[id] }));
  let ov = null;
  for (let i = 0; i < arr.length && !ov; i++) {
    for (let j = i + 1; j < arr.length; j++) {
      const a = arr[i].r, b = arr[j].r;
      const hit = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
      if (hit) { ov = arr[i].id + '×' + arr[j].id; break; }
    }
  }
  if (ov) fail('卡片重叠', ov);

  // 4. 材料在宿主左侧
  const matBad = [];
  const inById = new Map(input.nodes.map((n) => [n.id, n]));
  const resolveHost = (n) => {
    let p = n.parent, guard = 0;
    while (p && guard++ < 60) {
      const pn = inById.get(p);
      if (!pn) return null;
      if (!MAT.has(pn.type)) return p;
      p = pn.parent;
    }
    return null;
  };
  input.nodes.filter((n) => MAT.has(n.type)).forEach((n) => {
    const host = resolveHost(n);
    if (!host || !rects[n.id] || !rects[host]) return;
    const m = rects[n.id], h = rects[host];
    if (!(m.x + m.w < h.x)) matBad.push(n.id + '→' + host);
  });
  if (matBad.length) fail('材料没有落在宿主左侧', matBad.slice(0, 3).join(','));

  // 5. 线段只有横竖（正交）
  const diag = [];
  (res.edges || []).forEach((e) => {
    for (let i = 1; i < e.points.length; i++) {
      const p = e.points[i - 1], q = e.points[i];
      if (Math.abs(p.x - q.x) > 0.5 && Math.abs(p.y - q.y) > 0.5) diag.push(e.id);
    }
  });
  if (diag.length) fail('出现斜线', diag.slice(0, 3).join(','));

  // 6. 命中测试：中心点命中自己
  const hitBad = [];
  arr.forEach(({ id, r }) => {
    const got = L.hitTest(res, { x: r.x + r.w / 2, y: r.y + r.h / 2 });
    if (got !== id) hitBad.push(id + '→' + got);
  });
  if (hitBad.length) fail('命中测试不符', hitBad.slice(0, 3).join(','));

  // 7. 确定性
  const again = JSON.stringify(L.layout(input).rects);
  if (again !== JSON.stringify(res.rects)) fail('两次布局结果不一致');

  // 8. 引擎自带不变量
  try {
    const errs = L.assertLayout(res, input) || [];
    if (errs.length) fail('引擎不变量失败', errs.slice(0, 3).join('; '));
  } catch (e) {
    fail('assertLayout 抛错', e.message);
  }

  if (failures.length) {
    console.log('  ✗ ' + name);
    failures.slice(0, 4).forEach((f) => console.log('      · ' + f));
  }
  return failures;
}

/* ---------- 跑 ---------- */
const state = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'state.json'), 'utf8'));
const projects = [...new Set(state.nodes.map((n) => n.project))];
let total = 0, bad = 0;

console.log('=== 真实项目 ===');
projects.forEach((pid) => {
  const raw = state.nodes.filter((n) => n.project === pid);
  const input = toInput(raw);
  const f = checkScene(pid + '（' + raw.length + ' 条）', input);
  total++; if (f.length) bad++;
  if (!f.length) console.log('  ✓ ' + pid + '（' + raw.length + ' 条，主干 ' + input.mainPath.length + '）');
});

console.log('\n=== 随机变体 ×' + VARIANTS + ' ===');
const rand = rnd(20261202);
const baseInput = toInput(state.nodes);
for (let i = 0; i < VARIANTS; i++) {
  const v = mutate(baseInput, rand, i);
  if (!v.nodes.length) continue;
  const f = checkScene('变体#' + i, v);
  total++; if (f.length) bad++;
}

console.log('\n场景 ' + total + ' 个，失败 ' + bad + ' 个');
process.exit(bad ? 1 : 0);
