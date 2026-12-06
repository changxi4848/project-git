'use strict';
/* 服务端 AI 上下文：唯一会话写入口（零依赖）
 *
 * 职责（只有这里能写 AI 会话）：
 *   - 会话/事件持久化（ai_sessions / ai_messages / ai_summaries）
 *   - 序列号分配、摘要事件、last_seq 更新都在 BEGIN IMMEDIATE 事务内完成
 *   - surface 投影：被 surface_op='replace' 的 shadowed_range 覆盖的事件不在当前表面
 *   - 引用解析与校验、追问继承
 *   - 上下文构建（系统提示 + 证据 + 旧摘要 + 最近 6 轮 + 当前问题）与 token 预算
 *   - 超压力线压缩、上下文溢出（contextOverflow）压缩重试一次
 *   - requestId 幂等：同 request_id 重试直接返回已保存结果
 *
 * 工厂：create({ db, structure, qa, files? })
 * 导出：ask / history / compact / build / estimateTokens / surface
 */
const crypto = require('crypto');
const fs = require('fs');

const ROUNDS_KEEP = 6;                 // 最近 6 轮完整保留
const EVIDENCE_FILE_CHARS = 200;       // 每文件摘录 200 字
const EVIDENCE_MAX_FILES = 20;         // 去重后最多 20 文件
const TOOL_MESSAGE_CHARS = 2000;       // tool 消息单条最多 2000 字
const DEFAULT_CONTEXT_WINDOW = 32768;  // 模型未配置 context 时的缺省窗口
const PRESSURE_CAP = 24000;            // 压力线上限
const HARD_CAP = 24000;                // 构建硬上限
const SUMMARY_SOURCE_CHARS = 12000;    // 送模型做摘要的原始记录上限
const FOLLOWUP_RE = /(它|他们|这个|那个|这些|那些|该|此|上面|上述|上一个|上一轮|刚才|前面|继续|接着|展开|详细|高亮|选中)/;

const TEXT_EXT = new Set(['md', 'markdown', 'txt', 'csv', 'tsv', 'json', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'vue',
  'py', 'go', 'java', 'c', 'h', 'cpp', 'cs', 'rs', 'php', 'rb', 'kt', 'swift', 'sh', 'ps1', 'bat',
  'yaml', 'yml', 'toml', 'ini', 'conf', 'html', 'htm', 'css', 'scss', 'less', 'xml', 'sql', 'log', 'rst', 'tex']);

