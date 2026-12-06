'use strict';
/* 团队版 · 账户与会话（P0：0 号账户 / 注册审核 / 锁定 / 改密）
   零依赖：node:crypto 的 scrypt + 随机 token + HttpOnly Cookie。
   角色：admin / editor / viewer；is_root=1 为 0 号账户（不可删、不可降权）
*/
const crypto = require('crypto');

const SESSION_DAYS = 7;
const COOKIE = 'pg_session';
const MAX_FAIL = 5;
const LOCK_MIN = 15;

function hash(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(String(password), s, 32).toString('hex');
  return { salt: s, hash: h };
}
function verify(password, salt, expect) {
  try {
    const h = crypto.scryptSync(String(password), salt, 32).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(expect, 'hex'));
  } catch (e) { return false; }
}

function nowIso() { return new Date().toISOString(); }
function newId(prefix) { return prefix + crypto.randomBytes(6).toString('hex'); }

/* ---------- 结构迁移：补齐 P0 需要的列 ---------- */
function migrate(db) {
  const cols = (t) => db.prepare('PRAGMA table_info(' + t + ')').all().map((c) => c.name);
  const add = (t, name, ddl) => {
    if (cols(t).indexOf(name) < 0) db.exec('ALTER TABLE ' + t + ' ADD COLUMN ' + ddl);
  };
  add('users', 'is_root', 'is_root INTEGER DEFAULT 0');
  add('users', 'status', "status TEXT DEFAULT 'active'");
  add('users', 'must_change_pw', 'must_change_pw INTEGER DEFAULT 0');
  add('users', 'approved_by', 'approved_by TEXT');
  add('users', 'approved_at', 'approved_at TEXT');
  add('users', 'reject_reason', 'reject_reason TEXT');
  add('users', 'last_login_at', 'last_login_at TEXT');
  add('users', 'fail_count', 'fail_count INTEGER DEFAULT 0');
  add('users', 'locked_until', 'locked_until TEXT');
  add('users', 'created_ip', 'created_ip TEXT');
  add('sessions', 'ip', 'ip TEXT');
  add('sessions', 'ua', 'ua TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS chat_attachments (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL,
    mime TEXT, size INTEGER NOT NULL DEFAULT 0, sha256 TEXT NOT NULL, created_at TEXT NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT NOT NULL,
    body TEXT NOT NULL, at TEXT NOT NULL, read_at TEXT, attach_json TEXT
  )`);
  /* 老库迁移：先建表再补列，避免新库 PRAGMA 为空时 ALTER 失败导致没有 attach_json */
  try {
    const mcols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
    if (mcols.indexOf('attach_json') < 0) db.exec('ALTER TABLE messages ADD COLUMN attach_json TEXT');
  } catch (e) {}
  db.exec(`CREATE TABLE IF NOT EXISTS account_fields (
    id TEXT PRIMARY KEY, label TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'text',
    options TEXT, required INTEGER NOT NULL DEFAULT 0, length INTEGER,
    sort INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS user_field_values (
    user_id TEXT NOT NULL, field_id TEXT NOT NULL, value TEXT,
    PRIMARY KEY (user_id, field_id)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS auth_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, action TEXT NOT NULL,
    email TEXT, user_id TEXT, ip TEXT, ua TEXT, meta TEXT
  )`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_auth_events_at ON auth_events(at DESC)");
  // 历史上“撤销”只是标记，启动时把这类占位行清掉（撤销即删除）
  try { db.prepare('DELETE FROM api_tokens WHERE revoked_at IS NOT NULL').run(); } catch (e) {}
}

function logAuth(db, action, { email, userId, ip, ua, meta } = {}) {
  try {
    db.prepare('INSERT INTO auth_events (at, action, email, user_id, ip, ua, meta) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(nowIso(), action, email || null, userId || null, ip || null, ua || null, meta ? JSON.stringify(meta) : null);
  } catch (e) {}
}

/* ---------- 0 号账户 ---------- */
function seedAdmin(db) {
  migrate(db);
  const roots = db.prepare('SELECT COUNT(*) AS c FROM users WHERE is_root = 1').get().c;
  if (roots) return null;

  // 已有安装：把最早的管理员升为 0 号，避免换账号
  const firstAdmin = db.prepare("SELECT id, email FROM users WHERE role = 'admin' ORDER BY rowid LIMIT 1").get();
  if (firstAdmin) {
    db.prepare("UPDATE users SET is_root = 1, status = 'active' WHERE id = ?").run(firstAdmin.id);
    logAuth(db, 'root.promote', { email: firstAdmin.email, userId: firstAdmin.id, meta: { from: 'existing-admin' } });
    return { promoted: firstAdmin.email };
  }

  const email = process.env.PG_ROOT_EMAIL || process.env.PG_ADMIN_EMAIL || 'root@local';
  const pass = process.env.PG_ROOT_PASSWORD || process.env.PG_ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
  const { salt, hash: h } = hash(pass);
  const id = newId('u_');
  db.prepare(`INSERT INTO users (id, email, name, role, pass_hash, salt, created_at, is_root, status, must_change_pw)
              VALUES (?, ?, ?, 'admin', ?, ?, ?, 1, 'active', ?)`)
    .run(id, email, '0 号账户', h, salt, nowIso(), (process.env.PG_ROOT_PASSWORD || process.env.PG_ADMIN_PASSWORD) ? 0 : 1);
  logAuth(db, 'root.create', { email, userId: id, meta: { generated: !process.env.PG_ROOT_PASSWORD } });
  const fromEnv = !!(process.env.PG_ROOT_PASSWORD || process.env.PG_ADMIN_PASSWORD);
  return { email, pass, generated: !fromEnv, mustChange: !fromEnv };
}

/* ---------- 建号 / 注册 ---------- */
function publicUser(u) {
  return {
    id: u.id, email: u.email, name: u.name, role: u.role,
    isRoot: Number(u.is_root) === 1, status: u.status || 'active',
    mustChangePw: Number(u.must_change_pw) === 1,
    createdAt: u.created_at, lastLoginAt: u.last_login_at || null,
  };
}

/* 账号：不再要求邮箱格式，字母/数字/中文/_.-@ 均可，不区分大小写 */
function normAccount(v) { return String(v == null ? '' : v).trim().toLowerCase(); }
function accountError(acc) {
  if (!acc) return '账号不能为空';
  if (acc.length < 2) return '账号至少 2 个字符';
  if (acc.length > 40) return '账号最多 40 个字符';
  if (/\s/.test(acc)) return '账号不能包含空格';
  if (!/^[a-z0-9_.@\-\u4e00-\u9fa5]+$/i.test(acc)) return '账号只能包含中文、字母、数字、下划线、点、@、短横线';
  return null;
}

function createUser(db, { email, name, role, password, status }) {
  email = normAccount(email);
  const accErr = accountError(email);
  if (accErr) return { error: accErr };
  if (!password) return { error: '账号与密码必填' };
  if (String(password).length < 8) return { error: '密码至少 8 位' };
  if (!['admin', 'editor', 'viewer'].includes(role)) return { error: '角色不合法' };
  if (db.prepare('SELECT 1 FROM users WHERE lower(email) = ?').get(email)) return { error: '这个账号已存在' };
  const { salt, hash: h } = hash(password);
  const id = newId('u_');
  db.prepare(`INSERT INTO users (id, email, name, role, pass_hash, salt, created_at, status)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, email, name || email.split('@')[0], role, h, salt, nowIso(), status || 'active');
  return { ok: true, user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id)) };
}

