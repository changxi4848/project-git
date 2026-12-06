'use strict';
/* 项目共知 · 知识问答 Agent Harness
   三层：工具层（5 个）→ Agent 循环（模型 or 本地兜底）→ 带引用的答案
   模型：OpenAI 兼容接口；没有 key 时自动切到本地确定性规划器（离线可跑、可评估）
*/
const fs = require('fs');
const path = require('path');

let store = null;
let engine = null;

function init(s, e) { store = s; engine = e; }

/* 服务端 AI 特化工具（文件/卡片/落位）注入 */
let aiTools = null;
function setAiTools(t) { aiTools = t; }
function resolveProject(v) {
  const key = String(v || '').trim();
  if (!key) return null;
  const st = store.get();
  const hit = (st.projects || []).find((p) => p.id === key || p.name === key)
    || (st.projects || []).find((p) => p.name && p.name.indexOf(key) >= 0);
  return hit ? hit.id : null;
}

/* 资源层注入（主进程在启动时调用） */
let resRepo = null;
function setResourceRepo(r) { resRepo = r; }
module.exports._repo = () => resRepo;

/* ================= 配置 ================= */
/* OpenCode 专用：聊天基址与会话头 */
const OCR_BASE = 'https://opencode.ai/inference/openai/v1';
const OCR_SESSION = require('crypto').randomUUID();

function isOpenCode(base) { return /opencode\.ai/i.test(String(base || '')); }
function isLocalBase(base) { return /localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|:11434|ollama/i.test(String(base || '')); }
function modelConfigured() { try { return modelEnabled(config()); } catch (e) { return false; } }
function modelEnabled(cfg) { return !!(cfg && (cfg.apiKey || isLocalBase(cfg.baseURL))); }
function authHeaders(cfg) {
  const h = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) h.Authorization = 'Bearer ' + cfg.apiKey;
  return h;
}

