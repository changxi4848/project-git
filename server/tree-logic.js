'use strict';
/* 项目Git · 卡片树生成逻辑
   目标：不是"一次上传就共用一张卡"，而是按内容逻辑判断：
   - 哪些文件是同一件事（同一次会议/同一组截图/同一份材料的附件）→ 合成一张卡
   - 哪些文件无关 → 拆成多张卡
   - 哪些卡片之间有明显前后关系 → 才连成上下级；其余保持平级 */
const crypto = require('crypto');

const TEXT_EXT = new Set(['md', 'markdown', 'txt', 'csv', 'tsv', 'json', 'js', 'mjs', 'cjs', 'ts', 'py', 'go', 'java', 'c', 'h', 'cpp', 'sh', 'ps1', 'yml', 'yaml', 'html', 'css', 'sql', 'log']);
const EXT_CLASS = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'],
  doc: ['md', 'txt', 'doc', 'docx', 'pdf', 'rtf'],
  data: ['csv', 'xlsx', 'xls', 'json', 'tsv'],
  code: ['js', 'ts', 'py', 'go', 'java', 'c', 'cpp', 'h', 'sh', 'ps1', 'sql'],
  archive: ['zip', 'rar', '7z', 'tar', 'gz'],
};
function extClass(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || ''));
  const ext = m ? m[1].toLowerCase() : '';
  for (const k of Object.keys(EXT_CLASS)) if (EXT_CLASS[k].includes(ext)) return k;
  return 'other';
}
function tokens(text) {
  const s = String(text || '').toLowerCase();
  const out = new Set();
  (s.match(/[a-z0-9]{2,}|[\u4e00-\u9fa5]{2,4}/g) || []).forEach((w) => out.add(w));
  return out;
}
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  a.forEach((x) => { if (b.has(x)) inter++; });
  return inter / (a.size + b.size - inter);
}
function readHead(ctx, file, max) {
  try {
    const fs = require('fs');
    const ext = (/\.([A-Za-z0-9]{1,8})$/.exec(file.name) || [])[1] || '';
    if (!TEXT_EXT.has(String(ext).toLowerCase())) return '';
    const bp = ctx.FILES.blobPath(file.sha256);
    if (!fs.existsSync(bp)) return '';
    const buf = fs.readFileSync(bp);
    return buf.slice(0, Math.min(buf.length, max || 2000)).toString('utf8');
  } catch (e) { return ''; }
}

/* 为一批文件计算分组：union-find，相似度高于阈值才归为一组 */
function groupFiles(ctx, files, opts) {
  const opt = opts || {};
  const info = files.map((f) => {
    const file = ctx.FILES.getFile(ctx.db, f.fileId) || {};
    const name = file.name || '';
    const head = readHead(ctx, file, 2000);
    return {
      fileId: f.fileId, role: f.role || '', mtime: Number(f.mtime || 0),
      name, folder: String(file.path || '').includes('/') ? String(file.path).split('/')[0] : '',
      cls: extClass(name), tokens: new Set([...tokens(name), ...tokens(head).values()].slice(0, 60)),
    };
  });
  const parent = info.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const uni = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[b] = a; };
  const sim = (a, b) => {
    let s = jaccard(a.tokens, b.tokens) * 0.55;
    if (a.cls === b.cls) s += 0.12;
    if (a.folder && a.folder === b.folder) s += 0.08;
    if (a.mtime && b.mtime && Math.abs(a.mtime - b.mtime) < 30 * 60 * 1000) s += 0.1;
    return s;
  };
  for (let i = 0; i < info.length; i++) {
    for (let j = i + 1; j < info.length; j++) {
      if (sim(info[i], info[j]) >= (opt.threshold || 0.32)) uni(i, j);
    }
  }
  const groups = new Map();
  info.forEach((x, i) => {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(x);
  });
  return Array.from(groups.values());
}