/* 自助注册：一律 pending，等管理员审核 */
function register(db, { email, name, password, ip, fields }) {
  email = normAccount(email);
  const accErr2 = accountError(email);
  if (accErr2) return { error: accErr2 };
  if (!password) return { error: '账号与密码必填' };
  if (String(password).length < 8) return { error: '密码至少 8 位' };
  const fieldCheck = validateRequiredFields(db, fields || {});
  if (fieldCheck.error) return { error: fieldCheck.error };
  const dup = db.prepare('SELECT status FROM users WHERE lower(email) = ?').get(email);
  if (dup) {
    if (dup.status === 'pending') return { error: '这个账号已经提交过，正在等审核' };
    if (dup.status === 'rejected') return { error: '这个账号的申请被驳回了，请联系管理员' };
    return { error: '这个账号已注册，请直接登录' };
  }
  const { salt, hash: h } = hash(password);
  const id = newId('u_');
  db.prepare(`INSERT INTO users (id, email, name, role, pass_hash, salt, created_at, status, created_ip)
              VALUES (?, ?, ?, 'viewer', ?, ?, ?, 'pending', ?)`)
    .run(id, email, String(name || '').trim() || email.split('@')[0], h, salt, nowIso(), ip || null);
  setUserFieldValues(db, id, fields || {});
  logAuth(db, 'register.submit', { email, userId: id, ip });
  return { ok: true, id, status: 'pending', message: '已提交，等管理员审核后即可登录' };
}

