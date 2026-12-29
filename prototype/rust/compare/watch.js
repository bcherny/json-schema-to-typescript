const fs=require('fs'),cp=require('child_process');const f=process.argv[2];fs.mkdirSync('/tmp/b/w',{recursive:true});
fs.copyFileSync(f,'/tmp/b/w/in.json');const extra=process.argv.slice(3);
const p=cp.spawn('node',['/home/user/json-schema-to-typescript/dist/src/cli.js','--watch','-i','/tmp/b/w/in.json','-o','/tmp/b/w/out.d.ts',...extra],{stdio:'ignore'});
const s=JSON.parse(fs.readFileSync(f));const wait=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{await wait(2500);const t=[];for(let i=0;i<8;i++){const d='Edit number '+i;s.description=d;if(s.definitions){const k=Object.keys(s.definitions)[0];s.definitions[k].description=d}
const text=JSON.stringify(s);const a=performance.now();fs.writeFileSync('/tmp/b/w/in.json',text);while(!(fs.existsSync('/tmp/b/w/out.d.ts')&&fs.readFileSync('/tmp/b/w/out.d.ts','utf8').includes(d))){await wait(1);if(performance.now()-a>8000){console.log('timeout');break}}t.push(performance.now()-a);await wait(400)}
console.log(f,'watch after save ms',t.map(x=>x.toFixed(0)).join(' '));p.kill()})()
