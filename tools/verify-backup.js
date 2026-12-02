'use strict';
/* 校验备份是否可用：
     node tools/verify-backup.js --list
     node tools/verify-backup.js --file manual-xxx.db
   输出：integrity_check 结果 + 关键表条数
*/
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const args = process.argv.slice(2);
const get = (n) => { const i = args.indexOf('--' + n); return i < 0 ? null : (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true); };

const ROOT = path.resolve(__dirname, '..');
const dataDir = path.resolve(ROOT, get('data') || 'server/data');
const dir = path.join(dataDir, 'backups');

function verify(file) {
  const p = path.join(dir, file);
  if (!fs.existsSync(p)) return { file, ok: false, error: '文件不存在' };
  let db = null;
  try {
    db = new DatabaseSync(p, { readOnly: true });
    const row = db.prepare('PRAGMA integrity_check').all()[0] || {};
    const detail = String(Object.values(row)[0] || '');
    const count = (t) => { try { return db.prepare('SELECT COUNT(*) AS c FROM ' + t).get().c; } catch (e) { return null; } };
    return { file, ok: detail.toLowerCase() === 'ok', detail, nodes: count('nodes'), projects: count('projects'), refs: count('refs') };
  } catch (e) {
    return { file, ok: false, error: String(e.message || e) };
  } finally { try { if (db) db.close(); } catch (e) {} }
}

if (get('list')) {
  const items = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.db')).sort().reverse() : [];
  if (!items.length) { console.log('没有备份。'); process.exit(0); }
  items.forEach((f) => {
    const r = verify(f);
    const label = r.ok ? '✓ ok' : '✗ ' + (r.detail || r.error);
    console.log(f.padEnd(34) + (r.nodes != null ? ('节点 ' + String(r.nodes).padStart(4)) : '          ') + '   ' + label);
  });
  process.exit(0);
}

const file = get('file');
if (!file || file === true) {
  console.error('用法：node tools/verify-backup.js --file <备份文件> | --list');
  process.exit(2);
}
const r = verify(String(file));
console.log(JSON.stringify(r, null, 1));
process.exit(r.ok ? 0 : 1);
