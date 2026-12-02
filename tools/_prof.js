const fs=require('fs');
const p=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));
const nodes=new Map(p.nodes.map(n=>[n.id,n]));
const self=new Map();
const counts=new Map();
p.samples.forEach(id=>counts.set(id,(counts.get(id)||0)+1));
const total=p.samples.length;
[...counts.entries()].sort((a,b)=>b[1]-a[1]).slice(0,12).forEach(([id,c])=>{
  const n=nodes.get(id); if(!n) return;
  const name=(n.callFrame.functionName||'(anon)')+' @'+(n.callFrame.url||'').split('/').pop()+':'+n.callFrame.lineNumber;
  console.log((c/total*100).toFixed(1).padStart(5)+'%  '+name);
});
