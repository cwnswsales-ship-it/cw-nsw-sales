# Build prompt: Double Bay Commercial Core Map (new tab on CW NSW Sales platform)

To start: open Claude Code in the cw-nsw-sales repo, check out the `double-bay-map` branch, and say "Follow docs/double-bay/BUILD_PROMPT.md". Put the two sample exports and the seed register in `private/` (gitignored) first.

---

## Context

Read `HANDOVER.md` first. This repo is an Express + SQLite + vanilla-JS single-page app (`server.js`, `db.js`, `public/index.html`), password-protected via `APP_PASSWORD`, deployed on Railway from `main`. Follow its conventions exactly: schema changes as idempotent migrations in `db.js`, startup fixups in `server.js`, Chart.js and xlsx served from `public/vendor/`, ExcelJS for workbook output, `npm test` before every commit, verify by driving a real browser with playwright-core.

Add a new **Double Bay** tab: an interactive map of every building in the Double Bay commercial core, showing sales history, ownership, and all development applications and approvals in play. It must refresh itself with minimal manual input. For the Cushman & Wakefield Investment Sales NSW team only.

There is **no** CoreLogic API or RCA feed licence. Sales and ownership data comes from manual CityScope and RP Data exports. Do not scrape CityScope, RP Data, RCA or any other licensed platform.

Work on the `double-bay-map` branch. Do not merge to `main` (which deploys) until Matt has reviewed it.

## Data security (non-negotiable)

- **This GitHub repository is public.** No CityScope or RP Data content, owner names, sample exports or the seed register may ever be committed: not in `seeds/`, `exports/`, fixtures or tests. `private/` is gitignored for local copies of the sample files.
- Licensed and owner data lives only in the SQLite database and is only served from authenticated API routes behind the existing password.
- Exports are loaded through an **upload control in the Double Bay tab**, not from the repo. Exclude the new Double Bay tables from `scripts/export-all.js` output (or write them to a separate gitignored file) so they cannot leak into `exports/` by accident.
- Public layers (cadastre, zoning, DAs) can be fetched server-side and cached.

## Data sources

| Layer | Source | Refresh |
|---|---|---|
| Lot boundaries | NSW Spatial Services cadastre (public ArcGIS REST service) | Monthly |
| Zoning, height, FSR, heritage | NSW Planning Portal EPI Primary Planning Layers (public ArcGIS REST service) | Monthly |
| Development applications | NSW Planning Portal Online DA Data API (free subscription key, Woollahra LGA) | Daily |
| State significant / HDA projects | NSW Major Projects portal, plus a manual sheet tab seeded from Matt's HDA register | Weekly |
| Sales and owners | CityScope and RP Data exports uploaded in the Double Bay tab | On upload |
| Off-market and team-known deals | Manual entry form inside the tab | As entered |

Verify each endpoint and field name before relying on it. If the DA API key is pending, fall back to Woollahra Council's DA tracker only if its terms allow automated access; otherwise leave the layer empty and flag it.

## Commercial core boundary

1. Pull all E1 Local Centre (and any MU1 Mixed Use) zoned land in Double Bay from the Woollahra LEP 2014 zoning layer.
2. Dissolve into a single boundary polygon and store it in the database.
3. Let a team user adjust the boundary on the map (draw/edit) and save the change.
4. Build a **Buildings** register: one row per lot/DP (and strata plan where relevant) inside the boundary, with address, lot/DP, site area, zoning, height and FSR controls.

## Export formats (confirmed from real exports, 13 Dec 2026)

