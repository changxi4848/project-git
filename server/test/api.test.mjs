// 服务端接口测试：起一个独立数据目录 + 独立端口的实例，跑完自动清理
// 运行：node --test server/test/api.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 8791;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-test-'));
let child;

function cookieFrom(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : (res.headers.get('set-cookie') || '').split(/,(?=[^;]+=)/);
  const one = Array.isArray(raw) ? raw.find((x) => x.includes('pg_session=')) : raw;
  return (one || '').split(';')[0];
}

async function api(p, { method = 'GET', body, cookie } = {}) {
  const r = await fetch(BASE + p, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await r.json(); } catch (e) { json = null; }
  return { status: r.status, json, cookie: cookieFrom(r) };
}

async function login(email, password) {
  const r = await api('/api/login', { method: 'POST', body: { email, password } });
  return r;
}

before(async () => {
  child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve(import.meta.dirname, '..', '..'),
    env: Object.assign({}, process.env, {
      PG_DATA_DIR: DATA,
      PG_WEB_PORT: String(PORT),
      PG_WEB_HOST: '127.0.0.1',
      PG_ADMIN_PASSWORD: 'test-admin-pass',
      PG_ADMIN_EMAIL: 'admin@test',
    }),
    stdio: 'ignore',
  });
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(BASE + '/api/me');
      if (r.ok) return;
    } catch (e) { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('服务端没有在 9 秒内启动');
});

after(() => {
  if (child) child.kill();
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch (e) {}
});

test('健康检查不需要登录，返回运行信息', async () => {
  const r = await api('/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.ok(r.json.pid > 0);
  assert.ok(r.json.uptimeSec >= 0);
  assert.ok(r.json.db && typeof r.json.db.nodes === 'number');
  assert.ok(r.json.memMb > 0);
});

test('未登录访问受保护接口返回 401', async () => {
  const r = await api('/api/state');
  assert.equal(r.status, 401);
});

test('管理员可以登录并拿到会话', async () => {
  const r = await login('admin@test', 'test-admin-pass');
  assert.equal(r.status, 200);
  assert.equal(r.json.user.role, 'admin');
  assert.match(r.cookie, /pg_session=/);
});

test('错误密码被拒绝', async () => {
  const r = await login('admin@test', 'wrong');
  assert.equal(r.status, 401);
  assert.ok(r.json.error);
});

test('建项目 → 建节点 → 改节点（版本 +1）', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const p = await api('/api/projects', { method: 'POST', cookie: a.cookie, body: { name: '测试项目' } });
  assert.equal(p.status, 200);
  const pid = p.json.id;

  const node = { id: 'n1', project: pid, type: 'decision', title: '第一条', summary: '', content_at: '2026-01-01', status: 'active', branch: 'main', parents: [] };
  const c1 = await api('/api/nodes', { method: 'POST', cookie: a.cookie, body: { node } });
  assert.equal(c1.json.version, 1);

  const u1 = await api('/api/nodes/n1', { method: 'PATCH', cookie: a.cookie, body: { version: 1, patch: { title: '改过' } } });
  assert.equal(u1.status, 200);
  assert.equal(u1.json.version, 2);
  assert.equal(u1.json.node.title, '改过');
});

test('版本冲突返回 409 并带当前内容', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const r = await api('/api/nodes/n1', { method: 'PATCH', cookie: a.cookie, body: { version: 1, patch: { title: '旧版本写' } } });
  assert.equal(r.status, 409);
  assert.ok(r.json.current);
  assert.equal(r.json.yourVersion, 1);
});

test('注册需审核：pending 不能登录，批准后可以，驳回带理由', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const email = 'pending-' + Date.now() + '@test';
  const reg = await api('/api/register', { method: 'POST', body: { email, name: '待审', password: 'pass123456' } });
  assert.equal(reg.status, 200);
  assert.equal(reg.json.status, 'pending');

  const blocked = await login(email, 'pass123456');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.status, 'pending');

  const pend = await api('/api/users/pending', { cookie: a.cookie });
  assert.ok(pend.json.users.some((u) => u.email === email), '待审核列表应包含新注册');

  const id = pend.json.users.find((u) => u.email === email).id;
  const bad = await api('/api/users/' + id + '/approve', { method: 'POST', cookie: a.cookie, body: { role: 'superman' } });
  assert.equal(bad.status, 400);

  const ok = await api('/api/users/' + id + '/approve', { method: 'POST', cookie: a.cookie, body: { role: 'editor' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.user.role, 'editor');
  assert.equal(ok.json.user.status, 'active');

  const now = await login(email, 'pass123456');
  assert.equal(now.status, 200);

  // 驳回
  const e2 = 'reject-' + Date.now() + '@test';
  await api('/api/register', { method: 'POST', body: { email: e2, name: '甲', password: 'pass123456' } });
  const p2 = await api('/api/users/pending', { cookie: a.cookie });
  const id2 = p2.json.users.find((u) => u.email === e2).id;
  const rej = await api('/api/users/' + id2 + '/reject', { method: 'POST', cookie: a.cookie, body: { reason: '不是本团队' } });
  assert.equal(rej.status, 200);
  const blocked2 = await login(e2, 'pass123456');
  assert.equal(blocked2.status, 403);
  assert.match(blocked2.json.error, /驳回/);
});