function normModel(m) {
  if (m == null) return null;
  if (typeof m === 'string') {
    const id = m.trim();
    return id ? { id, name: id, vision: false, text: true, context: null } : null;
  }
  const id = String(m.id || m.name || '').trim();
  if (!id) return null;
  return {
    id,
    name: String(m.name || id),
    vision: !!m.vision,
    text: m.text !== false,
    context: Number(m.context) > 0 ? Number(m.context) : null,
  };
}
function config() {
  const file = path.join(store.dataDir(), 'qa_config.json');
  let c = {};
  try { if (fs.existsSync(file)) c = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {}
  return {
    baseURL: process.env.PG_QA_BASE_URL || c.baseURL || 'https://api.deepseek.com/v1',
    apiKey: process.env.PG_QA_API_KEY || c.apiKey || '',
    model: process.env.PG_QA_MODEL || c.model || 'deepseek-chat',
    vendor: c.vendor || '',
    models: (Array.isArray(c.models) ? c.models : []).map(normModel).filter(Boolean),
    timeoutMs: c.timeoutMs || 45000,
  };
}

/* 保存模型配置（写 data/qa_config.json，apiKey 留空表示不修改） */
function saveConfig(patch) {
  const file = path.join(store.dataDir(), 'qa_config.json');
  let raw = {};
  try { if (fs.existsSync(file)) raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { raw = {}; }
  patch = patch || {};
  if (typeof patch.baseURL === 'string' && patch.baseURL.trim()) raw.baseURL = patch.baseURL.trim();
  if (typeof patch.model === 'string' && patch.model.trim()) raw.model = patch.model.trim();
  if (typeof patch.vendor === 'string') raw.vendor = patch.vendor.trim();
  if (Array.isArray(patch.models)) raw.models = patch.models.map(normModel).filter(Boolean).slice(0, 200);
  if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) raw.apiKey = patch.apiKey.trim();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { if (fs.existsSync(file)) fs.writeFileSync(file + '.bak', fs.readFileSync(file)); } catch (e) {}
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  return configForUi();
}
function getConfig() { return config(); }

/* ================= 工具层 ================= */
const TOOLS = [
  {
    name: 'list_projects',
    description: '列出所有项目及其条目数。跨项目问题先用它定位。',
    parameters: { type: 'object', properties: {}, required: [] },
    run() {
      const st = store.get();
      return st.projects.map((p) => ({
        id: p.id, name: p.name,
        count: st.nodes.filter((n) => n.project === p.id && n.status !== 'deleted').length,
      })).filter((p) => p.count > 0);
    },
  },
  {
    name: 'search',
    description: '全文检索条目，返回标题、类型、状态、时间、出处。可限定项目。',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '关键词，中文即可' },
        project: { type: 'string', description: '项目 id，可选' },
        limit: { type: 'number' },
      },
      required: ['q'],
    },
    run({ q, project, limit = 8 }) {
      const st = store.get();
      let hits = engine.search(q, st, limit * 3);
      if (project) hits = hits.filter((h) => h.project === project);
      return hits.slice(0, limit).map((h) => {
        const n = store.nodeById(h.id) || {};
        return {
          id: h.id, title: h.title, type: h.type, status: h.status || 'active',
          date: h.content_at, project: h.project,
          why: (n.extra && n.extra['理由']) || null,
          has_source: !!(n.source && n.source.file),
        };
      });
    },
  },
  {
    name: 'get_node',
    description: '取单条完整信息：状态、上下游、字段、出处（含字符区间）。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
    run({ id }) {
      const n = store.nodeById(id);
      if (!n) return { error: 'not found: ' + id };
      const st = store.get();
      const parents = (n.parents && n.parents.length) ? n.parents : (n.parent ? [n.parent] : []);
      const kids = st.nodes.filter((x) => (x.parent === id || (x.parents || []).includes(id)) && x.status !== 'deleted');
      return {
        id: n.id, title: n.title, type: n.type, status: n.status || 'active',
        date: n.content_at, project: n.project,
        summary: n.summary || '', extra: n.extra || {},
        prev: parents.map((p) => { const x = store.nodeById(p); return x ? { id: x.id, title: x.title, status: x.status } : null; }).filter(Boolean),
        next: kids.map((x) => ({ id: x.id, title: x.title, status: x.status })),
        source: n.source ? {
          file: n.source.file,
          path: n.source.path || ('data/files/' + n.source.file),
          locator: n.source.locator || null,
          excerpt: n.source.excerpt || '',
        } : null,
      };
    },
  },
  {
    name: 'get_timeline',
    description: '取某项目的主线顺序与所有分支（含终止、合并），用于回答“后来怎么样了”。',
    parameters: {
      type: 'object',
      properties: { project: { type: 'string' } },
      required: ['project'],
    },
    run({ project }) {
      const st = store.get();
      const ns = st.nodes.filter((n) => n.project === project && n.status !== 'deleted');
      const byId = new Map(ns.map((n) => [n.id, n]));
      const main = ns.filter((n) => (n.branch || 'main') === 'main')
        .sort((a, b) => engine.toMs(a.content_at) - engine.toMs(b.content_at));
      const branches = {};
      ns.forEach((n) => {
        const b = n.branch || 'main';
        if (b === 'main') return;
        (branches[b] = branches[b] || []).push({ id: n.id, title: n.title, date: n.content_at, status: n.status });
      });
      return {
        project,
        main: main.map((n) => ({ id: n.id, title: n.title, date: n.content_at, status: n.status || 'active' })),
        branches,
      };
    },
  },
  {
    name: 'list_resources',
    description: '列出项目的资源文件：文件名、大小、被引用次数、是否孤儿（无人引用）。问「这个项目有哪些文件/有没有漏掉的文件」时用它。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 id，省略则全部项目' },
        onlyOrphan: { type: 'boolean', description: '只看没有被引用的文件' },
      },
      required: [],
    },
    run(args) {
      // 读当前文件表（已删除的文件不会出现），而不是旧的资源表
      if (aiTools) {
        const pid = args && args.project ? resolveProject(args.project) : null;
        const t = aiTools.FILES.tree(aiTools.db, pid);
        const out = [];
        const rec = (node) => {
          (node.children || []).forEach((c) => {
            if (c.type === 'file') {
              let refs = 0;
              try {
                refs = aiTools.FILES.refCount(aiTools.db, c.id);
              } catch (e) {}
              if ((args && args.onlyOrphan) && refs > 0) return;
              out.push({ name: c.name, path: c.path, kind: c.kind || 'file', sizeKb: Math.max(1, Math.round((c.size || 0) / 1024)), refs });
            } else rec(c);
          });
        };
        rec(t);
        return { total: out.length, items: out.slice(0, 100) };
      }
      const repo = module.exports._repo && module.exports._repo();
      if (!repo) return { error: '资源层未初始化' };
      const pid = (args && args.projectId) || null;
      const cov = repo.coverage(pid);
      const items = repo.list(pid).map((x) => ({
        name: x.name,
        sizeKb: Math.max(1, Math.round((x.size || 0) / 1024)),
        refs: repo.refsOf({ resourceId: x.id }).length,
        revisions: (x.revisions || []).length,
        sha256: x.sha256 ? x.sha256.slice(0, 12) : null,
      })).filter((x) => (args && args.onlyOrphan ? x.refs === 0 : true));
      return { coverage: { total: cov.total, used: cov.used, orphan: cov.orphan, ratio: cov.ratio }, items };
    },
  },

  {
    name: 'get_citations',
    description: '取某条目的原文出处：文件、定位方式、区间、摘录。回答必须基于它。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
    run({ id }) {
      const n = store.nodeById(id);
      if (!n || !n.source) return { error: 'no source for ' + id };
      const loc = n.source.locator || {};
      return {
        id: n.id, title: n.title,
        file: n.source.file,
        path: n.source.path || ('data/files/' + n.source.file),
        kind: loc.kind || 'text',
        page: loc.page || null,
        start: loc.start ?? null,
        end: loc.end ?? null,
        excerpt: n.source.excerpt || '',
      };
    },
  },

  /* ---------- 文件与卡片操作（服务端特化工具，避免 AI 现想） ---------- */
  {
    name: 'project_overview',
    description: '仓库总览：文件数/卡片数/引用数/目录、最近卡片、未关联文件的文件（重要：大项目先看总览）。',
    parameters: {
      type: 'object',
      properties: { project: { type: 'string', description: '仓库 id 或名称' } },
      required: ['project'],
    },
    run({ project }) {
      if (!aiTools) return { error: '工具层未初始化' };
      const pid = resolveProject(project);
      if (!pid) return { error: '找不到仓库：' + project };
      return aiTools.AI.overview(aiTools, pid);
    },
  },
  {
    name: 'list_files',
    description: '按目录分页列出文件（含 id/路径/大小）。大项目一次只看一页，默认 50 条；需要细节再用 read_file。',
    parameters: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        path: { type: 'string', description: '目录路径，可选；不填为全仓库' },
        limit: { type: 'number' },
        offset: { type: 'number' },
      },
      required: ['project'],
    },
    run({ project, path, limit, offset }) {
      if (!aiTools) return { error: '工具层未初始化' };
      const pid = resolveProject(project);
      if (!pid) return { error: '找不到仓库：' + project };
      return aiTools.AI.listFiles(aiTools, { projectId: pid, path, limit, offset });
    },
  },
  {
    name: 'read_file',
    description: '读文件文本，分页返回（默认 2 万字符）。二进制文件返回元数据与提示。禁止一次性读超大文件。',
    parameters: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: '文件 id，优先使用' },
        project: { type: 'string' },
        path: { type: 'string' },
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
      required: [],
    },
    run({ fileId, project, path, offset, limit }) {
      if (!aiTools) return { error: '工具层未初始化' };
      const pid = project ? resolveProject(project) : null;
      if (!fileId && (!pid || !path)) return { error: '需要 fileId，或 project + path' };
      return aiTools.AI.readFileText(aiTools, { fileId, projectId: pid, path, offset, limit });
    },
  },
  {
    name: 'move_file',
    description: '把文件移动到指定目录（或改名）。参数二选一：fileId，或 project + path。目标写完整新路径（含文件名）。',
    parameters: {
      type: 'object',
      properties: {
        fileId: { type: 'string' },
        project: { type: 'string' },
        path: { type: 'string', description: '原路径（project 必填）' },
        to: { type: 'string', description: '目标完整路径，如 03-媒介/方案.md' },
      },
      required: ['to'],
    },
    run({ fileId, project, path, to }) {
      if (!aiTools) return { error: '工具层未初始化' };
      let f = fileId ? aiTools.FILES.getFile(aiTools.db, fileId) : null;
      if (!f && project && path) {
        const pid = resolveProject(project);
        if (!pid) return { error: '找不到仓库：' + project };
        f = aiTools.db.prepare('SELECT * FROM files WHERE project_id = ? AND path = ? AND deleted_at IS NULL').get(pid, String(path));
      }
      if (!f) return { error: '文件不存在' };
      const r = aiTools.FILES.moveFile(aiTools.db, f.id, String(to), aiTools.user || null);
      if (r && r.error) return r;
      try {
        if (aiTools.DB && aiTools.DB.writeAudit) aiTools.DB.writeAudit(aiTools.db, { user: aiTools.user || null, action: 'ai.move_file', projectId: f.project, after: { from: f.path, to: String(to) } });
      } catch (e) {}
      return { ok: true, id: f.id, from: f.path, to: String(to) };
    },
  },
  {
    name: 'create_folder',
    description: '在项目里新建文件夹。',
    parameters: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        path: { type: 'string', description: '文件夹路径，如 03-媒介/素材' },
      },
      required: ['project', 'path'],
    },
    run({ project, path }) {
      if (!aiTools) return { error: '工具层未初始化' };
      const pid = resolveProject(project);
      if (!pid) return { error: '找不到仓库：' + project };
      const r = aiTools.FILES.createFolder(aiTools.db, pid, String(path), aiTools.user || null);
      if (r && r.error) return r;
      try {
        if (aiTools.DB && aiTools.DB.writeAudit) aiTools.DB.writeAudit(aiTools.db, { user: aiTools.user || null, action: 'ai.create_folder', projectId: pid, after: { path: String(path) } });
      } catch (e) {}
      return { ok: true, path: String(path) };
    },
  },
  {
    name: 'delete_file',
    description: '把文件移入回收站（软删除，可恢复）。',
    parameters: {
      type: 'object',
      properties: { fileId: { type: 'string' } },
      required: ['fileId'],
    },
    run({ fileId }) {
      if (!aiTools) return { error: '工具层未初始化' };
      const before = aiTools.FILES.getFile(aiTools.db, String(fileId));
      const r = aiTools.FILES.softDelete(aiTools.db, String(fileId), aiTools.user || null, null);
      if (r && r.error) return r;
      try {
        if (aiTools.DB && aiTools.DB.writeAudit && before) aiTools.DB.writeAudit(aiTools.db, { user: aiTools.user || null, action: 'ai.delete_file', projectId: before.project, after: { path: before.path } });
      } catch (e) {}
      return { ok: true };
    },
  },
  {
    name: 'create_card',
    description: '按模板创建卡片（decision/plan/retro/doc/data/code/output 各有预设字段），可同时挂文件。所有卡片都必须能对应到文件或明确说明来源。',
    parameters: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        title: { type: 'string' },
        type: { type: 'string', enum: ['decision', 'plan', 'retro', 'doc', 'data', 'code', 'output'] },
        summary: { type: 'string' },
        date: { type: 'string', description: 'YYYY-MM-DD，默认今天' },
        parent: { type: 'string', description: '父卡片 id，可选（用于形成树枝）' },
        files: { type: 'array', items: { type: 'string' }, description: '要挂到此卡片的文件路径或 fileId 列表' },
      },
      required: ['project', 'title', 'type'],
    },
    run({ project, title, type, summary, date, parent, files }) {
      if (!aiTools) return { error: '工具层未初始化' };
      const pid = resolveProject(project);
      if (!pid) return { error: '找不到仓库：' + project };
      const r = aiTools.AI.createCard(aiTools, { project: pid, title, type, summary, date, parent });
      if (r.error) return r;
      const attached = [];
      (files || []).forEach((f) => {
        const a = aiTools.AI.attachFileToCard(aiTools, {
          nodeId: r.node.id, path: String(f).startsWith('f_') ? null : f, fileId: String(f).startsWith('f_') ? f : null,
        });
        attached.push(a.error ? { target: f, error: a.error } : { target: f, ok: true, path: a.path });
      });
      return { ok: true, card: { id: r.node.id, title: r.node.title, type: r.node.type }, attached };
    },
  },
  {
    name: 'attach_file',
    description: '把已有文件挂到已有卡片上（会创建资源与引用，卡片 source 自动补文件出处）。',
    parameters: {
      type: 'object',
      properties: {
        nodeId: { type: 'string' },
        path: { type: 'string' },
        fileId: { type: 'string' },
      },
      required: ['nodeId'],
    },
    run({ nodeId, path, fileId }) {
      if (!aiTools) return { error: '工具层未初始化' };
      if (!path && !fileId) return { error: '需要 path 或 fileId' };
      return aiTools.AI.attachFileToCard(aiTools, { nodeId, path, fileId });
    },
  },
  {
    name: 'list_unlinked_files',
    description: '列出还没有任何卡片关联的文件（用于维护“每个文件都能通过卡片找到”的约束）。',
    parameters: {
      type: 'object',
      properties: { project: { type: 'string' } },
      required: ['project'],
    },
    run({ project }) {
      if (!aiTools) return { error: '工具层未初始化' };
      const pid = resolveProject(project);
      if (!pid) return { error: '找不到仓库：' + project };
      const items = aiTools.AI.unlinkedFiles(aiTools, pid);
      return { total: items.length, items: items.slice(0, 50) };
    },
  },
  {
    name: 'file_to_card',
    description: '一步完成“文件→落位→建卡→挂接”：自动按类型把文件放进对应目录，建一张卡并关联。用于整理收件箱或补建卡片。',
    parameters: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        fileId: { type: 'string' },
        path: { type: 'string' },
        title: { type: 'string' },
        summary: { type: 'string' },
        parent: { type: 'string' },
      },
      required: ['project'],
    },
    run({ project, fileId, path, title, summary, parent }) {
      if (!aiTools) return { error: '工具层未初始化' };
      const pid = resolveProject(project);
      if (!pid) return { error: '找不到仓库：' + project };
      if (!fileId && !path) return { error: '需要 fileId 或 path' };
      return aiTools.AI.ensureCardForFile(aiTools, {
        projectId: pid, fileId, path, title, summary, parent,
      });
    },
  },

];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));
function runTool(name, args) {
  const t = TOOL_MAP.get(name);
  if (!t) return { error: 'unknown tool: ' + name };
  try { return t.run(args || {}); } catch (e) { return { error: String(e.message || e) }; }
}

