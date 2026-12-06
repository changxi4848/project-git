'use strict';
/* AI 上下文系统验收脚本（零依赖，node tools/verify-ai-context.js）
 *
 * 覆盖：
 *   1. 24 轮长对话触发压缩，且原始事件仍保留
 *   2. history 不含被覆盖事件，最近 6 轮仍在；摘要项带 shadowedRange
 *   3. 重开数据库后 history 一致；迁移重复执行行数不变
 *   4. 手动 compact 无可用范围返回 compacted:false
 *   5. 离线模式 citations 非空（qa 真实模块，模型不可用）
 *   6. 追问继承上一轮 refs 并标 inherited:true
 *   7. 同 requestId 去重，不重复执行模型
 *   8. 并发两请求 seq 顺序正确（user1/assistant1/user2/assistant2）
 *   9. 导出契约 & token 估算
 *
 * 不依赖真实模型：qa 用 mock；离线用例把模型配置指向不可用地址（无 key）。
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-ai-ctx-'));
process.env.PG_DATA_DIR = TMP;
process.env.PG_QA_API_KEY = '';
process.env.PG_QA_BASE_URL = 'https://api.deepseek.com/v1';
process.env.PG_QA_MODEL = 'mock-model';

const DB = require('../server/db');
const FILES = require('../server/files');
const AIC = require('../server/ai-context');
const qaReal = require('../desktop/qa');

const db = DB.open();
FILES.ensure(db);
const NOW = new Date().toISOString();
const admin = { id: 'u_admin', name: '验收管理员' };

function mkProject(id, name) {
  db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)').run(id, name, NOW);
}
['p_test', 'p_small', 'p_inherit', 'p_dup', 'p_conc'].forEach((id, i) => mkProject(id, ['测试项目', '小项目', '继承项目', '去重项目', '并发项目'][i]));
db.prepare('INSERT INTO files (id, project_id, path, dir, name, ext, sha256, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
  .run('f_inherit', 'p_inherit', '10_资料/a.md', '10_资料', 'a.md', '.md', 'a'.repeat(64), 128, NOW);

let pass = 0;
function ok(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass++; console.log('  ✓ ' + name); }, (e) => { console.error('  ✗ ' + name); throw e; });
}

function mockQa(state) {
  state = state || { calls: 0 };
  return {
    calls: state.calls,
    state: state,
    ask: async function (q, onEvent, opts) {
      state.calls++;
      if (onEvent) { onEvent({ type: 'delta', text: '思考…' }); onEvent({ type: 'final', steps: 0 }); }
      return {
        ok: true,
        answer: '回答' + state.calls + '：' + String(q).slice(0, 24) + '。结论如下。' + '补充说明与依据。'.repeat(60),
        citations: [{ kind: 'file', id: 'card_demo', path: '10_资料/a.md', name: 'a.md', locator: { kind: 'whole' }, excerpt: '文件摘录' }],
        trace: [],
        mode: 'mock',
        primaryRef: { kind: 'file', id: 'f_inherit', path: '10_资料/a.md', name: 'a.md' },
      };
    },
    summarize: async function () { return { ok: false, error: 'mock 不生成模型摘要' }; },
    describe: function () { return { mode: 'model' }; },
    configForUi: function () { return { model: 'mock-model', models: [{ id: 'mock-model', context: 32768 }] }; },
    offlineAnswer: function (q, opts) {
      const ev = opts && opts.evidence;
      const citations = [];
      ((ev && ev.files) || []).forEach((f) => citations.push({ kind: 'file', id: f.id, path: f.path, name: f.name, excerpt: f.excerpt, locator: { kind: 'whole' } }));
      return { answer: '离线回答', citations: citations, mode: 'offline', primaryRef: citations[0] ? { kind: 'file', id: citations[0].id, path: citations[0].path, name: citations[0].name } : null };
    },
    systemPrompt: function () { return '你是测试助手。'; },
  };
}

function rangeList(sessionId) {
  const rows = db.prepare('SELECT shadowed_range FROM ai_messages WHERE session_id = ? AND surface_op = ?').all(sessionId, 'replace');
  return rows.map((r) => { try { return JSON.parse(r.shadowed_range); } catch (e) { return null; } }).filter(Boolean);
}
function hiddenSeqSet(sessionId) {
  const set = new Set();
  rangeList(sessionId).forEach((g) => { for (let s = g.from; s <= g.to; s++) set.add(s); });
  return set;
}
function sessionIdOf(projectId, userId) {
  const row = db.prepare('SELECT id FROM ai_sessions WHERE project_id = ? AND user_id = ?').get(projectId, userId);
  return row ? row.id : null;
}
function rawMessages(sessionId) {
  return db.prepare('SELECT * FROM ai_messages WHERE session_id = ? ORDER BY seq ASC').all(sessionId).map((r) => ({
    seq: Number(r.seq), role: r.role, kind: r.kind, content: r.content,
  }));
}

(async function main() {
  console.log('临时数据目录：' + TMP);

  /* ---------- 9. 导出契约 & token 估算 ---------- */
  await ok('导出契约完整（ask/history/compact/build/estimateTokens/surface）', () => {
    const aic = AIC.create({ db, structure: null, qa: mockQa() });
    ['ask', 'history', 'compact', 'build', 'estimateTokens', 'surface'].forEach((k) => assert.equal(typeof aic[k], 'function', '缺少导出 ' + k));
    assert.equal(aic.estimateTokens('abc'), 1);        // 3 ASCII → ceil(0.75)
    assert.equal(aic.estimateTokens('中文'), 3);        // 2 汉字 → ceil(2.4)
    assert.equal(aic.estimateTokens(''), 0);
    assert.equal(typeof AIC.estimateTokens, 'function');
  });

  /* ---------- 1/2. 24 轮长对话触发压缩 ---------- */
  const qaMain = mockQa();
  const aic = AIC.create({ db, structure: null, qa: qaMain, files: FILES });
  const LONG_Q = '请结合项目资料说明第 %N 步的决策依据和后续影响，' + '需要引用具体文件段落并解释来龙去脉。'.repeat(60);
  const projects = [];
  let sessionId = null;
  let history = null;
  let summariesAt24 = 0;
  await ok('24 轮长对话触发压缩，原始事件保留、最近 6 轮在表面', async () => {
    for (let i = 1; i <= 24; i++) {
      const q = LONG_Q.replace('%N', String(i));
      const r = await aic.ask({ project: 'p_test', user: admin, q: q, requestId: 'req24_' + i, onEvent: null });
      assert.equal(r.ok, true, '第 ' + i + ' 轮应成功');
      projects.push(q);
    }
    sessionId = sessionIdOf('p_test', admin.id);
    assert.ok(sessionId, '应创建会话');
    history = aic.history({ project: 'p_test', user: admin });
    assert.ok(history.sessionId && Array.isArray(history.items));
    const summaryRows = db.prepare('SELECT * FROM ai_summaries WHERE session_id = ? ORDER BY from_seq').all(sessionId);
    assert.ok(summaryRows.length >= 1, '24 轮长对话应触发压缩');
    summariesAt24 = summaryRows.length;
    const allMsgCount = db.prepare('SELECT COUNT(*) c FROM ai_messages WHERE session_id = ?').get(sessionId).c;
    assert.ok(allMsgCount > history.items.length, '原始事件仍保留（总事件数 > 当前表面）');

    const hidden = hiddenSeqSet(sessionId);
    assert.ok(hidden.size > 0, '应存在被覆盖的 seq');
    history.items.forEach((it) => assert.ok(!hidden.has(it.seq), 'history 不应包含被覆盖事件 seq=' + it.seq));
    const summaries = history.items.filter((it) => it.kind === 'summary');
    assert.ok(summaries.length >= 1, '当前表面应包含摘要项');
    summaries.forEach((s) => {
      assert.ok(s.shadowedRange && s.shadowedRange.from != null && s.shadowedRange.to != null, '摘要项应含 shadowedRange');
    });
    // 最近 6 轮完整保留
    const histUserTexts = history.items.filter((it) => it.role === 'user' && it.kind === 'message').map((it) => it.content);
    const last6 = projects.slice(-6);
    last6.forEach((q) => assert.ok(histUserTexts.indexOf(q) >= 0, '最近 6 轮中的问题应仍在表面'));
    // accounting 字段齐全
    const acc = history.accounting;
    ['estimatedTokens', 'budget', 'pressureThreshold', 'truncated', 'truncations', 'visibleMessages', 'includedMessages', 'omittedMessages', 'evidenceFiles', 'evidenceTruncated', 'compacted', 'retryCount']
      .forEach((k) => assert.ok(Object.prototype.hasOwnProperty.call(acc, k), 'accounting 缺少 ' + k));
    assert.equal(acc.compacted, true, 'accounting.compacted 应为 true');
  });

  await ok('继续追问会再次压缩（摘要链式覆盖），受保护轮次不被覆盖', async () => {
    for (let i = 25; i <= 36; i++) {
      const q = LONG_Q.replace('%N', String(i));
      const r = await aic.ask({ project: 'p_test', user: admin, q: q, requestId: 'req24_' + i });
      assert.equal(r.ok, true);
      projects.push(q);
    }
    const s2 = db.prepare('SELECT * FROM ai_summaries WHERE session_id = ?').all(sessionId);
    assert.ok(s2.length > summariesAt24, '应产生第二次压缩（摘要链）');
    const hidden2 = hiddenSeqSet(sessionId);
    const hist2 = aic.history({ project: 'p_test', user: admin });
    hist2.items.forEach((it) => assert.ok(!hidden2.has(it.seq), 'history 不应包含被覆盖事件 seq=' + it.seq));
    const questions = hist2.items.filter((it) => it.role === 'user' && it.kind === 'message').map((it) => it.content);
    projects.slice(-6).forEach((q) => assert.ok(questions.indexOf(q) >= 0, '第二次压缩后最近 6 轮仍在表面'));
    history = hist2;
  });

  /* ---------- 3. 重开数据库一致 + 迁移幂等 ---------- */
  const beforeCounts = {
    sessions: db.prepare('SELECT COUNT(*) c FROM ai_sessions').get().c,
    messages: db.prepare('SELECT COUNT(*) c FROM ai_messages').get().c,
    summaries: db.prepare('SELECT COUNT(*) c FROM ai_summaries').get().c,
  };
  await ok('重开数据库 history 一致', () => {
    const db2 = DB.open();
    const aic2 = AIC.create({ db: db2, structure: null, qa: mockQa() });
    const h2 = aic2.history({ project: 'p_test', user: admin });
    assert.deepEqual(h2.items, history.items, '重开后当前表面应完全一致');
    assert.equal(h2.sessionId, history.sessionId);
    // 迁移重复执行行数不变
    const afterCounts = {
      sessions: db2.prepare('SELECT COUNT(*) c FROM ai_sessions').get().c,
      messages: db2.prepare('SELECT COUNT(*) c FROM ai_messages').get().c,
      summaries: db2.prepare('SELECT COUNT(*) c FROM ai_summaries').get().c,
    };
    assert.deepEqual(afterCounts, beforeCounts, '迁移重复执行不应改变行数');
    db2.close();
  });

  /* ---------- 4. 手动 compact 无可用范围 → compacted:false ---------- */
  const qaSmall = mockQa();
  const aicSmall = AIC.create({ db, structure: null, qa: qaSmall, files: FILES });
  await aicSmall.ask({ project: 'p_small', user: admin, q: '第一问：项目现在到哪一步了？', requestId: 'small1' });
  await aicSmall.ask({ project: 'p_small', user: admin, q: '第二问：有哪些风险？', requestId: 'small2' });
  await ok('手动 compact 无可用范围返回 compacted:false', async () => {
    const r = await aicSmall.compact({ project: 'p_small', user: admin, model: 'mock-model' });
    assert.equal(r.ok, true);
    assert.equal(r.compacted, false);
    assert.ok(r.reason, '应说明原因');
    assert.ok(Array.isArray(r.items), '应返回最新表面');
  });

  /* ---------- 5. 离线模式 citations 非空 ---------- */
  qaReal.init({
    dataDir: () => TMP,
    get: () => ({ projects: [], nodes: [] }),
    nodeById: () => null,
    save() {}, pushUndo() {}, undo() { return false; }, redo() { return false; },
  }, { search: () => [], toMs: () => 0 });
  await ok('离线模式 citations 非空且有 primaryRef', async () => {
    const r = await qaReal.ask('选中的这些文件讲了什么？', null, {
      evidence: {
        nodes: [{ id: 'd:10_资料', title: '资料', summary: '', counts: { total: 2, parseable: 2 }, files: [{ id: 'f1', path: '10_资料/a.md', name: 'a.md', parseable: true, excerpt: '这里是一段正文摘录' }], keyPoints: [] }],
        fileRefs: [{ id: 'f2', path: '10_资料/b.md', name: 'b.md', excerpt: '第二份文件摘录' }],
        excerpts: [{ section: '资料', file: '10_资料/a.md', text: '正文片段' }],
      },
    });
    assert.equal(r.ok, true);
    assert.ok(Array.isArray(r.citations) && r.citations.length > 0, '离线回答必须带 citations');
    assert.ok(r.citations[0].path, 'citation 应有文件 path');
    assert.ok(r.primaryRef && r.primaryRef.kind === 'file' && r.primaryRef.path, '离线回答应有 primaryRef');
  });

  /* ---------- 6. 追问继承 refs 标 inherited ---------- */
  const qaInherit = mockQa();
  const aicInherit = AIC.create({ db, structure: null, qa: qaInherit, files: FILES });
  await ok('追问继承上一轮 refs 并标 inherited:true', async () => {
    const r1 = await aicInherit.ask({ project: 'p_inherit', user: admin, q: '这份资料说明了什么？', files: [{ id: 'f_inherit' }], requestId: 'inh1' });
    assert.equal(r1.ok, true);
    assert.equal(r1.userMessage.refs.length, 1);
    assert.equal(r1.userMessage.refs[0].kind, 'file');
    const r2 = await aicInherit.ask({ project: 'p_inherit', user: admin, q: '它还有哪些细节？', requestId: 'inh2' });
    assert.equal(r2.ok, true);
    assert.ok(r2.userMessage.refs.length >= 1, '追问应继承上一轮 refs');
    assert.equal(r2.userMessage.refs[0].inherited, true, '继承的 ref 应标 inherited:true');
  });
  await ok('显式引用服务端校验（不属于项目/已删除的文件被丢弃）', async () => {
    const r = await aicInherit.ask({
      project: 'p_inherit', user: admin, q: '看看这些文件',
      files: [{ id: 'f_inherit' }, { id: 'f_not_exist' }], requestId: 'inh3',
    });
    assert.equal(r.ok, true);
    assert.equal(r.userMessage.refs.length, 1, '只保留合法文件引用');
    assert.ok(Array.isArray(r.userMessage.meta.dropped) && r.userMessage.meta.dropped.length >= 1, '非法引用应记录在 dropped');
  });

  /* ---------- 7. 同 requestId 去重 ---------- */
  const qaDup = mockQa();
  const aicDup = AIC.create({ db, structure: null, qa: qaDup, files: FILES });
  await ok('同 requestId 去重，不重复执行模型', async () => {
    const r1 = await aicDup.ask({ project: 'p_dup', user: admin, q: '重复请求测试', requestId: 'r_dup' });
    assert.equal(r1.ok, true);
    const calls1 = qaDup.state.calls;
    const r2 = await aicDup.ask({ project: 'p_dup', user: admin, q: '重复请求测试', requestId: 'r_dup' });
    assert.equal(qaDup.state.calls, calls1, '第二次同 requestId 不应再调模型');
    assert.equal(r2.ok, true);
    assert.equal(r2.answer, r1.answer, '应返回已保存结果');
    assert.equal(r2.reused, true);
    const sid = sessionIdOf('p_dup', admin.id);
    assert.equal(rawMessages(sid).length, 2, '会话只应有 user + assistant 两条事件');
  });

  /* ---------- 8. 并发两请求 seq 顺序 ---------- */
  const qaConc = mockQa();
  const aicConc = AIC.create({ db, structure: null, qa: qaConc, files: FILES });
  await ok('并发两请求 seq 顺序正确（user1/assistant1/user2/assistant2）', async () => {
    const p1 = aicConc.ask({ project: 'p_conc', user: admin, q: '并发问题一', requestId: 'c1' });
    const p2 = aicConc.ask({ project: 'p_conc', user: admin, q: '并发问题二', requestId: 'c2' });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true); assert.equal(r2.ok, true);
    const sid = sessionIdOf('p_conc', admin.id);
    const rows = rawMessages(sid);
    assert.equal(rows.length, 4, '应有 4 条事件');
    assert.deepEqual(rows.map((x) => x.role), ['user', 'assistant', 'user', 'assistant'], '角色顺序应为 user/assistant/user/assistant');
    assert.deepEqual(rows.map((x) => x.seq), [1, 2, 3, 4], 'seq 必须严格递增');
    assert.ok(rows[0].content.indexOf('并发问题一') >= 0);
    assert.ok(rows[2].content.indexOf('并发问题二') >= 0);
  });

  /* ---------- surface / build 导出行为 ---------- */
  await ok('surface 投影与 build 记账可用', () => {
    const sid = sessionIdOf('p_test', admin.id);
    const surf = aic.surface(sid);
    assert.ok(Array.isArray(surf.items) && Array.isArray(surf.rows) && Array.isArray(surf.ranges));
    assert.ok(surf.rows.length > surf.items.length, '应有被覆盖事件');
    const built = aic.build({ sessionId: sid, projectId: 'p_test', question: '继续说明', model: 'mock-model', refs: [] });
    assert.ok(Array.isArray(built.messages) && built.messages.length >= 2);
    assert.equal(built.messages[0].role, 'system');
    assert.equal(built.messages[built.messages.length - 1].role, 'user', '当前问题永远在最后且受保护');
    const a = built.accounting;
    assert.equal(typeof a.estimatedTokens, 'number');
    assert.ok(a.estimatedTokens <= a.budget, 'prompt 不应超过硬上限');
    assert.ok(a.pressureThreshold <= a.budget);
  });

  /* ---------- structure.evidence：递归后代 / 补 id / coverage / 摘录 ---------- */
  await ok('structure.evidence 递归收集选中文件夹全部后代文件', () => {
    const STRUCTURE = require('../server/structure');
    mkProject('p_struct', '结构证据项目');
    const shaA = 'a'.repeat(64);
    const shaB = 'b'.repeat(64);
    function writeBlob(sha, text) {
      const dir = path.join(TMP, 'blobs', sha.slice(0, 2), sha.slice(2, 4));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, sha), text, 'utf8');
    }
    writeBlob(shaA, '# 资料A\n这是资料A的正文内容，用来验证摘录只取解析成功的文件。');
    writeBlob(shaB, '资料B正文：位于子目录里的文件。');
    const insFile = db.prepare('INSERT INTO files (id, project_id, path, dir, name, ext, sha256, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insFile.run('f_struct_a', 'p_struct', '10_资料/a.md', '10_资料', 'a.md', '.md', shaA, 60, NOW);
    insFile.run('f_struct_b', 'p_struct', '10_资料/sub/b.md', '10_资料/sub', 'b.md', '.md', shaB, 40, NOW);
    STRUCTURE.init(TMP);
    const ev = STRUCTURE.evidence(db, 'p_struct', ['d:10_资料'], '资料');
    assert.ok(ev && !ev.error, 'evidence 应成功');
    assert.equal(ev.nodes.length, 1);
    const files = ev.nodes[0].files;
    assert.equal(files.length, 2, '递归后应包含子目录里的文件');
    files.forEach((f) => {
      assert.ok(f.id, '文件输出必须补 id：' + f.path);
      assert.ok(f.path);
      assert.ok(String(f.excerpt || '').length <= 200, '摘录不超过 200 字');
    });
    assert.equal(ev.nodes[0].counts.total, 2);
    assert.equal(ev.coverage.filesListed, 2, 'coverage 按递归后集合计');
    assert.equal(ev.coverage.filesParsed, 2);
    assert.ok(ev.excerpts.length > 0, '应有正文摘录');
    ev.excerpts.forEach((e) => assert.ok(e.fileId, '摘录应带文件 id'));
  });

  console.log('\n全部 ' + pass + ' 组断言通过。');
  db.close();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
})().catch((e) => {
  console.error('\n验收失败：' + (e && (e.stack || e.message) || e));
  try { db.close(); } catch (e2) {}
  process.exitCode = 1;
});