test('能力表：editor 看不到模型配置与审核，viewer 更不能', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const email = 'cap-' + Date.now() + '@test';
  await api('/api/register', { method: 'POST', body: { email, name: '权限', password: 'pass123456' } });
  const pend = await api('/api/users/pending', { cookie: a.cookie });
  const id = pend.json.users.find((u) => u.email === email).id;
  await api('/api/users/' + id + '/approve', { method: 'POST', cookie: a.cookie, body: { role: 'editor' } });
  const ed = await login(email, 'pass123456');

  const me = await api('/api/me', { cookie: ed.cookie });
  assert.equal(me.json.user.role, 'editor');
  assert.ok(me.json.caps.includes('node.edit'));
  assert.ok(!me.json.caps.includes('config.model.edit'), 'editor 不该有模型配置能力');

  assert.equal((await api('/api/qa-config', { cookie: ed.cookie })).status, 403);
  assert.equal((await api('/api/users/pending', { cookie: ed.cookie })).status, 403);
  assert.equal((await api('/api/users/' + id + '/approve', { method: 'POST', cookie: ed.cookie, body: { role: 'admin' } })).status, 403);

  // viewer 也不能看模型配置（现场建一个，避免依赖其它用例的账号）
  const e3 = 'viewer-' + Date.now() + '@test';
  await api('/api/register', { method: 'POST', body: { email: e3, name: '只读', password: 'pass123456' } });
  const p3 = await api('/api/users/pending', { cookie: a.cookie });
  const id3 = p3.json.users.find((u) => u.email === e3).id;
  await api('/api/users/' + id3 + '/approve', { method: 'POST', cookie: a.cookie, body: { role: 'viewer' } });
  const v = await login(e3, 'pass123456');
  assert.equal(v.status, 200);
  const vme = await api('/api/me', { cookie: v.cookie });
  assert.ok(!vme.json.caps.includes('node.edit'));
  assert.equal((await api('/api/qa-config', { cookie: v.cookie })).status, 403);
  assert.equal((await api('/api/users/pending', { cookie: v.cookie })).status, 403);
});

test('非管理员只能删自己建的条目', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const st = await api('/api/state', { cookie: a.cookie });
  const pid = st.json.projects[0].id;

  const email = 'owner-' + Date.now() + '@test';
  await api('/api/register', { method: 'POST', body: { email, name: '归属', password: 'pass123456' } });
  const pend = await api('/api/users/pending', { cookie: a.cookie });
  const id = pend.json.users.find((u) => u.email === email).id;
  await api('/api/users/' + id + '/approve', { method: 'POST', cookie: a.cookie, body: { role: 'editor' } });
  const ed = await login(email, 'pass123456');

  // 管理员建的
  const adminNode = { id: 'n_admin_' + Date.now(), project: pid, type: 'plan', title: '管理员建的', summary: '', content_at: '2026-01-01', status: 'active', branch: 'main', parents: [], parent: null, extra: {} };
  assert.equal((await api('/api/nodes', { method: 'POST', cookie: a.cookie, body: { node: adminNode } })).status, 200);
  const delOther = await api('/api/nodes/' + adminNode.id, { method: 'DELETE', cookie: ed.cookie });
  assert.equal(delOther.status, 403, '不能删别人建的');

  // editor 自己建的
  const own = { id: 'n_ed_' + Date.now(), project: pid, type: 'plan', title: '小编建的', summary: '', content_at: '2026-01-02', status: 'active', branch: 'main', parents: [], parent: null, extra: {} };
  assert.equal((await api('/api/nodes', { method: 'POST', cookie: ed.cookie, body: { node: own } })).status, 200);
  const delOwn = await api('/api/nodes/' + own.id, { method: 'DELETE', cookie: ed.cookie });
  assert.equal(delOwn.status, 200, '可以删自己建的');

  await api('/api/nodes/' + adminNode.id, { method: 'DELETE', cookie: a.cookie });
});

test('0 号账户存在且不可删除', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const me = await api('/api/me', { cookie: a.cookie });
  assert.equal(me.json.isRoot, true, '测试环境唯一的 admin 应被升为 0 号');
  const list = await api('/api/users', { cookie: a.cookie });
  const root = list.json.users.find((u) => u.isRoot);
  assert.ok(root, '列表里应有 0 号');
  const del = await api('/api/users/' + root.id, { method: 'DELETE', cookie: a.cookie });
  assert.equal(del.status, 400);
  assert.match(del.json.error, /0 号/);
});

test('只读账号不能改，返回 403', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  await api('/api/users', { method: 'POST', cookie: a.cookie, body: { email: 'v@test', name: '只读', role: 'viewer', password: 'viewer-pass' } });
  const v = await login('v@test', 'viewer-pass');
  const r = await api('/api/nodes/n1', { method: 'PATCH', cookie: v.cookie, body: { version: 2, patch: { title: 'x' } } });
  assert.equal(r.status, 403);
  const users = await api('/api/users', { cookie: v.cookie });
  assert.equal(users.status, 403);
});

