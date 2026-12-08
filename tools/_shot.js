const fs=require('fs');
(async()=>{
  const token=fs.readFileSync('temp/shot-token.txt','utf8').trim();
  const targets=await fetch('http://127.0.0.1:10751/json').then(r=>r.json());
  const ws=new WebSocket(targets.find(t=>t.type==='page').webSocketDebuggerUrl);
  let id=0;const pend=new Map();
  const send=(m,p)=>new Promise(res=>{const i=++id;pend.set(i,res);ws.send(JSON.stringify({id:i,method:m,params:p}))});
  ws.onmessage=(ev)=>{const m=JSON.parse(ev.data);if(m.id&&pend.has(m.id)){pend.get(m.id)(m.result);pend.delete(m.id)}};
  await new Promise(r=>ws.onopen=r);
  await send('Network.enable',{});
  await send('Network.setCookie',{name:'pg_session',value:token,url:'http://175.178.188.154:21793/'});
  await send('Page.navigate',{url:'http://175.178.188.154:21793/'});
  await new Promise(r=>setTimeout(r,9000));
  const ev=async(e)=>(await send('Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true})).result.value;
  const shot=async(name)=>{
    const r=await send('Page.captureScreenshot',{format:'png'});
    fs.writeFileSync('docs/screenshots-web/'+name,Buffer.from(r.data,'base64'));
    console.log('saved',name);
  };
  // 1. 选深度目录项目，展开一级
  await ev(`(async()=>{ const p=(S.projects||[]).find(x=>x.name.indexOf('层级测试')>=0); if(p){ setProject(p.id); } })()`);
  await new Promise(r=>setTimeout(r,3500));
  await ev(`(()=>{ const row=[...document.querySelectorAll('.pgst-row')].find(x=>x.innerText.indexOf('01-产品线')>=0); if(row) row.click(); })()`);
  await new Promise(r=>setTimeout(r,1200));
  await shot('01-结构图.png');
  // 2. 文件页
  await ev(`switchRight('files')`);
  await new Promise(r=>setTimeout(r,2500));
  await ev(`filesState.dir=''; renderFiles();`);
  await new Promise(r=>setTimeout(r,1800));
  await shot('02-文件管理.png');
  // 3. AI 对话
  await ev(`switchRight('chat')`);
  await new Promise(r=>setTimeout(r,800));
  await ev(`(()=>{ const p=(S.projects||[]).find(x=>x.name.indexOf('白桃')>=0); if(p) setProject(p.id); })()`);
  await new Promise(r=>setTimeout(r,2500));
  await ev(`(()=>{ const inp=document.getElementById('ask-input'); if(inp){ inp.value='这个项目有哪些文件？请给我文件路径和结论。'; inp.dispatchEvent(new Event('input')); } const btn=document.getElementById('ask-send')||document.querySelector('#ask button'); if(btn) btn.click(); })()`);
  await new Promise(r=>setTimeout(r,18000));
  await shot('03-AI问答.png');
  // 4. 收件箱页
  await ev(`(()=>{ const el=document.getElementById('rail-pending'); if(el) el.click(); })()`);
  await new Promise(r=>setTimeout(r,2000));
  await shot('04-收件箱.png');
})();
