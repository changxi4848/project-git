'use strict';
/* 项目结构分析（产品版）
   - 从文件表 + 文件夹结构生成"语义模块树"
   - 缓存到 data/structure/<projectId>.json，文件变更后按签名重算
   - 供前端结构图与 AI 证据包使用 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

let DATA_DIR = null;
function init(dataDir) { DATA_DIR = dataDir; }
function cacheDir() { return path.join(DATA_DIR || '.', 'structure'); }

const TEXT_EXT = new Set(['md', 'markdown', 'txt', 'csv', 'json', 'yml', 'yaml', 'html', 'css', 'js', 'ts', 'py', 'go', 'java', 'sh', 'ps1', 'sql', 'xml']);
const FOLDER_LABEL = {
  '00-inception': '立项与启动', '01-requirements': '需求与验收', '02-iterations': '迭代交付',
  '03-work': '研发与实现', '04-quality': '质量与测试', '05-release': '发布与上线',
  '06-meetings': '会议记录', '07-reports': '进展报告', '08-governance': '治理与规范',
  '09-deliverables': '交付物', '10-archive': '归档', 'attachments': '附件', 'expected': '预期基线', 'views': '视图与模板',
  '00-客户简报': '客户简报', '01-策略': '策略', '02-创意': '创意', '03-媒介': '媒介',
  '04-执行': '执行', '05-数据': '数据', '06-会议': '会议', '07-财务与合同': '财务与合同', '08-交付物': '交付物', '09-归档': '归档',
};
const INFO_FILE = /(README|章程|需求|计划|验收|报告|决策|复盘|总结|说明|方案|立项|里程碑|风险|规范|配置|策略|定位|渠道|预算|排期|清单|合同|报价|脚本|文案|物料|洞察|纪要|brief)/i;
const extOf = (n) => { const m = /\.([A-Za-z0-9]{1,8})$/.exec(n); return m ? m[1].toLowerCase() : ''; };

function cleanText(text) {
  if (!text) return { title: '', body: '' };
  let t = String(text);
  let fmTitle = '';
  const fm = /^---\s*\n([\s\S]*?)\n---\s*\n?/.exec(t);
  if (fm) {
    const mt = /(^|\n)\s*title\s*:\s*(.+)/.exec(fm[1]);
    if (mt) fmTitle = mt[2].trim().replace(/^["']|["']$/g, '');
    t = t.slice(fm[0].length);
  }
  let h1 = '';
  const mh = /^\s*#\s+(.+)$/m.exec(t);
  if (mh) h1 = mh[1].trim().replace(/[#*`]/g, '');
  const lines = t.split(/\r?\n/).map((x) => x.trim());
  let para = '';
  for (const ln of lines) {
    if (!ln) continue;
    if (/^#{1,6}\s/.test(ln)) continue;
    if (/^\|/.test(ln)) continue;
    if (/^[\[\]{}]/.test(ln)) continue;
    para = ln.replace(/^[-*+]\s+/, '').replace(/[#>*`_]{2,}/g, '').replace(/\s+/g, ' ').trim();
    if (para) break;
  }
  return { title: fmTitle || h1, body: para };
}
function jsonSummary(text) {
  try {
    const j = JSON.parse(String(text).replace(/^\uFEFF/, ''));
    const parts = [];
    if (j.name) parts.push(j.name);
    if (j.client) parts.push('客户：' + j.client);
    if (j.status) parts.push('状态：' + j.status);
    if (j.methodology) parts.push(j.methodology);
    if (j.project_type) parts.push(j.project_type);
    return parts.join(' · ');
  } catch (e) { return ''; }
}
function csvSummary(text) {
  const lines = String(text).split(/\r?\n/).filter(Boolean);
  if (!lines.length) return '';
  const head = lines[0].split(',').slice(0, 5).map((x) => x.trim()).filter(Boolean).join(' / ');
  return '数据表：' + head + '（约 ' + Math.max(0, lines.length - 1) + ' 行）';
}
function joinTitle(title, body) {
  const t = String(title || '').trim();
  const b = String(body || '').trim();
  if (!t) return b;
  if (!b) return t;
  return (b.indexOf(t) >= 0 ? '' : t + '：') + b;
}

function fileRowToInfo(row, blobDir) {
  const name = row.name || '';
  const ext = extOf(name);
  let text = null;
  if (TEXT_EXT.has(ext) && row.sha256) {
    try {
      const p = path.join(blobDir, row.sha256.slice(0, 2), row.sha256.slice(2, 4), row.sha256);
      if (fs.existsSync(p)) text = fs.readFileSync(p).slice(0, 16000).toString('utf8');
    } catch (e) {}
  }
  const ct = text != null ? cleanText(text) : { title: '', body: '' };
  return {
    id: row.id, path: row.path, name, ext, size: row.size,
    parseable: text != null, text,
    heading: ct.title, excerpt: ct.body,
    info: INFO_FILE.test(name),
  };
}
function pointsOf(list, max) {
  const info = list.filter((f) => f.info && f.parseable && f.excerpt).sort((a, b) => b.excerpt.length - a.excerpt.length);
  const pts = [];
  for (const f of info) {
    if (pts.length >= max) break;
    pts.push({ text: (f.heading || f.name) + '：' + f.excerpt.slice(0, 90), source: f.path });
  }
  if (!pts.length && list.length) pts.push({ text: '包含 ' + list.length + ' 个文件，如：' + list.slice(0, 3).map((f) => f.name).join('、'), source: list[0].path });
  return pts;
}
function summaryOf(list) {
  const readme = list.find((f) => /README|项目简介/i.test(f.name) && f.parseable && f.excerpt);
  if (readme) return joinTitle(readme.heading, readme.excerpt.slice(0, 110));
  const mds = list.filter((f) => /\.(md|markdown)$/i.test(f.name) && f.parseable && f.excerpt);
  const md = mds.find((f) => f.info) || mds[0];
  if (md) return joinTitle(md.heading, md.excerpt.slice(0, 110));
  const js = list.find((f) => f.ext === 'json' && f.parseable && jsonSummary(f.text));
  if (js) return jsonSummary(js.text);
  const csv = list.find((f) => f.ext === 'csv' && f.parseable && f.text);
  if (csv) return csvSummary(csv.text);
  return '包含 ' + list.length + ' 个文件' + (list.some((f) => !f.parseable) ? '（含二进制/Office/PDF）' : '');
}
function countsOf(list) {
  return { total: list.length, parseable: list.filter((f) => f.parseable).length, binary: list.filter((f) => !f.parseable).length };
}
function publicFile(f) {
  return { id: f.id, path: f.path, name: f.name, ext: f.ext, size: f.size, parseable: f.parseable, heading: f.heading, excerpt: f.excerpt ? f.excerpt.slice(0, 160) : '' };
}

function build(db, projectId) {
  const proj = db.prepare('SELECT id,name,description FROM projects WHERE id = ?').get(projectId);
  if (!proj) return { error: '项目不存在' };
  const rows = db.prepare('SELECT * FROM files WHERE project_id = ? AND deleted_at IS NULL ORDER BY path').all(projectId);
  const blobDir = path.join(DATA_DIR, 'blobs');
  const files = rows.map((r) => fileRowToInfo(r, blobDir));
  const byTop = new Map();
  files.forEach((f) => {
    const segs = f.path.split('/');
    const top = segs.length > 1 ? segs[0] : '（根目录文件）';
    if (!byTop.has(top)) byTop.set(top, []);
    byTop.get(top).push(f);
  });
  const root = { id: 'root', title: proj.name, folder: '', kind: 'root', children: [], files: [], summary: proj.description || '', keyPoints: [] };
  let nid = 0;
  for (const [top, list] of byTop.entries()) {
    const node = {
      id: 'sec_' + String(++nid).padStart(2, '0'),
      title: top === '（根目录文件）' ? '根目录文件' : (FOLDER_LABEL[top] || top.replace(/^\d+[-_]/, '')),
      folder: top, kind: 'module', children: [],
    };
    if (top !== '（根目录文件）') {
      const subs = new Map();
      list.forEach((f) => {
        const segs = f.path.split('/');
        const sub = segs.length > 2 ? segs[1] : '';
        if (!sub) return;
        if (!subs.has(sub)) subs.set(sub, []);
        subs.get(sub).push(f);
      });
      const subKeys = Array.from(subs.keys());
      const maxChildren = 12;
      if (subs.size >= 2 && subKeys.length <= maxChildren) {
        subKeys.forEach((sub) => {
          const sl = subs.get(sub);
          node.children.push({
            id: 'sec_' + String(++nid).padStart(2, '0'),
            title: sub, folder: top + '/' + sub, kind: 'sub',
            summary: summaryOf(sl), keyPoints: pointsOf(sl, 2),
            counts: countsOf(sl), files: sl.map(publicFile), children: [],
          });
        });
      }
    }
    node.summary = summaryOf(list);
    node.keyPoints = pointsOf(list, 4);
    node.counts = countsOf(list);
    node.files = list.map(publicFile);
    if (node.children.length >= 2) {
      node.summary = '含 ' + node.children.length + ' 个子部分，共 ' + list.length + ' 个文件';
    }
    root.children.push(node);
  }
  root.counts = countsOf(files);
  root.files = files.map(publicFile);
  root.keyPoints = pointsOf(files, 3);
  root.summary = summaryOf(files);

  const modOf = new Map();
  (function walk(n) { n.files.forEach((f) => modOf.set(f.path, n)); n.children.forEach(walk); })(root);
  const relations = [];
  files.forEach((f) => {
    if (!f.parseable || !f.text) return;
    const from = modOf.get(f.path);
    files.forEach((g) => {
      if (g.path === f.path || !g.name || g.name.length < 6) return;
      if (f.text.indexOf(g.name) < 0) return;
      const to = modOf.get(g.path);
      if (!from || !to || to.id === from.id) return;
      if (relations.some((r) => r.from === from.id && r.to === to.id && r.evidence === f.path)) return;
      relations.push({ from: from.id, to: to.id, evidence: f.path + ' → ' + g.name });
    });
  });

  const stats = {
    files: files.length, parseable: files.filter((f) => f.parseable).length, binary: files.filter((f) => !f.parseable).length,
    modules: root.children.length,
    maxModuleFiles: root.children.reduce((a, m) => Math.max(a, m.counts.total), 0),
    extensions: (function () { const e = {}; files.forEach((f) => { const k = f.ext || '(无)'; e[k] = (e[k] || 0) + 1; }); return e; })(),
  };
  return { project: proj, stats, tree: root, relations: relations.slice(0, 50), generatedAt: new Date().toISOString() };
}

function signature(db, projectId) {
  const row = db.prepare('SELECT COUNT(*) c, COALESCE(MAX(updated_at), \'\') t FROM files WHERE project_id = ? AND deleted_at IS NULL').get(projectId);
  return String(row.c) + '|' + String(row.t);
}

function get(db, projectId, opts) {
  const force = opts && opts.force;
  try {
    fs.mkdirSync(cacheDir(), { recursive: true });
    const file = path.join(cacheDir(), projectId + '.json');
    const sig = signature(db, projectId);
    if (!force && fs.existsSync(file)) {
      try {
        const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (cached && cached.sig === sig && cached.data) return cached.data;
      } catch (e) {}
    }
    const data = build(db, projectId);
    if (data && !data.error) fs.writeFileSync(file, JSON.stringify({ sig, data }), 'utf8');
    return data;
  } catch (e) {
    return { error: String(e.message || e) };
  }
}

/* AI 证据包：给指定的结构节点组装摘要 + 文件清单 + 相关正文片段 */
function evidence(db, projectId, ids, question) {
  const data = get(db, projectId);
  if (!data || data.error) return { error: data && data.error || '结构分析失败' };
  const byId = new Map();
  (function walk(n) { byId.set(n.id, n); n.children.forEach(walk); })(data.tree);
  const picked = (ids || []).map((id) => byId.get(id)).filter(Boolean);
  if (!picked.length) return null;
  const qTokens = String(question || '').toLowerCase().split(/\s+/).filter((x) => x.length >= 2);
  const out = {
    project: data.project.name,
    nodes: picked.map((n) => ({
      id: n.id, title: n.title, folder: n.folder, summary: n.summary,
      keyPoints: n.keyPoints, counts: n.counts,
      files: n.files.slice(0, 80).map((f) => ({ name: f.name, path: f.path, parseable: f.parseable, excerpt: f.excerpt })),
      related: data.relations.filter((r) => r.from === n.id || r.to === n.id).slice(0, 6),
    })),
  };
  // 关键词命中的正文片段（每个节点最多 6 段）
  out.excerpts = [];
  picked.slice(0, 4).forEach((n) => {
    n.files.slice(0, 60).forEach((f) => {
      if (out.excerpts.length >= 24) return;
      if (!qTokens.length) {
        if (f.excerpt) out.excerpts.push({ section: n.title, file: f.path, text: f.excerpt.slice(0, 160) });
        return;
      }
      const hit = qTokens.some((t) => (f.excerpt || '').toLowerCase().indexOf(t) >= 0 || f.name.toLowerCase().indexOf(t) >= 0);
      if (hit) out.excerpts.push({ section: n.title, file: f.path, text: f.excerpt.slice(0, 200) });
    });
  });
  out.coverage = {
    sections: picked.length,
    filesListed: picked.reduce((a, n) => a + n.files.length, 0),
    filesParsed: picked.reduce((a, n) => a + n.counts.parseable, 0),
  };
  return out;
}