/* 组内标题：优先找公共词（如「评审会截图1/2」→ 评审会截图） */
function groupTitle(group) {
  const names = group.map((g) => g.name.replace(/\.[A-Za-z0-9]{1,8}$/, ''));
  if (names.length === 1) return names[0];
  let prefix = names[0];
  names.slice(1).forEach((nm) => {
    let i = 0;
    while (i < prefix.length && i < nm.length && prefix[i] === nm[i]) i++;
    prefix = prefix.slice(0, i);
  });
  prefix = prefix.replace(/[\s_\-—(（]+$/, '');
  if (prefix.length >= 2) return prefix;
  return names[0] + ' 等 ' + names.length + ' 个文件';
}

/* 明显的前后关系（只有置信度高才连） */
const CHAIN = {
  doc: ['decision', 'plan'],
  decision: ['plan', 'output'],
  plan: ['output', 'code'],
  output: ['retro'],
  code: ['output'],
};
function inferParent(db, projectId, card) {
  try {
    const rows = db.prepare('SELECT json FROM nodes WHERE project_id = ? ORDER BY rowid DESC LIMIT 12').all(projectId);
    const myTokens = tokens(card.title + ' ' + card.summary);
    let best = null;
    rows.forEach((r) => {
      let n = null;
      try { n = JSON.parse(r.json); } catch (e) { return; }
      if (!n || n.id === card.id || n.status === 'abandoned') return;
      if (!(CHAIN[n.type] || []).includes(card.type)) return;
      const overlap = jaccard(myTokens, tokens(n.title));
      const bonus = overlap >= 0.12 ? 0.3 : 0;
      const score = 0.6 + bonus;
      if (!best || score > best.score) best = { id: n.id, score };
    });
    if (best && best.score >= 0.8) return best.id;
  } catch (e) {}
  return null;
}

/* 给一批文件建卡（分组/拆分/顺序都在这里决定），返回每张卡与文件对应 */
function createCardsForFiles(ctx, opts) {
  const { DB, db, FILES, AI } = ctx;
  const projectId = opts.projectId;
  const files = (opts.files || []).filter((x) => x && x.fileId);
  if (!files.length) return { cards: [], placements: [] };
  const groups = groupFiles(ctx, files, { threshold: opts.threshold });
  const cards = [];
  const placements = [];
  groups.sort((a, b) => Math.min(...a.map((x) => x.mtime || Infinity)) - Math.min(...b.map((x) => x.mtime || Infinity)));
  groups.forEach((group) => {
    // 如果组里有文件已经挂在某张卡上（比如同步更新），复用那张卡，不重复建卡
    let reuse = null;
    group.forEach((g) => {
      if (reuse) return;
      try {
        const linked = db.prepare('SELECT r.node_id AS id FROM refs r JOIN resources s ON s.id = r.resource_id WHERE s.file_id = ? AND r.node_id IS NOT NULL LIMIT 1').get(g.fileId);
        if (linked && linked.id) { const nd = DB.getNode(db, linked.id); if (nd) reuse = nd; }
      } catch (e) {}
    });
    if (reuse) {
      group.forEach((g) => {
        AI.placeFile(ctx, { fileId: g.fileId, role: g.role, user: opts.user });
        AI.attachFileToCard(ctx, { nodeId: reuse.id, fileId: g.fileId, user: opts.user });
        placements.push({ fileId: g.fileId, path: '', cardId: reuse.id, groupSize: group.length, existing: true });
      });
      cards.push({ id: reuse.id, title: reuse.title, type: reuse.type, files: group.length, parent: reuse.parent || null, existing: true });
      return;
    }
    const title = groupTitle(group);
    const type = (function () {
      const role = group.find((g) => g.role) ? group[0].role : '';
      if (role) return ({ note: 'doc', image: 'doc', data: 'data', code: 'code', deliverable: 'output' })[role] || 'doc';
      const cls = group[0].cls;
      return ({ image: 'doc', doc: 'doc', data: 'data', code: 'code', archive: 'doc' })[cls] || 'doc';
    })();
    const c = AI.createCard(ctx, {
      project: projectId, type, title: title.slice(0, 100),
      summary: '由一批文件整理：共 ' + group.length + ' 个文件（' + group.map((g) => g.name).slice(0, 4).join('、') + (group.length > 4 ? '…' : '') + '）',
      autoParent: false,
      extra: { batchId: opts.batchId || null, files: group.length, auto_group: true },
    });
    if (c.error) return;
    // 顺序：只对明显的前后关系设定父卡
    const parent = inferParent(db, projectId, c.node);
    let node = c.node;
    if (parent) {
      node = Object.assign({}, node, { parent, parents: [parent] });
      DB.upsertNode(db, node, opts.user || null);
    }
    group.forEach((g) => {
      const placed = AI.placeFile(ctx, { fileId: g.fileId, role: g.role, user: opts.user });
      const finalPath = (placed && placed.path) || '';
      AI.attachFileToCard(ctx, { nodeId: node.id, fileId: g.fileId, user: opts.user });
      placements.push({ fileId: g.fileId, path: finalPath, cardId: node.id, groupSize: group.length });
    });
    cards.push({ id: node.id, title: node.title, type: node.type, files: group.length, parent: parent || null });
  });
  // 卡片较多且都没有父子关系时，建一张“项目总览”根卡，避免流程图铺成一坨
  const withParent = cards.some((c) => c.parent);
  if (opts.rootTitle && cards.length >= (opts.rootMin || 4) && !withParent) {
    const root = AI.createCard(ctx, {
      project: opts.projectId, type: 'plan', title: String(opts.rootTitle).slice(0, 100),
      summary: '项目总览：' + cards.length + ' 个部分（按导入内容整理）',
      autoParent: false, extra: { root: true }, user: opts.user,
    });
    if (root && root.node) {
      cards.forEach((c) => {
        try {
          const nd = DB.getNode(db, c.id);
          if (nd && !nd.parent) {
            DB.upsertNode(db, Object.assign({}, nd, { parent: root.node.id, parents: [root.node.id] }), opts.user || null);
            c.parent = root.node.id;
          }
        } catch (e) {}
      });
      cards.unshift({ id: root.node.id, title: root.node.title, type: root.node.type, files: 0, parent: null, root: true });
    }
  }
  return { cards, placements, groups: groups.length };
}

module.exports = { createCardsForFiles, groupFiles, groupTitle, extClass, tokens, jaccard, inferParent, CHAIN };
