'use strict';
/* 重置 0 号账户密码（忘记管理员密码时用）
   用法：node tools/reset-root.js <邮箱> <新密码>
   也可只给新密码：会重置现有 0 号账户 */
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const AUTH = require(path.join(__dirname, '..', 'server', 'auth.js'));

const dataDir = process.env.PG_DATA_DIR ? path.resolve(process.env.PG_DATA_DIR) : path.join(__dirname, '..', 'server', 'data');
const dbPath = path.join(dataDir, 'app.db');
const fs = require('fs');
if (!fs.existsSync(dbPath)) {
  console.log('还没有数据库，先启动一次服务再重置。');
  process.exit(1);
}

const args = process.argv.slice(2);
let email = null;
let password = null;
if (args.length >= 2) { email = args[0]; password = args[1]; }
else if (args.length === 1) { password = args[0]; }
else {
  console.log('用法：node tools/reset-root.js [邮箱] <新密码>');
  process.exit(1);
}
if (!password || password.length < 8) {
  console.log('新密码至少 8 位。');
  process.exit(1);
}

const db = new DatabaseSync(dbPath);
AUTH.migrate(db);

let user = null;
if (email) {
  user = db.prepare('SELECT id, email FROM users WHERE email = ?').get(String(email).trim().toLowerCase());
} else {
  user = db.prepare('SELECT id, email FROM users WHERE is_root = 1 LIMIT 1').get();
}
if (!user) {
  console.log('没有找到对应账号。现有账号：');
  db.prepare('SELECT email, role, is_root FROM users').all().forEach((u) => {
    console.log('  ' + u.email + '  role=' + u.role + (u.is_root ? '  (0 号)' : ''));
  });
  process.exit(1);
}

const h = AUTH.hash(password);
db.prepare('UPDATE users SET pass_hash = ?, salt = ?, status = ?, must_change_pw = 0, fail_count = 0, locked_until = NULL WHERE id = ?')
  .run(h.hash, h.salt, 'active', user.id);
db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
console.log('✔ 已重置密码：' + user.email + '  （所有登录会话已失效，请重新登录）');
