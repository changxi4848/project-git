'use strict';
/* 把结构 JSON 渲染成左右分叉的思维导图 HTML（样张用）
   用法：node tools/render-mindmap.js <structure.json> [out.html] */
const fs = require('fs');
const path = require('path');
const inFile = process.argv[2];
if (!inFile || !fs.existsSync(inFile)) { console.error('用法: node tools/render-mindmap.js <structure.json> [out.html]'); process.exit(1); }
const data = JSON.parse(fs.readFileSync(inFile, 'utf8'));
const outFile = process.argv[3] || inFile.replace(/\.json$/, '-map.html');
const proj = data.project.name;
const html = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>${proj} · 结构导图</title>
<style>
:root{--ink:#1E2A38;--ink2:#5B6673;--ink3:#98A5B1;--line:#DCE4EE;--bg:#F2F5F9;--acc:#1A6BD1}
*{box-sizing:border-box}html,body{height:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:13px/1.5 "Microsoft YaHei","PingFang SC",sans-serif;overflow:hidden}
header{height:56px;display:flex;align-items:center;gap:16px;padding:0 18px;background:#fff;border-bottom:1px solid var(--line);position:relative;z-index:5}
h1{font-size:16px;margin:0;white-space:nowrap}
.stat{font-size:11.5px;color:var(--ink2);white-space:nowrap}.stat b{color:var(--ink);font-size:13px}
.spacer{flex:1}
.tools{display:flex;gap:4px}
.tools button{min-width:28px;padding:0 8px;height:26px;white-space:nowrap;border:1px solid var(--line);background:#fff;border-radius:6px;cursor:pointer;color:var(--ink2);font-size:14px}
.tools button:hover{background:#F3F8FF;border-color:#A9C4E4}
main{display:flex;height:calc(100% - 56px)}
#stage{flex:1;overflow:auto;position:relative;background:
  radial-gradient(circle at 1px 1px, rgba(120,145,175,.13) 1px, transparent 0) 0 0/22px 22px, var(--bg)}
#canvas{position:relative;transform-origin:0 0}
svg#edges{position:absolute;left:0;top:0;pointer-events:none;overflow:visible}
.node{position:absolute;border-radius:10px;background:#fff;border:1px solid var(--line);cursor:pointer;
  box-shadow:0 1px 2px rgba(20,40,70,.04);transition:box-shadow .12s,border-color .12s;overflow:hidden}
.node:hover{box-shadow:0 6px 18px rgba(20,40,70,.10);border-color:#A9C4E4}
.node.on{border-color:var(--acc);box-shadow:0 0 0 2px rgba(26,107,209,.16),0 6px 18px rgba(20,40,70,.10)}
.node .bar{position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--c,#1A6BD1)}
.node .bd{padding:7px 10px 6px 14px}
.node .t{font-size:12.5px;font-weight:700;line-height:1.3;margin-bottom:1px;display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;overflow:hidden}
.node .s{display:none}
.node .m{font-size:10px;color:var(--ink3);margin-top:2px;display:flex;gap:8px;white-space:nowrap}
.node .pill{background:#F1F5FA;border-radius:8px;padding:0 5px}
.node.root{background:#16283F;border-color:#16283F;color:#fff}
.node.root .s{color:#AFC3DA}.node.root .m{color:#7D94B0}
.node.root .bd{padding-left:12px}
.node.root .t{font-size:14px;-webkit-line-clamp:2;margin-bottom:2px}
.node.leaf{background:#FBFDFF}
.node.child{background:#FAFCFF}
.node.child .t{font-size:11.5px;font-weight:600}
.node .toggle{position:absolute;right:6px;top:6px;font-size:9px;color:var(--ink3);background:#EEF3FA;border-radius:8px;padding:0 4px}
#drawer{width:390px;flex:0 0 390px;border-left:1px solid var(--line);background:#fff;display:flex;flex-direction:column;height:100%}
#drawer .dh{padding:14px 16px 8px;border-bottom:1px solid #EEF2F7}
#drawer h2{margin:0;font-size:15px}
#drawer .hint{font-size:11px;color:var(--ink3);margin-top:2px}
#drawer .db{flex:1;overflow:auto;padding:10px 16px 20px}
.kp{font-size:11.5px;color:var(--ink2);border-left:2px solid var(--acc);padding:3px 0 3px 8px;margin:6px 0}
.kp .src{display:block;font-size:9.5px;color:var(--ink3);word-break:break-all}
.q{width:100%;padding:7px 9px;border:1px solid var(--line);border-radius:7px;margin:8px 0;font-size:12px;outline:none}
.q:focus{border-color:#9BB0C9}
.flist{display:flex;flex-direction:column}
.f{padding:6px 0;border-bottom:1px dashed #EEF2F7;font-size:11px;display:block}
.f .n{display:inline;font-size:11.5px;color:var(--ink);word-break:break-all}
.f .b{display:inline-block;font-size:9px;padding:0 4px;border-radius:4px;background:#EEF3F9;color:var(--ink3);margin-left:5px}
.f .b.ok{background:#E9F5EE;color:#2F7D55}
.f .x{display:block;color:var(--ink3);font-size:9.5px;margin-top:2px;line-height:1.45}
.rel{margin-top:12px;border-top:1px solid #EEF2F7;padding-top:8px;font-size:10.5px;color:var(--ink2)}
.sum{font-size:11.5px;color:var(--ink2);line-height:1.55;margin:2px 0 6px;background:#F7FAFE;border:1px solid #E8EFF7;border-radius:8px;padding:7px 9px}
.more{width:100%;margin-top:8px;padding:6px;border:1px dashed var(--line);background:#FBFDFF;border-radius:7px;color:var(--ink2);font-size:11px;cursor:pointer}
.more:hover{border-color:#A9C4E4;color:var(--acc)}
</style></head><body>
<header><h1>${proj} · 项目结构导图</h1>
<span class="stat">文件 <b>${data.stats.files}</b></span><span class="stat">可解析 <b>${data.stats.parseable}</b></span>
<span class="stat">顶层模块 <b>${data.stats.topModules}</b></span><span class="stat">单模块最多 <b>${Math.max(...data.tree.children.map((m) => m.files.length))}</b> 文件</span>
<span class="spacer"></span><div class="tools"><button id="zo">−</button><button id="fit">适应</button><button id="zi">＋</button></div></header>
<main><div id="stage"><div id="canvas"><svg id="edges"></svg></div></div>
<aside id="drawer"><div class="dh"><h2>${proj}</h2><div class="hint">点左侧节点看这部分讲什么、包含哪些文件</div></div><div class="db" id="db"></div></aside></main>
<script>
const DATA = ${JSON.stringify({ project: data.project, stats: data.stats, tree: data.tree })};
const COLORS = ['#1A6BD1','#2F8F78','#B5732A','#7A5BB5','#C0524A','#3C7DA6','#8A6A3F','#4B8A4B','#A05A8A','#5B738C','#7C8A3E'];
const stage = document.getElementById('stage'), canvas = document.getElementById('canvas'), edges = document.getElementById('edges'), db = document.getElementById('db');
const W1 = 186, H1 = 50, WC = 152, HC = 40, ROOTW = 214, ROOTH = 64, GAP = 20, SIDE = 120, LEVEL = 52;
let scale = 1, selected = 'root';
const expanded = {};
function esc(s){return String(s==null?'':s).replace(/[&<>]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;'}[c];});}

function layout(){
  const rootNode = DATA.tree;
  const modules = rootNode.children.slice();
  const left = [], right = [];
  modules.forEach(function(m,i){ (i%2? left : right).push(m); });
  function sideH(arr){ var h=0; arr.forEach(function(m){ h += H1 + 4; if(expanded[m.id] && m.children.length){ h += m.children.length*(HC+6) + 4; } }); return Math.max(0,h-4); }
  const hL = sideH(left), hR = sideH(right);
  const totalH = Math.max(hL,hR, ROOTH) + 56;
  const rootX = 28;
  const rightX = rootX + ROOTW + SIDE;
  const leftX = rootX - SIDE - W1;
  const rootY = Math.round(totalH/2 - ROOTH/2);
  const nodes = [], lines = [];
  function add(n,x,y,w,h,cls,parentId,color){ nodes.push({n:n,x:x,y:y,w:w,h:h,cls:cls,parent:parentId,color:color}); }
  add(rootNode, rootX, rootY, ROOTW, ROOTH, 'root', null, '#16283F');
  function placeSide(arr, isLeft){
    if(!arr.length) return;
    const heights = arr.map(function(m){ return H1 + (expanded[m.id] && m.children.length ? m.children.length*(HC+6)+4 : 0); });
    const total = heights.reduce(function(a,b){return a+b;},0) + (arr.length-1)*4;
    let y = Math.round(totalH/2 - total/2);
    arr.forEach(function(m,idx){
      const cx = isLeft ? leftX : rightX;
      const color = COLORS[(DATA.tree.children.indexOf(m))%COLORS.length];
      add(m, cx, y, W1, H1, 'mod', 'root', color);
      const px = isLeft ? cx + W1 : cx;
      const py = y + H1/2;
      lines.push({x1: isLeft ? rootX : rootX+ROOTW, y1: rootY+ROOTH/2, x2: px, y2: py, c:color});
      if(expanded[m.id] && m.children.length){
        let cy = y + H1 + 4;
        m.children.forEach(function(c){
          const ccx = isLeft ? cx - SIDE + (W1-WC) : cx + W1 + SIDE - (W1-WC);
          add(c, ccx, cy, WC, HC, 'child', m.id, color);
          lines.push({x1: isLeft ? cx : cx+W1, y1: y + H1/2, x2: isLeft ? ccx+WC : ccx, y2: cy+HC/2, c:'#C9D5E3'});
          cy += HC + 6;
        });
      }
      y += H1 + 4 + (expanded[m.id] && m.children.length ? m.children.length*(HC+6)+4 : 0);
    });
  }
  placeSide(right,false); placeSide(left,true);
  // bounds
  let minX=1e9,minY=1e9,maxX=0,maxY=0;
  nodes.forEach(function(o){ minX=Math.min(minX,o.x); minY=Math.min(minY,o.y); maxX=Math.max(maxX,o.x+o.w); maxY=Math.max(maxY,o.y+o.h); });
  const pad = 24;
  const dx = minX<0 ? -minX+pad : pad, dy = minY<0 ? -minY+pad : pad;
  nodes.forEach(function(o){ o.x+=dx; o.y+=dy; });
  lines.forEach(function(l){ l.x1+=dx; l.x2+=dx; l.y1+=dy; l.y2+=dy; });
  return {nodes:nodes, lines:lines, w:maxX-minX+pad*2, h:maxY-minY+pad*2};
}

function nodeHtml(o){
  const nd = o.n;
  const childCount = (nd.children||[]).length;
  const count = (nd.counts && nd.counts.total!=null) ? nd.counts.total : (nd.files||[]).length;
  const toggle = childCount ? '<span class="toggle">' + (expanded[nd.id] ? '▾' : '▸') + childCount + '</span>' : '';
  if(o.cls==='root'){
    return '<div class="node root" data-id="root" title="'+esc(nd.summary||'')+'" style="left:0;top:0;width:'+o.w+'px;height:'+o.h+'px"><div class="bd"><div class="t">'+esc(nd.title)+'</div>'
      + '<div class="m"><span>'+(DATA.stats.files)+' 个文件</span><span>'+DATA.stats.topModules+' 个模块</span></div></div></div>';
  }
  return '<div class="node '+(o.cls==='child'?'child':'mod')+'" data-id="'+nd.id+'" title="'+esc(nd.summary||'')+'" style="left:0;top:0;width:'+o.w+'px;height:'+o.h+'px;--c:'+o.color+'">'
    +'<span class="bar"></span><div class="bd"><div class="t">'+esc(nd.title)+'</div>'
    +'<div class="m"><span class="pill">'+count+' 个文件</span>'+(childCount?('<span>'+childCount+' 个子项</span>'):'')+'</div></div>'+toggle+'</div>';
}

let lastLayout = null;
function render(){
  const L = layout(); lastLayout = L;
  canvas.style.width = L.w + 'px'; canvas.style.height = L.h + 'px';
  edges.setAttribute('width', L.w); edges.setAttribute('height', L.h);
  let path = '';
  L.lines.forEach(function(l){
    const mid = (l.x1 + l.x2)/2;
    path += '<path d="M '+l.x1+' '+l.y1+' C '+mid+' '+l.y1+', '+mid+' '+l.y2+', '+l.x2+' '+l.y2+'" fill="none" stroke="'+l.c+'" stroke-width="1.6" opacity="'+(l.c==='#C9D5E3'?'.9':'.55')+'"/>';
  });
  edges.innerHTML = path;
  canvas.querySelectorAll('.node').forEach(function(el){el.remove();});
  const frag = document.createElement('div');
  frag.innerHTML = L.nodes.map(nodeHtml).join('');
  const els = Array.prototype.slice.call(frag.children);
  L.nodes.forEach(function(o,i){
    const el = els[i];
    el.style.left = o.x+'px'; el.style.top = o.y+'px';
    el.onclick = function(ev){
      ev.stopPropagation();
      filesExpanded = false;
      if(o.cls==='mod' && (o.n.children||[]).length){ expanded[o.n.id] = !expanded[o.n.id]; selected=o.n.id; render(); paintDrawer(); return; }
      selected = o.cls==='root' ? 'root' : o.n.id; render(); paintDrawer();
    };
    canvas.appendChild(el);
  });
  applyScale();
}
function applyScale(){ canvas.style.transform = 'scale('+scale+')'; canvas.style.width = (lastLayout.w*scale)+'px'; canvas.style.height = (lastLayout.h*scale)+'px'; }
function findNode(id){
  if(id==='root') return DATA.tree;
  let hit=null;
  (function walk(n){ if(hit) return; if(n.id===id) hit=n; (n.children||[]).forEach(walk); })(DATA.tree);
  return hit;
}
let filesExpanded = false;
function paintDrawer(){
  const n = findNode(selected); if(!n) return;
  const files = n.files || [];
  let h = '<div class="hint">'+(esc(n.folder||'') || '项目根')+' · '+files.length+' 个文件</div>';
  if (n.summary) h += '<div class="sum">'+esc(n.summary)+'</div>';
  (n.keyPoints||[]).slice(0,3).forEach(function(k){ h += '<div class="kp">'+esc(k.text)+'<span class="src">来源：'+esc(k.source)+'</span></div>'; });
  h += '<input class="q" id="q" placeholder="搜索这 '+files.length+' 个文件…"><div class="flist" id="fl">';
  files.forEach(function(f,idx){
    const hide = (!filesExpanded && idx >= 6) ? ' style="display:none"' : '';
    h += '<div class="f" data-name="'+esc(f.name)+'"'+hide+'><span class="n" title="'+esc(f.path)+'">'+esc(f.name)+'</span><span class="b '+(f.parseable?'ok':'')+'">'+(f.parseable?'文本':'二进制')+'</span>'
      + (f.excerpt?('<span class="x">'+esc(f.excerpt.slice(0,80))+'</span>'):'') + '</div>';
  });
  h += '</div>';
  if (files.length > 6 && !filesExpanded) h += '<button class="more" id="more">展开全部 '+files.length+' 个文件</button>';
  db.innerHTML = h;
  const more = document.getElementById('more');
  if (more) more.onclick = function(){ filesExpanded = true; paintDrawer(); };
  const q = document.getElementById('q');
  if(q) q.oninput = function(e){
    Array.prototype.forEach.call(db.querySelectorAll('.f'), function(el){ el.style.display='block'; });
    const s=e.target.value.trim().toLowerCase();
    Array.prototype.forEach.call(db.querySelectorAll('.f'), function(el){ el.style.display = (!s||el.getAttribute('data-name').toLowerCase().indexOf(s)>=0)?'block':'none'; });
  };
}
document.getElementById('zi').onclick=function(){ scale=Math.min(1.6,scale+0.1); applyScale(); };
document.getElementById('zo').onclick=function(){ scale=Math.max(0.5,scale-0.1); applyScale(); };
document.getElementById('fit').onclick=function(){ scale=1; render(); };
render(); paintDrawer();
</script></body></html>`;
fs.writeFileSync(outFile, html);
console.log('输出:', outFile);
