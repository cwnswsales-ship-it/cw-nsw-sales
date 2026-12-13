'use strict';
// Double Bay API. Every route sits behind requireAuth: the data is licensed
// (CityScope, RP Data, RCA) and includes owner names.

const express = require('express');
const P = require('./parse');
const { importFile, addReview } = require('./importer');

const UPLOAD_LIMIT = '80mb';     // RP Data suburb exports run to ~30 MB (embedded photos)

module.exports = function mountDoubleBay(app, { db, requireAuth, backupDb }) {
  const backup = () => { if (backupDb) backupDb().catch(e => console.error('[dbay] backup after write failed:', e.message)); };
  const wrap = fn => (req, res) => {
    try { fn(req, res); } catch (e) { console.error('[dbay]', req.method, req.path, e); res.status(500).json({ error: e.message }); }
  };

  // ── Upload: one file per request, raw bytes, name in a header ────────────
  app.post('/api/dbay/import', requireAuth,
    express.raw({ type: () => true, limit: UPLOAD_LIMIT }),
    wrap((req, res) => {
      const name = decodeURIComponent(req.get('X-File-Name') || 'upload');
      if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Empty upload' });
      const t0 = Date.now();
      const result = importFile(db, req.body, name);
      console.log(`[dbay] import ${name}: ${result.source || 'unknown'} ${result.status} in ${Date.now() - t0}ms`);
      if (result.status === 'ok') backup();
      res.status(result.status === 'ok' ? 200 : 422).json(result);
    }));

  app.get('/api/dbay/imports', requireAuth, wrap((req, res) => {
    res.json(db.prepare('SELECT * FROM dbay_imports ORDER BY id DESC LIMIT 100').all()
      .map(r => ({ ...r, summary: r.summary ? JSON.parse(r.summary) : null })));
  }));

  // ── Overview counts for the tab header ────────────────────────────────────
  app.get('/api/dbay/summary', requireAuth, wrap((req, res) => {
    const one = sql => db.prepare(sql).get();
    const lastUpload = src => (one(`SELECT max(imported_at) t FROM dbay_imports WHERE source='${src}' AND status='ok'`) || {}).t || null;
    res.json({
      buildings: one('SELECT count(*) n FROM dbay_buildings').n,
      sales: one('SELECT count(*) n FROM dbay_sales').n,
      das: one('SELECT count(*) n FROM dbay_das').n,
      rp_records: one('SELECT count(*) n FROM dbay_rp_records').n,
      review_open: one("SELECT count(*) n FROM dbay_review WHERE status='open'").n,
      last_upload: { CityScope: lastUpload('CityScope'), 'RP Data': lastUpload('RP Data'), RCA: lastUpload('RCA') },
    });
  }));

  // ── Buildings (list; the map and panel build on this) ────────────────────
  app.get('/api/dbay/buildings', requireAuth, wrap((req, res) => {
    const rows = db.prepare(`SELECT b.id, b.address, b.building_name, b.street, b.no_lo, b.no_hi, b.tenure, b.plans,
        b.site_area, b.zone, b.zone_source_code, b.fsr, b.height_m, b.heritage, b.owner, b.owner_type, b.owner_source,
        b.council_owned, b.lat, b.lng, b.lots_in_export,
        (SELECT count(*) FROM dbay_da_sites s WHERE s.building_id=b.id) AS da_count
      FROM dbay_buildings b ORDER BY b.street, b.no_lo`).all();
    const last = db.prepare(`SELECT sale_date, price, buyer, source FROM dbay_sales
      WHERE building_id=? AND is_partial=0 AND is_strata_lot=0 AND sale_date IS NOT NULL ORDER BY sale_date DESC LIMIT 1`);
    const now = new Date();
    res.json(rows.map(b => {
      const l = b.tenure === 'Strata' ? null : last.get(b.id);
      const years = l ? P.yearsSince(l.sale_date, now) : null;
      return { ...b, last_sale_date: l ? l.sale_date : null, last_sale_price: l ? l.price : null,
        last_buyer: l ? l.buyer : null, last_sale_source: l ? l.source : null, years_held: years,
        hold_band: P.holdBand(years, b.tenure), long_held: b.tenure !== 'Strata' && years != null && years >= 15 };
    }));
  }));

  // ── Review list ───────────────────────────────────────────────────────────
  app.get('/api/dbay/review', requireAuth, wrap((req, res) => {
    const status = req.query.status || 'open';
    const rows = db.prepare(`SELECT r.*, b.address AS building_address FROM dbay_review r
      LEFT JOIN dbay_buildings b ON b.id=r.building_id
      WHERE (?='all' OR r.status=?) ORDER BY r.kind, b.address, r.id LIMIT 2000`).all(status, status);
    res.json(rows.map(r => ({ ...r, payload: r.payload ? JSON.parse(r.payload) : null })));
  }));

  // Accept applies the incoming value; dismiss just closes the item.
  // Unmatched items need a building_id to accept (link the row to a building).
  function resolve(id, action, buildingId) {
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
      const b = db.prepare('SELECT id FROM dbay_buildings WHERE id=?').get(buildingId);
      if (!b) throw new Error('Building not found');
      if (r.source === 'RP Data') {
        db.prepare("UPDATE dbay_rp_records SET building_id=?, match_method='Manual (Review)' WHERE record_key=?")
          .run(buildingId, (r.review_key || '').replace('rp-unmatched:', ''));
      } else if (r.source === 'RCA') {
        db.prepare(`INSERT OR IGNORE INTO dbay_sales (building_id, dedupe_key, sale_date, date_precision, price, buyer, vendor,
            source, source_ref, source_text, import_id) VALUES (?, ?, ?, 'exact', ?, ?, ?, 'RCA', ?, ?, ?)`).run(
          buildingId, `RCA:${p.deal_id}:${p.property_id}`, p.date, p.price, p.buyer, p.seller,
          `RCA deal ${p.deal_id} / property ${p.property_id}`, [p.property_name, p.address].filter(Boolean).join(', '), r.import_id);
      }
      db.prepare('UPDATE dbay_review SET building_id=? WHERE id=?').run(buildingId, id);
    }
    db.prepare("UPDATE dbay_review SET status='accepted', resolved_at=datetime('now') WHERE id=?").run(id);
    return { id, status: 'accepted' };
  }

  app.post('/api/dbay/review/:id/:action(accept|dismiss)', requireAuth, (req, res) => {
    try {
      const out = db.transaction(() => resolve(Number(req.params.id), req.params.action, req.body && req.body.building_id))();
      backup();
      res.json(out);
    } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });

  app.post('/api/dbay/review/bulk', requireAuth, (req, res) => {
    const { ids, action } = req.body || {};
    if (!Array.isArray(ids) || !['accept', 'dismiss'].includes(action)) return res.status(400).json({ error: 'ids[] and action required' });
    const done = [], failed = [];
    db.transaction(() => {
      for (const id of ids) {
        try { done.push(resolve(Number(id), action)); } catch (e) { failed.push({ id, error: e.message }); }
      }
    })();
    backup();
    res.json({ done: done.length, failed });
  });

  // Exposed for other Double Bay modules (manual entry, DA sync).
  return { addReview: r => addReview(db, r) };
};
