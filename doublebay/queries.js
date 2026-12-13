'use strict';
// Double Bay read/write queries shared by the server routes and the
// standalone map app. Every function takes a better-sqlite3-style db
// (prepare().run/get/all, transaction()); the app supplies an adapter over
// sql.js with the same surface.

const P = require('./parse');
const { addReview } = require('./importer');

const blank = v => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');

function summary(db) {
  const one = sql => db.prepare(sql).get();
  const lastUpload = src => (db.prepare("SELECT max(imported_at) t FROM dbay_imports WHERE source=? AND status='ok'").get(src) || {}).t || null;
  return {
    buildings: one('SELECT count(*) n FROM dbay_buildings').n,
    sales: one('SELECT count(*) n FROM dbay_sales').n,
    das: one('SELECT count(*) n FROM dbay_das').n,
    rp_records: one('SELECT count(*) n FROM dbay_rp_records').n,
    review_open: one("SELECT count(*) n FROM dbay_review WHERE status='open'").n,
    last_upload: { CityScope: lastUpload('CityScope'), 'RP Data': lastUpload('RP Data'), RCA: lastUpload('RCA') },
  };
}

// Whole-building last sale: excludes part-share transfers and strata lot sales.
const LAST_SALE_SQL = `SELECT sale_date, price, buyer, source FROM dbay_sales
  WHERE building_id=? AND is_partial=0 AND is_strata_lot=0 AND sale_date IS NOT NULL ORDER BY sale_date DESC LIMIT 1`;

function decorate(b, last, now) {
  const l = b.tenure === 'Strata' ? null : last;
  const years = l ? P.yearsSince(l.sale_date, now) : null;
  return {
    ...b, last_sale_date: l ? l.sale_date : null, last_sale_price: l ? l.price : null,
    last_buyer: l ? l.buyer : null, last_sale_source: l ? l.source : null, years_held: years,
    hold_band: P.holdBand(years, b.tenure), long_held: b.tenure !== 'Strata' && years != null && years >= 15,
  };
}

function buildings(db, { withGeometry = false } = {}) {
  const rows = db.prepare(`SELECT b.id, b.address, b.building_name, b.street, b.no_lo, b.no_hi, b.tenure, b.plans,
      b.lot_dp, b.site_area, b.zone, b.zone_source_code, b.fsr, b.height_m, b.heritage, b.owner, b.owner_type,
      b.owner_source, b.council_owned, b.lat, b.lng, b.lots_in_export, b.description, b.tenants
      ${withGeometry ? ', b.geometry' : ''},
      (SELECT count(*) FROM dbay_da_sites s WHERE s.building_id=b.id) AS da_count,
      (SELECT group_concat(DISTINCT d.status) FROM dbay_da_sites s JOIN dbay_das d ON d.id=s.da_id
         WHERE s.building_id=b.id AND d.is_past=0) AS da_statuses,
      (SELECT count(*) FROM dbay_notes n WHERE n.building_id=b.id) AS note_count
    FROM dbay_buildings b ORDER BY b.street, b.no_lo`).all();
  const last = db.prepare(LAST_SALE_SQL);
  const now = new Date();
  return rows.map(b => decorate(b, last.get(b.id), now));
}

function building(db, id) {
  const b = db.prepare('SELECT * FROM dbay_buildings WHERE id=?').get(id);
  if (!b) return null;
  const out = decorate(b, db.prepare(LAST_SALE_SQL).get(id), new Date());
  out.titles = db.prepare('SELECT rpd, plan, title_ref, record_type, site_area, source FROM dbay_titles WHERE building_id=? ORDER BY record_type, rpd').all(id);
  out.sales = db.prepare(`SELECT id, sale_date, date_precision, price, buyer, vendor, agent, sale_type, is_partial, is_strata_lot,
      off_market, source, source_ref, corroborated_by, source_text, notes, title_rpd, created_at
    FROM dbay_sales WHERE building_id=? ORDER BY sale_date DESC NULLS LAST, id DESC`).all(id);
  out.das = db.prepare(`SELECT d.id, d.da_number, d.status, d.description, d.application_type, d.lodged_date, d.determined_date,
      d.cost, d.is_past, d.portal_url, d.source, d.source_text
    FROM dbay_da_sites s JOIN dbay_das d ON d.id=s.da_id WHERE s.building_id=? ORDER BY d.is_past, d.lodged_date DESC`).all(id);
  for (const d of out.das) {
    d.history = db.prepare('SELECT old_status, new_status, source, changed_at FROM dbay_da_history WHERE da_id=? ORDER BY id').all(d.id);
  }
  out.rp_records = db.prepare(`SELECT address, property_type, sale_price, sale_date, sale_type, agency, parcel_details,
      owner_names, owner_type, match_method, newer_than_cityscope
    FROM dbay_rp_records WHERE building_id=? ORDER BY sale_date DESC NULLS LAST LIMIT 300`).all(id);
  out.notes = db.prepare('SELECT id, note, created_at FROM dbay_notes WHERE building_id=? ORDER BY id DESC').all(id);
  out.review_open = db.prepare("SELECT count(*) n FROM dbay_review WHERE building_id=? AND status='open'").get(id).n;
  return out;
}

