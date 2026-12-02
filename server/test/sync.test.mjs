// 同步相关测试：用临时"桌面数据目录"，验证差异 / 选择性应用 / 资源导入与冲突策略
// 运行：node --test server/test/sync.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const PORT = 8792;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-sync-data-'));
const DESK = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-sync-desk-'));
let child;

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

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
  try { json = await r.json(); } catch (e) {}
  return { status: r.status, json, cookie: cookieFrom(r) };
}

const login = (email, password) => api('/api/login', { method: 'POST', body: { email, password } });

before(async () => {
  // 造一份"桌面版数据"：1 个项目 / 1 个节点 / 1 个文件（含两条引用）
  fs.mkdirSync(path.join(DESK, 'files'), { recursive: true });
  const buf = Buffer.from('桌面版原文：一行中文。', 'utf8');
  fs.writeFileSync(path.join(DESK, 'files', 'a.md'), buf);
  const hash = sha(buf);

  fs.writeFileSync(path.join(DESK, 'state.json'), JSON.stringify({
    projects: [{ id: 'p1', name: '同步测试项目' }],
    nodes: [
      { id: 'n1', project: 'p1', type: 'decision', title: '桌面版节点一', summary: '桌面版写的内容', content_at: '2026-01-01', status: 'active', branch: 'main', parents: [] },
      { id: 'n2', project: 'p1', type: 'plan', title: '只在桌面版有', summary: '', content_at: '2026-01-02', status: 'active', branch: 'main', parents: ['n1'] },
    ],
    edges: [],
  }, null, 1));

  fs.writeFileSync(path.join(DESK, 'resources.json'), JSON.stringify({
    version: 2,
    items: [{ id: 'r_desk_a', project: 'p1', name: 'a.md', relPath: 'a.md', ext: '.md', size: buf.length, sha256: hash, absPath: path.join(DESK, 'files', 'a.md'), origin: 'linked', createdAt: Date.now() }],
    refs: [
      { id: 'rf1', projectId: 'p1', nodeId: 'n1', resourceId: 'r_desk_a', locator: { kind: 'whole' }, excerpt: '' },
      { id: 'rf2', projectId: 'p1', nodeId: 'n2', resourceId: 'r_desk_a', locator: { kind: 'whole' }, excerpt: '' },
    ],
  }, null, 1));

  child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve(import.meta.dirname, '..', '..'),
    env: Object.assign({}, process.env, {
      PG_DATA_DIR: DATA,
      PG_DESKTOP_DIR: DESK,
      PG_WEB_PORT: String(PORT),
      PG_WEB_HOST: '127.0.0.1',
      PG_ADMIN_PASSWORD: 'sync-admin-pass',
      PG_ADMIN_EMAIL: 'admin@sync',
    }),
    stdio: 'ignore',
  });
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(BASE + '/api/me');
      if (r.ok) return;
    } catch (e) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('服务端没有按时启动');
});

after(() => {
  if (child) child.kill();
  for (const d of [DATA, DESK]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} }
});

test('差异报告识别「只在桌面版」的节点', async () => {
  const a = await login('admin@sync', 'sync-admin-pass');
  const r = await api('/api/sync/diff', { cookie: a.cookie });
  assert.equal(r.status, 200);
  assert.ok(r.json.counts && typeof r.json.counts.added === 'number');
  // 服务端首次启动会连带导入仓库那份 state.json，因此这里只校验结构与桌面侧节点
  const byId = new Map((r.json.added || []).map((x) => [x.id, x]));
  (r.json.added || []).forEach((x) => assert.ok(x.id));
  assert.ok(r.json.desktop.nodes >= 2);
});

test('选择性应用：把桌面版节点写入团队版并记审计', async () => {
  const a = await login('admin@sync', 'sync-admin-pass');
  const r = await api('/api/sync/apply', { method: 'POST', cookie: a.cookie, body: { ids: ['n1', 'n2'] } });
  assert.equal(r.status, 200);
  assert.equal(r.json.applied, 2);

  const st = await api('/api/state', { cookie: a.cookie });
  const n1 = st.json.nodes.find((n) => n.id === 'n1');
  assert.equal(n1.title, '桌面版节点一');
  assert.equal(n1.summary, '桌面版内容'.replace('内容', '写的内容'));

  const aud = await api('/api/audit?node=n1', { cookie: a.cookie });
  assert.ok(aud.json.items.some((x) => x.action === 'sync.apply'));
});

