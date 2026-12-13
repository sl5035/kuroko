import math, random
from scipy.stats import norm, binomtest
za=norm.ppf(0.975); zb=norm.ppf(0.8)
def n_connor(psi,d): return (za*math.sqrt(psi)+zb*math.sqrt(psi-d*d))**2/d**2
for psi,d in [(0.2,.1),(0.25,.1),(0.3,.1),(0.35,.1),(0.3,.2),(0.35,.25),(0.4,.25)]:
    print(psi,d,round(n_connor(psi,d),1))
# simulate exact McNemar power
def power(n,psi,d,reps=4000,seed=1):
    r=random.Random(seed); p10=(psi+d)/2; p01=(psi-d)/2; hit=0
    for _ in range(reps):
        b=c=0
        for _ in range(n):
            u=r.random()
            if u<p10: b+=1
            elif u<p10+p01: c+=1
        if b+c>0 and binomtest(b,b+c,0.5).pvalue<0.05 and b>c: hit+=1
    return hit/reps
for n,psi in [(155,.2),(194,.25),(234,.3),(240,.3),(240,.25)]:
    print('sim',n,psi,power(n,psi,.1))
# CI half width for paired diff
for n,psi in [(240,.3),(480,.3),(40,.35)]:
    print('hw',n,psi,1.96*math.sqrt((psi-.01)/n))
# kappa CI
po,pe,n=.92,.5,200
print('kappa se',math.sqrt(po*(1-po)/n)/(1-pe)*1.96)
