// node ref.js outDir shard shards optsJson files...
const {compileFromFile}=require('/home/user/json-schema-to-typescript/dist/src');const fs=require('fs'),path=require('path');
const [,,out,i,n,opts,...files]=process.argv;
(async()=>{for(let k=+i;k<files.length;k+=+n){const f=files[k],b=path.basename(f,'.json');
try{const r=await Promise.race([compileFromFile(f,JSON.parse(opts))]);fs.writeFileSync(`${out}/${b}.d.ts`,r)}catch(e){fs.writeFileSync(`${out}/${b}.error`,String(e.message))}}process.exit()})()