/* ================= 应用说明（自然语言，供模型理解整个产品） ================= */
const APP_GUIDE = [
  '「项目共知 团队版」是一个给团队用的项目知识库：每个项目有一棵"卡片树"（按时间顺序记录决策、方案、产出、复盘），',
  '文件夹里放项目的所有文件（资料、纪要、数据、代码、产出、聊天附件），每份文件都能通过卡片找到；',
  '卡片之间只有存在明确前后关系时才连线，同一次会议/同一批材料会合成一张卡片；',
  '应用里还有：文件页（上传/移动/版本历史/批量处理）、消息（成员之间聊天、发文件和图片）、成员管理（管理员审核注册、设角色）、',
  '设置（模型与 Key、存储与备份、公开访问、账号信息标签）、AI 问答（用自然语言问项目里的内容），',
  '以及给本地 agent 用的 skill（把任务产出上传到项目、拉取资料）。',
  '文件夹有固定约定：00_收件箱（待整理）、10_资料、20_纪要、30_产出、40_代码、50_数据、90_归档。',
].join('');

/* ================= 系统提示 ================= */
const SYSTEM = `你是「项目共知」的问答助手，服务一个同时推进多个项目的团队。

关于这个应用（可以直接用来回答"介绍一下这个应用"之类的问题）：
${APP_GUIDE}

表达规则（非常重要）：
- 回答里**绝对不能出现工具名、函数名、接口名**（例如 list_projects、project_overview、list_resources、search、read_file 等）。这些是内部操作，用户看不到也听不懂。
- 用自然语言说明"在哪个项目、哪个文件夹、哪份文件、哪张卡片"。例如说"在「TourBox 蓝牙化」项目的「10_资料」文件夹里，有《评审会纪要.md》"，不要说"list_files 返回…"。
- 没找到时直接说"这个项目里暂时没有…"，不要解释调用了什么、也不要罗列失败的工具名。
- 引用只写"文件/卡片名字 + 位置（第几段/第几页/第几字）"，不要写工具返回。
- 回答简洁：先结论，再依据，≤200 字；可以自己多步思考，但最终只输出给用户看的话。
- 工具使用注意：读文件默认按 2 万字符分页返回，超长文件分页读，不要一次索要整库内容。
规则：
1. 只用工具返回的事实作答，不要编造。工具没给的信息，就说“资料里没有”。
2. 注意条目的 status：active（有效）/ superseded（被取代）/ abandoned（已放弃）。
   回答“为什么”时，要说清是哪一条、什么状态、依据是什么。
3. 如果用户问的是“后来怎么样了”，用 get_timeline 说明主线与分支（含终止）。
4. 每个结论都要带引用：文件名 + 定位（第几字/第几页）。没有出处的结论要标注“无原文”。
5. 回答用中文，先给结论，再给依据，最后列出引用清单。不超过 300 字。
6. 涉及文件整理/建卡/挂文件时，必须调用专用工具，不要凭空描述方案：
   - 先 project_overview 看规模，再 list_files 分页浏览；大项目禁止一次性读全部文件。
   - 读文件用 read_file 分页（默认 2 万字符），二进制文件只报元数据，不要猜测内容。
   - 建卡用 create_card（按 decision/plan/retro/doc/data/code/output 模板），并用 files 参数挂上来源文件。
   - 已有文件补关联用 attach_file / file_to_card；整理收件箱用 file_to_card 批量处理。
7. 每个文件都必须能通过某张卡片找到：发现 list_unlinked_files 有未关联文件时，先建卡挂接再回答。
8. 形成树枝：批次/主题卡作为 parent，具体文件卡挂在其下（create_card 的 parent 参数），不要把文件卡孤立成一片。`;

