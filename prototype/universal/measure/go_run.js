const fs=require('fs'),cp=require('child_process');const G='/tmp/w/gomod/';const idx=JSON.parse(fs.readFileSync('/tmp/w/index.json'))
const log=fs.readFileSync(process.argv[2],'utf8');const bad=new Set([...log.matchAll(/^# x\/(\S+)/gm)].map(m=>m[1]))
for(const t of process.argv.slice(3)){const have=new Set(fs.readdirSync(G+t));const ok=[...have].filter(p=>!bad.has(t+'/'+p));fs.mkdirSync(G+'cmd/'+t,{recursive:true})
fs.writeFileSync(G+`cmd/${t}/main.go`,`package main
import ("encoding/json";"fmt";"os"
${ok.map(p=>`"x/${t}/${p}"`).join('\n')}
)
var M = map[int]func([]byte)([]byte,error){
${ok.map(p=>`${p.slice(1)}: ${p}.Try,`).join('\n')}
}
type T struct{ Data json.RawMessage; Valid bool }
func try(f func([]byte)([]byte,error), b []byte)(o []byte, err error){ defer func(){ if r:=recover(); r!=nil { err=fmt.Errorf("panic %v", r) } }(); return f(b) }
func main(){ out:=map[int][]map[string]any{}; for n,f := range M { b,_:=os.ReadFile(fmt.Sprintf("/tmp/w/cases/%d/tests.json",n)); var ts []T; json.Unmarshal(b,&ts); rs:=[]map[string]any{}
 for _,t:=range ts { o,err:=try(f,t.Data); r:=map[string]any{"valid":t.Valid,"lax":err==nil}; if err!=nil { r["err_lax"]=err.Error() } else { r["out"]=json.RawMessage(o) }; rs=append(rs,r) }; out[n]=rs }
 json.NewEncoder(os.Stdout).Encode(out) }
`)
cp.execSync(`go build -mod=mod -ldflags='-s -w' -gcflags='-e=3' -o /tmp/w/gomod/bin-${t} ./cmd/${t}`,{cwd:G,stdio:'inherit'})
const R=JSON.parse(cp.execSync(G+'bin-'+t,{maxBuffer:1<<30}));const {isDeepStrictEqual:eq}=require('util')
const rows=idx.map(e=>{const p='p'+e.n,b={n:e.n,set:e.set,id:e.id};if(!have.has(p))return{...b,state:'crash'};if(bad.has(t+'/'+p))return{...b,state:'broken'};const ts=JSON.parse(fs.readFileSync(`/tmp/w/cases/${e.n}/tests.json`));return{...b,state:'ok',tests:R[e.n].map((r,i)=>({valid:r.valid,lax:r.lax,err_lax:r.err_lax,rt_lax:r.valid&&r.lax&&eq(r.out,ts[i].data)}))}})
fs.writeFileSync(`/tmp/w/res/${t}.json`,JSON.stringify(rows))}
