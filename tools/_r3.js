(async () => {
  const targets = await fetch('http://127.0.0.1:10251/json').then(r=>r.json());
  const ws = new WebSocket(targets.find(t=>t.type==='page').webSocketDebuggerUrl);
  let id=0; const pend=new Map();
  const send=(m,p)=>new Promise(res=>{ const i=++id; pend.set(i,res); ws.send(JSON.stringify({id:i,method:m,params:p})); });
  ws.onmessage=(ev)=>{ const m=JSON.parse(ev.data); if(m.id && pend.has(m.id)){ pend.get(m.id)(m.result); pend.delete(m.id); } };
  await new Promise(r=>ws.onopen=r); await new Promise(r=>setTimeout(r,4200));
  const ev = async (expr) => (await send('Runtime.evaluate',{expression:expr,returnByValue:true,awaitPromise:true})).result.value;
  await ev(`setProject('p_ad_ef4c29c87d49')`);
  await new Promise(r=>setTimeout(r,2800));
  console.log('滚动框对齐:', await ev(`(() => { const root=document.querySelector('.ft2-card.root').getBoundingClientRect(); const col=document.querySelector('.ft2-col.scroll').getBoundingClientRect(); return {rootMid:Math.round(root.top+root.height/2), colMid:Math.round(col.top+col.height/2), firstCard:document.querySelectorAll('.ft2-col.scroll > .ft2-node .ft2-name')[0].textContent, scrollTop:document.querySelector('.ft2-col.scroll').scrollTop}; })()`));
  const shot = await send('Page.captureScreenshot',{format:'png'});
  require('fs').writeFileSync('docs/ui74-tree-v65.png', Buffer.from(shot.data,'base64'));
  ws.close();
})();
