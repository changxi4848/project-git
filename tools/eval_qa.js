'use strict';
/* 简单问法 20 题（含标题词，覆盖当前四个项目） */
const path = require('path');
const store = require('../desktop/store');
const engine = require('../desktop/engine');
const qa = require('../desktop/qa');
store.init(path.join(__dirname, '..', 'data'));
store.load();
qa.init(store, engine);

const CASES = [
  { q: '为什么放弃 PCB？', expect: ['PCB', '放弃'] },
  { q: '排掉了哪五条走不通的路？', expect: ['平板'] },
  { q: '端到端实测的延迟是多少？', expect: ['8'] },
  { q: '固件用什么框架写的？', expect: ['ESP-IDF'] },
  { q: 'Excali 插件解决什么问题？', expect: ['卡顿'] },
  { q: 'Excali 的帧率是多少？', expect: ['125'] },
  { q: 'Excali 上架了什么版本？', expect: ['1.0.2'] },
  { q: 'Excali 下载量多少？', expect: ['142'] },
  { q: '审核打回了多少条警告？', expect: ['6'] },
  { q: '销量预测的 WAPE 是多少？', expect: ['17.3'] },
  { q: '基线 WAPE 是多少？', expect: ['26.8'] },
  { q: '预测用的是什么模型？', expect: ['LightGBM'] },
  { q: '便携版启动要多久？', expect: ['3.6'] },
  { q: '调入助手把任务从多久降到多久？', expect: ['10'] },
  { q: '扫码入库的点击从几次降到几次？', expect: ['13'] },
  { q: '调入助手的 API 成本是多少？', expect: ['20'] },
  { q: '财务实习梳理出哪些问题？', expect: ['账实'] },
  { q: '预测比赛现在到哪个阶段？', expect: ['复赛'] },
  { q: 'TourBox 底座用什么芯片？', expect: ['ESP32'] },
  { q: 'Excali 用什么打包？', expect: ['esbuild'] },
];

(async () => {
  const cfg = qa.describe();
  console.log(`模式: ${cfg.mode}  模型: ${cfg.model}`);
  console.log('─'.repeat(78));
  let ok = 0, ms = 0, modes = {};
  for (let i = 0; i < CASES.length; i++) {
    const c = CASES[i];
    const t0 = Date.now();
    const r = await qa.ask(c.q);
    ms += Date.now() - t0;
    const md = String(r.mode || 'local'); modes[md.startsWith('local') ? 'local' : 'model'] = (modes[md.startsWith('local') ? 'local' : 'model'] || 0) + 1;
    const ans = r.answer || '';
    const hit = c.expect.every((k) => ans.includes(k));
    if (hit) ok++;
    console.log(`${String(i + 1).padStart(2)}. ${hit ? '✅' : '❌'} ${c.q}`);
    if (!hit) console.log('     ' + ans.replace(/\n/g, ' ').slice(0, 90));
  }
  console.log('─'.repeat(78));
  console.log(`命中 ${ok}/${CASES.length} = ${(ok / CASES.length * 100).toFixed(0)}%`);
  console.log('模式分布:', JSON.stringify(modes));
  console.log(`平均耗时 ${(ms / CASES.length).toFixed(0)}ms`);
})();
