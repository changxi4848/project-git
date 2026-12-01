'use strict';
/* 自检：不依赖 Electron，直接用 Node 跑布局并断言不变量 */
const L = require('../desktop/web/tree-layout.js');

function build() {
  const nodes = [
    { id: 'a', parent: null, type: 'decision', status: 'active', title: '抓串口协议', date: '10-24', edgeLabel: '' },
    { id: 'b', parent: 'a', type: 'decision', status: 'active', title: '排掉五条走不通的路', date: '10-26', edgeLabel: '不硬碰系统限制' },
    { id: 'm1', parent: 'a', type: 'data', status: 'active', title: '14 个按键 + 旋钮编码', date: '10-24' },
    { id: 'm2', parent: 'a', type: 'code', status: 'active', title: '安卓中继 App', date: '10-25' },
    { id: 'm3', parent: 'a', type: 'document', status: 'active', title: '协议抓取记录', date: '10-24' },
    { id: 'c', parent: 'b', type: 'decision', status: 'active', title: '反编译 Console 拿识别规则', date: '10-27', edgeLabel: '没有协议文档' },
    { id: 's1', parent: 'b', type: 'decision', status: 'active', title: '安卓中继先顶上', date: '10-25', edgeLabel: '' },
    { id: 'd', parent: 'c', type: 'decision', status: 'active', title: '收在 ESP32-S3 底座', date: '11-08', edgeLabel: '' },
    { id: 'f1', parent: 'c', type: 'decision', status: 'abandoned', title: 'PCB 做出来又放弃', date: '11-06', edgeLabel: '省掉打样' },
    { id: 'e', parent: 'd', type: 'output', status: 'active', title: '端到端实测', date: '11-09', edgeLabel: '' },
    { id: 's2', parent: 'd', type: 'decision', status: 'active', title: '加实验数据日志', date: '11-09', edgeLabel: '' },
  ];
  return { nodes, mainPath: ['a', 'b', 'c', 'd', 'e'] };
}

const state = build();
const res = L.layout(state);

let fail = 0;
function check(name, ok, extra) {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (ok ? '' : '  ' + (extra || '')));
  if (!ok) fail++;
}

console.log('布局：' + Object.keys(res.rects).length + ' 个矩形 / ' + res.edges.length + ' 条线 / ' + res.labels.length + ' 条标签');

/* 1. 主干直线 */
const xs = state.mainPath.map((id) => res.rects[id].x + res.rects[id].w / 2);
check('主干 X 全部相等', xs.every((x) => Math.abs(x - xs[0]) < 0.01), JSON.stringify(xs));

/* 2. 卡片不重叠 */
const ids = Object.keys(res.rects);
let ov = null;
for (let i = 0; i < ids.length && !ov; i++) {
  for (let j = i + 1; j < ids.length; j++) {
    const a = res.rects[ids[i]], b = res.rects[ids[j]];
    if (a.x < b.x + b.w - 0.01 && a.x + a.w > b.x + 0.01 && a.y < b.y + b.h - 0.01 && a.y + a.h > b.y + 0.01) { ov = ids[i] + '/' + ids[j]; break; }
  }
}
check('卡片两两不重叠', !ov, ov);

/* 3. 材料在宿主左侧 */
let matBad = null;
Object.keys(res.rects).forEach((id) => {
  if (res.roles[id] !== 'material' || matBad) return;
  const host = res.rects[res.materialHost[id]];
  if (!host || res.rects[id].x + res.rects[id].w > host.x - 24 + 0.01) matBad = id;
});
check('材料右缘 < 宿主左缘 - 24', !matBad, matBad);

/* 4. 材料连线贴边 */
let edgeBad = null;
res.edges.filter((e) => e.kind === 'material').forEach((e) => {
  const m = res.rects[e.to], h = res.rects[e.from];
  if (Math.abs(e.points[0].x - (m.x + m.w)) > 0.01 || Math.abs(e.points[e.points.length - 1].x - h.x) > 0.01) edgeBad = e.id;
});
check('材料线从材料右缘连到宿主左缘', !edgeBad, edgeBad);

/* 5. 决策线端点贴边 */
let decBad = null;
res.edges.filter((e) => e.kind === 'decision').forEach((e) => {
  const a = res.rects[e.from], b = res.rects[e.to];
  const p0 = e.points[0], pn = e.points[e.points.length - 1];
  if (Math.abs(p0.x - (a.x + a.w / 2)) > 0.01 || Math.abs(p0.y - (a.y + a.h)) > 0.01) decBad = e.id + ' 起点';
  if (Math.abs(pn.x - (b.x + b.w / 2)) > 0.01 || Math.abs(pn.y - b.y) > 0.01) decBad = e.id + ' 终点';
});
check('决策线端点落在卡片边缘', !decBad, decBad);

/* 6. 没有斜线 */
let diag = null;
res.edges.forEach((e) => {
  for (let i = 1; i < e.points.length; i++) {
    const u = e.points[i - 1], v = e.points[i];
    if (Math.abs(u.x - v.x) > 0.01 && Math.abs(u.y - v.y) > 0.01) diag = e.id;
  }
});
check('所有线段只有横竖', !diag, diag);

/* 7. 命中测试：每张卡中心点必须命中自己 */
let hitBad = null;
ids.forEach((id) => {
  const r = res.rects[id];
  const got = L.hitTest(res, { x: r.x + r.w / 2, y: r.y + r.h / 2 });
  if (got !== id) hitBad = id + ' → ' + got;
});
check('每张卡中心点命中自己', !hitBad, hitBad);

/* 8. 引擎自带断言 */
const errs = L.assertLayout(res, state);
check('引擎不变量全过', errs.length === 0, errs.slice(0, 3).join('; '));

/* 9. 主干不受侧枝影响 */
const s2 = build();
s2.nodes.push({ id: 'x1', parent: 'b', type: 'decision', status: 'abandoned', title: '再加一个失败枝', date: '11-10', edgeLabel: '' });
const res2 = L.layout(s2);
const same = state.mainPath.every((id) => JSON.stringify(res.rects[id]) === JSON.stringify(res2.rects[id]));
check('加侧枝后主干矩形不变', same);

/* 10. 确定性 */
const r1 = JSON.stringify(L.layout(build()));
const r2 = JSON.stringify(L.layout(build()));
check('同输入两次布局完全一致', r1 === r2);

console.log(fail ? '\n失败 ' + fail + ' 项' : '\n全部通过');
process.exit(fail ? 1 : 0);
