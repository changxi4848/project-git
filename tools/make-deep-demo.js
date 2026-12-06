/* 生成一个层级很深的演示项目（用于测试结构图滚动/展开/连线） */
const BASE = process.argv[2];
const COOKIE = process.argv[3];
if (!BASE || !COOKIE) { console.error('用法: node make-deep-demo.js <base> <cookie>'); process.exit(1); }

const FOLDERS = {
  '01-产品线/01-核心产品/01-需求/01-详细需求/01-用户故事': 6,
  '01-产品线/01-核心产品/01-需求/02-验收标准': 4,
  '01-产品线/01-核心产品/02-设计/01-交互': 5,
  '01-产品线/01-核心产品/02-设计/02-视觉': 5,
  '01-产品线/01-核心产品/03-技术/01-接口': 4,
  '01-产品线/02-边缘产品/01-调研': 4,
  '01-产品线/02-边缘产品/02-原型': 3,
  '02-运营/01-活动/01-春季活动': 6,
  '02-运营/01-活动/02-夏季活动': 6,
  '02-运营/01-活动/03-秋季活动': 5,
  '02-运营/02-内容/01-文案': 5,
  '02-运营/02-内容/02-素材': 4,
  '03-数据/01-周报': 8,
  '03-数据/02-复盘': 4,
  '03-数据/03-看板': 3,
  '04-归档/01-历史版本': 5,
  '04-归档/02-旧资料': 4,
  '04-归档/03-交接文档': 3,
};

async function api(path, opts) {
  const r = await fetch(BASE + path, Object.assign({
    headers: { 'Content-Type': 'application/json', Cookie: COOKIE },
    credentials: 'same-origin',
  }, opts || {}));
  let j = null;
  try { j = await r.json(); } catch (e) {}
  if (!r.ok) throw new Error(path + ' -> ' + r.status + ' ' + JSON.stringify(j).slice(0, 160));
  return j;
}

(async () => {
  const name = '层级测试 · 深度目录';
  const st = await api('/api/state');
  let proj = (st.projects || []).find((p) => p.name === name);
  if (!proj) {
    proj = await api('/api/projects', { method: 'POST', body: JSON.stringify({ name, description: '多层级演示项目：用于测试结构图逐级展开、滚动、连线与 AI 归类' }) });
  }
  const pid = proj.id || proj.project || (proj.project && proj.project.id);
  if (!pid) throw new Error('创建项目失败: ' + JSON.stringify(proj));
  let made = 0;
  for (const [dir, count] of Object.entries(FOLDERS)) {
    for (let i = 1; i <= count; i++) {
      const nm = String(i).padStart(2, '0') + '_' + dir.split('/').pop() + '.md';
      const body = '# ' + dir + ' / ' + nm + '\n\n这是用于测试多层级结构图的示例文件。\n';
      const r = await fetch(BASE + '/api/files/upload?project=' + encodeURIComponent(pid) + '&path=' + encodeURIComponent(dir + '/' + nm), {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Cookie: COOKIE, 'X-File-Name': encodeURIComponent(nm) },
        body,
      });
      if (r.ok) made++;
    }
  }
  const s = await api('/api/projects/' + pid + '/structure?force=1');
  function depth(n) { return 1 + Math.max(0, ...(n.children || []).map(depth)); }
  console.log(JSON.stringify({ projectId: pid, files: made, topFolders: s.tree.children.length, depth: depth(s.tree), structureFiles: s.stats.files }));
})();
