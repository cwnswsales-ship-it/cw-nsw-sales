'use strict';
// Double Bay: write parsed exports into the dbay_* tables.
//
// Merge rules (same principle as the main seed merge):
// - A blank field is filled. A matching value is left alone.
// - A differing value in a key field (owner, tenure, zone, FSR, height, site
//   area) is never overwritten: it goes to Review with both values.
// - Descriptive CityScope fields (tenants, description, managing agent,
//   building name, lot count) are refreshed by a newer CityScope export,
//   because the old value came from the same source.
// - RP Data owner names are surnames only and never replace an owner.
// - Every sale, title, DA and RP record keeps its source and import id, and
//   a re-import of the same file adds nothing (unique keys + INSERT OR IGNORE).

const crypto = require('crypto');
const P = require('./parse');

const KEY_FIELDS = ['owner', 'tenure', 'zone', 'fsr', 'height_m', 'site_area'];
const REFRESH_FIELDS = ['building_name', 'description', 'tenants', 'managing_agent', 'lots_in_export'];

const blank = v => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
const same = (a, b) => {
  if (blank(a) && blank(b)) return true;
  if (typeof a === 'number' || typeof b === 'number') return Math.abs(Number(a) - Number(b)) < 1e-6;
  return String(a).replace(/\s+/g, ' ').trim().toLowerCase() === String(b).replace(/\s+/g, ' ').trim().toLowerCase();
};
const sha = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 20);
const today = () => new Date().toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;

function isCouncil(owner) {
  return /woollahra (municipal )?council|municipality of woollahra|council of the municipality of woollahra/i.test(owner || '');
}