function listPending(db) {
  return db.prepare("SELECT * FROM users WHERE status = 'pending' ORDER BY rowid").all().map((u) => ({
    ...publicUser(u), createdIp: u.created_ip || null,
  }));
}

function approve(db, id, role, byUser) {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u) return { error: '用户不存在' };
  if (!['admin', 'editor', 'viewer'].includes(role)) return { error: '角色不合法' };
  if (u.status !== 'pending') return { error: '这个账号不在待审核状态' };
  db.prepare("UPDATE users SET status = 'active', role = ?, approved_by = ?, approved_at = ? WHERE id = ?")
    .run(role, byUser ? byUser.id : null, nowIso(), id);
  logAuth(db, 'register.approve', { email: u.email, userId: id, meta: { role, by: byUser && byUser.email } });
  return { ok: true, user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id)) };
}

function reject(db, id, reason, byUser) {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u) return { error: '用户不存在' };
  if (u.status !== 'pending') return { error: '这个账号不在待审核状态' };
  db.prepare("UPDATE users SET status = 'rejected', reject_reason = ?, approved_by = ?, approved_at = ? WHERE id = ?")
    .run(String(reason || '').slice(0, 200), byUser ? byUser.id : null, nowIso(), id);
  logAuth(db, 'register.reject', { email: u.email, userId: id, meta: { reason, by: byUser && byUser.email } });
  return { ok: true };
}

/* ---------- 登录 ---------- */
function login(db, email, password, meta) {
  email = normAccount(email);
  const u = db.prepare('SELECT * FROM users WHERE lower(email) = ?').get(email);
  const ip = meta && meta.ip, ua = meta && meta.ua;
  if (!u) { logAuth(db, 'login.fail', { email, ip, ua, meta: { why: 'no-user' } }); return { error: '账号或密码不对' }; }

  if (u.locked_until && new Date(u.locked_until) > new Date()) {
    logAuth(db, 'login.locked', { email, userId: u.id, ip, ua });
    return { error: '尝试次数过多，账号暂时锁定，请稍后再试' };
  }
  if (u.status === 'pending') return { error: '账号待审核，管理员通过后即可登录', status: 'pending' };
  if (u.status === 'rejected') return { error: '注册申请被驳回' + (u.reject_reason ? '：' + u.reject_reason : ''), status: 'rejected' };
  if (u.status === 'disabled') return { error: '账号已被停用，请联系管理员', status: 'disabled' };

  if (!verify(password, u.salt, u.pass_hash)) {
    const fails = Number(u.fail_count || 0) + 1;
    const lock = fails >= MAX_FAIL ? new Date(Date.now() + LOCK_MIN * 60000).toISOString() : null;
    db.prepare('UPDATE users SET fail_count = ?, locked_until = ? WHERE id = ?').run(fails, lock, u.id);
    logAuth(db, 'login.fail', { email, userId: u.id, ip, ua, meta: { fails, locked: !!lock } });
    return { error: lock ? '密码错误次数过多，已锁定 ' + LOCK_MIN + ' 分钟' : '账号或密码不对' };
  }

  db.prepare('UPDATE users SET fail_count = 0, locked_until = NULL, last_login_at = ? WHERE id = ?').run(nowIso(), u.id);
  const token = crypto.randomBytes(24).toString('base64url');
  const now = new Date();
  const exp = new Date(now.getTime() + SESSION_DAYS * 864e5);
  db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at, ip, ua) VALUES (?, ?, ?, ?, ?, ?)')
    .run(token, u.id, now.toISOString(), exp.toISOString(), ip || null, ua || null);
  logAuth(db, 'login.ok', { email, userId: u.id, ip, ua });
  return { ok: true, token, user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(u.id)) };
}

