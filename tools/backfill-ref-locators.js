'use strict';
/* 回填：把旧节点上的 source.locator / excerpt 搬进引用表（ResourceRef）
   这样「引用」才真正带片段，而不是整份 whole。
   用法：node tools/backfill-ref-locators.js [--apply]
*/
const fs = require('fs');
const path = require('path');
const RES = require('../desktop/resources');

const DATA = path.resolve(__dirname, '..', 'data');
const APPLY = process.argv.includes('--apply');
const store = RES.createLocalStorage(DATA, path.join(DATA, 'files'));
const repo = RES.makeRepo(store);
const state = JSON.parse(fs.readFileSync(path.join(DATA, 'state.json'), 'utf8'));
const db = repo.raw();

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const textCache = new Map();
function textOf(abs) {
  if (textCache.has(abs)) return textCache.get(abs);
  let t = null;
  try { t = fs.readFileSync(abs, 'utf8'); } catch (e) { t = null; }
  textCache.set(abs, t);
  return t;
}

let updated = 0, kept = 0, mismatch = [];
const byNode = new Map(db.refs.map((r) => [r.nodeId, r]));
const resById = new Map(db.items.map((x) => [x.id, x]));

state.nodes.forEach((n) => {
  const s = n.source;
  if (!s || !s.file) return;
  const ref = byNode.get(n.id);
  if (!ref) return;
  const loc = s.locator || { kind: 'whole' };
  const next = { kind: loc.kind, start: loc.start, end: loc.end, page: loc.page };
  Object.keys(next).forEach((k) => next[k] === undefined && delete next[k]);

  if (loc.kind === 'text') {
    const res = resById.get(ref.resourceId);
    const t = res && res.absPath ? textOf(res.absPath) : null;
    if (t) {
      const got = t.slice(loc.start, loc.end);
      if (norm(got) !== norm(s.excerpt)) mismatch.push({ node: n.id, file: s.file, start: loc.start, end: loc.end });
    }
  }

  const same = JSON.stringify(ref.locator || {}) === JSON.stringify(next) && (ref.excerpt || '') === (s.excerpt || '');
  if (same) { kept++; return; }
  ref.locator = next;
  ref.excerpt = s.excerpt || '';
  updated++;
});

console.log('=== 回填引用片段 ===');
console.log('引用总数', db.refs.length);
console.log('已更新  ', updated);
console.log('已一致  ', kept);
console.log('摘录不符', mismatch.length);
mismatch.slice(0, 5).forEach((x) => console.log('   -', x.node, x.file, '[' + x.start + ',' + x.end + ')'));

if (!APPLY) { console.log('\n（dry-run，未写入。加 --apply 执行）'); process.exit(0); }
fs.writeFileSync(store.file, JSON.stringify(db, null, 1), 'utf8');
console.log('\n已写入：' + store.file);
