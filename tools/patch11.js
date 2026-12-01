'use strict';
/* 1) 右栏顶栏收拾干净 2) 导出文件改成"来龙去脉"结构 */
const fs = require('fs');
const W = 'D:/03_code_list/project-git-项目知识时间轴/desktop/web/';

/* ---------- 1) 顶栏：一个收起按钮 + 状态内联 ---------- */
let h = fs.readFileSync(W + 'index.html', 'utf8');

h = h.replace(/    <div class="rtabs">[\s\S]*?<\/div>\n/, `    <div class="rtabs">
      <b class="rt" data-rt="chat">对话</b>
      <b class="rt" data-rt="detail">节点详情</b>
      <span class="grow"></span>
      <span id="ask-mode" class="ask-mode">本地</span>
      <button id="right-collapse" class="rt-collapse" title="收起右栏">⇥</button>
    </div>
`);

// 删掉独立的聊天头（标题已去掉，只剩一个多余的行和一个叉）
h = h.replace(/      <div class="ask-head">[\s\S]*?<\/div>\n/, '');

fs.writeFileSync(W + 'index.html', h);

/* ---------- 2) 样式 ---------- */
let c = fs.readFileSync(W + 'style.css', 'utf8');
c += `

/* 右栏顶栏：一行放下 页签 + 状态 + 收起 */
.rtabs{height:42px; padding:0 8px 0 10px; gap:2px}
.rtabs .rt-collapse{margin-left:2px; width:28px; height:26px; border:1px solid #DCE4EE; background:#fff;
  border-radius:7px; color:#5B6673; font-size:12px; line-height:1; cursor:pointer;
  display:flex; align-items:center; justify-content:center; position:static}
.rtabs .rt-collapse:hover{background:#F0F4FA; color:#1F3A5F}
.rtabs #ask-mode{margin:0 6px 0 0; white-space:nowrap}
#ask .ask-head{display:none !important}
#ask .ask-body{padding-top:14px}
`;
fs.writeFileSync(W + 'style.css', c);

/* ---------- 3) 导出：来龙去脉 ---------- */
let a = fs.readFileSync(W + 'app.js', 'utf8');
const s0 = a.indexOf('function buildExport(projectId) {');
const s1 = a.indexOf('let exportTimer = null;');
if (s0 < 0 || s1 < 0) throw new Error('buildExport 定位失败');