/* ---------- 纯工具 ---------- */
function estimateTokens(text) {
  const s = String(text == null ? '' : text);
  let ascii = 0, nonAscii = 0;
  for (const ch of s) {
    if (ch.codePointAt(0) < 128) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 4 + nonAscii * 1.2);
}
function msgTokens(m) { return 4 + estimateTokens(m && m.content); }
function tokensOf(messages) { return (messages || []).reduce((a, m) => a + msgTokens(m), 0); }
function nowIso() { return new Date().toISOString(); }
function newId(prefix) { return prefix + crypto.randomBytes(9).toString('hex'); }
function toInt(v, def) { const n = Number(v); return Number.isFinite(n) ? Math.floor(n) : def; }
function parseJson(s, def) {
  if (s == null || s === '') return def;
  try { const v = JSON.parse(s); return v == null ? def : v; } catch (e) { return def; }
}
function clip(s, max) {
  const t = String(s == null ? '' : s);
  return t.length <= max ? t : t.slice(0, Math.max(0, max - 1)) + '…';
}
function cleanExcerpt(t) {
  return String(t || '')
    .replace(/^\uFEFF/, '')
    .replace(/^---[\s\S]*?\n---\s*/, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function firstSentence(s, max) {
  const t = cleanExcerpt(s);
  if (!t) return '';
  const m = /[^。！？!?\n]*(?:[。！？!?]|$)/.exec(t);
  return clip((m && m[0] ? m[0] : t).trim(), max || 120);
}
function extOf(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}
function normalizeUser(user) {
  if (!user || !user.id) return null;
  return { id: String(user.id), name: String(user.name || user.email || user.id) };
}

/* ============================================================================ */
function create(deps) {
  deps = deps || {};
  const db = deps.db;
  if (!db) throw new Error('ai-context 需要 db');
  const structure = deps.structure || null;
  const qa = deps.qa || null;
  const filesDep = deps.files || null;

  /* ---------------- 队列：同一会话串行，不同项目/会话可并行 ---------------- */
  const queues = new Map();
  function enqueue(key, fn) {
    const prev = queues.get(key) || Promise.resolve();
    const run = prev.then(() => fn(), () => fn());
    const tail = run.then(() => {}, () => {});
    queues.set(key, tail);
    tail.then(() => { if (queues.get(key) === tail) queues.delete(key); }, () => {});
    return run;
  }

  /* ---------------- 事务 ---------------- */
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (e2) {}
      throw e;
    }
  }

  /* ---------------- 项目 / 会话 ---------------- */
  function findProject(key) {
    if (key == null) return null;
    const k = String(key).trim();
    if (!k) return null;
    return db.prepare('SELECT id, name FROM projects WHERE id = ?').get(k)
      || db.prepare('SELECT id, name FROM projects WHERE name = ?').get(k)
      || null;
  }

  function ensureSession(projectId, userId) {
    const hit = db.prepare('SELECT * FROM ai_sessions WHERE project_id = ? AND user_id = ?').get(projectId, userId);
    if (hit) return hit;
    const ts = nowIso();
    db.prepare('INSERT OR IGNORE INTO ai_sessions (id, project_id, user_id, last_seq, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)')
      .run(newId('as_'), projectId, userId, ts, ts);
    return db.prepare('SELECT * FROM ai_sessions WHERE project_id = ? AND user_id = ?').get(projectId, userId);
  }

  /* ---------------- 事件行 ---------------- */
  function rowToItem(r) {
    return {
      id: r.id,
      sessionId: r.session_id,
      seq: Number(r.seq),
      role: r.role,
      kind: r.kind || 'message',
      content: r.content == null ? '' : String(r.content),
      refs: parseJson(r.refs_json, []),
      citations: parseJson(r.citations_json, []),
      meta: parseJson(r.meta_json, null),
      tokenEstimate: Number(r.token_estimate || 0),
      surfaceOp: r.surface_op || 'append',
      shadowedRange: parseJson(r.shadowed_range, null),
      summaryId: r.summary_id || null,
      requestId: r.request_id || null,
      createdAt: r.created_at,
    };
  }
  function publicItem(it) {
    if (!it) return null;
    return {
      id: it.id, seq: it.seq, role: it.role, kind: it.kind, content: it.content,
      refs: it.refs, citations: it.citations, meta: it.meta,
      shadowedRange: it.kind === 'summary' ? it.shadowedRange : null,
      requestId: it.requestId, createdAt: it.createdAt, tokenEstimate: it.tokenEstimate,
    };
  }
  function rowById(id) {
    const r = db.prepare('SELECT * FROM ai_messages WHERE id = ?').get(id);
    return r ? rowToItem(r) : null;
  }
  function lastSeqOf(sessionId) {
    const row = db.prepare('SELECT last_seq FROM ai_sessions WHERE id = ?').get(sessionId);
    return Number((row && row.last_seq) || 0);
  }
  function bumpSession(sessionId, seq) {
    db.prepare('UPDATE ai_sessions SET last_seq = ?, updated_at = ? WHERE id = ?').run(seq, nowIso(), sessionId);
  }
  function insertEvent(sessionId, seq, ev) {
    const id = newId('am_');
    db.prepare(`INSERT INTO ai_messages
      (id, session_id, seq, role, kind, content, refs_json, citations_json, meta_json,
       token_estimate, surface_op, shadowed_range, summary_id, request_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        id, sessionId, seq, ev.role, ev.kind || 'message',
        ev.content == null ? null : String(ev.content),
        ev.refs && ev.refs.length ? JSON.stringify(ev.refs) : null,
        ev.citations && ev.citations.length ? JSON.stringify(ev.citations) : null,
        ev.meta ? JSON.stringify(ev.meta) : null,
        toInt(ev.tokenEstimate, 0),
        ev.surfaceOp || 'append',
        ev.shadowedRange ? JSON.stringify(ev.shadowedRange) : null,
        ev.summaryId || null,
        ev.requestId || null,
        ev.createdAt || nowIso(),
      );
    return id;
  }

  /* ---------------- surface 投影 ---------------- */
  function surface(sessionId) {
    const rows = db.prepare('SELECT * FROM ai_messages WHERE session_id = ? ORDER BY seq ASC').all(sessionId).map(rowToItem);
    const ranges = [];
    rows.forEach((r) => {
      if (r.surfaceOp === 'replace' && r.shadowedRange && r.shadowedRange.from != null && r.shadowedRange.to != null) {
        ranges.push({ from: Number(r.shadowedRange.from), to: Number(r.shadowedRange.to) });
      }
    });
    const items = rows.filter((r) => !ranges.some((g) => r.seq >= g.from && r.seq <= g.to));
    return { sessionId, rows, ranges, items };
  }

  /* 显示顺序：摘要事件按它覆盖的起始位置排（原始记录仍按 seq） */
  function displaySort(items) {
    return (items || []).slice().sort((a, b) => {
      const ka = a.kind === 'summary' && a.shadowedRange && a.shadowedRange.from != null ? Number(a.shadowedRange.from) : a.seq;
      const kb = b.kind === 'summary' && b.shadowedRange && b.shadowedRange.from != null ? Number(b.shadowedRange.from) : b.seq;
      if (ka !== kb) return ka - kb;
      return a.seq - b.seq;
    });
  }

  /* ---------------- 写事件（全部在事务里，事务内不等模型） ---------------- */
  function writeUserEvent(sessionId, { content, refs, requestId, meta }) {
    return tx(() => {
      const seq = lastSeqOf(sessionId) + 1;
      const id = insertEvent(sessionId, seq, {
        role: 'user', kind: 'message', content, refs: refs || [],
        tokenEstimate: estimateTokens(content), surfaceOp: 'append', requestId: requestId || null,
        meta: meta || null,
      });
      bumpSession(sessionId, seq);
      return rowById(id);
    });
  }

  function writeAssistantEvent(sessionId, result, extra) {
    extra = extra || {};
    return tx(() => {
      const seq = lastSeqOf(sessionId) + 1;
      const meta = {
        mode: result.mode || null,
        primaryRef: result.primaryRef || null,
        accounting: extra.accounting || null,
        compacted: !!extra.compacted,
        retryCount: toInt(extra.retryCount, 0),
        trace: result.trace || [],
        requestId: extra.requestId || null,
      };
      const id = insertEvent(sessionId, seq, {
        role: 'assistant', kind: 'message', content: result.answer || '',
        citations: result.citations || [], refs: extra.refs || null, meta,
        tokenEstimate: estimateTokens(result.answer || ''), surfaceOp: 'append',
      });
      bumpSession(sessionId, seq);
      return rowById(id);
    });
  }

  function writeErrorEvent(sessionId, error, extra) {
    extra = extra || {};
    const err = error || {};
    return tx(() => {
      const seq = lastSeqOf(sessionId) + 1;
      const meta = {
        status: toInt(err.status, 502), code: err.code || 'model_error',
        contextOverflow: !!err.contextOverflow, error: true,
        accounting: extra.accounting || null, requestId: extra.requestId || null,
      };
      const id = insertEvent(sessionId, seq, {
        role: 'assistant', kind: 'error', content: String(err.message || '模型调用失败'),
        meta, tokenEstimate: estimateTokens(String(err.message || '')), surfaceOp: 'append',
      });
      bumpSession(sessionId, seq);
      return rowById(id);
    });
  }

  function writeSummaryEvent(sessionId, range, summary, opts) {
    opts = opts || {};
    return tx(() => {
      const seq = lastSeqOf(sessionId) + 1;
      const summaryId = newId('sm_');
      const tokens = estimateTokens(summary);
      const refs = opts.refs || [];
      db.prepare(`INSERT INTO ai_summaries
        (id, session_id, from_seq, to_seq, content, refs_json, method, source_tokens, token_estimate, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(summaryId, sessionId, range.from, range.to, String(summary),
          refs.length ? JSON.stringify(refs) : null, opts.method || 'deterministic',
          toInt(opts.sourceTokens, 0), tokens, nowIso());
      const id = insertEvent(sessionId, seq, {
        role: 'system', kind: 'summary', content: summary, refs,
        meta: { method: opts.method || 'deterministic', fromSeq: range.from, toSeq: range.to },
        tokenEstimate: tokens, surfaceOp: 'replace',
        shadowedRange: { from: range.from, to: range.to }, summaryId,
      });
      bumpSession(sessionId, seq);
      return { summaryId, id, seq, summary: String(summary), method: opts.method || 'deterministic', from: range.from, to: range.to };
    });
  }

  /* ---------------- 模型窗口 / 预算 ---------------- */
  function modelContextWindow(modelId) {
    try {
      if (!qa || typeof qa.configForUi !== 'function') return DEFAULT_CONTEXT_WINDOW;
      const c = qa.configForUi();
      const list = (c && Array.isArray(c.models)) ? c.models : [];
      const id = String(modelId || (c && c.model) || '');
      const hit = (id && list.find((m) => m && String(m.id) === id)) || null;
      if (hit && Number(hit.context) > 0) return Number(hit.context);
      const def = (c && c.model && list.find((m) => m && String(m.id) === String(c.model))) || null;
      if (def && Number(def.context) > 0) return Number(def.context);
    } catch (e) {}
    return DEFAULT_CONTEXT_WINDOW;
  }
  function modelAvailable(modelId) {
    try {
      if (!qa || typeof qa.describe !== 'function') return false;
      const d = qa.describe();
      return !!(d && d.mode === 'model');
    } catch (e) { return false; }
  }
  function systemPrompt() {
    try {
      if (qa && typeof qa.systemPrompt === 'function') {
        const s = qa.systemPrompt();
        if (s) return String(s);
      }
    } catch (e) {}
    return '你是「项目共知」的问答助手。只依据给定证据回答，中文、先结论再依据，结论必须带出处（文件名 + 定位），不知道就说资料里没有，不要编造。';
  }

  /* ---------------- 引用解析（服务端校验 + 追问继承） ---------------- */
  function loadStructure(projectId) {
    if (!structure || typeof structure.get !== 'function') return null;
    try {
      const d = structure.get(db, projectId);
      return d && !d.error ? d : null;
    } catch (e) { return null; }
  }
  function structureIndex(tree) {
    const map = new Map();
    (function walk(n) {
      if (!n) return;
      map.set(n.id, n);
      (n.children || []).forEach(walk);
    })(tree || {});
    return map;
  }
  function previousUserRefs(items) {
    for (let i = (items || []).length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.kind === 'message' && it.role === 'user' && Array.isArray(it.refs) && it.refs.length) return it.refs;
    }
    return null;
  }
  function resolveRefs({ projectId, question, files, structureIds, cards, surfaceItems }) {
    const refs = [];
    const dropped = [];
    const seen = new Set();
    const push = (r) => {
      const k = r.kind + '|' + r.id;
      if (seen.has(k)) return;
      seen.add(k);
      refs.push(r);
    };

    (Array.isArray(files) ? files : []).slice(0, 24).forEach((f) => {
      const id = f && (f.id != null ? f.id : f.fileId);
      if (id == null || String(id) === '') { dropped.push({ kind: 'file', reason: '缺少 id' }); return; }
      const row = db.prepare('SELECT id, path, name FROM files WHERE id = ? AND project_id = ? AND deleted_at IS NULL').get(String(id), projectId);
      if (!row) { dropped.push({ kind: 'file', id: String(id), reason: '文件不属于该项目或已删除' }); return; }
      push({ kind: 'file', id: row.id, path: row.path, title: row.name, name: row.name });
    });

    const folderRaw = Array.isArray(structureIds) ? structureIds : [];
    if (folderRaw.length) {
      const data = loadStructure(projectId);
      const idx = data ? structureIndex(data.tree) : null;
      folderRaw.slice(0, 12).forEach((raw) => {
        const fid = raw && typeof raw === 'object' ? (raw.id != null ? String(raw.id) : '') : String(raw == null ? '' : raw);
        if (!fid) { dropped.push({ kind: 'structure', reason: '缺少 id' }); return; }
        const node = idx ? idx.get(fid) : null;
        if (!node) { dropped.push({ kind: 'structure', id: fid, reason: '结构树中不存在' }); return; }
        if (node.kind === 'file') { dropped.push({ kind: 'structure', id: fid, reason: '结构引用必须选中文件夹' }); return; }
        push({ kind: 'folder', id: node.id, path: node.folder || '', title: node.title || node.folder || '' });
      });
    }

    (Array.isArray(cards) ? cards : []).slice(0, 30).forEach((c) => {
      const id = c && c.id != null ? String(c.id) : '';
      if (!id) { dropped.push({ kind: 'card', reason: '缺少 id' }); return; }
      const row = db.prepare('SELECT json FROM nodes WHERE id = ? AND project_id = ?').get(id, projectId);
      if (!row) { dropped.push({ kind: 'card', id, reason: '卡片不属于该项目' }); return; }
      let node = {};
      try { node = JSON.parse(row.json); } catch (e) { node = {}; }
      push({ kind: 'card', id, title: node.title || id, date: node.content_at || '', type: node.type || '', summary: node.summary || '' });
    });

    let inherited = false;
    if (!refs.length && FOLLOWUP_RE.test(String(question || ''))) {
      const prev = previousUserRefs(surfaceItems);
      if (prev && prev.length) {
        prev.forEach((r) => push(Object.assign({}, r, { inherited: true })));
        inherited = true;
      }
    }
    return { refs, dropped, inherited };
  }

  /* ---------------- 证据包 ---------------- */
  function rowFile(row) {
    if (!row) return null;
    return { id: row.id, path: row.path, name: row.name, sha256: row.sha256, ext: row.ext };
  }
  function readExcerpt(row) {
    if (!row) return '';
    const ext = extOf(row.name || row.path);
    if (!TEXT_EXT.has(ext)) return '';
    let blob = null;
    try {
      if (filesDep && typeof filesDep.blobPath === 'function') blob = filesDep.blobPath(row.sha256);
    } catch (e) { blob = null; }
    if (!blob || !fs.existsSync(blob)) return '';
    try { return clip(cleanExcerpt(fs.readFileSync(blob).slice(0, 8000).toString('utf8')), EVIDENCE_FILE_CHARS); } catch (e) { return ''; }
  }
  function buildEvidence(projectId, refs, question) {
    const folderIds = (refs || []).filter((r) => r.kind === 'folder').map((r) => r.id);
    const fileRefs = (refs || []).filter((r) => r.kind === 'file');
    const cardRefs = (refs || []).filter((r) => r.kind === 'card');
    let ev = null;
    if (folderIds.length && structure && typeof structure.evidence === 'function') {
      try {
        const r = structure.evidence(db, projectId, folderIds.slice(0, 8), question);
        if (r && !r.error) ev = r;
      } catch (e) { ev = null; }
    }
    const fileMap = new Map();
    const addFile = (f) => {
      if (!f) return;
      const id = f.id != null ? String(f.id) : (f.fileId != null ? String(f.fileId) : '');
      const p = String(f.path || '');
      const key = id ? ('id:' + id) : ('path:' + p);
      if (key === 'path:') return;
      if (fileMap.has(key)) return;
      fileMap.set(key, {
        id: id || null,
        path: p,
        name: String(f.name || (p ? p.split('/').pop() : '')),
        excerpt: clip(f.excerpt || '', EVIDENCE_FILE_CHARS),
        parseable: f.parseable !== false,
      });
    };
    ((ev && ev.nodes) || []).forEach((n) => (n.files || []).forEach(addFile));
    ((ev && ev.fileRefs) || []).forEach(addFile);
    fileRefs.forEach((r) => {
      let excerpt = '';
      try {
        const row = db.prepare('SELECT id, path, name, sha256, ext FROM files WHERE id = ? AND project_id = ? AND deleted_at IS NULL').get(r.id, projectId);
        if (row) excerpt = readExcerpt(rowFile(row));
      } catch (e) {}
      addFile({ id: r.id, path: r.path, name: r.name, excerpt });
    });
    let files = Array.from(fileMap.values());
    const evidenceTruncated = files.length > EVIDENCE_MAX_FILES;
    files = files.slice(0, EVIDENCE_MAX_FILES);
    const cards = cardRefs.map((c) => ({ id: c.id, title: c.title, type: c.type || '', date: c.date || '', summary: clip(c.summary || '', 200) }));
    const nodes = ((ev && ev.nodes) || []).map((n) => ({
      id: n.id, title: n.title, folder: n.folder || '', summary: clip(n.summary || '', 300),
      counts: n.counts || null,
      keyPoints: (n.keyPoints || []).slice(0, 6).map((k) => ({ text: clip(k && k.text || '', 120), source: k && k.source || '' })),
    }));
    let excerpts = ((ev && ev.excerpts) || []).slice(0, 24).map((e) => ({
      section: e.section || '', file: e.file || '', text: clip(e.text || '', EVIDENCE_FILE_CHARS),
    }));
    // 摘录只保留解析成功的文件
    const parsedPaths = new Set(files.filter((f) => f.parseable).map((f) => f.path));
    if (parsedPaths.size) excerpts = excerpts.filter((e) => !e.file || parsedPaths.has(e.file));
    if (!nodes.length && !files.length && !cards.length) return null;
    return { projectId, nodes, files, cards, excerpts, coverage: (ev && ev.coverage) || null, evidenceTruncated };
  }
  function evidenceText(ev) {
    if (!ev) return '';
    const lines = [];
    if (ev.nodes.length) lines.push('用户在项目结构图中选中了这些部分，回答必须基于下面的证据，并给出来源文件：');
    ev.nodes.forEach((n) => {
      lines.push('【' + n.title + '】' + (n.summary || '') + (n.counts ? ('（' + n.counts.total + ' 个文件，可解析 ' + n.counts.parseable + '）') : ''));
      (n.keyPoints || []).forEach((k) => { if (k && k.text) lines.push('- ' + k.text + (k.source ? ('（来源：' + k.source + '）') : '')); });
    });
    if (ev.files.length) {
      lines.push('文件清单（每个文件摘录最多 200 字）：');
      ev.files.forEach((f) => { lines.push('- ' + (f.path || f.name) + (f.excerpt ? ('：' + f.excerpt) : '')); });
    }
    if (ev.cards.length) {
      lines.push('用户选中的卡片：');
      ev.cards.forEach((c) => { lines.push('- 《' + c.title + '》（' + (c.type || '') + '，' + (c.date || '') + '）' + (c.summary ? ('：' + c.summary) : '')); });
    }
    if (ev.excerpts.length) {
      lines.push('相关正文片段：');
      ev.excerpts.forEach((e) => { lines.push('- ' + (e.file || e.section) + '：' + e.text); });
    }
    return clip(lines.join('\n'), 16000);
  }

  /* ---------------- 上下文构建 ---------------- */
  function refAnnotation(item) {
    if (!item) return '';
    let text = String(item.content || '');
    if (item.role === 'user' && Array.isArray(item.refs) && item.refs.length) {
      const bits = item.refs.map((r) => {
        if (r.kind === 'card') return '卡片《' + (r.title || r.id) + '》';
        if (r.kind === 'folder') return '文件夹 ' + (r.title || r.path || r.id);
        return '文件 ' + (r.path || r.name || r.id);
      });
      text += '\n（本条引用了：' + bits.join('；') + '）';
    }
    return text;
  }

  function build(params) {
    params = params || {};
    const sessionId = params.sessionId;
    const projectId = params.projectId || null;
    const question = String(params.question == null ? '' : params.question);
    const refs = params.refs || [];
    const model = params.model || '';
    const contextWindow = toInt(params.contextWindow, 0) > 0 ? toInt(params.contextWindow, 0) : modelContextWindow(model);
    const pressureThreshold = Math.min(PRESSURE_CAP, Math.floor(contextWindow * 0.60));
    const hardCap = Math.min(HARD_CAP, Math.floor(contextWindow * 0.75));
    const surf = params.surface || surface(sessionId);
    const evidence = params.evidence !== undefined ? params.evidence : buildEvidence(projectId, refs, question);
    const evText = evidenceText(evidence);
    const currentSeq = params.currentSeq != null ? Number(params.currentSeq) : null;

    const messageItems = surf.items.filter((it) => it.kind === 'message' && (it.role === 'user' || it.role === 'assistant'));
    let currentIdx = -1;
    if (currentSeq != null) currentIdx = messageItems.findIndex((it) => it.seq === currentSeq && it.role === 'user');
    if (currentIdx < 0) for (let i = messageItems.length - 1; i >= 0; i--) if (messageItems[i].role === 'user') { currentIdx = i; break; }
    const currentItem = currentIdx >= 0 ? messageItems[currentIdx] : null;
    const historyItems = messageItems.slice(0, currentIdx >= 0 ? currentIdx : messageItems.length);
    const userIdx = historyItems.map((it, i) => (it.role === 'user' ? i : -1)).filter((i) => i >= 0);
    const recentFrom = userIdx.length > ROUNDS_KEEP ? userIdx[userIdx.length - ROUNDS_KEEP] : 0;
    const recentItems = historyItems.slice(recentFrom);
    const olderItems = historyItems.slice(0, recentFrom);
    const summaryItems = displaySort(surf.items.filter((it) => it.kind === 'summary'));
    const questionText = refAnnotation(currentItem) || question;

    // 实际 prompt：系统提示 + 证据 + 旧摘要 + 最近 6 轮 + 当前问题
    const msgs = [];
    msgs.push({ role: 'system', content: systemPrompt(), _tag: 'system' });
    // 本轮上下文声明：明确当前项目 + 用户选中的真实对象，防止模型用工具去“验证不存在”而否认证据
    const projRow = projectId ? db.prepare('SELECT name FROM projects WHERE id = ?').get(projectId) : null;
    const refLines = (refs || []).map(function (r) {
      if (r.kind === 'folder') return '- 文件夹：' + String(r.path || r.title || r.id);
      if (r.kind === 'file') return '- 文件：' + String(r.path || r.title || r.id);
      if (r.kind === 'card') return '- 卡片：' + String(r.title || r.id);
      return null;
    }).filter(Boolean);
    if (projRow || refLines.length) {
      msgs.push({
        role: 'system',
        content: '【本轮上下文】\n当前项目：' + (projRow ? projRow.name : '（未知）')
          + (refLines.length ? ('\n用户在结构图中选中的内容（数据库已确认存在，直接以此为准）：\n' + refLines.join('\n')) : '')
          + '\n要求：只依据上面提供的证据回答；不要用工具去验证这些选中内容是否存在，也不要声称它们不存在；引用必须写出文件路径。',
        _tag: 'context',
      });
    }
    if (evText) msgs.push({ role: 'system', content: evText, _tag: 'evidence' });
    summaryItems.forEach((s) => {
      const rng = s.shadowedRange || {};
      msgs.push({
        role: 'system',
        content: '【早期对话摘要' + (rng.from != null ? (' · 第 ' + rng.from + '–' + rng.to + ' 条') : '') + '】\n' + s.content,
        _tag: 'summary',
      });
    });
    recentItems.forEach((it) => msgs.push({ role: it.role === 'assistant' ? 'assistant' : 'user', content: refAnnotation(it), _tag: 'history' }));
    msgs.push({ role: 'user', content: questionText, _tag: 'question' });

    // 压力线估算：如果把所有可见消息都塞进去会有多大（未压缩时的完整上下文）
    const fullMsgs = [];
    fullMsgs.push({ role: 'system', content: systemPrompt() });
    if (evText) fullMsgs.push({ role: 'system', content: evText });
    summaryItems.forEach((s) => fullMsgs.push({ role: 'system', content: s.content }));
    historyItems.forEach((it) => fullMsgs.push({ role: it.role === 'assistant' ? 'assistant' : 'user', content: refAnnotation(it) }));
    fullMsgs.push({ role: 'user', content: questionText });
    const surfaceTokens = tokensOf(fullMsgs);

    // 硬上限裁剪：证据 → 旧摘要 → 最旧历史；当前问题永不删除
    let promptTokens = tokensOf(msgs);
    let truncations = 0;
    while (promptTokens > hardCap) {
      let changed = false;
      const evMsg = msgs.find((m) => m._tag === 'evidence');
      if (evMsg && evMsg.content.length > 2000) {
        evMsg.content = clip(evMsg.content, Math.max(2000, Math.floor(evMsg.content.length / 2)));
        truncations++; changed = true;
      }
      if (!changed) {
        const si = msgs.findIndex((m) => m._tag === 'summary');
        if (si >= 0) { msgs.splice(si, 1); truncations++; changed = true; }
      }
      if (!changed) {
        const hi = msgs.findIndex((m) => m._tag === 'history');
        if (hi >= 0) { msgs.splice(hi, 1); truncations++; changed = true; }
      }
      if (!changed) break;
      promptTokens = tokensOf(msgs);
    }
    const clean = msgs.map((m) => ({ role: m.role, content: m.content }));

    const includedMessages = recentItems.length + (currentItem ? 1 : 0) + summaryItems.length;
    const accounting = {
      estimatedTokens: promptTokens,
      surfaceTokens,
      budget: hardCap,
      pressureThreshold,
      truncated: truncations > 0,
      truncations,
      visibleMessages: surf.items.length,
      includedMessages,
      omittedMessages: Math.max(0, surf.items.length - includedMessages),
      evidenceFiles: evidence ? evidence.files.length : 0,
      evidenceTruncated: !!(evidence && evidence.evidenceTruncated),
      compacted: !!params.compacted,
      retryCount: toInt(params.retryCount, 0),
    };
    return { messages: clean, evidence, accounting, olderMessages: olderItems.length, contextWindow };
  }

  /* ---------------- 摘要生成 ---------------- */
  function deterministicSummary(items, range) {
    const rounds = [];
    let pending = null;
    const seqOf = (it) => (it.kind === 'summary' && it.shadowedRange && it.shadowedRange.from != null ? Number(it.shadowedRange.from) : it.seq);
    displaySort(items).forEach((it) => {
      if (it.kind === 'summary') {
        rounds.push({ kind: 'summary', text: clip(cleanExcerpt(it.content), 400) });
        pending = null;
        return;
      }
      if (it.role === 'user') {
        pending = { kind: 'user', at: it.createdAt || '', q: String(it.content || ''), refs: Array.isArray(it.refs) ? it.refs : [], answer: '' };
        rounds.push(pending);
      } else if (it.role === 'assistant') {
        if (pending && !pending.answer) pending.answer = String(it.content || '');
        else rounds.push({ kind: 'assistant', text: String(it.content || '') });
      }
    });
    const lines = [];
    let count = 0;
    rounds.forEach((r) => {
      if (r.kind === 'summary') { lines.push('- （此前摘要）' + r.text); return; }
      if (r.kind !== 'user') { lines.push('- 助手：' + firstSentence(r.text, 120)); return; }
      count++;
      const docs = (r.refs || []).filter((x) => x.kind === 'file' || x.kind === 'folder').map((x) => x.path || x.title).filter(Boolean).slice(0, 3);
      const cards = (r.refs || []).filter((x) => x.kind === 'card').map((x) => '《' + (x.title || x.id) + '》' + (x.date ? ('（' + x.date + '）') : '')).slice(0, 3);
      let line = '- ' + (r.at ? String(r.at).slice(0, 16).replace('T', ' ') + ' · ' : '') + '问：' + firstSentence(r.q, 90);
      if (r.answer) line += '；答：' + firstSentence(r.answer, 120);
      if (docs.length) line += '；文件：' + docs.join('、');
      if (cards.length) line += '；卡片：' + cards.join('、');
      lines.push(line);
    });
    const head = '【早期对话摘要 · 第 ' + range.from + '–' + range.to + ' 条' + (count ? (' · 约 ' + count + ' 轮') : '') + '】';
    return clip([head].concat(lines).join('\n'), 6000);
  }

  function transcriptOf(items) {
    const lines = ['下面是需要压缩的历史对话（按时间顺序）：'];
    let pending = null;
    displaySort(items).forEach((it) => {
      if (it.kind === 'summary') {
        lines.push('[更早的摘要] ' + clip(cleanExcerpt(it.content), 800));
        pending = null;
        return;
      }
      if (it.role === 'user') {
        const refs = (Array.isArray(it.refs) ? it.refs : []).map((r) => r.kind === 'card' ? ('卡片《' + (r.title || r.id) + '》') : (r.path || r.title || r.id)).filter(Boolean);
        lines.push('用户（' + (it.createdAt || '') + '）：' + clip(it.content, 600) + (refs.length ? ('［引用：' + refs.slice(0, 5).join('、') + '］') : ''));
        pending = true;
      } else if (it.role === 'assistant') {
        lines.push('助手：' + clip(it.content, 900));
        pending = false;
      }
    });
    return clip(lines.join('\n'), SUMMARY_SOURCE_CHARS);
  }

  function collectRefs(items) {
    const seen = new Set();
    const out = [];
    (items || []).forEach((it) => {
      (Array.isArray(it.refs) ? it.refs : []).forEach((r) => {
        if (!r) return;
        const k = (r.kind || '') + '|' + (r.id || r.path || '');
        if (seen.has(k)) return;
        seen.add(k);
        out.push({ kind: r.kind || '', id: r.id || null, path: r.path || '', title: r.title || r.name || '', inherited: !!r.inherited });
      });
    });
    return out.slice(0, 20);
  }

  /* 找出「最近 6 轮之前」的可压缩表面范围（按显示顺序切，range 为原始 seq 区间） */
  function findCompactRange(items, currentSeq) {
    const ordered = displaySort(items);
    const users = ordered.filter((it) => it.kind === 'message' && it.role === 'user' && (currentSeq == null || it.seq !== Number(currentSeq)));
    if (users.length <= ROUNDS_KEEP) return null;
    const keepUser = users[users.length - ROUNDS_KEEP];
    const keepPos = ordered.indexOf(keepUser);
    if (keepPos <= 0) return null;
    const prefix = ordered.slice(0, keepPos);
    if (!prefix.some((it) => it.kind === 'message')) return null;
    const seqs = prefix.map((it) => it.seq);
    const from = Math.min.apply(null, seqs);
    const to = Math.max.apply(null, seqs);
    if (to >= keepUser.seq) return null; // 防御：不能覆盖受保护的最近 6 轮
    return { from, to, items: prefix };
  }

  async function compactSurface(sessionId, projectId, model, opts) {
    opts = opts || {};
    const surf = surface(sessionId);
    const range = findCompactRange(surf.items, opts.currentSeq);
    if (!range) return { compacted: false, reason: '没有可压缩的早期对话' };
    const transcript = transcriptOf(range.items);
    let summary = null;
    let method = 'deterministic';
    if (modelAvailable(model) && qa && typeof qa.summarize === 'function') {
      try {
        const r = await qa.summarize({ model: model || '', transcript });
        if (r && r.ok && r.summary && String(r.summary).trim()) { summary = String(r.summary).trim(); method = 'model'; }
      } catch (e) {}
    }
    if (!summary) summary = deterministicSummary(range.items, range);
    const sourceTokens = range.items.reduce((a, it) => a + 4 + estimateTokens(it.content), 0);
    const saved = writeSummaryEvent(sessionId, range, summary, { method, sourceTokens, refs: collectRefs(range.items) });
    return {
      compacted: true, from: saved.from, to: saved.to, summary: saved.summary,
      summaryId: saved.summaryId, method: saved.method, sourceTokens,
    };
  }

  /* ---------------- 模型调用 / 错误 ---------------- */
  function modelError(message, status, code, contextOverflow) {
    const e = new Error(String(message || '模型调用失败'));
    e.status = toInt(status, 502);
    e.code = code || 'model_error';
    e.contextOverflow = !!contextOverflow;
    return e;
  }
  function normalizeModelError(e) {
    if (!e) return modelError('模型调用失败', 502, 'model_error', false);
    if (e.status != null || e.code) {
      return modelError(e.message, e.status, e.code, e.contextOverflow);
    }
    const msg = String(e.message || e);
    const network = /fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|network|timeout|aborted/i.test(msg);
    return modelError(msg, network ? 0 : 502, network ? 'network' : 'model_error', false);
  }
  function fitMessages(messages, budget) {
    const arr = (messages || []).slice();
    const cap = toInt(budget, HARD_CAP);
    let tokens = tokensOf(arr);
    if (tokens <= cap) return arr;
    for (let i = arr.length - 2; i >= 0 && tokens > cap; i--) {
      const m = arr[i];
      if (!m || m.role === 'system' || m.role === 'tool' || m.tool_calls) continue;
      tokens -= msgTokens(m);
      arr.splice(i, 1);
    }
    return arr;
  }
  async function callModel(question, ctx, model, refs, emit) {
    const askOpts = {
      model: model || '',
      messages: ctx.messages,
      evidence: ctx.evidence || null,
      cards: (refs || []).filter((r) => r.kind === 'card').map((r) => r.id),
      fitMessages: (msgs) => fitMessages(msgs, ctx.accounting.budget),
    };
    let r;
    try {
      r = await qa.ask(question, (ev) => { emit(ev); }, askOpts);
    } catch (e) {
      throw normalizeModelError(e);
    }
    if (!r) throw modelError('模型没有返回结果', 502, 'empty_response', false);
    if (r.ok === false || (r.error && !r.answer)) {
      throw modelError(String(r.error || '模型调用失败'), r.status, r.code, !!r.contextOverflow);
    }
    return r;
  }
  function offlineFallback(question, ctx, evidence, refs, reason) {
    try {
      if (qa && typeof qa.offlineAnswer === 'function') {
        const r = qa.offlineAnswer(question, {
          evidence,
          cards: (refs || []).filter((x) => x.kind === 'card').map((x) => x.id),
        });
        if (r && r.answer) {
          return {
            ok: true, answer: r.answer, citations: r.citations || [], trace: r.trace || [],
            mode: reason || r.mode || '离线兜底', primaryRef: r.primaryRef || null,
          };
        }
      }
    } catch (e) {}
    return { ok: true, answer: '（模型暂时不可用）' + (reason ? ('：' + reason) : ''), citations: [], trace: [], mode: reason || '离线兜底', primaryRef: null };
  }

  function resolvePrimaryRef(projectId, result, refs) {
    const pr = result && result.primaryRef;
    const byId = (id) => {
      if (id == null || String(id) === '') return null;
      try { return db.prepare('SELECT id, path, name FROM files WHERE project_id = ? AND id = ? AND deleted_at IS NULL').get(projectId, String(id)); } catch (e) { return null; }
    };
    const byPath = (p) => {
      if (!p) return null;
      try { return db.prepare('SELECT id, path, name FROM files WHERE project_id = ? AND path = ? AND deleted_at IS NULL').get(projectId, String(p)); } catch (e) { return null; }
    };
    let row = null;
    if (pr && pr.kind === 'file') row = byId(pr.fileId || pr.id) || byPath(pr.path);
    if (!row && pr && pr.kind !== 'card') row = byId(pr.id) || byPath(pr.path);
    if (!row) {
      const c = (result && result.citations || [])[0];
      if (c) row = byId(c.fileId) || byPath(c.path || c.file);
    }
    if (row) return { kind: 'file', id: row.id, path: row.path, name: row.name, title: row.name };
    const folder = (refs || []).find((r) => r.kind === 'folder');
    if (folder) return { kind: 'folder', id: folder.id, path: folder.path || '', title: folder.title || folder.path || '' };
    if (pr && pr.kind === 'card' && pr.id) return { kind: 'card', id: pr.id, title: pr.title || '' };
    return null;
  }

  /* ---------------- 已保存结果（requestId 幂等） ---------------- */
  function storedResult(sessionId, userItem, answerItem) {
    const meta = answerItem.meta || {};
    const accounting = meta.accounting || null;
    const compacted = !!meta.compacted;
    const retryCount = toInt(meta.retryCount, 0);
    if (answerItem.kind === 'error') {
      return {
        ok: false, status: toInt(meta.status, 502), code: meta.code || 'model_error',
        error: answerItem.content || '模型调用失败', sessionId,
        userMessage: publicItem(userItem), errorMessage: publicItem(answerItem),
        accounting, compacted, retryCount, reused: true,
      };
    }
    return {
      ok: true, sessionId,
      userMessage: publicItem(userItem), assistantMessage: publicItem(answerItem),
      answer: answerItem.content, citations: answerItem.citations || [],
      primaryRef: meta.primaryRef || null, mode: meta.mode || null, trace: meta.trace || [],
      accounting, compacted, retryCount, reused: true,
    };
  }

  /* ---------------- ask ---------------- */
  async function ask(opts) {
    opts = opts || {};
    const user = normalizeUser(opts.user);
    if (!user) return { ok: false, status: 401, error: '未登录' };
    const proj = findProject(opts.project);
    if (!proj) return { ok: false, status: 404, error: '项目不存在' };
    const question = String(opts.q == null ? '' : opts.q).trim();
    if (!question) return { ok: false, status: 400, error: '缺少问题' };
    const session = ensureSession(proj.id, user.id);
    return enqueue(session.id, () => askInner({ proj, session, user, question, opts }));
  }

  async function askInner({ proj, session, user, question, opts }) {
    const emit = (ev) => {
      if (typeof opts.onEvent !== 'function' || !ev) return;
      try { opts.onEvent(ev); } catch (e) {}
    };
    const requestId = opts.requestId ? clip(String(opts.requestId), 120) : null;
    const model = opts.model != null ? String(opts.model) : '';

    let userItem = null;
    if (requestId) {
      const prevUserRow = db.prepare('SELECT * FROM ai_messages WHERE session_id = ? AND request_id = ? ORDER BY seq DESC LIMIT 1').get(session.id, requestId);
      if (prevUserRow) {
        userItem = rowToItem(prevUserRow);
        const answerRow = db.prepare("SELECT * FROM ai_messages WHERE session_id = ? AND seq > ? AND role = 'assistant' ORDER BY seq ASC LIMIT 1").get(session.id, userItem.seq);
        if (answerRow && (answerRow.kind === 'message' || answerRow.kind === 'error')) {
          const stored = storedResult(session.id, userItem, rowToItem(answerRow));
          if (stored.ok) emit({ type: 'start', sessionId: session.id, userMessage: publicItem(userItem), reused: true });
          return stored;
        }
        // 有 user 事件但没有回答：复用该事件继续，不重复写
      }
    }

    const surfBefore = surface(session.id);
    const refsInfo = resolveRefs({
      projectId: proj.id,
      question,
      files: opts.files,
      structureIds: opts.structure || opts.structureIds,
      cards: opts.cards,
      surfaceItems: surfBefore.items,
    });
    const refs = refsInfo.refs;
    if (!userItem) {
      userItem = writeUserEvent(session.id, {
        content: question, refs, requestId,
        meta: { inherited: !!refsInfo.inherited, dropped: refsInfo.dropped },
      });
    }
    emit({
      type: 'start', sessionId: session.id, userMessage: publicItem(userItem),
      refs, inherited: !!refsInfo.inherited, droppedRefs: refsInfo.dropped,
    });

    let evidence = buildEvidence(proj.id, refs, question);
    let ctx = build({
      sessionId: session.id, projectId: proj.id, question, refs, model,
      surface: surface(session.id), evidence, currentSeq: userItem.seq,
    });
    let compacted = false;
    let retryCount = 0;
    let compactInfo = null;

    // 超压力线：压缩最近 6 轮之前的表面范围
    if (ctx.accounting.surfaceTokens > ctx.accounting.pressureThreshold) {
      const c = await compactSurface(session.id, proj.id, model, { currentSeq: userItem.seq, trigger: 'pressure' });
      if (c.compacted) {
        compacted = true;
        compactInfo = c;
        emit({ type: 'compact', trigger: 'pressure', from: c.from, to: c.to, summary: c.summary, method: c.method });
        ctx = build({
          sessionId: session.id, projectId: proj.id, question, refs, model,
          surface: surface(session.id), evidence, currentSeq: userItem.seq,
          compacted: true,
        });
      }
    }

    let result = null;
    let failure = null;
    if (qa && typeof qa.modelConfigured === 'function' && !qa.modelConfigured()) {
      result = { ok: true, answer: '还没有接入模型 API：请先在「设置 → 模型与 Key」里配置模型 Key，然后重新提问。', citations: [], trace: [], mode: '未接入 API', primaryRef: null };
      emit({ type: 'delta', text: result.answer });
    }
    try {
      if (!result) result = await callModel(question, ctx, model, refs, emit);
    } catch (e0) {
      if (result) { /* 未接 API：直接返回提示，不做模型兜底 */ }
      let err = normalizeModelError(e0);
      if (!err.contextOverflow) {
        // 模型不可用（Key 失效/429/5xx 等）：有证据就走离线证据回答，不把错误抛给用户
        const hasEvidence = !!(evidence && ((evidence.nodes && evidence.nodes.length) || (evidence.fileRefs && evidence.fileRefs.length) || (evidence.excerpts && evidence.excerpts.length)));
        if (hasEvidence || (refs && refs.length)) {
          result = offlineFallback(question, ctx, evidence, refs, '模型不可用，已转离线证据回答');
        } else {
          failure = err;
        }
      } else {
        // 上下文溢出：流式先发 reset，压缩一次、重建、重试一次；第二次仍溢出转离线回答
        const c = await compactSurface(session.id, proj.id, model, { currentSeq: userItem.seq, trigger: 'overflow' });
        if (c.compacted) {
          compacted = true;
          compactInfo = c;
          retryCount = 1;
          emit({ type: 'reset', reason: 'contextOverflow', from: c.from, to: c.to });
          emit({ type: 'compact', trigger: 'overflow', from: c.from, to: c.to, summary: c.summary, method: c.method });
          ctx = build({
            sessionId: session.id, projectId: proj.id, question, refs, model,
            surface: surface(session.id), evidence, currentSeq: userItem.seq,
            compacted: true, retryCount: 1,
          });
          try {
            result = await callModel(question, ctx, model, refs, emit);
          } catch (e2) {
            const err2 = normalizeModelError(e2);
            if (err2.contextOverflow) {
              result = offlineFallback(question, ctx, evidence, refs, '上下文超限，已转离线回答');
            } else {
              failure = err2;
            }
          }
        } else {
          result = offlineFallback(question, ctx, evidence, refs, '上下文超限，已转离线回答');
        }
      }
    }

    if (!result) {
      const err = failure || modelError('模型调用失败', 502, 'model_error', false);
      const accounting = Object.assign({}, ctx.accounting, { compacted, retryCount });
      const errItem = writeErrorEvent(session.id, err, { requestId, accounting });
      return {
        ok: false, status: toInt(err.status, 502) || 502, code: err.code || 'model_error',
        error: err.message, sessionId: session.id,
        userMessage: publicItem(userItem), errorMessage: publicItem(errItem),
        accounting, compacted, retryCount,
      };
    }

    const citations = Array.isArray(result.citations) ? result.citations : [];
    const primaryRef = resolvePrimaryRef(proj.id, result, refs);
    const accounting = Object.assign({}, ctx.accounting, { compacted, retryCount });
    const answerResult = {
      answer: String(result.answer || ''),
      citations, trace: result.trace || [],
      mode: result.mode || '', primaryRef,
    };
    const assistantItem = writeAssistantEvent(session.id, answerResult, {
      accounting, compacted, retryCount, requestId, refs,
    });
    emit({ type: 'final', steps: (answerResult.trace || []).length });
    return {
      ok: true, sessionId: session.id,
      userMessage: publicItem(userItem), assistantMessage: publicItem(assistantItem),
      answer: answerResult.answer, citations, primaryRef, mode: answerResult.mode,
      trace: answerResult.trace, accounting, compacted, retryCount,
      compactInfo: compactInfo ? { from: compactInfo.from, to: compactInfo.to, method: compactInfo.method } : null,
    };
  }

  /* ---------------- history ---------------- */
  function historyAccounting(items, model) {
    const contextWindow = modelContextWindow(model);
    const budget = Math.min(HARD_CAP, Math.floor(contextWindow * 0.75));
    const pressureThreshold = Math.min(PRESSURE_CAP, Math.floor(contextWindow * 0.60));
    const counted = (items || []).filter((it) => it.kind === 'message' || it.kind === 'summary');
    let estimated = 0;
    counted.forEach((it) => { estimated += 4 + estimateTokens(it.content); });
    const summaries = counted.filter((it) => it.kind === 'summary').length;
    return {
      estimatedTokens: estimated,
      budget,
      pressureThreshold,
      truncated: false,
      truncations: 0,
      visibleMessages: (items || []).length,
      includedMessages: counted.length,
      omittedMessages: Math.max(0, (items || []).length - counted.length),
      evidenceFiles: 0,
      evidenceTruncated: false,
      compacted: summaries > 0,
      retryCount: 0,
    };
  }

  function history(opts) {
    opts = opts || {};
    const user = normalizeUser(opts.user);
    if (!user) return { error: '未登录', status: 401 };
    const proj = findProject(opts.project);
    if (!proj) return { error: '项目不存在', status: 404 };
    const session = ensureSession(proj.id, user.id);
    const surf = surface(session.id);
    const items = displaySort(surf.items).map(publicItem);
    return {
      sessionId: session.id,
      projectId: proj.id,
      items,
      accounting: historyAccounting(surf.items, opts.model),
    };
  }

  /* ---------------- compact（手动） ---------------- */
  async function compact(opts) {
    opts = opts || {};
    const user = normalizeUser(opts.user);
    if (!user) return { ok: false, status: 401, error: '未登录' };
    const proj = findProject(opts.project);
    if (!proj) return { ok: false, status: 404, error: '项目不存在' };
    const model = opts.model != null ? String(opts.model) : '';
    const session = ensureSession(proj.id, user.id);
    return enqueue(session.id, async () => {
      const c = await compactSurface(session.id, proj.id, model, { trigger: 'manual' });
      const surf = surface(session.id);
      const items = displaySort(surf.items).map(publicItem);
      const accounting = Object.assign(historyAccounting(surf.items, model), { compacted: !!c.compacted });
      if (!c.compacted) {
        return { ok: true, compacted: false, reason: c.reason || '没有可压缩的早期对话', sessionId: session.id, items, accounting };
      }
      return {
        ok: true, compacted: true, sessionId: session.id,
        from: c.from, to: c.to, summary: c.summary, summaryId: c.summaryId, method: c.method,
        items, accounting,
      };
    });
  }

  return {
    ask,
    history,
    compact,
    build,
    estimateTokens,
    surface,
    // 供测试/运维排查
    _internal: { findProject, ensureSession, findCompactRange, deterministicSummary, modelContextWindow },
  };
}

module.exports = { create, estimateTokens };
