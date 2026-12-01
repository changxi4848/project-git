'use strict';
/* 难问法 20 题（全部换说法，不出现条目原名） */
const path = require('path');
const store = require('../desktop/store');
const engine = require('../desktop/engine');
const qa = require('../desktop/qa');
store.init(path.join(__dirname, '..', 'data'));
store.load();
qa.init(store, engine);

const CASES = [
  { c: '事实', q: '最后为什么没自己做板子？', expect: ['放弃'] },
  { c: '事实', q: '这个盒子插上就能用，靠的是什么？', expect: ['ESP32'] },
  { c: '事实', q: '按下去到屏幕有反应，中间隔了多久？', expect: ['8'] },
  { c: '事实', q: '画布画到几千笔之后会怎样？', expect: ['卡'] },
  { c: '事实', q: '手势拖动的时候帧率大概多少？', expect: ['70'] },
  { c: '事实', q: '这个插件有多少人在用？', expect: ['142'] },
  { c: '事实', q: '预测误差比原来好了多少？', expect: ['17.3'] },
  { c: '事实', q: '不装环境的情况下，打开要等多久？', expect: ['3.6'] },
  { c: '事实', q: '财务那个工具花了多少钱调用接口？', expect: ['20'] },
  { c: '事实', q: '扫码一共要按几次？', expect: ['2'] },
  { c: '状态', q: '哪条路线试过但放弃了？', expect: ['放弃'] },
  { c: '状态', q: 'PCB 那条路后来还做吗？', expect: ['放弃'] },
  { c: '状态', q: '插件现在发布了没有？', expect: ['1.0.2'] },
  { c: '状态', q: '比赛进行到哪一步了？', expect: ['复赛'] },
  { c: '状态', q: '财务那两件工具现在还在用吗？', expect: ['在'] },
  { c: '跨项目', q: '哪些项目里有被否掉的做法？', expect: ['放弃'] },
  { c: '跨项目', q: '四个项目里哪个是硬件相关的？', expect: ['ESP32'] },
  { c: '跨项目', q: '哪些项目给出了具体性能数字？', expect: ['8'] },
  { c: '溯源', q: '「94 个事件零丢失」写在哪份材料里？', expect: ['底座实测'] },
  { c: '溯源', q: '「4650 个元素」出自哪份记录？', expect: ['性能实测'] },
];

(async () => {
  const cfg = qa.describe();
  console.log(`模式: ${cfg.mode}  模型: ${cfg.model}   题目: ${CASES.length}（全部换说法）`);
  console.log('─'.repeat(84));
  const byCat = {};
  let ok = 0, ms = 0;
  for (let i = 0; i < CASES.length; i++) {
    const c = CASES[i];
    const t0 = Date.now();
    let r;
    try { r = await qa.ask(c.q); } catch (e) { r = { answer: '' }; }
    ms += Date.now() - t0;
    const ans = r.answer || '';
    const hit = c.expect.every((k) => ans.includes(k));
    if (hit) ok++;
    byCat[c.c] = byCat[c.c] || { n: 0, ok: 0 };
    byCat[c.c].n++; if (hit) byCat[c.c].ok++;
    console.log(`${String(i + 1).padStart(2)}. [${c.c}] ${hit ? '✅' : '❌'} ${c.q}`);
    if (!hit) console.log('     答: ' + ans.replace(/\n/g, ' ').slice(0, 84));
  }
  console.log('─'.repeat(84));
  console.log(`总命中 ${ok}/${CASES.length} = ${(ok / CASES.length * 100).toFixed(0)}%`);
  Object.entries(byCat).forEach(([k, v]) => console.log(`  ${k}: ${v.ok}/${v.n}`));
  console.log(`平均耗时 ${(ms / CASES.length).toFixed(0)}ms`);
})();
