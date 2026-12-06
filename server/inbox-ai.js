/* 收件箱 AI 分类：拖入的文件先全部进 00_收件箱，后台慢慢读内容再分到合适文件夹 */
const fs = require('fs');
const path = require('path');

const INBOX = '00_收件箱';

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
      const projects = db.prepare('SELECT id FROM projects').all();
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
            const rules = [
              [/(会议|纪要|评审|例会|周会|meeting)/i, '会议'],
              [/(测试|用例|质量|缺陷|bug)/i, '测试'],
              [/(需求|验收|prd|用户故事)/i, '需求'],
              [/(设计|交互|视觉|原型)/, '设计'],
              [/(数据|周报|月报|报表|指标|复盘)/, '数据'],
              [/(合同|报价|付款|发票|财务|预算)/, '财务'],
              [/(交付|终版|素材)/, '交付'],
            ];
            let fb = '';
            for (const r of rules) { if (r[0].test(nm)) { fb = r[1]; break; } }
            if (!fb) {
              mark('skipped', 'AI 无法确定归属，暂存收件箱');
              continue;
            }
            decision = { folder: fb, reason: 'AI 未返回结果，按文件名暂归「' + fb + '」' };
          }
          let targetFolder = canonFolder(decision.folder, f.name);
          if (!targetFolder || targetFolder.indexOf('..') >= 0) targetFolder = '';
          if (targetFolder && folders.indexOf(targetFolder) < 0) {
            /* AI 认为需要新文件夹：创建后再放进去 */
            try { FILES.createFolder(db, p.id, targetFolder, null); } catch (e) {}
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

  setInterval(tick, 10000);
  setTimeout(tick, 2500);
  return { state: state, tick: tick };
}

module.exports = { start: start, INBOX: INBOX };