test('字段编辑：extra 可整体替换，审计记录旧值', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const st = await api('/api/state', { cookie: a.cookie });
  const n = st.json.nodes.find((x) => x.id === 'n1');
  const r = await api('/api/nodes/n1', {
    method: 'PATCH', cookie: a.cookie,
    body: { version: n._version, patch: { extra: { 理由: '测试写入的理由', 备注: 'x' } } },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.node.extra['理由'], '测试写入的理由');
  assert.equal(r.json.node.extra['备注'], 'x');

  const aud = await api('/api/audit?node=n1', { cookie: a.cookie });
  const last = aud.json.items.find((x) => x.action === 'node.update');
  assert.ok(last.before_json.includes('extra') || last.after_json.includes('理由'), '审计应记录前后值');
});

test('审计记录包含改动前后值', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const r = await api('/api/audit?node=n1', { cookie: a.cookie });
  assert.equal(r.status, 200);
  assert.ok(r.json.items.length >= 1);
  const upd = r.json.items.find((x) => x.action === 'node.update');
  assert.ok(upd, '应当有一条 node.update');
  assert.ok(upd.before_json && upd.after_json);
});

test('回滚预览给出字段差异，回滚后标题恢复', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const aud = await api('/api/audit?node=n1', { cookie: a.cookie });
  // 找"标题被改过"的那条历史（字段编辑也会产生 node.update，不能随便取第一条）
  const upd = aud.json.items.filter((x) => x.action === 'node.update').find((x) => {
    try {
      const b = JSON.parse(x.before_json || '{}');
      const af = JSON.parse(x.after_json || '{}');
      return b.title !== af.title;
    } catch (e) { return false; }
  });
  assert.ok(upd, '应当能找到改过标题的历史');
  const pv = await api('/api/rollback/preview?auditId=' + upd.id, { cookie: a.cookie });
  assert.equal(pv.status, 200);
  assert.ok(pv.json.diffs.length >= 1);
  assert.equal(pv.json.diffs[0].field, 'title');

  const rb = await api('/api/rollback', { method: 'POST', cookie: a.cookie, body: { auditId: upd.id } });
  assert.equal(rb.status, 200);
  const st = await api('/api/state', { cookie: a.cookie });
  const n1 = st.json.nodes.find((x) => x.id === 'n1');
  assert.equal(n1.title, '第一条');
});

test('未读：别人改过之后我的未读数 +1，读掉归零', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  await api('/api/users', { method: 'POST', cookie: a.cookie, body: { email: 'e@test', name: '编辑', role: 'editor', password: 'editor-pass' } });
  const e = await login('e@test', 'editor-pass');

  const before = await api('/api/unread', { cookie: e.cookie });
  assert.equal(before.json.count, 0, '首次登录应把现有内容视为已读');

  const st = await api('/api/state', { cookie: a.cookie });
  const ver = st.json.nodes.find((x) => x.id === 'n1')._version;
  await api('/api/nodes/n1', { method: 'PATCH', cookie: a.cookie, body: { version: ver, patch: { summary: '又改了' } } });

  const afterEdit = await api('/api/unread', { cookie: e.cookie });
  assert.equal(afterEdit.json.count, 1);

  await api('/api/read', { method: 'POST', cookie: e.cookie, body: { nodeId: 'n1' } });
  const afterRead = await api('/api/unread', { cookie: e.cookie });
  assert.equal(afterRead.json.count, 0);
});

test('手工摘录：粘贴的原文可作为出处，并让「没有出处」计数下降', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const before = await api('/api/inbox', { cookie: a.cookie });
  const target = before.json.buckets.noSource[0];
  assert.ok(target, '应当有至少一条没有出处的记录');

  const st = await api('/api/state', { cookie: a.cookie });
  const node = st.json.nodes.find((x) => x.id === target.id);
  const text = '这是手工粘贴进来的原文片段';
  const r = await api('/api/nodes/' + target.id, {
    method: 'PATCH', cookie: a.cookie,
    body: { version: node._version, patch: { source: { file: '手工摘录', locator: { kind: 'text', start: 0, end: text.length }, excerpt: text, manual: true } } },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.node.source.manual, true);
  assert.equal(r.json.node.source.excerpt, text);

  const after = await api('/api/inbox', { cookie: a.cookie });
  assert.ok(after.json.counts.noSource < before.json.counts.noSource, '补了出处后计数应下降');
});

