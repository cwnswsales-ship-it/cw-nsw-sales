import re, sys, pandas as pd, numpy as np
from datetime import date
cs=pd.read_html(sys.argv[1],header=0)[0]
rp=pd.read_excel(sys.argv[2],header=2)
rp=rp[rp['Street Address'].notna()].copy()
rp=rp.replace('-',np.nan)
TODAY=pd.Timestamp('2026-12-13')
MONTHS={m:i for i,m in enumerate(['january','february','march','april','may','june','july','august','september','october','november','december'],1)}

def plan(t):
    if not isinstance(t,str): return None,None
    m=re.search(r'RPD:\s*([^.]*?)\.?(?:\s+Title|$)',t)
    s=m.group(1).strip() if m else t
    p=re.findall(r'(?:(\w+)/)?((?:SP|DP)\d+)',s)
    return s,(sorted({x[1] for x in p}) if p else None)

def addr_parts(a):
    a=str(a).split(',')[0].strip()
    m=re.match(r'^(?:shop\s*\S+\s*,?\s*)?([\dA-Z]+)(?:\s*-\s*([\dA-Z]+))?\s+(.*)$',a,re.I)
    if not m: return None,None,None
    n=lambda x:int(re.sub(r'\D','',x)) if x and re.sub(r'\D','',x) else None
    lo=n(m.group(1)); hi=n(m.group(2)) or lo
    st=re.sub(r'\s+',' ',m.group(3).upper()).replace('STREET','ST').replace('ROAD','RD').replace('AVENUE','AVE').replace('LANE','LN').replace('PLACE','PL').strip()
    return lo,hi,st

def parse_date(s):
    m=re.search(r'cd\s*(?:&\s*td\s*)?(\d{2})\.(\d{2})\.(\d{4})',s)
    if m: return pd.Timestamp(int(m.group(3)),int(m.group(2)),int(m.group(1))),'exact'
    m=re.search(r'td\s*(\d{2})\.(\d{2})\.(\d{4})',s)
    if m: return pd.Timestamp(int(m.group(3)),int(m.group(2)),int(m.group(1))),'exact'
    m=re.search(r'(January|February|March|April|May|June|July|August|September|October|November|December)\s+(?:\d{1,2},\s*)?(\d{4})',s,re.I)
    if m: return pd.Timestamp(int(m.group(2)),MONTHS[m.group(1).lower()],1),'month'
    m=re.search(r'\b(19[5-9]\d|20[0-2]\d)\b',s)
    if m: return pd.Timestamp(int(m.group(1)),1,1),'year'
    return None,None

def money(s):
    m=re.search(r'\$\s?([\d,.]+)\s*(m|million)?',s,re.I)
    if not m: return None
    v=float(m.group(1).replace(',','').rstrip('.'))
    return v*1e6 if m.group(2) else v

def sales(text):
    out=[]
    if not isinstance(text,str): return out
    for s in re.split(r'(?<=[a-z0-9\)])\.\s+(?=[A-Z])',text):
        if '$' not in s: continue
        if re.search(r'passed in|asking|for sale|valued|valuation|rent',s,re.I) and not re.search(r'bought|sold|traded|acquired|purchased',s,re.I): continue
        if not re.search(r'bought|sold|traded|acquired|purchased|transferred',s,re.I): continue
        d,q=parse_date(s); p=money(s)
        b=re.search(r'\bby\s+(.+?)(?:;|\s+for\s+\$|\s+in\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)|\s+with\s|\s+through\s|$)',s)
        buyer=b.group(1).strip(' .') if b else None
        if buyer and re.match(r'^(?:survivorship|will)',buyer,re.I): buyer=None
        ag=re.search(r'agents?\s+(.+?)(?:;|$)',s)
        out.append(dict(price=p,date=d,date_precision=q,buyer=buyer,agent=ag.group(1).strip(' .') if ag else None,partial=bool(re.search(r'share|interest|per cent|%',s,re.I)),text=s.strip()))
    return out

