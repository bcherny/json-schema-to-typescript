const R='/home/user/json-schema-to-typescript/';const fs=require('fs');const {performance}=require('perf_hooks');
const which=process.argv[2],file=process.argv[3],cn=process.argv[4]==='custom',N=+process.argv[5]||30;
const t0=performance.now();let compile;
const customName=(s,k)=>{calls++;return s.title?s.title+'X':k?k+'X':undefined};let calls=0;
if(which=='ts'){const l=require(R+'dist/src');compile=s=>l.compile(s,'Schema',cn?{customName}:{})}
if(which=='addon'){const l=require(R+'prototype/rust/node/jstt.node');compile=s=>l.compile(JSON.stringify(s),'Schema',cn?(s,k)=>customName(JSON.parse(s),k):undefined)}
if(which=='wasm'){compile=require(R+'prototype/rust/wasm/run').compile}
const load=performance.now()-t0;const s=JSON.parse(fs.readFileSync(file,'utf8'));
(async()=>{const t=[];let out;for(let i=0;i<N;i++){const a=performance.now();out=await compile(s);t.push(performance.now()-a)}
const w=t.slice(Math.floor(N/2)).sort((a,b)=>a-b);
console.log(which.padEnd(6),cn?'customName':'','load',load.toFixed(1),'first',t[0].toFixed(1),'warm median',w[w.length>>1].toFixed(2),'calls',calls/N,require('crypto').createHash('md5').update(out).digest('hex').slice(0,8))})()