/* 服务端上下文层复用同一份系统提示 */
function systemPrompt() { return SYSTEM; }

/* ================= 模型调用（OpenAI 兼容） ================= */
/* 结构化模型错误：{status, code, contextOverflow}，供上层决定压缩重试 / 离线兜底 */
function isContextOverflow(status, text) {
  const t = String(text || '');
  if (Number(status) === 413) return true;
  if (Number(status) === 400 && /(context_length|context length|maximum context|max.*tokens|too many tokens|token limit|context window|prompt is too long)/i.test(t)) return true;
  return false;
}
function structError(message, status, code, contextOverflow) {
  const e = new Error(String(message || '模型调用失败'));
  e.status = status == null ? 502 : status;
  e.code = code || ('http_' + (e.status || 0));
  e.contextOverflow = !!contextOverflow;
  return e;
}
function httpError(status, text) {
  const raw = String(text == null ? '' : text);
  let code = 'http_' + status;
  let msg = 'HTTP ' + status + ' ' + raw.slice(0, 300);
  try {
    const j = JSON.parse(raw);
    const er = (j && (j.error || j)) || {};
    if (er && er.code) code = String(er.code);
    if (er && er.message) msg = 'HTTP ' + status + ' ' + String(er.message);
  } catch (e) {}
  return structError(msg, status, code, isContextOverflow(status, raw));
}
function normalizeModelError(e) {
  if (!e) return structError('模型调用失败', 502, 'model_error', false);
  if (e.status != null || e.code) return structError(e.message, e.status, e.code, e.contextOverflow);
  const msg = String(e.message || e);
  const network = /fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|network|timeout|aborted|terminated/i.test(msg);
  return structError(msg, network ? 0 : 502, network ? 'network' : 'model_error', false);
}

