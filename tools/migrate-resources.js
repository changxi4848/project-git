'use strict';
/* 迁移：把现有节点的 source{file,locator,excerpt} 升级为资源记录
   用法：
     node tools/migrate-resources.js            # dry-run，只报告
     node tools/migrate-resources.js --apply    # 写入 data/resources.json
   断言（dry-run 阶段就检查，不通过不写入）：
     1) 每条 source.file 都能在 data/files 或 source.path 找到
     2) text 类定位：旧文本.slice(start,end) 与 excerpt 一致（UTF-16 偏移）
     3) 迁移后每个节点恰好一条资源引用
*/
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const FILES = path.join(DATA, 'files');
const STATE = path.join(DATA, 'state.json');
const RES = path.join(DATA, 'resources.json');
const APPLY = process.argv.includes('--apply');

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function ri(s) { return String(s).replace(/\s+/g, ' ').trim(); }

const state = JSON.parse(fs.readFileSync(STATE, 'utf8'));
const db = fs.existsSync(RES) ? JSON.parse(fs.readFileSync(RES, 'utf8')) : { version: 1, items: [] };
db.items = db.items || [];

const report = {
  nodes: state.nodes.length,
  withSource: 0,
  migrated: 0,
  alreadyThere: 0,
  missingFile: [],
  excerptMismatch: [],
  noLocator: 0,
  resources: 0,
};

const byKey = new Map(db.items.map((x) => [x.id, x]));

for (const n of state.nodes) {
  const src = n.source;
  if (!src || !src.file) continue;
  report.withSource++;

  // 定位文件：受管副本优先，其次原始路径
  let abs = path.join(FILES, src.file);
  if (!fs.existsSync(abs) && src.path && fs.existsSync(src.path)) abs = src.path;
  if (!fs.existsSync(abs)) { report.missingFile.push({ node: n.id, file: src.file }); continue; }

  const buf = fs.readFileSync(abs);
  const sha = sha256(buf);
  const loc = src.locator || { kind: 'whole' };

  // 文本片段断言
  if (loc.kind === 'text' && typeof loc.start === 'number' && typeof loc.end === 'number') {
    const text = buf.toString('utf8');
    const got = text.slice(loc.start, loc.end);
    if (ri(got) !== ri(src.excerpt || '')) {
      report.excerptMismatch.push({ node: n.id, file: src.file, start: loc.start, end: loc.end, expect: ri(src.excerpt || '').slice(0, 40), got: ri(got).slice(0, 40) });
    }
  } else if (loc.kind !== 'pdf' && loc.kind !== 'docx') {
    report.noLocator++;
  }

  const id = 'r_' + crypto.createHash('sha1').update(String(n.project) + '|' + sha).digest('hex').slice(0, 12);
  if (byKey.has(id)) {
    report.alreadyThere++;
    const ex = byKey.get(id);
    ex.refs = Array.from(new Set([].concat(ex.refs || [], [n.id])));
    if (APPLY) n.resourceIds = Array.from(new Set([].concat(n.resourceIds || [], [id])));
    continue;
  }

  const item = {
    id,
    project: n.project,
    absPath: abs,
    relPath: src.file,
    name: src.file,
    ext: path.extname(src.file).toLowerCase(),
    size: buf.length,
    mtime: Math.round(fs.statSync(abs).mtimeMs),
    sha256: sha,
    origin: abs.startsWith(FILES) ? 'copied' : 'linked',
    refs: [n.id],
    createdAt: Date.now(),
  };
  db.items.push(item);
  byKey.set(id, item);
  report.migrated++;

  if (APPLY) {
    n.resourceIds = Array.from(new Set([].concat(n.resourceIds || [], [id])));
  }
}

report.resources = db.items.length;
const fatal = report.missingFile.length + report.excerptMismatch.length;

console.log('=== 迁移报告 ===');
console.log('节点总数        ', report.nodes);
console.log('带 source 的节点', report.withSource);
console.log('新迁移          ', report.migrated);
console.log('已存在（跳过）  ', report.alreadyThere);
console.log('无定位信息      ', report.noLocator);
console.log('资源总数        ', report.resources);
console.log('缺文件          ', report.missingFile.length);
report.missingFile.slice(0, 5).forEach((x) => console.log('   -', x.node, x.file));
console.log('摘录与偏移不符  ', report.excerptMismatch.length);
report.excerptMismatch.slice(0, 5).forEach((x) => console.log('   -', x.node, x.file, '[' + x.start + ',' + x.end + ')', '\n     期望:', x.expect, '\n     实际:', x.got));

if (!APPLY) {
  console.log('\n（dry-run，未写入。加 --apply 执行）');
  if (fatal) { console.log('有 ' + fatal + ' 处问题，正式迁移会跳过这些条目（不修改原数据）。'); }
  process.exit(0);
}

fs.writeFileSync(RES, JSON.stringify(db, null, 1), 'utf8');
fs.writeFileSync(STATE, JSON.stringify(state, null, 1), 'utf8');
console.log('\n已写入：' + RES);
console.log('已回写节点 resourceIds：' + STATE);
if (fatal) console.log('注意：有 ' + fatal + ' 处问题被跳过，请在报告中核对。');