test('批量挂载：一次挂多个文件，引用计数同步增加', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const st = await api('/api/state', { cookie: a.cookie });
  const pid = st.json.projects[0].id;

  // 造两个文件
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const buf = Buffer.from('批量挂载测试 ' + i, 'utf8');
    const up = await fetch(BASE + `/api/upload?name=batch-${i}.md&project=${pid}`, { method: 'POST', headers: { Cookie: a.cookie }, body: buf });
    ids.push((await up.json()).resource.id);
  }
  const before = await api('/api/coverage?project=' + pid, { cookie: a.cookie });

  const r = await api('/api/refs/batch', { method: 'POST', cookie: a.cookie, body: { nodeId: 'n1', resourceIds: ids } });
  assert.equal(r.status, 200);
  assert.equal(r.json.attached, 2);
  assert.equal(r.json.nodeTitle, '第一条');

  const after = await api('/api/coverage?project=' + pid, { cookie: a.cookie });
  assert.equal(after.json.refs, before.json.refs + 2, '引用数应 +2');

  // 清掉这两条引用，别影响后续用例
  for (const rid of ids) {
    await api('/api/refs/detach', { method: 'POST', cookie: a.cookie, body: { nodeId: 'n1', resourceId: rid } });
  }

  const bad = await api('/api/refs/batch', { method: 'POST', cookie: a.cookie, body: { nodeId: 'n1', resourceIds: [] } });
  assert.equal(bad.status, 400);
});

test('清除引用：只读 403，管理员可删且计数正确', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const v = await login('v@test', 'viewer-pass');
  const denied = await api('/api/refs/detach', { method: 'POST', cookie: v.cookie, body: { nodeId: 'n1' } });
  assert.equal(denied.status, 403);

  const ok = await api('/api/refs/detach', { method: 'POST', cookie: a.cookie, body: { nodeId: 'n1' } });
  assert.equal(ok.status, 200);
  assert.equal(typeof ok.json.removed, 'number');
});

test('待归类：三类计数与明细一致，登录即可看', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const r = await api('/api/inbox', { cookie: a.cookie });
  assert.equal(r.status, 200);
  const c = r.json.counts;
  assert.equal(c.total, c.noSource + c.brokenSource + c.noSummary);
  assert.ok(Array.isArray(r.json.buckets.noSource));
  // 测试里新建的 n1 没有出处，应当出现在"没有出处"
  assert.ok(r.json.buckets.noSource.some((x) => x.id === 'n1'), 'n1 应被列入没有出处');

  const v = await login('v@test', 'viewer-pass');
  const r2 = await api('/api/inbox', { cookie: v.cookie });
  assert.equal(r2.status, 200, '只读账号也能看');
});

test('检索：标题命中排在前并带片段，支持按项目过滤', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const r = await api('/api/search?q=PCB', { cookie: a.cookie });
  assert.equal(r.status, 200);
  assert.ok(r.json.hits.length >= 1, '应当有命中');
  assert.equal(r.json.hits[0].field, 'title', '标题命中应排第一');
  assert.ok(r.json.hits[0].snippet.toLowerCase().includes('pcb'), '片段应包含关键词');
  assert.ok(r.json.hits[0].projectName, '应带项目名，便于跨项目展示');
  assert.equal(typeof r.json.hits[0].unread, 'boolean', '结果应带未读标记');
  assert.ok(r.json.hits[0].status, '结果应带状态，便于标记已放弃');

  // 命中"理由"字段时 field 应为 reason
  const r2 = await api('/api/search?q=' + encodeURIComponent('硬碰'), { cookie: a.cookie });
  assert.ok(r2.json.hits.some((h) => h.field === 'reason'), '应当能命中理由字段，实际：' + JSON.stringify(r2.json.hits.map((h) => h.field)));

  // 只看有效：PCB 那条已放弃，应被过滤掉
  const active = await api('/api/search?q=PCB&onlyActive=1', { cookie: a.cookie });
  assert.equal(active.status, 200);
  assert.equal(active.json.onlyActive, true);
  assert.equal(active.json.hits.length, 0, '已放弃的条目应被过滤');

  const other = await api('/api/search?q=PCB&project=p_不存在', { cookie: a.cookie });
  assert.equal(other.json.hits.length, 0, '按项目过滤后应为空');

  const empty = await api('/api/search?q=', { cookie: a.cookie });
  assert.equal(empty.json.hits.length, 0, '空关键词返回空');
});

