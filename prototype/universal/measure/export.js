const R='/home/user/json-schema-to-typescript/';process.chdir(R)
const c=require(R+'test/conformance/run.js');const fs=require('fs');const src=fs.readFileSync(R+'test/schemastore/run.js','utf8')
// reuse the loader without running main
const M=require('module');const m=new M(R+'test/schemastore/x.js',module);m.filename=R+'test/schemastore/x.js';m.paths=M._nodeModulePaths(R+'test/schemastore');m._compile(src+'\nmodule.exports={loadSchemas}',m.filename)
const base=JSON.parse(fs.readFileSync(R+'test/schemastore/baseline.json'))
const co=c.fetchRepository('https://github.com/SchemaStore/schemastore',base.commit)
const {groups}=m.exports.loadSchemas(co,{filter:'','self-contained':true})
const suite=c.fetchSuite();const d7=c.loadSuite(suite).filter(g=>g.draft==='draft7')
const out=[];const Ajv=require(R+'node_modules/ajv').default
for(const [set,gs] of [['store',groups.filter(g=>g.tests.length)],['suite',d7]])for(const g of gs){
 if(JSON.stringify(g.schema).includes('"http://localhost'))continue
 if(typeof g.schema==='boolean')continue
 out.push({set,id:g.id,schema:g.schema,tests:g.tests.map(t=>({data:t.data,valid:t.valid}))})}
out.forEach((o,i)=>{o.n=i;const d=`/tmp/w/cases/${i}`;fs.mkdirSync(d,{recursive:true});fs.writeFileSync(d+'/schema.json',JSON.stringify(o.schema));fs.writeFileSync(d+'/tests.json',JSON.stringify(o.tests));})
fs.writeFileSync('/tmp/w/index.json',JSON.stringify(out.map(o=>({n:o.n,set:o.set,id:o.id,v:o.tests.filter(t=>t.valid).length,i:o.tests.filter(t=>!t.valid).length,size:JSON.stringify(o.schema).length,draft:o.schema.$schema}))))
for(const s of ['store','suite']){const x=out.filter(o=>o.set===s);console.log(s,x.length,'schemas',x.flatMap(o=>o.tests).filter(t=>t.valid).length,'valid',x.flatMap(o=>o.tests).filter(t=>!t.valid).length,'invalid')}