function userFromToken(db, token) {
  if (!token) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
  if (!s) return null;
  if (new Date(s.expires_at) < new Date()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(s.user_id);
  if (!u || (u.status && u.status !== 'active')) return null;
  return u;
}

function logout(db, token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  return { ok: true };
}
function logoutAll(db, userId) {
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  return { ok: true };
}

/* ---------- 改密 / 重置 ---------- */
function changePassword(db, userId, oldPw, newPw) {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!u) return { error: '用户不存在' };
  if (!verify(oldPw, u.salt, u.pass_hash)) return { error: '原密码不对' };
  if (String(newPw || '').length < 8) return { error: '新密码至少 8 位' };
  const { salt, hash: h } = hash(newPw);
  db.prepare('UPDATE users SET pass_hash = ?, salt = ?, must_change_pw = 0 WHERE id = ?').run(h, salt, userId);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  logAuth(db, 'password.change', { email: u.email, userId });
  return { ok: true, relogin: true };
}

function resetPassword(db, id, byUser) {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u) return { error: '用户不存在' };
  if (Number(u.is_root) === 1) return { error: '0 号账户的密码只能自己改' };
  const pass = crypto.randomBytes(6).toString('base64url');
  const { salt, hash: h } = hash(pass);
  db.prepare('UPDATE users SET pass_hash = ?, salt = ?, must_change_pw = 1, fail_count = 0, locked_until = NULL WHERE id = ?')
    .run(h, salt, id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  logAuth(db, 'password.reset', { email: u.email, userId: id, meta: { by: byUser && byUser.email } });
  return { ok: true, password: pass, message: '已生成临时密码，请让本人登录后立即修改' };
}

/* ---------- cookie ---------- */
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

/* ---------- 用户管理 ---------- */
function listUsers(db) {
  // 已有账号列表：不含“待审核”和“已驳回”（待审核单独在申请里处理）
  return db.prepare("SELECT * FROM users WHERE status NOT IN ('rejected', 'pending') ORDER BY (is_root IS NULL), is_root DESC, rowid")
    .all().map(publicUser);
}

function setRole(db, id, role, byUser) {
  if (!['admin', 'editor', 'viewer'].includes(role)) return { error: '角色不合法' };
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u) return { error: '用户不存在' };
  if (Number(u.is_root) === 1) return { error: '0 号账户不能改角色' };
  // 只有 0 号能授予 / 撤销管理员
  if ((role === 'admin' || u.role === 'admin') && !(byUser && Number(byUser.is_root) === 1)) {
    return { error: '只有 0 号账户能授予或撤销管理员' };
  }
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
  logAuth(db, 'role.set', { email: u.email, userId: id, meta: { from: u.role, to: role, by: byUser && byUser.email } });
  return { ok: true };
}

function setStatus(db, id, status, byUser) {
  if (!['active', 'disabled'].includes(status)) return { error: '状态不合法' };
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u) return { error: '用户不存在' };
  if (Number(u.is_root) === 1) return { error: '0 号账户不能被停用' };
  if (u.role === 'admin' && !(byUser && Number(byUser.is_root) === 1)) return { error: '只有 0 号账户能停用管理员' };
  db.prepare('UPDATE users SET status = ? WHERE id = ?').run(status, id);
  if (status === 'disabled') db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  logAuth(db, 'user.status', { email: u.email, userId: id, meta: { status, by: byUser && byUser.email } });
  return { ok: true };
}

function removeUser(db, id, byUser) {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u) return { error: '用户不存在' };
  if (Number(u.is_root) === 1) return { error: '0 号账户不能删除' };
  const admins = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'").get().c;
  if (u.role === 'admin' && admins <= 1) return { error: '至少保留一个管理员' };
  // 管理员只能删非管理员；删除管理员只有 0 号可以
  if (u.role === 'admin' && !(byUser && Number(byUser.is_root) === 1)) return { error: '只有 0 号账户能删除管理员' };
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  logAuth(db, 'user.delete', { email: u.email, userId: id, meta: { by: byUser && byUser.email } });
  return { ok: true };
}

/* 0 号转交：把 root 交给别人，自己变回 admin */
function transferRoot(db, toId, byUser) {
  if (!(byUser && Number(byUser.is_root) === 1)) return { error: '只有 0 号账户能转交' };
  const t = db.prepare('SELECT * FROM users WHERE id = ?').get(toId);
  if (!t) return { error: '目标用户不存在' };
  if (t.status !== 'active') return { error: '目标账号不在正常状态' };
  db.prepare("UPDATE users SET is_root = 0, role = 'admin' WHERE id = ?").run(byUser.id);
  db.prepare("UPDATE users SET is_root = 1, role = 'admin' WHERE id = ?").run(toId);
  logAuth(db, 'root.transfer', { userId: toId, meta: { from: byUser.email, to: t.email } });
  return { ok: true };
}