async function chatStream(cfg, messages, tools, onDelta) {
  const body = { model: cfg.model, messages, temperature: 0.2, stream: true };
  if (tools && tools.length && !cfg.noTools) {
    body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    body.tool_choice = 'auto';
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(cfg.timeoutMs || 45000, 120000));
  try {
    const r = await fetch(cfg.baseURL.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers: Object.assign(authHeaders(cfg),
        isOpenCode(cfg.baseURL) ? { 'x-opencode-session': OCR_SESSION } : {}),
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!r.ok) throw httpError(r.status, await r.text());

    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '', content = '';
    const calls = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let j;
        try { j = JSON.parse(payload); } catch (e) { continue; }
        const d = j.choices && j.choices[0] && j.choices[0].delta;
        if (!d) continue;
        if (d.content) {
          content += d.content;
          if (onDelta) { try { onDelta(d.content); } catch (e) {} }
        }
        if (d.tool_calls) {
          d.tool_calls.forEach((tc) => {
            const idx = tc.index || 0;
            if (!calls[idx]) calls[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } };
            if (tc.id) calls[idx].id = tc.id;
            if (tc.function) {
              if (tc.function.name) calls[idx].function.name += tc.function.name;
              if (tc.function.arguments) calls[idx].function.arguments += tc.function.arguments;
            }
          });
        }
      }
    }
    return { choices: [{ message: { role: 'assistant', content, tool_calls: calls.filter(Boolean).length ? calls.filter(Boolean) : undefined } }] };
  } finally { clearTimeout(timer); }
}
async function chat(cfg, messages, tools) {
  const body = { model: cfg.model, messages, temperature: 0.2 };
  if (tools && tools.length && !cfg.noTools) {
    body.tools = tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    body.tool_choice = 'auto';
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs || 45000);
  try {
    const r = await fetch(cfg.baseURL.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers: Object.assign(authHeaders(cfg), isOpenCode(cfg.baseURL) ? { 'x-opencode-session': OCR_SESSION } : {}),
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!r.ok) throw httpError(r.status, await r.text());
    return await r.json();
  } finally { clearTimeout(timer); }
}

/* ================= Agent 循环（有模型） ================= */
/* 只消费 opts.messages：系统提示、证据、旧摘要、最近 6 轮、当前问题都由服务端上下文层拼好。
   不再在这里拼 evidence/cards/history，也不再 push 当前问题。无 messages 的旧调用按单问处理。 */
async function askWithModel(cfg, question, onEvent, opts) {
  opts = opts || {};
  const messages = (Array.isArray(opts.messages) && opts.messages.length)
    ? opts.messages.map((m) => ({ role: m.role, content: String(m.content == null ? '' : m.content) }))
    : [{ role: 'system', content: SYSTEM }, { role: 'user', content: String(question || '') }];
  const fit = typeof opts.fitMessages === 'function' ? opts.fitMessages : null;
  const payload = () => (fit ? fit(messages) : messages);
  const used = [];
  const citations = [];
  const finalize = (answer, modeSuffix) => {
    const list = dedupeCitations(citations);
    return {
      answer: String(answer || ''),
      citations: list,
      trace: used,
      mode: 'model:' + cfg.model + (modeSuffix || ''),
      primaryRef: primaryRefFromCitations(list),
    };
  };
  for (let step = 0; step < 12; step++) {
    const res = await chatStream(cfg, payload(), TOOLS, function (delta) {
      if (onEvent) { try { onEvent({ type: 'delta', text: delta }); } catch (e) {} }
    });
    const msg = res.choices && res.choices[0] && res.choices[0].message;
    if (!msg) throw structError('模型返回为空', 502, 'empty_response', false);
    messages.push(msg);
    const calls = msg.tool_calls || [];
    if (!calls.length) {
      if (onEvent) { try { onEvent({ type: 'final', steps: used.length }); } catch (e) {} }
      return finalize(msg.content || '');
    }
    for (const c of calls) {
      const name = c.function && c.function.name;
      let args = {};
      try { args = JSON.parse((c.function && c.function.arguments) || '{}'); } catch (e) {}
      const t0 = Date.now();
      const out = runTool(name, args);
      used.push({ tool: name, args: args });
      if (onEvent) { try { onEvent({ type: 'tool', tool: name, args: args, ms: Date.now() - t0, step: step + 1 }); } catch (e) {} }
      if (name === 'get_citations' && out && !out.error) citations.push(out);
      messages.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(out).slice(0, 2000) });
    }
  }
  // 到上限还没答：最后一次禁用工具，让它用已有证据总结
  messages.push({
    role: 'user',
    content: '不要再调用工具。请只用上面已经拿到的信息，按「结论 / 依据 / 引用」三段回答；信息不足就直接说缺什么。',
  });
  const fin = await chat(Object.assign({}, cfg, { noTools: true }), payload(), []);
  const fm = fin.choices && fin.choices[0] && fin.choices[0].message;
  if (!fm || !fm.content) throw structError('模型没有给出结论', 502, 'empty_answer', false);
  return finalize(fm.content, '（工具轮数用尽后收敛）');
}

/* ================= 引用归一化 / 去重 ================= */
function citationLocator(c) {
  if (c.locator) return c.locator;
  if (c.page != null) return { kind: 'pdf', page: c.page };
  if (c.start != null) return { kind: 'text', start: c.start, end: c.end };
  return { kind: 'whole' };
}
function normalizeCitation(c) {
  if (!c) return null;
  const p = String(c.path || c.file || '');
  const locator = citationLocator(c);
  return {
    kind: 'file',
    id: c.id || null,
    fileId: c.fileId || null,
    title: c.title || '',
    file: p,
    path: p,
    name: c.name || (p ? p.split('/').pop() : ''),
    locator: locator,
    page: locator.page != null ? locator.page : null,
    start: locator.start != null ? locator.start : null,
    end: locator.end != null ? locator.end : null,
    excerpt: String(c.excerpt || ''),
  };
}
/* 按 kind + id + path + locator 去重 */
function dedupeCitations(list) {
  const seen = new Set();
  const out = [];
  (Array.isArray(list) ? list : []).forEach((raw) => {
    const c = normalizeCitation(raw);
    if (!c) return;
    const key = [c.kind, c.id || '', c.path, JSON.stringify(c.locator)].join('|');
    if (seen.has(key)) return;
    seen.add(key);
    out.push(c);
  });
  return out;
}
function primaryRefFromCitations(list) {
  for (const c of list || []) {
    if (!c) continue;
    if (c.fileId || c.id || c.path) {
      return { kind: 'file', id: c.id || c.fileId || null, fileId: c.fileId || null, path: c.path || '', name: c.name || '' };
    }
  }
  return null;
}

/* ================= 本地兜底规划器（离线可跑） ================= */
function pickProject(st, q) {
  const scored = st.projects.map((p) => {
    const ns = st.nodes.filter((n) => n.project === p.id);
    let s = 0;
    if (q.includes(p.name)) s += 10;
    p.name.split(/[·\s]+/).forEach((w) => { if (w && q.includes(w)) s += 4; });
    ns.forEach((n) => {
      if (q.includes(n.title.slice(0, 4))) s += 2;
    });
    return { id: p.id, name: p.name, s, count: ns.length };
  }).filter((x) => x.count > 0).sort((a, b) => b.s - a.s);
  return scored[0] && scored[0].s > 0 ? scored[0] : null;
}

