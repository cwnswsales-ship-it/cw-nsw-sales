'use strict';
// Double Bay: parsers for the three manual exports.
//
//   CityScope  HTML table saved as .xls (one row per title, free-text history)
//   RP Data    real .xlsx, search string on row 1, headers on row 3
//   RCA        legacy binary .xls "Transactions Report", headers on row 5
//
// This is a port of docs/double-bay/reference_parser.py. The reference is the
// spec: where its behaviour looks odd (for example the case-sensitive "by"
// match) it is kept, because the acceptance counts were produced with it.
// Nothing here touches the database.

// Runs in Node (server) and in the browser (standalone map app, bundled by
// scripts/build-dbay-app.js). In the browser SheetJS is the global XLSX and
// files arrive as Uint8Array rather than Buffer.
let XLSX = (typeof globalThis !== 'undefined' && globalThis.XLSX) || null;
if (!XLSX) XLSX = require(require('path').join(__dirname, '..', 'public', 'vendor', 'xlsx.full.min.js'));

const isNodeBuffer = b => typeof Buffer !== 'undefined' && Buffer.isBuffer(b);
function text(buf, n) {
  const part = n ? buf.subarray(0, n) : buf;
  return isNodeBuffer(part) ? part.toString('utf8') : new TextDecoder('utf-8').decode(part);
}

// Stable, dependency-free string hash (cyrb53, two seeds -> 26 hex chars).
// Used for dedupe keys, so it must give the same answer in Node and browser.
function hash(str) {
  const h = seed => {
    let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
  };
  return h(0) + h(7).slice(0, 12);
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july',
  'august', 'september', 'october', 'november', 'december'];
const MONTH_RE = 'January|February|March|April|May|June|July|August|September|October|November|December';

const blank = v => v === null || v === undefined || (typeof v === 'string' && v.trim() === '') || (typeof v === 'number' && Number.isNaN(v));
const str = v => (blank(v) ? null : String(v));
const pad = n => String(n).padStart(2, '0');

function isoDate(y, m, d) {
  y = +y; m = +m; d = +d;
  if (!y || !m || !d || m > 12 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return null;          // 31.02.2010 etc.
  return `${y}-${pad(m)}-${pad(d)}`;
}

// "March 2004" -> 2004-03-01
function monthYearToIso(s) {
  if (!s) return null;
  const m = String(s).match(new RegExp(`(${MONTH_RE})\\s+(\\d{4})`, 'i'));
  return m ? isoDate(m[2], MONTHS.indexOf(m[1].toLowerCase()) + 1, 1) : null;
}

function decodeEntities(s) {
  return s.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)));
}

// ─── Source detection ───────────────────────────────────────────────────────
function detectSource(buf, fileName = '') {
  const head = text(buf, 4096);
  if (/<table/i.test(head) || /<html/i.test(head)) {
    const all = text(buf);
    if (/Street Address/i.test(all) && /Title Details/i.test(all) && /Sales History/i.test(all)) return 'CityScope';
    return null;
  }
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b;                         // xlsx
  const isCfb = buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11;      // legacy xls
  if (!isZip && !isCfb) return null;
  let rows;
  try { rows = sheetRows(buf, 12); } catch (e) { return null; }
  const flat = rows.map(r => r.map(v => (v == null ? '' : String(v))).join('|')).join('\n');
  if (/Deal ID\|Property ID/.test(flat) || /Transactions Report/.test(flat)) return 'RCA';
  if (/Parcel Details/.test(flat) && /Street Address/.test(flat)) return 'RP Data';
  return null;
}

function sheetRows(buf, maxRows) {
  const opts = { type: isNodeBuffer(buf) ? 'buffer' : 'array', cellDates: false };
  if (maxRows) opts.sheetRows = maxRows;
  const wb = XLSX.read(buf, opts);
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, raw: true, blankrows: true });
}

// ─── Shared helpers (ported 1:1 from the reference) ─────────────────────────
function plan(t) {
  if (typeof t !== 'string' || blank(t)) return { title: null, plans: null };
  const m = t.match(/RPD:\s*([^.]*?)\.?(?:\s+Title|$)/);
  const s = m ? m[1].trim() : t;
  const set = new Set();
  for (const p of s.matchAll(/(?:(\w+)\/)?((?:SP|DP)\d+)/g)) set.add(p[2]);
  return { title: s, plans: set.size ? [...set].sort() : null };
}

