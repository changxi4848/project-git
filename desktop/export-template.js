'use strict';
/* export-template.js —— 项目结构导出模板
 *
 * 设计：结构固定（四节 + 固定字段顺序），只允许有限调整：
 *   - 每节可开关、可改标题
 *   - 每节可增删「可选字段」（必填字段不可删）
 *   - 不可新增节、不可改顺序、不可改层级规则
 * 这样所有项目导出后长得一样，AI 可以按固定锚点解析。
 */

const DEFAULT_TEMPLATE = {
  templateVersion: 1,
  title: '# {project}',
  lead: [
    '> 给 AI 的读法：先看「一、这个项目在做什么」，再顺着「二、主线」按时间读；',
    '> 「三、放弃过的路」里是失败尝试与原因，不要当成现行方案；',
    '> 「四、材料」给出原文文件名与字符区间，引用时用「文件 + 区间」。',
  ],
  sections: [
    {
      key: 'overview',
      title: '一、这个项目在做什么',
      enabled: true,
      required: ['start', 'current', 'scale', 'span'],
      optional: [],
    },
    {
      key: 'mainline',
      title: '二、主线（按时间，缩进即层级）',
      enabled: true,
      required: ['date', 'type', 'title', 'status'],
      optional: ['summary', 'reason', 'source'],
    },
    {
      key: 'abandoned',
      title: '三、放弃过的路（不要当成现行方案）',
      enabled: true,
      required: ['date', 'title', 'reason'],
      optional: ['source', 'parentTitle'],
    },
    {
      key: 'materials',
      title: '四、材料（原文索引）',
      enabled: true,
      required: ['file', 'host'],
      optional: ['locator', 'type'],
    },
  ],
  footer: '> 由「项目Git」按固定模板生成，随项目内容更新。人工编辑请改应用内条目，不要直接改本文件。',
};

const SECTION_KEYS = DEFAULT_TEMPLATE.sections.map((s) => s.key);

/** 把用户配置收敛到合法范围：不能加节、不能改顺序、必填字段不能删 */
function normalize(input) {
  const tpl = JSON.parse(JSON.stringify(DEFAULT_TEMPLATE));
  if (!input || typeof input !== 'object') return tpl;

  if (typeof input.title === 'string' && input.title.includes('{project}')) tpl.title = input.title;
  if (Array.isArray(input.lead)) {
    const lead = input.lead.filter((x) => typeof x === 'string' && x.trim()).slice(0, 8);
    if (lead.length) tpl.lead = lead;
  }
  if (Array.isArray(input.sections)) {
    tpl.sections = DEFAULT_TEMPLATE.sections.map((base) => {
      const found = input.sections.find((s) => s && s.key === base.key);
      if (!found) return base;
      const out = JSON.parse(JSON.stringify(base));
      if (typeof found.title === 'string' && found.title.trim()) out.title = found.title.trim();
      if (typeof found.enabled === 'boolean') out.enabled = found.enabled;
      if (Array.isArray(found.optional)) {
        const allow = new Set(out.optional);
        out.optional = found.optional.filter((k) => allow.has(k));
      }
      return out;
    });
  }
  if (typeof input.footer === 'string' && input.footer.trim()) tpl.footer = input.footer.trim();
  return tpl;
}

function validate(tpl) {
  const errs = [];
  if (!SECTION_KEYS.every((k, i) => tpl.sections[i] && tpl.sections[i].key === k)) errs.push('节顺序/集合被改动');
  tpl.sections.forEach((s) => {
    const base = DEFAULT_TEMPLATE.sections.find((x) => x.key === s.key);
    base.required.forEach((f) => { if (!Array.isArray(s.required) || !s.required.includes(f)) errs.push(s.key + ' 缺必填字段 ' + f); });
  });
  if (!tpl.title.includes('{project}')) errs.push('标题缺少 {project} 占位符');
  return errs;
}

/* ---------- 渲染 ---------- */
const FIELD_TEXT = {
  summary: (n) => n.summary && ('结论：' + oneLine(n.summary)),
  reason: (n) => n.reason && ('理由：' + oneLine(n.reason)),
  source: (n) => {
    const src = n.source || {};
    if (src.manual) {
      const nm = (src.file && src.file !== '手工摘录') ? src.file : '手工摘录';
      return '出处：' + nm + '（手工摘录，非原文可查）';
    }
    if (src.file) return '出处：' + src.file + locText(src);
    return '出处：无原文';
  },
  locator: (n) => n.source && n.source.file && locText(n.source),
  parentTitle: (n) => n.parentTitle && ('上一步：' + n.parentTitle),
  type: (n) => n.typeName && ('类型：' + n.typeName),
};

function anchorId(n) {
  const id = String((n && n.id) || '').replace(/[^A-Za-z0-9_-]/g, '');
  return 'n-' + (id || String(Math.abs(hashCode(String((n && n.title) || '')))));
}
function hashCode(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) { h = ((h << 5) - h + str.charCodeAt(i)) | 0; }
  return h;
}

function oneLine(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}
function locText(src) {
  const loc = (src && src.locator) || {};
  if (loc.kind === 'pdf') return '（第 ' + loc.page + ' 页）';
  if (loc.start != null) return '（第 ' + loc.start + '–' + loc.end + ' 字）';
  return '';
}