test('备份：管理员可立即备份并列出，只读 403', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const before = await api('/api/admin/backups', { cookie: a.cookie });
  assert.equal(before.status, 200);
  assert.ok(Array.isArray(before.json.items));
  assert.ok(Array.isArray(before.json.snapshots), '应返回恢复前存档列表');

  const r = await api('/api/admin/backup', { method: 'POST', cookie: a.cookie });
  assert.equal(r.status, 200);
  assert.ok(r.json.file.startsWith('manual-'));
  assert.ok(r.json.sizeKb > 0);
  assert.ok(r.json.items.some((x) => x.file === r.json.file), '列表里应出现刚做的备份');
  assert.ok(r.json.files && typeof r.json.files.copied === 'number', '备份应带文件快照信息');
  assert.ok(Array.isArray(r.json.items));

  // 刚做的备份应当能通过完整性校验
  const vf = await api('/api/admin/backup/verify?file=' + encodeURIComponent(r.json.file), { cookie: a.cookie });
  assert.equal(vf.status, 200);
  assert.equal(vf.json.ok, true);
  assert.equal(vf.json.detail, 'ok');
  assert.ok(vf.json.stats.nodes > 0, '校验应顺带读出节点数');

  // 路径穿越被拒绝
  const bad = await api('/api/admin/backup/verify?file=../app.db', { cookie: a.cookie });
  assert.equal(bad.status, 400);

  // 恢复：先造一份备份，再标记；只读被拒；坏文件被拒
  const bk = await api('/api/admin/backup', { method: 'POST', cookie: a.cookie });
  const marked = await api('/api/admin/restore', { method: 'POST', cookie: a.cookie, body: { file: bk.json.file } });
  assert.equal(marked.status, 200);
  assert.equal(marked.json.pending, bk.json.file);

  const pv = await api('/api/admin/restore/preview?file=' + encodeURIComponent(bk.json.file), { cookie: a.cookie });
  assert.equal(pv.status, 200);
  assert.equal(typeof pv.json.changes.lost, 'number');
  assert.equal(typeof pv.json.changes.changed, 'number');
  assert.ok(pv.json.backup.nodes >= 1);
  assert.ok(pv.json.current.nodes >= 1);
  assert.ok(pv.json.samples && Array.isArray(pv.json.samples.changed));

  const badFile = await api('/api/admin/restore', { method: 'POST', cookie: a.cookie, body: { file: 'nope.db' } });
  assert.equal(badFile.status, 422);

  // 清掉标记，避免影响后续（测试目录是临时的，但保险起见）
  try { fs.rmSync(path.join(DATA, 'restore-pending.json'), { force: true }); } catch (e) {}

  const st = await api('/api/admin/storage', { cookie: a.cookie });
  assert.equal(st.status, 200);
  assert.ok(st.json.db.kb >= 0);
  assert.ok(st.json.backups.count >= 1);
  assert.ok(st.json.totalKb >= st.json.db.kb);
  assert.equal(typeof st.json.overWarn, 'boolean');

  const vac = await api('/api/admin/vacuum', { method: 'POST', cookie: a.cookie });
  assert.equal(vac.status, 200);
  assert.ok(vac.json.beforeKb > 0);
  assert.ok(vac.json.afterKb > 0);
  assert.ok(vac.json.savedKb >= 0);
  assert.equal(typeof vac.json.savedKb, 'number');

  const v = await login('v@test', 'viewer-pass');
  assert.equal((await api('/api/admin/backups', { cookie: v.cookie })).status, 403);
  assert.equal((await api('/api/admin/vacuum', { method: 'POST', cookie: v.cookie })).status, 403);
  assert.equal((await api('/api/admin/storage', { cookie: v.cookie })).status, 403);
  assert.equal((await api('/api/admin/restore', { method: 'POST', cookie: v.cookie, body: { file: bk.json.file } })).status, 403);
  assert.equal((await api('/api/admin/backup', { method: 'POST', cookie: v.cookie })).status, 403);
});

test('同步差异：管理员可看，只读 403，结构完整', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const r = await api('/api/sync/diff', { cookie: a.cookie });
  assert.equal(r.status, 200);
  assert.ok(r.json.counts, '应返回 counts');
  assert.equal(typeof r.json.counts.added, 'number');
  assert.equal(typeof r.json.counts.changed, 'number');
  assert.equal(typeof r.json.counts.missing, 'number');
  assert.ok(r.json.desktop && r.json.server);

  const v = await login('v@test', 'viewer-pass');
  const r2 = await api('/api/sync/diff', { cookie: v.cookie });
  assert.equal(r2.status, 403);
});

test('选择性应用同步：只写入选中的条目并记审计', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const st = await api('/api/state', { cookie: a.cookie });
  const target = st.json.nodes[0];
  const before = target._version;

  const r = await api('/api/sync/apply', { method: 'POST', cookie: a.cookie, body: { ids: [target.id] } });
  assert.equal(r.status, 200);
  assert.ok(r.json.applied >= 1, '应当至少应用 1 条');

  const st2 = await api('/api/state', { cookie: a.cookie });
  const after = st2.json.nodes.find((n) => n.id === target.id);
  assert.ok(after._version > before, '版本应递增');

  const aud = await api('/api/audit?node=' + target.id, { cookie: a.cookie });
  assert.ok(aud.json.items.some((x) => x.action === 'sync.apply'), '应记一条 sync.apply');

  const v = await login('v@test', 'viewer-pass');
  const r2 = await api('/api/sync/apply', { method: 'POST', cookie: v.cookie, body: { ids: [target.id] } });
  assert.equal(r2.status, 403);
});

