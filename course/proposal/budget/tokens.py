Q=560; D=200; P=12
import collections
R=collections.defaultdict(lambda:[0,0,0])
def add(grp,tier,calls,i,o):
    k=(grp,tier); R[k][0]+=calls; R[k][1]+=calls*i; R[k][2]+=calls*o
# data gen
for c,i,o in [(120,1500,600),(60,1000,400),(50,1000,500),(12,4000,2500),(10,6000,5000),(60,800,400)]: add('gen render','A',P*c,i,o)
add('gen render','A',int(P*312*.1),1500,800)
add('gen check','C-small',int(P*312*1.1),1300,200)
add('gen questions','A',Q+D,400,80); add('gen check','C-small',Q+D,400,50)
add('ledger','B-ledger',P*120,3000,500); add('ledger','B-ledger',P*40,1500,200)
def S3(n,tier='B',gen_in=5700,ver=True,k_in=0):
    add('qa','B-small',n,500,80)          # query parse
    add('qa',tier,n,gen_in,300)
    if ver: add('qa',tier,n,4500,150)
add('qa','B',Q,400,150)          # S0 x1
add('qa','B',Q,5000,250)         # S1 x1
add('qa','B',3*Q,4500,250); add('qa','B',3*Q,4000,150)
S3(3*Q)                          # S3 x3
add('qa','B',int(3.5*Q),5100,200)# S4 x1 (3.5 turns)
# ablations x1
S3(Q,gen_in=5000)                # C3 -temporal
S3(Q,gen_in=5300)                # C4 -rerank (same k, different chunks; approx)
S3(Q,ver=False)                  # C5 -verify
S3(Q,tier='B-small')             # C6 small
S3(Q,gen_in=4000)                # C7 k=5
add('dev','B',D*5,4500,250); add('dev','B',D*5,4000,150)
add('dev','B',D*5*2,5100,225); add('dev','B-small',D*5,500,80)
qruns=Q*(1+1+3+3+1)+Q*5+D*5*2
add('judge','C',qruns,1200,150); add('cite-support','C-small',qruns,3000,100)
T=[0,0,0]; tiers=collections.defaultdict(lambda:[0,0,0])
for k,v in sorted(R.items()):
    print(f'{k[0]:14s}{k[1]:9s}{v[0]:7d}{v[1]/1e6:7.1f}M{v[2]/1e6:6.2f}M')
    for j in range(3): T[j]+=v[j]; tiers[k[1]][j]+=v[j]
for t,v in tiers.items(): print('tier',t,v[0],round(v[1]/1e6,1),round(v[2]/1e6,2))
print('TOTAL',T[0],round(T[1]/1e6,1),round(T[2]/1e6,2),'qruns',qruns)
