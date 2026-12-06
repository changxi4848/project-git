/* 收件箱 AI 分类：拖入的文件先全部进 00_收件箱，后台慢慢读内容再分到合适文件夹 */
const fs = require('fs');
const path = require('path');

const INBOX = '00_收件箱';
const SPLIT_AT = 10;      // 一级目录文件超过这个数量就尝试拆二级
const MAX_DEPTH = 3;      // 最多允许的目录层级

const GENERIC_RULES = [
  [/(会议|纪要|评审|例会|周会|meeting|minutes)/i, '会议'],
  [/(需求|验收|prd|用户故事|requirement)/i, '需求'],
  [/(设计|交互|视觉|原型|ui|ux|design)/i, '设计'],
  [/(测试|用例|质量|缺陷|bug|qa|test)/i, '测试'],
  [/(数据|周报|月报|报表|指标|复盘|看板|data|report)/i, '数据'],
  [/(合同|报价|付款|发票|财务|预算|invoice|finance)/i, '财务'],
  [/(交付|终版|素材|deliverable)/i, '交付'],
  [/(运营|活动|投放|媒介|渠道|marketing)/i, '运营'],
];
const EXTRA_RULES = [
  [/(品牌|竞品|人群|信息屋|定位|营销目标|策略|brief)/i, '策略'],
  [/(kv|脚本|文案|创意|物料|海报|主图|视觉|设计稿)/i, '创意'],
  [/(达人|投放|媒介|渠道|小红书|抖音|kol)/i, '媒介'],
  [/(排期|执行|上线|落地)/, '执行'],
  [/(合同|付款|财务|报价|预算)/, '财务'],
  [/(周报|数据|结案|复盘|看板)/, '数据'],
  [/(会议|纪要|评审|例会)/, '会议'],
  [/(交付|验收|终版|素材清单)/, '交付'],
  [/(需求|prd|用户故事)/i, '需求'],
  [/(归档|历史)/, '归档'],
];
const DOMAINS = [
  { re: /(法律|律所|诉讼|法务|合规|合同审查)/, cats: [[/(合同|协议|contract)/i, '合同'], [/(诉讼|起诉|应诉|判决|litigation)/i, '诉讼'], [/(证据|材料|evidence)/i, '证据'], [/(合规|监管|compliance)/i, '合规'], [/(客户|委托)/, '客户资料']] },
  { re: /(医疗|医院|临床|病历|诊疗|随访|健康)/, cats: [[/(病历|病程|检查)/, '病历'], [/(诊疗|处方|治疗)/, '诊疗'], [/(随访|复查)/, '随访'], [/(药品|用药)/, '药品'], [/(研究|论文|试验)/, '研究']] },
  { re: /(教育|课程|培训|教学|学校|教务)/, cats: [[/(课程|大纲|课件)/, '课程'], [/(教案|讲义)/, '教案'], [/(学员|学生|名单)/, '学员'], [/(评估|成绩|考试)/, '评估']] },
  { re: /(建筑|工程|施工|装修|图纸)/, cats: [[/(图纸|施工图|cad)/i, '图纸'], [/(施工|工序)/, '施工'], [/(验收|竣工)/, '验收'], [/(安全|巡检)/, '安全']] },
  { re: /(活动|展会|发布会|策划|落地)/, cats: [[/(策划|方案)/, '策划'], [/(物料|设计|海报)/, '物料'], [/(执行|排期|现场)/, '执行'], [/(复盘|总结)/, '复盘']] },
  { re: /(研发|软件|产品|系统|app|技术|开发)/i, cats: [[/(需求|验收|prd)/i, '需求'], [/(设计|交互|视觉)/, '设计'], [/(开发|接口|代码)/, '开发'], [/(测试|质量|bug)/i, '测试'], [/(发布|上线|版本)/, '发布']] },
  { re: /(营销|品牌|市场|广告|投放|传播)/, cats: [[/(策略|定位|信息屋)/, '策略'], [/(创意|文案|kv|视频)/i, '创意'], [/(媒介|投放|渠道)/, '媒介'], [/(数据|周报|复盘)/, '数据'], [/(财务|合同|报价)/, '财务']] },
];

