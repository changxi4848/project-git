'use strict';
/* pg-api.js —— 统一操作接口（给未来的 AI 用）
   设计：所有用户能做的操作，都能通过 PGApi.call(name, args) 完成。
   返回统一结构 { ok, data?, error? }，不抛异常。
*/
(function (global) {
  const REG = new Map();

  function reg(name, desc, args, handler) {
    REG.set(name, { name, desc, args, handler });
  }

  async function call(name, args) {
    const item = REG.get(name);
    if (!item) return { ok: false, error: '未注册的操作: ' + name };
    try {
      const data = await item.handler(args || {});
      return { ok: true, data };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  function list() {
    return [...REG.values()].map((r) => ({ name: r.name, desc: r.desc, args: r.args }));
  }

  /* ================= 项目 ================= */
  reg('project.list', '列出所有项目', {}, () => S.projects.map((p) => ({
    id: p.id, name: p.name, nodes: S.nodes.filter((n) => n.project === p.id && n.status !== 'deleted').length,
  })));

  reg('project.current', '当前项目', {}, () => ({ id: curProject }));

  reg('project.switch', '切换项目', { id: 'string' }, async ({ id }) => {
    if (!S.projects.some((p) => p.id === id)) throw new Error('项目不存在');
    setProject(id);
    return { id };
  });

  reg('project.create', '新建项目', { name: 'string' }, async ({ name }) => {
    const r = await window.api.createProject({ name });
    if (r.error) throw new Error(r.error);
    S = await window.api.state();
    setProject(r.id);
    return r;
  });

  reg('project.delete', '删除项目（含条目）', { id: 'string' }, async ({ id }) => {
    const r = await window.api.deleteProject({ id });
    if (r.error) throw new Error(r.error);
    S = await window.api.state();
    curProject = (S.projects[0] || {}).id || null;
    renderTabs(); rebuild(true);
    return r;
  });

  /* ================= 节点 ================= */
  reg('node.list', '列出当前项目的节点', {}, () => S.nodes
    .filter((n) => n.project === curProject && n.status !== 'deleted')
    .map((n) => ({ id: n.id, title: n.title, type: n.type, status: n.status, date: n.content_at, parent: n.parent || null })));

  reg('node.get', '取单个节点', { id: 'string' }, ({ id }) => {
    const n = S.nodes.find((x) => x.id === id);
    if (!n) throw new Error('节点不存在');
    return JSON.parse(JSON.stringify(n));
  });

  reg('node.add', '新增节点', { parent: 'string?', title: 'string', type: 'string?', summary: 'string?', date: 'string?' },
    async ({ parent, title, type, summary, date }) => {
      const r = PGTree.addChild(parent || (S.nodes.find((n) => n.project === curProject) || {}).id, {
        title: title || '新节点', type: type || 'decision', summary: summary || '',
        content_at: date || new Date().toISOString().slice(0, 10),
      });
      if (r.error) throw new Error(r.error);
      rebuild(true);
      return r;
    });

  reg('node.update', '改节点字段（title/type/status/summary/branch）', { id: 'string', patch: 'object' },
    async ({ id, patch }) => {
      const n = S.nodes.find((x) => x.id === id);
      if (!n) throw new Error('节点不存在');
      Object.assign(n, patch || {});
      rebuild(true);
      return { id };
    });

  reg('node.remove', '删除节点（无子节点）', { id: 'string' }, ({ id }) => {
    const r = PGTree.remove(id);
    if (r.error) throw new Error(r.error);
    return r;
  });

  reg('node.reparent', '改父节点', { id: 'string', parent: 'string' }, ({ id, parent }) => {
    const r = PGTree.reparent(id, parent);
    if (r.error) throw new Error(r.error);
    return r;
  });

  /* ================= 简介 / 出处 ================= */
  reg('summary.set', '写简介（落盘）', { id: 'string', text: 'string' }, async ({ id, text }) => {
    const r = await window.api.edit({ id, op: 'summary', summary: text });
    if (r && r.error) throw new Error(r.error);
    const n = S.nodes.find((x) => x.id === id);
    if (n) n.summary = text;
    rebuild(true);
    return { id };
  });

  reg('source.open', '在应用内打开出处原文', { id: 'string' }, ({ id }) => {
    const n = S.nodes.find((x) => x.id === id);
    if (!n || !n.source) throw new Error('没有出处');
    openTab(n);
    return { id };
  });

  reg('source.reveal', '在文件管理器中定位出处', { id: 'string' }, async ({ id }) => {
    const r = await window.api.reveal({ nodeId: id });
    if (r && r.error) throw new Error(r.error);
    return r;
  });

  /* ================= 视图 ================= */
  reg('view.panel', '右栏切到 对话/详情', { tab: '"chat"|"detail"' }, ({ tab }) => {
    switchRight(tab === 'detail' ? 'detail' : 'chat');
    return { tab };
  });

  reg('view.select', '选中节点', { id: 'string' }, ({ id }) => { select(id); switchRight('detail'); return { id }; });

  reg('view.highlight', '高亮节点', { ids: 'string[]' }, ({ ids }) => PGTree.highlight(ids));

  reg('view.highlightClear', '取消高亮', {}, () => PGTree.clearHighlight());

  reg('view.fit', '画布适配', {}, () => { fit(); return { ok: true }; });

  reg('layout.refresh', '重算布局', {}, () => { rebuild(true); return PGTree.layout(); });

  /* ================= 问答 / 搜索 ================= */
  reg('ask.ask', '向当前项目提问', { q: 'string' }, async ({ q }) => {
    switchRight('chat');
    const r = await window.api.qa({ q, project: curProject });
    return r;
  });

  reg('search', '全文搜索', { q: 'string' }, async ({ q }) => window.api.search({ q, project: curProject }));

  /* ================= 元信息 ================= */
  global.PGApi = { call, list, version: '1.0' };
  if (global.console) {
    console.log('%c[PGApi] 已就绪，可用操作：', 'color:#7c9cf5', list().map((x) => x.name).join(', '));
  }
})(window);