**CityScope** (file named like `211_12132026192359.xls`)
- Not a real Excel file. It is an HTML table saved with an .xls extension. Detect by content, not extension, and parse it as HTML.
- 19 columns: Street Address, Building Name, Description, Building Grade, NABERS, Historic Listings, Tenant List, Leasing, Proposals, Owner, Lease Term, Sales History, Building Services, Managing Agent, Zoning, Street Frontages, Site Area, Title Details, Valuations.
- One row per title. A strata building appears once for the whole plan (`RPD: /SPnnnnn.`) and once per lot (`RPD: 14/SPnnnnn. Title Ref: ...`). Group by Street Address to get one building.
- **Sales History is free text.** Pattern: `Bought for $X,XXX,XXX (cd DD.MM.YYYY, td DD.MM.YYYY) by <Buyer> Pty Ltd. Was scheduled for auction...`. Each sentence is a possible sale event. Take price from the first `$` figure (handle `$29.3 million`), date from `cd dd.mm.yyyy`, else `td dd.mm.yyyy`, else `Month YYYY` (set to the 1st), else a bare year. Buyer is the text after `by` up to `;`, ` for $`, ` in <Month>`, ` with`, ` through` or end of sentence. Agent is the text after `agent`. Skip sentences about asking prices, passed-in auctions, valuations or rent unless they also say bought/sold/traded/acquired. Flag sentences mentioning a share, interest, per cent or % as partial transfers and exclude them from "last sale". Keep the source sentence on every parsed record.
- **Proposals is free text.** Pattern: `DA nnn/yyyy for <works> at an estimated cost of $NN.N million was lodged in <Month YYYY> and approved in <Month YYYY>. Past proposals: nnn/yyyy for <works> was lodged in <Month YYYY>, refused in <Month YYYY> and upheld with Amended Plans in <Month YYYY>.` Split on DA numbers (`nnn/yyyy`, with or without `DA`). Status is the **last** of approved / upheld / refused / withdrawn / lodged / deferred mentioned for that DA (so refused then approved on amended plans = approved). Anything after `Past proposals:` is historical.
- **Zoning** example: `Local Centre (B2). FSR 2.5:1. Height Limit 18.1m. LGA: Woollahra Municipal Council.` Extract zone code, FSR and height. Note CityScope still uses the old B2 code (now E1).
- **Owner** is narrative text with entity, address and beneficial owners. Store as is. `The registered proprietors of Strata Plan nnnnn` marks strata.

**RP Data** (file named like `propertyExport_20261213202046.xlsx`)
- Real .xlsx. Row 1 holds the search string (e.g. the suburb searched), row 2 is blank, headers are on row 3.
- 30 columns including Street Address, Property Type, Land Size (m²), Floor Size (m²), Sale Price, Sale Date (`09 Dec 2026`), Sale Type, Agency, Development Zone, Parcel Details (`unit/SPnnnnn`), Owner 1 to 3 Name, Owner Type, Vendor 1 to 3 Name.
- `-` means empty. Sale Price can be `Not Disclosed` or a nominal `$1`; treat anything under $10,000 as undisclosed.
- **Owner names are surnames only.** Never overwrite a CityScope owner with an RP Data owner.
- The export covers the whole suburb (about 4,190 records, mostly residential). Keep only records that match a core building, plus unmatched Commercial / Business / Other records on core streets (send those to Review).

**Matching RP Data to buildings**
1. By plan number first (SP or DP in Parcel Details against the plans in CityScope Title Details).
2. Then by street name and number: strip any unit prefix (`31/51 EXAMPLE STREET` becomes 51 Example St), normalise Street/Road/Avenue/Lane/Place, and match if the number falls inside the CityScope address range **on the same side of the street** (same odd/even parity). Without the parity check, an odd-numbered building wrongly matches the even-numbered building opposite.
3. Flag for checking (do not overwrite) when RP Data shows a sale more than 90 days later than CityScope's last sale. Many of these are strata units in a newer building, not a sale of the whole building.

**Reference implementation and test fixture**
The Python parser in the Appendix produced these results from the 13 Dec 2026 exports. Port it to Node in the server (the Docker image is `node:20-slim` with no Python), and treat these counts as the acceptance test:
- 153 buildings (128 freehold or single title, 25 strata) from 266 CityScope rows
- 474 sale events after de-duplication
- 64 DA records (26 approved, 7 approved on appeal, 7 approved after refusal, 10 refused, 11 lodged with no determination recorded, 3 unknown)
- 967 RP Data records kept, 818 matched to a building
- 45 freehold buildings unsold for 15+ years

Matt will supply both sample files. Matt will put `Double_Bay_Core_Seed_Register.xlsx` in `private/`. It shows the target shape of the data (tabs: Buildings, Long-held targets, DAs, Sales history, Titles, RP Data matched, Review). Use it to check results, then load real data through the upload control, not by committing it.

## Ingestion (the "minimal input" part)

