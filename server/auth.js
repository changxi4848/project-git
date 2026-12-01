'use strict';
/* 团队版 · 账号与会话
   零依赖：node:crypto 的 scrypt + 随机 token + HttpOnly Cookie。
   角色：admin（可管人）/ editor（可改内容）/ viewer（只读）
*/
const crypto = require('crypto');

const SESSION_DAYS = 7;
const COOKIE = 'pg_session';

function hash(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(String(password), s, 32).toString('hex');
  return { salt: s, hash: h };
}
function verify(password, salt, expect) {
  const h = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(expect, 'hex'));
}

function seedAdmin(db) {
  const has = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'").get().c;
  if (has) return null;
  const email = process.env.PG_ADMIN_EMAIL || 'admin@local';
  const pass = process.env.PG_ADMIN_PASSWORD || crypto.randomBytes(6).toString('base64url');
  const { salt, hash: h } = hash(pass);
  db.prepare('INSERT INTO users (id, email, name, role, pass_hash, salt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('u_' + crypto.randomBytes(6).toString('hex'), email, '管理员', 'admin', h, salt, new Date().toISOString());
  return { email, pass };
}

function createUser(db, { email, name, role, password }) {
  if (!email || !password) return { error: '邮箱与密码必填' };
  if (!['admin', 'editor', 'viewer'].includes(role)) return { error: '角色不合法' };
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) return { error: '邮箱已存在' };
  const { salt, hash: h } = hash(password);
  const id = 'u_' + crypto.randomBytes(6).toString('hex');
  db.prepare('INSERT INTO users (id, email, name, role, pass_hash, salt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, email, name || email.split('@')[0], role, h, salt, new Date().toISOString());
  return { ok: true, user: { id, email, name: name || email, role } };
}

function login(db, email, password) {
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || ''));
  if (!u) return { error: '邮箱或密码不对' };
  if (!verify(password, u.salt, u.pass_hash)) return { error: '邮箱或密码不对' };
  const token = crypto.randomBytes(24).toString('base64url');
  const now = new Date();
  const exp = new Date(now.getTime() + SESSION_DAYS * 864e5);
  db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(token, u.id, now.toISOString(), exp.toISOString());
  return { ok: true, token, user: { id: u.id, email: u.email, name: u.name, role: u.role } };
}

function userFromToken(db, token) {
  if (!token) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
  if (!s) return null;
  if (new Date(s.expires_at) < new Date()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  const u = db.prepare('SELECT id, email, name, role FROM users WHERE id = ?').get(s.user_id);
  return u || null;
}

function logout(db, token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  return { ok: true };
}

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  raw.split(';').forEach((kv) => {
    const i = kv.indexOf('=');
    if (i < 0) return;
    out[kv.slice(0, i).trim()] = decodeURIComponent(kv.slice(i + 1).trim());
  });
  return out;
}
function cookieHeader(token) {
  return COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + (SESSION_DAYS * 86400);
}
function clearCookie() { return COOKIE + '=; Path=/; HttpOnly; Max-Age=0'; }

function listUsers(db) {
  return db.prepare('SELECT id, email, name, role, created_at FROM users ORDER BY rowid').all();
}
function setRole(db, id, role) {
  if (!['admin', 'editor', 'viewer'].includes(role)) return { error: '角色不合法' };
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
  return { ok: true };
}
function removeUser(db, id) {
  const admins = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'").get().c;
  const u = db.prepare('SELECT role FROM users WHERE id = ?').get(id);
  if (!u) return { error: '用户不存在' };
  if (u.role === 'admin' && admins <= 1) return { error: '至少保留一个管理员' };
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  return { ok: true };
}

const can = {
  read: () => true,
  write: (u) => !!u && (u.role === 'admin' || u.role === 'editor'),
  admin: (u) => !!u && u.role === 'admin',
};

module.exports = {
  hash, verify, seedAdmin, createUser, login, logout, userFromToken,
  parseCookies, cookieHeader, clearCookie, listUsers, setRole, removeUser, can, COOKIE,
};