function render(model, rawTpl) {
  const tpl = normalize(rawTpl);
  const errs = validate(tpl);
  if (errs.length) throw new Error('模板不合法：' + errs.join('; '));

  const L = [];
  L.push(tpl.title.replace('{project}', model.project.name));
  L.push('');
  tpl.lead.forEach((l) => L.push(l));
  L.push('');

  const sec = (key) => tpl.sections.find((s) => s.key === key && s.enabled);

  const o = sec('overview');
  if (o) {
    L.push('## ' + o.title);
    L.push('');
    if (model.overview.start) {
      L.push('- 起点：' + model.overview.start.title + '（' + model.overview.start.date + '）');
      if (model.overview.start.summary) L.push('  - ' + oneLine(model.overview.start.summary));
    }
    if (model.overview.current) {
      L.push('- 目前走到：' + model.overview.current.title + '（' + model.overview.current.date + '）');
      if (model.overview.current.summary) L.push('  - ' + oneLine(model.overview.current.summary));
    }
    L.push('- 规模：' + model.stats.total + ' 条记录（主线 ' + model.stats.trunk + ' · 材料 ' +
      model.stats.materials + ' · 放弃 ' + model.stats.abandoned + '）');
    if (model.stats.sourceFile != null) {
      L.push('- 出处：文件可查证 ' + model.stats.sourceFile + ' · 手工摘录 ' + model.stats.sourceManual +
        ' · 无出处 ' + model.stats.sourceNone);
    }
    if (model.stats.resourceTotal != null) {
      const orphan = model.stats.resourceTotal - model.stats.resourceUsed;
      L.push('- 文件：共 ' + model.stats.resourceTotal + ' 个（已挂载 ' + model.stats.resourceUsed +
        ' · 未挂载 ' + orphan + '）' + (model.stats.brokenRefs ? ' · 失效引用 ' + model.stats.brokenRefs + ' 条' : ''));
    }
    if (model.span) L.push('- 时间跨度：' + model.span.from + ' → ' + model.span.to);
    L.push('');
  }

  const m = sec('mainline');
  if (m) {
    L.push('## ' + m.title);
    L.push('');
    // 目录：长文档可直接跳到某一步
    const toc = [];
    const collectToc = (n, depth, idx) => {
      const no = depth === 0 ? (idx + 1) + '. ' : '';
      toc.push('  '.repeat(depth) + '- ' + no + '[' + n.title + '](#' + anchorId(n) + ')');
      (n.children || []).forEach((k, i) => collectToc(k, depth + 1, i));
    };
    (model.mainline || []).forEach((n, i) => collectToc(n, 0, i));
    if (toc.length > 1) {
      L.push('**目录**');
      L.push('');
      toc.forEach((t) => L.push(t));
      L.push('');
    }

    const walk = (n, depth) => {
      const pad = '  '.repeat(depth);
      L.push(pad + '- <a id="' + anchorId(n) + '"></a>' + n.date + '（' + n.typeName + '）' + n.title + (n.statusMark || ''));
      const fields = m.required.concat(m.optional).filter((f) => f !== 'date' && f !== 'type' && f !== 'title' && f !== 'status');
      fields.forEach((f) => {
        const fn = FIELD_TEXT[f];
        if (!fn) return;
        const v = fn(n);
        if (v) L.push(pad + '  - ' + v);
      });
      (n.children || []).forEach((k) => walk(k, depth + 1));
    };
    (model.mainline || []).forEach((n) => walk(n, 0));
    L.push('');
  }

  const ab = sec('abandoned');
  if (ab) {
    L.push('## ' + ab.title);
    L.push('');
    if (!model.abandoned.length) L.push('- 无');
    model.abandoned.forEach((n) => {
      L.push('- ' + n.date + ' · ' + n.title);
      ab.required.concat(ab.optional).forEach((f) => {
        if (f === 'date' || f === 'title') return;
        const fn = FIELD_TEXT[f] || ((x) => x[f]);
        const v = fn(n);
        if (v) L.push('  - ' + (f === 'reason' ? '为什么放弃：' : '') + v);
      });
    });
    L.push('');
  }

  const mt = sec('materials');
  if (mt) {
    L.push('## ' + mt.title);
    L.push('');
    if (!model.materials.length) L.push('- 无');
    model.materials.forEach((n) => {
      L.push('- ' + n.file + (mt.optional.includes('locator') ? locText(n.source) : '') +
        '　属于：' + (n.hostTitle || '未挂载'));
    });
    L.push('');
  }

  L.push('---');
  L.push(tpl.footer);

  const json = {
    templateVersion: tpl.templateVersion,
    project: model.project,
    generatedAt: model.generatedAt,
    stats: model.stats,
    span: model.span,
    sections: tpl.sections.filter((s) => s.enabled).map((s) => s.key),
    outline: (model.mainline || []).map((n) => ({ id: n.id, date: n.date, type: n.type, title: n.title, status: n.status, parent: n.parent })),
    abandoned: model.abandoned.map((n) => ({ id: n.id, date: n.date, title: n.title, reason: n.reason || '', parent: n.parent })),
    nodes: model.nodes,
  };
  return { md: L.join('\n') + '\n', json: JSON.stringify(json, null, 1), template: tpl };
}

module.exports = { DEFAULT_TEMPLATE, normalize, validate, render };
