'use strict';
/* 1) 拖动只调横向、保 Y 与倍率  2) 拖动时实时重绘（不留空白） 3) 有无原文的卡片区分 */
const fs = require('fs');
const W = 'D:/03_code_list/project-git-项目知识时间轴/desktop/web/';

let a = fs.readFileSync(W + 'app.js', 'utf8');

/* ---------- 1/2) 拖动：实时重绘 + 锚定内容位置（不 freeze、不 fit） ---------- */
a = a.replace(`      dragging = true; window.__PG_DRAGGING__ = true;
      freezeCanvas();`,
`      dragging = true; window.__PG_DRAGGING__ = true;
      const st0 = document.querySelector('.stage');
      const r0 = st0 ? st0.getBoundingClientRect() : { left: 0, top: 0 };
      window.__PG_ANCHOR__ = { left: r0.left, top: r0.top };`);

a = a.replace(`      const move = (ev) => { if (dragging) onMove(ev); };`,
`      const move = (ev) => { if (dragging) onMove(ev); };`);

a = a.replace(`        window.__PG_DRAGGING__ = false;
        afterDrag = Date.now() + 420;
        unfreezeCanvas();
        resize();
        const st = document.querySelector('.stage');
        const dx = (st ? st.getBoundingClientRect().left : 0) - (window.__PG_FREEZE_LEFT__ || 0);
        if (dx) cam.x -= dx;
        draw();
        glideToCenter();     // 只平移，不动缩放`,
`        window.__PG_DRAGGING__ = false;
        afterDrag = Date.now() + 420;
        resize();
        draw();
        glideToCenterX();    // 只调横向，Y 与倍率都不动`);

/* 拖动中：resize + draw，并按 stage 位移补偿，内容原地不动、新露出的区域有内容 */
a = a.replace("  if (window.__PG_DRAGGING__) { /* 冻结期间不重绘 */ }\n  else { resize(); scheduleDraw(); }",
`  if (window.__PG_DRAGGING__) {
    if (!dragFrame) {
      dragFrame = requestAnimationFrame(() => {
        dragFrame = null;
        resize();
        const st = document.querySelector('.stage');
        if (st && window.__PG_ANCHOR__) {
          const r = st.getBoundingClientRect();
          cam.x -= (r.left - window.__PG_ANCHOR__.left);
          cam.y -= (r.top - window.__PG_ANCHOR__.top);
          window.__PG_ANCHOR__ = { left: r.left, top: r.top };
        }
        draw();
      });
    }
  } else { resize(); scheduleDraw(); }`);

/* 只横向居中 */
if (!a.includes('function glideToCenterX')) {
  a = a.replace("function glideToCenter(ms) {",
`function glideToCenterX(ms) {
  if (!model.items.length) return;
  const b = bounds();
  animateCam({ k: cam.k, x: W / 2 - ((b.x0 + b.x1) / 2) * cam.k, y: cam.y }, ms || 300);
}

function glideToCenter(ms) {`);
}

/* ---------- 3) 卡片：有无原文的区分 ---------- */
a = a.replace("  // 底行：日期（左，与类型同高）",
`  // 出处标识（右下，类型胶囊左侧）
  const hasSrc = !!(n.source && n.source.file);
  const badge = hasSrc ? '原文' : '无原文';
  ctx.font = '500 10px "Microsoft YaHei"';
  const bw = ctx.measureText(badge).width + 14;
  const bx = x0 + w - 14 - tw - 8 - bw;   // tw 为类型胶囊宽度
  const by = metaY - 9;
  if (hasSrc) {
    roundRect(bx, by, bw, 18, 4);
    ctx.fillStyle = '#EAF2FC'; ctx.fill();
    ctx.strokeStyle = '#CFE0F5'; ctx.lineWidth = 0.8; ctx.stroke();
    ctx.fillStyle = '#2C5C8F'; ctx.textAlign = 'center';
    ctx.fillText(badge, bx + bw / 2, by + 9.5);
  } else {
    ctx.setLineDash([3, 3]);
    roundRect(bx, by, bw, 18, 4);
    ctx.strokeStyle = '#D5DCE4'; ctx.lineWidth = 1; ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#A8B2BD'; ctx.textAlign = 'center';
    ctx.fillText(badge, bx + bw / 2, by + 9.5);
  }
  ctx.textAlign = 'left';

  // 底行：日期（左，与类型同高）`);

fs.writeFileSync(W + 'app.js', a);
console.log('drag live + x-only glide + source badge');
