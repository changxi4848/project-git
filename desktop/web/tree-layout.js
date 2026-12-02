'use strict';
/* tree-layout.js v2 —— 竖直树布局引擎（按顾问方案重写）
 *
 * 坐标硬规则：世界坐标 Rect{x,y,w,h}（左上角）是唯一几何真源。
 * 中心点、锚点、屏幕坐标只能由 Rect 临时推导，禁止另存或反写。
 *
 * 结构：mainPath 指定主干；侧枝按子树区间从左到右排在主干右侧；
 *      材料是宿主的左侧保留区；连线与衔接文字在全部矩形定位后统一生成。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PGLayout = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const EPS = 0.01;

  const DEFAULTS = {
    trunkX: 0,
    trunkCardW: 256,
    trunkSideGap: 44,
    hGap: 28,
    levelGap: 112,
    busOffset: 28,
    matW: 178,
    matH: 34,
    matGap: 4,
    matReserve: 24,   // 材料右缘到宿主左缘
    maxMat: 3,
    labelH: 24,
    labelGap: 8,
  };

  const W = (s, n) => s.length * n;      // 粗略定宽，保证确定性
  const rectR = (r) => r.x + r.w;
  const rectB = (r) => r.y + r.h;
  const cx = (r) => r.x + r.w / 2;
  const cy = (r) => r.y + r.h / 2;
  const inside = (p, r) => p.x >= r.x - EPS && p.x <= rectR(r) + EPS && p.y >= r.y - EPS && p.y <= rectB(r) + EPS;
  const overlap = (a, b) => a.x < rectR(b) - EPS && rectR(a) > b.x + EPS && a.y < rectB(b) - EPS && rectB(a) > b.y + EPS;

  function layout(state, opts) {
    const C = Object.assign({}, DEFAULTS, opts || {});
    const nodes = state.nodes || [];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    if (byId.size !== nodes.length) throw new Error('节点 id 重复');

    /* ---------- 主干 ---------- */
    const mainPath = (state.mainPath || []).filter((id) => byId.has(id));
    const mainSet = new Set(mainPath);
    const depthOf = new Map();
    mainPath.forEach((id, i) => depthOf.set(id, i));

    // 有效父节点：主干按 mainPath 串链（不依赖数据里的 parent），
    // 其余节点的父若是材料，则上溯到最近的决策祖先——避免出现「材料 → 决策」的假连线
    const MATIDS = new Set(nodes.filter((n) => ['document', 'data', 'code', 'doc'].includes(n.type)).map((n) => n.id));
    const mainIdx = new Map(mainPath.map((id, i) => [id, i]));
    const effParent = new Map();
    nodes.forEach((n) => {
      if (MATIDS.has(n.id)) { effParent.set(n.id, byId.has(n.parent) ? n.parent : null); return; }
      const mi = mainIdx.get(n.id);
      if (mi != null && mi > 0) { effParent.set(n.id, mainPath[mi - 1]); return; }
      let q = n.parent, guard = 0;
      while (q && MATIDS.has(q) && guard++ < 30) q = (byId.get(q) || {}).parent;
      effParent.set(n.id, q && byId.has(q) ? q : null);
    });

    const kids = new Map();
    nodes.forEach((n) => {
      const par = effParent.get(n.id);
      if (!par) return;
      if (!kids.has(par)) kids.set(par, []);
      kids.get(par).push(n);
    });


    /* ---------- 分类：材料 vs 决策子节点 ---------- */
    const MAT = new Set(['document', 'data', 'code', 'doc']);
    const isMat = (n) => MAT.has(n.type);
    const materialsByHost = new Map();
    // 材料挂在材料下面时，向上找到第一个非材料祖先作为宿主（否则这条记录会从画面上消失）
    function hostOfMaterial(n) {
      let p = n.parent, guard = 0;
      while (p && guard++ < 60) {
        const pn = byId.get(p);
        if (!pn) return null;
        if (!isMat(pn)) return p;
        p = pn.parent;
      }
      return null;
    }
    nodes.forEach((n) => {
      if (!isMat(n) || !n.parent) return;
      const host = hostOfMaterial(n);
      if (!host) return;              // 无宿主：留给下面"游离材料"兜底
      if (!materialsByHost.has(host)) materialsByHost.set(host, []);
      materialsByHost.get(host).push(n);
    });
    materialsByHost.forEach((list) => list.sort((a, b) => (a.id < b.id ? -1 : 1)));

    const decisionKids = (id) => (kids.get(id) || []).filter((n) => !isMat(n) && !mainSet.has(n.id));

    /* ---------- 侧枝排序：成功在前，放弃在后 ---------- */
    const sortKey = (n) => [(n.status === 'abandoned' ? 1 : 0), n.id];
    const cmp = (a, b) => {
      const ka = sortKey(a), kb = sortKey(b);
      return ka[0] - kb[0] || (ka[1] < kb[1] ? -1 : ka[1] > kb[1] ? 1 : 0);
    };

    /* ---------- 尺寸 ---------- */
    function cardSize(n) {
      if (isMat(n)) return { w: C.matW, h: C.matH };
      const lines = Math.max(1, Math.min(2, Math.ceil((n.title || '').length / 12)));
      return { w: C.trunkCardW, h: lines > 1 ? 116 : 84 };
    }

    /* ---------- 行高：按深度 ---------- */
    const rowH = new Map();
    nodes.forEach((n) => {
      if (isMat(n)) return;
      const d = depthOf.has(n.id) ? depthOf.get(n.id) : maxDepth(n);
      const s = cardSize(n);
      const m = materialsByHost.get(n.id) || [];
      const mh = m.length ? m.length * C.matH + (m.length - 1) * C.matGap : 0;
      const need = Math.max(s.h, mh);
      rowH.set(d, Math.max(rowH.get(d) || 0, need));
    });
    function maxDepth(n, guard = 0) {
      // 非主干节点：按到最近主干祖先的距离 + 主干深度
      let p = byId.get(n.parent), dist = 1;
      while (p && !mainSet.has(p.id) && dist < 40) { p = byId.get(p.parent); dist++; }
      return (p ? (depthOf.get(p.id) || 0) : 0) + dist;
    }
    const depths = [...rowH.keys()].sort((a, b) => a - b);
    const rowTop = new Map();
    let y = 0;
    depths.forEach((d) => {
      rowTop.set(d, y);
      y += (rowH.get(d) || 96) + C.levelGap;
    });

    /* ---------- 子树形态（非对称包络） ---------- */
    function shape(n) {
      const s = cardSize(n);
      const hasMat = (materialsByHost.get(n.id) || []).length > 0;
      const LL = s.w / 2 + (hasMat ? C.matW + C.matReserve : 0);
      const LR = s.w / 2;
      const list = decisionKids(n.id).slice().sort(cmp);
      if (!list.length) return { left: LL, right: LR, rootX: LL, width: LL + LR, s, kids: [] };

      const kids2 = list.map((k) => {
        const kk = shape(k);
        return { node: k, shape: kk };
      });
      // 先按宽度排块
      let cursor = 0;
      const blocks = kids2.map((k) => {
        const left = cursor;
        cursor += k.shape.width + C.hGap;
        return Object.assign(k, { blockLeft: left });
      });
      const rightMost = cursor - C.hGap;
      const firstCx = blocks[0].blockLeft + blocks[0].shape.rootX;
      const lastCx = blocks[blocks.length - 1].blockLeft + blocks[blocks.length - 1].shape.rootX;
      const mid = (firstCx + lastCx) / 2;
      const left = Math.max(LL, mid - Math.min.apply(null, blocks.map((b) => b.blockLeft)));
      const right = Math.max(LR, rightMost - mid + blocks[blocks.length - 1].shape.rootX - lastCx + rightMost - rightMost);
      return {
        left, right: Math.max(LR, rightMost - mid), rootX: left, width: left + Math.max(LR, rightMost - mid),
        s, kids: blocks.map((b) => ({ node: b.node, shape: b.shape, dx: b.blockLeft - mid })),
      };
    }

    /* ---------- 放置 ---------- */
    const rects = {};
    const roles = {};
    const materialHost = {};
    const lanes = {};

    function placeMaterials(hostRect, hostId) {
      const list = (materialsByHost.get(hostId) || []).slice();   // 不再截断：多出来的材料继续往下排，避免记录从画面上消失
      if (!list.length) return;
      const H = list.length * C.matH + (list.length - 1) * C.matGap;
      let top = cy(hostRect) - H / 2;
      list.forEach((m) => {
        rects[m.id] = { x: hostRect.x - C.matReserve - C.matW, y: top, w: C.matW, h: C.matH };
        roles[m.id] = 'material';
        materialHost[m.id] = hostId;
        top += C.matH + C.matGap;
      });
    }

    function placeSubtree(node, blockLeft, depthOverride) {
      const sp = shape(node);
      const rootCx = blockLeft + sp.rootX;
      const d = depthOverride != null ? depthOverride : (depthOf.get(node.id) || 0);
      const top = rowTop.get(d) != null ? rowTop.get(d) : 0;
      const h = rowH.get(d) || sp.s.h;
      const rect = { x: rootCx - sp.s.w / 2, y: top + (h - sp.s.h) / 2, w: sp.s.w, h: sp.s.h };
      rects[node.id] = rect;
      roles[node.id] = mainSet.has(node.id) ? 'main' : 'side';
      placeMaterials(rect, node.id);
      sp.kids.forEach((k) => placeSubtree(k.node, rootCx + k.dx, d + 1));
      return { rect, shape: sp };
    }

    /* ---------- 主干：X 钉死 ---------- */
    mainPath.forEach((id, i) => {
      const n = byId.get(id);
      const s = cardSize(n);
      const top = rowTop.get(i) || 0;
      const h = rowH.get(i) || s.h;
      const rect = { x: C.trunkX - s.w / 2, y: top + (h - s.h) / 2, w: s.w, h: s.h };
      rects[id] = rect;
      roles[id] = 'main';
      placeMaterials(rect, id);
    });

    /* ---------- 侧枝：主干右侧依次占区间 ---------- */
    let cursor = C.trunkX + C.trunkCardW / 2 + C.trunkSideGap;
    const sideRoots = [];
    mainPath.forEach((id) => {
      decisionKids(id).slice().sort(cmp).forEach((k) => sideRoots.push({ node: k, host: id }));
    });
    sideRoots.sort((a, b) => sortKey(a.node)[0] - sortKey(b.node)[0]);

    sideRoots.forEach(({ node, host }) => {
      const hostDepth = depthOf.get(host) || 0;
      const sp = shape(node);
      placeSubtree(node, cursor, hostDepth + 1);
      const laneIds = collectSubtree(node.id);
      lanes[node.id] = laneBox(laneIds);
      cursor += sp.width + C.hGap;
    });

    function collectSubtree(rootId) {
      const out = [];
      const stack = [rootId];
      let guard = 0;
      while (stack.length && guard++ < 20000) {
        const id = stack.pop();
        if (!rects[id]) continue;
        out.push(id);
        (kids.get(id) || []).forEach((k) => stack.push(k.id));
      }
      return out;
    }

    function inSubtree(rootId, id) {
      let p = byId.get(id);
      let guard = 0;
      while (p && guard++ < 60) {
        if (p.id === rootId) return true;
        p = byId.get(p.parent);
      }
      return false;
    }
    function laneBox(ids) {
      if (!ids.length) return { x: 0, y: 0, w: 0, h: 0 };
      const xs = ids.map((i) => rects[i].x), xe = ids.map((i) => rectB(rects[i]));
      const ys = ids.map((i) => rects[i].y), ye = ids.map((i) => rects[i].y + rects[i].h);
      return { x: Math.min.apply(null, xs), y: Math.min.apply(null, ys), w: Math.max.apply(null, xe) - Math.min.apply(null, xs), h: Math.max.apply(null, ye) - Math.min.apply(null, ys) };
    }

    /* ---------- 连线 ---------- */
    const edges = [];
    function depthOfId(id) {
      if (depthOf.has(id)) return depthOf.get(id);
      return maxDepth(byId.get(id));
    }
    nodes.forEach((n) => {
      const par = effParent.get(n.id);
      if (!par || isMat(n)) return;
      const a = rects[par], b = rects[n.id];
      if (!a || !b) return;
      const pd = depthOfId(par);
      const busY = (rowTop.get(pd) || 0) + (rowH.get(pd) || 96) + C.busOffset;
      const points = dedupe([
        { x: cx(a), y: rectB(a) },
        { x: cx(a), y: busY },
        { x: cx(b), y: busY },
        { x: cx(b), y: b.y },
      ]);
      edges.push({ id: 'e:' + n.id, from: par, to: n.id, kind: 'decision', status: n.status, points });
    });
    nodes.forEach((n) => {
      if (!isMat(n) || !n.parent) return;
      const m = rects[n.id], host = rects[n.parent];
      if (!m || !host) return;
      edges.push({
        id: 'e:' + n.id, from: n.parent, to: n.id, kind: 'material', status: 'active',
        points: [{ x: rectR(m), y: cy(m) }, { x: host.x, y: cy(m) }],
      });
    });

    /* ---------- 衔接文字（后处理 + 降级） ---------- */
    // 网格索引：标签避让不再逐个比对全部矩形/连线
    function buildGrid(entries, cell) {
      const cells = new Map();
      const k = (cx, cy) => cx + ':' + cy;
      entries.forEach((en) => {
        const b = en.box;
        const x0 = Math.floor(b.x / cell), x1 = Math.floor((b.x + b.w) / cell);
        const y0 = Math.floor(b.y / cell), y1 = Math.floor((b.y + b.h) / cell);
        for (let cx = x0; cx <= x1; cx++) {
          for (let cy = y0; cy <= y1; cy++) {
            const key = k(cx, cy);
            if (!cells.has(key)) cells.set(key, []);
            cells.get(key).push(en.ref);
          }
        }
      });
      return {
        query(b) {
          const out = new Set();
          const x0 = Math.floor(b.x / cell), x1 = Math.floor((b.x + b.w) / cell);
          const y0 = Math.floor(b.y / cell), y1 = Math.floor((b.y + b.h) / cell);
          for (let cx = x0; cx <= x1; cx++) {
            for (let cy = y0; cy <= y1; cy++) {
              const arr = cells.get(k(cx, cy));
              if (arr) arr.forEach((r) => out.add(r));
            }
          }
          return out;
        },
      };
    }

    const rectGrid = buildGrid(Object.keys(rects).map((id) => ({ box: rects[id], ref: id })), 180);
    const edgeGrid = buildGrid(edges.map((e) => {
      const xs = e.points.map((p) => p.x), ys = e.points.map((p) => p.y);
      return { box: { x: Math.min.apply(null, xs), y: Math.min.apply(null, ys), w: Math.max.apply(null, xs) - Math.min.apply(null, xs), h: Math.max.apply(null, ys) - Math.min.apply(null, ys) }, ref: e };
    }), 180);

    const labels = [];
    const placed = [];
    const LABEL_MAX_W = 236;              // 标签最大宽度，超出换行
    const LABEL_LINE_H = 16;
    const labelLines = (text) => {
      const maxW = LABEL_MAX_W - 18;
      const chars = Array.from(String(text));
      const out = [];
      let cur = '';
      for (const ch of chars) {
        if (W(cur + ch, 12.5) > maxW && cur) {
          out.push(cur); cur = ch;
          if (out.length >= 3) break;
        } else cur += ch;
      }
      if (cur && out.length < 3) out.push(cur);
      return out;
    };
    edges.filter((e) => e.kind === 'decision').forEach((e) => {
      const n = byId.get(e.to);
      const text = (n && n.edgeLabel) || '';
      if (!text) return;
      const child = rects[e.to];
      const last = e.points[e.points.length - 1];
      const prev = e.points[e.points.length - 2] || last;
      const vertical = Math.abs(last.x - prev.x) < EPS;
      const lines = labelLines(text);
      const w = Math.min(LABEL_MAX_W, Math.max.apply(null, lines.map((l) => W(l, 12.5))) + 18);
      const h = lines.length * LABEL_LINE_H + 8;
      const cands = vertical
        ? [
            { x: last.x + C.labelGap, y: last.y - h - 6 },
            { x: last.x - w - C.labelGap, y: last.y - h - 6 },
            { x: last.x + C.labelGap + 24, y: last.y - h - 6 },
          ]
        : [];
      let chosen = null;
      for (const c of cands) {
        const box = { x: c.x, y: c.y, w, h };
        if (box.y + h > child.y - 4) continue;
        if (placed.some((p) => overlap(p, box))) continue;
        let hitRect = false;
        rectGrid.query(inflate(box, 2)).forEach((id) => { if (!hitRect && overlap(rects[id], inflate(box, 2))) hitRect = true; });
        if (hitRect) continue;
        let hitEdge = false;
        edgeGrid.query(inflate(box, 1)).forEach((ed) => { if (!hitEdge && ed !== e && segmentsHit(ed.points, inflate(box, 1))) hitEdge = true; });
        if (hitEdge) continue;
        chosen = box; break;
      }
      if (!chosen) return;               // 降级：不画（保留 tooltip）
      placed.push(chosen);
      labels.push({ id: e.to, text, lines, rect: chosen, anchor: { x: last.x, y: last.y } });
    });

    /* ---------- 边界 ---------- */
    const all = Object.keys(rects).map((k) => rects[k]);
    const bounds = all.length
      ? {
          x: Math.min.apply(null, all.map((r) => r.x)),
          y: Math.min.apply(null, all.map((r) => r.y)),
          w: Math.max.apply(null, all.map((r) => r.x + r.w)) - Math.min.apply(null, all.map((r) => r.x)),
          h: Math.max.apply(null, all.map((r) => r.y + r.h)) - Math.min.apply(null, all.map((r) => r.y)),
        }
      : { x: 0, y: 0, w: 0, h: 0 };

    return { rects, roles, materialHost, edges, labels, lanes, bounds };
  }

  function inflate(r, n) { return { x: r.x - n, y: r.y - n, w: r.w + 2 * n, h: r.h + 2 * n }; }
  function dedupe(pts) {
    const out = [];
    pts.forEach((p) => {
      const q = out[out.length - 1];
      if (!q || Math.abs(q.x - p.x) > EPS || Math.abs(q.y - p.y) > EPS) out.push(p);
    });
    return out;
  }
  function segmentsHit(points, rect) {
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i];
      const x1 = Math.min(a.x, b.x), x2 = Math.max(a.x, b.x);
      const y1 = Math.min(a.y, b.y), y2 = Math.max(a.y, b.y);
      if (x1 < rect.x + rect.w - EPS && x2 > rect.x + EPS && y1 < rect.y + rect.h - EPS && y2 > rect.y + EPS) return true;
    }
    return false;
  }

  /* ---------- 不变量 ---------- */
  function assertLayout(res, state, opts) {
    const C = Object.assign({}, DEFAULTS, opts || {});
    const errs = [];
    const main = (state.mainPath || []).filter((id) => res.rects[id]);
    main.forEach((id) => {
      const r = res.rects[id];
      if (Math.abs(cx(r) - C.trunkX) > EPS) errs.push('主干未对齐: ' + id);
    });
    const ids = Object.keys(res.rects);
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        if (overlap(res.rects[ids[i]], res.rects[ids[j]])) errs.push('卡片重叠: ' + ids[i] + '/' + ids[j]);
      }
    }
    ids.forEach((id) => {
      if (res.roles[id] !== 'material') return;
      const host = res.rects[res.materialHost[id]];
      if (!host) { errs.push('材料无宿主: ' + id); return; }
      if (rectR(res.rects[id]) > host.x - C.matReserve + EPS) errs.push('材料越界: ' + id);
    });
    res.edges.forEach((e) => {
      if (e.kind === 'decision' && res.roles[e.from] === 'material') errs.push('决策线从材料出发: ' + e.id);
      const a = res.rects[e.from], b = res.rects[e.to];
      const p0 = e.points[0], pn = e.points[e.points.length - 1];
      if (e.kind === 'decision') {
        if (!a || !b) return;
        if (Math.abs(p0.x - cx(a)) > EPS || Math.abs(p0.y - rectB(a)) > EPS) errs.push('起点不贴合: ' + e.id);
        if (Math.abs(pn.x - cx(b)) > EPS || Math.abs(pn.y - b.y) > EPS) errs.push('终点不贴合: ' + e.id);
      } else {
        if (!a || !b) return;
        if (Math.abs(p0.x - rectR(b)) > EPS) errs.push('材料线起点不在材料右缘: ' + e.id);
        if (Math.abs(pn.x - a.x) > EPS) errs.push('材料线终点不在宿主左缘: ' + e.id);
      }
      for (let i = 1; i < e.points.length; i++) {
        const u = e.points[i - 1], v = e.points[i];
        if (Math.abs(u.x - v.x) > EPS && Math.abs(u.y - v.y) > EPS) errs.push('斜线段: ' + e.id);
      }
    });
    return errs;
  }

  /* ---------- 命中 ---------- */
  function hitTest(res, p) {
    let best = null;
    Object.keys(res.rects).forEach((id) => {
      if (inside(p, res.rects[id])) best = id;   // 后写入的优先，与绘制顺序一致
    });
    return best;
  }

  /* 视口裁剪判定：rect 与 view 是否有交集（margin 为世界坐标外扩） */
  function visible(rect, view, margin) {
    const m = margin || 0;
    if (!rect || !view) return true;
    const x0 = rect.x - m, x1 = rect.x + rect.w + m;
    const y0 = rect.y - m, y1 = rect.y + rect.h + m;
    return !(x1 < view.x || x0 > view.x + view.w || y1 < view.y || y0 > view.y + view.h);
  }

  return { layout, assertLayout, hitTest, visible, DEFAULTS, EPS };
});