test('资源对账：管理员可看，只读 403；导入不存在的 id 会被跳过', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const r = await api('/api/sync/resources', { cookie: a.cookie });
  assert.equal(r.status, 200);
  assert.ok(r.json.counts && typeof r.json.counts.onlyDesktop === 'number');
  assert.ok(r.json.desktop && r.json.server);

  const bad = await api('/api/sync/resources/import', { method: 'POST', cookie: a.cookie, body: { ids: [] } });
  assert.equal(bad.status, 400);

  const imp = await api('/api/sync/resources/import', { method: 'POST', cookie: a.cookie, body: { ids: ['r_not_exist'], onConflict: 'keep-both' } });
  assert.equal(imp.status, 200);
  assert.equal(imp.json.imported, 0);
  assert.equal(imp.json.skipped, 1);
  assert.equal(imp.json.strategy, 'keep-both', '策略应被接受并回显');

  const v = await login('v@test', 'viewer-pass');
  const r2 = await api('/api/sync/resources', { cookie: v.cookie });
  assert.equal(r2.status, 403);
});

test('打包前预检：缺失文件能报告出来', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const st = await api('/api/state', { cookie: a.cookie });
  const pid = st.json.projects[0].id;
  const r = await api('/api/export-check?project=' + pid, { cookie: a.cookie });
  assert.equal(r.status, 200);
  assert.equal(typeof r.json.total, 'number');
  assert.equal(typeof r.json.missing, 'number');
  assert.ok(Array.isArray(r.json.items));
});

test('打包导出返回标准 zip，含说明文档与原文文件', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const st = await api('/api/state', { cookie: a.cookie });
  const pid = st.json.projects[0].id;
  const r = await fetch(BASE + '/api/export/' + pid + '?bundle=1', { headers: { Cookie: a.cookie } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /application\/zip/);
  const buf = Buffer.from(await r.arrayBuffer());
  assert.equal(buf.slice(0, 2).toString('ascii'), 'PK', 'zip 应以 PK 开头');
  assert.ok(buf.length > 200, '包体不应为空');
  // 末尾应有 EOCD 签名
  const tail = buf.slice(-22);
  assert.equal(tail.readUInt32LE(0), 0x06054b50, '应有 EOCD 结束记录');
  const entries = tail.readUInt16LE(10);
  assert.ok(entries >= 2, '至少包含项目文档与清单，实际 ' + entries);

  // 解析中央目录里的文件名，确认有 README
  const cdOffset = tail.readUInt32LE(16);
  let p2 = cdOffset;
  const names = [];
  for (let i = 0; i < entries; i++) {
    assert.equal(buf.readUInt32LE(p2), 0x02014b50, '中央目录签名不对');
    const nameLen = buf.readUInt16LE(p2 + 28);
    const extraLen = buf.readUInt16LE(p2 + 30);
    const commentLen = buf.readUInt16LE(p2 + 32);
    names.push(buf.slice(p2 + 46, p2 + 46 + nameLen).toString('utf8'));
    p2 += 46 + nameLen + extraLen + commentLen;
  }
  assert.ok(names.includes('README.md'), '包里应有 README.md，实际：' + names.join(','));

  // manifest.md 应包含"按条目看引用"段落
  const manIdx = (function () {
    let p3 = cdOffset;
    for (let i = 0; i < entries; i++) {
      const nameLen = buf.readUInt16LE(p3 + 28);
      const extraLen = buf.readUInt16LE(p3 + 30);
      const commentLen = buf.readUInt16LE(p3 + 32);
      const name = buf.slice(p3 + 46, p3 + 46 + nameLen).toString('utf8');
      const localOff = buf.readUInt32LE(p3 + 42);
      const compSize = buf.readUInt32LE(p3 + 20);
      if (name === 'manifest.md') {
        const lNameLen = buf.readUInt16LE(localOff + 26);
        const lExtra = buf.readUInt16LE(localOff + 28);
        const start = localOff + 30 + lNameLen + lExtra;
        return buf.slice(start, start + compSize).toString('utf8');
      }
      p3 += 46 + nameLen + extraLen + commentLen;
    }
    return '';
  })();
  assert.ok(manIdx.length > 0, '应能读出 manifest.md 内容');
  assert.match(manIdx, /## 按条目看引用/, '清单应包含按条目分组的引用');
  assert.match(manIdx, /第 \d+–\d+ 字/, '清单应包含字符区间');
  assert.ok(names.some((n) => n.startsWith('files/')), '包里应有 files/ 目录内容');

  // 仅已引用模式：条目数不应多于全部模式，且响应头标记模式
  const r2 = await fetch(BASE + '/api/export/' + pid + '?bundle=1&referenced=1', { headers: { Cookie: a.cookie } });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('x-bundle-mode'), 'referenced');
  const b2 = Buffer.from(await r2.arrayBuffer());
  const tail2 = b2.slice(-22);
  const n2 = tail2.readUInt16LE(10);
  assert.ok(n2 <= entries, '仅已引用模式的条目数应不多于全部模式：' + n2 + ' vs ' + entries);
});