/* 兼容旧调用点 */
const can = {
  read: () => true,
  write: (u) => !!u && (u.role === 'admin' || u.role === 'editor'),
  admin: (u) => !!u && (u.role === 'admin' || Number(u.is_root) === 1),
};

function updateName(db, id, name) {
  const nm = String(name || '').trim().slice(0, 30);
  if (!nm) return { error: '名字不能为空' };
  db.prepare('UPDATE users SET name = ? WHERE id = ?').run(nm, id);
  return { ok: true, name: nm };
}
function listSessions(db, userId) {
  return db.prepare('SELECT token, created_at, expires_at, ip, ua FROM sessions WHERE user_id = ? ORDER BY created_at DESC').all(userId)
    .map((x) => ({ created: x.created_at, expires: x.expires_at, ip: x.ip, ua: x.ua, current: false, token: x.token }));
}
function logoutOthers(db, userId, keepToken) {
  const r = db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(userId, keepToken || '');
  return { ok: true, removed: r.changes };
}

/* ---------- 本地 Agent 访问令牌 ---------- */
function hashToken(raw) { return crypto.createHash('sha256').update(String(raw)).digest('hex'); }
function createApiToken(db, user, { name, days } = {}) {
  name = String(name || '').trim().slice(0, 40) || '本地 Agent';
  const scopes = user.role === 'viewer' ? 'read' : 'read,upload';
  const raw = 'pg_' + crypto.randomBytes(24).toString('base64url');
  const id = 'tk_' + crypto.randomBytes(6).toString('hex');
  const d = Number(days || 0);
  const expiresAt = d > 0 ? new Date(Date.now() + d * 864e5).toISOString() : null;
  db.prepare('INSERT INTO api_tokens (id, user_id, name, token_hash, scopes, expires_at, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, user.id, name, hashToken(raw), scopes, expiresAt, nowIso());
  return { ok: true, id, name, token: raw, scopes, expiresAt };
}
function listApiTokens(db, userId) {
  return db.prepare('SELECT id, name, scopes, created_at, expires_at, last_used_at, revoked_at FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY rowid DESC')
    .all(userId).map((r) => ({
      id: r.id, name: r.name, scopes: r.scopes, createdAt: r.created_at,
      expiresAt: r.expires_at, lastUsedAt: r.last_used_at, revoked: !!r.revoked_at,
    }));
}
function revokeApiToken(db, userId, id) {
  // 撤销即删除，不保留占位行
  const row = db.prepare('SELECT name FROM api_tokens WHERE id = ? AND user_id = ?').get(id, userId);
  if (!row) return { error: '令牌不存在' };
  db.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').run(id, userId);
  return { ok: true, name: row.name };
}
function verifyApiToken(db, raw) {
  const token = String(raw || '').replace(/^Bearer\s+/i, '').trim();
  if (!/^pg_[A-Za-z0-9_-]{20,}$/.test(token)) return null;
  const h = hashToken(token);
  const row = db.prepare('SELECT * FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL').get(h);
  if (!row) return null;
  if (row.expires_at && new Date(row.expires_at) < new Date()) return null;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  if (!user || (user.status && user.status !== 'active')) return null;
  db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(nowIso(), row.id);
  return { user, token: row };
}

/* ---------- 站内消息（通知/回复） ---------- */
function sendMessage(db, fromUser, toId, body, attachments) {
  body = String(body || '').trim();
  const atts = Array.isArray(attachments) ? attachments.filter(Boolean).slice(0, 20) : [];
  if (!body && !atts.length) return { error: '消息不能为空' };
  if (body.length > 2000) return { error: '消息太长了' };
  const target = db.prepare('SELECT id, name, email FROM users WHERE id = ?').get(toId);
  if (!target) return { error: '收件人不存在' };
  const okIds = [];
  atts.forEach((aid) => {
    const row = db.prepare('SELECT id FROM chat_attachments WHERE id = ? AND owner_id = ?').get(aid, fromUser.id);
    if (row) okIds.push(row.id);
  });
  const id = 'msg_' + crypto.randomBytes(8).toString('hex');
  db.prepare('INSERT INTO messages (id, from_id, to_id, body, at, read_at, attach_json) VALUES (?,?,?,?,?,NULL,?)')
    .run(id, fromUser.id, target.id, body, nowIso(), okIds.length ? JSON.stringify(okIds) : null);
  return { ok: true, id, at: nowIso() };
}
function listAttachments(db, ids) {
  if (!ids || !ids.length) return [];
  return ids.map((id) => db.prepare('SELECT id, name, mime, size, sha256 FROM chat_attachments WHERE id = ?').get(id)).filter(Boolean);
}
function listThreads(db, userId) {
  const rows = db.prepare(`
    SELECT m.*, 
      CASE WHEN m.from_id = ? THEN m.to_id ELSE m.from_id END AS other_id
    FROM messages m WHERE m.from_id = ? OR m.to_id = ?
    ORDER BY m.at DESC`).all(userId, userId, userId);
  const seen = {};
  const out = [];
  rows.forEach((m) => {
    if (seen[m.other_id]) return;
    seen[m.other_id] = 1;
    const u = db.prepare('SELECT id, name, email, role, is_root FROM users WHERE id = ?').get(m.other_id) || { id: m.other_id, name: '（已删除）' };
    const unread = db.prepare('SELECT COUNT(*) c FROM messages WHERE from_id = ? AND to_id = ? AND read_at IS NULL')
      .get(m.other_id, userId).c;
    let last = m.body || '';
    if (!last && m.attach_json) last = '[图片/文件]';
    out.push({ user: publicUser(u), last, at: m.at, unread });
  });
  return out;
}
function listMessages(db, userId, otherId, limit) {
  return db.prepare(`SELECT * FROM messages
    WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)
    ORDER BY at ASC LIMIT ?`).all(userId, otherId, otherId, userId, limit || 200).map((m) => {
    let ids = [];
    try { ids = m.attach_json ? JSON.parse(m.attach_json) : []; } catch (e) { ids = []; }
    m.attach = listAttachments(db, ids);
    delete m.attach_json;
    return m;
  });
}
function markMessagesRead(db, userId, otherId) {
  const r = db.prepare("UPDATE messages SET read_at = ? WHERE to_id = ? AND from_id = ? AND read_at IS NULL")
    .run(nowIso(), userId, otherId);
  return { ok: true, changed: r.changes };
}
function unreadMessageCount(db, userId) {
  return db.prepare('SELECT COUNT(*) c FROM messages WHERE to_id = ? AND read_at IS NULL').get(userId).c;
}

/* ---------- 账号信息标签（0 号管理员维护的扩展字段） ---------- */
const FIELD_TYPES = ['text', 'select', 'email', 'number'];

function fieldRow(f) {
  let opts = [];
  try { opts = f.options ? JSON.parse(f.options) : []; } catch (e) { opts = []; }
  return {
    id: f.id, label: f.label, type: f.type, options: opts,
    required: !!f.required, length: f.length == null ? null : Number(f.length), sort: Number(f.sort || 0),
  };
}
function listAccountFields(db) {
  return db.prepare('SELECT * FROM account_fields ORDER BY sort, rowid').all().map(fieldRow);
}
function createAccountField(db, { label, type, options, required, length }) {
  label = String(label || '').trim();
  if (!label) return { error: '标签名不能为空' };
  if (label.length > 20) return { error: '标签名最多 20 个字' };
  type = String(type || 'text');
  if (FIELD_TYPES.indexOf(type) < 0) return { error: '类型不支持' };
  if (type === 'select') {
    const opts = (Array.isArray(options) ? options : []).map((x) => String(x).trim()).filter(Boolean);
    if (opts.length < 2) return { error: '固定选项至少要有两个' };
    options = opts;
  } else {
    options = null;
  }
  let len = null;
  if (type === 'number') {
    len = Number(length || 0);
    if (!len || len < 1 || len > 20) return { error: '数字类型需要指定位数（1-20）' };
  }
  const id = 'af_' + crypto.randomBytes(6).toString('hex');
  const maxSort = db.prepare('SELECT COALESCE(MAX(sort),0) AS m FROM account_fields').get().m;
  db.prepare('INSERT INTO account_fields (id,label,type,options,required,length,sort,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, label, type, options ? JSON.stringify(options) : null, required ? 1 : 0, len, maxSort + 1, nowIso());
  return { ok: true, field: fieldRow(db.prepare('SELECT * FROM account_fields WHERE id = ?').get(id)) };
}
function updateAccountField(db, id, patch) {
  const f = db.prepare('SELECT * FROM account_fields WHERE id = ?').get(id);
  if (!f) return { error: '标签不存在' };
  const next = {
    label: patch.label != null ? String(patch.label).trim() : f.label,
    required: patch.required != null ? (patch.required ? 1 : 0) : f.required,
    sort: patch.sort != null ? Number(patch.sort) : f.sort,
  };
  if (!next.label) return { error: '标签名不能为空' };
  db.prepare('UPDATE account_fields SET label = ?, required = ?, sort = ? WHERE id = ?')
    .run(next.label, next.required, next.sort, id);
  return { ok: true, field: fieldRow(db.prepare('SELECT * FROM account_fields WHERE id = ?').get(id)) };
}
function deleteAccountField(db, id) {
  db.prepare('DELETE FROM account_fields WHERE id = ?').run(id);
  db.prepare('DELETE FROM user_field_values WHERE field_id = ?').run(id);
  return { ok: true };
}
function getUserFieldValues(db, userId) {
  const rows = db.prepare('SELECT field_id, value FROM user_field_values WHERE user_id = ?').all(userId);
  const map = {};
  rows.forEach((r) => { map[r.field_id] = r.value; });
  return map;
}
function validateFieldValue(field, raw) {
  const v = raw == null ? '' : String(raw).trim();
  if (!v) return field.required ? { error: '「' + field.label + '」不能为空' } : { ok: true, value: '' };
  if (field.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return { error: '「' + field.label + '」需要邮箱格式' };
  if (field.type === 'number') {
    if (!/^\d+$/.test(v)) return { error: '「' + field.label + '」只能是数字' };
    if (field.length && v.length !== field.length) return { error: '「' + field.label + '」需要 ' + field.length + ' 位数字' };
  }
  if (field.type === 'select' && field.options.length && field.options.indexOf(v) < 0) {
    return { error: '「' + field.label + '」只能从固定选项里选' };
  }
  if (v.length > 200) return { error: '「' + field.label + '」太长了' };
  return { ok: true, value: v };
}
function setUserFieldValues(db, userId, values) {
  if (!values || typeof values !== 'object') return { ok: true };
  const fields = listAccountFields(db);
  const errors = [];
  const upsert = db.prepare('INSERT INTO user_field_values (user_id, field_id, value) VALUES (?, ?, ?) ON CONFLICT(user_id, field_id) DO UPDATE SET value = excluded.value');
  fields.forEach((f) => {
    if (!(f.id in values)) return;
    const r = validateFieldValue(f, values[f.id]);
    if (r.error) { errors.push(r.error); return; }
    if (r.value === '') db.prepare('DELETE FROM user_field_values WHERE user_id = ? AND field_id = ?').run(userId, f.id);
    else upsert.run(userId, f.id, r.value);
  });
  if (errors.length) return { error: errors[0] };
  return { ok: true };
}
function validateRequiredFields(db, values) {
  const fields = listAccountFields(db);
  const errors = [];
  fields.forEach((f) => {
    if (!f.required) return;
    const raw = values && values[f.id];
    const r = validateFieldValue(f, raw);
    if (r.error) errors.push(r.error);
  });
  return errors.length ? { error: errors[0] } : { ok: true };
}

module.exports = {
  hash, verify, normAccount, accountError,
  FIELD_TYPES, listAccountFields, createAccountField, updateAccountField, deleteAccountField,
  getUserFieldValues, setUserFieldValues, validateRequiredFields, validateFieldValue,
  sendMessage, listThreads, listMessages, markMessagesRead, unreadMessageCount, listAttachments,
  hashToken, createApiToken, listApiTokens, revokeApiToken, verifyApiToken, migrate, seedAdmin, createUser, register, listPending, approve, reject,
  login, logout, logoutAll, userFromToken, parseCookies, cookieHeader, clearCookie,
  listUsers, setRole, setStatus, removeUser, transferRoot,
  changePassword, resetPassword, publicUser, logAuth, can, updateName, listSessions, logoutOthers, COOKIE, SESSION_DAYS,
};