function domainRulesOf(project) {
  const txt = String((project && project.name) || '') + ' ' + String((project && project.description) || '');
  for (const d of DOMAINS) if (d.re.test(txt)) return d.cats;
  return GENERIC_RULES;
}

function start(opts) {
  const { db, DB, FILES, qa } = opts || {};
  if (!db || !FILES || !qa || typeof qa.classifyFile !== 'function') return null;
  const state = { running: false, moved: 0, pending: 0, current: '', lastMoved: null, lastAt: null, decisions: [], items: [] };

  function foldersOf(projectId) {
    const set = new Set();
    try {
      db.prepare('SELECT path FROM folders WHERE project_id = ? AND deleted_at IS NULL').all(projectId)
        .forEach((r) => { const p = String(r.path || ''); if (p && p !== INBOX) set.add(p); });
      db.prepare('SELECT dir FROM files WHERE project_id = ? AND deleted_at IS NULL').all(projectId)
        .forEach((r) => {
          let d = String(r.dir || '');
          while (d) { if (d !== INBOX) set.add(d); const i = d.lastIndexOf('/'); d = i >= 0 ? d.slice(0, i) : ''; }
        });
    } catch (e) {}
    return Array.from(set).sort();
  }

  function readText(file) {
    try {
      const ext = String(file.name || '').split('.').pop().toLowerCase();
      const OK = ['md', 'markdown', 'txt', 'csv', 'json', 'yml', 'yaml', 'html', 'js', 'ts', 'py', 'go', 'java', 'sql', 'log'];
      if (OK.indexOf(ext) < 0 || !file.sha256) return '';
      const bp = FILES.blobPath(file.sha256);
      if (!fs.existsSync(bp)) return '';
      return fs.readFileSync(bp).slice(0, 12000).toString('utf8');
    } catch (e) { return ''; }
  }

  function canonFolderFor(project, raw, name) {
    const rules = domainRulesOf(project).concat(EXTRA_RULES).concat(GENERIC_RULES);
    const s2 = (String(raw || '') + ' ' + String(name || '')).toLowerCase();
    for (const r of rules) { if (r[0].test(s2)) return r[1]; }
    const t = String(raw || '').trim().replace(/^[\/]+|[\/]+$/g, '');
    /* 领域项目允许模型提出自己的目录名（限制长度、不能像文件名） */
    if (t && t.length <= 16 && t.indexOf('/') < 0 && !/\.[a-z0-9]{2,5}$/i.test(t)) return t;
    return '';
  }

  function canonFolder(raw, name) {
    const s2 = (String(raw || '') + ' ' + String(name || '')).toLowerCase();
    const rules = [
      [/(会议|纪要|评审|例会|周会|meeting|minutes)/i, '会议'],
      [/(需求|验收|prd|用户故事|产品需求|requirement)/i, '需求'],
      [/(设计|交互|视觉|原型|ui|ux|design)/i, '设计'],
      [/(测试|用例|质量|缺陷|bug|qa|test)/i, '测试'],
      [/(数据|周报|月报|报表|指标|复盘|看板|data|report)/i, '数据'],
      [/(合同|报价|付款|发票|财务|预算|invoice|finance)/i, '财务'],
      [/(交付|终版|素材|验收单|deliverable)/i, '交付'],
      [/(运营|活动|投放|媒介|渠道|marketing)/i, '运营'],
    ];
    for (const r of rules) { if (r[0].test(s2)) return r[1]; }
    const t = String(raw || '').trim().replace(/^[\/]+|[\/]+$/g, '');
    if (t && t.length <= 12 && !/\.[a-z0-9]{2,5}$/i.test(t)) return t;
    return '';
  }

  async function tick() {
    if (state.running) return;
    state.running = true;
    state.pending = 0;
    try {
      const projects = db.prepare('SELECT id, name, description FROM projects').all();
      for (const p of projects) {
        const folders = foldersOf(p.id);
        const inboxFiles = db.prepare("SELECT * FROM files WHERE project_id = ? AND deleted_at IS NULL AND path LIKE ? ORDER BY created_at LIMIT 6")
          .all(p.id, INBOX + '/%');
        state.pending = (state.pending || 0) + inboxFiles.length;
        for (const f of inboxFiles) {
          state.current = f.name;
          const text = readText(f);
          const mark = (st2, note) => {
            const it = { id: f.id, name: f.name, state: st2, note: note || '', at: new Date().toISOString() };
            state.items = state.items.filter((x) => x.id !== f.id);
            state.items.unshift(it);
            state.items = state.items.slice(0, 20);
          };
          if (!text || String(text).trim().length < 4) {
            /* 图片/二进制：先让视觉模型看图和文件名；都失败也由 AI 落到 99_其他，不甩给用户 */
            const nm = String(f.name || '').toLowerCase();
            let target = null;
            let reason = '';
            let imageBase64 = '';
            let mime = '';
            try {
              const ext = String(f.name || '').split('.').pop().toLowerCase();
              if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].indexOf(ext) >= 0 && f.sha256) {
                const bp = FILES.blobPath(f.sha256);
                if (fs.existsSync(bp)) {
                  const buf = fs.readFileSync(bp);
                  if (buf.length <= 3 * 1024 * 1024) {
                    imageBase64 = buf.toString('base64');
                    mime = ext === 'jpg' ? 'image/jpeg' : ('image/' + ext);
                  }
                }
              }
            } catch (e) {}
            if (imageBase64) {
              try {
                const d = await qa.classifyFile({ name: f.name, folders: folders, imageBase64: imageBase64, mime: mime });
                if (d && d.folder && folders.indexOf(d.folder) >= 0 && d.folder !== INBOX) { target = d.folder; reason = d.reason || 'AI 看图后归类'; }
              } catch (e) {}
            }
            if (!target) {
              const guess = [
                [/设计|海报|kv|视觉|banner|主图|logo|创意/, '02-创意'],
                [/截图|screenshot|数据|报表|周报|chart|图表/, '04-数据'],
                [/合同|报价|付款|发票|invoice/, '07-财务'],
                [/会议|纪要|评审/, '03-会议'],
                [/需求|验收|prd/, '01-需求'],
              ];
              for (const g of guess) {
                if (g[0].test(nm) && folders.indexOf(g[1]) >= 0) { target = g[1]; reason = 'AI 按文件名判断'; break; }
              }
            }
            if (!target) {
              target = '99_其他';
              reason = 'AI 无法识别内容，自动暂存 99_其他';
            }
            try { FILES.createFolder(db, p.id, target, null); } catch (e) {}
            const tr = FILES.moveFile(db, f.id, target + '/' + f.name, null);
            if (tr && !tr.error) {
              state.moved++;
              state.lastMoved = { name: f.name, folder: target, reason: reason };
              state.lastAt = new Date().toISOString();
              state.decisions.unshift(state.lastMoved);
              state.decisions = state.decisions.slice(0, 10);
              mark('moved', reason);
              try { if (DB && DB.writeAudit) DB.writeAudit(db, { user: null, action: 'ai.file_classified', projectId: p.id, after: { path: target + '/' + f.name, reason: reason } }); } catch (e) {}
            }
            continue;
          }
          mark('reading', 'AI 正在阅读内容');
          let decision = null;
          try { decision = await qa.classifyFile({ name: f.name, text: text, folders: folders }); } catch (e) {}
          if (!decision || !decision.folder || decision.folder === INBOX) {
            /* 模型没给出结果时，按文件名兜底归类，最后才进 99_其他 */
            const nm = String(f.name || '');
            const rules = domainRulesOf(p);
            let fb = '';
            for (const r of rules) { if (r[0].test(nm)) { fb = r[1]; break; } }
            if (!fb) {
              mark('skipped', 'AI 无法确定归属，暂存收件箱');
              continue;
            }
            decision = { folder: fb, reason: 'AI 未返回结果，按文件名暂归「' + fb + '」' };
          }
          let targetFolder = canonFolderFor(p, decision.folder, f.name);
          if (!targetFolder || targetFolder.indexOf('..') >= 0 || targetFolder.indexOf('/') >= 0) targetFolder = '';
          if (!targetFolder) {
            mark('skipped', 'AI 未给出可用目录，保留收件箱等待人工/AI 再处理');
            continue;
          }
          if (targetFolder && folders.indexOf(targetFolder) < 0) {
            /* 已有同类文件夹就复用，避免 会议 / 会议纪要 并存 */
            const sameCat = folders.find(function (x) { return canonFolderFor(p, x, '') === targetFolder || canonFolderFor(p, targetFolder, '') === canonFolderFor(p, x, ''); });
            if (sameCat) targetFolder = sameCat;
            else { try { FILES.createFolder(db, p.id, targetFolder, null); } catch (e) {} }
          }
          const target = targetFolder + '/' + f.name;
          const r = FILES.moveFile(db, f.id, target, null);
          if (r && !r.error) {
            state.moved++;
            state.lastMoved = { name: f.name, folder: decision.folder, reason: decision.reason || '' };
            state.lastAt = new Date().toISOString();
            state.decisions.unshift(state.lastMoved);
            state.decisions = state.decisions.slice(0, 10);
            mark('moved', decision.reason || '');
            try {
              if (DB && DB.writeAudit) {
                DB.writeAudit(db, { user: null, action: 'ai.file_classified', projectId: p.id, after: { path: target, reason: decision.reason || '' } });
              }
            } catch (e) {}
          }
        }
      }
    } catch (e) {}
    state.current = '';
    state.running = false;
  }

  async function splitLargeFolders() {
    const projects = db.prepare('SELECT id, name, description FROM projects').all();
    for (const p of projects) {
      const rows = db.prepare("SELECT dir, COUNT(*) c FROM files WHERE project_id = ? AND deleted_at IS NULL AND dir <> '' GROUP BY dir HAVING c >= 4").all(p.id);
      for (const row of rows) {
        const dir = String(row.dir || '');
        if (!dir || dir === INBOX || dir === '99_其他') continue;
        const depth = dir.split('/').length;
        if (depth >= MAX_DEPTH) continue;
        const subCount = foldersOf(p.id).filter((x) => x.startsWith(dir + '/')).length;
        /* 少于 SPLIT_AT 且还没有二级目录时不主动拆；已经开始拆的继续消化 */
        if (row.c < SPLIT_AT && subCount === 0) continue;
        const files = db.prepare('SELECT * FROM files WHERE project_id = ? AND deleted_at IS NULL AND dir = ? ORDER BY created_at LIMIT 8').all(p.id, dir);
        if (files.length < 2) continue;
        const subFolders = foldersOf(p.id).filter((x) => x.startsWith(dir + '/') && x.split('/').length === depth + 1);
        let moved = 0;
        for (const f of files) {
          const text = readText(f);
          if (!text || String(text).trim().length < 4) continue;
          let d = null;
          try {
            d = await qa.classifyFile({
              name: f.name, text: text, folders: subFolders,
              hint: '这是「' + dir + '」目录下的文件。请从现有子目录中选择一个，或提出一个新的二级子目录名（只写子目录名，不要带路径、不要带扩展名）。',
            });
          } catch (e) {}
          if (!d || !d.folder) continue;
          let sub = String(d.folder).replace(/^[\/]+|[\/]+$/g, '').split('/').pop().trim();
          if (!sub || sub.length > 14 || /\./.test(sub)) continue;
          const target = dir + '/' + sub;
          if (foldersOf(p.id).indexOf(target) < 0) { try { FILES.createFolder(db, p.id, target, null); } catch (e) {} }
          const r = FILES.moveFile(db, f.id, target + '/' + f.name, null);
          if (r && !r.error) {
            moved++;
            try { if (DB && DB.writeAudit) DB.writeAudit(db, { user: null, action: 'ai.file_split_second_level', projectId: p.id, after: { from: dir, to: target, name: f.name } }); } catch (e) {}
          }
          if (moved >= 8) break;
        }
        if (moved) {
          state.lastAt = new Date().toISOString();
          state.decisions.unshift({ name: '二级目录拆分', folder: dir, reason: '该目录文件过多，已拆出 ' + moved + ' 个文件到二级目录' });
          state.decisions = state.decisions.slice(0, 10);
        }
      }
    }
  }

  setInterval(function () { tick().then(function () { return splitLargeFolders(); }).catch(function () {}); }, 10000);
  setTimeout(tick, 2500);
  return { state: state, tick: tick };
}

module.exports = { start: start, INBOX: INBOX };