def zoning(z):
    z=str(z); g=lambda r:(re.search(r,z).group(1) if re.search(r,z) else None)
    return g(r'\((\w+)\)'),g(r'FSR\s*([\d.]+):1'),g(r'Height Limit\s*([\d.]+)m')

def das(p):
    out=[]
    if not isinstance(p,str): return out
    for m in re.finditer(r'(?:DA\s*)?(\d{1,4}/(?:19|20)\d{2})\b(.*?)(?=(?:DA\s*)?\d{1,4}/(?:19|20)\d{2}\b|$)',p,re.S):
        body=m.group(2)
        cost=money(body) if re.search(r'cost',body,re.I) else None
        lod=re.search(r'lodged in (\w+ \d{4})',body); ap=re.search(r'approved in (\w+ \d{4})',body)
        ev=[(mm.start(),mm.group(1).lower()) for mm in re.finditer(r'\b(approved|upheld|refused|withdrawn|lodged|deferred)\b',body.split('Past proposals')[0],re.I)]
        last=ev[-1][1] if ev else None
        st={'approved':'Approved','upheld':'Approved (on appeal)','refused':'Refused','withdrawn':'Withdrawn','lodged':'Lodged (no determination recorded)','deferred':'Deferred'}.get(last,'Unknown')
        if st=='Approved' and re.search(r'refused',body,re.I): st='Approved (amended after refusal)'
        ap=re.search(r'(?:approved|upheld)[^.]*?\bin (\w+ \d{4})',body)
        desc=re.sub(r'^\s*for\s+','',body.split(' at an estimated cost')[0].split(' was lodged')[0].split(' was approved')[0]).strip(' .;:')
        out.append(dict(da=m.group(1),status=st,lodged=lod.group(1) if lod else None,approved=ap.group(1) if ap and not st.startswith(('Refused','Withdrawn','Lodged')) else None,cost=cost,description=desc[:300],past='Past proposals' in p[:max(1,p.find(m.group(1)))]))
    return out

rows=[];S=[];D=[]
for i,r in cs.iterrows():
    title,plans=plan(r['Title Details'])
    lo,hi,st=addr_parts(r['Street Address'])
    z,f,h=zoning(r['Zoning'])
    ss=sales(r['Sales History'])
    whole=bool(title and re.match(r'^/?(SP|DP)',title.strip())) or not (title and re.match(r'^\w+/SP',title.strip()))
    rec=dict(cs_row=i+1,address=r['Street Address'],building=r['Building Name'],title=title,plans=';'.join(plans) if plans else None,
             record_type='Whole building / site' if whole else 'Strata lot',zone=z,fsr=f,height_m=h,site_area=r['Site Area'],
             owner=r['Owner'],description=r['Description'],tenants=r['Tenant List'],managing_agent=r['Managing Agent'],
             street=st,no_lo=lo,no_hi=hi)
    valid=[s for s in ss if s['date'] is not None and not s['partial']]
    last=max(valid,key=lambda s:s['date']) if valid else None
    rec.update(last_sale_date=last['date'] if last else None,last_sale_price=last['price'] if last else None,
               last_buyer=last['buyer'] if last else None,years_held=round((TODAY-last['date']).days/365.25,1) if last else None)
    for s in ss: S.append(dict(address=r['Street Address'],title=title,**s))
    for d in das(r['Proposals']): D.append(dict(address=r['Street Address'],**d))
    rows.append(rec)
L=pd.DataFrame(rows); S=pd.DataFrame(S).drop_duplicates(['address','date','price','buyer']); D=pd.DataFrame(D).drop_duplicates(['address','da'])

