/* 收件箱 AI 分类：拖入的文件先全部进 00_收件箱，后台慢慢读内容再分到合适文件夹 */
const fs = require('fs');
const path = require('path');

const INBOX = '00_收件箱';

function start(opts) {
  const { db, DB, FILES, qa } = opts || {};
  if (!db || !FILES || !qa || typeof qa.classifyFile !== 'function') return null;
  const state = { running: false, moved: 0, pending: 0, lastMoved: null, lastAt: null, decisions: [], items: [] };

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

  async function tick() {
    if (state.running) return;
    state.running = true;
    state.pending = 0;
    try {
      const projects = db.prepare('SELECT id FROM projects').all();
      for (const p of projects) {
        const folders = foldersOf(p.id);
        if (!folders.length) continue;
        const inboxFiles = db.prepare("SELECT * FROM files WHERE project_id = ? AND deleted_at IS NULL AND path LIKE ? ORDER BY created_at LIMIT 3")
          .all(p.id, INBOX + '/%');
        state.pending = (state.pending || 0) + inboxFiles.length;
        for (const f of inboxFiles) {
          const text = readText(f);
          const mark = (st2, note) => {
            const it = { id: f.id, name: f.name, state: st2, note: note || '', at: new Date().toISOString() };
            state.items = state.items.filter((x) => x.id !== f.id);
            state.items.unshift(it);
            state.items = state.items.slice(0, 20);
          };
          if (!text || text.length < 20) {
            /* 图片/二进制：按文件名做一次保守判断，判断不了就明确标记“需人工”，不再无限等待 */
            const nm = String(f.name || '').toLowerCase();
            const guess = [
              [/设计|海报|kv|视觉|banner|主图|logo/, '02-创意'],
              [/截图|screenshot|数据|报表|周报|chart|图表/, '04-数据'],
              [/合同|报价|付款|发票|invoice/, '07-财务'],
              [/会议|纪要|评审/, '03-会议'],
            ];
            let target = null;
            for (const g of guess) {
              if (g[0].test(nm) && folders.indexOf(g[1]) >= 0) { target = g[1]; break; }
            }
            if (target) {
              const tr = FILES.moveFile(db, f.id, target + '/' + f.name, null);
              if (tr && !tr.error) {
                state.moved++;
                state.lastMoved = { name: f.name, folder: target, reason: '根据文件名判断（无法读取图片内容）' };
                state.lastAt = new Date().toISOString();
                state.decisions.unshift(state.lastMoved);
                state.decisions = state.decisions.slice(0, 10);
                mark('moved', state.lastMoved.reason);
                try { if (DB && DB.writeAudit) DB.writeAudit(db, { user: null, action: 'ai.file_classified', projectId: p.id, after: { path: target + '/' + f.name, reason: 'filename' } }); } catch (e) {}
                continue;
              }
            }
            mark('manual', '无法读取内容（图片/二进制），需要人工归类');
            try { if (DB && DB.writeAudit) DB.writeAudit(db, { user: null, action: 'ai.file_manual_needed', projectId: p.id, after: { path: f.path } }); } catch (e) {}
            continue;
          }
          mark('reading', 'AI 正在阅读内容');
          let decision = null;
          try { decision = await qa.classifyFile({ name: f.name, text: text, folders: folders }); } catch (e) {}
          if (!decision || !decision.folder || decision.folder === INBOX || folders.indexOf(decision.folder) < 0) {
            mark('manual', decision && decision.reason ? decision.reason : 'AI 无法确定归属，需要人工归类');
            continue;
          }
          const target = decision.folder + '/' + f.name;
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
    state.running = false;
  }

  setInterval(tick, 12000);
  setTimeout(tick, 2500);
  return { state: state, tick: tick };
}

module.exports = { start: start, INBOX: INBOX };
