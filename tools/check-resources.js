'use strict';
/* 资源层自检：迁移旧数据 → 校验引用完整性 / 覆盖率 / 摘录偏移
   用法：node tools/check-resources.js
*/
const path = require('path');
const fs = require('fs');
const RES = require('../desktop/resources');

const DATA = path.resolve(__dirname, '..', 'data');
const store = RES.createLocalStorage(DATA, path.join(DATA, 'files'));
const repo = RES.makeRepo(store);
const state = JSON.parse(fs.readFileSync(path.join(DATA, 'state.json'), 'utf8'));
const db = repo.raw();

let fail = 0;
const check = (name, ok, extra) => {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (ok ? '' : '  ' + (extra || '')));
  if (!ok) fail++;
};

console.log('=== 资源层自检 ===');
console.log('资源', db.items.length, '条 / 引用', db.refs.length, '条 / 节点', state.nodes.length, '个\n');

/* 1. 引用完整性 */
const errs = repo.integrity(state.nodes);
check('引用都指向存在的节点与资源', errs.length === 0, errs.slice(0, 3).join('; '));

/* 2. 每条 source 都有对应引用 */
const noRef = state.nodes.filter((n) => n.source && n.source.file && !db.refs.some((r) => r.nodeId === n.id));
check('有 source 的节点都有引用', noRef.length === 0, noRef.map((n) => n.id).join(','));

/* 3. 引用不重复 */
const pair = new Set();
let dup = null;
db.refs.forEach((r) => {
  const k = r.nodeId + '|' + r.resourceId;
  if (pair.has(k)) dup = k;
  pair.add(k);
});
check('同一节点对同一资源只有一条引用', !dup, dup);

/* 4. 资源文件存在且哈希一致 */
let badHash = [];
db.items.forEach((r) => {
  if (!r.absPath || !fs.existsSync(r.absPath)) { badHash.push(r.name + '(缺失)'); return; }
  const sha = RES.sha256OfFile(r.absPath);
  if (r.sha256 && sha && sha !== r.sha256) badHash.push(r.name + '(内容变了)');
});
check('资源文件存在且哈希一致', badHash.length === 0, badHash.slice(0, 3).join(', '));

/* 5. 覆盖率口径：按资源去重 */
const projects = [...new Set(state.nodes.map((n) => n.project))];
projects.forEach((p) => {
  const cov = repo.coverage(p);
  const usedIds = new Set(repo.refsOf({ projectId: p }).map((r) => r.resourceId));
  const manual = repo.list(p).filter((x) => usedIds.has(x.id)).length;
  check('覆盖率按资源去重（' + p + '）', cov.used === manual && (cov.total === 0 ? cov.ratio === null : Math.abs(cov.ratio - manual / cov.total) < 0.001),
    'cov.used=' + cov.used + ' manual=' + manual + ' ratio=' + cov.ratio);
});

/* 6. 旧摘录可还原（文本类） */
let mismatch = [];
state.nodes.forEach((n) => {
  const s = n.source;
  if (!s || !s.file || !s.locator || s.locator.kind !== 'text') return;
  const abs = path.join(DATA, 'files', s.file);
  if (!fs.existsSync(abs)) return;
  const text = fs.readFileSync(abs, 'utf8');
  const got = text.slice(s.locator.start, s.locator.end);
  const norm = (x) => String(x).replace(/\s+/g, ' ').trim();
  if (norm(got) !== norm(s.excerpt || '')) mismatch.push(n.id);
});
check('旧摘录与偏移仍一致', mismatch.length === 0, mismatch.join(','));

/* 7. 版本：有哈希的资源至少要有一个 revision，且当前版本与哈希一致 */
let revBad = [];
db.items.forEach((r) => {
  const revs = r.revisions || [];
  if (r.sha256 && !revs.length) revBad.push(r.name + '(无版本)');
  const cur = revs.find((v) => v.id === r.currentRevisionId);
  if (r.sha256 && cur && cur.sha256 !== r.sha256) revBad.push(r.name + '(当前版本哈希不符)');
});
check('每个资源都有至少一个版本', revBad.length === 0, revBad.slice(0, 3).join(', '));

/* 8. 引用携带的片段必须与原文一致（文本类） */
let refBad = [];
db.refs.forEach((rf) => {
  const loc = rf.locator || {};
  if (loc.kind !== 'text') return;
  const res = db.items.find((x) => x.id === rf.resourceId);
  if (!res || !res.absPath || !fs.existsSync(res.absPath)) return;
  const text = fs.readFileSync(res.absPath, 'utf8');
  const got = text.slice(loc.start, loc.end);
  const norm2 = (x) => String(x).replace(/\s+/g, ' ').trim();
  if (norm2(got) !== norm2(rf.excerpt || '')) refBad.push(rf.id);
});
check('引用片段与原文一致', refBad.length === 0, refBad.slice(0, 3).join(','));

console.log(fail ? '\n失败 ' + fail + ' 项' : '\n全部通过');
process.exit(fail ? 1 : 0);
