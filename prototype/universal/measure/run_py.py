import sys,json,os,signal,subprocess,math,io,contextlib,types,warnings
from multiprocessing import get_context
warnings.filterwarnings('ignore')
W='/tmp/w'; tool=sys.argv[1]; idx=json.load(open(W+'/index.json'))
class TO(BaseException): pass
def h(*a): raise TO()
def eq(a,b):
    if isinstance(a,bool) or isinstance(b,bool): return a is b
    if isinstance(a,(int,float)) and isinstance(b,(int,float)): return a==b
    if type(a)!=type(b): return False
    if isinstance(a,dict): return a.keys()==b.keys() and all(eq(a[k],b[k]) for k in a)
    if isinstance(a,list): return len(a)==len(b) and all(map(eq,a,b))
    return a==b
def gen(n):
    f=f'{W}/out/{tool}/{n}.py'
    if tool.startswith('ours') or tool=='qt-py': return open(f).read()
    from datamodel_code_generator import generate,InputFileType,DataModelType
    from pathlib import Path
    kw=dict(collapse_root_models=False)
    if tool=='dcg-best': kw=dict(use_title_as_name=False,field_constraints=True,use_annotated=True,enum_field_as_literal='all',allof_merge_mode='all')
    generate(Path(f'{W}/cases/{n}/schema.json'),input_file_type=InputFileType.JsonSchema,output=Path(f),output_model_type=DataModelType.PydanticV2BaseModel,class_name='Root',disable_timestamp=True,**kw)
    return open(f).read()
def one(e):
    n=e['n']; r=dict(n=n,set=e['set'],id=e['id'])
    signal.signal(signal.SIGALRM,h); signal.alarm(20)
    try:
        try:
            with contextlib.redirect_stdout(io.StringIO()),contextlib.redirect_stderr(io.StringIO()): src=gen(n)
        except TO: raise
        except BaseException as x: return {**r,'state':'crash','err':(type(x).__name__+': '+str(x))[:200]}
        name=f'm{n}'; m=types.ModuleType(name); sys.modules[name]=m
        try:
            exec(compile(src,name,'exec'),m.__dict__)
            if tool=='qt-py':
                fd=getattr(m,'root_from_dict'); td=m.root_to_dict
                dec=lambda s,strict:fd(json.loads(s)); enc=lambda v:td(v)
            else:
                from pydantic import TypeAdapter
                ta=TypeAdapter(m.Root)
                dec=lambda s,strict:ta.validate_json(s,strict=strict)
                enc=lambda v:json.loads(ta.dump_json(v,by_alias=True,exclude_unset=True))
        except TO: raise
        except BaseException as x: return {**r,'state':'broken','err':(type(x).__name__+': '+str(x))[:200]}
        res=[]
        for t in json.load(open(f'{W}/cases/{n}/tests.json')):
            s=json.dumps(t['data']); row={'valid':t['valid']}
            for strict in ([False,True] if tool!='qt-py' else [False]):
                k='strict' if strict else 'lax'
                try:
                    v=dec(s,strict); row[k]=True
                    if t['valid']:
                        try: row['rt_'+k]=eq(enc(v),t['data'])
                        except TO: raise
                        except BaseException as x: row['rt_'+k]=False
                except TO: raise
                except BaseException as x: row[k]=False; row['err_'+k]=str(x)[:300]
            res.append(row)
        return {**r,'state':'ok','tests':res}
    except TO: return {**r,'state':'timeout'}
    finally: signal.alarm(0)
if __name__=='__main__':
    sys.setrecursionlimit(3000)
    os.makedirs(f'{W}/out/{tool}',exist_ok=True); os.makedirs(W+'/res',exist_ok=True)
    import datamodel_code_generator,pydantic,time
    ctx=get_context('fork'); rows=[]; J=int(sys.argv[2]) if len(sys.argv)>2 else 4
    def child(e,f):
        r=one(e); json.dump(r,open(f+'.tmp','w')); os.rename(f+'.tmp',f); os._exit(0)
    os.makedirs(f'{W}/res/{tool}.d',exist_ok=True); q=list(idx); live=[]
    while q or live:
        while q and len(live)<J:
            e=q.pop(0); f=f"{W}/res/{tool}.d/{e['n']}.json"
            if os.path.exists(f): os.remove(f)
            p=ctx.Process(target=child,args=(e,f)); p.start(); live.append((p,e,f,time.time()))
        time.sleep(.01)
        for x in list(live):
            p,e,f,t=x
            if not p.is_alive() or time.time()-t>15:
                if p.is_alive(): p.kill()
                p.join(); live.remove(x)
                rows.append(json.load(open(f)) if os.path.exists(f) else dict(n=e['n'],set=e['set'],id=e['id'],state='timeout' if time.time()-t>15 else 'crash'))
    json.dump(rows,open(f'{W}/res/{tool}.json','w'))