function addrParts(a) {
  a = String(a).split(',')[0].trim();
  const m = a.match(/^(?:shop\s*\S+\s*,?\s*)?([\dA-Z]+)(?:\s*-\s*([\dA-Z]+))?\s+(.*)$/i);
  if (!m) return { lo: null, hi: null, street: null };
  const n = x => { if (!x) return null; const d = x.replace(/\D/g, ''); return d ? parseInt(d, 10) : null; };
  const lo = n(m[1]);
  const hi = n(m[2]) || lo;
  const street = normStreet(m[3]);
  return { lo, hi, street };
}

function normStreet(s) {
  return String(s).toUpperCase().replace(/\s+/g, ' ')
    .replace(/STREET/g, 'ST').replace(/ROAD/g, 'RD').replace(/AVENUE/g, 'AVE')
    .replace(/LANE/g, 'LN').replace(/PLACE/g, 'PL').trim();
}

function parseDate(s) {
  let m = s.match(/cd\s*(?:&\s*td\s*)?(\d{2})\.(\d{2})\.(\d{4})/);
  if (m) return { date: isoDate(m[3], m[2], m[1]), precision: 'exact' };
  m = s.match(/td\s*(\d{2})\.(\d{2})\.(\d{4})/);
  if (m) return { date: isoDate(m[3], m[2], m[1]), precision: 'exact' };
  m = s.match(new RegExp(`(${MONTH_RE})\\s+(?:\\d{1,2},\\s*)?(\\d{4})`, 'i'));
  if (m) return { date: isoDate(m[2], MONTHS.indexOf(m[1].toLowerCase()) + 1, 1), precision: 'month' };
  m = s.match(/\b(19[5-9]\d|20[0-2]\d)\b/);
  if (m) return { date: isoDate(m[1], 1, 1), precision: 'year' };
  return { date: null, precision: null };
}

function money(s) {
  const m = String(s).match(/\$\s?([\d,.]+)\s*(m|million)?/i);
  if (!m) return null;
  const v = parseFloat(m[1].replace(/,/g, '').replace(/\.+$/, ''));
  if (!Number.isFinite(v)) return null;
  return m[2] ? v * 1e6 : v;
}

const BUY_WORDS = /bought|sold|traded|acquired|purchased/i;

function salesFromText(text) {
  const out = [];
  if (typeof text !== 'string' || blank(text)) return out;
  for (const s of text.split(/(?<=[a-z0-9)])\.\s+(?=[A-Z])/)) {
    if (!s.includes('$')) continue;
    if (/passed in|asking|for sale|valued|valuation|rent/i.test(s) && !BUY_WORDS.test(s)) continue;
    if (!/bought|sold|traded|acquired|purchased|transferred/i.test(s)) continue;
    const { date, precision } = parseDate(s);
    const price = money(s);
    const b = s.match(new RegExp(`\\bby\\s+(.+?)(?:;|\\s+for\\s+\\$|\\s+in\\s+(?:${MONTH_RE})|\\s+with\\s|\\s+through\\s|$)`));
    let buyer = b ? b[1].replace(/^[ .]+|[ .]+$/g, '') : null;
    if (buyer && /^(?:survivorship|will)/i.test(buyer)) buyer = null;
    const ag = s.match(/agents?\s+(.+?)(?:;|$)/);
    out.push({
      price, date, date_precision: precision, buyer: buyer || null,
      agent: ag ? ag[1].replace(/^[ .]+|[ .]+$/g, '') : null,
      partial: /share|interest|per cent|%/i.test(s),
      text: s.trim(),
    });
  }
  return out;
}

function zoning(z) {
  z = String(z);
  const g = re => { const m = z.match(re); return m ? m[1] : null; };
  return { zone: g(/\((\w+)\)/), fsr: g(/FSR\s*([\d.]+):1/), height: g(/Height Limit\s*([\d.]+)m/) };
}

// Woollahra LEP 2014 moved B2 Local Centre to E1 and B4 Mixed Use to MU1.
const ZONE_MAP = { B1: 'E1', B2: 'E1', B4: 'MU1', B6: 'E3', B7: 'E4', IN2: 'E4' };

const DA_STATUS = {
  approved: 'Approved', upheld: 'Approved (on appeal)', refused: 'Refused',
  withdrawn: 'Withdrawn', lodged: 'Lodged (no determination recorded)', deferred: 'Deferred',
};