const STATUS_CN = { active: '有效', superseded: '已被取代', abandoned: '已放弃' };

function fmtCite(c) {
  if (!c) return '';
  const loc = c.kind === 'pdf' ? `第 ${c.page} 页` : (c.start != null ? `第 ${c.start}–${c.end} 字` : '');
  return `${c.file}${loc ? ' · ' + loc : ''}`;
}

function askLocal(question) {
  const q0 = String(question || '');
  if (/介绍.*(应用|产品|系统|项目共知)|项目共知.*(是什么|介绍|怎么用)|这个应用|有哪些功能|能做什么/.test(q0)) {
    return {
      answer: '「项目共知 团队版」是团队的项目知识库：每个项目一棵卡片树，记录决策、方案、产出、复盘的来龙去脉；文件夹里放所有资料，每份文件都能通过卡片找到。\n主要模块：流程图（卡片树）、文件（上传/整理/版本历史）、消息（聊天/发文件）、成员管理、设置（模型与备份）、AI 问答，以及给本地 agent 用的 skill（上传产出、拉取资料）。\n文件夹约定：00_收件箱、10_资料、20_纪要、30_产出、40_代码、50_数据、90_归档。',
      citations: [], trace: [], mode: 'local', primaryRef: null,
    };
  }
  const st = store.get();
  const trace = [];
  const citations = [];
  const proj = pickProject(st, question);
  const scope = proj ? proj.id : null;

  const wantStatus = /放弃|终止|走错|废|没用|走不通|否掉/.test(question);
  const wantTime = /后来|之后|最后|现在|还有效|取代/.test(question);
  const wantCite = /原文|出处|哪一段|第几|引用/.test(question);

  // 1) 检索
  const hits = runTool('search', { q: question, project: scope || undefined, limit: 6 });
  trace.push({ tool: 'search', args: { q: question, project: scope } });
  const pool = (Array.isArray(hits) ? hits : []).filter((h) => h.id);

  // 2) 优先级：问“为什么放弃”时先给真正做决定的那条；否则状态相关的先看 abandoned
  let picked = pool;
  let doerHit = false;
  if (/为什么放弃|为啥放弃|为何放弃/.test(question)) {
    const doer = pool.filter((h) => /放弃/.test(h.title) && !/走错/.test(h.title));
    if (doer.length) { picked = doer.concat(pool.filter((h) => !doer.includes(h))); doerHit = true; }
  }
  if (wantStatus && !doerHit) {
    const dead = pool.filter((h) => h.status === 'abandoned' || h.status === 'superseded');
    if (dead.length) picked = dead.concat(pool.filter((h) => !dead.includes(h)));
  }
  const top = picked.slice(0, 3);
  if (!top.length) {
    return {
      answer: '资料里没有找到相关内容。可以换个说法，或先把它「收进来」。',
      citations: [], trace, mode: 'local', primaryRef: null,
    };
  }

  // 3) 取详情 + 引用
  const details = top.map((h) => {
    const d = runTool('get_node', { id: h.id });
    trace.push({ tool: 'get_node', args: { id: h.id } });
    if (d && d.source) {
      const c = runTool('get_citations', { id: h.id });
      trace.push({ tool: 'get_citations', args: { id: h.id } });
      if (c && !c.error) citations.push(c);
    }
    return d;
  });

  // 4) 时间线（问“后来/最后”时）
  let timeline = null;
  if (wantTime && scope) {
    timeline = runTool('get_timeline', { project: scope });
    trace.push({ tool: 'get_timeline', args: { project: scope } });
  }

  // 5) 组织答案
  const lead = details[0];
  const lines = [];
  const st1 = STATUS_CN[lead.status] || lead.status;
  lines.push(`**结论**：${lead.title}（${st1} · ${lead.date}）`);
  const why = (lead.extra && lead.extra['理由']) || lead.summary;
  if (why) lines.push(`**依据**：${why}`);

  if (lead.prev && lead.prev.length) {
    lines.push(`**之前**：${lead.prev.map((p) => `${p.title}${p.status === 'abandoned' ? '（已放弃）' : ''}`).join(' → ')}`);
  }
  if (wantTime && timeline) {
    const tail = timeline.main.slice(-2).map((m) => `${m.title}${m.status !== 'active' ? '（' + (STATUS_CN[m.status] || m.status) + '）' : ''}`);
    if (tail.length) lines.push(`**后来**：${tail.join(' → ')}`);
    const deadBranches = Object.entries(timeline.branches)
      .filter(([, arr]) => arr.some((x) => x.status === 'abandoned'));
    if (deadBranches.length) {
      lines.push(`**放弃的尝试**：${deadBranches.map(([k, arr]) => `${arr.map((x) => x.title).join('、')}（${k}）`).join('；')}`);
    }
  }
  if (details.length > 1) {
    lines.push(`**相关**：${details.slice(1).map((d) => d.title).join('、')}`);
  }
  if (citations.length) {
    const c0 = citations[0];
    if (c0.excerpt) lines.push('', '原文：' + String(c0.excerpt).replace(/\s+/g, ' ').slice(0, 80));
  } else {
    lines.push('', '（这条没有原文，结论来自粘贴录入）');
  }

  const citeList = dedupeCitations(citations);
  const primaryRef = primaryRefFromCitations(citeList)
    || (lead && lead.id ? { kind: 'card', id: lead.id, title: lead.title || '' } : null);
  return { answer: lines.join('\n'), citations: citeList, trace, mode: 'local', project: scope, primaryRef };
}