function addNote(db, buildingId, note) {
  if (blank(note)) throw new Error('Note is empty');
  if (!db.prepare('SELECT 1 FROM dbay_buildings WHERE id=?').get(buildingId)) throw new Error('Building not found');
  return db.prepare('INSERT INTO dbay_notes (building_id, note) VALUES (?, ?)').run(buildingId, String(note).trim()).lastInsertRowid;
}

// Off-market and team-known deals. Price optional (blank = undisclosed).
function addManualSale(db, buildingId, s) {
  if (!db.prepare('SELECT 1 FROM dbay_buildings WHERE id=?').get(buildingId)) throw new Error('Building not found');
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s.sale_date || '')) throw new Error('Sale date is required (yyyy-mm-dd)');
  const price = blank(s.price) ? null : Number(String(s.price).replace(/[$,\s]/g, ''));
  if (price != null && !Number.isFinite(price)) throw new Error('Price must be a number');
  const key = `MANUAL:${buildingId}|${s.sale_date}|${price == null ? '' : price}|${String(s.buyer || '').toLowerCase()}`;
  const info = db.prepare(`INSERT OR IGNORE INTO dbay_sales (building_id, dedupe_key, sale_date, date_precision, price, buyer, vendor,
      agent, sale_type, off_market, source, entered_by, notes)
    VALUES (?, ?, ?, 'exact', ?, ?, ?, ?, ?, ?, 'Manual', ?, ?)`).run(
    buildingId, key, s.sale_date, price, s.buyer || null, s.vendor || null, s.agent || null,
    s.sale_type || (s.off_market ? 'Off-market' : null), s.off_market === false ? 0 : 1, s.entered_by || null, s.notes || null);
  if (!info.changes) throw new Error('That sale is already recorded');
  return info.lastInsertRowid;
}

function reviewList(db, status = 'open') {
  return db.prepare(`SELECT r.*, b.address AS building_address FROM dbay_review r
    LEFT JOIN dbay_buildings b ON b.id=r.building_id
    WHERE (?='all' OR r.status=?) ORDER BY r.kind, b.address, r.id LIMIT 2000`).all(status, status)
    .map(r => ({ ...r, payload: r.payload ? JSON.parse(r.payload) : null }));
}

function imports(db) {
  return db.prepare('SELECT * FROM dbay_imports ORDER BY id DESC LIMIT 100').all()
    .map(r => ({ ...r, summary: r.summary ? JSON.parse(r.summary) : null }));
}

