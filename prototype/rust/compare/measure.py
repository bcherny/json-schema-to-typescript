import subprocess,sys,time,os,statistics as s,json
# m.py N out label cmd...   -> min/median wall ms, user+sys, peak MB
n=int(sys.argv[1]);out=sys.argv[2];c=sys.argv[3:];t=[];mem=0;cpu=[]
for i in range(n+1):
    f=open(out,'wb');a=time.perf_counter();p=subprocess.Popen(c,stdout=f,stderr=subprocess.PIPE);err=p.stderr.read();_,st,ru=os.wait4(p.pid,0);b=time.perf_counter()
    if st: print("FAIL",c[-1],err[-300:]);sys.exit()
    if i or n==1:t.append((b-a)*1000);cpu.append((ru.ru_utime+ru.ru_stime)*1000);mem=max(mem,ru.ru_maxrss/1024)
print(f"min {min(t):.1f} median {s.median(t):.1f} ms, cpu {s.median(cpu):.0f} ms, peak {mem:.0f} MB")