function dasFromText(p) {
  const out = [];
  if (typeof p !== 'string' || blank(p)) return out;
  const re = /(?:DA\s*)?(\d{1,4}\/(?:19|20)\d{2})\b([\s\S]*?)(?=(?:DA\s*)?\d{1,4}\/(?:19|20)\d{2}\b|$)/g;
  let m;
  while ((m = re.exec(p))) {
    if (m[0] === '') { re.lastIndex++; continue; }
    const da = m[1], body = m[2];
    const cost = /cost/i.test(body) ? money(body) : null;
    const lod = body.match(/lodged in (\w+ \d{4})/);
    const ev = [...body.split('Past proposals')[0].matchAll(/\b(approved|upheld|refused|withdrawn|lodged|deferred)\b/gi)];
    const last = ev.length ? ev[ev.length - 1][1].toLowerCase() : null;
    let status = DA_STATUS[last] || 'Unknown';
    if (status === 'Approved' && /refused/i.test(body)) status = 'Approved (amended after refusal)';
    const ap = body.match(/(?:approved|upheld)[^.]*?\bin (\w+ \d{4})/);
    const desc = body.split(' at an estimated cost')[0].split(' was lodged')[0].split(' was approved')[0]
      .replace(/^\s*for\s+/, '').replace(/^[ .;:]+|[ .;:]+$/g, '');
    const idx = p.indexOf(da);
    out.push({
      da, status,
      lodged: lod ? lod[1] : null,
      determined: ap && !/^(Refused|Withdrawn|Lodged)/.test(status) ? ap[1] : null,
      cost, description: desc.slice(0, 300),
      past: p.slice(0, Math.max(1, idx)).includes('Past proposals'),
      text: (m[0] || '').trim().slice(0, 1000),
    });
  }
  return out;
}