# buildings: one per address
def agg(g):
    w=g[g.record_type=='Whole building / site']
    base=w.iloc[0] if len(w) else g.iloc[0]
    lots=g[g.record_type=='Strata lot']
    strata=len(lots)>0 or (isinstance(base.owner,str) and 'registered proprietors' in base.owner.lower())
    last=g.dropna(subset=['last_sale_date']).sort_values('last_sale_date')
    lst=last.iloc[-1] if len(last) else None
    own=base.owner if not strata else f"Strata: {max(len(lots),1)} lot(s) recorded in CityScope"
    yrs=None
    if not strata and lst is not None: yrs=lst.years_held
    return pd.Series(dict(address=base.address,building=g.building.dropna().iloc[0] if g.building.notna().any() else None,
        tenure='Strata' if strata else 'Freehold / single title',plans=';'.join(sorted({p for x in g.plans.dropna() for p in x.split(';')})) or None,
        zone=base.zone,fsr=base.fsr,height_m=base.height_m,site_area=g.site_area.max(),owner=own,
        lots_in_export=len(lots),last_sale_date=lst.last_sale_date if lst is not None else None,last_sale_price=lst.last_sale_price if lst is not None else None,
        last_buyer=lst.last_buyer if lst is not None else None,years_held=yrs,
        das=int((D.address==base.address).sum()) if len(D) else 0,street=base.street,no_lo=base.no_lo,no_hi=base.no_hi))
L['_a']=L['address']
B=L.groupby('_a',sort=False).apply(agg,include_groups=False).reset_index(drop=True)
def band(y):
    if y is None or pd.isna(y): return 'No recorded sale'
    return '0-2 yrs' if y<2 else '2-5 yrs' if y<5 else '5-10 yrs' if y<10 else '10-20 yrs' if y<20 else '20+ yrs'
B['hold_band']=[band(y) if t!='Strata' else 'Strata' for y,t in zip(B.years_held,B.tenure)]
B['long_held']=(B.years_held>=15)&(B.tenure!='Strata')

# RP Data matching
rp['plan']=rp['Parcel Details'].astype(str).str.extract(r'((?:SP|DP)\d+)')[0]
def rpaddr(a):
    a=str(a); a=a.split('/')[-1]
    return addr_parts(a)
rp[['no_lo','no_hi','street']]=rp['Street Address'].apply(lambda a:pd.Series(rpaddr(a)))
planmap={p:a for a,ps in zip(B.address,B.plans) if isinstance(ps,str) for p in ps.split(';')}
def match(r):
    if r.plan in planmap: return planmap[r.plan],'Plan number'
    if r.street and r.no_lo:
        c=B[(B.street==r.street)&(B.no_lo<=r.no_lo)&(B.no_hi>=r.no_lo)&((B.no_lo%2)==(r.no_lo%2))]
        if len(c): return c.address.iloc[0],'Street number in range'
    return None,None
rp[['cs_address','match_method']]=rp.apply(lambda r:pd.Series(match(r)),axis=1)
comm=rp['Property Type'].astype(str).str.match(r'Commercial|Business|Other|Land')|rp['Development Zone'].isin(['Business','Local Centre','Mixed Residential/Commercial'])
core_streets=set(B.street.dropna())
R=rp[rp.cs_address.notna()|(comm&rp.street.isin(core_streets))].copy()
R['sale_date']=pd.to_datetime(R['Sale Date'],format='%d %b %Y',errors='coerce')
R['sale_price']=pd.to_numeric(R['Sale Price'].astype(str).str.replace(r'[$,]','',regex=True),errors='coerce').where(lambda v:v>=10000)
# flag RP sales newer than CityScope last sale
lastcs=dict(zip(B.address,B.last_sale_date))
R['newer_than_cityscope']=[(pd.notna(d) and a in lastcs and (pd.isna(lastcs[a]) or d>lastcs[a])) for d,a in zip(R.sale_date,R.cs_address)]
pd.to_pickle(dict(B=B,L=L,S=S,D=D,R=R,rp=rp,cs=cs),'parsed.pkl')
print(len(B),len(L),len(S),len(D),len(R),R.cs_address.notna().sum(),R.newer_than_cityscope.sum())
print(B.tenure.value_counts()); print(B.hold_band.value_counts()); print(D.status.value_counts())
print(S.date.isna().sum(), S.price.isna().sum())