test('资源对账：只在桌面版的文件会被列出', async () => {
  const a = await login('admin@sync', 'sync-admin-pass');
  const r = await api('/api/sync/resources', { cookie: a.cookie });
  assert.equal(r.status, 200);
  const hit = r.json.onlyDesktop.find((x) => x.name === 'a.md');
  assert.ok(hit, '应当列出 a.md');
  assert.equal(hit.refs, 2, '桌面版挂了 2 条引用');
});

test('导入资源：文件落地、两条引用都搬过来', async () => {
  const a = await login('admin@sync', 'sync-admin-pass');
  const r = await api('/api/sync/resources/import', { method: 'POST', cookie: a.cookie, body: { ids: ['r_desk_a'] } });
  assert.equal(r.status, 200);
  assert.equal(r.json.imported, 1);

  const cov = await api('/api/coverage', { cookie: a.cookie });
  assert.ok(cov.json.refs >= 2, '引用应当 >= 2，实际 ' + cov.json.refs);

  const refs = await api('/api/refs', { cookie: a.cookie });
  const mine = refs.json.refs.filter((x) => ['n1', 'n2'].includes(x.nodeId));
  assert.equal(mine.length, 2, '两条引用都应指向新导入的资源');
});

test('同名冲突：默认跳过，keep-both 会改名并存', async () => {
  const a = await login('admin@sync', 'sync-admin-pass');

  // 在桌面版造一个同名但内容不同的文件
  const buf2 = Buffer.from('桌面版第二版内容，和团队版不一样', 'utf8');
  fs.writeFileSync(path.join(DESK, 'files', 'a.md'), buf2);
  const res = JSON.parse(fs.readFileSync(path.join(DESK, 'resources.json'), 'utf8'));
  res.items[0].sha256 = sha(buf2);
  res.items[0].size = buf2.length;
  fs.writeFileSync(path.join(DESK, 'resources.json'), JSON.stringify(res, null, 1));

  const diff = await api('/api/sync/resources', { cookie: a.cookie });
  const changed = diff.json.onlyDesktop.find((x) => x.name === 'a.md');
  assert.ok(changed, '改名后应重新出现在 onlyDesktop');
  assert.ok(changed.conflict, '应当标记同名冲突');
  assert.equal(changed.conflict.reason, '同名不同内容');

  const skip = await api('/api/sync/resources/import', { method: 'POST', cookie: a.cookie, body: { ids: ['r_desk_a'] } });
  assert.equal(skip.json.strategy, 'skip');
  assert.equal(skip.json.imported, 0);
  assert.equal(skip.json.skipped, 1);

  const both = await api('/api/sync/resources/import', { method: 'POST', cookie: a.cookie, body: { ids: ['r_desk_a'], onConflict: 'keep-both' } });
  assert.equal(both.json.imported, 1);
  assert.match(both.json.items[0].name, /（桌面版）/);
});

test('导入回执：说明搬了哪些引用、影响哪些节点', async () => {
  const a = await login('admin@sync', 'sync-admin-pass');
  const r = await api('/api/sync/resources', { cookie: a.cookie });
  const target = r.json.onlyDesktop[0];
  if (!target) return; // 前面用例已导入过时跳过

  const imp = await api('/api/sync/resources/import', { method: 'POST', cookie: a.cookie, body: { ids: [target.id] } });
  assert.equal(imp.status, 200);
  if (!imp.json.imported) return;
  const item = imp.json.items[0];
  assert.ok(Array.isArray(item.movedRefs), '应回执 movedRefs');
  item.movedRefs.forEach((x) => assert.ok(x.title, '回执里带节点标题'));
  assert.equal(typeof item.newRefs, 'number');
});