function num(v) {
  if (blank(v)) return null;
  if (typeof v === 'number') return v;
  const n = parseFloat(String(v).replace(/[^\d.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function addressKey(a) {
  return String(a || '').toLowerCase().replace(/\s+/g, ' ').replace(/\s*-\s*/g, '-').trim();
}

function ownerType(owner) {
  if (blank(owner)) return null;
  const o = String(owner);
  if (/registered proprietors of strata plan|^strata:/i.test(o)) return 'Strata';
  if (/council|municipality|state of new south wales|minister|government|transport for nsw|crown|sydney water/i.test(o)) return 'Government';
  if (/\btrust\b|trustee|\bATF\b|as trustee/i.test(o)) return 'Trust';
  if (/pty\.?\s*(ltd|limited)|\blimited\b|\bltd\b|\binc\b|corporation|\bgroup\b|holdings|nominees|investments/i.test(o)) return 'Company';
  return 'Private';
}

// ─── CityScope ──────────────────────────────────────────────────────────────
function parseCityScopeTable(buf) {
  const html = text(buf);
  const rows = [];
  for (const tr of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...tr[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(c =>
      decodeEntities(c[1].replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim());
    rows.push(cells);
  }
  if (!rows.length) throw new Error('CityScope file has no table rows');
  const header = rows[0];
  const need = ['Street Address', 'Title Details', 'Sales History', 'Proposals', 'Owner', 'Zoning'];
  const missing = need.filter(h => !header.includes(h));
  if (missing.length) throw new Error(`CityScope file is missing columns: ${missing.join(', ')}`);
  return rows.slice(1).filter(r => r.some(c => c !== '')).map(r => {
    const o = {};
    header.forEach((h, i) => { o[h] = blank(r[i]) ? null : r[i]; });
    return o;
  });
}

// Returns { rows, titles, sales, das, buildings } in the reference's shapes.
function parseCityScope(buf) {
  const cs = parseCityScopeTable(buf);
  const L = [], S = [], D = [];
  cs.forEach((r, i) => {
    const { title, plans } = plan(r['Title Details']);
    const { lo, hi, street } = addrParts(r['Street Address']);
    const z = zoning(r['Zoning']);
    const ss = salesFromText(r['Sales History']);
    const t = title ? title.trim() : '';
    const whole = !!(title && /^\/?(SP|DP)/.test(t)) || !(title && /^\w+\/SP/.test(t));
    const rec = {
      cs_row: i + 1, address: r['Street Address'], building: r['Building Name'], title,
      title_ref: (String(r['Title Details'] || '').match(/Title Ref:\s*([^.]+)/) || [])[1] || null,
      plans: plans ? plans.join(';') : null,
      record_type: whole ? 'Whole building / site' : 'Strata lot',
      zone: z.zone, fsr: z.fsr, height_m: z.height, site_area: num(r['Site Area']),
      owner: r['Owner'], description: r['Description'], tenants: r['Tenant List'],
      managing_agent: r['Managing Agent'], street, no_lo: lo, no_hi: hi,
    };
    const valid = ss.filter(s => s.date && !s.partial);
    let last = null;
    for (const s of valid) if (!last || s.date > last.date) last = s;
    rec.last_sale_date = last ? last.date : null;
    rec.last_sale_price = last ? last.price : null;
    rec.last_buyer = last ? last.buyer : null;
    for (const s of ss) S.push({ address: r['Street Address'], title, record_type: rec.record_type, ...s });
    for (const d of dasFromText(r['Proposals'])) D.push({ address: r['Street Address'], ...d });
    L.push(rec);
  });

  // De-duplicate like pandas drop_duplicates (first kept; null == null).
  const dedupe = (arr, keyFn) => { const seen = new Set(); return arr.filter(x => { const k = keyFn(x); if (seen.has(k)) return false; seen.add(k); return true; }); };
  const sales = dedupe(S, s => JSON.stringify([s.address, s.date, s.price, s.buyer]));
  const das = dedupe(D, d => JSON.stringify([d.address, d.da]));

  // One building per Street Address, in order of first appearance.
  // Rows with no street address cannot be placed (pandas groupby drops them
  // in the reference); they go to Review instead.
  const unplaced = L.filter(rec => blank(rec.address));
  const groups = new Map();
  for (const rec of L) {
    if (blank(rec.address)) continue;
    const k = rec.address;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(rec);
  }
  const buildings = [];
  for (const [address, g] of groups) {
    const w = g.filter(x => x.record_type === 'Whole building / site');
    const base = w.length ? w[0] : g[0];
    const lots = g.filter(x => x.record_type === 'Strata lot');
    const strata = lots.length > 0 || (typeof base.owner === 'string' && base.owner.toLowerCase().includes('registered proprietors'));
    let lst = null;
    for (const x of g) if (x.last_sale_date && (!lst || x.last_sale_date >= lst.last_sale_date)) lst = x;
    const plansAll = new Set();
    g.forEach(x => (x.plans || '').split(';').filter(Boolean).forEach(p => plansAll.add(p)));
    const areas = g.map(x => x.site_area).filter(v => v != null);
    const firstName = g.find(x => !blank(x.building));
    buildings.push({
      address, address_key: addressKey(address),
      building: firstName ? firstName.building : null,
      tenure: strata ? 'Strata' : 'Freehold / single title',
      plans: plansAll.size ? [...plansAll].sort().join(';') : null,
      zone_source_code: base.zone, zone: base.zone ? (ZONE_MAP[base.zone] || base.zone) : null,
      fsr: base.fsr, height_m: base.height_m != null ? parseFloat(base.height_m) : null,
      site_area: areas.length ? Math.max(...areas) : null,
      owner: strata ? `Strata: ${Math.max(lots.length, 1)} lot(s) recorded in CityScope` : base.owner,
      owner_raw: base.owner,
      lots_in_export: lots.length,
      last_sale_date: lst ? lst.last_sale_date : null,
      last_sale_price: lst ? lst.last_sale_price : null,
      last_buyer: lst ? lst.last_buyer : null,
      description: base.description, tenants: base.tenants, managing_agent: base.managing_agent,
      street: base.street, no_lo: base.no_lo, no_hi: base.no_hi,
      rows: g,
    });
  }
  return { rows: L, sales: sales.filter(x => !blank(x.address)), das: das.filter(x => !blank(x.address)), buildings, unplaced, rawCount: cs.length };
}

function yearsSince(iso, today = new Date()) {
  if (!iso) return null;
  const ms = today.getTime() - Date.parse(iso + 'T00:00:00Z');
  return Math.round((ms / 86400000 / 365.25) * 10) / 10;
}

function holdBand(years, tenure) {
  if (tenure === 'Strata') return 'Strata';
  if (years == null) return 'No recorded sale';
  return years < 2 ? '0-2 yrs' : years < 5 ? '2-5 yrs' : years < 10 ? '5-10 yrs' : years < 20 ? '10-20 yrs' : '20+ yrs';
}

// ─── RP Data ────────────────────────────────────────────────────────────────
const RP_MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function rpDate(s) {
  const m = String(s || '').match(/^(\d{1,2}) ([A-Za-z]{3}) (\d{4})$/);
  return m && RP_MONTHS[m[2].toLowerCase()] ? isoDate(m[3], RP_MONTHS[m[2].toLowerCase()], m[1]) : null;
}

function parseRpData(buf) {
  const rows = sheetRows(buf);
  const hi = rows.findIndex(r => r && r.includes('Street Address') && r.includes('Parcel Details'));
  if (hi < 0) throw new Error('RP Data file: header row with Street Address and Parcel Details not found');
  const header = rows[hi].map(h => (h == null ? null : String(h).trim()));
  const searchString = rows[0] && rows[0][0] === 'Search String' ? rows[0][1] : null;
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    if (!r) continue;
    const o = {};
    header.forEach((h, i) => { if (!h) return; let v = r[i]; if (v === '-' ) v = null; if (typeof v === 'string') { v = v.trim(); if (v === '') v = null; } o[h] = v; });
    if (blank(o['Street Address'])) continue;
    const parcel = str(o['Parcel Details']);
    const pm = parcel ? parcel.match(/((?:SP|DP)\d+)/) : null;
    const a = addrParts(String(o['Street Address']).split('/').pop());
    const priceRaw = num(o['Sale Price']);
    const owners = ['Owner 1 Name', 'Owner 2 Name', 'Owner 3 Name'].map(k => str(o[k])).filter(Boolean);
    const vendors = ['Vendor 1 Name', 'Vendor 2 Name', 'Vendor 3 Name'].map(k => str(o[k])).filter(Boolean);
    out.push({
      address: String(o['Street Address']).trim(),
      property_type: str(o['Property Type']),
      land_size: num(o['Land Size (m²)']),
      floor_size: num(o['Floor Size (m²)']),
      sale_price: priceRaw != null && priceRaw >= 10000 ? priceRaw : null,
      sale_price_raw: str(o['Sale Price']),
      sale_date: rpDate(o['Sale Date']),
      sale_type: str(o['Sale Type']),
      agency: str(o['Agency']),
      development_zone: str(o['Development Zone']),
      parcel_details: parcel,
      plan: pm ? pm[1] : null,
      owner_names: owners.join('; ') || null,
      owner_type: str(o['Owner Type']),
      vendor_names: vendors.join('; ') || null,
      street: a.street, no_lo: a.lo, no_hi: a.hi,
      raw: o,
    });
  }
  return { records: out, searchString };
}

function rpIsCommercial(r) {
  return /^(Commercial|Business|Other|Land)/.test(r.property_type || '')
    || ['Business', 'Local Centre', 'Mixed Residential/Commercial'].includes(r.development_zone);
}

// Match one RP-style record ({plan, street, no_lo}) against a building list.
// planMap: plan -> building (last one wins, as in the reference).
function matchToBuilding(r, planMap, buildings) {
  if (r.plan && planMap.has(r.plan)) return { building: planMap.get(r.plan), method: 'Plan number' };
  if (r.street && r.no_lo) {
    const c = buildings.find(b => b.street === r.street && b.no_lo != null && b.no_hi != null
      && b.no_lo <= r.no_lo && b.no_hi >= r.no_lo && (b.no_lo % 2) === (r.no_lo % 2));
    if (c) return { building: c, method: 'Street number in range' };
  }
  return { building: null, method: null };
}

// RCA and manual entries: plan number first, then any building on the same
// street and side whose number range overlaps ("423-431" finds "429").
function matchByOverlap(r, planMap, buildings) {
  for (const p of (r.plans || (r.plan ? [r.plan] : []))) {
    if (planMap.has(p)) return { building: planMap.get(p), method: 'Plan number' };
  }
  if (r.street && r.no_lo) {
    const lo = r.no_lo, hi = r.no_hi || r.no_lo;
    const c = buildings.find(b => b.street === r.street && b.no_lo != null && b.no_hi != null
      && b.no_lo <= hi && b.no_hi >= lo && (b.no_lo % 2) === (lo % 2));
    if (c) return { building: c, method: c.no_lo <= lo && c.no_hi >= lo ? 'Street number in range' : 'Street range overlap' };
  }
  return { building: null, method: null };
}

function buildPlanMap(buildings) {
  const m = new Map();
  for (const b of buildings) for (const p of String(b.plans || '').split(';').filter(Boolean)) m.set(p, b);
  return m;
}

// ─── RCA ────────────────────────────────────────────────────────────────────
// Abbreviations RCA uses in Address ("New S Head Rd").
function rcaStreet(s) {
  let st = normStreet(String(s)
    .replace(/\s+(?:cnr|corner)\b.*$/i, '')            // "Bay St Cnr 1 South Ave" -> "Bay St"
    .replace(/\bNew S Head\b/i, 'New South Head')
    .replace(/\bS\b/g, 'South').replace(/\bN\b/g, 'North'));
  st = st.replace(/\bAV$/, 'AVE').replace(/\bRD\.$/, 'RD');
  if (st === 'NEW SOUTH HEAD') st = 'NEW SOUTH HEAD RD';
  return st;
}

function excelSerialToIso(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
  return d.toISOString().slice(0, 10);
}

function parseRca(buf) {
  const rows = sheetRows(buf);
  const hi = rows.findIndex(r => r && r[0] === 'Deal ID');
  if (hi < 0) throw new Error('RCA file: header row starting "Deal ID" not found');
  const header = rows[hi].map(h => (h == null ? null : String(h).trim()));
  const idx = k => header.indexOf(k);
  const get = (r, k) => { const i = idx(k); return i < 0 ? null : r[i]; };
  const search = (rows.slice(0, hi).find(r => r && typeof r[0] === 'string' && r[0].includes('|')) || [])[0] || null;
  const deals = [];
  for (const r of rows.slice(hi + 1)) {
    if (!r || blank(r[0]) || typeof r[0] !== 'number') continue;   // copyright footer, blanks
    const address = str(get(r, 'Address'));
    const propDeal = str(get(r, 'Prop/Deal'));
    // Portfolio summary rows ("2 of 2 properties") carry no site; the
    // allocated per-property rows follow them.
    const isSummary = /properties/i.test(address || '') || /properties/i.test(propDeal || '');
    let lo = null, hiNo = null, street = null;
    if (address && !isSummary) {
      // "Bay St" with no number: RCA often has the number in Property Name
      // ("4-10 Bay St"); fall back to that.
      const name = str(get(r, 'Property Name'));
      let a = /^\d/.test(address) ? address : (name && /^\d/.test(name) ? name : null);
      if (a) {
        a = a.replace(/\s+(?:And|&)\s+\d+[A-Z]?\b/i, '');           // "21 And 27 Bay St" -> first number
        const p = addrParts(a);
        lo = p.lo; hiNo = p.hi; street = p.street ? rcaStreet(p.street) : null;
      } else {
        street = rcaStreet(address);
      }
    }
    const apn = str(get(r, 'APN'));
    const plans = apn ? [...new Set([...apn.matchAll(/((?:SP|DP)\d+)/g)].map(m => m[1]))] : [];
    deals.push({
      deal_id: String(r[0]), property_id: str(get(r, 'Property ID')),
      status: str(get(r, 'Status')), type: str(get(r, 'Type')), subtype: str(get(r, 'Subtype')),
      date: excelSerialToIso(get(r, 'Date')),
      property_name: str(get(r, 'Property Name')), address, city: str(get(r, 'City')),
      postcode: str(get(r, 'Postal Code')),
      area_m2: num(get(r, 'm²')), land_ha: num(get(r, 'Land Area (ha)')),
      prop_deal: propDeal, is_summary: isSummary,
      price: num(get(r, 'Price (A$)')), price_qualifier: str(get(r, 'Price Qualifier')),
      partial_interest: str(get(r, 'Partial Interest')),
      cap_rate: num(get(r, 'Cap Rate')),
      buyer: str(get(r, 'Owner/Buyer')), buyer_broker: str(get(r, "Buyer's Broker")),
      seller: str(get(r, 'Seller')), seller_broker: str(get(r, "Seller's Broker")),
      comments: str(get(r, 'Comments or Notes')),
      lat: num(get(r, 'Latitude')), lng: num(get(r, 'Longitude')),
      apn, plans, plan: plans[0] || null,
      street, no_lo: lo, no_hi: hiNo,
    });
  }
  return { deals, searchString: search };
}

module.exports = {
  detectSource, parseCityScope, parseRpData, parseRca, rpIsCommercial,
  matchToBuilding, matchByOverlap, buildPlanMap, addrParts, normStreet, addressKey, ownerType,
  salesFromText, dasFromText, zoning, plan, parseDate, money, monthYearToIso,
  yearsSince, holdBand, ZONE_MAP, hash,
};