test('导出带数据完整性摘要，且数字自洽', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const st = await api('/api/state', { cookie: a.cookie });
  const pid = st.json.projects[0].id;

  const jr = await fetch(BASE + '/api/export/' + pid + '?format=json', { headers: { Cookie: a.cookie } });
  const j = await jr.json();
  assert.equal(j.stats.sourceFile + j.stats.sourceManual + j.stats.sourceNone, j.stats.total);
  assert.ok(j.stats.resourceTotal >= j.stats.resourceUsed);
  assert.ok(j.stats.brokenRefs >= 0);

  const md = await (await fetch(BASE + '/api/export/' + pid, { headers: { Cookie: a.cookie } })).text();
  assert.match(md, /- 出处：文件可查证 \d+ · 手工摘录 \d+ · 无出处 \d+/);
  assert.match(md, /- 文件：共 \d+ 个（已挂载 \d+ · 未挂载 \d+）/);
});

test('导出含目录锚点，长文档可跳转', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const st = await api('/api/state', { cookie: a.cookie });
  const pid = st.json.projects[0].id;
  const r = await fetch(BASE + '/api/export/' + pid, { headers: { Cookie: a.cookie } });
  const md = await r.text();
  assert.match(md, /\*\*目录\*\*/);
  assert.match(md, /\(#n-[A-Za-z0-9_-]+\)/, '目录里应有锚点链接');
  assert.match(md, /<a id="n-[A-Za-z0-9_-]+"><\/a>/, '正文应有对应锚点');
});

test('导出统计区分三档出处：文件 / 手工摘录 / 无原文', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const st = await api('/api/state', { cookie: a.cookie });
  const pid = st.json.projects[0].id;
  const r = await fetch(BASE + '/api/export/' + pid + '?format=json', { headers: { Cookie: a.cookie } });
  const j = await r.json();
  assert.equal(typeof j.stats.sourceFile, 'number');
  assert.equal(typeof j.stats.sourceManual, 'number');
  assert.equal(typeof j.stats.sourceNone, 'number');
  assert.equal(j.stats.sourceFile + j.stats.sourceManual + j.stats.sourceNone, j.stats.total);
});

test('导出返回 Markdown 且带固定模板标题', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const st = await api('/api/state', { cookie: a.cookie });
  const pid = st.json.projects[0].id;
  const r = await fetch(BASE + '/api/export/' + pid, { headers: { Cookie: a.cookie } });
  assert.equal(r.status, 200);
  const md = await r.text();
  assert.match(md, /^# /);
  assert.match(md, /一、/);
});

test('上传文件后可下载，内容一致', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const st = await api('/api/state', { cookie: a.cookie });
  const pid = st.json.projects[0].id;
  const buf = Buffer.from('测试原文：一行中文。', 'utf8');
  const up = await fetch(BASE + `/api/upload?name=t.md&project=${pid}`, {
    method: 'POST', headers: { Cookie: a.cookie }, body: buf,
  });
  assert.equal(up.status, 200);
  const j = await up.json();
  assert.equal(j.resource.size, buf.length);

  const dl = await fetch(BASE + '/api/file/' + j.resource.id, { headers: { Cookie: a.cookie } });
  assert.equal(dl.status, 200);
  const got = Buffer.from(await dl.arrayBuffer());
  assert.equal(got.toString('utf8'), buf.toString('utf8'));
});


/* ---------------- 服务端文件系统 ---------------- */
async function loginNew(role, tag) {
  const a = await login('admin@test', 'test-admin-pass');
  const email = tag + '-' + Date.now() + '@test';
  await api('/api/register', { method: 'POST', body: { email, name: tag, password: 'pass123456' } });
  const pend = await api('/api/users/pending', { cookie: a.cookie });
  const id = pend.json.users.find((u) => u.email === email).id;
  await api('/api/users/' + id + '/approve', { method: 'POST', cookie: a.cookie, body: { role } });
  return login(email, 'pass123456');
}

async function upload(cookie, project, p, content) {
  const r = await fetch(BASE + '/api/files/upload?project=' + encodeURIComponent(project) + '&path=' + encodeURIComponent(p), {
    method: 'POST', headers: { 'Cookie': cookie, 'Content-Type': 'application/octet-stream' }, body: Buffer.from(content),
  });
  return { status: r.status, json: await r.json() };
}

test('文件：上传、去重、按路径建版本', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const st = await api('/api/state', { cookie: a.cookie });
  const pid = st.json.projects[0].id;

  const up = await upload(a.cookie, pid, 'docs/测试.md', '# hello');
  assert.equal(up.status, 200);
  assert.equal(up.json.file.path, 'docs/测试.md');
  assert.equal(up.json.version, 1);

  const again = await upload(a.cookie, pid, 'docs/测试.md', '# hello');
  assert.equal(again.json.unchanged, true, '同内容同路径应视为无变化');
  assert.equal(again.json.version, 1);

  const v2 = await upload(a.cookie, pid, 'docs/测试.md', '# hello v2');
  assert.equal(v2.json.version, 2, '内容变了应升版本');

  const meta = await api('/api/files/' + v2.json.file.id, { cookie: a.cookie });
  assert.equal(meta.json.versions.length, 2);
  assert.ok(meta.json.events.length >= 2);
});