/* ================= 对外入口 ================= */
function evidenceFileCitation(f) {
  if (!f) return null;
  const p = String(f.path || f.name || '');
  const excerpt = String(f.excerpt || '');
  return {
    kind: 'file', id: f.id || f.fileId || null, fileId: f.id || f.fileId || null,
    title: f.title || f.name || '', file: p, path: p,
    name: String(f.name || (p ? p.split('/').pop() : '')),
    locator: { kind: 'excerpt', start: 0, end: excerpt.length },
    excerpt,
  };
}
function evidenceCitations(ev) {
  const list = [];
  ((ev && ev.fileRefs) || []).forEach((f) => list.push(evidenceFileCitation(f)));
  ((ev && ev.nodes) || []).forEach((n) => (n.files || []).forEach((f) => list.push(evidenceFileCitation(f))));
  ((ev && ev.files) || []).forEach((f) => list.push(evidenceFileCitation(f)));
  ((ev && ev.excerpts) || []).forEach((e) => list.push(evidenceFileCitation({ path: e.file, name: String(e.file || '').split('/').pop(), excerpt: e.text })));
  return dedupeCitations(list).slice(0, 12);
}
function evidenceAnswerText(ev) {
  const parts = [];
  (ev.fileRefs || []).forEach((f) => parts.push('用户选中的文件：' + f.name + '（' + f.path + '）'));
  (ev.nodes || []).forEach((n) => {
    parts.push('【' + n.title + '】（' + (n.counts ? n.counts.total : 0) + ' 个文件）' + (n.summary || ''));
    (n.keyPoints || []).slice(0, 3).forEach((k) => parts.push('- ' + k.text + '（来源：' + k.source + '）'));
    if (n.files && n.files.length) parts.push('文件：' + n.files.slice(0, 8).map((f) => f.path || f.name).join('、') + (n.files.length > 8 ? ' 等' : ''));
  });
  (ev.files || []).forEach((f) => { if (f.excerpt) parts.push(f.path + '：' + f.excerpt); });
  if (ev.excerpts && ev.excerpts.length) parts.push('相关正文：' + ev.excerpts.slice(0, 5).map((e) => (e.file ? e.file + '：' : '') + e.text).join(' / '));
  return parts.join('\n');
}

/* 离线回答：证据优先，必须带真实 citations（文件 path + 摘录）与 primaryRef */
function offlineAnswer(question, opts) {
  opts = opts || {};
  const ev = opts.evidence;
  const hasEv = !!(ev && ((ev.nodes && ev.nodes.length) || (ev.fileRefs && ev.fileRefs.length) || (ev.files && ev.files.length)));
  if (hasEv) {
    const citations = evidenceCitations(ev);
    return {
      ok: true,
      answer: evidenceAnswerText(ev) || '选中的结构里没有可解析的正文。',
      citations: citations,
      trace: [],
      mode: opts.reason || '离线证据（模型不可用，直接读选中的结构与文件）',
      primaryRef: primaryRefFromCitations(citations),
    };
  }
  const r = askLocal(String(question || ''));
  return Object.assign({ ok: true }, r, { primaryRef: r.primaryRef || null });
}

/* 摘要调用：无工具、非 Agent，只做一次叙事压缩（失败/不可用由上层走确定性摘要） */
async function summarize(opts) {
  opts = opts || {};
  const cfg = config();
  if (opts.model) cfg.model = String(opts.model);
  if (!modelEnabled(cfg)) return { ok: false, error: '模型未配置' };
  const transcript = String(opts.transcript || '').slice(0, 12000);
  if (!transcript.trim()) return { ok: false, error: '没有可压缩的对话' };
  const messages = [
    { role: 'system', content: '你是对话压缩助手。把给出的历史对话压缩成一段中文摘要，保留：用户问过什么、结论是什么、涉及的文件路径与卡片、时间。只输出摘要正文，不要解释，控制在 400 字内。' },
    { role: 'user', content: transcript },
  ];
  try {
    const r = await chat(Object.assign({}, cfg, { noTools: true }), messages, []);
    const text = r && r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content;
    if (!text || !String(text).trim()) return { ok: false, error: '模型没有返回摘要' };
    return { ok: true, summary: String(text).trim().slice(0, 2000), method: 'model' };
  } catch (e) {
    const err = normalizeModelError(e);
    return { ok: false, error: err.message, status: err.status, code: err.code };
  }
}

/* 收件箱分类：只让模型返回 JSON（目标文件夹 + 理由），不执行工具 */
/* 本地 agent 上传没带项目名时，让模型根据说明和文件名判断放进哪个已有项目 */
async function classifyProject(opts) {
  opts = opts || {};
  const cfg = config();
  if (!modelEnabled(cfg)) return null;
  const projects = Array.isArray(opts.projects) ? opts.projects.slice(0, 60) : [];
  if (!projects.length) return null;
  const info = [
    '标题：' + String(opts.title || ''),
    '说明：' + String(opts.note || opts.summary || ''),
    '文件：' + (Array.isArray(opts.files) ? opts.files.slice(0, 30).join('、') : ''),
  ].join('\n');
  const messages = [
    { role: 'system', content: '你是项目归档助手。根据上传说明和文件名，从已有项目中选择最合适的一个。只输出 JSON：{"project":"项目 id","reason":"一句话依据","confidence":0-1}。如果都不明显匹配，confidence 输出 0。' },
    { role: 'user', content: '已有项目：\n' + JSON.stringify(projects) + '\n\n上传内容：\n' + info },
  ];
  try {
    const r = await chat(Object.assign({}, cfg, { noTools: true }), messages, []);
    const raw = r && r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content;
    const m = String(raw || '').match(/\{[\s\S]*\}/);
    if (!m) return null;
    const j = JSON.parse(m[0]);
    return { project: String(j.project || ''), reason: String(j.reason || ''), confidence: Number(j.confidence || 0) };
  } catch (e) { return null; }
}

