'use strict';
// Double Bay API. Every route sits behind requireAuth: the data is licensed
// (CityScope, RP Data, RCA) and includes owner names. The logic lives in
// queries.js / importer.js, shared with the standalone map app.

const express = require('express');
const Q = require('./queries');
const { importFile } = require('./importer');

const UPLOAD_LIMIT = '80mb';     // RP Data suburb exports run to ~30 MB (embedded photos)

module.exports = function mountDoubleBay(app, { db, requireAuth, backupDb }) {
  const backup = () => { if (backupDb) backupDb().catch(e => console.error('[dbay] backup after write failed:', e.message)); };
  const handle = (fn, { write = false } = {}) => (req, res) => {
    try {
      const out = fn(req, res);
      if (out === undefined) return;
      if (write) backup();
      res.json(out);
    } catch (e) {
      if (!e.status) console.error('[dbay]', req.method, req.path, e.message);
      res.status(e.status || 400).json({ error: e.message });
    }
  };

  // Upload: one file per request, raw bytes, name in a header.
  app.post('/api/dbay/import', requireAuth, express.raw({ type: () => true, limit: UPLOAD_LIMIT }), (req, res) => {
    const name = decodeURIComponent(req.get('X-File-Name') || 'upload');
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Empty upload' });
    const t0 = Date.now();
    const result = importFile(db, req.body, name);
    console.log(`[dbay] import ${name}: ${result.source || 'unknown'} ${result.status} in ${Date.now() - t0}ms`);
    if (result.status === 'ok') backup();
    res.status(result.status === 'ok' ? 200 : 422).json(result);
  });

  app.get('/api/dbay/imports', requireAuth, handle(() => Q.imports(db)));
  app.get('/api/dbay/summary', requireAuth, handle(() => Q.summary(db)));
  app.get('/api/dbay/buildings', requireAuth, handle(() => Q.buildings(db)));
  app.get('/api/dbay/buildings/:id', requireAuth, handle(req => {
    const b = Q.building(db, Number(req.params.id));
    if (!b) throw Object.assign(new Error('Building not found'), { status: 404 });
    return b;
  }));
  app.post('/api/dbay/buildings/:id/notes', requireAuth,
    handle(req => ({ id: Q.addNote(db, Number(req.params.id), (req.body || {}).note) }), { write: true }));
  app.post('/api/dbay/buildings/:id/sales', requireAuth,
    handle(req => ({ id: Q.addManualSale(db, Number(req.params.id), req.body || {}) }), { write: true }));

  app.get('/api/dbay/review', requireAuth, handle(req => Q.reviewList(db, req.query.status || 'open')));
  app.post('/api/dbay/review/:id/:action(accept|dismiss)', requireAuth, handle(req =>
    db.transaction(() => Q.resolveReview(db, Number(req.params.id), req.params.action, req.body && req.body.building_id))(),
  { write: true }));
  app.post('/api/dbay/review/bulk', requireAuth, handle(req => {
    const { ids, action } = req.body || {};
    if (!Array.isArray(ids) || !['accept', 'dismiss'].includes(action)) throw new Error('ids[] and action required');
    return Q.resolveBulk(db, ids, action);
  }, { write: true }));
};
