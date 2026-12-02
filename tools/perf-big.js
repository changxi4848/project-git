'use strict';
/* 大项目性能实测：造一个 800 条的项目，量「读取 / 布局 / 命中 / 序列化」耗时
   用法：node tools/perf-big.js [条数]
   用完自动清理（不污染正式数据）
*/
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const N = Number(process.argv[2] || 800);
const DB_FILE = path.resolve(__dirname, '..', 'server', 'data', 'app.db');
const L = require('../desktop/web/tree-layout.js');

const db = new DatabaseSync(DB_FILE);
const PID = 'p_perf';

function rnd(seed) { let s = seed; return () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648; }
const rand = rnd(42);
const TYPES = ['decision', 'plan', 'retro', 'output', 'doc', 'data', 'code'];

function build(n) {
  const list = [];
  // 主干：每 12 条分叉一次
  let mainChain = [];
  let seq = 0;
  for (let i = 0; i < n; i++) {
    const id = 'pf' + i;
    const isMat = i % 7 === 3;
    const type = isMat ? ['doc', 'data', 'code'][i % 3] : TYPES[Math.floor(rand() * 4)];
    const parent = isMat
      ? (mainChain[mainChain.length - 1] || null)
      : (mainChain.length ? mainChain[mainChain.length - 1] : null);
    const node = {
      id,
      project: PID,
      type,
      title: '节点 ' + i + ' 的一个稍微长一点的标题用于换行测试',
      summary: '这是第 ' + i + ' 条的简介，用来测试两行文本的高度计算。',
      content_at: '2026-' + String(1 + (i % 12)).padStart(2, '0') + '-' + String(1 + (i % 28)).padStart(2, '0'),
      status: rand() < 0.12 ? 'abandoned' : 'active',
      branch: isMat ? 'main' : (rand() < 0.25 ? 'side' : 'main'),
      parent,
      parents: parent ? [parent] : [],
      extra: { 理由: '理由 ' + i },
    };
    if (!isMat && rand() < 0.8) mainChain.push(id);
    else if (!isMat) seq++;
    list.push(node);
  }
  return list;
}

function timeIt(label, fn) {
  const t0 = process.hrtime.bigint();
  const out = fn();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log('  ' + label.padEnd(22) + ms.toFixed(1) + ' ms');
  return { out, ms };
}

console.log('=== 造数据 ===');
const nodes = build(N);
db.prepare('INSERT OR REPLACE INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
  .run(PID, '性能测试项目', new Date().toISOString(), new Date().toISOString());
const ins = db.prepare('INSERT OR REPLACE INTO nodes (id, project_id, json, version, updated_at, updated_by) VALUES (?, ?, ?, 1, ?, ?)');
const t0 = process.hrtime.bigint();
nodes.forEach((n) => ins.run(n.id, PID, JSON.stringify(n), new Date().toISOString(), 'perf'));
console.log('  写入 ' + nodes.length + ' 条：' + (Number(process.hrtime.bigint() - t0) / 1e6).toFixed(0) + ' ms');

console.log('\n=== 读取 ===');
const dbLoad = timeIt('loadState(全库)', () => {
  const rows = db.prepare('SELECT json FROM nodes').all();
  return rows.map((r) => JSON.parse(r.json));
});

const mine = dbLoad.out.filter((n) => n.project === PID);
console.log('  本项节点数 ' + mine.length);

console.log('\n=== 布局（前端每次打开都要跑）===');
const MAT = new Set(['document', 'data', 'code', 'doc']);
const mainPath = mine
  .filter((n) => !MAT.has(n.type) && (n.branch || 'main') === 'main')
  .sort((a, b) => String(a.content_at).localeCompare(String(b.content_at)))
  .map((n) => n.id);
const state = {
  nodes: mine.map((n) => ({
    id: n.id, parent: n.parent, type: n.type, status: n.status,
    title: n.title, date: n.content_at, edgeLabel: (n.extra && n.extra['理由']) || '',
  })),
  mainPath,
};
const lay = timeIt('PGLayout.layout', () => L.layout(state));

console.log('\n=== 命中测试（鼠标移动 200 次）===');
timeIt('hitTest × 200', () => {
  for (let i = 0; i < 200; i++) L.hitTest(lay.out, { x: 200 + i, y: 300 + i });
});

console.log('\n=== 序列化（每次保存/导出）===');
timeIt('JSON.stringify', () => JSON.stringify(mine));

const rects = Object.keys(lay.out.rects || {}).length;
console.log('\n结果：' + mine.length + ' 条 → 布局 ' + lay.ms.toFixed(1) + ' ms，矩形 ' + rects + ' 个');

console.log('\n=== 清理 ===');
db.prepare('DELETE FROM nodes WHERE project_id = ?').run(PID);
db.prepare('DELETE FROM projects WHERE id = ?').run(PID);
console.log('  已删除测试项目 ' + PID);

