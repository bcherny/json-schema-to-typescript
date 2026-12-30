const {Worker,isMainThread,workerData,parentPort}=require('worker_threads');const fs=require('fs');const {isDeepStrictEqual:eq}=require('util');const N='/tmp/w/js/node_modules/'
const tool=process.argv[2]||workerData?.tool
if(isMainThread){const idx=JSON.parse(fs.readFileSync('/tmp/w/index.json'));fs.mkdirSync('/tmp/w/out/'+tool,{recursive:true});fs.mkdirSync('/tmp/w/res',{recursive:true});const rows=[];let q=[...idx],live=0
 const spawn=()=>{const w=new Worker(__filename,{workerData:{tool},stdout:true,stderr:true,resourceLimits:{maxOldGenerationSizeMb:1500}});live++;let cur,tm,dead=false
  const next=()=>{cur=q.shift();if(!cur){dead=true;w.terminate();if(--live===0)done();return}w.postMessage(cur);tm=setTimeout(()=>kill('timeout'),8000)}
  const kill=s=>{if(dead)return;dead=true;clearTimeout(tm);rows.push({...cur,state:s});w.terminate();live--;if(q.length)spawn();else if(!live)done()}
  w.on('message',r=>{clearTimeout(tm);if(!dead){rows.push(r);next()}});w.on('error',()=>kill('crash'));next()}
 let fin=false;const done=()=>{if(fin)return;fin=true;fs.writeFileSync(`/tmp/w/res/${tool}.json`,JSON.stringify(rows));process.exit(0)}
 for(let i=0;i<2;i++)spawn()
}else{const z=require(N+'zod');
// inline local refs as its README asks; a ref inside itself becomes {} (its own CLI does the same with --depth)
 const deref=root=>{let n=0;const at=r=>r.slice(1).split('/').slice(1).reduce((o,k)=>o?.[decodeURIComponent(k).replace(/~1/g,'/').replace(/~0/g,'~')],root);const go=(s,st)=>{if(++n>2e5)throw Error('too large to inline');if(Array.isArray(s))return s.map(x=>go(x,st));if(!s||typeof s!=='object')return s;if(typeof s.$ref==='string'&&s.$ref[0]==='#'){if(st.includes(s.$ref))return{};return go(at(s.$ref)??{},[...st,s.$ref])}return Object.fromEntries(Object.entries(s).filter(([k])=>k!=='definitions'&&k!=='$defs').map(([k,v])=>[k,go(v,st)]))};return go(root,['#'])}
 const build=async(e,schema)=>{switch(tool){
  case'zod-native':return z.fromJSONSchema(schema)
  case'zfjs':return require(N+'zod-from-json-schema').convertJsonSchemaToZod(schema)
  case'jstz':{const {jsonSchemaToZod}=await import(N+'json-schema-to-zod/dist/esm/index.js');const d=deref(schema);const c=jsonSchemaToZod(d,{module:'cjs',name:'Root',zodVersion:4});fs.writeFileSync(`/tmp/w/out/${tool}/${e.n}.ts`,c);return require('/home/user/json-schema-to-typescript/node_modules/esbuild').transformSync(c,{loader:'ts'}).code}
  default:{const c=fs.readFileSync(`/tmp/w/out/${tool}/${e.n}.ts`,'utf8');return require('/home/user/json-schema-to-typescript/node_modules/esbuild').transformSync(c,{loader:'ts',format:'cjs'}).code}}}
 const load=c=>{if(typeof c!=='string')return c;const m={exports:{}};new Function('require','module','exports',c)(x=>x==='zod'?z:require(x),m,m.exports);return m.exports.RootSchema||m.exports.Root||m.exports}
 parentPort.on('message',async e=>{const r={...e};try{let c;const schema=JSON.parse(fs.readFileSync(`/tmp/w/cases/${e.n}/schema.json`));try{c=await build(e,schema)}catch(x){return parentPort.postMessage({...r,state:'crash',err:String(x).slice(0,200)})}
  let s;try{s=load(c);if(!s?.safeParse)throw Error('no schema exported')}catch(x){return parentPort.postMessage({...r,state:'broken',err:String(x).slice(0,200)})}
  const tests=JSON.parse(fs.readFileSync(`/tmp/w/cases/${e.n}/tests.json`)).map(t=>{let o;try{o=s.safeParse(t.data)}catch(x){o={success:false,error:x}}return{valid:t.valid,lax:o.success,rt_lax:t.valid&&o.success&&eq(JSON.parse(JSON.stringify(o.data)??'null'),t.data),err_lax:o.success?undefined:String(o.error?.message||o.error).slice(0,300)}})
  parentPort.postMessage({...r,state:'ok',tests})}catch(x){parentPort.postMessage({...r,state:'crash',err:String(x).slice(0,200)})}})}
