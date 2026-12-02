// 单测 visible()
const L=require('../desktop/web/tree-layout.js');
let fail=0;
const t=(name,ok)=>{ console.log((ok?'  ✓ ':'  ✗ ')+name); if(!ok)fail++; };
const v={x:0,y:0,w:100,h:100};
t('完全在内', L.visible({x:10,y:10,w:20,h:20}, v, 0)===true);
t('完全在外（右）', L.visible({x:200,y:10,w:20,h:20}, v, 0)===false);
t('完全在外（上）', L.visible({x:10,y:-80,w:20,h:20}, v, 0)===false);
t('贴边相交', L.visible({x:95,y:10,w:20,h:20}, v, 0)===true);
t('外扩后可见', L.visible({x:120,y:10,w:20,h:20}, v, 30)===true);
t('空 rect 不裁', L.visible(null, v, 0)===true);
process.exit(fail?1:0);