/* 结构节点 → 真实卡片（文件都能通过卡片找到；幂等） */
function syncCards(db, projectId, user) {
  const DB = require('./db');
  const FILES = require('./files');
  const data = get(db, projectId);
  if (!data || data.error) return { error: data && data.error || '结构分析失败' };
  const crypto = require('crypto');
  const typeOf = (title) => {
    if (/(需求|方案|策略|计划|规划|排期)/.test(title)) return 'plan';
    if (/(决策|评审|复盘|结论)/.test(title)) return 'decision';
    if (/(交付|成果|验收)/.test(title)) return 'output';
    if (/(数据|报表|指标)/.test(title)) return 'data';
    if (/(代码|研发|实现)/.test(title)) return 'code';
    return 'doc';
  };
  let cards = 0, links = 0;
  const sections = data.tree.children || [];
  sections.forEach((sec) => {
    const nodeId = 'n_struct_' + crypto.createHash('sha1').update(projectId + '|' + sec.id).digest('hex').slice(0, 10);
    const exist = DB.getNode(db, nodeId);
    const node = {
      id: nodeId, project: projectId, type: typeOf(sec.title), title: sec.title,
      summary: sec.summary || '', content_at: (exist && exist.content_at) || new Date().toISOString().slice(0, 10),
      status: 'active', confidence: 1, auto: true, placement: 'grow', branch: 'main',
      parents: [], parent: null,
      extra: Object.assign({}, (exist && exist.extra) || {}, {
        structure: true, sectionId: sec.id, folder: sec.folder, keyPoints: sec.keyPoints || [],
        counts: sec.counts || null,
      }),
      resourceIds: [],
    };
    const ids = [];
    (sec.files || []).forEach((f) => {
      const file = FILES.getFile(db, f.id);
      if (!file) return;
      let rid = db.prepare('SELECT id FROM resources WHERE file_id = ? LIMIT 1').get(file.id);
      rid = rid && rid.id;
      if (!rid) {
        rid = 'r_' + crypto.createHash('sha1').update(file.id + projectId).digest('hex').slice(0, 12);
        const json = { id: rid, project: projectId, absPath: FILES.blobPath(file.sha256), relPath: file.path, name: file.name, ext: FILES.extOf(file.name), size: file.size, mtime: Date.now(), sha256: file.sha256, origin: 'structure', createdAt: Date.now(), fileId: file.id };
        db.prepare('INSERT OR REPLACE INTO resources (id, project_id, json, file_id) VALUES (?, ?, ?, ?)').run(rid, projectId, JSON.stringify(json), file.id);
      }
      ids.push(rid);
      const refId = 'rf_' + crypto.createHash('sha1').update(rid + '|' + nodeId).digest('hex').slice(0, 12);
      const ref = { id: refId, projectId, nodeId, resourceId: rid, locator: { kind: 'whole' }, excerpt: '', createdAt: Date.now() };
      db.prepare('INSERT OR REPLACE INTO refs (id, project_id, node_id, resource_id, json) VALUES (?, ?, ?, ?, ?)').run(refId, projectId, nodeId, rid, JSON.stringify(ref));
      links++;
    });
    node.resourceIds = Array.from(new Set(ids));
    DB.upsertNode(db, node, user || null);
    cards++;
    // 第二层（如 18 个迭代）也落成子卡片，挂到模块卡下
    (sec.children || []).forEach((ch) => {
      const chId = 'n_struct_' + crypto.createHash('sha1').update(projectId + '|' + ch.id).digest('hex').slice(0, 10);
      const chExist = DB.getNode(db, chId);
      const chNode = {
        id: chId, project: projectId, type: 'doc', title: ch.title,
        summary: ch.summary || '', content_at: (chExist && chExist.content_at) || new Date().toISOString().slice(0, 10),
        status: 'active', confidence: 1, auto: true, placement: 'grow', branch: 'main',
        parents: [nodeId], parent: nodeId,
        extra: Object.assign({}, (chExist && chExist.extra) || {}, { structure: true, sectionId: ch.id, folder: ch.folder, parentSection: sec.id, keyPoints: ch.keyPoints || [], counts: ch.counts || null }),
        resourceIds: [],
      };
      const chIds = [];
      (ch.files || []).forEach((f) => {
        const file = FILES.getFile(db, f.id);
        if (!file) return;
        let rid = db.prepare('SELECT id FROM resources WHERE file_id = ? LIMIT 1').get(file.id);
        rid = rid && rid.id;
        if (!rid) {
          rid = 'r_' + crypto.createHash('sha1').update(file.id + projectId).digest('hex').slice(0, 12);
          const json = { id: rid, project: projectId, absPath: FILES.blobPath(file.sha256), relPath: file.path, name: file.name, ext: FILES.extOf(file.name), size: file.size, mtime: Date.now(), sha256: file.sha256, origin: 'structure', createdAt: Date.now(), fileId: file.id };
          db.prepare('INSERT OR REPLACE INTO resources (id, project_id, json, file_id) VALUES (?, ?, ?, ?)').run(rid, projectId, JSON.stringify(json), file.id);
        }
        chIds.push(rid);
        const refId = 'rf_' + crypto.createHash('sha1').update(rid + '|' + chId).digest('hex').slice(0, 12);
        const ref = { id: refId, projectId, nodeId: chId, resourceId: rid, locator: { kind: 'whole' }, excerpt: '', createdAt: Date.now() };
        db.prepare('INSERT OR REPLACE INTO refs (id, project_id, node_id, resource_id, json) VALUES (?, ?, ?, ?, ?)').run(refId, projectId, chId, rid, JSON.stringify(ref));
        links++;
      });
      chNode.resourceIds = Array.from(new Set(chIds));
      DB.upsertNode(db, chNode, user || null);
      cards++;
    });
  });
  return { ok: true, cards, links };
}

module.exports = { init, get, build, evidence, signature, syncCards };