- An **Upload exports** control in the tab accepts one or more files. Detect the source from content (CityScope is HTML, RP Data is .xlsx with headers on row 3).
- Normalise fields, match each row to the Buildings register by lot/DP first and address second, dedupe against existing sales, write new records, and log the import (file name, date, rows added, rows sent to Review).
- Unmatched rows go to a **Review** list in the tab rather than being dropped.
- Keep the source and import date on every sale and owner record. Never overwrite a non-blank value silently; flag conflicts for review (same principle as the existing seed merge).
- Daily server job (use the existing `setInterval` pattern with crash guards): pull DAs for Woollahra LGA, keep those inside the boundary, upsert by DA number, and record status changes with dates.

Matt's ongoing input should be one export per source roughly monthly, uploaded in the tab. Nothing else.

## Map (front end)

- Leaflet, with an aerial base layer and a clean street base layer toggle.
- Each building polygon coloured by years since last sale (e.g. sold within 2 yrs, 2 to 5, 5 to 10, 10+, no recorded sale). Long-held assets should stand out as canvassing targets.
- Layer toggles: Sales, DAs by status (lodged, under assessment, approved, refused, under construction), State/HDA projects, Council-owned sites.
- DA markers styled by status, sized by estimated cost of works where available.
- Filters: last sale date range, sale price range, holding period, zoning, owner type (company, trust, private, government), DA status.
- Search box: address, owner name or DA number.

## Building panel (on click)

- Address, lot/DP, site area, zoning, height, FSR, heritage.
- Current owner (name, entity type, acquisition date and price, source of the record).
- Full sales history table.
- All DAs and modifications for the site with status, description, lodged/determined dates and a link to the Planning Portal record.
- Holding period and a "long-held" flag.
- Buttons: **Order title search** (opens InfoTrack/NSW LRS in a new tab with lot/DP pre-copied; no automated purchasing), **Add note**, **Add off-market sale**.

## Pull data

- Export the current filtered view to CSV (all fields).
- Export a one-page building summary as PDF.
- Export a filtered owner list formatted for import into Property One (use "PRIVATE" as the company where the owner company is unknown).

## Weekly digest

An in-app **What's new** panel on the tab, plus an optional Monday 7:00am Sydney email if SMTP settings are present in env vars (the app has no mailer yet; add one only behind env config and leave it off if unset). Contents:
- New DAs lodged in the core
- DA status changes (especially approvals)
- New sales ingested
- Imports that need review
- Reminder if no CityScope/RP Data upload has been received in 35 days

## Design

- Use the app's existing brand tokens (C&W red `#ed1c24`, navy `#221c4e`) and its conventions: red is not used for financial figures. Do not use Gotham or Chronicle; use the app's existing web font.
- Leaflet must be served from `public/vendor/` like Chart.js, not a CDN.
- Australian English throughout. No em dashes in any UI copy.
- Mobile friendly: map full screen, panel as a bottom sheet on phones.

## Build order

1. Read `HANDOVER.md` and the repo; confirm the auth, routing and migration patterns. Report back before coding.
2. Schema migrations for buildings, titles, sales, DAs, imports and review items.
3. Boundary and Buildings register from cadastre and zoning.
4. Map with public layers and DA ingestion (daily job).
5. Upload and import pipeline for CityScope (HTML .xls) and RP Data (.xlsx) per the Export formats section, with Review. Pass the acceptance counts using the files in `private/`.
6. Building panel, filters and search.
7. Exports and Property One owner list.
8. What's new panel and optional email digest.
9. `npm test`, browser-verify end to end, confirm `git status` shows nothing from `private/` and no licensed data anywhere in the diff, then add a Double Bay section to `HANDOVER.md`.

Note: the office network currently blocks `*.up.railway.app` (see HANDOVER.md). The tab will not be usable in the office until the custom domain is set up.

Ask before making any change to existing tabs.


## Appendix: reference parser (Python)

Also saved as `docs/double-bay/reference_parser.py`. Usage: `python reference_parser.py <cityscope.xls> <rpdata.xlsx>`. Requires pandas, lxml and openpyxl. It is the reference for the Node port and for checking the acceptance counts locally; it is not deployed.

```python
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

```