function addReview(db, r) {
  const info = db.prepare(`INSERT OR IGNORE INTO dbay_review
    (review_key, source, import_id, kind, building_id, field, current_value, incoming_value, message, payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    r.review_key || null, r.source || null, r.import_id || null, r.kind, r.building_id || null,
    r.field || null, r.current_value == null ? null : String(r.current_value),
    r.incoming_value == null ? null : String(r.incoming_value), r.message || null,
    r.payload ? JSON.stringify(r.payload) : null);
  return info.changes;
}

function loadBuildings(db) {
  const rows = db.prepare('SELECT id, address, address_key, street, no_lo, no_hi, plans, tenure, owner, lat, lng FROM dbay_buildings').all();
  // Fold cadastre / title plan numbers in with the building's own list.
  const tp = db.prepare("SELECT building_id, group_concat(DISTINCT plan) AS plans FROM dbay_titles WHERE plan IS NOT NULL GROUP BY building_id").all();
  const extra = new Map(tp.map(r => [r.building_id, r.plans]));
  for (const b of rows) {
    const set = new Set(String(b.plans || '').split(';').filter(Boolean));
    String(extra.get(b.id) || '').split(',').filter(Boolean).forEach(p => set.add(p));
    b.plans = [...set].sort().join(';') || null;
  }
  return rows;
}

function lastSale(db, buildingId, source) {
  return db.prepare(`SELECT sale_date, price FROM dbay_sales
    WHERE building_id=? AND is_partial=0 AND sale_date IS NOT NULL ${source ? 'AND source=?' : ''}
    ORDER BY sale_date DESC LIMIT 1`).get(...(source ? [buildingId, source] : [buildingId]));
}

// ─── CityScope ──────────────────────────────────────────────────────────────
function importCityScope(db, parsed, importId) {
  const c = { buildings_added: 0, buildings_updated: 0, titles_added: 0, sales_added: 0,
    das_added: 0, da_sites_added: 0, da_status_changes: 0, conflicts: 0, review: 0 };
  const now = new Date().toISOString();
  const getB = db.prepare('SELECT * FROM dbay_buildings WHERE address_key=?');
  const insB = db.prepare(`INSERT INTO dbay_buildings
    (address_key, address, building_name, street, no_lo, no_hi, tenure, plans, site_area, zone, zone_source_code,
     fsr, height_m, owner, owner_type, owner_source, owner_import_id, owner_updated_at, lots_in_export,
     description, tenants, managing_agent, council_owned, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const ids = new Map();

  for (const b of parsed.buildings) {
    const vals = {
      building_name: b.building, street: b.street, no_lo: b.no_lo, no_hi: b.no_hi, tenure: b.tenure,
      plans: b.plans, site_area: b.site_area, zone: b.zone, zone_source_code: b.zone_source_code,
      fsr: b.fsr, height_m: b.height_m, owner: b.owner, lots_in_export: b.lots_in_export,
      description: b.description, tenants: b.tenants, managing_agent: b.managing_agent,
    };
    const ex = getB.get(b.address_key);
    if (!ex) {
      const info = insB.run(b.address_key, b.address, vals.building_name, vals.street, vals.no_lo, vals.no_hi,
        vals.tenure, vals.plans, vals.site_area, vals.zone, vals.zone_source_code, vals.fsr, vals.height_m,
        vals.owner, P.ownerType(b.owner), 'CityScope', importId, now, vals.lots_in_export,
        vals.description, vals.tenants, vals.managing_agent, isCouncil(b.owner_raw) ? 1 : 0, 'CityScope');
      ids.set(b.address, info.lastInsertRowid);
      c.buildings_added++;
      continue;
    }
    ids.set(b.address, ex.id);
    const set = {};
    for (const [f, v] of Object.entries(vals)) {
      if (blank(v) || same(ex[f], v)) continue;
      if (f === 'plans') {                                   // union, never conflict
        const u = new Set([...String(ex.plans || '').split(';'), ...String(v).split(';')].filter(Boolean));
        set.plans = [...u].sort().join(';');
        continue;
      }
      if (blank(ex[f])) { set[f] = v; continue; }
      if (KEY_FIELDS.includes(f)) {
        c.review += addReview(db, {
          review_key: `conflict:${ex.id}:${f}:${sha(String(v))}`, source: 'CityScope', import_id: importId,
          kind: 'conflict', building_id: ex.id, field: f, current_value: ex[f], incoming_value: v,
          message: `CityScope now shows a different ${f.replace('_', ' ')} for ${ex.address}. Not changed; accept to apply.`,
        });
        c.conflicts++;
        continue;
      }
      if (REFRESH_FIELDS.includes(f) && (ex.source === 'CityScope' || blank(ex.source))) set[f] = v;
    }
    if (set.owner !== undefined) {
      Object.assign(set, { owner_type: P.ownerType(set.owner), owner_source: 'CityScope', owner_import_id: importId, owner_updated_at: now });
    }
    if (isCouncil(b.owner_raw) && !ex.council_owned) set.council_owned = 1;
    const keys = Object.keys(set);
    if (keys.length) {
      db.prepare(`UPDATE dbay_buildings SET ${keys.map(k => `${k}=?`).join(', ')}, updated_at=datetime('now') WHERE id=?`)
        .run(...keys.map(k => set[k]), ex.id);
      c.buildings_updated++;
    }
  }

  // Titles: one per CityScope row.
  const insT = db.prepare(`INSERT OR IGNORE INTO dbay_titles
    (building_id, title_key, rpd, plan, title_ref, record_type, site_area, owner, source, import_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const r of parsed.rows) {
    if (blank(r.address)) continue;
    const bid = ids.get(r.address);
    const key = r.title ? `CS:${r.title}` : `CS:${P.addressKey(r.address)}:row`;
    c.titles_added += insT.run(bid, key, r.title, r.plans ? r.plans.split(';')[0] : null, r.title_ref,
      r.record_type, r.site_area, r.owner, 'CityScope', importId).changes;
  }

  // Sales.
  const insS = db.prepare(`INSERT OR IGNORE INTO dbay_sales
    (building_id, dedupe_key, sale_date, date_precision, price, buyer, agent, title_rpd, is_partial, is_strata_lot,
     source, source_text, import_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const s of parsed.sales) {
    const bid = ids.get(s.address);
    const key = `${bid}|${s.date || ''}|${s.price == null ? '' : s.price}|${(s.buyer || '').toLowerCase()}`;
    c.sales_added += insS.run(bid, key, s.date, s.date_precision, s.price, s.buyer, s.agent, s.title,
      s.partial ? 1 : 0, s.record_type === 'Strata lot' ? 1 : 0, 'CityScope', s.text, importId).changes;
  }

  // DAs: one row per DA number, linked to every site CityScope lists it on.
  const getD = db.prepare('SELECT * FROM dbay_das WHERE da_key=?');
  const insD = db.prepare(`INSERT INTO dbay_das
    (da_key, da_number, building_id, address, status, description, application_type, lodged_date, determined_date,
     cost, is_past, source, source_text, import_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insLink = db.prepare('INSERT OR IGNORE INTO dbay_da_sites (da_id, building_id, source) VALUES (?, ?, ?)');
  const insH = db.prepare('INSERT INTO dbay_da_history (da_id, old_status, new_status, source) VALUES (?, ?, ?, ?)');
  for (const d of parsed.das) {
    const bid = ids.get(d.address);
    let ex = getD.get(d.da);
    if (!ex) {
      const info = insD.run(d.da, d.da, bid, d.address, d.status, d.description || null, 'DA',
        P.monthYearToIso(d.lodged), P.monthYearToIso(d.determined), d.cost, d.past ? 1 : 0, 'CityScope', d.text, importId);
      ex = { id: info.lastInsertRowid };
      insH.run(ex.id, null, d.status, 'CityScope');
      c.das_added++;
    } else if (ex.source === 'CityScope' && ex.status !== d.status) {
      // The Planning Portal feed is authoritative once it has the DA; only a
      // CityScope-sourced record is updated from CityScope.
      db.prepare("UPDATE dbay_das SET status=?, determined_date=COALESCE(?, determined_date), updated_at=datetime('now') WHERE id=?")
        .run(d.status, P.monthYearToIso(d.determined), ex.id);
      insH.run(ex.id, ex.status, d.status, 'CityScope');
      c.da_status_changes++;
    }
    c.da_sites_added += insLink.run(ex.id, bid, 'CityScope').changes;
  }

  // Rows with no street address cannot be placed.
  for (const r of parsed.unplaced || []) {
    c.review += addReview(db, {
      review_key: `unplaced:cs:${sha(JSON.stringify([r.building, r.title, r.owner]))}`, source: 'CityScope',
      import_id: importId, kind: 'unmatched',
      message: `CityScope row ${r.cs_row}${r.building ? ` (${r.building})` : ''} has no street address, so it was not placed on a building.`,
      payload: { building: r.building, title: r.title, owner: r.owner, description: r.description },
    });
  }
  return c;
}

// ─── RP Data ────────────────────────────────────────────────────────────────
function importRpData(db, parsed, importId) {
  const c = { records_read: parsed.records.length, kept: 0, matched: 0, added: 0, unmatched_review: 0,
    newer_sale_review: 0, owners_filled: 0, review: 0 };
  const buildings = loadBuildings(db);
  if (!buildings.length) throw new Error('Load a CityScope export first: RP Data rows are matched against the Buildings register.');
  const planMap = P.buildPlanMap(buildings);
  const coreStreets = new Set(buildings.map(b => b.street).filter(Boolean));
  const ins = db.prepare(`INSERT OR IGNORE INTO dbay_rp_records
    (record_key, building_id, match_method, address, property_type, land_size, floor_size, sale_price, sale_date,
     sale_type, agency, development_zone, parcel_details, plan, owner_names, owner_type, vendor_names,
     newer_than_cityscope, raw, import_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const relink = db.prepare('UPDATE dbay_rp_records SET building_id=?, match_method=? WHERE record_key=? AND building_id IS NULL');
  const csLast = new Map();
  const seen = new Map();   // identical rows in one export: keep each, keyed by occurrence

  for (const r of parsed.records) {
    const m = P.matchToBuilding(r, planMap, buildings);
    if (!m.building && !(P.rpIsCommercial(r) && coreStreets.has(r.street))) continue;
    c.kept++;
    if (m.building) c.matched++;
    // RP Data lists some addresses more than once (separate property records,
    // and some exact repeats). Key on the whole row plus its occurrence number
    // so every record is kept once and a re-import adds nothing.
    const rowSig = sha(JSON.stringify(r.raw));
    const nth = (seen.get(rowSig) || 0) + 1;
    seen.set(rowSig, nth);
    const key = `${rowSig}:${nth}`;
    let newer = 0;
    if (m.building && r.sale_date) {
      if (!csLast.has(m.building.id)) csLast.set(m.building.id, lastSale(db, m.building.id, 'CityScope'));
      const l = csLast.get(m.building.id);
      newer = !l || (r.sale_date > l.sale_date && daysBetween(r.sale_date, l.sale_date) > 90) ? 1 : 0;
    }
    const info = ins.run(key, m.building ? m.building.id : null, m.method, r.address, r.property_type, r.land_size,
      r.floor_size, r.sale_price, r.sale_date, r.sale_type, r.agency, r.development_zone, r.parcel_details, r.plan,
      r.owner_names, r.owner_type, r.vendor_names, newer, JSON.stringify(r.raw), importId);
    if (!info.changes) {
      if (m.building) relink.run(m.building.id, m.method, key);
      continue;
    }
    c.added++;
    if (!m.building) {
      const n = addReview(db, {
        review_key: `rp-unmatched:${key}`, source: 'RP Data', import_id: importId, kind: 'unmatched',
        message: `${r.address} (${r.property_type || 'type not recorded'}) is on a core street but matches no building in the register.`,
        payload: { address: r.address, property_type: r.property_type, parcel: r.parcel_details, sale_date: r.sale_date, sale_price: r.sale_price, owners: r.owner_names },
      });
      c.unmatched_review += n; c.review += n;
    } else if (newer) {
      const l = csLast.get(m.building.id);
      const n = addReview(db, {
        review_key: `rp-newer:${key}`, source: 'RP Data', import_id: importId, kind: 'newer_sale',
        building_id: m.building.id, field: 'sale', current_value: l ? l.sale_date : null,
        incoming_value: `${r.sale_date}${r.sale_price ? ` $${Math.round(r.sale_price).toLocaleString('en-AU')}` : ' (price undisclosed)'}`,
        message: `RP Data shows a sale of ${r.address} on ${r.sale_date}, ${l ? `more than 90 days after CityScope's last sale (${l.sale_date})` : 'and CityScope has no dated sale'}. Often a strata unit rather than the whole building. Accept to add it to the sales history.`,
        payload: { record_key: key, address: r.address, parcel: r.parcel_details, sale_date: r.sale_date, sale_price: r.sale_price, sale_type: r.sale_type, agency: r.agency, vendors: r.vendor_names, owners: r.owner_names, property_type: r.property_type },
      });
      c.newer_sale_review += n; c.review += n;
    }
    // Owner: fill a blank only, and only for a whole-building record.
    if (m.building && blank(m.building.owner) && r.owner_names && m.building.tenure !== 'Strata' && !/\//.test(r.address)) {
      db.prepare(`UPDATE dbay_buildings SET owner=?, owner_type=?, owner_source='RP Data (surnames only)',
        owner_import_id=?, owner_updated_at=datetime('now') WHERE id=? AND (owner IS NULL OR owner='')`)
        .run(r.owner_names, r.owner_type && /company/i.test(r.owner_type) ? 'Company' : null, importId, m.building.id);
      m.building.owner = r.owner_names;
      c.owners_filled++;
    }
  }
  return c;
}

// ─── RCA ────────────────────────────────────────────────────────────────────
function importRca(db, parsed, importId) {
  const c = { deals_read: parsed.deals.length, portfolio_summaries_skipped: 0, matched: 0, sales_added: 0,
    sales_corroborated: 0, positions_added: 0, pending_review: 0, unmatched_review: 0, outside_core: 0, review: 0 };
  const buildings = loadBuildings(db);
  if (!buildings.length) throw new Error('Load a CityScope export first: RCA deals are matched against the Buildings register.');
  const planMap = P.buildPlanMap(buildings);
  // An RCA "Near Double Bay" search reaches well beyond the core (Edgecliff,
  // Rose Bay, Point Piper). An unmatched deal goes to Review only when it sits
  // on a core street within the span of core street numbers (plus a margin);
  // anything else is counted as outside the core and left out.
  const span = new Map();
  for (const b of buildings) {
    if (!b.street || b.no_lo == null) continue;
    const s = span.get(b.street) || { lo: Infinity, hi: -Infinity };
    s.lo = Math.min(s.lo, b.no_lo); s.hi = Math.max(s.hi, b.no_hi || b.no_lo);
    span.set(b.street, s);
  }
  const MARGIN = 6;
  const inCore = d => {
    const s = span.get(d.street);
    if (!s) return false;
    if (!d.no_lo) return true;                                  // core street, no number: let a person decide
    return (d.no_hi || d.no_lo) >= s.lo - MARGIN && d.no_lo <= s.hi + MARGIN;
  };
  const insS = db.prepare(`INSERT OR IGNORE INTO dbay_sales
    (building_id, dedupe_key, sale_date, date_precision, price, buyer, vendor, agent, sale_type, is_partial,
     source, source_ref, source_text, import_id, notes)
    VALUES (?, ?, ?, 'exact', ?, ?, ?, ?, ?, ?, 'RCA', ?, ?, ?, ?)`);

  for (const d of parsed.deals) {
    if (d.is_summary) { c.portfolio_summaries_skipped++; continue; }
    const m = P.matchByOverlap(d, planMap, buildings);
    const agent = [d.seller_broker && `Vendor's agent: ${d.seller_broker}`, d.buyer_broker && `Buyer's agent: ${d.buyer_broker}`].filter(Boolean).join('; ') || null;
    const ref = `RCA deal ${d.deal_id} / property ${d.property_id}`;
    const note = [d.price_qualifier && `Price ${d.price_qualifier}`, d.prop_deal && d.prop_deal !== '1 of 1' && `Portfolio deal, property ${d.prop_deal}`,
      d.cap_rate && `Cap rate ${d.cap_rate}%`, d.comments].filter(Boolean).join('. ') || null;
    if (d.status && /pending/i.test(d.status)) {
      // Under contract, not settled: intelligence for Review, not a sale yet.
      if (!m.building && !inCore(d)) { c.outside_core++; continue; }
      const n = addReview(db, {
        review_key: `rca-pending:${d.deal_id}:${d.property_id}`, source: 'RCA', import_id: importId, kind: 'pending_sale',
        building_id: m.building ? m.building.id : null,
        message: `RCA reports a pending sale (${d.status}): ${d.property_name || d.address}${d.date ? ` on ${d.date}` : ''}${d.price ? `, $${Math.round(d.price).toLocaleString('en-AU')}` : ''}${d.buyer ? `, buyer ${d.buyer}` : ''}. Not added to the sales history until it settles.`,
        payload: d,
      });
      c.pending_review += n; c.review += n;
      continue;
    }
    if (!m.building && !inCore(d)) { c.outside_core++; continue; }
    if (!m.building) {
      const n = addReview(db, {
        review_key: `rca-unmatched:${d.deal_id}:${d.property_id}`, source: 'RCA', import_id: importId, kind: 'unmatched',
        message: `RCA deal ${d.deal_id}: ${d.property_name || d.address} (${d.date || 'no date'}${d.price ? `, $${Math.round(d.price).toLocaleString('en-AU')}` : ''}) matches no building in the register.`,
        payload: d,
      });
      c.unmatched_review += n; c.review += n;
      continue;
    }
    c.matched++;
    const b = m.building;
    if (b.lat == null && d.lat != null && d.lng != null) {
      c.positions_added += db.prepare('UPDATE dbay_buildings SET lat=?, lng=? WHERE id=? AND lat IS NULL').run(d.lat, d.lng, b.id).changes;
      b.lat = d.lat; b.lng = d.lng;
    }
    // Same sale already recorded (by CityScope, or an earlier RCA import)?
    const near = d.date ? db.prepare(`SELECT * FROM dbay_sales WHERE building_id=? AND sale_date IS NOT NULL
        AND abs(julianday(sale_date) - julianday(?)) <= 180`).all(b.id, d.date)
      .find(s => s.source_ref === ref || (s.price && d.price && Math.abs(s.price - d.price) / d.price <= 0.03)) : null;
    if (near) {
      if (near.source_ref === ref) continue;                               // re-import
      const fills = {};
      if (blank(near.vendor) && d.seller) fills.vendor = d.seller;
      if (blank(near.agent) && agent) fills.agent = agent;
      if (blank(near.buyer) && d.buyer) fills.buyer = d.buyer;
      const corr = new Set(String(near.corroborated_by || '').split('; ').filter(Boolean));
      corr.add(ref);
      fills.corroborated_by = [...corr].join('; ');
      const ks = Object.keys(fills);
      db.prepare(`UPDATE dbay_sales SET ${ks.map(k => `${k}=?`).join(', ')} WHERE id=?`).run(...ks.map(k => fills[k]), near.id);
      if (!String(near.corroborated_by || '').includes(ref)) c.sales_corroborated++;
      continue;
    }
    c.sales_added += insS.run(b.id, `RCA:${d.deal_id}:${d.property_id}`, d.date, d.price, d.buyer, d.seller, agent,
      d.type && d.subtype ? `${d.type} / ${d.subtype}` : d.type, d.partial_interest ? 1 : 0, ref,
      [d.property_name, d.address].filter(Boolean).join(', '), importId, note).changes;
  }
  return c;
}

// ─── Entry point ────────────────────────────────────────────────────────────
function importFile(db, buf, fileName) {
  const source = P.detectSource(buf, fileName);
  const log = db.prepare("INSERT INTO dbay_imports (file_name, source, status) VALUES (?, ?, 'running')").run(fileName, source || 'Unknown');
  const importId = log.lastInsertRowid;
  try {
    if (!source) throw new Error('Not recognised as a CityScope, RP Data or RCA export. CityScope saves an HTML table as .xls; RP Data is .xlsx with headers on row 3; RCA is a Transactions Report .xls.');
    let parsed, counts, read;
    const run = db.transaction(() => {
      if (source === 'CityScope') { parsed = P.parseCityScope(buf); read = parsed.rawCount; counts = importCityScope(db, parsed, importId); }
      else if (source === 'RP Data') { parsed = P.parseRpData(buf); read = parsed.records.length; counts = importRpData(db, parsed, importId); }
      else { parsed = P.parseRca(buf); read = parsed.deals.length; counts = importRca(db, parsed, importId); }
    });
    run();
    const added = (counts.buildings_added || 0) + (counts.sales_added || 0) + (counts.das_added || 0) + (counts.added || 0);
    const updated = (counts.buildings_updated || 0) + (counts.sales_corroborated || 0) + (counts.da_status_changes || 0);
    db.prepare(`UPDATE dbay_imports SET status='ok', rows_read=?, rows_added=?, rows_updated=?, rows_review=?, summary=? WHERE id=?`)
      .run(read, added, updated, counts.review || 0, JSON.stringify(counts), importId);
    return { id: importId, file_name: fileName, source, status: 'ok', rows_read: read, counts };
  } catch (e) {
    db.prepare("UPDATE dbay_imports SET status='failed', error=? WHERE id=?").run(e.message, importId);
    return { id: importId, file_name: fileName, source, status: 'failed', error: e.message };
  }
}

module.exports = { importFile, importCityScope, importRpData, importRca, addReview, loadBuildings, lastSale };
