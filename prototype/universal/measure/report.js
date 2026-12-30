const fs=require('fs');const W='/tmp/w/res/';const tools=process.argv.slice(2);
for(const set of ['store','suite']){console.log('\n'+set.padEnd(22),'schemas works  valid-accepted  invalid-rejected  roundtrip-of-all-valid')
const idx=JSON.parse(fs.readFileSync('/tmp/w/index.json')).filter(e=>e.set===set);const V=idx.reduce((a,e)=>a+e.v,0),I=idx.reduce((a,e)=>a+e.i,0)
for(const t of tools){const [f,k='lax']=t.split(':');const rows=JSON.parse(fs.readFileSync(W+f+'.json')).filter(r=>r.set===set);const ok=rows.filter(r=>r.state==='ok');const T=ok.flatMap(r=>r.tests);const p=(a,b)=>`${a}/${b} ${(100*a/b).toFixed(0)}%`.padEnd(17)
console.log(t.padEnd(22),`${ok.length}/${rows.length}`.padEnd(14),p(T.filter(x=>x.valid&&x[k]).length,V),p(T.filter(x=>!x.valid&&!x[k]).length,I),p(T.filter(x=>x['rt_'+k]).length,V), JSON.stringify(rows.reduce((a,r)=>(a[r.state]=(a[r.state]||0)+1,a),{})))}}