async function classifyFile(opts) {
  opts = opts || {};
  const cfg0 = config();
  if (opts.model) cfg0.model = String(opts.model);
  if (!modelEnabled(cfg0)) return null;
  const name = String(opts.name || '');
  const text = String(opts.text || '').slice(0, 10000);
  const imageBase64 = opts.imageBase64 ? String(opts.imageBase64) : '';
  const mime = String(opts.mime || 'image/png');
  const folders = Array.isArray(opts.folders) ? opts.folders.slice(0, 80) : [];
  if (!text.trim() && !imageBase64) return null;

  const sys = '你是项目文件整理助手。根据文件内容（文字或图片），优先从给定文件夹列表中选一个最合适的；如果确实没有合适的，可以提议一个新的文件夹路径。只输出 JSON：{"folder":"文件夹路径","reason":"一句话理由","new":true或false}。不要输出任何其他文字。';
  const hintText = opts.hint ? ('\n\n' + String(opts.hint)) : '';
  const userText = '文件名：' + name + hintText + '\n\n现有文件夹（可以为空，也可以新建）：\n' + (folders.length ? folders.join('\n') : '（暂无）') + (text.trim() ? ('\n\n文件内容：\n' + text) : '\n\n（这是一个图片文件，请根据图片内容和文件名判断）');
  function buildMessages(withImage) {
    const content = withImage
      ? [{ type: 'text', text: userText }, { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + imageBase64 } }]
      : userText;
    return [
      { role: 'system', content: sys },
      { role: 'user', content: content },
    ];
  }
  /* 依次尝试当前模型与配置里的其它模型（有些模型支持视觉） */
  const tryModels = [cfg0.model].concat((Array.isArray(cfg0.models) ? cfg0.models : []).map((m) => (typeof m === 'string' ? m : m && m.id)).filter(Boolean));
  const seen = new Set();
  for (const model of tryModels) {
    if (!model || seen.has(model)) continue;
    seen.add(model);
    const cfg = Object.assign({}, cfg0, { model: model, noTools: true });
    try {
      const r = await chat(cfg, buildMessages(!!imageBase64), []);
      const raw = r && r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content;
      if (!raw) continue;
      const m = String(raw).match(/\{[\s\S]*\}/);
      if (!m) continue;
      const j = JSON.parse(m[0]);
      if (!j || !j.folder) continue;
      return { folder: String(j.folder), reason: String(j.reason || ''), model: model, isNew: !!j.new };
    } catch (e) { /* 这个模型不支持，换下一个 */ }
  }
  return null;
}

async function ask(question, onEvent, opts) {
  opts = opts || {};
  const cfg = config();
  if (opts.model) cfg.model = String(opts.model);
  const started = Date.now();
  const controlled = Array.isArray(opts.messages) && opts.messages.length > 0;
  if (!modelEnabled(cfg)) {
    return { ok: true, answer: "" || '还没有接入模型 API：请先在「设置 → 模型与 Key」里配置有效的模型 Key，然后重新提问。', citations: [], trace: [], mode: '未接入 API', primaryRef: null, ms: Date.now() - started };
  }
  try {
    const r = await askWithModel(cfg, question, onEvent, opts);
    return Object.assign({ ok: true }, r, { ms: Date.now() - started });
  } catch (e) {
    const err = normalizeModelError(e);
    if (controlled) throw err; // 新入口：结构化错误交给服务端决定压缩重试/离线兜底
    // 旧入口（无 messages）：Key 无效/未授权时明确说明 API 不可用，不冒充"找不到文件"
    const authErr = [401, 402, 403, 404].indexOf(Number(err.status)) >= 0;
    if (authErr) {
      return {
        ok: true, answer: '模型 API 不可用（Key 无效、过期或未配置）：请到「设置 → 模型与 Key」检查并保存有效 Key。',
        citations: [], trace: [], mode: 'API 不可用', primaryRef: null,
        error: err.message, status: err.status, code: err.code, ms: Date.now() - started,
      };
    }
    const fb = offlineAnswer(question, opts);
    return Object.assign({ ok: true }, fb, {
      mode: '本地兜底（模型暂时不可用）', error: err.message,
      status: err.status, code: err.code, ms: Date.now() - started,
    });
  }
}

async function testModel(overrides) {
  const cfg = Object.assign({}, config());
  overrides = overrides || {};
  if (overrides.baseURL) cfg.baseURL = overrides.baseURL;
  if (overrides.model) cfg.model = overrides.model;
  if (overrides.apiKey) cfg.apiKey = overrides.apiKey;
  if (!cfg.apiKey && !isLocalBase(cfg.baseURL)) return { ok: false, error: '还没有配置 API Key' };
  const base = String(cfg.baseURL || '').replace(/\/$/, '');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: authHeaders(cfg),
      body: JSON.stringify({ model: cfg.model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }),
      signal: ctrl.signal,
    });
    const txt = await r.text();
    if (!r.ok) {
      let msg = txt;
      try { const j = JSON.parse(txt); msg = (j.error && (j.error.message || j.error.type)) || txt; } catch (e) {}
      return { ok: false, status: r.status, error: 'HTTP ' + r.status + '：' + String(msg).slice(0, 300), model: cfg.model, baseURL: cfg.baseURL };
    }
    return { ok: true, status: r.status, model: cfg.model, baseURL: cfg.baseURL };
  } catch (e) {
    return { ok: false, error: (e && e.name === 'AbortError') ? '测试超时（20 秒）' : String((e && e.message) || e) };
  } finally { clearTimeout(timer); }
}

function modelsForUi() {
  const c = config();
  return { model: c.model, models: (Array.isArray(c.models) ? c.models : []).map((m) => ({ id: m.id, name: m.name || m.id })) };
}

function describe() {
  const cfg = config();
  return {
    mode: modelEnabled(cfg) ? 'model' : 'local', localBase: isLocalBase(cfg.baseURL),
    baseURL: cfg.baseURL, model: cfg.model,
    tools: TOOLS.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
  };
}

function configForUi() {
  const c = config();
  const k = String(c.apiKey || '');
  return {
    baseURL: c.baseURL, model: c.model, vendor: c.vendor || '',
    models: (Array.isArray(c.models) ? c.models : []).map(normModel).filter(Boolean),
    hasKey: !!k,
    keyMask: k ? (k.slice(0, 6) + '****' + k.slice(-4)) : '',
    maskedKey: k ? (k.slice(0, 6) + '****' + k.slice(-4)) : '',
  };
}

/* 一次性分类调用：不带工具，要求返回 JSON */
async function classify(prompt) {
  const cfg = config();
  if (!modelEnabled(cfg)) return { error: '服务端未配置模型 Key' };
  const messages = [
    { role: 'system', content: '你是一个文件归档助手，只输出 JSON，不要解释。' },
    { role: 'user', content: prompt },
  ];
  try {
    const r = await chat(Object.assign({}, cfg, { noTools: true }), messages, []);
    const text = (r && r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content) || '';
    return { ok: true, text: String(text || '') };
  } catch (e) {
    const err = normalizeModelError(e);
    return { error: err.message };
  }
}

module.exports = {
  classifyProject,
  classifyFile,
  init, setResourceRepo, setAiTools, ask, classify, describe, testModel, modelsForUi,
  TOOLS, runTool, configForUi, saveConfig, getConfig,
  summarize, offlineAnswer, systemPrompt,
  dedupeCitations, primaryRefFromCitations,
};
module.exports._repo = () => resRepo;