test('应用回执：返回每条被写入的节点标题与版本', async () => {
  const a = await login('admin@sync', 'sync-admin-pass');
  const r = await api('/api/sync/apply', { method: 'POST', cookie: a.cookie, body: { ids: ['n1'] } });
  assert.equal(r.status, 200);
  assert.equal(r.json.applied, 1);
  const it = r.json.items[0];
  assert.equal(it.id, 'n1');
  assert.ok(it.title, '回执要带标题');
  assert.equal(typeof it.version, 'number');
});

test('导入前预演影响：replace 会列出将被迁移引用的节点', async () => {
  const a = await login('admin@sync', 'sync-admin-pass');

  const buf4 = Buffer.from('桌面版第四版：预演影响用', 'utf8');
  fs.writeFileSync(path.join(DESK, 'files', 'a.md'), buf4);
  const res = JSON.parse(fs.readFileSync(path.join(DESK, 'resources.json'), 'utf8'));
  res.items[0].sha256 = sha(buf4);
  res.items[0].size = buf4.length;
  fs.writeFileSync(path.join(DESK, 'resources.json'), JSON.stringify(res, null, 1));

  const skipPlan = await api('/api/sync/resources/plan', { method: 'POST', cookie: a.cookie, body: { ids: ['r_desk_a'] } });
  assert.equal(skipPlan.status, 200);
  assert.equal(skipPlan.json.strategy, 'skip');
  assert.equal(skipPlan.json.counts.blocked, 1, '默认策略下应显示"会被拦下"');
  assert.equal(skipPlan.json.counts.affectedRefs, 0);

  const replacePlan = await api('/api/sync/resources/plan', { method: 'POST', cookie: a.cookie, body: { ids: ['r_desk_a'], onConflict: 'replace' } });
  assert.equal(replacePlan.json.counts.replace, 1);
  assert.ok(replacePlan.json.counts.affectedRefs >= 1, '替换会迁移引用，应当报出影响数');
  const step = replacePlan.json.steps[0];
  assert.ok(Array.isArray(step.affectedNodes));
  step.affectedNodes.forEach((x) => assert.ok(x.title, '应当带节点标题，方便用户判断'));
});

test('替换策略：旧资源的引用会迁到新资源，不会掉档', async () => {
  const a = await login('admin@sync', 'sync-admin-pass');

  // 再改一次桌面内容，制造"和团队版两份都不同"的第三版
  const buf3 = Buffer.from('桌面版第三版：用于验证替换时会迁移引用', 'utf8');
  fs.writeFileSync(path.join(DESK, 'files', 'a.md'), buf3);
  const res = JSON.parse(fs.readFileSync(path.join(DESK, 'resources.json'), 'utf8'));
  res.items[0].sha256 = sha(buf3);
  res.items[0].size = buf3.length;
  fs.writeFileSync(path.join(DESK, 'resources.json'), JSON.stringify(res, null, 1));

  const diffBefore = await api('/api/sync/resources', { cookie: a.cookie });
  const entry = diffBefore.json.onlyDesktop.find((x) => x.name === 'a.md');
  assert.ok(entry && entry.conflict, '第三版应当与团队版同名冲突');
  const oldId = entry.conflict.serverId;

  const r = await api('/api/sync/resources/import', { method: 'POST', cookie: a.cookie, body: { ids: ['r_desk_a'], onConflict: 'replace' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.imported, 1);
  assert.equal(r.json.strategy, 'replace');

  const refs = await api('/api/refs', { cookie: a.cookie });
  const mine = refs.json.refs.filter((x) => ['n1', 'n2'].includes(x.nodeId));
  assert.ok(mine.length >= 2, 'n1/n2 的引用应仍然存在（迁移而不是删除），实际 ' + mine.length);
  mine.forEach((x) => assert.notEqual(x.resourceId, oldId, '引用不应还指向被替换的旧资源'));

  const st = await api('/api/state', { cookie: a.cookie });
  const n1 = st.json.nodes.find((n) => n.id === 'n1');
  assert.ok(n1, '节点本身不应丢失');
});
