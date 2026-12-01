'use strict';
/* tree-api.js —— 树的运行时操作接口（临时调试用，正式版可整体移除）
   所有操作只改内存中的 S.nodes，然后重建布局；不写磁盘。
*/
(function (global) {
  let C = null;          // 由 app.js 注入的控制器
  let highlight = [];    // 高亮的节点 id

  function install(ctrl) { C = ctrl; }
  function ready() { if (!C) throw new Error('tree-api 未安装'); return C; }
  const allNodes = () => ready().getNodes();
  const projId = () => (ready().getProject ? ready().getProject() : null);
  const nodes = () => {
    const arr = allNodes();
    const p = projId();
    return p ? arr.filter((n) => n.project === p && n.status !== 'deleted') : arr;
  };
  const find = (id) => nodes().find((n) => n.id === id);
  const ps = (n) => ((n.parents && n.parents.length) ? n.parents : (n.parent ? [n.parent] : []));
  let seq = 0;

  const api = {
    /* ---------- 读 ---------- */
    list() {
      return nodes().map((n) => ({ id: n.id, title: n.title, type: n.type, status: n.status, branch: n.branch || 'main', parents: ps(n) }));
    },
    get(id) { const n = find(id); return n ? JSON.parse(JSON.stringify(n)) : null; },
    tree() {
      const all = nodes();
      const byId = new Map(all.map((n) => [n.id, n]));
      return all.filter((n) => !ps(n).some((p) => byId.has(p))).map(function walk(n) {
        const kids = all.filter((x) => ps(x).includes(n.id));
        return { id: n.id, title: n.title, children: kids.map(walk) };
      });
    },
    layout() {
      const m = ready().model();
      return { cards: (m.items || []).length, links: (m.links || []).length };
    },

    /* ---------- 改 ---------- */
    addChild(parentId, opts) {
      const list = allNodes();
      const p = find(parentId);
      if (!p) return { error: '父节点不存在' };
      const n0 = ++seq;
      const id = 'x' + Date.now().toString(36) + n0;
      const n = Object.assign({
        id, project: p.project, type: 'decision', title: '新节点 ' + n0,
        summary: '', content_at: new Date().toISOString().slice(0, 10),
        status: 'active', branch: 'main', parents: [parentId], parent: parentId, extra: {},
      }, opts || {});
      n.parents = [parentId]; n.parent = parentId;
      list.push(n);
      ready().rebuild();
      return { ok: true, id };
    },

    remove(id) {
      const all = allNodes();
      const i = all.findIndex((n) => n.id === id);
      if (i < 0) return { error: '节点不存在' };
      const kids = all.filter((n) => ps(n).includes(id));
      if (kids.length) return { error: '还有 ' + kids.length + ' 个子节点，先改父节点' };
      all.splice(i, 1);
      highlight = highlight.filter((h) => h !== id);
      ready().rebuild();
      return { ok: true };
    },

    reparent(id, newParentId) {
      const n = find(id), p = find(newParentId);
      if (!n || !p) return { error: '节点不存在' };
      if (n.id === p.id) return { error: '不能挂到自己' };
      n.parents = [newParentId]; n.parent = newParentId;
      ready().rebuild();
      return { ok: true };
    },

    setStatus(id, status) {
      const n = find(id);
      if (!n) return { error: '节点不存在' };
      n.status = status;
      ready().rebuild();
      return { ok: true, status };
    },

    setBranch(id, branch) {
      const n = find(id);
      if (!n) return { error: '节点不存在' };
      n.branch = branch || 'main';
      ready().rebuild();
      return { ok: true, branch: n.branch };
    },

    cycleType(id) {
      const order = ['decision', 'plan', 'retro', 'doc', 'data', 'code', 'output'];
      const n = find(id);
      if (!n) return { error: '节点不存在' };
      const i = order.indexOf(n.type);
      n.type = order[(i + 1) % order.length];
      ready().rebuild();
      return { ok: true, type: n.type };
    },

    rename(id, title) {
      const n = find(id);
      if (!n) return { error: '节点不存在' };
      n.title = title;
      ready().rebuild();
      return { ok: true };
    },

    /* ---------- 高亮 ---------- */
    highlight(ids) {
      highlight = Array.isArray(ids) ? ids.slice() : [ids];
      ready().rebuild();
      return { ok: true, ids: highlight };
    },
    clearHighlight() { highlight = []; ready().rebuild(); return { ok: true }; },
    highlighted() { return highlight.slice(); },

    focus(id) {
      const it = ready().model().byId.get(id);
      if (!it) return { error: '不在当前项目' };
      ready().focus(it);
      return { ok: true };
    },

    /* ---------- 其它 ---------- */
    dump() {
      const m = ready().model();
      return {
        items: (m.items || []).map((i) => ({ id: i.id, x: Math.round(i.x), y: Math.round(i.y), w: i.w, h: i.h })),
        links: (m.links || []).map((l) => ({ from: l.from, to: l.to, kind: l.kind, pts: l.points.length })),
      };
    },
  };

  global.PGTree = Object.assign(api, {
    install,
    _highlight: () => highlight,
    _ctrl: () => C,
  });
})(window);