test('文件：下载支持 Range；树里能看到目录', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const st = await api('/api/state', { cookie: a.cookie });
  const pid = st.json.projects[0].id;
  const up = await upload(a.cookie, pid, 'dir-a/片段.txt', 'ABCDEFGHIJ');

  const full = await fetch(BASE + '/api/files/' + up.json.file.id + '/raw', { headers: { Cookie: a.cookie } });
  assert.equal(full.status, 200);
  assert.equal(await full.text(), 'ABCDEFGHIJ');

  const part = await fetch(BASE + '/api/files/' + up.json.file.id + '/raw', { headers: { Cookie: a.cookie, Range: 'bytes=0-3' } });
  assert.equal(part.status, 206);
  assert.equal(await part.text(), 'ABCD');
  assert.match(part.headers.get('content-range') || '', /^bytes 0-3\/10$/);

  const tree = await api('/api/files/tree?project=' + pid, { cookie: a.cookie });
  const dir = tree.json.children.find((x) => x.type === 'dir' && x.name.indexOf('dir-') === 0);
  assert.ok(dir && dir.children.length >= 1, '树里应有目录且包含文件');
});

test('文件：改名、删除进回收站、恢复、空目录', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const st = await api('/api/state', { cookie: a.cookie });
  const pid = st.json.projects[0].id;
  const up = await upload(a.cookie, pid, 'mv/a.md', 'mv');

  const mv = await api('/api/files/' + up.json.file.id, { method: 'PATCH', cookie: a.cookie, body: { path: 'mv/b.md' } });
  assert.equal(mv.status, 200);
  assert.equal(mv.json.file.path, 'mv/b.md');

  const del = await api('/api/files/' + up.json.file.id, { method: 'DELETE', cookie: a.cookie });
  assert.equal(del.status, 200);
  const tr = await api('/api/trash?project=' + pid, { cookie: a.cookie });
  assert.ok(tr.json.items.some((x) => x.id === up.json.file.id));
  assert.ok(tr.json.retention >= 0);

  const rs = await api('/api/files/' + up.json.file.id + '/restore', { method: 'POST', cookie: a.cookie });
  assert.equal(rs.status, 200);

  const fd = await api('/api/folders', { method: 'POST', cookie: a.cookie, body: { project: pid, path: 'empty/one' } });
  assert.equal(fd.status, 200);
  const tree = await api('/api/files/tree?project=' + pid, { cookie: a.cookie });
  assert.ok(tree.json.children.some((x) => x.type === 'dir' && x.name === 'empty'), '空目录也要出现在树里');
});

test('文件：跨项目引用共享同一份内容', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const st = await api('/api/state', { cookie: a.cookie });
  const pid = st.json.projects[0].id;
  const pid2 = st.json.projects[1].id;
  const up = await upload(a.cookie, pid, 'share/x.md', 'shared-content');
  const re = await api('/api/files/reuse', { method: 'POST', cookie: a.cookie, body: { fileId: up.json.file.id, project: pid2, path: 'ref/x.md' } });
  assert.equal(re.status, 200);
  assert.equal(re.json.file.sha256, up.json.file.sha256, '内容应完全相同');
  assert.equal(re.json.file.originProject, pid, '应记录来源项目');
});

test('文件：权限——只读不能传、非管理员不能删别人的', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const st = await api('/api/state', { cookie: a.cookie });
  const pid = st.json.projects[0].id;
  const adminFile = await upload(a.cookie, pid, 'perm/admin.md', 'admin-owned');

  const viewer = await loginNew('viewer', 'v-file');
  const vUp = await upload(viewer.cookie, pid, 'perm/v.md', 'x');
  assert.equal(vUp.status, 403, '只读不能上传');
  const vDown = await fetch(BASE + '/api/files/' + adminFile.json.file.id + '/raw', { headers: { Cookie: viewer.cookie } });
  assert.equal(vDown.status, 200, '只读可以下载');

  const editor = await loginNew('editor', 'e-file');
  const edDel = await api('/api/files/' + adminFile.json.file.id, { method: 'DELETE', cookie: editor.cookie });
  assert.equal(edDel.status, 403, '不能删别人上传的');

  const own = await upload(editor.cookie, pid, 'perm/own.md', 'own');
  assert.equal(own.status, 200);
  const ownDel = await api('/api/files/' + own.json.file.id, { method: 'DELETE', cookie: editor.cookie });
  assert.equal(ownDel.status, 200, '可以删自己的');

  const purge = await api('/api/files/' + own.json.file.id + '?purge=1', { method: 'DELETE', cookie: editor.cookie });
  assert.equal(purge.status, 403, '彻底删除只有管理员能');
});

test('文件：保留期设置只有管理员能改', async () => {
  const a = await login('admin@test', 'test-admin-pass');
  const editor = await loginNew('editor', 'e-cfg');
  assert.equal((await api('/api/config/files', { method: 'PATCH', cookie: editor.cookie, body: { retentionDays: 7 } })).status, 403);
  const ok = await api('/api/config/files', { method: 'PATCH', cookie: a.cookie, body: { retentionDays: 15 } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.retentionDays, 15);
  await api('/api/config/files', { method: 'PATCH', cookie: a.cookie, body: { retentionDays: 30 } });
});