// Accept applies the incoming value; dismiss just closes the item.
// Unmatched items need a building_id to accept (link the row to a building).
function resolveReview(db, id, action, buildingId) {
  const r = db.prepare('SELECT * FROM dbay_review WHERE id=?').get(id);
  if (!r) throw Object.assign(new Error('Review item not found'), { status: 404 });
  if (r.status !== 'open') return { id, status: r.status, unchanged: true };
  if (action === 'dismiss') {
    db.prepare("UPDATE dbay_review SET status='dismissed', resolved_at=datetime('now') WHERE id=?").run(id);
    return { id, status: 'dismissed' };
  }
  const p = r.payload ? JSON.parse(r.payload) : {};
  if (r.kind === 'conflict') {
    const allowed = ['owner', 'tenure', 'zone', 'fsr', 'height_m', 'site_area'];
    if (!allowed.includes(r.field)) throw new Error(`Field ${r.field} cannot be applied from Review`);
    db.prepare(`UPDATE dbay_buildings SET ${r.field}=?, updated_at=datetime('now') WHERE id=?`).run(r.incoming_value, r.building_id);
    if (r.field === 'owner') {
      db.prepare(`UPDATE dbay_buildings SET owner_type=?, owner_source=?, owner_import_id=?, owner_updated_at=datetime('now') WHERE id=?`)
        .run(P.ownerType(r.incoming_value), r.source, r.import_id, r.building_id);
    }
  } else if (r.kind === 'newer_sale') {
    db.prepare(`INSERT OR IGNORE INTO dbay_sales (building_id, dedupe_key, sale_date, date_precision, price, vendor, agent,
        sale_type, is_strata_lot, source, source_ref, source_text, import_id)
      VALUES (?, ?, ?, 'exact', ?, ?, ?, ?, ?, 'RP Data', ?, ?, ?)`).run(
      r.building_id, `RP:${p.record_key}`, p.sale_date, p.sale_price || null, p.vendors || null, p.agency || null,
      p.sale_type || null, /\//.test(p.address || '') ? 1 : 0, p.parcel || null, `${p.address} (${p.property_type || ''})`, r.import_id);
  } else if (r.kind === 'pending_sale') {
    // Acknowledged only: the sale is added when a later export shows it settled.
  } else if (r.kind === 'unmatched') {
    if (!buildingId) throw new Error('Choose the building this row belongs to');
    if (!db.prepare('SELECT id FROM dbay_buildings WHERE id=?').get(buildingId)) throw new Error('Building not found');
    if (r.source === 'RP Data') {
      db.prepare("UPDATE dbay_rp_records SET building_id=?, match_method='Manual (Review)' WHERE record_key=?")
        .run(buildingId, (r.review_key || '').replace('rp-unmatched:', ''));
    } else if (r.source === 'RCA') {
      db.prepare(`INSERT OR IGNORE INTO dbay_sales (building_id, dedupe_key, sale_date, date_precision, price, buyer, vendor,
          source, source_ref, source_text, import_id) VALUES (?, ?, ?, 'exact', ?, ?, ?, 'RCA', ?, ?, ?)`).run(
        buildingId, `RCA:${p.deal_id}:${p.property_id}`, p.date, p.price, p.buyer, p.seller,
        `RCA deal ${p.deal_id} / property ${p.property_id}`, [p.property_name, p.address].filter(Boolean).join(', '), r.import_id);
      if (p.lat != null && p.lng != null) {
        db.prepare('UPDATE dbay_buildings SET lat=?, lng=? WHERE id=? AND lat IS NULL').run(p.lat, p.lng, buildingId);
      }
    }
    db.prepare('UPDATE dbay_review SET building_id=? WHERE id=?').run(buildingId, id);
  }
  db.prepare("UPDATE dbay_review SET status='accepted', resolved_at=datetime('now') WHERE id=?").run(id);
  return { id, status: 'accepted' };
}

function resolveBulk(db, ids, action) {
  const done = [], failed = [];
  db.transaction(() => {
    for (const id of ids) {
      try { done.push(resolveReview(db, Number(id), action)); } catch (e) { failed.push({ id, error: e.message }); }
    }
  })();
  return { done: done.length, failed };
}

// ── Public layers (cadastre, zoning ...) cached in the database ───────────
function cacheGet(db, layer) {
  const r = db.prepare('SELECT * FROM dbay_layer_cache WHERE layer=?').get(layer);
  return r ? { ...r, payload: r.payload ? JSON.parse(r.payload) : null } : null;
}
function cacheSet(db, layer, payload, error) {
  db.prepare(`INSERT INTO dbay_layer_cache (layer, payload, feature_count, fetched_at, error) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(layer) DO UPDATE SET payload=COALESCE(excluded.payload, payload), feature_count=COALESCE(excluded.feature_count, feature_count),
      fetched_at=excluded.fetched_at, error=excluded.error`).run(
    layer, payload ? JSON.stringify(payload) : null,
    payload && payload.features ? payload.features.length : null,
    new Date().toISOString().replace('T', ' ').slice(0, 19), error || null);
}

// Footprints and planning controls from public layers. Fills blanks only, so
// CityScope values always win; zone etc. disagreements are left alone.
function setBuildingGeometry(db, id, { geometry, lat, lng, lot_dp, heritage, zone, fsr, height_m, site_area }) {
  const b = db.prepare('SELECT * FROM dbay_buildings WHERE id=?').get(id);
  if (!b) return 0;
  const set = {};
  if (geometry) set.geometry = JSON.stringify(geometry);                 // geometry is ours to refresh
  if (lat != null && lng != null && (b.lat == null || geometry)) { set.lat = lat; set.lng = lng; }
  for (const [k, v] of Object.entries({ lot_dp, heritage, zone, fsr, height_m, site_area })) {
    if (!blank(v) && blank(b[k])) set[k] = v;
  }
  const keys = Object.keys(set);
  if (!keys.length) return 0;
  return db.prepare(`UPDATE dbay_buildings SET ${keys.map(k => `${k}=?`).join(', ')} WHERE id=?`).run(...keys.map(k => set[k]), id).changes;
}

module.exports = {
  summary, buildings, building, addNote, addManualSale, reviewList, imports, resolveReview, resolveBulk,
  cacheGet, cacheSet, setBuildingGeometry, addReview,
};
