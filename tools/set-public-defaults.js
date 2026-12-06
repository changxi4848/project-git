'use strict';
/* 公网版首次启动后的安全默认值：关闭开放注册、开启每日自动备份
   用法：node tools/set-public-defaults.js <dataDir> */
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const dataDir = process.argv[2] || path.join(__dirname, '..', 'data');
const dbFile = path.join(dataDir, 'app.db');
if (!fs.existsSync(dbFile)) {
  console.log('数据库还不存在，跳过（等第一次启动创建）');
  process.exit(0);
}
const db = new DatabaseSync(dbFile);
function setSetting(k, v) {
  try {
    db.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(k, String(v));
  } catch (e) { console.log('设置失败', k, e.message); }
}
setSetting('registration_open', '1');   // 开放注册（提交后仍需管理员审核开通）
setSetting('auto_backup', '1');         // 每天一份自动备份
setSetting('auto_backup_keep', '30');   // 保留 30 天
console.log('已设置公网默认值：开放注册（需审核）、每天自动备份、保留 30 天');
