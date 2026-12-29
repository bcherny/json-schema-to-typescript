// node cmp.js tsDir rsDir srcDir
const fs=require('fs');const [,,a,b,src]=process.argv;
const cat={same:[],bothFail:[],onlyRustFails:[],onlyTsFails:[],differ:[]};
for(const f of new Set(fs.readdirSync(a))){const n=f.replace(/\.(d\.ts|error)$/,'');const ok=f.endsWith('.d.ts');
const rok=fs.existsSync(`${b}/${n}.d.ts`);
if(ok&&rok)(fs.readFileSync(`${a}/${f}`,'utf8')===fs.readFileSync(`${b}/${f}`,'utf8')?cat.same:cat.differ).push(n);
else if(!ok&&!rok)cat.bothFail.push(n);else (ok?cat.onlyRustFails:cat.onlyTsFails).push(n)}
const uses=(n)=>{let t='';try{t=fs.readFileSync(`${src}/${n}.json`,'utf8')}catch{}const o=[];
if(/"\$ref"\s*:\s*"(?!#)/.test(t))o.push('remote');if(/"if"\s*:/.test(t))o.push('if');if(/"not"\s*:/.test(t))o.push('not');return o.join('+')||'plain'};
for(const k in cat){const g={};for(const n of cat[k])(g[uses(n)]??=[]).push(n);console.log(k,cat[k].length,Object.fromEntries(Object.entries(g).map(([x,y])=>[x,y.length])))}
fs.writeFileSync('/tmp/b/differ.json',JSON.stringify(cat));
console.log('plain differ:',cat.differ.filter(n=>uses(n)=='plain').slice(0,40).join(' '));console.log('plain rust fails:',cat.onlyRustFails.filter(n=>uses(n)=='plain').slice(0,40).join(' '));
