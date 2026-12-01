'use strict';
/* 项目Git 桌面版 · 主进程
   - 真正的应用窗口（无浏览器、无本地端口）
   - 数据与判定全在本进程，渲染进程只做画面
   - 支持 --screenshot 自动截图（开发用）
*/
const { app, BrowserWindow, ipcMain, Menu, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const engine = require('./engine');
const TPL = require('./export-template');
const RES = require('./resources');
const store = require('./store');
const qa = require('./qa');

const GATE = { autoConf: 0.68, autoMargin: 0.10 };
const SHOT_MODE = process.argv.includes('--screenshot');
const ROOT = path.join(__dirname, '..');

let win = null;
let dataDir = null;

function resolveDataDir() {
  if (app.isPackaged) {
    const d = path.join(app.getPath('userData'), 'data');
    fs.mkdirSync(d, { recursive: true });
    // 首次运行：从 app 内置样例复制
    const seed = path.join(process.resourcesPath, 'data');
    if (!fs.existsSync(path.join(d, 'state.json')) && fs.existsSync(seed)) {
      fs.cpSync(seed, d, { recursive: true });
    }
    return d;
  }
  return path.join(ROOT, 'data');
}

/* ---------------- 业务 ---------------- */

function capture({ text, date }) {
  const st = store.get();
  const { kept, dropped } = engine.segment(text, date || engine.nowISO().slice(0, 10));
  const items = [];
  for (const it of kept) {
    const cls = engine.classify(it, st, GATE);
    const item = {
      id: 'it_' + Math.random().toString(36).slice(2, 8),
      text: it.text, at: it.at || date, speaker: it.speaker,
      placeholders: it.placeholders || [], truncated: !!it.truncated, cls,
    };
    if (cls.action === 'auto') {
      store.pushUndo();
      item.node_id = createNode(item, cls, cls.parent, cls.type, cls.project, cls.placement);
      item.committed = true;
    } else if (cls.action === 'queue') {
      st.queue.push({ id: item.id, text: item.text, at: item.at, speaker: item.speaker, cls });
      item.committed = false;
    }
    items.push(item);
  }
  store.save();
  return { items, dropped, stats: { kept: kept.length, dropped: dropped.length } };
}

function createNode(item, cls, parent, type, project, placement) {
  const st = store.get();
  const id = store.nextId('n');
  let title = item.text.slice(0, 26).replace(/\n/g, ' ').trim();
  if (item.text.length > 26) title += '…';
  const extra = {};
  const t = st.types.find((x) => x.id === type) || { fields: [] };
  for (const f of t.fields || []) {
    if (f.key.includes('负责')) extra[f.key] = item.speaker || '张伟';
    else if (f.key.includes('时间') || f.key.includes('日')) extra[f.key] = (item.at || '').slice(0, 10);
    else if (f.required) extra[f.key] = item.text.slice(0, 60);
  }
  const node = {
    id, project, type, title, summary: item.text.slice(0, 80),
    content_at: (item.at || engine.nowISO()).slice(0, 10),
    ingest_at: engine.nowISO(), status: 'active',
    confidence: cls.confidence ?? 0.8, auto: true, placement,
    source: { file: null, locator: null, excerpt: item.text },
    extra, parent: parent || null,
  };
  st.nodes.push(node);
  if (parent) st.edges.push({ from: id, to: parent, kind: placement === 'attach' ? 'attach' : 'derived' });
  return id;
}

function place({ item, parent, project, type, placement, new_node_title, confidence }) {
  store.pushUndo();
  const st = store.get();
  const it = Object.assign({}, item);
  if (new_node_title) it.text = new_node_title + ' ' + (it.text || '');
  const nid = createNode(it, { confidence: confidence ?? 0.8 }, parent,
    type || (item.cls && item.cls.type) || 'plan',
    project || (item.cls && item.cls.project) || st.projects[0].id,
    placement || (item.cls && item.cls.placement) || 'grow');
  st.queue = st.queue.filter((q) => q.id !== item.id);
  st.choices.push({
    text: (item.text || '').slice(0, 120), project, type, parent, at: engine.nowISO(),
  });
  store.save();
  return { node_id: nid };
}

function edit(p) {
  store.pushUndo();
  const st = store.get();
  const n = store.nodeById(p.id);
  if (p.op === 'reparent' && n) {
    st.edges = st.edges.filter((e) => !(e.from === p.id && (e.kind === 'derived' || e.kind === 'attach')));
    if (p.parent) st.edges.push({ from: p.id, to: p.parent, kind: 'derived' });
    n.parent = p.parent || null;
  } else if (p.op === 'retype' && n) n.type = p.type;
  else if (p.op === 'status' && n) n.status = p.status;
  else if (p.op === 'summary' && n) n.summary = p.summary;
  else if (p.op === 'title' && n) n.title = p.title;
  else if (p.op === 'delete' && n) n.status = 'deleted';
  else if (p.op === 'supersede' && n) {
    st.edges.push({ from: p.id, to: p.old, kind: 'supersedes' });
    const o = store.nodeById(p.old);
    if (o) o.status = 'superseded';
  }
  st.edits.push({ op: p.op, id: p.id, at: engine.nowISO() });
  store.save();
  return { ok: true };
}

function addType({ name, fields, color }) {
  store.pushUndo();
  const st = store.get();
  const t = { id: 't_' + (st.types.length + 1), name, color: color || '#c9942f', fields: fields || [] };
  st.types.push(t);
  store.save();
  return { type: t };
}

function search({ q }) {
  const st = store.get();
  const hits = engine.search(q, st);
  return { hits, trace: engine.buildTrace(q, hits, st), neighbors: neighborsOf(hits) };
}

function neighborsOf(hits) {
  if (!hits.length) return [];
  const st = store.get();
  const main = hits[0].id;
  const out = [];
  st.edges.forEach((e) => {
    if (e.from === main) out.push(e.to);
    else if (e.to === main) out.push(e.from);
  });
  return [...new Set(out)];
}

/* 打开原文并定位 */
function openFile({ nodeId }) {
  const n = store.nodeById(nodeId);
  if (!n || !n.source || !n.source.file) return { error: '该节点没有关联文件' };
  const name = n.source.file;
  const full = path.join(store.filesDir(), name);
  if (!fs.existsSync(full)) return { error: '文件不存在：' + name };
  const loc = n.source.locator || {};

  if (loc.kind === 'pdf') {
    return renderPdfPage(full, name, loc);
  }
  const text = fs.readFileSync(full, 'utf8');
  return { kind: 'text', name, text, start: loc.start ?? null, end: loc.end ?? null };
}

function renderPdfPage(full, name, loc) {
  return new Promise((resolve) => {
    const page = loc.page || 1;
    const out = path.join(os.tmpdir(), 'pg-' + Date.now());
    execFile('pdftoppm', ['-png', '-r', '110', '-f', String(page), '-l', String(page), '-singlefile', full, out],
      { timeout: 20000 }, (err) => {
        const png = out + '.png';
        if (err || !fs.existsSync(png)) {
          return resolve({ kind: 'text', name, text: '（PDF 渲染需要 poppler 的 pdftoppm；当前不可用）' });
        }
        const b64 = fs.readFileSync(png).toString('base64');
        fs.unlink(png, () => {});
        resolve({
          kind: 'pdf', name, page, image: 'data:image/png;base64,' + b64,
          rect: loc.rect || null,
        });
      });
  });
}

/* git：只读 */
function gitSync({ repo } = {}) {
  const st = store.get();
  const candidates = [
    repo,
    path.join(dataDir, 'demo-repo'),
  ].filter(Boolean);
  const target = candidates.find((d) => fs.existsSync(path.join(d, '.git'))) || candidates[0];
  if (!fs.existsSync(path.join(target, '.git'))) return { error: '不是 git 仓库：' + target };
  store.pushUndo();

  const run = (args) => new Promise((res) => {
    execFile('git', args, { cwd: target, maxBuffer: 32 * 1024 * 1024, timeout: 30000 },
      (err, stdout) => res(err ? '' : stdout));
  });

  return run(['log', '--all', '--date=iso-strict', '--pretty=format:%H%x1f%P%x1f%an%x1f%aI%x1f%s%x1e'])
    .then(async (out) => {
      let proj = st.projects.find((p) => p.id === 'p_code');
      if (!proj) {
        proj = { id: 'p_code', name: 'code · 定价服务', lane: 3, color: '#7d8b99', keywords: [] };
        st.projects.push(proj);
      }
      const shaMap = {};
      let added = 0;
      for (const rec of out.split('\x1e')) {
        const line = rec.trim();
        if (!line) continue;
        const [sha, parents, author, date, subject] = line.split('\x1f');
        if (!sha) continue;
        const id = 'g_' + sha.slice(0, 7);
        shaMap[sha] = id;
        if (store.nodeById(id)) continue;
        st.nodes.push({
          id, project: 'p_code', type: 'version', title: (subject || '').slice(0, 40),
          summary: '提交', content_at: (date || '').slice(0, 10), ingest_at: engine.nowISO(),
          status: 'active', confidence: 1, auto: false, placement: 'grow',
          source: { file: null, locator: null, excerpt: subject || '' },
          extra: { 发布号: sha.slice(0, 7) }, parent: null, _parents: (parents || '').split(' ').filter(Boolean),
        });
        added++;
      }
      for (const n of st.nodes) {
        if (!n.id.startsWith('g_') || !n._parents) continue;
        n._parents.forEach((p, i) => {
          if (shaMap[p] && !st.edges.some((e) => e.from === n.id && e.to === shaMap[p])) {
            st.edges.push({ from: n.id, to: shaMap[p], kind: 'derived' });
          }
          if (i === 0) n.parent = shaMap[p];
        });
      }
      const tags = await run(['tag', '--list', '--format=%(refname:short)|%(creatordate:iso)']);
      for (const line of tags.split('\n')) {
        if (!line.includes('|')) continue;
        const [nm, created] = line.split('|');
        const id = 'tag_' + nm;
        if (store.nodeById(id)) continue;
        st.nodes.push({
          id, project: 'p_code', type: 'version', title: 'tag ' + nm, summary: '发布里程碑',
          content_at: (created || '').slice(0, 10), ingest_at: engine.nowISO(),
          status: 'active', confidence: 1, auto: false, placement: 'grow',
          source: { file: null, locator: null, excerpt: 'tag ' + nm },
          extra: { 发布号: nm }, parent: null,
        });
        added++;
      }
      store.save();
      return { added, total: st.nodes.filter((n) => n.project === 'p_code').length };
    });
}

/* ---------------- 窗口 ---------------- */

function normalizeBaseURL(u) {
  const s = String(u || '').trim();
  if (!s) return s;
  // 历史错误地址迁移（我早期猜错的）
  if (/api\.opencode\.ai/i.test(s)) return 'https://opencode.ai/zen/v1';
  return s;
}

function createWindow() {
  const SHOT = process.argv.includes('--screenshot');
  win = new BrowserWindow({
    width: SHOT ? 1600 : 1440, height: SHOT ? 1000 : 900, minWidth: 960, minHeight: 640,
    backgroundColor: '#141519',
    title: '项目Git',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    show: false,
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.loadFile(path.join(__dirname, 'web', 'index.html'));
  win.once('ready-to-show', () => {
    win.show();
    if (SHOT_MODE) {
      const curProjectName = () => (process.argv.find((a) => a.startsWith('--project=')) || '--project=p_relay').split('=')[1];
      setTimeout(async () => {
        try {
          const e1 = await win.webContents.executeJavaScript('JSON.stringify({err: window.__err||null})');
          fs.writeFileSync(path.join(ROOT, 'docs', 'err.txt'), e1);
        } catch (e) {}
        if (process.argv.includes('--fitonly')) {
          await new Promise(r => setTimeout(r, 2500));
          try { await win.webContents.executeJavaScript('fit(); draw();'); } catch(e) {}
          await new Promise(r => setTimeout(r, 800));
        }
        if (process.argv.includes('--preview')) {
          await new Promise(r => setTimeout(r, 900));
          try {
            await win.webContents.executeJavaScript('curProject="p_relay";rebuild();');
            await new Promise(r => setTimeout(r, 900));
            await win.webContents.executeJavaScript('(function(){var d=ns.filter(function(x){return x.n.source&&x.n.source.file})[0];select(d.id);openPreview(d.n);return d.id;})()');
          } catch(e) {}
          await new Promise(r => setTimeout(r, 1600));
        }
        if (process.argv.includes('--previewpdf')) {
          await new Promise(r => setTimeout(r, 900));
          try {
            await win.webContents.executeJavaScript('curProject="p_relay";rebuild();');
            await new Promise(r => setTimeout(r, 800));
            await win.webContents.executeJavaScript('select("r_pdf");openPreview(S.nodes.find(function(n){return n.id==="r_pdf"}));');
          } catch(e) {}
          await new Promise(r => setTimeout(r, 2000));
        }
        const dumpArg = process.argv.find((a) => a.startsWith('--dump'));
        if (dumpArg) {
          await new Promise(r => setTimeout(r, 1100));
          try {
            const j = await win.webContents.executeJavaScript('JSON.stringify({items:model.items.map(i=>({id:i.id,kind:i.kind,x:i.x,y:i.y,w:i.w,h:i.h,row:i.row})),boxes:model.boxes.map(b=>({top:b.top,h:b.h,w:b.w,ownerId:b.ownerId})),rows:model.rowInfo.map(r=>({y:r.y,h:r.h,halfBelow:r.halfBelow}))})');
            const outDir = path.join(ROOT, 'temp', 'layout-dumps');
            fs.mkdirSync(outDir, { recursive: true });
            fs.writeFileSync(path.join(outDir, curProjectName() + '.json'), j);
          } catch(e) {}
          await new Promise(r => setTimeout(r, 200));
        }
        if (process.argv.includes('--panel')) {
          await new Promise(r => setTimeout(r, 900));
          try {
            await win.webContents.executeJavaScript('curProject="p_relay";rebuild();');
            await new Promise(r => setTimeout(r, 700));
            await win.webContents.executeJavaScript('const n0=S.nodes.find(function(x){return x.project===curProject&&x.status!=="deleted"}); if(n0){select(n0.id); if(window.switchRight) switchRight("detail");}"ok"');
          } catch(e) {}
          await new Promise(r => setTimeout(r, 1200));
        }
        if (process.argv.includes('--demo')) {
          await new Promise(r => setTimeout(r, 900));
          try { await win.webContents.executeJavaScript('curProject="p_demo";rebuild();fit();'); } catch(e) {}
          await new Promise(r => setTimeout(r, 900));
        }
        if (process.argv.includes('--ask')) {
          await new Promise(r => setTimeout(r, 900));
          try {
            await win.webContents.executeJavaScript('curProject="p_relay";rebuild();');
            await new Promise(r => setTimeout(r, 600));
            await win.webContents.executeJavaScript('openAsk("为什么放弃微调小模型？现在还有效吗？");');
            await new Promise(r => setTimeout(r, 500));
            await win.webContents.executeJavaScript('submitAsk();');
          } catch(e) {}
          await new Promise(r => setTimeout(r, 1500));
        }
        if (process.argv.includes('--settings')) {
          await new Promise(r => setTimeout(r, 1000));
          try { await win.webContents.executeJavaScript('openSettings();'); } catch(e) {}
          await new Promise(r => setTimeout(r, 900));
        }
        const pj = (process.argv.find((a) => a.startsWith('--project=')) || '').split('=')[1];
        if (pj) {
          await new Promise(r => setTimeout(r, 900));
          try { await win.webContents.executeJavaScript(`curProject="${pj}";rebuild();fit();`); } catch(e) {}
          await new Promise(r => setTimeout(r, 900));
        }
        if (process.argv.includes('--relay')) {
          await new Promise(r => setTimeout(r, 800));
          try { await win.webContents.executeJavaScript('curProject="p_relay";rebuild();'); } catch(e) {}
          await new Promise(r => setTimeout(r, 1800));
        }
        if (process.argv.includes('--drawer')) {
          await new Promise(r => setTimeout(r, 1200));
          try {
            const r2 = await win.webContents.executeJavaScript('(function(){try{select((ns.find(function(x){return S.edges.some(function(e){return e.kind==="uses"&&(e.from===x.id||e.to===x.id)})})||ns[0]).id);return "ok";}catch(e){return "ERR:"+e.message}})()');
            fs.writeFileSync(path.join(ROOT, 'docs', 'dbg2.txt'), String(r2));
          } catch(e) { fs.writeFileSync(path.join(ROOT, 'docs', 'dbg2.txt'), 'EXE:' + e.message); }
          await new Promise(r => setTimeout(r, 700));
        }
        const img = await win.webContents.capturePage();
        const outPng = path.join(ROOT, 'docs', 'app-shot.png');
        fs.mkdirSync(path.dirname(outPng), { recursive: true });
        fs.writeFileSync(outPng, img.toPNG());
        console.log('shot saved', outPng);
        app.quit();
      }, 2600);
    }
  });
  win.on('closed', () => { win = null; });
}

function buildMenu() {
  const send = (ch, payload) => win && win.webContents.send(ch, payload);
  const tpl = [
    {
      label: '文件',
      submenu: [
        { label: '重新载入数据', accelerator: 'CmdOrCtrl+R', click: () => { store.load(); send('reload'); } },
        { label: '打开数据目录', click: () => shell.openPath(store.dataDir()) },
        {
          label: '重置为演示数据', click: async () => {
            const { response } = await dialog.showMessageBox(win, {
              type: 'warning', buttons: ['取消', '重置'], defaultId: 0,
              message: '重置会把当前 data/state.json 换成演示数据（原文件备份为 state.bak.json）',
            });
            if (response !== 1) return;
            const src = path.join(__dirname, 'seed', 'state.json');
            const dst = path.join(store.dataDir(), 'state.json');
            if (fs.existsSync(dst)) fs.copyFileSync(dst, dst.replace('.json', '.bak.json'));
            if (fs.existsSync(src) && src !== dst) fs.copyFileSync(src, dst);
            store.load(); send('reload');
          },
        },
        { type: 'separator' },
        { role: 'quit', label: '退出' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '放大', accelerator: 'CmdOrCtrl+=', click: () => send('zoom', 1) },
        { label: '缩小', accelerator: 'CmdOrCtrl+-', click: () => send('zoom', -1) },
        { label: '适应窗口', accelerator: 'F', click: () => send('fit') },
        { type: 'separator' },
        { label: '调整模式', accelerator: 'E', click: () => send('toggle-edit') },
        { role: 'toggleDevTools', label: '开发者工具' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '关于项目Git', click: () => dialog.showMessageBox(win, {
            type: 'info', title: '项目Git',
            message: '项目Git · 团队知识的时间轴',
            detail: '代码有 git，项目也该有。\n\n任何输入丢进来，自己判断属于哪个项目、挂到哪个节点；\n想找什么，一句话，镜头推过去。',
          }),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(tpl));
}

/* ---------------- IPC ---------------- */

function registerIpc() {
  ipcMain.handle('state:get', () => store.get());
  ipcMain.handle('capture', (e, p) => capture(p));
  ipcMain.handle('place', (e, p) => place(p));
  ipcMain.handle('edit', (e, p) => edit(p));
  ipcMain.handle('undo', () => ({ ok: store.undo() }));
  ipcMain.handle('redo', () => ({ ok: store.redo() }));
  ipcMain.handle('type:add', (e, p) => addType(p));
  ipcMain.handle('git:sync', (e, p) => gitSync(p || {}));
  ipcMain.handle('search', (e, p) => search(p));
  ipcMain.handle('file:open', (e, p) => openFile(p));
  ipcMain.handle('shell:open', (e, p) => shell.openPath(p));
  ipcMain.handle('file:reveal', async (e, p) => {
    const n = store.nodeById(p.nodeId);
    if (!n || !n.source || !n.source.file) return { error: '没有关联文件' };
    const full = path.join(store.filesDir(), n.source.file);
    if (!fs.existsSync(full)) return { error: '文件不存在：' + n.source.file };
    shell.showItemInFolder(full);
    return { ok: true, path: full };
  });

  qa.init(store, engine);
  const ingest = require('./ingest');
  ipcMain.handle('ingest:batch', async (e, p) => {
    try {
      const r = ingest.apply((p && p.batch) || {}, store, { dryRun: !!(p && p.dryRun) });
      return { ok: true, ...r };
    } catch (err) { return { ok: false, error: String(err.message || err) }; }
  });
  ipcMain.handle('ingest:schema', async () => ({ ok: true, schema: ingest.schemaText() }));
  ipcMain.handle('qa:ask', async (e, p) => qa.ask((p && p.q) || ''));
  ipcMain.handle('qa:info', async () => qa.describe());

  ipcMain.handle('pdf:open', async (e, p) => {
    const n = store.nodeById(p.nodeId);
    if (!n || !n.source || !n.source.file) return { error: '没有关联文件' };
    const full = path.join(store.filesDir(), n.source.file);
    if (!fs.existsSync(full)) return { error: '文件不存在：' + n.source.file };
    if (path.extname(n.source.file).toLowerCase() !== '.pdf') return { error: '不是 PDF 文件' };
    const loc = n.source.locator || {};
    const q = new URLSearchParams({
      file: 'file:///' + full.replace(/\\/g, '/'),
      name: n.source.file,
      page: String(loc.page || 1),
    });
    if (Array.isArray(loc.rect)) q.set('rect', loc.rect.join(','));
    const w = new BrowserWindow({
      width: 1000, height: 860, parent: win, backgroundColor: '#525659',
      title: n.source.file, autoHideMenuBar: true,
      webPreferences: { offscreen: false },
    });
    w.loadURL('file://' + path.join(__dirname, 'web', 'pdf.html') + '?' + q.toString());
    return { ok: true };
  });

  ipcMain.handle('qa:config', async () => {
    try {
      const f = path.join(store.dataDir(), 'qa_config.json');
      if (fs.existsSync(f)) {
        const c = JSON.parse(fs.readFileSync(f, 'utf8'));
        const nb = normalizeBaseURL(c.baseURL || c.base);
        if (nb && nb !== (c.baseURL || c.base)) { c.baseURL = nb; fs.writeFileSync(f, JSON.stringify(c, null, 2)); }
      }
    } catch (x) {}
    const qa = require('./qa');
    let models = [];
    try { const c2 = JSON.parse(fs.readFileSync(path.join(store.dataDir(), 'qa_config.json'), 'utf8')); models = c2.models || []; } catch (x) {}
    return { ok: true, ...qa.configForUi(), models };
  });

  ipcMain.handle('qa:config:set', async (e, p) => {
    const file = path.join(store.dataDir(), 'qa_config.json');
    let c = {};
    try { if (fs.existsSync(file)) c = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (x) {}
    if (p.baseURL) c.baseURL = normalizeBaseURL(String(p.baseURL).trim());
    if (p.model) c.model = String(p.model).trim();
    if (Array.isArray(p.models)) c.models = p.models.map((x) => (typeof x === 'string' ? { id: x } : x)).filter((x) => x && x.id).slice(0, 40);
    if (typeof p.apiKey === 'string') c.apiKey = p.apiKey.trim();
    fs.writeFileSync(file, JSON.stringify(c, null, 2));
    return { ok: true };
  });

  ipcMain.handle('project:create', async (e, p) => {
    const name = String((p && p.name) || '').trim();
    if (!name) return { error: '项目名不能为空' };
    const st = store.get();
    if (st.projects.some((x) => x.name === name)) return { error: '已有同名项目' };
    const id = 'p_' + name.toLowerCase().replace(/[^\w\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) + '_' + Date.now().toString(36).slice(-4);
    st.projects.push({ id, name });
    store.save();
    return { ok: true, id, name };
  });

  ipcMain.handle('project:delete', async (e, p) => {
    const id = String((p && p.id) || '');
    const st = store.get();
    const proj = st.projects.find((x) => x.id === id);
    if (!proj) return { error: '项目不存在' };
    const ids = new Set(st.nodes.filter((n) => n.project === id).map((n) => n.id));
    const n0 = st.nodes.length, e0 = st.edges.length;
    st.nodes = st.nodes.filter((n) => n.project !== id);
    st.edges = st.edges.filter((x) => !ids.has(x.from) && !ids.has(x.to));
    st.projects = st.projects.filter((x) => x.id !== id);
    try { fs.writeFileSync(path.join(store.dataDir(), 'state.before-delete.json'), JSON.stringify(st, null, 1)); } catch (x) {}
    store.save();
    return { ok: true, name: proj.name, removedNodes: n0 - st.nodes.length, removedEdges: e0 - st.edges.length };
  });

  // ---------- 资源层 ----------
  let resRepo = null;
  function repo() {
    if (!resRepo) resRepo = RES.makeRepo(RES.createLocalStorage(store.dataDir(), path.join(store.dataDir(), 'files')));
    return resRepo;
  }

  try { require('./qa').setResourceRepo(repo); } catch (x) {}

  ipcMain.handle('resource:scan', async (e, p) => {
    const st = RES.createLocalStorage(store.dataDir());
    const r = await st.scan(p && p.root, { limit: (p && p.limit) || 3000 });
    if (r.error) return { error: r.error };
    return r;
  });

  ipcMain.handle('resource:register', async (e, p) => {
    const items = (p && p.items) || [];
    const out = [];
    for (const it of items) {
      out.push(repo().add(Object.assign({ project: p.project }, it)));
    }
    return { ok: true, added: out.length, items: out.map((x) => x.id) };
  });

  ipcMain.handle('resource:list', async (e, p) => ({ items: repo().list(p && p.project) }));

  ipcMain.handle('resource:attach', async (e, p) => repo().attach({ projectId: p.projectId, nodeId: p.nodeId, resourceId: p.resourceId, locator: p.locator, excerpt: p.excerpt }));
  ipcMain.handle('resource:detach', async (e, p) => repo().detach({ nodeId: p.nodeId, resourceId: p.resourceId, refId: p.refId }));

  ipcMain.handle('resource:refs', async (e, p) => ({ refs: repo().refsOf(p || {}) }));

  ipcMain.handle('resource:snapshot', async () => repo().snapshot());

  ipcMain.handle('resource:integrity', async () => ({
    errors: repo().integrity(store.get().nodes),
  }));

  ipcMain.handle('resource:coverage', async (e, p) => repo().coverage(p && p.project));
  ipcMain.handle('resource:verify', async (e, p) => repo().verify(p && p.project));

  ipcMain.handle('tree:export', async (e, p) => {
    try {
      const dir = path.join(store.dataDir(), 'exports');
      fs.mkdirSync(dir, { recursive: true });
      const tplPath = path.join(store.dataDir(), 'export_template.json');
      let raw = null;
      try { raw = JSON.parse(fs.readFileSync(tplPath, 'utf8')); } catch (x) { raw = null; }
      if (!raw) { try { fs.writeFileSync(tplPath, JSON.stringify(TPL.DEFAULT_TEMPLATE, null, 1), 'utf8'); } catch (x) {} }
      const out = TPL.render(p.model, raw);
      const base = String((p && p.project) || 'project').replace(/[^\w\u4e00-\u9fa5-]+/g, '_');
      fs.writeFileSync(path.join(dir, base + '.md'), out.md, 'utf8');
      fs.writeFileSync(path.join(dir, base + '.json'), out.json, 'utf8');

      // 资源清单（人看 md / 机读 json），与主文档分离，避免破坏固定模板
      try {
        const cov = repo().coverage(p.project);
        const items = repo().list(p.project);
        const lines = [];
        lines.push('# ' + (p.model && p.model.project ? p.model.project.name : p.project) + ' · 资源清单');
        lines.push('');
        lines.push('- 文件总数：' + cov.total + ' · 已引用 ' + cov.used + ' · 孤儿 ' + cov.orphan + ' · 引用边 ' + cov.refs);
        lines.push('- 覆盖率：' + (cov.ratio == null ? '—' : Math.round(cov.ratio * 100) + '%'));
        lines.push('');
        lines.push('| 文件 | 大小 | 引用 | 状态 |');
        lines.push('| --- | --- | --- | --- |');
        items.forEach((x) => {
          const used = (repo().refsOf({ resourceId: x.id }) || []).length;
          lines.push('| ' + x.name + ' | ' + Math.max(1, Math.round((x.size || 0) / 1024)) + ' KB | ' + used + ' | ' + (used ? '已引用' : '孤儿') + ' |');
        });
        fs.writeFileSync(path.join(dir, base + '.manifest.md'), lines.join('\n') + '\n', 'utf8');
        fs.writeFileSync(path.join(dir, base + '.manifest.json'), JSON.stringify({
          project: p.project,
          generatedAt: new Date().toISOString(),
          coverage: { total: cov.total, used: cov.used, orphan: cov.orphan, refs: cov.refs, ratio: cov.ratio },
          items: items.map((x) => ({
            id: x.id, name: x.name, relPath: x.relPath, size: x.size, sha256: x.sha256,
            origin: x.origin, revisions: (x.revisions || []).length,
            refs: repo().refsOf({ resourceId: x.id }).map((r) => r.nodeId),
          })),
        }, null, 1), 'utf8');
      } catch (e) { /* 资源层不可用时不阻断导出 */ }
      return { ok: true, dir, md: base + '.md', json: base + '.json', sections: out.template.sections.filter((s) => s.enabled).map((s) => s.key) };
    } catch (x) { return { error: x.message }; }
  });

  ipcMain.handle('ai:models', async (e, p) => {
    const cfgFile = path.join(store.dataDir(), 'qa_config.json');
    let cfg = {};
    try { if (fs.existsSync(cfgFile)) cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch (x) {}
    let base = normalizeBaseURL(String((p && p.base) || cfg.baseURL || cfg.base || '')).replace(/\/+$/, '');
    let key = String((p && p.key) || '').trim();
    if (!key || key.startsWith('已保存') || key.includes('****')) key = String(cfg.apiKey || process.env.PG_QA_API_KEY || '').trim();
    if (!/^https?:\/\//i.test(base)) base = 'https://' + base;
    if (base === 'https://') return { error: '缺少接口地址，且本地没有保存过' };

    // 候选路径：不同厂商的 /models 位置不一样（有的带版本号，有的不带）
    const cands = [];
    cands.push(base + '/models');
    const noVer = base.replace(/\/v\d+$/i, '');
    if (noVer !== base) cands.push(noVer + '/models');
    if (/opencode\.ai/i.test(base)) cands.push('https://opencode.ai/zen/v1/models');
    const withV1 = base + '/v1/models';
    if (!/\/v\d+$/i.test(base)) cands.push(withV1);

    const tryOne = (url) => new Promise((resolve) => {
      const http = require(/^http:/i.test(url) ? 'http' : 'https');
      const headers = { Accept: 'application/json' };
      if (key) headers.Authorization = 'Bearer ' + key;
      const req = http.get(url, { headers, timeout: 15000 }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { buf += c; });
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return resolve({ url, error: 'HTTP ' + res.statusCode + ' ' + buf.slice(0, 120) });
          }
          try {
            const j = JSON.parse(buf);
            const arr = j.data || j.models || j.result || [];
            const models = arr.map((x) => {
              if (typeof x === 'string') return { id: x, name: x, vision: false, text: true, context: null };
              const inp = (x.modalities && x.modalities.input) || [];
              const ctx = (x.limit && (x.limit.context || x.limit.input)) || x.context_length || null;
              return {
                id: x.id || x.name || x.model,
                name: x.name || x.id,
                vision: inp.includes('image'),
                text: inp.includes('text') || inp.length === 0,
                context: ctx,
                reasoning: !!(x.capabilities && x.capabilities.reasoning && x.capabilities.reasoning.supported),
              };
            }).filter((x) => x && x.id);
            resolve(models.length ? { url, models } : { url, error: '返回里没有模型字段' });
          } catch (x) { resolve({ url, error: '返回不是 JSON：' + buf.slice(0, 80) }); }
        });
      });
      req.on('timeout', () => { req.destroy(); resolve({ url, error: '超时（15s）' }); });
      req.on('error', (x) => resolve({ url, error: x.message }));
    });

    const tried = [];
    for (const url of cands) {
      const r = await tryOne(url);
      tried.push({ url, error: r.error || null });
      if (r.models) return { ok: true, url, models: r.models, tried };
    }
    return { error: tried.map((t) => t.url + ' → ' + t.error).join('；'), tried };
  });

  ipcMain.handle('export:template', async () => {
    const tplPath = path.join(store.dataDir(), 'export_template.json');
    try { return { template: TPL.normalize(JSON.parse(fs.readFileSync(tplPath, 'utf8'))) }; }
    catch (x) { return { template: TPL.DEFAULT_TEMPLATE }; }
  });

  ipcMain.handle('export:template:set', async (e, p) => {
    const tplPath = path.join(store.dataDir(), 'export_template.json');
    const tpl = TPL.normalize(p && p.template);
    const errs = TPL.validate(tpl);
    if (errs.length) return { error: errs.join('; ') };
    fs.writeFileSync(tplPath, JSON.stringify(tpl, null, 1), 'utf8');
    return { ok: true, template: tpl };
  });

  ipcMain.handle('state:clear', async () => {
    const st = store.get();
    const n0 = st.nodes.length;
    try { fs.writeFileSync(path.join(store.dataDir(), 'state.before-clear.json'), JSON.stringify(st, null, 1)); } catch (x) {}
    st.projects = []; st.nodes = []; st.edges = [];
    store.save();
    return { ok: true, removedNodes: n0 };
  });

  ipcMain.handle('state:reset', async () => {
    const src = path.join(ROOT, 'desktop', 'seed', 'state.json');
    const dst = path.join(store.dataDir(), 'state.json');
    if (!fs.existsSync(src)) return { error: '没有种子数据' };
    try { fs.copyFileSync(dst, path.join(store.dataDir(), 'state.bak.json')); } catch (x) {}
    fs.copyFileSync(src, dst);
    store.load();          // 关键：重置后要把内存里的状态也换掉
    return { ok: true, nodes: store.get().nodes.length };
  });

  ipcMain.handle('file:preview', async (e, p) => {
    const n = store.nodeById(p.nodeId);
    if (!n || !n.source || !n.source.file) return { error: '没有关联文件' };
    const name = n.source.file;
    const full = path.join(store.filesDir(), name);
    if (!fs.existsSync(full)) return { error: '文件不存在：' + name };
    const loc = n.source.locator || {};
    const ext = path.extname(name).toLowerCase();
    const IMG = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'];
    try {
      if (IMG.includes(ext)) {
        const b64 = fs.readFileSync(full).toString('base64');
        const mime = ext === '.svg' ? 'image/svg+xml' : 'image/' + ext.slice(1).replace('jpg', 'jpeg');
        return { kind: 'image', name, dataUrl: 'data:' + mime + ';base64,' + b64, rect: loc.rect || null };
      }
      if (ext === '.docx' || ext === '.xlsx') {
        const b64 = fs.readFileSync(full).toString('base64');
        return { kind: ext === '.docx' ? 'docx' : 'xlsx', name, dataUrl: 'data:application/octet-stream;base64,' + b64 };
      }
      if (ext === '.pdf') {
        const b64 = fs.readFileSync(full).toString('base64');
        return { kind: 'pdf', name, dataUrl: 'data:application/pdf;base64,' + b64, page: loc.page || 1, rect: loc.rect || null };
      }
      const text = fs.readFileSync(full, 'utf8');
      const CODE = ['.c', '.h', '.py', '.js', '.ts', '.json', '.yaml', '.yml', '.sh', '.java', '.cpp', '.rs', '.go', '.sql', '.ini', '.toml'];
      const kind = ext === '.md' ? 'markdown' : (CODE.includes(ext) ? 'code' : 'text');
      return { kind, name, text, start: loc.start ?? null, end: loc.end ?? null, excerpt: n.source.excerpt || '' };
    } catch (err) {
      return { error: String(err && err.message || err) };
    }
  });

  /* ---------------- AI 指令总线 ----------------
     渲染进程（或未来的 MCP/自动化脚本）统一走这里：
     ai:exec({ cmd, args }) -> { ok, data } | { ok:false, error }
     支持的 cmd 在 web/app.js 的 AI_COMMANDS 里注册。               */
  ipcMain.handle('ai:exec', async (e, p) => {
    try {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) return { ok: false, error: '没有窗口' };
      const payload = JSON.stringify((p && p.args) || {});
      const script = 'window.__PG__.exec(' + JSON.stringify(p && p.cmd) + ',' + payload + ')';
      const data = await win.webContents.executeJavaScript(script, true);
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('file:openExtern', async (e, p) => {
    const n = store.nodeById(p.nodeId);
    if (!n || !n.source || !n.source.file) return { error: '没有关联文件' };
    const full = path.join(store.filesDir(), n.source.file);
    if (!fs.existsSync(full)) return { error: '文件不存在：' + full };
    const err = await shell.openPath(full);
    return err ? { error: err } : { ok: true, path: full };
  });
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(), dataDir: store.dataDir(), packaged: app.isPackaged,
  }));
}

try { app.setAppUserModelId('com.projectgit.app'); } catch (e) {}

app.whenReady().then(() => {
  dataDir = resolveDataDir();
  store.init(dataDir);
  store.load();
  registerIpc();
  buildMenu();
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