const EXPORT = `function buildExport(projectId) {
  const vn = S.nodes.filter((n) => n.project === projectId && n.status !== 'deleted');
  const byId = new Map(vn.map((n) => [n.id, n]));
  const proj = (S.projects.find((p) => p.id === projectId) || {});
  const parentOf = (n) => n.parent || (n.parents && n.parents[0]) || null;
  const kidsOf = (id) => vn.filter((x) => parentOf(x) === id)
    .sort((p, q) => String(p.content_at).localeCompare(String(q.content_at)));
  const roots = vn.filter((n) => !byId.has(parentOf(n)))
    .sort((p, q) => String(p.content_at).localeCompare(String(q.content_at)));

  const MAT = new Set(['doc', 'data', 'code']);
  const trunk = vn.filter((n) => !MAT.has(n.type) && (n.branch || 'main') === 'main')
    .sort((p, q) => String(p.content_at).localeCompare(String(q.content_at)));
  const abandoned = vn.filter((n) => n.status === 'abandoned');
  const materials = vn.filter((n) => MAT.has(n.type));
  const dates = vn.map((n) => String(n.content_at || '').slice(0, 10)).filter(Boolean).sort();

  const L = [];
  L.push('# ' + (proj.name || projectId));
  L.push('');
  L.push('> 给 AI 的读法：先看「一、这个项目在做什么」，再顺着「二、主线」按时间读；');
  L.push('> 「三、放弃过的路」里是失败尝试与原因，不要当成现行方案；');
  L.push('> 「四、材料」给出原文文件名与字符区间，引用时用「文件 + 区间」。');
  L.push('');
  L.push('## 一、这个项目在做什么');
  L.push('');
  if (trunk[0]) {
    L.push('- 起点：' + trunk[0].title + '（' + String(trunk[0].content_at).slice(0, 10) + '）');
    if (trunk[0].summary) L.push('  - ' + trunk[0].summary);
  }
  if (trunk.length) {
    const last = trunk[trunk.length - 1];
    L.push('- 目前走到：' + last.title + '（' + String(last.content_at).slice(0, 10) + '）');
    if (last.summary) L.push('  - ' + last.summary);
  }
  L.push('- 规模：' + vn.length + ' 条记录（主线 ' + trunk.length + ' · 材料 ' + materials.length + ' · 放弃 ' + abandoned.length + '）');
  if (dates.length) L.push('- 时间跨度：' + dates[0] + ' → ' + dates[dates.length - 1]);
  L.push('');

  L.push('## 二、主线（按时间，缩进即层级）');
  L.push('');
  const walk = (n, depth) => {
    const pad = '  '.repeat(depth);
    const type = TYPE_NAME[n.type] || n.type;
    const st = n.status === 'abandoned' ? '【已放弃】' : (n.status === 'superseded' ? '【已取代】' : '');
    L.push(pad + '- ' + String(n.content_at).slice(0, 10) + '（' + type + '）' + n.title + st);
    if (n.summary) L.push(pad + '  - 结论：' + String(n.summary).replace(/\\s+/g, ' '));
    const why = n.extra && n.extra['理由'];
    if (why) L.push(pad + '  - 理由：' + String(why).replace(/\\s+/g, ' '));
    if (n.source && n.source.file) L.push(pad + '  - 出处：' + n.source.file + locText(n.source));
    kidsOf(n.id).filter((k) => !MAT.has(k.type) && (k.branch || 'main') === 'main').forEach((k) => walk(k, depth + 1));
  };
  roots.forEach((n) => walk(n, 0));
  L.push('');

  L.push('## 三、放弃过的路（不要当成现行方案）');
  L.push('');
  if (!abandoned.length) L.push('- 无');
  abandoned.forEach((n) => {
    L.push('- ' + String(n.content_at).slice(0, 10) + ' · ' + n.title);
    const why = n.extra && n.extra['理由'];
    L.push('  - 为什么放弃：' + (why ? String(why).replace(/\\s+/g, ' ') : (n.summary || '未记录')));
    if (n.source && n.source.file) L.push('  - 记录位置：' + n.source.file + locText(n.source));
  });
  L.push('');

  L.push('## 四、材料（原文索引）');
  L.push('');
  if (!materials.length) L.push('- 无');
  materials.forEach((n) => {
    const host = byId.get(parentOf(n));
    L.push('- ' + (n.source && n.source.file ? n.source.file : n.title) +
      (n.source ? locText(n.source) : '') +
      '　属于：' + (host ? host.title : '未挂载'));
  });
  L.push('');
  L.push('---');
  L.push('> 由「项目Git」自动生成，随项目内容更新。人工编辑请改应用内条目，不要直接改本文件。');

  const json = {
    project: { id: projectId, name: proj.name || projectId },
    generatedAt: new Date().toISOString(),
    stats: { total: vn.length, trunk: trunk.length, materials: materials.length, abandoned: abandoned.length },
    span: dates.length ? { from: dates[0], to: dates[dates.length - 1] } : null,
    outline: trunk.map((n) => ({ id: n.id, date: n.content_at, type: n.type, title: n.title, status: n.status, parent: parentOf(n) })),
    abandoned: abandoned.map((n) => ({ id: n.id, title: n.title, date: n.content_at, reason: (n.extra && n.extra['理由']) || '', parent: parentOf(n) })),
    nodes: vn.map((n) => ({
      id: n.id, title: n.title, type: n.type, status: n.status, date: n.content_at,
      summary: n.summary || '', reason: (n.extra && n.extra['理由']) || '',
      parent: parentOf(n), branch: n.branch || 'main',
      source: n.source ? { file: n.source.file, locator: n.source.locator || null } : null,
    })),
  };
  return { md: L.join('\\n') + '\\n', json: JSON.stringify(json, null, 1) };
}

function locText(src) {
  const loc = (src && src.locator) || {};
  if (loc.kind === 'pdf') return '（第 ' + loc.page + ' 页）';
  if (loc.start != null) return '（第 ' + loc.start + '–' + loc.end + ' 字）';
  return '';
}

`;
a = a.slice(0, s0) + EXPORT + a.slice(s1);
fs.writeFileSync(W + 'app.js', a);
console.log('header cleaned + export outline');
