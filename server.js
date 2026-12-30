'use strict';

const ExcelJS     = require('exceljs');
const express     = require('express');
const cors        = require('cors');
const compression = require('compression');
const path        = require('path');
const crypto      = require('crypto');
const fs          = require('fs');
const { v4: uuidv4 } = require('uuid');
const db          = require('./db');

let anthropic = null;
try {
  const Anthropic = require('@anthropic-ai/sdk');
  if (process.env.ANTHROPIC_API_KEY) {
    anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
} catch(e) { /* SDK not installed yet */ }

// ── Persistent storage paths ──────────────────────────────────────────────────
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const IM_DIR   = path.join(DATA_DIR, 'ims');
if (!fs.existsSync(IM_DIR)) fs.mkdirSync(IM_DIR, { recursive: true });

const app  = express();
const PORT = process.env.PORT || 3000;
const APP_PASSWORD = process.env.APP_PASSWORD || 'CW@Investment2025';
const APP_SECRET   = process.env.APP_SECRET   || 'cw-nsw-sales-secret-key-2025';

app.use(compression());
app.use(cors());
app.use(express.json({ limit: '30mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ── Auth ─────────────────────────────────────────────────────────────────────

function generateToken() {
  const timestamp = Date.now();
  const hash = crypto.createHmac('sha256', APP_SECRET)
    .update(`auth:${timestamp}`)
    .digest('hex');
  return Buffer.from(JSON.stringify({ timestamp, hash })).toString('base64url');
}

function validateToken(token) {
  if (!token) return false;
  try {
    const { timestamp, hash } = JSON.parse(Buffer.from(token, 'base64url').toString());
    if (Date.now() - timestamp > 7 * 24 * 60 * 60 * 1000) return false; // 7-day expiry
    const expected = crypto.createHmac('sha256', APP_SECRET)
      .update(`auth:${timestamp}`)
      .digest('hex');
    return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(expected));
  } catch {
    return false;
  }
}

function requireAuth(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (validateToken(token)) return next();
  res.status(401).json({ error: 'Unauthorized' });
}

app.get('/health', (req, res) => res.json({ ok: true }));

app.post('/api/auth/login', (req, res) => {
  const { password } = req.body || {};
  if (!password || password !== APP_PASSWORD) {
    return res.status(401).json({ error: 'Invalid password' });
  }
  res.json({ token: generateToken() });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ ok: true });
});

// ── Stats ─────────────────────────────────────────────────────────────────────

app.get('/api/stats', requireAuth, (req, res) => {
  const totalSales     = db.prepare("SELECT COUNT(*) as c FROM sales").get().c;
  const totalVolume    = db.prepare("SELECT SUM(price) as v FROM sales WHERE price IS NOT NULL").get().v || 0;
  const avgYield       = db.prepare("SELECT AVG(yield_percent) as y FROM sales WHERE yield_percent IS NOT NULL AND yield_percent > 0 AND yield_percent < 20").get().y;
  const totalActive    = db.prepare("SELECT COUNT(*) as c FROM tracking WHERE status NOT IN ('Converted to Sale','Withdrawn')").get().c;
  const closingThisWeek = db.prepare(
    "SELECT COUNT(*) as c FROM tracking WHERE status NOT IN ('Converted to Sale','Withdrawn') AND campaign_close_date BETWEEN date('now') AND date('now','+7 days')"
  ).get().c;

  const notableSales   = db.prepare(`
    SELECT id, address, suburb, asset_class, process, price, yield_percent,
           agent1, firm1, exchange_date, year
    FROM sales ORDER BY year DESC, COALESCE(price,0) DESC, created_at DESC LIMIT 8
  `).all();

  const upcomingCloses = db.prepare(`
    SELECT id, address, suburb, asset_class, process, price_guide, estimated_yield,
           agent1, firm1, vendor, campaign_close_date, status
    FROM tracking
    WHERE status NOT IN ('Converted to Sale','Withdrawn')
      AND campaign_close_date IS NOT NULL
      AND campaign_close_date >= date('now','-1 day')
      AND campaign_close_date <= date('now','+31 days')
    ORDER BY campaign_close_date ASC LIMIT 14
  `).all();

  // Portfolio auctions in the same window — shown alongside campaign closes
  const upcomingAuctions = db.prepare(`
    SELECT id, address, suburb, tenant, asset_class, price_guide, auction_date, auction_location
    FROM portfolio_listings
    WHERE status NOT IN ('Sold','Withdrawn','Passed In')
      AND auction_date IS NOT NULL
      AND auction_date >= date('now','-1 day')
      AND auction_date <= date('now','+31 days')
    ORDER BY auction_date ASC LIMIT 14
  `).all();

  const trackingByStatus = db.prepare(
    "SELECT status, COUNT(*) as count FROM tracking WHERE status != 'Converted to Sale' GROUP BY status ORDER BY count DESC"
  ).all();

  const byAsset = db.prepare(
    "SELECT asset_class, COUNT(*) as count FROM sales WHERE asset_class IS NOT NULL GROUP BY asset_class ORDER BY count DESC LIMIT 8"
  ).all();

  res.json({ totalSales, totalVolume, avgYield, totalActive, closingThisWeek, notableSales, upcomingCloses, upcomingAuctions, trackingByStatus, byAsset });
});

// ── Sales ─────────────────────────────────────────────────────────────────────

// Suburb catalogue for the filter dropdowns — suburb, dominant region, record count
app.get('/api/suburbs', requireAuth, (req, res) => {
  const rows = db.prepare(`
    SELECT suburb, MAX(region) AS region, COUNT(*) AS n FROM (
      SELECT suburb, region FROM sales WHERE suburb IS NOT NULL AND suburb != ''
      UNION ALL
      SELECT suburb, region FROM tracking WHERE suburb IS NOT NULL AND suburb != '' AND status != 'Converted to Sale'
    ) GROUP BY suburb ORDER BY suburb COLLATE NOCASE
  `).all();
  res.json(rows);
});

app.get('/api/sales', requireAuth, (req, res) => {
  const { search, asset_class, process, status, years, region, suburb } = req.query;
  let sql = 'SELECT * FROM sales WHERE 1=1';
  const params = [];

  if (search) {
    sql += ' AND (address LIKE ? OR suburb LIKE ? OR vendor LIKE ? OR purchaser LIKE ? OR agent1 LIKE ? OR agent2 LIKE ? OR notes LIKE ?)';
    const s = `%${search}%`;
    params.push(s, s, s, s, s, s, s);
  }
  if (asset_class) { sql += ' AND asset_class = ?'; params.push(asset_class); }
  if (process)     { sql += ' AND process = ?'; params.push(process); }
  if (status)      { sql += ' AND status = ?'; params.push(status); }
  if (region)      { sql += ' AND region = ?'; params.push(region); }
  if (suburb)      { sql += ' AND LOWER(suburb) LIKE ?'; params.push(`%${suburb.toLowerCase()}%`); }
  if (req.query.suburbs) {
    const list = String(req.query.suburbs).split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
    if (list.length) { sql += ` AND LOWER(suburb) IN (${list.map(() => '?').join(',')})`; params.push(...list); }
  }

  if (years) {
    const yearList = (Array.isArray(years) ? years : years.split(',')).map(Number).filter(Boolean);
    if (yearList.length) {
      sql += ` AND year IN (${yearList.map(() => '?').join(',')})`;
      params.push(...yearList);
    }
  }

  sql += ' ORDER BY created_at DESC';
  res.json(db.prepare(sql).all(...params));
});

app.post('/api/sales', requireAuth, (req, res) => {
  const body = req.body;
  normaliseParties(body);
  const id = uuidv4();
  const year = body.year || (body.exchange_date ? new Date(body.exchange_date).getFullYear() : new Date().getFullYear());
  db.prepare(`
    INSERT INTO sales (id, address, suburb, region, asset_class, process, status,
      price, price_guide, adjusted_guide, net_rent, gross_rent, gross_yield, yield_percent, wale, land_area, floor_area, gfa, units, parking,
      zoning, zoning2, zoning_other, dev_stage, constraint1, constraint2, fsr, height_limit, vendor, purchaser, agent1, agent2, firm1, firm2,
      exchange_date, settlement_date, campaign_close_date, year, notes, source_url, tenure,
      approved_fsr, approved_gfa, approved_height, approved_config, da_number,
      og_council, og_water, og_land_tax, og_fire, og_insurance, og_pest,
      og_aircon, og_cleaning, og_supervision, og_electricity, og_gas_oil, og_lifts, og_repairs, og_security, og_gardening, og_admin, og_total_override, listing_date)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(id, body.address, body.suburb, body.region, body.asset_class, body.process,
    body.status || 'Sold', body.price, body.price_guide, body.adjusted_guide || null, body.net_rent, body.gross_rent || null, body.gross_yield || null,
    body.yield_percent, body.wale, body.land_area, body.floor_area, body.gfa || null, body.units || null, body.parking || null,
    body.zoning, body.zoning2 || null, body.zoning_other || null, body.dev_stage || null,
    body.constraint1 || null, body.constraint2 || null,
    body.fsr, body.height_limit, body.vendor, body.purchaser, body.agent1, body.agent2,
    body.firm1, body.firm2, body.exchange_date, body.settlement_date,
    body.campaign_close_date, year, body.notes, body.source_url, body.tenure,
    body.approved_fsr || null, body.approved_gfa || null, body.approved_height || null, body.approved_config || null, body.da_number || null,
    body.og_council || null, body.og_water || null, body.og_land_tax || null,
    body.og_fire || null, body.og_insurance || null, body.og_pest || null,
    body.og_aircon || null,
    body.og_cleaning || null,
    body.og_supervision || null,
    body.og_electricity || null,
    body.og_gas_oil || null,
    body.og_lifts || null,
    body.og_repairs || null,
    body.og_security || null,
    body.og_gardening || null,
    body.og_admin || null,
    body.og_total_override || null,
    body.listing_date || null);
  backupDb().catch(() => {});
  res.json(db.prepare('SELECT * FROM sales WHERE id = ?').get(id));
});

// Bulk insert extracted sales (from comps spreadsheet/photo). Skips records that
// look like an existing sale: same street number+name, compatible suburb, ~same price.
app.post('/api/sales/bulk', requireAuth, (req, res) => {
  const { sales: incoming = [] } = req.body || {};
  if (!Array.isArray(incoming) || !incoming.length) return res.status(400).json({ error: 'No sales provided.' });
  const existing = db.prepare('SELECT id, address, suburb, price FROM sales').all();
  const isDup = (r) => existing.some(e =>
    trackDupKey(e) === trackDupKey(r) && suburbsCompatible(e, r) &&
    (r.price == null || e.price == null || Math.abs(e.price - r.price) <= Math.max(e.price, r.price) * 0.01)
  );
  const ins = db.prepare(`
    INSERT INTO sales (id, address, suburb, region, asset_class, process, status,
      price, price_guide, adjusted_guide, net_rent, gross_rent, gross_yield, yield_percent, wale, land_area, floor_area, gfa, units, parking,
      zoning, zoning2, zoning_other, dev_stage, constraint1, constraint2, fsr, height_limit, vendor, purchaser, agent1, agent2, firm1, firm2,
      exchange_date, settlement_date, campaign_close_date, year, notes, source_url, tenure,
      approved_fsr, approved_gfa, approved_height, approved_config, da_number,
      og_council, og_water, og_land_tax, og_fire, og_insurance, og_pest,
      og_aircon, og_cleaning, og_supervision, og_electricity, og_gas_oil, og_lifts, og_repairs, og_security, og_gardening, og_admin, og_total_override, listing_date)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  let inserted = 0, skipped = 0;
  const insertedIds = [];
  db.transaction(() => {
    for (const r of incoming) {
      if (!r.address) { skipped++; continue; }
      normaliseParties(r);
      if (isDup(r)) { skipped++; continue; }
      const year = r.year || (r.exchange_date ? new Date(r.exchange_date).getFullYear() : new Date().getFullYear());
      let yieldPct = r.yield_percent;
      if (yieldPct == null && r.price > 0 && r.net_rent > 0) yieldPct = Math.round(r.net_rent / r.price * 10000) / 100;
      const newId = uuidv4();
      insertedIds.push(newId);
      ins.run(newId, r.address, r.suburb || null, r.region || null, r.asset_class || null,
        r.process || null, r.status || 'Sold', r.price || null, r.price_guide || null,
        r.adjusted_guide || null, r.net_rent || null, r.gross_rent || null, r.gross_yield || null, yieldPct, r.wale || null, r.land_area || null, r.floor_area || null,
        r.gfa || null, r.units || null, r.parking || null,
        r.zoning || null, r.zoning2 || null, r.zoning_other || null, r.dev_stage || null,
        r.constraint1 || null, r.constraint2 || null,
        r.fsr || null, r.height_limit || null, r.vendor || null, r.purchaser || null,
        r.agent1 || null, r.agent2 || null, r.firm1 || null, r.firm2 || null,
        r.exchange_date || null, r.settlement_date || null, r.campaign_close_date || null,
        year, r.notes || null, r.source_url || null, r.tenure || null,
        r.approved_fsr || null, r.approved_gfa || null, r.approved_height || null,
        r.approved_config || null, r.da_number || null,
        r.og_council || null, r.og_water || null, r.og_land_tax || null,
        r.og_fire || null, r.og_insurance || null, r.og_pest || null,
        r.og_aircon || null,
        r.og_cleaning || null,
        r.og_supervision || null,
        r.og_electricity || null,
        r.og_gas_oil || null,
        r.og_lifts || null,
        r.og_repairs || null,
        r.og_security || null,
        r.og_gardening || null,
        r.og_admin || null,
        r.og_total_override || null,
        r.listing_date || null);
      inserted++;
    }
  })();
  backupDb().catch(() => {});
  res.json({ inserted, skipped, insertedIds });
});

// On-demand duplicate scan for the validation screen: same street number +
// street name with compatible suburbs — regardless of price, so the user can
// judge price-conflict pairs (possible re-sales) themselves.
app.get('/api/sales/duplicates', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM sales').all();
  const groups = new Map();
  for (const r of rows) {
    const k = trackDupKey(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const pairs = [];
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    for (let i = 0; i < g.length; i++)
      for (let j = i + 1; j < g.length; j++)
        if (suburbsCompatible(g[i], g[j])) pairs.push([g[i], g[j]]);
  }
  res.json({ total: pairs.length, pairs: pairs.slice(0, 30) });
});

// Move a sale record into Campaigns (it was added to the wrong place).
// Creates a tracking record from the sale's fields, then removes the sale.
app.post('/api/sales/:id/to-campaign', requireAuth, (req, res) => {
  const s = db.prepare('SELECT * FROM sales WHERE id = ?').get(req.params.id);
  if (!s) return res.status(404).json({ error: 'Not found' });

  // Already tracked? Just remove the sale and point at the existing campaign
  const existing = db.prepare("SELECT * FROM tracking WHERE status != 'Converted to Sale'").all()
    .find(t => trackDupKey(t) === trackDupKey(s) && suburbsCompatible(t, s));
  let tracking = existing;
  if (!existing) {
    const trackId = uuidv4();
    db.prepare(`
      INSERT INTO tracking (id, address, suburb, region, asset_class, process, status,
        price_guide, net_rent, estimated_yield, wale, land_area, floor_area, zoning, fsr, height_limit,
        vendor, purchaser, agent1, agent2, firm1, firm2,
        campaign_close_date, exchange_date, expected_settlement_date, year, notes, source_url)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(trackId, s.address, s.suburb, s.region, s.asset_class, s.process, 'Active Campaign',
      s.price || s.price_guide, s.net_rent, s.yield_percent, s.wale, s.land_area, s.floor_area,
      s.zoning, s.fsr, s.height_limit, s.vendor, s.purchaser, s.agent1, s.agent2, s.firm1, s.firm2,
      s.campaign_close_date, s.exchange_date, s.settlement_date,
      s.year || new Date().getFullYear(), s.notes, s.source_url);
    tracking = db.prepare('SELECT * FROM tracking WHERE id = ?').get(trackId);
  }
  db.prepare('DELETE FROM sales WHERE id = ?').run(s.id);
  db.prepare("INSERT OR REPLACE INTO deletions (id, table_name) VALUES (?, 'sales')").run(s.id);
  backupDb().catch(() => {});
  res.json({ tracking, linkedExisting: !!existing });
});

app.put('/api/sales/:id', requireAuth, (req, res) => {
  const body = req.body;
  normaliseParties(body);
  const year = body.year || (body.exchange_date ? new Date(body.exchange_date).getFullYear() : undefined);
  db.prepare(`
    UPDATE sales SET address=?, suburb=?, region=?, asset_class=?, process=?, status=?,
      price=?, price_guide=?, adjusted_guide=?, net_rent=?, gross_rent=?, gross_yield=?, yield_percent=?, wale=?, land_area=?, floor_area=?,
      gfa=?, units=?, parking=?,
      zoning=?, zoning2=?, zoning_other=?, dev_stage=?, constraint1=?, constraint2=?,
      fsr=?, height_limit=?, vendor=?, purchaser=?, agent1=?, agent2=?, firm1=?, firm2=?,
      exchange_date=?, settlement_date=?, campaign_close_date=?, year=?, notes=?, source_url=?,
      tenure=?, approved_fsr=?, approved_gfa=?, approved_height=?, approved_config=?, da_number=?,
      og_council=?, og_water=?, og_land_tax=?, og_fire=?, og_insurance=?, og_pest=?,
      og_aircon=?, og_cleaning=?, og_supervision=?, og_electricity=?, og_gas_oil=?, og_lifts=?, og_repairs=?, og_security=?, og_gardening=?, og_admin=?, og_total_override=?, listing_date=?,
      updated_at=datetime('now')
    WHERE id=?
  `).run(body.address, body.suburb, body.region, body.asset_class, body.process, body.status || 'Sold',
    body.price, body.price_guide, body.adjusted_guide || null, body.net_rent, body.gross_rent || null, body.gross_yield || null, body.yield_percent, body.wale,
    body.land_area, body.floor_area, body.gfa || null, body.units || null, body.parking || null,
    body.zoning, body.zoning2 || null, body.zoning_other || null, body.dev_stage || null,
    body.constraint1 || null, body.constraint2 || null,
    body.fsr, body.height_limit,
    body.vendor, body.purchaser, body.agent1, body.agent2, body.firm1, body.firm2,
    body.exchange_date, body.settlement_date, body.campaign_close_date, year,
    body.notes, body.source_url, body.tenure,
    body.approved_fsr || null, body.approved_gfa || null, body.approved_height || null, body.approved_config || null, body.da_number || null,
    body.og_council || null, body.og_water || null, body.og_land_tax || null,
    body.og_fire || null, body.og_insurance || null, body.og_pest || null,
    body.og_aircon || null,
    body.og_cleaning || null,
    body.og_supervision || null,
    body.og_electricity || null,
    body.og_gas_oil || null,
    body.og_lifts || null,
    body.og_repairs || null,
    body.og_security || null,
    body.og_gardening || null,
    body.og_admin || null,
    body.og_total_override || null,
    body.listing_date || null, req.params.id);
  backupDb().catch(() => {});
  res.json(db.prepare('SELECT * FROM sales WHERE id = ?').get(req.params.id));
});

app.delete('/api/sales/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM sales WHERE id = ?').run(req.params.id);
  // Record the deletion so a redeploy/reseed never resurrects it
  db.prepare("INSERT OR REPLACE INTO deletions (id, table_name) VALUES (?, 'sales')").run(req.params.id);
  backupDb().catch(() => {});
  res.json({ ok: true });
});

// ── Tracking ──────────────────────────────────────────────────────────────────

app.get('/api/tracking', requireAuth, (req, res) => {
  const { search, asset_class, process, status, years, region, suburb } = req.query;
  let sql = "SELECT * FROM tracking WHERE status != 'Converted to Sale'";
  const params = [];

  if (search) {
    sql += ' AND (address LIKE ? OR suburb LIKE ? OR vendor LIKE ? OR agent1 LIKE ? OR agent2 LIKE ? OR notes LIKE ?)';
    const s = `%${search}%`;
    params.push(s, s, s, s, s, s);
  }
  if (asset_class) { sql += ' AND asset_class = ?'; params.push(asset_class); }
  if (process)     { sql += ' AND process = ?'; params.push(process); }
  if (status)      { sql += ' AND status = ?'; params.push(status); }
  if (region)      { sql += ' AND region = ?'; params.push(region); }
  if (suburb)      { sql += ' AND LOWER(suburb) LIKE ?'; params.push(`%${suburb.toLowerCase()}%`); }
  if (req.query.suburbs) {
    const list = String(req.query.suburbs).split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
    if (list.length) { sql += ` AND LOWER(suburb) IN (${list.map(() => '?').join(',')})`; params.push(...list); }
  }

  if (years) {
    const yearList = (Array.isArray(years) ? years : years.split(',')).map(Number).filter(Boolean);
    if (yearList.length) {
      sql += ` AND year IN (${yearList.map(() => '?').join(',')})`;
      params.push(...yearList);
    }
  }

  sql += ' ORDER BY created_at DESC';
  res.json(db.prepare(sql).all(...params));
});

app.post('/api/tracking', requireAuth, (req, res) => {
  const body = req.body;
  normaliseParties(body);
  // A campaign created today was listed today unless told otherwise. Stamping it
  // here is what lets days-on-market fill itself from now on, instead of needing
  // someone to remember a date months later.
  if (!body.listing_date) body.listing_date = new Date().toISOString().slice(0, 10);
  // Block duplicates: same street number + name with a compatible suburb
  const existing = db.prepare("SELECT * FROM tracking WHERE status != 'Converted to Sale'").all()
    .find(t => trackDupKey(t) === trackDupKey(body) && suburbsCompatible(t, body));
  if (existing && !body.force) {
    return res.json({ duplicate: true, existing });
  }
  const id = uuidv4();
  const year = body.year || new Date().getFullYear();
  db.prepare(`
    INSERT INTO tracking (id, address, suburb, region, asset_class, process, status,
      price_guide, adjusted_guide, sale_price, net_rent, gross_rent, gross_yield, estimated_yield, wale, land_area, floor_area, units, zoning, fsr, height_limit,
      vendor, purchaser, agent1, agent2, firm1, firm2,
      campaign_close_date, exchange_date, expected_settlement_date, year, notes, source_url, discovery_id, tenure,
      approved_fsr, approved_gfa, approved_height, approved_config, da_number,
      og_council, og_water, og_land_tax, og_fire, og_insurance, og_pest,
      og_aircon, og_cleaning, og_supervision, og_electricity, og_gas_oil, og_lifts, og_repairs, og_security, og_gardening, og_admin, og_total_override, listing_date)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(id, body.address, body.suburb, body.region, body.asset_class, body.process,
    body.status || 'Active Campaign', body.price_guide, body.adjusted_guide || null, body.sale_price || null, body.net_rent, body.gross_rent || null, body.gross_yield || null, body.estimated_yield,
    body.wale, body.land_area, body.floor_area, body.units || null, body.zoning, body.fsr, body.height_limit,
    body.vendor, body.purchaser, body.agent1, body.agent2, body.firm1, body.firm2,
    body.campaign_close_date, body.exchange_date, body.expected_settlement_date, year,
    body.notes, body.source_url, body.discovery_id || null, body.tenure || null,
    body.approved_fsr || null, body.approved_gfa || null, body.approved_height || null, body.approved_config || null, body.da_number || null,
    body.og_council || null, body.og_water || null, body.og_land_tax || null,
    body.og_fire || null, body.og_insurance || null, body.og_pest || null,
    body.og_aircon || null,
    body.og_cleaning || null,
    body.og_supervision || null,
    body.og_electricity || null,
    body.og_gas_oil || null,
    body.og_lifts || null,
    body.og_repairs || null,
    body.og_security || null,
    body.og_gardening || null,
    body.og_admin || null,
    body.og_total_override || null,
    body.listing_date || null);
  const row = db.prepare('SELECT * FROM tracking WHERE id = ?').get(id);
  backupDb().catch(() => {});
  res.json(row);
});

app.put('/api/tracking/:id', requireAuth, (req, res) => {
  const body = req.body;
  normaliseParties(body);
  const year = body.year || undefined;
  db.prepare(`
    UPDATE tracking SET address=?, suburb=?, region=?, asset_class=?, process=?, status=?,
      price_guide=?, adjusted_guide=?, sale_price=?, net_rent=?, gross_rent=?, gross_yield=?, estimated_yield=?, wale=?, land_area=?, floor_area=?,
      units=?, zoning=?, fsr=?, height_limit=?,
      vendor=?, purchaser=?, agent1=?, agent2=?, firm1=?, firm2=?,
      campaign_close_date=?, exchange_date=?, expected_settlement_date=?, year=?, notes=?, source_url=?,
      tenure=?, approved_fsr=?, approved_gfa=?, approved_height=?, approved_config=?, da_number=?,
      og_council=?, og_water=?, og_land_tax=?, og_fire=?, og_insurance=?, og_pest=?,
      og_aircon=?, og_cleaning=?, og_supervision=?, og_electricity=?, og_gas_oil=?, og_lifts=?, og_repairs=?, og_security=?, og_gardening=?, og_admin=?, og_total_override=?, listing_date=?,
      updated_at=datetime('now')
    WHERE id=?
  `).run(body.address, body.suburb, body.region, body.asset_class, body.process,
    body.status || 'Active Campaign', body.price_guide, body.adjusted_guide || null, body.sale_price || null, body.net_rent, body.gross_rent || null, body.gross_yield || null, body.estimated_yield,
    body.wale, body.land_area, body.floor_area, body.units || null, body.zoning, body.fsr, body.height_limit,
    body.vendor, body.purchaser, body.agent1, body.agent2, body.firm1, body.firm2,
    body.campaign_close_date, body.exchange_date, body.expected_settlement_date, year,
    body.notes, body.source_url, body.tenure,
    body.approved_fsr || null, body.approved_gfa || null, body.approved_height || null, body.approved_config || null, body.da_number || null,
    body.og_council || null, body.og_water || null, body.og_land_tax || null,
    body.og_fire || null, body.og_insurance || null, body.og_pest || null,
    body.og_aircon || null,
    body.og_cleaning || null,
    body.og_supervision || null,
    body.og_electricity || null,
    body.og_gas_oil || null,
    body.og_lifts || null,
    body.og_repairs || null,
    body.og_security || null,
    body.og_gardening || null,
    body.og_admin || null,
    body.og_total_override || null,
    body.listing_date || null, req.params.id);
  backupDb().catch(() => {});
  res.json(db.prepare('SELECT * FROM tracking WHERE id = ?').get(req.params.id));
});

app.get('/api/tracking/:id', requireAuth, (req, res) => {
  const row = db.prepare('SELECT * FROM tracking WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});

app.patch('/api/tracking/:id/status', requireAuth, (req, res) => {
  const { status } = req.body || {};
  if (!status) return res.status(400).json({ error: 'status required' });
  db.prepare("UPDATE tracking SET status=?, updated_at=datetime('now') WHERE id=?").run(status, req.params.id);
  res.json({ ok: true });
});

app.delete('/api/tracking/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM tracking WHERE id = ?').run(req.params.id);
  db.prepare("INSERT OR REPLACE INTO deletions (id, table_name) VALUES (?, 'tracking')").run(req.params.id);
  backupDb().catch(() => {});
  res.json({ ok: true });
});

// Mark a campaign as EXCHANGED — records the exchange date and (optionally) the
// agreed price, and moves it to 'Exchanged - Awaiting Settlement'. The record
// stays in Campaigns; it only reaches the Sales Database once it settles.
app.post('/api/tracking/:id/exchange', requireAuth, (req, res) => {
  const t = db.prepare('SELECT * FROM tracking WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  const b = req.body || {};
  const exchangeDate = b.exchange_date || new Date().toISOString().slice(0, 10);
  db.prepare(`UPDATE tracking SET status='Exchanged - Awaiting Settlement', exchange_date=?,
      sale_price=COALESCE(?, sale_price), adjusted_guide=COALESCE(?, adjusted_guide), purchaser=COALESCE(?, purchaser),
      expected_settlement_date=COALESCE(?, expected_settlement_date),
      notes=COALESCE(?, notes), year=?, updated_at=datetime('now') WHERE id=?`)
    .run(exchangeDate, b.sale_price || null, b.adjusted_guide || null, b.purchaser || null,
      b.expected_settlement_date || null, b.notes || null,
      new Date(exchangeDate).getFullYear(), req.params.id);
  backupDb().catch(() => {});
  res.json(db.prepare('SELECT * FROM tracking WHERE id = ?').get(req.params.id));
});

// Convert tracking → sale (settlement complete)
// Every field falls back to the tracked record so the user only needs to supply
// the final sale price and settlement date — everything captured during the
// campaign / "Exchanged - Pending Settlement" stage carries over automatically.
app.post('/api/tracking/:id/sell', requireAuth, (req, res) => {
  const tracked = db.prepare('SELECT * FROM tracking WHERE id = ?').get(req.params.id);
  if (!tracked) return res.status(404).json({ error: 'Not found' });
  const body = req.body;
  const saleId = uuidv4();

  // pick(bodyVal, trackedVal): use what's typed in the sell form, else the tracked value
  const pick = (b, t) => (b !== undefined && b !== null && b !== '') ? b : (t ?? null);

  const price        = pick(body.price, tracked.sale_price);
  const net_rent     = pick(body.net_rent, tracked.net_rent);
  const gross_rent   = pick(body.gross_rent, tracked.gross_rent);
  let gross_yield    = pick(body.gross_yield, null);
  if (gross_yield == null && price > 0 && gross_rent > 0) gross_yield = Math.round(gross_rent / price * 10000) / 100;
  const wale         = pick(body.wale, tracked.wale);
  const land_area    = pick(body.land_area, tracked.land_area);
  const floor_area   = pick(body.floor_area, tracked.floor_area);
  const units        = pick(body.units, tracked.units);
  const purchaser    = pick(body.purchaser, tracked.purchaser);
  const exchange_date = pick(body.exchange_date, tracked.exchange_date);
  // Yield: prefer typed value, then tracked est. yield, then calc from price + net rent
  let yield_percent  = pick(body.yield_percent, tracked.estimated_yield);
  if ((yield_percent === null || yield_percent === '') && price > 0 && net_rent > 0) {
    yield_percent = Math.round((net_rent / price) * 10000) / 100;
  }
  const year = body.year || (exchange_date ? new Date(exchange_date).getFullYear() : new Date().getFullYear());

  db.prepare(`
    INSERT INTO sales (id, address, suburb, region, asset_class, process, status,
      price, price_guide, adjusted_guide, net_rent, gross_rent, gross_yield, yield_percent, wale, land_area, floor_area, units,
      zoning, fsr, height_limit, vendor, purchaser, agent1, agent2, firm1, firm2,
      exchange_date, settlement_date, campaign_close_date, year, notes, source_url,
      tenure, listing_date, da_number, approved_fsr, approved_gfa, approved_height, approved_config, og_council, og_water, og_land_tax, og_fire, og_insurance, og_pest, og_aircon, og_cleaning, og_supervision, og_electricity, og_gas_oil, og_lifts, og_repairs, og_security, og_gardening, og_admin, og_total_override)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(saleId, tracked.address, tracked.suburb, tracked.region, tracked.asset_class,
    tracked.process, 'Sold', price, tracked.price_guide, tracked.adjusted_guide, net_rent, gross_rent, gross_yield, yield_percent, wale,
    land_area, floor_area, units, tracked.zoning, tracked.fsr, tracked.height_limit,
    tracked.vendor, purchaser, tracked.agent1, tracked.agent2, tracked.firm1, tracked.firm2,
    exchange_date, pick(body.settlement_date, tracked.expected_settlement_date),
    tracked.campaign_close_date, year, body.notes || tracked.notes, tracked.source_url,
    tracked.tenure ?? null,
    tracked.listing_date ?? null,
    tracked.da_number ?? null,
    tracked.approved_fsr ?? null,
    tracked.approved_gfa ?? null,
    tracked.approved_height ?? null,
    tracked.approved_config ?? null,
    tracked.og_council ?? null,
    tracked.og_water ?? null,
    tracked.og_land_tax ?? null,
    tracked.og_fire ?? null,
    tracked.og_insurance ?? null,
    tracked.og_pest ?? null,
    tracked.og_aircon ?? null,
    tracked.og_cleaning ?? null,
    tracked.og_supervision ?? null,
    tracked.og_electricity ?? null,
    tracked.og_gas_oil ?? null,
    tracked.og_lifts ?? null,
    tracked.og_repairs ?? null,
    tracked.og_security ?? null,
    tracked.og_gardening ?? null,
    tracked.og_admin ?? null,
    tracked.og_total_override ?? null);
  db.prepare("UPDATE tracking SET status='Converted to Sale', updated_at=datetime('now') WHERE id=?")
    .run(req.params.id);
  backupDb().catch(() => {});
  res.json({ sale: db.prepare('SELECT * FROM sales WHERE id = ?').get(saleId) });
});

// ── Validate (Discoveries) ────────────────────────────────────────────────────

app.get('/api/validate', requireAuth, (req, res) => {
  const { status } = req.query;
  const s = status || 'pending';
  res.json(db.prepare('SELECT * FROM discoveries WHERE status = ? ORDER BY scraped_at DESC').all(s));
});

app.post('/api/validate/:id/approve', requireAuth, (req, res) => {
  const disc = db.prepare('SELECT * FROM discoveries WHERE id = ?').get(req.params.id);
  if (!disc) return res.status(404).json({ error: 'Not found' });
  const body = req.body;
  const trackId = uuidv4();
  const year = new Date().getFullYear();
  db.prepare(`
    INSERT INTO tracking (id, address, suburb, region, asset_class, process, status,
      price_guide, agent1, firm1, year, notes, source_url, discovery_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(trackId, body.address || disc.address, body.suburb || disc.suburb,
    body.region || disc.region, body.asset_class || disc.asset_class,
    body.process || null, body.status || 'Active Campaign',
    body.price_guide || disc.price_guide, body.agent1 || disc.agent,
    body.firm1 || disc.firm, year, body.notes || disc.description,
    disc.source_url, disc.id);
  db.prepare("UPDATE discoveries SET status='approved', reviewed_at=datetime('now') WHERE id=?")
    .run(disc.id);
  res.json({ tracking: db.prepare('SELECT * FROM tracking WHERE id = ?').get(trackId) });
});

app.post('/api/validate/:id/dismiss', requireAuth, (req, res) => {
  db.prepare("UPDATE discoveries SET status='dismissed', reviewed_at=datetime('now') WHERE id=?")
    .run(req.params.id);
  res.json({ ok: true });
});

app.delete('/api/validate/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM discoveries WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});


// ── Excel Export ─────────────────────────────────────────────────────────────

// C&W brand palette (ARGB)
// Cushman & Wakefield brand palette — mirrors the tokens in public/index.html
const XL = {
  NAVY:   'FF221C4E', NAVY2:  'FF2C2A57', NAVY3:  'FF181341',   // navy 900 / 700 / 950
  ORANGE: 'FFED1C24', ORANGE2:'FFC8141B',                        // brand 600 / 700
  WHITE:  'FFFFFFFF', LGREY:  'FFF7F8F9', MGREY:  'FFDDE0E4',   // ink 50 / 200
  TEXT:   'FF262C33', MUTED:  'FF6E777F',                        // ink 800 / 500
};

const XL_COLS = [
  { header: 'Address',                  key: 'address',       width: 36, type: 'text'    },
  { header: 'Suburb',                   key: 'suburb',        width: 15, type: 'text'    },
  { header: 'Region',                   key: 'region',        width: 18, type: 'text'    },
  { header: 'Asset Class',              key: 'asset_class',   width: 20, type: 'text'    },
  { header: 'Sale Date',                key: 'exchange_date', width: 13, type: 'date'    },
  { header: 'Sale Price',               key: 'price',         width: 15, type: 'currency'},
  { header: 'Tenure',                   key: 'tenure',        width: 17, type: 'text'    },
  { header: 'Net Rent p.a.',            key: 'net_rent',      width: 14, type: 'currency'},
  { header: 'Gross Rent p.a.',          key: 'gross_rent',    width: 14, type: 'currency'},
  { header: 'Net Yield %',              key: 'yield_percent', width: 10, type: 'pct'     },
  { header: 'Gross Yield %',            key: 'gross_yield',   width: 11, type: 'pct'     },
  { header: 'WALE (yrs)',               key: 'wale',          width: 10, type: 'num1'    },
  { header: 'Council p.a.',             key: 'og_council',    width: 13, type: 'currency'},
  { header: 'Water p.a.',               key: 'og_water',      width: 13, type: 'currency'},
  { header: 'Land Tax p.a.',            key: 'og_land_tax',   width: 13, type: 'currency'},
  { header: 'Statutory Total',          key: 'og_statutory',  width: 15, type: 'currency'},
  { header: 'Fire p.a.',                key: 'og_fire',       width: 12, type: 'currency'},
  { header: 'Insurance p.a.',           key: 'og_insurance',  width: 14, type: 'currency'},
  { header: 'Pest p.a.',                key: 'og_pest',       width: 12, type: 'currency'},
  { header: 'Air Con / Vent p.a.',      key: 'og_aircon',     width: 15, type: 'currency'},
  { header: 'Common Area Cleaning p.a.',key: 'og_cleaning',   width: 18, type: 'currency'},
  { header: 'Building Supervision p.a.',key: 'og_supervision',width: 18, type: 'currency'},
  { header: 'Electricity p.a.',         key: 'og_electricity',width: 14, type: 'currency'},
  { header: 'Gas & Oil p.a.',           key: 'og_gas_oil',    width: 13, type: 'currency'},
  { header: 'Lifts & Escalators p.a.',  key: 'og_lifts',      width: 17, type: 'currency'},
  { header: 'Repairs & Maintenance p.a.',key:'og_repairs',    width: 19, type: 'currency'},
  { header: 'Security / Access p.a.',   key: 'og_security',   width: 16, type: 'currency'},
  { header: 'Gardening p.a.',           key: 'og_gardening',  width: 14, type: 'currency'},
  { header: 'Admin / Mgmt Fee p.a.',    key: 'og_admin',      width: 16, type: 'currency'},
  { header: 'OPEX Total',               key: 'og_opex',       width: 13, type: 'currency'},
  { header: 'Outgoings Total',          key: 'og_total',      width: 15, type: 'currency'},
  { header: 'Outgoings $/m²',          key: 'og_rate',       width: 14, type: 'currency'},
  { header: 'Listed Date',              key: 'listing_date',  width: 13, type: 'date'    },
  { header: 'Days on Market',           key: 'days_on_market',width: 14, type: 'int'     },
  { header: 'Land m²',                 key: 'land_area',     width: 10, type: 'area'    },
  { header: 'Land (Ha)',                key: 'land_ha',       width: 9,  type: 'num2'    },
  { header: 'Land (Ac)',                key: 'land_ac',       width: 9,  type: 'num2'    },
  { header: 'Rate $/m² (Site)',        key: 'rate_land',     width: 14, type: 'currency'},
  { header: 'Rate $/Ha',                key: 'rate_ha',       width: 13, type: 'currency'},
  { header: 'Rate $/Ac',                key: 'rate_ac',       width: 13, type: 'currency'},
  { header: 'Floor m²',                key: 'floor_area',    width: 10, type: 'area'    },
  { header: 'Capital Value $/m²',      key: 'cap_value',     width: 15, type: 'currency'},
  { header: 'GFA m²',                  key: 'gfa',           width: 10, type: 'area'    },
  { header: 'Rate $/m² (Perm. GFA)',   key: 'rate_pgfa',     width: 16, type: 'currency'},
  { header: 'Units/Keys',               key: 'units',         width: 9,  type: 'int'     },
  { header: 'Rate $/Unit',              key: 'unit_rate',     width: 13, type: 'currency'},
  { header: 'Primary Zoning',           key: 'zoning',        width: 24, type: 'text'    },
  { header: 'Secondary Zoning',         key: 'zoning2',       width: 20, type: 'text'    },
  { header: 'Zoning Other',             key: 'zoning_other',  width: 16, type: 'text'    },
  { header: 'FSR',                      key: 'fsr',           width: 8,  type: 'text'    },
  { header: 'Height',                   key: 'height_limit',  width: 9,  type: 'text'    },
  { header: 'Dev Stage',                key: 'dev_stage',     width: 15, type: 'text'    },
  { header: 'DA Number',                key: 'da_number',     width: 16, type: 'text'    },
  { header: 'Approved FSR',             key: 'approved_fsr',  width: 12, type: 'text'    },
  { header: 'Approved GFA m²',         key: 'approved_gfa',  width: 14, type: 'area'    },
  { header: 'Rate $/m² (Approved GFA)',key: 'rate_appgfa',   width: 20, type: 'currency'},
  { header: 'Approved Height',          key: 'approved_height', width: 15, type: 'text'  },
  { header: 'Approved Config',          key: 'approved_config', width: 24, type: 'text'  },
  { header: 'Constraints',              key: 'constraints',   width: 22, type: 'text'    },
  { header: 'Firm 1',                   key: 'firm1',         width: 24, type: 'text'    },
  { header: 'Firm 2',                   key: 'firm2',         width: 24, type: 'text'    },
  { header: 'Purchaser',                key: 'purchaser',     width: 28, type: 'text'    },
  { header: 'Year',                     key: 'year',          width: 7,  type: 'int'     },
  { header: 'Notes',                    key: 'notes',         width: 52, type: 'text'    },
];

// Sale dates export as Day-Mon-Year (e.g. 15-Aug-2026)
const XL_MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function fmtExportDate(v) {
  if (!v) return null;
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return String(v);
  return `${parseInt(m[3], 10)}-${XL_MONTHS[parseInt(m[2], 10) - 1]}-${m[1]}`;
}

// Excel column letter for 1-based index (handles beyond Z: 27 -> AA)
function colLetter(n) {
  let s = '';
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = (n - m - 1) / 26; }
  return s;
}

// Statutory charges (levied by an authority) and operating costs (run by the
// owner). A field left blank means "not captured" — it is excluded from the
// total rather than counted as zero, so a partial record cannot masquerade as
// a complete one.
const OG_STATUTORY = ['og_council', 'og_water', 'og_land_tax'];
const OG_OPEX      = ['og_fire', 'og_insurance', 'og_pest', 'og_aircon', 'og_cleaning',
                      'og_supervision', 'og_electricity', 'og_gas_oil', 'og_lifts',
                      'og_repairs', 'og_security', 'og_gardening', 'og_admin'];
function outgoings(r) {
  const sum = keys => {
    const vals = keys.map(k => Number(r[k])).filter(v => Number.isFinite(v) && v > 0);
    return vals.length ? Math.round(vals.reduce((a, b) => a + b, 0)) : null;
  };
  const statutory = sum(OG_STATUTORY), opex = sum(OG_OPEX);
  const computed = (statutory === null && opex === null) ? null : (statutory || 0) + (opex || 0);
  // A hand-entered total wins for reporting, but the computed sum is kept so the
  // two can be compared — an override that silently replaced it would hide a gap.
  const override = Number(r.og_total_override) > 0 ? Math.round(Number(r.og_total_override)) : null;
  return { statutory, opex, computed, override, total: override ?? computed };
}

// Days the property was openly marketed: listed until it exchanged. Needs both
// dates; without a listing date there is no honest answer, so it returns null
// rather than guessing from the campaign close.
function daysOnMarket(r) {
  const start = Date.parse(r.listing_date || '');
  const end   = Date.parse(r.exchange_date || r.campaign_close_date || '');
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  const days = Math.round((end - start) / 86400000);
  return (days >= 0 && days <= 1825) ? days : null;   // ignore inverted or absurd spans
}

// Derived export columns: site rate, permissible-GFA rate ($ / (land × FSR)), gross yield
function withExportComputed(rows) {
  return rows.map(r => {
    const out = { ...r };
    if (r.price > 0 && r.land_area > 0) {
      out.rate_land = Math.round(r.price / r.land_area);
      out.land_ha = Math.round(r.land_area / 10000 * 100) / 100;
      out.land_ac = Math.round(r.land_area / 4046.86 * 100) / 100;
      out.rate_ha = Math.round(r.price / (r.land_area / 10000));
      out.rate_ac = Math.round(r.price / (r.land_area / 4046.86));
    } else if (r.land_area > 0) {
      out.land_ha = Math.round(r.land_area / 10000 * 100) / 100;
      out.land_ac = Math.round(r.land_area / 4046.86 * 100) / 100;
    }
    const fsrNum = r.fsr ? parseFloat(String(r.fsr).match(/(\d+(?:\.\d+)?)/)?.[1]) : null;
    if (r.price > 0 && r.land_area > 0 && fsrNum > 0) out.rate_pgfa = Math.round(r.price / (r.land_area * fsrNum));
    if (r.price > 0 && r.units > 0) out.unit_rate = Math.round(r.price / r.units);
    // Capital value: what the buyer paid per square metre of building.
    if (r.price > 0 && r.floor_area > 0) out.cap_value = Math.round(r.price / r.floor_area);
    // Rate on what the DA actually approved — the number a developer buys on.
    const appGfa = r.approved_gfa || (r.price > 0 && r.land_area > 0 && parseFloat(String(r.approved_fsr || '').match(/(\d+(?:\.\d+)?)/)?.[1]) > 0
      ? r.land_area * parseFloat(String(r.approved_fsr).match(/(\d+(?:\.\d+)?)/)[1]) : null);
    if (r.price > 0 && appGfa > 0) out.rate_appgfa = Math.round(r.price / appGfa);
    out.tenure = out.tenure || deriveTenure(r);
    const guide = r.adjusted_guide || r.price_guide;
    if (guide > 0 && r.price > 0) out.quote_var = Math.round((r.price - guide) / guide * 10000) / 100;
    if (out.gross_yield == null && r.price > 0 && r.gross_rent > 0) out.gross_yield = Math.round(r.gross_rent / r.price * 10000) / 100;
    // Outgoings: statutory charges vs operating costs, and the rate per m².
    // Only total what is actually recorded — a blank is "not captured", not zero.
    out.days_on_market = daysOnMarket(r);
    const og = outgoings(r);
    if (og.statutory !== null) out.og_statutory = og.statutory;
    if (og.opex !== null)      out.og_opex      = og.opex;
    if (og.total !== null)     out.og_total     = og.total;
    if (og.total !== null && r.floor_area > 0) out.og_rate = Math.round(og.total / r.floor_area);
    out.constraints = [r.constraint1, r.constraint2].filter(Boolean).join(' · ') || null;
    return out;
  });
}

// One-property Sale Analysis — a vertical, C&W-branded analysis sheet built
// from either a sale record or a campaign (exchanged or otherwise).
function buildAnalysisWorkbook(r, source) {
  const { Workbook } = require('exceljs');
  const wb = new Workbook();
  wb.creator = 'Cushman & Wakefield';
  const ws = wb.addWorksheet('Sale Analysis', {
    pageSetup: { paperSize: 9, orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    headerFooter: { oddFooter: '&L&"Calibri"Cushman & Wakefield · Confidential&R&D' },
  });
  ws.columns = [{ width: 30 }, { width: 34 }, { width: 26 }, { width: 30 }];

  const money = v => (v === null || v === undefined || v === '') ? null : Number(v);
  const guide = r.adjusted_guide || r.price_guide;
  const price = r.price != null ? r.price : r.sale_price;
  const variance = (guide > 0 && price > 0) ? Math.round((price - guide) / guide * 10000) / 100 : null;
  const perUnit = (price > 0 && r.units > 0) ? Math.round(price / r.units) : null;
  const fsrNum = r.fsr ? parseFloat(String(r.fsr).match(/(\d+(?:\.\d+)?)/)?.[1]) : null;
  const permGfa = (r.land_area > 0 && fsrNum > 0) ? Math.round(r.land_area * fsrNum) : null;
  const KEY = { 'Boarding House': 'key', 'Pub/Hotel': 'key', 'Co-Living': 'key', 'Cinema': 'screen' };
  const unitWord = KEY[r.asset_class] || 'unit';

  let row = 0;
  const addBanner = (text, h, fill, font) => {
    ws.addRow([text]); row++;
    ws.mergeCells(`A${row}:D${row}`);
    const rr = ws.getRow(row); rr.height = h;
    const c = rr.getCell(1);
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
    c.font = font;
    c.alignment = { vertical: 'middle', horizontal: 'left', indent: 2 };
  };
  const addSection = (title) => {
    ws.addRow([title]); row++;
    ws.mergeCells(`A${row}:D${row}`);
    const rr = ws.getRow(row); rr.height = 20;
    const c = rr.getCell(1);
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL.NAVY2 } };
    c.font = { name: 'Calibri', color: { argb: XL.WHITE }, bold: true, size: 10.5 };
    c.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  };
  // Two label/value pairs per line
  const addPairs = (pairs) => {
    for (let i = 0; i < pairs.length; i += 2) {
      const [l1, v1, f1] = pairs[i] || [];
      const [l2, v2, f2] = pairs[i + 1] || [];
      ws.addRow([l1 || '', v1 === undefined ? '' : v1, l2 || '', v2 === undefined ? '' : v2]); row++;
      const rr = ws.getRow(row); rr.height = 17;
      [1, 3].forEach(ci => {
        const c = rr.getCell(ci);
        c.font = { name: 'Calibri', size: 10, color: { argb: XL.MUTED || 'FF64748B' }, bold: true };
        c.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
      });
      [[2, f1], [4, f2]].forEach(([ci, fmt]) => {
        const c = rr.getCell(ci);
        c.font = { name: 'Calibri', size: 10.5, color: { argb: XL.TEXT } };
        c.alignment = { vertical: 'middle', horizontal: 'left' };
        if (fmt && typeof c.value === 'number') c.numFmt = fmt;
        c.border = { bottom: { style: 'hair', color: { argb: XL.MGREY } } };
      });
    }
  };

  const CUR = '"$"#,##0', PCT = '0.00"%"', AREA = '#,##0"m²"';
  addBanner('C&W  ·  SALE ANALYSIS', 40, XL.NAVY,
    { name: 'Calibri', color: { argb: XL.WHITE }, bold: true, size: 17 });
  addBanner(`${r.address || ''}${r.suburb ? ', ' + r.suburb : ''}`, 26, XL.NAVY2,
    { name: 'Calibri', color: { argb: 'FFCBD5E1' }, bold: true, size: 12 });
  ws.addRow([]); row++;
  ws.mergeCells(`A${row}:D${row}`);
  ws.getRow(row).height = 4;
  ws.getRow(row).getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL.ORANGE } };

  addSection('PROPERTY');
  addPairs([
    ['Address', r.address], ['Suburb', r.suburb],
    ['Region', r.region], ['Asset Class', r.asset_class],
    ['Status', r.status], ['Process', r.process],
    ['Tenure', r.tenure || deriveTenure(r)],
  ]);

  addSection('SALE');
  addPairs([
    ['Sale Price', money(price), CUR], ['Sale Date', fmtExportDate(r.exchange_date)],
    ['Price Guide', money(r.price_guide), CUR], ['Adjusted Guide', money(r.adjusted_guide), CUR],
    ['Variance vs Guide', variance === null ? '' : variance, PCT],
    ['Result', variance === null ? '' : (variance > 2.5 ? 'Sold above quote' : variance < -2.5 ? 'Sold below quote' : 'On quote')],
    ['Settlement Date', fmtExportDate(r.settlement_date || r.expected_settlement_date)],
    ['Listed Date', fmtExportDate(r.listing_date)],
    ['Days on Market', daysOnMarket(r)],
    ['Campaign Close', fmtExportDate(r.campaign_close_date)],
    ['Vendor', r.vendor], ['Purchaser', r.purchaser],
  ]);

  addSection('INCOME & YIELD');
  addPairs([
    ['Net Rent p.a.', money(r.net_rent), CUR], ['Net Yield', money(r.yield_percent ?? r.estimated_yield), PCT],
    ['Gross Rent p.a.', money(r.gross_rent), CUR], ['Gross Yield', money(r.gross_yield), PCT],
    ['WALE (years)', money(r.wale), '0.0'],
    [`Rate per ${unitWord}`, perUnit, CUR],
  ]);

  const og = outgoings(r);
  if (og.total !== null) {
    addSection('OUTGOINGS');
    addPairs([
      ['Council p.a.', money(r.og_council), CUR],   ['Fire p.a.', money(r.og_fire), CUR],
      ['Water p.a.', money(r.og_water), CUR],       ['Building Insurance p.a.', money(r.og_insurance), CUR],
      ['Land Tax p.a.', money(r.og_land_tax), CUR], ['Pest p.a.', money(r.og_pest), CUR],
      ['Air Con / Ventilation', money(r.og_aircon), CUR], ['Lifts & Escalators', money(r.og_lifts), CUR],
      ['Common Area Cleaning', money(r.og_cleaning), CUR], ['Repairs & Maintenance', money(r.og_repairs), CUR],
      ['Building Supervision', money(r.og_supervision), CUR], ['Security / Access', money(r.og_security), CUR],
      ['Electricity', money(r.og_electricity), CUR],      ['Gardening / Landscaping', money(r.og_gardening), CUR],
      ['Gas & Oil', money(r.og_gas_oil), CUR],            ['Admin / Management Fee', money(r.og_admin), CUR],
      ['Statutory Total', money(og.statutory), CUR],['OPEX Total', money(og.opex), CUR],
      ['Outgoings Total', money(og.total), CUR],
      ['— of which overridden', og.override !== null ? 'Manual total; itemised sum $' + (og.computed || 0).toLocaleString() : ''],
      ['Outgoings $/m²', (og.total > 0 && r.floor_area > 0) ? Math.round(og.total / r.floor_area) : null, CUR],
      ['% of Gross Rent', (og.total > 0 && r.gross_rent > 0) ? Math.round(og.total / r.gross_rent * 10000) / 100 : null, PCT],
      ['Gross less Outgoings', (r.gross_rent > 0) ? r.gross_rent - og.total : null, CUR],
    ]);
  }

  addSection('AREAS & RATES');
  addPairs([
    ['Land Area', money(r.land_area), AREA], ['Rate $/m² (Site)', (price > 0 && r.land_area > 0) ? Math.round(price / r.land_area) : null, CUR],
    ['Floor Area', money(r.floor_area), AREA], ['Capital Value $/m² (Floor)', (price > 0 && r.floor_area > 0) ? Math.round(price / r.floor_area) : null, CUR],
    ['GFA', money(r.gfa), AREA], ['Rate $/m² (GFA)', (price > 0 && r.gfa > 0) ? Math.round(price / r.gfa) : null, CUR],
    ['Permissible GFA (land × FSR)', permGfa, AREA], ['Rate $/m² (Perm. GFA)', (price > 0 && permGfa > 0) ? Math.round(price / permGfa) : null, CUR],
    [`Units / Rooms / Keys`, money(r.units), '#,##0'], ['Parking', money(r.parking), '#,##0'],
  ]);

  addSection('PLANNING');
  addPairs([
    ['Primary Zoning', r.zoning], ['Secondary Zoning', r.zoning2],
    ['FSR', r.fsr], ['Height Limit', r.height_limit],
    ['Development Stage', r.dev_stage], ['Constraints', [r.constraint1, r.constraint2].filter(Boolean).join(' · ')],
  ]);

  // What the consent actually grants, kept apart from the LEP controls above —
  // a developer prices off the approval, not the zoning.
  if (r.da_number || r.approved_fsr || r.approved_gfa || r.approved_height || r.approved_config) {
    const appGfa = r.approved_gfa ||
      (r.land_area > 0 && parseFloat(String(r.approved_fsr || '').match(/(\d+(?:\.\d+)?)/)?.[1]) > 0
        ? Math.round(r.land_area * parseFloat(String(r.approved_fsr).match(/(\d+(?:\.\d+)?)/)[1])) : null);
    addSection('DA APPROVAL');
    addPairs([
      ['DA Number', r.da_number], ['Approved Configuration', r.approved_config],
      ['Approved FSR', r.approved_fsr], ['Approved Height', r.approved_height],
      ['Approved GFA', money(appGfa), AREA],
      ['Rate $/m² (Approved GFA)', (price > 0 && appGfa > 0) ? Math.round(price / appGfa) : null, CUR],
    ]);
  }

  addSection('AGENCY');
  addPairs([
    ['Agent 1', r.agent1], ['Firm 1', r.firm1],
    ['Agent 2', r.agent2], ['Firm 2', r.firm2],
  ]);

  if (r.notes) {
    addSection('NOTES');
    ws.addRow([r.notes]); row++;
    ws.mergeCells(`A${row}:D${row}`);
    const rr = ws.getRow(row);
    rr.height = Math.min(120, 16 + Math.ceil(String(r.notes).length / 95) * 14);
    const c = rr.getCell(1);
    c.font = { name: 'Calibri', size: 10, color: { argb: XL.TEXT } };
    c.alignment = { vertical: 'top', horizontal: 'left', wrapText: true, indent: 1 };
  }

  ws.addRow([]); row++;
  addBanner('These figures have been verified to the best of the agents\u2019 ability — you are encouraged to verify the data yourself.', 22, 'FFFDF3EC',
    { name: 'Calibri', color: { argb: 'FFA11318' }, italic: true, size: 9.5 });
  const gen = new Date();
  ws.addRow([`Generated ${gen.toLocaleDateString('en-AU', { day: '2-digit', month: 'short', year: 'numeric' })} · source: ${source}`]); row++;
  ws.mergeCells(`A${row}:D${row}`);
  ws.getRow(row).getCell(1).font = { name: 'Calibri', size: 9, italic: true, color: { argb: 'FF94A3B8' } };
  return wb;
}

async function sendAnalysis(res, r, source) {
  const wb = buildAnalysisWorkbook(r, source);
  const safe = String(r.address || 'property').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="Sale-Analysis-${safe}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
}

app.get('/api/tracking/:id/analysis', requireAuth, async (req, res) => {
  const r = db.prepare('SELECT * FROM tracking WHERE id = ?').get(req.params.id);
  if (!r) return res.status(404).json({ error: 'Not found' });
  await sendAnalysis(res, r, 'Campaign record');
});

app.get('/api/sales/:id/analysis', requireAuth, async (req, res) => {
  const r = db.prepare('SELECT * FROM sales WHERE id = ?').get(req.params.id);
  if (!r) return res.status(404).json({ error: 'Not found' });
  await sendAnalysis(res, r, 'Sales database');
});

function buildSalesWorkbook(rows, subtitle) {
  rows = withExportComputed(rows);
  const { Workbook } = require('exceljs');
  const wb = new Workbook();
  wb.creator = 'Cushman & Wakefield';
  wb.lastModifiedBy = 'C&W NSW Sales Intelligence';
  wb.created = new Date();

  const ws = wb.addWorksheet('NSW Investment Sales', {
    pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    headerFooter: {
      oddHeader: '&L&"Calibri,Bold"&14C&W NSW Sales Intelligence&R&D',
      oddFooter: '&L&"Calibri"Cushman & Wakefield · Confidential&RPage &P of &N',
    },
  });

  const nCols = XL_COLS.length;
  const lastCol = colLetter(nCols);

  ws.columns = XL_COLS.map(c => ({ key: c.key, width: c.width }));

  // ── Row 1: Brand banner ──────────────────────────────────────────────────
  ws.addRow([`C&W  ·  NSW Sales Intelligence`]);
  ws.mergeCells(`A1:${lastCol}1`);
  const r1 = ws.getRow(1);
  r1.height = 42;
  const c1 = r1.getCell(1);
  c1.value = 'C&W  ·  NSW Sales Intelligence';
  c1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL.NAVY } };
  c1.font = { name: 'Calibri', color: { argb: XL.WHITE }, bold: true, size: 18 };
  c1.alignment = { vertical: 'middle', horizontal: 'left', indent: 2 };

  // ── Row 2: Report metadata ───────────────────────────────────────────────
  const now = new Date();
  const dateStr = now.toLocaleDateString('en-AU', { day: '2-digit', month: 'short', year: 'numeric' });
  ws.addRow([`${subtitle}   ·   ${rows.length} ${rows.length === 1 ? 'property' : 'properties'}   ·   Generated ${dateStr}`]);
  ws.mergeCells(`A2:${lastCol}2`);
  const r2 = ws.getRow(2);
  r2.height = 22;
  const c2 = r2.getCell(1);
  c2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL.NAVY2 } };
  c2.font = { name: 'Calibri', color: { argb: 'FFCBD5E1' }, size: 10, italic: true };
  c2.alignment = { vertical: 'middle', horizontal: 'left', indent: 2 };

  // ── Row 3: Orange accent bar ─────────────────────────────────────────────
  ws.addRow([]);
  ws.mergeCells(`A3:${lastCol}3`);
  const r3 = ws.getRow(3);
  r3.height = 5;
  r3.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL.ORANGE } };

  // ── Row 4: Disclaimer ────────────────────────────────────────────────────
  ws.addRow(['These sales have been verified to the best of the agents’ ability — you are encouraged to verify the data yourself.']);
  ws.mergeCells(`A4:${lastCol}4`);
  const rd = ws.getRow(4);
  rd.height = 20;
  const cd = rd.getCell(1);
  cd.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3F2' } };
  cd.font = { name: 'Calibri', color: { argb: 'FFA11318' }, size: 9.5, italic: true };
  cd.alignment = { vertical: 'middle', horizontal: 'left', indent: 2 };

  // ── Row 5: Column headers ────────────────────────────────────────────────
  ws.addRow(XL_COLS.map(c => c.header));
  const r4 = ws.getRow(5);
  r4.height = 26;
  r4.eachCell((cell, colNum) => {
    const col = XL_COLS[colNum - 1];
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL.NAVY } };
    cell.font = { name: 'Calibri', color: { argb: XL.WHITE }, bold: true, size: 10 };
    cell.alignment = {
      vertical: 'middle',
      horizontal: col && col.type !== 'text' && col.type !== 'date' ? 'right' : 'center',
      wrapText: false,
    };
    cell.border = {
      bottom: { style: 'medium', color: { argb: XL.ORANGE } },
      right:  { style: 'thin',   color: { argb: XL.NAVY2  } },
    };
  });

  // ── Data rows ────────────────────────────────────────────────────────────
  const numFmt = { currency: '"$"#,##0', pct: '0.00"%"', num1: '0.0', num2: '0.00', area: '#,##0', int: '0' };

  rows.forEach((r, idx) => {
    const values = XL_COLS.map(c => {
      const v = r[c.key];
      if (v === null || v === undefined || v === '') return null;
      if (c.key === 'yield_percent' && String(v).toUpperCase() === 'VP') return 'VP';
      if (c.type === 'date') return fmtExportDate(v);
      if (c.type === 'currency' || c.type === 'pct' || c.type === 'num1' || c.type === 'area' || c.type === 'int') {
        const n = Number(v);
        return isNaN(n) ? null : n;
      }
      return v;
    });
    const row = ws.addRow(values);
    row.height = 18;
    const bg = idx % 2 === 0 ? XL.WHITE : XL.LGREY;

    row.eachCell({ includeEmpty: true }, (cell, colNum) => {
      const col = XL_COLS[colNum - 1];
      if (!col) return;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
      cell.font = { name: 'Calibri', color: { argb: XL.TEXT }, size: 10 };
      cell.border = {
        top:    { style: 'hair', color: { argb: XL.MGREY } },
        bottom: { style: 'hair', color: { argb: XL.MGREY } },
        left:   { style: 'hair', color: { argb: XL.MGREY } },
        right:  { style: 'hair', color: { argb: XL.MGREY } },
      };
      if (col.type === 'text' || col.type === 'date') {
        cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: col.key === 'notes' };
      } else {
        cell.alignment = { vertical: 'middle', horizontal: 'right' };
        if (numFmt[col.type]) cell.numFmt = numFmt[col.type];
      }
    });
  });

  // ── Summary row ──────────────────────────────────────────────────────────
  if (rows.length > 0) {
    const avg = (key) => {
      const vals = rows.map(r => Number(r[key])).filter(n => !isNaN(n) && n > 0);
      return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    };
    const sum = (key) => {
      const vals = rows.map(r => Number(r[key])).filter(n => !isNaN(n) && n > 0);
      return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
    };

    ws.addRow([]); // blank spacer before summary
    const summaryVals = XL_COLS.map(c => {
      if (c.key === 'address')       return `SUMMARY  (${rows.length} properties)`;
      if (c.key === 'price')         return sum('price');
      if (c.key === 'net_rent')      return avg('net_rent');
      if (c.key === 'yield_percent') return avg('yield_percent');
      if (c.key === 'gross_yield')   return avg('gross_yield');
      if (c.key === 'wale')         return avg('wale');
      return null;
    });
    const sr = ws.addRow(summaryVals);
    sr.height = 22;
    sr.eachCell({ includeEmpty: true }, (cell, colNum) => {
      const col = XL_COLS[colNum - 1];
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL.NAVY2 } };
      cell.font = { name: 'Calibri', color: { argb: XL.WHITE }, bold: true, size: 10 };
      cell.border = { top: { style: 'medium', color: { argb: XL.ORANGE } } };
      if (col && col.type !== 'text' && col.type !== 'date') {
        cell.alignment = { vertical: 'middle', horizontal: 'right' };
        if (numFmt[col.type]) cell.numFmt = numFmt[col.type];
      } else {
        cell.alignment = { vertical: 'middle', horizontal: 'left', indent: col && col.key === 'address' ? 1 : 0 };
      }
    });
  }

  // Freeze header rows, add auto-filter
  ws.views = [{ state: 'frozen', ySplit: 5, xSplit: 0 }];
  ws.autoFilter = { from: 'A5', to: `${lastCol}5` };

  return wb;
}

app.get('/api/sales/export', requireAuth, async (req, res) => {
  const { search, asset_class, process: proc, years, region, suburb } = req.query;
  let sql = 'SELECT * FROM sales WHERE 1=1';
  const params = [];
  if (search) {
    sql += ' AND (address LIKE ? OR suburb LIKE ? OR vendor LIKE ? OR purchaser LIKE ? OR agent1 LIKE ? OR notes LIKE ?)';
    const s = `%${search}%`;
    params.push(s, s, s, s, s, s);
  }
  if (asset_class) { sql += ' AND asset_class = ?'; params.push(asset_class); }
  if (proc)        { sql += ' AND process = ?';     params.push(proc); }
  if (region)      { sql += ' AND region = ?';      params.push(region); }
  if (suburb)      { sql += ' AND LOWER(suburb) LIKE ?'; params.push(`%${suburb.toLowerCase()}%`); }
  if (req.query.suburbs) {
    const list = String(req.query.suburbs).split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
    if (list.length) { sql += ` AND LOWER(suburb) IN (${list.map(() => '?').join(',')})`; params.push(...list); }
  }
  if (years) {
    const yl = (Array.isArray(years) ? years : years.split(',')).map(Number).filter(Boolean);
    if (yl.length) { sql += ` AND year IN (${yl.map(() => '?').join(',')})`; params.push(...yl); }
  }
  sql += ' ORDER BY exchange_date DESC';
  const rows = db.prepare(sql).all(...params);

  // Build subtitle from active filters
  const parts = [];
  if (asset_class) parts.push(asset_class);
  if (region)      parts.push(region);
  if (proc)        parts.push(proc);
  if (years)       parts.push(years);
  const subtitle = parts.length ? `NSW Investment Sales  ·  ${parts.join('  ·  ')}` : 'NSW Investment Sales Database';

  const wb = buildSalesWorkbook(rows, subtitle);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="CW-NSW-Sales-${new Date().toISOString().slice(0,10)}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
});

// Export a specific selection of sale IDs with same formatting
app.post('/api/sales/export-selected', requireAuth, async (req, res) => {
  const { ids = [] } = req.body;
  if (!ids.length) return res.status(400).json({ error: 'No IDs provided' });
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`SELECT * FROM sales WHERE id IN (${placeholders}) ORDER BY exchange_date DESC`).all(...ids);
  const wb = buildSalesWorkbook(rows, 'NSW Investment Sales — Selected Properties');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="CW-NSW-Sales-Selected-${new Date().toISOString().slice(0,10)}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
});

// ── Filter Options ────────────────────────────────────────────────────────────

app.get('/api/options', requireAuth, (req, res) => {
  const table = req.query.table === 'tracking' ? 'tracking' : 'sales';
  const suburbs = db.prepare(`SELECT DISTINCT suburb FROM ${table} WHERE suburb IS NOT NULL ORDER BY suburb`).all().map(r => r.suburb);
  const years   = db.prepare(`SELECT DISTINCT year FROM ${table} WHERE year IS NOT NULL ORDER BY year DESC`).all().map(r => r.year);
  const regions = db.prepare(`SELECT DISTINCT region FROM ${table} WHERE region IS NOT NULL ORDER BY region`).all().map(r => r.region);
  res.json({ suburbs, years, regions });
});

// ── IM Extraction ─────────────────────────────────────────────────────────────

const IM_PROMPT = `You are a commercial real estate analyst. Extract data from this Information Memorandum and return ONLY a valid JSON object — no prose, no markdown fences.

Required JSON structure (use null for any field not found or unclear):
{
  "address": "full street address including street number, street name, suburb, NSW",
  "suburb": "suburb name only",
  "region": "one of exactly: CBD/City | Eastern Suburbs | Inner West | North Shore | Northern Beaches | Western Sydney | Hills District | Southern Sydney | South West Sydney",
  "asset_class": "one of exactly: Childcare | Commercial Office | Industrial | Retail | Strata Retail | Strata Office | Medical/Healthcare | Development Site | Fast Food/QSR | Service Station | Pub/Hotel | Apartment Blocks | Commercial",
  "process": "one of exactly: EOI | Auction | Private Treaty | Off-Market | Tender | Sale by Negotiation",
  "price_guide": null or integer (price guide in dollars, e.g. 4500000),
  "net_rent": null or integer (annual net rent in dollars),
  "estimated_yield": null or number (yield as a percentage number e.g. 5.5 for 5.5%),
  "wale": null or number (weighted average lease expiry in years),
  "land_area": null or integer (land area in square metres),
  "floor_area": null or integer (net lettable area or GFA in square metres),
  "zoning": "planning zone code and description e.g. B4 Mixed Use",
  "fsr": "floor space ratio as written e.g. 2.5:1",
  "height_limit": "height limit as written e.g. 24m",
  "vendor": "vendor or owner name if mentioned",
  "agent1": "selling agent first name and last name",
  "firm1": "selling agency or firm name",
  "agent2": null or "second agent name if listed",
  "firm2": null or "second firm name if listed",
  "campaign_close_date": null or "YYYY-MM-DD format if a campaign close date, EOI close date, or auction date is mentioned",
  "notes": "key investment highlights, tenancy details, lease expiry, development potential — max 300 characters"
}`;

app.post('/api/extract-im', requireAuth, async (req, res) => {
  if (!anthropic) {
    return res.status(503).json({
      error: 'AI extraction is not configured. Please set the ANTHROPIC_API_KEY environment variable in Railway.'
    });
  }

  const { filename, mimeType, data } = req.body;
  if (!data || !mimeType) return res.status(400).json({ error: 'No file data provided.' });

  const supportedImages = ['image/jpeg','image/jpg','image/png','image/gif','image/webp'];
  const isPDF   = mimeType === 'application/pdf';
  const isImage = supportedImages.includes(mimeType.toLowerCase());

  if (!isPDF && !isImage) {
    return res.status(400).json({
      error: `Unsupported file type: ${mimeType}. Please upload a PDF or image (PNG, JPG, WEBP).`
    });
  }

  try {
    const contentBlock = isPDF
      ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }
      : { type: 'image',    source: { type: 'base64', media_type: mimeType, data } };

    const message = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 1500,
      messages: [{
        role: 'user',
        content: [contentBlock, { type: 'text', text: IM_PROMPT }]
      }]
    });

    const text = (message.content[0]?.text || '').trim();
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('Claude did not return valid JSON. Raw response: ' + text.slice(0, 200));

    const extracted = JSON.parse(jsonMatch[0]);
    res.json({ success: true, data: extracted, filename });
  } catch (err) {
    console.error('IM extraction error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Batch sales extraction: IM, comps spreadsheet, or photo of a sales table ──
const SALES_BATCH_PROMPT = `You are a commercial real estate analyst. This document contains one or more completed property SALES — it may be a single-property Information Memorandum, a comparable-sales table, an agency results sheet, or a screenshot/photo of a spreadsheet.

Extract EVERY sale and return ONLY a valid JSON object — no prose, no markdown fences.

OUTGOINGS: documents often give an outgoings schedule or a "net income after outgoings"
line. Record each cost item ONLY where the document states it. Never apportion a total
across items, never infer a figure from a percentage, and never copy a per-sqm rate into a
dollar field — leave it null. If only a total is given, put it in og_total_override and
leave the items null. All outgoings are ANNUAL dollars; convert monthly or quarterly
figures to annual and ignore GST-inclusive/exclusive distinctions.


{
  "sales": [
    {
      "address": "street address without the suburb, e.g. '93 Wentworth Street'",
      "suburb": "suburb name",
      "price": null or integer (sale price in whole dollars),
      "exchange_date": "YYYY-MM-DD" or null (if only month/year given, use the 1st of the month),
      "land_area": null or number (site/land area in sqm),
      "floor_area": null or number (lettable building area/GLA in sqm),
      "gfa": null or number (gross floor area in sqm — adopted/approved/permissible GFA for development sites),
      "net_rent": null or integer (passing/net rent $ pa),
      "gross_rent": null or integer (gross rent/income $ pa if stated),
      "yield_percent": null or number (net initial or passing yield, e.g. 3.07),
      "wale": null or number,
      "units": null or integer (number of units/flats/lots — sum the unit mix if needed, e.g. '4 x 2-bed + 3 x 1-bed' -> 7),
      "dev_stage": null or one of exactly: Raw | DA Lodged | DA Approved | HDA Lodged | HDA Approved | SSD Lodged | SSD Approved | Civils Completed | Stage 1 Masterplan | Stage 2 Masterplan | Stage 3 Masterplan | Stage 4 Masterplan,
      "constraint1": null or one of exactly: Flood | Bushfire | Biodiversity/Offsets | Contamination | Heritage | Acid Sulfate Soils | Slope/Cut-Fill | Noise Buffers | Mine Subsidence | Riparian/Waterways | Utilities Easements | Other,
      "constraint2": null or a second constraint from the same list,
      "zoning2": null or "secondary zoning code if the site has split zoning, e.g. RE1",
      "height_limit": null or "height of building limit, e.g. 18 m",
      "parking": null or integer (car spaces / lock-up garages / LUGs),
      "asset_class": "best fit from exactly: Apartment Blocks | Boarding House | Car Park | Childcare | Cinema | Co-Living | Commercial | Commercial Office | Development Site | Fast Food/QSR | Industrial | Medical/Healthcare | Pub/Hotel | Retail | Service Station | Shop Top | Strata Office | Strata Retail",
      "zoning": null or "zoning code",
      "vendor": null or "vendor name",
      "purchaser": null or "purchaser name",
      "agent1": null or "agent name",
      "firm1": null or "agency name",
      "tenure": null or exactly "Tenanted" or "Vacant Possession" (income stated means Tenanted),
      "listing_date": "YYYY-MM-DD" or null (when first listed / campaign launched, if stated),
      "da_number": null or "development consent number, e.g. DA-2024/0531",
      "approved_fsr": null or "FSR the DA approved, e.g. 2.5:1",
      "approved_gfa": null or number (GFA the DA approved, in sqm),
      "approved_height": null or "approved height, e.g. 24 m / 8 storeys",
      "approved_config": null or one of: Residential | Commercial | Retail | Residential + Retail | Residential + Commercial | Commercial + Retail | Residential + Commercial + Retail | Hotel / Short Stay | Seniors Living | Student Accommodation | Build-to-Rent | Industrial | Other,
      "og_council": null or number (council rates $ pa),
      "og_water": null or number (water rates $ pa),
      "og_land_tax": null or number (land tax $ pa),
      "og_fire": null or number (fire services/protection $ pa),
      "og_insurance": null or number (building insurance $ pa),
      "og_pest": null or number (pest control $ pa),
      "og_aircon": null or number (air conditioning / ventilation $ pa),
      "og_cleaning": null or number (common area cleaning $ pa),
      "og_supervision": null or number (building supervision $ pa),
      "og_electricity": null or number (electricity $ pa),
      "og_gas_oil": null or number (gas & oil $ pa),
      "og_lifts": null or number (lifts & escalators $ pa),
      "og_repairs": null or number (repairs & maintenance $ pa),
      "og_security": null or number (security / access control $ pa),
      "og_gardening": null or number (gardening / landscaping $ pa),
      "og_admin": null or number (administration / management fee $ pa),
      "og_total_override": null or number (a stated TOTAL outgoings figure when the document gives a total but not the breakdown),
      "notes": "other useful metrics — e.g. '9 units · $777,777/unit · Market rent $284,039 pa · Equivalent yield 4.03%' — max 200 chars"
    }
  ]
}

Blocks of residential units/flats are "Apartment Blocks". Shops with residences above are "Shop Top".

For DEVELOPMENT SITES specifically: land_area = the total site area; gfa = the adopted/approved/potential Gross Floor Area; floor_area = existing lettable improvements only (if any); units = the approved or potential yield (units/dwellings); fsr = the planning FSR control (e.g. "5:1"); include the development status (Raw / DA Approved / Concept Plan), the stated \$/sqm site rate, \$/sqm GFA rate and \$/unit rate in notes so GFA analysis is verifiable.

Return ONLY the JSON object.`;

// Uploaded documents must never be silently truncated — losing rows from a
// comps schedule is worse than refusing the file. Cap generously, then fail loud.
const DOC_TEXT_LIMIT = 400000;
function docText(label, body) {
  if (body.length > DOC_TEXT_LIMIT) {
    const err = new Error(`${label} is too large to process in one pass (${body.length.toLocaleString()} characters, limit ${DOC_TEXT_LIMIT.toLocaleString()}). Nothing was imported — split it into smaller files and upload them separately so no sales are lost.`);
    err.tooLarge = true;
    throw err;
  }
  return { type: 'text', text: `${label} contents:\n${body}` };
}

app.post('/api/extract-sales-batch', requireAuth, async (req, res) => {
  if (!anthropic) return res.status(503).json({ error: 'AI not configured. Set ANTHROPIC_API_KEY in Railway.' });
  const { filename = '', mimeType = '', data } = req.body;
  if (!data) return res.status(400).json({ error: 'No file data provided.' });

  const lowerName = filename.toLowerCase();
  const supportedImages = ['image/jpeg','image/jpg','image/png','image/gif','image/webp'];
  const isPDF   = mimeType === 'application/pdf' || lowerName.endsWith('.pdf');
  const isImage = supportedImages.includes(mimeType.toLowerCase());
  const isXlsx  = lowerName.endsWith('.xlsx') || mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const isCsv   = lowerName.endsWith('.csv');
  const isDocx  = lowerName.endsWith('.docx') || mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (lowerName.endsWith('.xls') && !isXlsx) {
    return res.status(400).json({ error: 'Old .xls format not supported — please re-save as .xlsx and upload again.' });
  }
  if (lowerName.endsWith('.doc') && !isDocx) {
    return res.status(400).json({ error: 'Old .doc format not supported — please re-save as .docx and upload again.' });
  }
  if (!isPDF && !isImage && !isXlsx && !isCsv && !isDocx) {
    return res.status(400).json({ error: `Unsupported file type: ${mimeType || filename}. Use PDF, Word (.docx), Excel (.xlsx), CSV or image.` });
  }

  try {
    let contentBlock;
    if (isXlsx) {
      // Convert the spreadsheet to plain text for the model
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(Buffer.from(data, 'base64'));
      const lines = [];
      wb.eachSheet(ws => {
        lines.push(`--- Sheet: ${ws.name} ---`);
        ws.eachRow({ includeEmpty: false }, row => {
          const cells = [];
          row.eachCell({ includeEmpty: true }, c => {
            let v = c.value;
            if (v && typeof v === 'object') v = v.result ?? v.text ?? v.richText?.map(t => t.text).join('') ?? '';
            cells.push(v == null ? '' : String(v));
          });
          if (cells.some(x => x !== '')) lines.push(cells.join('\t'));
        });
      });
      contentBlock = docText('Spreadsheet', lines.join('\n'));
    } else if (isDocx) {
      // Word document: unzip and strip the XML down to readable text (tables kept as " | " cells)
      const JSZip = require('jszip');
      const zip = await JSZip.loadAsync(Buffer.from(data, 'base64'));
      const docFile = zip.file('word/document.xml');
      if (!docFile) throw new Error('Not a valid .docx file');
      let xml = await docFile.async('string');
      const text = xml
        .replace(/<w:tab[^>]*\/>/g, '\t')
        .replace(/<\/w:tc>/g, ' | ')
        .replace(/<\/w:tr>/g, '\n')
        .replace(/<\/w:p>/g, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#8217;|&#x2019;/g, "'")
        .replace(/\n{3,}/g, '\n\n');
      contentBlock = docText('Word document', text);
    } else if (isCsv) {
      contentBlock = docText('CSV', Buffer.from(data, 'base64').toString('utf8'));
    } else if (isPDF) {
      contentBlock = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };
    } else {
      contentBlock = { type: 'image', source: { type: 'base64', media_type: mimeType, data } };
    }

    const message = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 8000,
      messages: [{ role: 'user', content: [contentBlock, { type: 'text', text: SALES_BATCH_PROMPT }] }],
    });
    const text = (message.content[0]?.text || '').trim();
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('Claude did not return JSON. Response: ' + text.slice(0, 200));
    const parsed = JSON.parse(jsonMatch[0]);
    if (!Array.isArray(parsed.sales)) throw new Error('Expected a sales array.');
    res.json({ success: true, count: parsed.sales.length, sales: parsed.sales, filename });
  } catch (err) {
    console.error('Sales batch extraction error:', err.message);
    res.status(err.tooLarge ? 413 : 500).json({ error: err.message });
  }
});

// ── Deal Intelligence: proactive AI briefing over the whole dataset ──────────
app.post('/api/ai-insights', requireAuth, async (req, res) => {
  if (!anthropic) return res.status(503).json({ error: 'AI not configured. Set ANTHROPIC_API_KEY in Railway.' });
  try {
    const byAssetYear = db.prepare(`
      SELECT asset_class, year, COUNT(*) n, SUM(price) vol, ROUND(AVG(CASE WHEN yield_percent > 0 AND yield_percent < 20 THEN yield_percent END),2) avg_yield
      FROM sales WHERE asset_class IS NOT NULL AND year >= 2023
      GROUP BY asset_class, year ORDER BY year DESC, vol DESC`).all();
    const byQuarter = db.prepare(`
      SELECT substr(exchange_date,1,7) month, COUNT(*) n, SUM(price) vol
      FROM sales WHERE exchange_date >= date('now','-18 months')
      GROUP BY month ORDER BY month`).all();
    const buyers = db.prepare(`
      SELECT purchaser, COUNT(*) n, SUM(price) vol, GROUP_CONCAT(asset_class) classes
      FROM sales WHERE purchaser IS NOT NULL AND purchaser != ''
      GROUP BY purchaser ORDER BY n DESC, vol DESC LIMIT 20`).all();
    const vendors = db.prepare(`
      SELECT vendor, COUNT(*) n, SUM(price) vol FROM sales
      WHERE vendor IS NOT NULL AND vendor != '' GROUP BY vendor ORDER BY n DESC LIMIT 10`).all();
    const topFirms = db.prepare(`
      SELECT firm1 firm, COUNT(*) n, SUM(price) vol FROM sales
      WHERE firm1 IS NOT NULL AND year >= 2024 GROUP BY firm1 ORDER BY vol DESC LIMIT 12`).all();
    const bySuburb = db.prepare(`
      SELECT suburb, COUNT(*) n, SUM(price) vol, ROUND(AVG(CASE WHEN yield_percent > 0 AND yield_percent < 20 THEN yield_percent END),2) avg_yield
      FROM sales WHERE suburb IS NOT NULL AND year >= 2024
      GROUP BY suburb HAVING n >= 3 ORDER BY n DESC LIMIT 20`).all();
    const recentSales = db.prepare(`
      SELECT address, suburb, asset_class, price, yield_percent, units, exchange_date, purchaser, firm1
      FROM sales WHERE exchange_date >= date('now','-120 days')
      ORDER BY exchange_date DESC LIMIT 30`).all();
    const activeCampaigns = db.prepare(`
      SELECT address, suburb, asset_class, process, status, price_guide, campaign_close_date, agent1, firm1
      FROM tracking WHERE status IN ('Active Campaign','Under Offer') ORDER BY campaign_close_date`).all();
    const expired = db.prepare(`
      SELECT address, suburb, asset_class, price_guide, campaign_close_date, agent1, firm1
      FROM tracking WHERE status IN ('Active Campaign','Under Offer')
        AND campaign_close_date < date('now') ORDER BY campaign_close_date DESC LIMIT 25`).all();
    const pendingSettlement = db.prepare(`
      SELECT address, suburb, purchaser, expected_settlement_date FROM tracking
      WHERE status = 'Exchanged - Awaiting Settlement'`).all();
    const pipeline = db.prepare(`
      SELECT address, suburb, tenant, asset_class, auction_date FROM portfolio_listings
      WHERE status NOT IN ('Sold','Withdrawn') AND auction_date >= date('now') LIMIT 20`).all();

    const dataBlock = JSON.stringify({
      salesByAssetClassAndYear: byAssetYear, volumeByMonth: byQuarter,
      repeatBuyers: buyers, activeVendors: vendors, competitorFirms: topFirms,
      hotSuburbs: bySuburb, last120DaysSales: recentSales,
      liveCampaigns: activeCampaigns, expiredCampaignsNoOutcome: expired,
      exchangedPendingSettlement: pendingSettlement, upcomingPortfolioAuctions: pipeline,
    });

    const message = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 3000,
      messages: [{
        role: 'user',
        content: `You are the head of research for a Cushman & Wakefield NSW investment sales team (commercial property, metro Sydney). Below is the team's full sales database and pipeline as JSON. Produce a sharp, actionable intelligence briefing for the agents. Use markdown with ## section headings and tight bullet points. Every claim must cite specific numbers, names, suburbs or addresses from the data — no generic advice.

Sections:
## Market Pulse — what's moving: asset classes and suburbs trending up or down, volume momentum, where yields sit
## Key Buyers to Call — repeat purchasers and who to pitch what (match buyer history to live stock or likely vendors)
## Hot Stock — the asset classes and suburbs with the deepest recent demand where new listings would move fastest
## Follow-Ups This Week — expired campaigns with no recorded outcome (chase the result or relist), settlements coming up, campaigns closing soon
## Where to Hunt Listings — specific angles: suburbs with high turnover, owners who bought 3+ years ago in hot pockets, vendor types active now, competitor activity worth countering

DATA:
${dataBlock}`,
      }],
    });
    const text = (message.content[0]?.text || '').trim();
    res.json({ ok: true, briefing: text, generated_at: new Date().toISOString() });
  } catch (err) {
    console.error('AI insights error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Brains Trust ──────────────────────────────────────────────────────────────
app.post('/api/brains-trust', requireAuth, async (req, res) => {
  if (!anthropic) {
    return res.status(503).json({ error: 'AI not configured. Set ANTHROPIC_API_KEY in Railway.' });
  }
  const { query } = req.body || {};
  if (!query || query.trim().length < 5) return res.status(400).json({ error: 'Please describe what you are looking for.' });

  // Fetch compact versions of sales + tracking data
  const sales = db.prepare(`
    SELECT id, address, suburb, region, asset_class, process, price, net_rent, yield_percent,
           land_area, floor_area, notes, exchange_date, year, 'sold' as record_type
    FROM sales ORDER BY year DESC, price DESC LIMIT 200
  `).all();

  const tracking = db.prepare(`
    SELECT id, address, suburb, region, asset_class, process, status, price_guide, net_rent,
           estimated_yield, land_area, floor_area, notes, campaign_close_date, vendor, 'campaign' as record_type
    FROM tracking ORDER BY created_at DESC LIMIT 100
  `).all();

  // Compact text representation to minimise tokens
  const formatSale = s => `[SALE id:${s.id}] ${s.address}, ${s.suburb||''} | ${s.asset_class||'?'} | $${s.price ? (s.price/1e6).toFixed(2)+'M' : '?'} | yield:${s.yield_percent ? s.yield_percent.toFixed(2)+'%' : '?'} | ${s.process||''} | ${s.year||''} | land:${s.land_area||'?'}m² floor:${s.floor_area||'?'}m² | notes:${(s.notes||'').slice(0,120)}`;
  const formatTrack = t => `[CAMPAIGN id:${t.id} status:${t.status}] ${t.address}, ${t.suburb||''} | ${t.asset_class||'?'} | guide:$${t.price_guide ? (t.price_guide/1e6).toFixed(2)+'M' : '?'} | yield:${t.estimated_yield ? t.estimated_yield.toFixed(2)+'%' : '?'} | ${t.process||''} | vendor:${t.vendor||'?'} | notes:${(t.notes||'').slice(0,120)}`;

  const dbText = [
    ...tracking.map(formatTrack),
    ...sales.map(formatSale),
  ].join('\n');

  const prompt = `You are a senior commercial property advisor at Cushman & Wakefield NSW with deep market knowledge.

A colleague has described a property brief: "${query.trim()}"

Below is our internal sales database and campaign tracker. Use this data to make intelligent, specific suggestions.

DATABASE:
${dbText}

TASK: Analyse the brief and return the 5 most relevant matches or insights. Consider:
- Withdrawn campaigns (status "Withdrawn") — vendor may still be motivated to sell
- Properties in the same suburb or nearby with similar characteristics
- Asset classes that suit the stated use (owner-occupy, investment, development etc.)
- Price points and yields that align with the brief
- Opportunities that may not be obvious but warrant a call

Return a JSON array of exactly this shape (no markdown, raw JSON only):
[
  {
    "id": "the database id or null",
    "record_type": "sale" or "campaign",
    "address": "full address",
    "suburb": "suburb",
    "asset_class": "asset class",
    "price": numeric price or price_guide or null,
    "yield_percent": numeric yield or null,
    "status": "Sold / Withdrawn / Active Campaign / etc",
    "match_reason": "2-3 sentences explaining why this property fits the brief and what action to consider",
    "action": "short recommended action e.g. 'Call vendor direct', 'Monitor for re-listing', 'Strong match — arrange inspection'"
  }
]`;

  try {
    const message = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 2000,
      messages: [{ role: 'user', content: prompt }]
    });
    const text = (message.content[0]?.text || '').trim();
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) throw new Error('No JSON array returned');
    const suggestions = JSON.parse(jsonMatch[0]);
    res.json({ success: true, suggestions, query });
  } catch (err) {
    console.error('Brains Trust error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── IM File Storage ───────────────────────────────────────────────────────────

function sanitizeFilename(str) {
  return (str || '').replace(/[\/\\:*?"<>|]/g, '').replace(/\s+/g, ' ').trim();
}

// Save an IM file: POST /api/save-im  { data: base64, mimeType, suburb, address, agency }
app.post('/api/save-im', requireAuth, (req, res) => {
  const { data, mimeType, suburb, address, agency } = req.body || {};
  if (!data || !mimeType) return res.status(400).json({ error: 'No file data' });
  const ext = mimeType === 'application/pdf' ? 'pdf'
    : mimeType === 'image/png'  ? 'png'
    : mimeType === 'image/webp' ? 'webp'
    : 'jpg';
  const label = [
    sanitizeFilename(suburb),
    sanitizeFilename(address),
    agency ? '- ' + sanitizeFilename(agency) : ''
  ].filter(Boolean).join(', ').replace(/,\s*$/, '');
  const filename = (label || 'IM-' + Date.now()) + '.' + ext;
  const filepath = path.join(IM_DIR, filename);
  fs.writeFileSync(filepath, Buffer.from(data, 'base64'));
  res.json({ success: true, filename });
});

// List saved IMs: GET /api/ims
app.get('/api/ims', requireAuth, (req, res) => {
  const files = fs.readdirSync(IM_DIR)
    .filter(f => /\.(pdf|png|jpg|jpeg|webp)$/i.test(f))
    .map(f => {
      const stat = fs.statSync(path.join(IM_DIR, f));
      return { filename: f, size: stat.size, saved: stat.mtime.toISOString() };
    })
    .sort((a, b) => b.saved.localeCompare(a.saved));
  res.json(files);
});

// Download/view a saved IM: GET /api/ims/:filename
app.get('/api/ims/:filename', requireAuth, (req, res) => {
  const filepath = path.join(IM_DIR, path.basename(req.params.filename));
  if (!fs.existsSync(filepath)) return res.status(404).json({ error: 'Not found' });
  res.sendFile(filepath);
});

// Delete a saved IM: DELETE /api/ims/:filename
app.delete('/api/ims/:filename', requireAuth, (req, res) => {
  const filepath = path.join(IM_DIR, path.basename(req.params.filename));
  if (fs.existsSync(filepath)) fs.unlinkSync(filepath);
  res.json({ success: true });
});

// ── Portfolio Extraction ──────────────────────────────────────────────────────

const PORTFOLIO_PROMPT = `You are a commercial real estate analyst processing a Burgess Rawson / CBRE investment portfolio catalogue.

Extract ONLY the NSW (New South Wales) properties from this PDF and return ONLY a valid JSON array — no prose, no markdown fences, no commentary. Skip any properties in VIC, QLD, SA, WA, TAS, ACT or NT.

Each element represents one NSW property:
[
  {
    "tenant": "tenant or property name",
    "address": "full street address",
    "suburb": "suburb name",
    "state": "NSW",
    "region": "assign based on suburb — one of exactly: CBD/City | Eastern Suburbs | Inner West | North Shore | Northern Beaches | Western Sydney | Hills District | Southern Sydney | South West Sydney | Regional NSW",
    "asset_class": "one of: Supermarket | Convenience Retail | Service Station | Fast Food/QSR | Healthcare | Childcare | Fitness | Pub/Hotel | Office | Industrial | Retail | Commercial | Other",
    "net_rent": null or integer (annual net income in dollars, e.g. 250000),
    "price_guide": null or integer (price guide if stated),
    "yield_percent": null or number (yield as a percentage e.g. 5.5),
    "wale": null or number (weighted average lease expiry in years),
    "land_area": null or integer (land area in square metres),
    "floor_area": null or integer (building area in square metres),
    "auction_date": "YYYY-MM-DD" or null,
    "auction_location": "Sydney",
    "agent1": "agent name" or null,
    "firm1": "agency name" or null,
    "agent2": null or "second agent name",
    "firm2": null or "second firm name",
    "portfolio": "portfolio name e.g. CBRE Portfolio #185",
    "notes": "key lease details, tenant info, highlights — max 200 characters"
  }
]

NSW properties only — exclude all other states. Return ONLY the JSON array.`;

const AUCTION_RESULTS_PROMPT = `You are a commercial real estate analyst processing auction results (e.g. an AuctionWORKS results page, agency results sheet, or similar).

Extract every property result from this document and return ONLY a valid JSON object — no prose, no markdown fences, no commentary.

{
  "auction_date": "YYYY-MM-DD" or null (the auction session date, e.g. "23 Jun 2026" -> "2026-06-23"),
  "venue": "auction venue/session name" or null,
  "results": [
    {
      "suburb": "suburb name in normal case, e.g. 'South Hurstville' (source often shows it in ALL CAPS)",
      "address": "street address only, e.g. '190 Woniora Road' (do NOT repeat the suburb)",
      "outcome": "one of exactly: Sold Under Hammer | Sold Prior | Sold After | Passed In | Withdrawn",
      "price": null or integer (sale price in whole dollars, e.g. 'AU $2,670,000.00' -> 2670000; null if no price shown),
      "asset_class": "as shown, e.g. Commercial | Retail | Industrial" or null,
      "agency": "selling agency e.g. CBRE" or null,
      "auctioneer": "auctioneer name" or null
    }
  ]
}

Include every property, even ones without a price. Return ONLY the JSON object.`;

app.post('/api/extract-auction-results', requireAuth, async (req, res) => {
  if (!anthropic) return res.status(503).json({ error: 'AI not configured. Set ANTHROPIC_API_KEY in Railway.' });
  const { filename, mimeType, data } = req.body;
  if (!data || mimeType !== 'application/pdf') return res.status(400).json({ error: 'PDF required.' });
  try {
    const message = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 4000,
      messages: [{
        role: 'user',
        content: [
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } },
          { type: 'text', text: AUCTION_RESULTS_PROMPT }
        ]
      }]
    });
    const text = (message.content[0]?.text || '').trim();
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('Claude did not return JSON. Response: ' + text.slice(0, 200));
    const parsed = JSON.parse(jsonMatch[0]);
    if (!Array.isArray(parsed.results)) throw new Error('Expected a results array.');
    res.json({ success: true, count: parsed.results.length, ...parsed, filename });
  } catch (err) {
    console.error('Auction results extraction error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/extract-portfolio', requireAuth, async (req, res) => {
  if (!anthropic) return res.status(503).json({ error: 'AI not configured. Set ANTHROPIC_API_KEY in Railway.' });
  const { filename, mimeType, data } = req.body;
  if (!data || mimeType !== 'application/pdf') return res.status(400).json({ error: 'PDF required.' });
  try {
    const message = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 8000,
      messages: [{
        role: 'user',
        content: [
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } },
          { type: 'text', text: PORTFOLIO_PROMPT }
        ]
      }]
    });
    const text = (message.content[0]?.text || '').trim();
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) throw new Error('Claude did not return a JSON array. Response: ' + text.slice(0, 200));
    const listings = JSON.parse(jsonMatch[0]);
    if (!Array.isArray(listings)) throw new Error('Expected an array of properties.');
    // Strip city qualifiers in parentheses from suburb names e.g. "Darlington (Sydney)" → "Darlington"
    listings.forEach(l => {
      if (l.suburb) l.suburb = l.suburb.replace(/\s*\([^)]*\)\s*$/, '').trim();
    });
    res.json({ success: true, count: listings.length, listings, filename });
  } catch (err) {
    console.error('Portfolio extraction error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Get all portfolio listings
app.get('/api/portfolio', requireAuth, (req, res) => {
  // Two trackers share this table: CBRE (fed by PDF) and Stonebridge (scraped).
  // Legacy rows predate the column, so a null source means CBRE.
  const src = req.query.source;
  const rows = src
    ? db.prepare(`SELECT * FROM portfolio_listings WHERE COALESCE(source,'CBRE') = ?
                  ORDER BY auction_date ASC, state ASC, suburb ASC`).all(src)
    : db.prepare('SELECT * FROM portfolio_listings ORDER BY auction_date ASC, state ASC, suburb ASC').all();
  res.json(rows);
});

// Bulk insert extracted listings
app.post('/api/portfolio/bulk', requireAuth, (req, res) => {
  const { listings } = req.body || {};
  if (!Array.isArray(listings) || !listings.length) return res.status(400).json({ error: 'No listings provided.' });
  const ins = db.prepare(`
    INSERT INTO portfolio_listings (id, portfolio, tenant, address, suburb, state, region, asset_class,
      net_rent, price_guide, yield_percent, wale, land_area, floor_area, auction_date,
      auction_location, agent1, firm1, agent2, firm2, notes, source, first_seen_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
  `);
  const insertAll = db.transaction((rows) => {
    rows.forEach(l => {
      ins.run(uuidv4(), l.portfolio || null, l.tenant || null,
        l.address || null, l.suburb || null, l.state || 'NSW', l.region || null, l.asset_class || null,
        l.net_rent || null, l.price_guide || null, l.yield_percent || null,
        l.wale || null, l.land_area || null, l.floor_area || null,
        l.auction_date || null, l.auction_location || null,
        l.agent1 || null, l.firm1 || null, l.agent2 || null, l.firm2 || null,
        l.notes || null, l.source || 'CBRE');
    });
  });
  insertAll(listings);
  res.json({ success: true, inserted: listings.length });
  // Backup immediately — don't lose freshly uploaded portfolio data on next redeploy
  backupDb().catch(e => console.error('[db-backup] Post-upload backup failed:', e.message));
});

// Update portfolio listing status / result / region
app.put('/api/portfolio/:id', requireAuth, (req, res) => {
  const { status, result_price, notes, region, tracking_id } = req.body || {};
  const fields = ['status=?', 'result_price=?', 'notes=?', "updated_at=datetime('now')"];
  const vals   = [status || 'Active', result_price ?? null, notes ?? null];
  if (region !== undefined)     { fields.push('region=?');     vals.push(region); }
  if (tracking_id !== undefined){ fields.push('tracking_id=?'); vals.push(tracking_id); }
  vals.push(req.params.id);
  db.prepare(`UPDATE portfolio_listings SET ${fields.join(',')} WHERE id=?`).run(...vals);
  res.json(db.prepare('SELECT * FROM portfolio_listings WHERE id = ?').get(req.params.id));
});

// Delete one portfolio listing
app.delete('/api/portfolio/:id', requireAuth, (req, res) => {
  // A scraped listing must stay deleted: the next scan would otherwise re-insert
  // it under a fresh id, so suppress its stable key as well as the row id.
  const row = db.prepare('SELECT listing_key FROM portfolio_listings WHERE id = ?').get(req.params.id);
  db.prepare('DELETE FROM portfolio_listings WHERE id = ?').run(req.params.id);
  db.prepare("INSERT OR REPLACE INTO deletions (id, table_name) VALUES (?, 'portfolio_listings')").run(req.params.id);
  if (row && row.listing_key)
    db.prepare("INSERT OR REPLACE INTO deletions (id, table_name) VALUES (?, 'portfolio_listing_key')").run(row.listing_key);
  backupDb().catch(() => {});
  res.json({ ok: true });
});

// Clear all portfolio listings
app.delete('/api/portfolio', requireAuth, (req, res) => {
  // Record every id so the boot-time snapshot merge can't resurrect them
  const ids = db.prepare('SELECT id, listing_key FROM portfolio_listings').all();
  const rec = db.prepare("INSERT OR REPLACE INTO deletions (id, table_name) VALUES (?, 'portfolio_listings')");
  const recKey = db.prepare("INSERT OR REPLACE INTO deletions (id, table_name) VALUES (?, 'portfolio_listing_key')");
  db.transaction(() => {
    for (const { id, listing_key } of ids) { rec.run(id); if (listing_key) recKey.run(listing_key); }
    db.prepare('DELETE FROM portfolio_listings').run();
  })();
  backupDb().catch(() => {});
  res.json({ ok: true });
});

// ── Data uniformity: firms, zoning, heights ───────────────────────────────────
// NSW Standard Instrument zones (plus common SEPP/legacy codes still in use)
const NSW_ZONES = {
  RU1:'Primary Production', RU2:'Rural Landscape', RU3:'Forestry', RU4:'Primary Production Small Lots',
  RU5:'Village', RU6:'Transition',
  R1:'General Residential', R2:'Low Density Residential', R3:'Medium Density Residential',
  R4:'High Density Residential', R5:'Large Lot Residential',
  E1:'Local Centre', E2:'Commercial Centre', E3:'Productivity Support', E4:'General Industrial', E5:'Heavy Industrial',
  MU1:'Mixed Use', W1:'Natural Waterways', W2:'Recreational Waterways', W3:'Working Waterways', W4:'Working Waterfront',
  SP1:'Special Activities', SP2:'Infrastructure', SP3:'Tourist', SP4:'Enterprise', SP5:'Metropolitan Centre',
  RE1:'Public Recreation', RE2:'Private Recreation',
  C1:'National Parks and Nature Reserves', C2:'Environmental Conservation', C3:'Environmental Management', C4:'Environmental Living',
  // Legacy (pre-Dec 2022) business/industrial zones — kept for historical sales
  B1:'Neighbourhood Centre', B2:'Local Centre', B3:'Commercial Core', B4:'Mixed Use',
  B5:'Business Development', B6:'Enterprise Corridor', B7:'Business Park', B8:'Metropolitan Centre',
  IN1:'General Industrial', IN2:'Light Industrial',
  ENZ:'Environment and Recreation', UD:'Urban Development', AGB:'Agribusiness',
};
// "MU1 Mixed Use" / "MU1" / "e1 - local centre" -> "MU1 - Mixed Use". Multi-zone values pass through.
function normZoning(v) {
  if (!v) return v;
  const s = String(v).trim();
  if (/[\/&,+]/.test(s)) return s; // multi-zone e.g. "R4/R2" — leave as entered
  const m = s.match(/^([A-Za-z]{1,3}\d?)\b/);
  if (!m) return s;
  const code = m[1].toUpperCase();
  return NSW_ZONES[code] ? `${code} - ${NSW_ZONES[code]}` : s;
}
// "11.5", "11.5m", "11.5 metres", "11.5 M" -> "11.5 m"
function normHeight(v) {
  if (!v) return v;
  const m = String(v).match(/(\d+(?:\.\d+)?)/);
  if (!m) return String(v).trim();
  const n = parseFloat(m[1]);
  return (Number.isInteger(n) ? String(n) : String(n)) + ' m';
}
// Uniform firm names: consistent brand spellings, no " - "/", " separators
const FIRM_CANON = [
  [/^(1st|first)\s*city\b.*/i, '1st City'],
  [/^colliers international.*/i, 'Colliers'], [/^colliers$/i, 'Colliers'],
  [/^cbre\b.*(off.?market)?.*/i, 'CBRE'],
  [/^jll\b.*/i, 'JLL'],
  [/^rwc\b[\s-]*(.*)/i, (m) => ('Ray White Commercial ' + m[1].replace(/^[-,\s]+/, '')).trim()],
  [/^ray white commercial[\s,-]*(.*)/i, (m) => ('Ray White Commercial ' + m[1].replace(/^[-,\s]+/, '')).trim()],
  [/^ray white[\s,-]*(.*)/i, (m) => ('Ray White ' + m[1].replace(/^[-,\s]+/, '')).trim()],
  [/^bresic\s?whitney[\s,-]*(.*)/i, (m) => ('BresicWhitney ' + m[1].replace(/^[-,\s]+/, '')).trim()],
  [/^knight frank[\s,-]*(.*)/i, (m) => ('Knight Frank ' + m[1].replace(/^[-,\s]+/, '')).trim()],
  [/^savills[\s,-]*(.*)/i, (m) => ('Savills ' + m[1].replace(/^[-,\s]+/, '')).trim()],
  [/^cushman\s*&?\s*wakefield.*/i, 'Cushman & Wakefield'],
  [/^i\.?b\.? property$/i, 'IB Property'],
];
function normFirm(v) {
  if (!v) return v;
  let s = String(v).replace(/\s*-\s*/g, ' ').replace(/\s*,\s*/g, ' ').replace(/\s+/g, ' ').trim();
  for (const [re, out] of FIRM_CANON) {
    const m = String(v).match(re);
    if (m) { s = typeof out === 'function' ? out(m) : out; break; }
  }
  return s.replace(/\s+/g, ' ').trim();
}
// Does this look like a firm rather than a person? (used to repair agent fields)
const FIRM_WORDS = /\b(real estate|realty|property|properties|commercial|group|partners|international|agency|capital|cbre|jll|rwc|colliers|savills|knight frank|ray white|mcgrath|raine|horne|century 21|sotheby|stonebridge|burgess|rawson|htl|ppdre|mercer|metro|oxford|stanton|hillier|strathfield|tgc|richardson|wrench|laing|simmons|bradfield|diamondz|trg\b|sweetnams|harris tripp|1st city|the agency|no agent|off.?market|adam charles|cushman|highland|ng farah|john hill|olsen romano|taylor nicholas|estate agents|costi cohen)\b|bresic/i;
function looksLikeFirm(v) { return !!v && FIRM_WORDS.test(String(v)); }
// Applied to every incoming sale/campaign write so new entries stay uniform
function normaliseParties(body) {
  if (!body || typeof body !== 'object') return body;
  if (looksLikeFirm(body.agent1)) {
    if (!body.firm1) { body.firm1 = body.agent1; body.agent1 = null; }
    else if (normFirm(body.agent1) === normFirm(body.firm1)) body.agent1 = null;
  }
  if (looksLikeFirm(body.agent2)) {
    if (!body.firm2) { body.firm2 = body.agent2; body.agent2 = null; }
    else if (normFirm(body.agent2) === normFirm(body.firm2)) body.agent2 = null;
  }
  if (body.firm1) body.firm1 = normFirm(body.firm1);
  if (body.firm2) body.firm2 = normFirm(body.firm2);
  if (body.zoning) body.zoning = normZoning(body.zoning);
  if (body.height_limit) body.height_limit = normHeight(body.height_limit);
  // Yield: numeric, or 'VP' (vacant possession)
  if (typeof body.yield_percent === 'string') {
    const s = body.yield_percent.trim();
    if (/^v\.?p\.?$/i.test(s)) body.yield_percent = 'VP';
    else body.yield_percent = parseFloat(s) || null;
  }
  if (body.zoning2) body.zoning2 = normZoning(body.zoning2);
  // Auto-calculate net yield when derivable and not supplied
  if (body.yield_percent == null && body.price > 0 && body.net_rent > 0) {
    body.yield_percent = Math.round(body.net_rent / body.price * 10000) / 100;
  }
  // Gross income <-> gross yield: whichever is supplied calculates the other
  const basis = body.price > 0 ? body.price : (body.price_guide > 0 ? body.price_guide : null);
  if (body.gross_yield == null && basis && body.gross_rent > 0) {
    body.gross_yield = Math.round(body.gross_rent / basis * 10000) / 100;
  } else if (body.gross_rent == null && basis && body.gross_yield > 0) {
    body.gross_rent = Math.round(basis * body.gross_yield / 100);
  }
  body.tenure = deriveTenure(body);
  return body;
}

// Tenanted or sold with vacant possession.
// Income in the record settles it: you cannot have rent and no tenant. Absent
// income, a yield of VP says vacant possession. Otherwise keep what was chosen
// by hand, and leave it blank rather than guessing from silence — a record with
// no income captured yet is not evidence that the property was empty.
const TENANTED = 'Tenanted';
const VACANT   = 'Vacant Possession';
function deriveTenure(r) {
  if (!r) return null;
  const income = (r.net_rent > 0) || (r.gross_rent > 0);
  if (income) return TENANTED;                                  // income wins, always
  if (String(r.yield_percent || '').toUpperCase() === 'VP') return VACANT;
  const chosen = String(r.tenure || '').trim().toLowerCase();
  if (chosen.startsWith('ten')) return TENANTED;
  if (chosen.startsWith('vac') || chosen === 'vp') return VACANT;
  return null;
}

// ── Tracking duplicate detection ──────────────────────────────────────────────
// Same street number + street name, and suburbs that don't conflict = duplicate.
function trackNorm(s) {
  return String(s || '').toLowerCase().replace(/[.,]/g, ' ').replace(/\bnsw\b/g, '')
    .replace(/\b2\d{3}\b/g, '').replace(/\s+/g, ' ').trim();
}
function trackDupKey(r) {
  const a = trackNorm(r.address);
  const m = a.match(/(?:\d+[a-z]?(?:\s*-\s*\d+[a-z]?)?\s*\/\s*)?(\d+[a-z]?)/);
  const num = m ? m[1] : a; // no street number -> fall back to full address
  const street = a.replace(/^(?:lot\s+\d+\s*,?\s*)?(?:\d+[a-z]?(?:\s*-\s*\d+[a-z]?)?\s*\/\s*)?\d+[a-z]?(?:\s*-\s*\d+[a-z]?)?\s*/, '').split(' ')[0] || '';
  return num + '|' + street;
}
function suburbsCompatible(a, b) {
  const sa = trackNorm(a.suburb), sb = trackNorm(b.suburb);
  if (!sa || !sb) return true;
  return sa === sb || trackNorm(a.address).includes(sb) || trackNorm(b.address).includes(sa);
}
const TRACK_STATUS_PRIORITY = {
  'Converted to Sale': 5, 'Exchanged - Awaiting Settlement': 4,
  'Under Offer': 3, 'Active Campaign': 2, 'Withdrawn': 1,
};
function trackRowScore(r) {
  const filled = ['price_guide','net_rent','estimated_yield','wale','land_area','floor_area',
    'vendor','purchaser','agent1','firm1','campaign_close_date','exchange_date','notes','source_url']
    .filter(k => r[k] !== null && r[k] !== undefined && r[k] !== '').length;
  return (TRACK_STATUS_PRIORITY[r.status] || 0) * 100 + filled;
}
// Remove duplicate campaigns, keeping the most advanced/complete row per property.
// Deleted ids are recorded in deletions so snapshot merges can't resurrect them.
function dedupeTracking() {
  const rows = db.prepare('SELECT * FROM tracking').all();
  const groups = new Map();
  for (const r of rows) {
    const key = trackDupKey(r);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const toDelete = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // Sub-partition: only rows with non-conflicting suburbs are true duplicates
    const buckets = [];
    for (const r of group) {
      const b = buckets.find(bk => bk.every(x => suburbsCompatible(x, r)));
      if (b) b.push(r); else buckets.push([r]);
    }
    for (const bucket of buckets) {
      if (bucket.length < 2) continue;
      bucket.sort((a, b) => trackRowScore(b) - trackRowScore(a) ||
        String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
      toDelete.push(...bucket.slice(1).map(r => r.id));
    }
  }
  if (toDelete.length) {
    const del = db.prepare('DELETE FROM tracking WHERE id = ?');
    const rec = db.prepare("INSERT OR REPLACE INTO deletions (id, table_name) VALUES (?, 'tracking')");
    db.transaction(() => { for (const id of toDelete) { del.run(id); rec.run(id); } })();
    console.log(`[dedupe] Removed ${toDelete.length} duplicate campaign(s)`);
  }
  return toDelete.length;
}

app.post('/api/tracking/dedupe', requireAuth, (req, res) => {
  const removed = dedupeTracking();
  if (removed) backupDb().catch(() => {});
  res.json({ ok: true, removed });
});

// Convert portfolio listing → tracking campaign

// ══════════════════════════════════════════════════════════════════════════
// STONEBRIDGE PORTFOLIO — same tracker as CBRE, but the source is the web.
// Scanned on demand and once a month; new listings raise a red bell in the UI
// until the user reviews them.
// ══════════════════════════════════════════════════════════════════════════
const stonebridge = require('./scrapers/stonebridge');
const SB = 'Stonebridge';

// Reuse the region the register already assigns to that suburb, rather than
// keeping a second hardcoded suburb→region map that could drift from the first.
function regionForSuburb(suburb) {
  if (!suburb) return null;
  const row = db.prepare(`
    SELECT region, COUNT(*) c FROM sales
    WHERE LOWER(TRIM(suburb)) = LOWER(TRIM(?)) AND region IS NOT NULL AND region <> ''
    GROUP BY region ORDER BY c DESC LIMIT 1`).get(suburb);
  return row ? row.region : null;
}

const sbUpsert = db.transaction((listings, scanId) => {
  const findByKey = db.prepare(
    "SELECT * FROM portfolio_listings WHERE source=? AND listing_key=?");
  const ins = db.prepare(`
    INSERT INTO portfolio_listings (id, source, portfolio, campaign, tenant, address, suburb,
      state, region, asset_class, net_rent, price_guide, yield_percent, wale, land_area,
      floor_area, auction_date, auction_location, agent1, firm1, agent2, firm2, notes,
      source_url, listing_key, status, is_new, first_seen_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'Active',1,datetime('now'))
  `);
  // Refresh detail on a listing we already track, but never overwrite the
  // user's own status/result or clobber a known value with a fresh null.
  const upd = db.prepare(`
    UPDATE portfolio_listings SET
      tenant=COALESCE(?,tenant), address=COALESCE(?,address), suburb=COALESCE(?,suburb),
      asset_class=COALESCE(?,asset_class), net_rent=COALESCE(?,net_rent),
      price_guide=COALESCE(?,price_guide), yield_percent=COALESCE(?,yield_percent),
      wale=COALESCE(?,wale), land_area=COALESCE(?,land_area), floor_area=COALESCE(?,floor_area),
      auction_date=COALESCE(?,auction_date), auction_location=COALESCE(?,auction_location),
      campaign=COALESCE(?,campaign), agent1=COALESCE(?,agent1), agent2=COALESCE(?,agent2),
      source_url=COALESCE(?,source_url), notes=COALESCE(?,notes),
      updated_at=datetime('now')
    WHERE id=?`);
  // A listing the user already deleted must not come back on the next scan.
  // Matched on the stable listing key, because the resurrected row would
  // otherwise carry a brand new id that no deletion record mentions.
  const deletedKeys = new Set(db.prepare(
    "SELECT id FROM deletions WHERE table_name='portfolio_listing_key'").all().map(r => r.id));

  let added = 0, updated = 0;
  const newOnes = [];
  for (const l of listings) {
    if (deletedKeys.has(l.listing_key)) continue;   // user removed it — stay removed
    const existing = findByKey.get(SB, l.listing_key);
    if (existing) {
      upd.run(l.tenant, l.address, l.suburb, l.asset_class, l.net_rent, l.price_guide,
        l.yield_percent, l.wale, l.land_area, l.floor_area, l.auction_date,
        l.auction_location, l.campaign, l.agent1, l.agent2, l.source_url, l.notes,
        existing.id);
      updated++;
    } else {
      const id = uuidv4();
      ins.run(id, SB, l.campaign || 'Stonebridge National Portfolio', l.campaign || null,
        l.tenant, l.address, l.suburb, l.state || 'NSW', regionForSuburb(l.suburb),
        l.asset_class, l.net_rent, l.price_guide, l.yield_percent, l.wale, l.land_area,
        l.floor_area, l.auction_date, l.auction_location, l.agent1, SB, l.agent2, SB,
        l.notes, l.source_url, l.listing_key);
      added++;
      newOnes.push({ id, address: l.address, suburb: l.suburb, tenant: l.tenant });
    }
  }
  db.prepare('UPDATE portfolio_scans SET added=?, updated=? WHERE id=?').run(added, updated, scanId);
  return { added, updated, newOnes };
});

// One scan. `trigger` records whether it was the schedule or the user.
async function runStonebridgeScan(trigger) {
  const scanId = uuidv4();
  db.prepare(`INSERT INTO portfolio_scans (id, source, status, trigger) VALUES (?,?,?,?)`)
    .run(scanId, SB, 'running', trigger);
  const finish = (status, patch = {}) => {
    db.prepare(`UPDATE portfolio_scans SET status=?, found=?, error=?, detail=?,
                finished_at=datetime('now') WHERE id=?`)
      .run(status, patch.found || 0, patch.error || null, patch.detail || null, scanId);
  };

  if (!anthropic) {
    const error = 'AI not configured — set ANTHROPIC_API_KEY in Railway. The scan reads Stonebridge pages with Claude.';
    finish('failed', { error });
    return { ok: false, error, scanId };
  }

  try {
    const { listings, pagesFetched, failures, truncated } =
      await stonebridge.scrape(anthropic, { log: m => console.log('[stonebridge]', m) });
    const { added, updated, newOnes } = sbUpsert(listings, scanId);
    finish('ok', {
      found: listings.length,
      detail: `${pagesFetched} pages read, ${failures.length} fetch failures` +
              (truncated ? ' — stopped at the time limit, so this scan may be partial' : ''),
    });
    console.log(`[stonebridge] scan ${trigger}: ${listings.length} NSW listings — ${added} new, ${updated} updated`);
    if (added) backupDb().catch(() => {});
    return { ok: true, found: listings.length, added, updated, newOnes, pagesFetched, scanId };
  } catch (e) {
    console.error('[stonebridge] scan failed:', e.message);
    finish('failed', { error: e.message });
    return { ok: false, error: e.message, unreachable: !!e.unreachable, scanId };
  }
}

// Run a scan now (the "Scan Web Now" button).
app.post('/api/portfolio/stonebridge/scan', requireAuth, async (req, res) => {
  const r = await runStonebridgeScan('manual');
  res.status(r.ok ? 200 : 502).json(r);
});

// Bell state: how many unreviewed new listings, plus when we last looked.
app.get('/api/portfolio/stonebridge/status', requireAuth, (req, res) => {
  const newCount = db.prepare(
    "SELECT COUNT(*) c FROM portfolio_listings WHERE source=? AND is_new=1").get(SB).c;
  const total = db.prepare(
    "SELECT COUNT(*) c FROM portfolio_listings WHERE source=?").get(SB).c;
  const tracked = db.prepare(
    "SELECT COUNT(*) c FROM tracking WHERE firm1=? OR firm2=?").get(SB, SB).c;
  const last = db.prepare(
    "SELECT * FROM portfolio_scans WHERE source=? AND status='ok' ORDER BY started_at DESC LIMIT 1").get(SB);
  const lastAttempt = db.prepare(
    "SELECT * FROM portfolio_scans WHERE source=? ORDER BY started_at DESC LIMIT 1").get(SB);
  res.json({ newCount, total, tracked, lastScan: last || null, lastAttempt: lastAttempt || null,
             nextDueAt: nextStonebridgeScanDue() });
});

// The user has looked at the new listings — clear the bell.
app.post('/api/portfolio/stonebridge/acknowledge', requireAuth, (req, res) => {
  const { id } = req.body || {};
  const n = id
    ? db.prepare('UPDATE portfolio_listings SET is_new=0 WHERE id=? AND source=?').run(id, SB).changes
    : db.prepare('UPDATE portfolio_listings SET is_new=0 WHERE source=? AND is_new=1').run(SB).changes;
  res.json({ ok: true, cleared: n });
});

// Scan history, so the user can see the monthly job is actually running.
app.get('/api/portfolio/stonebridge/scans', requireAuth, (req, res) => {
  res.json(db.prepare(
    'SELECT * FROM portfolio_scans WHERE source=? ORDER BY started_at DESC LIMIT 24').all(SB));
});

// ── Monthly schedule ──────────────────────────────────────────────────────
// Railway restarts often, so "once a month" is derived from the last
// successful scan recorded in the DB, not from an in-process timer. The
// interval below is only how often we CHECK whether a month has elapsed.
const SB_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

const sqliteUtc = (t) => (t ? new Date(String(t).replace(' ', 'T') + 'Z').getTime() : NaN);

function lastStonebridgeScanAt() {
  const row = db.prepare(
    "SELECT started_at FROM portfolio_scans WHERE source=? AND status='ok' ORDER BY started_at DESC LIMIT 1").get(SB);
  const t = row ? sqliteUtc(row.started_at) : NaN;
  return Number.isFinite(t) ? t : null;
}
function nextStonebridgeScanDue() {
  const last = lastStonebridgeScanAt();
  return new Date((last || Date.now()) + SB_PERIOD_MS).toISOString();
}

async function stonebridgeScheduleTick() {
  try {
    const last = lastStonebridgeScanAt();
    if (last && Date.now() - last < SB_PERIOD_MS) return;
    // Don't hammer a broken source: back off if the last attempt failed recently.
    const fail = db.prepare(
      "SELECT started_at FROM portfolio_scans WHERE source=? AND status='failed' ORDER BY started_at DESC LIMIT 1").get(SB);
    const failedAt = fail ? sqliteUtc(fail.started_at) : NaN;
    if (Number.isFinite(failedAt) && Date.now() - failedAt < 24 * 60 * 60 * 1000) return;
    console.log('[stonebridge] monthly scan due — running');
    await runStonebridgeScan(last ? 'monthly' : 'first-run');
  } catch (e) {
    console.error('[stonebridge] schedule tick error:', e.message);
  }
}

// Check 2 minutes after boot, then every 6 hours. A container that sleeps
// through the due date picks the scan up on its next start.
const sbTick = () => { stonebridgeScheduleTick().catch(e => console.error('[stonebridge] tick failed:', e.message)); };
setTimeout(sbTick, 2 * 60 * 1000);
setInterval(sbTick, 6 * 60 * 60 * 1000);

app.post('/api/portfolio/:id/track', requireAuth, (req, res) => {
  const listing = db.prepare('SELECT * FROM portfolio_listings WHERE id = ?').get(req.params.id);
  if (!listing) return res.status(404).json({ error: 'Not found' });
  const body = req.body;

  // Already tracked? Link to the existing campaign instead of creating a duplicate
  const probe = { address: body.address || listing.address, suburb: body.suburb || listing.suburb };
  const existing = db.prepare("SELECT * FROM tracking WHERE status != 'Converted to Sale'").all()
    .find(t => trackDupKey(t) === trackDupKey(probe) && suburbsCompatible(t, probe));
  if (existing) {
    db.prepare(`UPDATE portfolio_listings SET status='Tracking', tracking_id=?, updated_at=datetime('now') WHERE id=?`)
      .run(existing.id, req.params.id);
    const removed = retireScrapedListing(listing);
    return res.json({ tracking: existing, duplicate: true, removed });
  }

  const trackId = uuidv4();
  db.prepare(`
    INSERT INTO tracking (id, address, suburb, region, asset_class, process, status,
      price_guide, net_rent, estimated_yield, wale, land_area, floor_area,
      agent1, firm1, agent2, firm2, campaign_close_date, year, notes)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(trackId,
    body.address || listing.address, body.suburb || listing.suburb,
    body.region || listing.region || null, body.asset_class || listing.asset_class,
    body.process || (/expression|eoi/i.test(listing.auction_location || '') ? 'EOI' : 'Auction'),
    body.status || 'Active Campaign',
    body.price_guide || listing.price_guide || null,
    body.net_rent || listing.net_rent || null,
    body.estimated_yield || listing.yield_percent || null,
    body.wale || listing.wale || null,
    body.land_area || listing.land_area || null,
    body.floor_area || listing.floor_area || null,
    body.agent1 || listing.agent1 || null, body.firm1 || listing.firm1 || null,
    body.agent2 || listing.agent2 || null, body.firm2 || listing.firm2 || null,
    listing.auction_date || null,
    listing.auction_date ? new Date(listing.auction_date).getFullYear() : new Date().getFullYear(),
    body.notes || [listing.tenant, listing.portfolio, listing.notes].filter(Boolean).join(' | ') || null
  );
  db.prepare(`UPDATE portfolio_listings SET status='Tracking', tracking_id=?, updated_at=datetime('now') WHERE id=?`)
    .run(trackId, req.params.id);
  const removed = retireScrapedListing(listing);
  backupDb().catch(() => {});
  res.json({ tracking: db.prepare('SELECT * FROM tracking WHERE id = ?').get(trackId), removed });
});

// A web-sourced listing that has been moved into Campaigns leaves the tracker —
// the campaign is now where it lives, and the tracker is for opportunities not
// yet picked up. Its stable key is suppressed too, or the monthly scan would
// find it on the site next month and put it straight back.
// CBRE listings are untouched: that tracker keeps them with a 'Tracking' status.
function retireScrapedListing(listing) {
  if (!listing || listing.source !== 'Stonebridge') return false;
  db.transaction(() => {
    db.prepare('DELETE FROM portfolio_listings WHERE id = ?').run(listing.id);
    db.prepare("INSERT OR REPLACE INTO deletions (id, table_name) VALUES (?, 'portfolio_listings')")
      .run(listing.id);
    if (listing.listing_key)
      db.prepare("INSERT OR REPLACE INTO deletions (id, table_name) VALUES (?, 'portfolio_listing_key')")
        .run(listing.listing_key);
  })();
  return true;
}

// ══════════════════════════════════════════════════════════════════════════
// THE ANALYST PIPELINE
//   discover (daily) → triage → watch → chase the result (daily) → you confirm
// Every run is logged to agent_runs so the pipeline can be audited, not trusted.
// ══════════════════════════════════════════════════════════════════════════
const { WATCH, triage, parsePriceGuide } = require('./scrapers/triage');
const { chaseOne } = require('./scrapers/chaser');

function startRun(job, trigger) {
  const id = uuidv4();
  db.prepare('INSERT INTO agent_runs (id, job, status, trigger) VALUES (?,?,?,?)')
    .run(id, job, 'running', trigger);
  return id;
}
function finishRun(id, status, patch = {}) {
  db.prepare(`UPDATE agent_runs SET status=?, found=?, watched=?, queued=?, dismissed=?,
              results_found=?, error=?, detail=?, finished_at=datetime('now') WHERE id=?`)
    .run(status, patch.found || 0, patch.watched || 0, patch.queued || 0, patch.dismissed || 0,
         patch.results_found || 0, patch.error || null, patch.detail || null, id);
}

// A listing already on the book, or already being watched, is not a discovery.
function alreadyKnown(l) {
  const probe = { address: l.address, suburb: l.suburb };
  const key = trackDupKey(probe);
  if (!key) return false;
  const inTracking = db.prepare("SELECT id, address, suburb FROM tracking WHERE status != 'Converted to Sale'")
    .all().some(t => trackDupKey(t) === key && suburbsCompatible(t, probe));
  if (inTracking) return true;
  return db.prepare('SELECT id, address, suburb FROM sales').all()
    .some(s => trackDupKey(s) === key && suburbsCompatible(s, probe));
}

// Turn a watched listing straight into a campaign — this is the step that
// removes the analyst from the loop.
function trackDiscovery(l, triaged) {
  const id = uuidv4();
  db.prepare(`
    INSERT INTO tracking (id, address, suburb, region, asset_class, process, status,
      price_guide, net_rent, estimated_yield, wale, agent1, firm1, year, notes,
      source_url, listing_date, verification)
    VALUES (?,?,?,?,?,?,'Active Campaign',?,?,?,?,?,?,?,?,?,date('now'),'Unverified')
  `).run(id, l.address, l.suburb, l.region, l.asset_class,
    /eoi|expression/i.test(l.description || '') ? 'EOI' : 'Auction',
    triaged.price, l.net_rent || null, null, l.wale || null,
    l.agent || null, l.firm || null, new Date().getFullYear(),
    [l.description, `Found automatically — ${triaged.reason}`].filter(Boolean).join(' | '),
    l.source_url || null);
  return id;
}

// ── Job 1: discover and triage ───────────────────────────────────────────
async function runDiscovery(trigger) {
  const runId = startRun('discover', trigger);
  if (!anthropic || !process.env.SERPER_API_KEY) {
    const error = !anthropic
      ? 'ANTHROPIC_API_KEY not set'
      : 'SERPER_API_KEY not set — create a free key at serper.dev and add it in Railway';
    finishRun(runId, 'failed', { error });
    return { ok: false, error, runId };
  }
  try {
    const listings = await discoverListings();          // search + extract
    let watched = 0, queued = 0, dismissed = 0, skipped = 0;
    const insDisc = db.prepare(`INSERT INTO discoveries
      (id, address, suburb, region, asset_class, price_guide, price_guide_num, description,
       agent, firm, source, source_url, status, triage, triage_reason)
      VALUES (?,?,?,?,?,?,?,?,?,?,'auto-search',?,?,?,?)`);

    db.transaction(() => {
      for (const l of listings) {
        if (alreadyKnown(l)) { skipped++; continue; }
        const t = triage(l);
        const discId = uuidv4();
        insDisc.run(discId, l.address || null, l.suburb || null, l.region || null,
          l.asset_class || null, l.price_guide == null ? null : String(l.price_guide),
          t.price, l.description || null, l.agent || null, l.firm || null,
          l.source_url || null,
          t.decision === 'watch' ? 'approved' : t.decision === 'review' ? 'pending' : 'dismissed',
          t.decision, t.reason);
        if (t.decision === 'watch') {
          const trackId = trackDiscovery(l, t);
          db.prepare('UPDATE discoveries SET status=?, reviewed_at=datetime(?) WHERE id=?')
            .run('approved', 'now', discId);
          db.prepare('UPDATE tracking SET discovery_id=? WHERE id=?').run(discId, trackId);
          watched++;
        } else if (t.decision === 'review') queued++;
        else dismissed++;
      }
    })();

    finishRun(runId, 'ok', { found: listings.length, watched, queued, dismissed,
      detail: `${skipped} already known` });
    console.log(`[analyst] discover ${trigger}: ${listings.length} found — ${watched} watched, ${queued} queued, ${dismissed} out of scope, ${skipped} already known`);
    if (watched) backupDb().catch(() => {});
    return { ok: true, found: listings.length, watched, queued, dismissed, skipped, runId };
  } catch (e) {
    console.error('[analyst] discover failed:', e.message);
    finishRun(runId, 'failed', { error: e.message });
    return { ok: false, error: e.message, runId };
  }
}

// ── Job 2: chase results on campaigns that have closed ───────────────────
// Only campaigns past their close date that have no result yet. Backs off as
// attempts mount so a private off-market sale is not searched for forever.
const CHASE_MAX_ATTEMPTS = 8;

function campaignsAwaitingResult() {
  return db.prepare(`
    SELECT * FROM tracking
    WHERE status IN ('Active Campaign','Under Offer')
      AND COALESCE(verification,'Unverified') = 'Unverified'
      AND COALESCE(TRIM(campaign_close_date),'') <> ''
      AND date(campaign_close_date) < date('now')
      AND COALESCE(chase_attempts,0) < ?
      AND (last_chased_at IS NULL OR julianday('now') - julianday(last_chased_at) >= 3)
    ORDER BY campaign_close_date DESC
    LIMIT 15
  `).all(CHASE_MAX_ATTEMPTS);
}

async function runChase(trigger) {
  const runId = startRun('chase', trigger);
  if (!anthropic || !process.env.SERPER_API_KEY) {
    const error = !anthropic ? 'ANTHROPIC_API_KEY not set' : 'SERPER_API_KEY not set';
    finishRun(runId, 'failed', { error });
    return { ok: false, error, runId };
  }
  const due = campaignsAwaitingResult();
  if (!due.length) {
    finishRun(runId, 'ok', { detail: 'No campaigns past their close date are awaiting a result' });
    return { ok: true, checked: 0, results_found: 0, runId };
  }
  let found = 0;
  const hits = [];
  for (const c of due) {
    let r;
    try {
      r = await chaseOne(c, { anthropic, apiKey: process.env.SERPER_API_KEY,
                              log: m => console.log('[analyst:chase]', m) });
    } catch (e) {
      console.error(`[analyst:chase] ${c.address}: ${e.message}`);
      r = null;
    }
    const mark = db.prepare(`UPDATE tracking SET last_chased_at=datetime('now'),
                             chase_attempts=COALESCE(chase_attempts,0)+1 WHERE id=?`);
    if (r && r.sold && Number(r.price) > 0 && r.confidence !== 'low') {
      // REPORTED, never Verified: a person confirms before this counts as evidence.
      db.prepare(`UPDATE tracking SET sale_price=?, exchange_date=COALESCE(?,exchange_date),
                  purchaser=COALESCE(?,purchaser), status='Exchanged - Awaiting Settlement',
                  verification='Reported', result_source=?, result_found_at=datetime('now'),
                  last_chased_at=datetime('now'), chase_attempts=COALESCE(chase_attempts,0)+1,
                  updated_at=datetime('now') WHERE id=?`)
        .run(Math.round(Number(r.price)), r.sale_date || null, r.purchaser || null,
             [r.source_url, r.source_note].filter(Boolean).join(' — ') || 'source not stated', c.id);
      found++;
      hits.push({ id: c.id, address: c.address, price: Math.round(Number(r.price)), confidence: r.confidence });
      console.log(`[analyst:chase] ${c.address}: reported sold $${Math.round(Number(r.price)).toLocaleString()} (${r.confidence}) — awaiting your confirmation`);
    } else {
      mark.run(c.id);
    }
  }
  finishRun(runId, 'ok', { results_found: found,
    detail: `${due.length} campaigns checked, ${found} results found` });
  console.log(`[analyst] chase ${trigger}: ${due.length} checked, ${found} reported`);
  if (found) backupDb().catch(() => {});
  return { ok: true, checked: due.length, results_found: found, hits, runId };
}

// ── Endpoints ────────────────────────────────────────────────────────────
app.post('/api/analyst/discover', requireAuth, async (req, res) => {
  const r = await runDiscovery('manual');
  res.status(r.ok ? 200 : 502).json(r);
});
app.post('/api/analyst/chase', requireAuth, async (req, res) => {
  const r = await runChase('manual');
  res.status(r.ok ? 200 : 502).json(r);
});

// Everything waiting on a person: results to confirm, and campaigns that closed
// with nothing found — the ones that need a phone call.
app.get('/api/analyst/inbox', requireAuth, (req, res) => {
  const toConfirm = db.prepare(`SELECT * FROM tracking WHERE verification='Reported'
                                ORDER BY result_found_at DESC`).all();
  const toReview  = db.prepare(`SELECT * FROM discoveries WHERE triage='review' AND status='pending'
                                ORDER BY scraped_at DESC LIMIT 50`).all();
  const noResult  = db.prepare(`
    SELECT *, CAST(julianday('now') - julianday(campaign_close_date) AS INTEGER) AS days_since_close
    FROM tracking
    WHERE status IN ('Active Campaign','Under Offer')
      AND COALESCE(verification,'Unverified')='Unverified'
      AND COALESCE(TRIM(campaign_close_date),'') <> ''
      AND date(campaign_close_date) < date('now')
      AND COALESCE(chase_attempts,0) > 0
    ORDER BY campaign_close_date ASC`).all();
  const runs = db.prepare('SELECT * FROM agent_runs ORDER BY started_at DESC LIMIT 12').all();
  const verifiedCount =
    db.prepare("SELECT COUNT(*) c FROM sales WHERE verification='Verified'").get().c +
    db.prepare("SELECT COUNT(*) c FROM tracking WHERE verification='Verified'").get().c;
  res.json({ toConfirm, toReview, noResult, runs, verifiedCount,
             serperConfigured: !!process.env.SERPER_API_KEY, watchScope: WATCH });
});

// Confirm a reported result. This is the step that makes a figure evidence.
app.post('/api/analyst/confirm/:id', requireAuth, (req, res) => {
  const t = db.prepare('SELECT * FROM tracking WHERE id=?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  const { price, exchange_date, purchaser } = req.body || {};
  db.prepare(`UPDATE tracking SET verification='Verified', verified_at=datetime('now'),
              sale_price=COALESCE(?,sale_price), exchange_date=COALESCE(?,exchange_date),
              purchaser=COALESCE(?,purchaser), updated_at=datetime('now') WHERE id=?`)
    .run(price ?? null, exchange_date || null, purchaser || null, req.params.id);
  backupDb().catch(() => {});
  res.json(db.prepare('SELECT * FROM tracking WHERE id=?').get(req.params.id));
});

// Reject a reported result — it was wrong, or it was not this property.
app.post('/api/analyst/reject/:id', requireAuth, (req, res) => {
  db.prepare(`UPDATE tracking SET verification='Unverified', sale_price=NULL,
              result_source=NULL, result_found_at=NULL, status='Active Campaign',
              chase_attempts=? , updated_at=datetime('now') WHERE id=?`)
    .run(CHASE_MAX_ATTEMPTS, req.params.id);   // stop chasing this one
  res.json({ ok: true });
});

// ── Schedules ────────────────────────────────────────────────────────────
// Derived from the last successful run in the DB, not an in-process timer, so
// Railway's restarts do not reset the clock.
const DAY_MS = 24 * 60 * 60 * 1000;
function lastGoodRun(job) {
  const r = db.prepare("SELECT started_at FROM agent_runs WHERE job=? AND status='ok' ORDER BY started_at DESC LIMIT 1").get(job);
  const t = r ? new Date(String(r.started_at).replace(' ', 'T') + 'Z').getTime() : NaN;
  return Number.isFinite(t) ? t : null;
}
async function analystTick() {
  if (!process.env.SERPER_API_KEY || !anthropic) return;   // nothing to run on
  for (const [job, fn] of [['discover', runDiscovery], ['chase', runChase]]) {
    const last = lastGoodRun(job);
    if (last && Date.now() - last < DAY_MS) continue;
    const failed = db.prepare("SELECT started_at FROM agent_runs WHERE job=? AND status='failed' ORDER BY started_at DESC LIMIT 1").get(job);
    const failedAt = failed ? new Date(String(failed.started_at).replace(' ', 'T') + 'Z').getTime() : NaN;
    if (Number.isFinite(failedAt) && Date.now() - failedAt < 6 * 60 * 60 * 1000) continue;  // back off
    try { await fn(last ? 'daily' : 'first-run'); }
    catch (e) { console.error(`[analyst] ${job} tick error:`, e.message); }
  }
}
const analystTickSafe = () => { analystTick().catch(e => console.error('[analyst] tick failed:', e.message)); };
setTimeout(analystTickSafe, 4 * 60 * 1000);
setInterval(analystTickSafe, 6 * 60 * 60 * 1000);


// ── New Listings Search (Serper.dev + Claude) ────────────────────────────────

const NSW_SEARCH_QUERIES = [
  'NSW commercial investment property for sale EOI auction 2026 site:commercialrealestate.com.au',
  'NSW commercial investment property for sale 2026 site:realcommercial.com.au',
  'NSW childcare "service station" industrial retail investment for sale EOI tender 2026',
  '"New South Wales" commercial investment for sale Colliers OR "Knight Frank" OR "Ray White Commercial" EOI 2026',
];

const LISTING_EXTRACT_PROMPT = `You are a commercial real estate analyst. Extract NSW commercial investment property listings from these Google search results.

INCLUDE: Genuine NSW commercial properties currently FOR SALE (investment grade: offices, industrial, childcare, service stations, medical, retail investments, pubs, development sites etc.)
EXCLUDE: Residential properties, non-NSW properties, leasing/for-lease, already-sold listings, news/articles, property management, research reports, "wanted to buy" ads

Return ONLY a JSON array (no markdown fences, no commentary):
[{
  "address": "full street address or best available",
  "suburb": "suburb name",
  "region": "one of: CBD/City | Eastern Suburbs | Inner West | North Shore | Northern Beaches | Western Sydney | Hills District | Southern Sydney | South West Sydney | Macarthur | Regional NSW",
  "asset_class": "one of: Childcare | Commercial Office | Industrial | Retail | Strata Retail | Strata Office | Medical/Healthcare | Development Site | Fast Food/QSR | Service Station | Pub/Hotel | Apartment Blocks | Shop Top | Cinema | Commercial",
  "price_guide": null or the guide exactly as written, e.g. "$4.5m" or "Contact agent",
  "net_rent": null or integer annual dollars,
  "wale": null or number years,
  "agent": "agent name or null",
  "firm": "agency name or null",
  "source_url": "exact URL from the result",
  "description": "1-2 sentences: what it is, key metrics, sale process"
}]

If no genuine for-sale listings found, return [].`;

async function runSerperSearch(query) {
  const r = await fetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: { 'X-API-KEY': process.env.SERPER_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: query, gl: 'au', hl: 'en', num: 10 }),
  });
  if (!r.ok) throw new Error(`Serper ${r.status}`);
  return r.json();
}

// Search the public web for NSW listings and have Claude read them into
// structured records. Used by the scheduled discovery job and by the button.
// Returns listings only — triage and storage are the caller's business.
async function discoverListings({ log = () => {} } = {}) {
  if (process.env.DISCOVER_FIXTURE) {
    const fx = JSON.parse(require('fs').readFileSync(process.env.DISCOVER_FIXTURE, 'utf8'));
    log(`using fixture (${fx.length} listings)`);
    return fx;
  }
  const organic = [];
  for (const q of NSW_SEARCH_QUERIES) {
    try {
      const data = await runSerperSearch(q);
      if (data.organic) organic.push(...data.organic);
    } catch (e) { log(`query failed: ${e.message}`); }
  }
  const seen = new Set();
  const unique = organic.filter(r => r.link && !seen.has(r.link) && seen.add(r.link));
  if (!unique.length) return [];

  const resultsText = unique.slice(0, 40)
    .map((r, i) => `[${i + 1}] URL: ${r.link}\nTitle: ${r.title}\nSnippet: ${r.snippet || ''}`)
    .join('\n\n');

  const msg = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 4000,
    messages: [{ role: 'user', content: `${LISTING_EXTRACT_PROMPT}\n\nSearch results:\n${resultsText}` }],
  });
  const text = (msg.content[0]?.text || '').trim();
  const match = text.match(/\[[\s\S]*\]/);
  if (!match) return [];
  let listings = [];
  try { listings = JSON.parse(match[0]); } catch (e) { /* malformed — treat as none */ }
  if (!Array.isArray(listings)) listings = [];

  // A URL already on the book is not a discovery.
  const knownUrls = new Set([
    ...db.prepare('SELECT source_url FROM discoveries WHERE source_url IS NOT NULL').all().map(r => r.source_url),
    ...db.prepare('SELECT source_url FROM tracking WHERE source_url IS NOT NULL').all().map(r => r.source_url),
    ...db.prepare('SELECT source_url FROM sales WHERE source_url IS NOT NULL').all().map(r => r.source_url),
  ]);
  const out = listings.filter(l => l.source_url && !knownUrls.has(l.source_url) && (l.address || l.suburb));
  log(`${unique.length} results -> ${listings.length} listings -> ${out.length} new`);
  return out;
}

// The old manual button now runs the same pipeline, so there is one path.
app.post('/api/listings/search', requireAuth, async (req, res) => {
  const r = await runDiscovery('manual');
  res.status(r.ok ? 200 : 502).json(r);
});

app.get('/api/listings/pending-count', requireAuth, (req, res) => {
  res.json({ count: db.prepare("SELECT COUNT(*) as c FROM discoveries WHERE status='pending'").get().c });
});

app.get('/api/listings/pending', requireAuth, (req, res) => {
  res.json(db.prepare("SELECT * FROM discoveries WHERE status='pending' ORDER BY scraped_at DESC").all());
});

app.post('/api/listings/:id/track', requireAuth, (req, res) => {
  const disc = db.prepare('SELECT * FROM discoveries WHERE id=?').get(req.params.id);
  if (!disc) return res.status(404).json({ error: 'Not found' });
  const trackId = uuidv4();
  db.prepare(`INSERT INTO tracking (id, address, suburb, region, asset_class, status, price_guide, agent1, firm1, year, notes, source_url, discovery_id)
    VALUES (?,?,?,?,?,'Active Campaign',?,?,?,?,?,?,?)`)
    .run(trackId, disc.address, disc.suburb, disc.region, disc.asset_class,
      // price_guide is stored as written ("$6.5m", "Contact agent"); triage
      // already parsed it to a number, so prefer that over parseFloat, which
      // reads "$6.5m" as nothing and "6.5" as six dollars fifty.
      disc.price_guide_num || parsePriceGuide(disc.price_guide),
      disc.agent, disc.firm, new Date().getFullYear(),
      disc.description, disc.source_url, disc.id);
  db.prepare("UPDATE discoveries SET status='approved', reviewed_at=datetime('now') WHERE id=?").run(disc.id);
  res.json({ ok: true, tracking: db.prepare('SELECT * FROM tracking WHERE id=?').get(trackId) });
});

app.post('/api/listings/:id/dismiss', requireAuth, (req, res) => {
  db.prepare("UPDATE discoveries SET status='dismissed', reviewed_at=datetime('now') WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

// SPA fallback — MUST pass /api requests through to routes registered below
// (previously it swallowed them: no response, no next() → requests hung forever)
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});


let s3Client = null;
function getS3() {
  if (s3Client) return s3Client;
  const endpoint  = process.env.BUCKET_ENDPOINT_URL;
  const accessKey = process.env.BUCKET_ACCESS_KEY_ID;
  const secretKey = process.env.BUCKET_SECRET_ACCESS_KEY;
  const region    = process.env.BUCKET_REGION || 'auto';
  if (!endpoint || !accessKey || !secretKey) return null;
  const { S3Client } = require('@aws-sdk/client-s3');
  s3Client = new S3Client({
    endpoint, region,
    credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
    forcePathStyle: true,
    maxAttempts: 3,
    // Fail fast instead of hanging forever if the bucket endpoint is slow/unreachable.
    // The SDK builds a NodeHttpHandler from these options.
    requestHandler: { connectionTimeout: 5000, requestTimeout: 15000 },
    // Newer AWS SDKs attach CRC32 checksums by default; several S3-compatible
    // providers reject or stall on them. Only send checksums when the API requires it.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  return s3Client;
}

const backupState = { lastTime: null, lastStatus: 'never', lastError: null, inProgress: false };

async function backupDb() {
  const s3 = getS3();
  const bucket = process.env.BUCKET_NAME;
  if (!s3 || !bucket) {
    backupState.lastStatus = 'no-bucket';
    return false;
  }
  if (backupState.inProgress) return false;
  const dbPath = path.join(DATA_DIR, 'sales.db');
  if (!fs.existsSync(dbPath)) { console.log('[db-backup] sales.db not found, skipping'); return false; }
  backupState.inProgress = true;
  try {
    const { PutObjectCommand } = require('@aws-sdk/client-s3');
    const counts = {
      sales:     db.prepare('SELECT COUNT(*) as c FROM sales').get().c,
      tracking:  db.prepare('SELECT COUNT(*) as c FROM tracking').get().c,
      portfolio: db.prepare('SELECT COUNT(*) as c FROM portfolio_listings').get().c,
    };

    // Primary backup: raw SQLite file.
    // The DB runs in WAL mode — recent writes live in sales.db-wal until a checkpoint,
    // so flush the WAL into the main file first or the upload misses the latest sales.
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (e) { console.error('[db-backup] WAL checkpoint failed:', e.message); }
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: 'sales.db', Body: fs.readFileSync(dbPath) }));

    // Secondary backup: JSON snapshot — survives DB corruption and serves as seed fallback
    const snapshot = {
      backed_up_at: new Date().toISOString(),
      sales:             db.prepare('SELECT * FROM sales ORDER BY id').all(),
      tracking:          db.prepare('SELECT * FROM tracking ORDER BY id').all(),
      portfolio_listings: db.prepare('SELECT * FROM portfolio_listings ORDER BY id').all(),
      deletions:         db.prepare('SELECT * FROM deletions').all(),
    };
    await s3.send(new PutObjectCommand({
      Bucket: bucket, Key: 'seed_backup.json',
      Body: JSON.stringify(snapshot), ContentType: 'application/json',
    }));

    backupState.lastTime   = new Date().toISOString();
    backupState.lastStatus = 'ok';
    backupState.lastError  = null;
    console.log(`[db-backup] Backed up — sales:${counts.sales} tracking:${counts.tracking} portfolio:${counts.portfolio}`);
    return true;
  } catch (e) {
    backupState.lastStatus = 'error';
    backupState.lastError  = e.message;
    console.error('[db-backup] Error:', e.message);
    // A signature mismatch is almost never a "bad password" — the secret is one
    // of several things that go into a SigV4 signature. Name the rest, because
    // the error alone sends people to re-paste a key that was already correct.
    if (/signature|SignatureDoesNotMatch/i.test(e.message || '')) {
      console.error('[db-backup] The signing inputs were:' +
        ` endpoint=${process.env.BUCKET_ENDPOINT_URL || '(unset)'}` +
        ` region=${process.env.BUCKET_REGION || 'auto (default — set BUCKET_REGION if the provider expects a real region)'}` +
        ` bucket=${process.env.BUCKET_NAME || '(unset)'}` +
        ` keyId=${(process.env.BUCKET_ACCESS_KEY_ID || '').slice(0, 8)}…` +
        ` secretLength=${(process.env.BUCKET_SECRET_ACCESS_KEY || '').length}` +
        ' · region and endpoint are part of the signature, so a mismatch in either produces this exact error.');
    }
    return false;
  } finally {
    backupState.inProgress = false;
  }
}

// Back up every 5 minutes.
// setInterval does not await, so a rejection here is an UNHANDLED rejection and
// Node exits the process. A failing backup — bad bucket credentials, say — must
// never take the site down with it.
setInterval(() => { backupDb().catch(e => console.error('[db-backup] Scheduled backup failed:', e.message)); },
  5 * 60 * 1000);

// Back up on Railway deploy shutdown signal
process.on('SIGTERM', async () => {
  console.log('[shutdown] Backing up DB before exit...');
  try { await backupDb(); }
  catch (e) { console.error('[shutdown] Final backup failed:', e.message); }
  process.exit(0);
});

// True when DATA_DIR sits on a different filesystem than the app code —
// i.e. a mounted Railway volume that survives redeploys.
function hasPersistentDisk() {
  try { return fs.statSync(DATA_DIR).dev !== fs.statSync(__dirname).dev; }
  catch { return false; }
}

app.get('/api/admin/backup-status', requireAuth, (req, res) => {
  const bucketOk = !!(process.env.BUCKET_ENDPOINT_URL && process.env.BUCKET_NAME &&
    process.env.BUCKET_ACCESS_KEY_ID && process.env.BUCKET_SECRET_ACCESS_KEY);
  const counts = {
    sales:     db.prepare('SELECT COUNT(*) as c FROM sales').get().c,
    tracking:  db.prepare('SELECT COUNT(*) as c FROM tracking').get().c,
    portfolio: db.prepare('SELECT COUNT(*) as c FROM portfolio_listings').get().c,
  };
  res.json({ ...backupState, bucketOk, persistentDisk: hasPersistentDisk(), counts });
});

app.post('/api/admin/backup', requireAuth, async (req, res) => {
  if (!process.env.BUCKET_ENDPOINT_URL || !process.env.BUCKET_NAME) {
    return res.status(503).json({ error: 'Bucket not configured. Add BUCKET_* variables in Railway.' });
  }
  const ok = await backupDb();
  res.json({ ok, ...backupState });
});

// Bucket connectivity test — write a tiny probe object and read it back
app.get('/api/admin/bucket-test', requireAuth, async (req, res) => {
  const endpoint  = process.env.BUCKET_ENDPOINT_URL;
  const bucket    = process.env.BUCKET_NAME;
  const accessKey = process.env.BUCKET_ACCESS_KEY_ID;
  const secretKey = process.env.BUCKET_SECRET_ACCESS_KEY;
  const region    = process.env.BUCKET_REGION || 'auto';

  const missing = ['BUCKET_ENDPOINT_URL','BUCKET_NAME','BUCKET_ACCESS_KEY_ID','BUCKET_SECRET_ACCESS_KEY']
    .filter(k => !process.env[k]);
  if (missing.length) return res.json({ ok: false, error: `Missing env vars: ${missing.join(', ')}` });

  const diag = { endpoint, bucket, region, keyPrefix: accessKey ? accessKey.slice(0,8) + '…' : 'MISSING' };

  try {
    const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
    // Always create a fresh client here so we test current env vars, not a cached client
    const testS3 = new S3Client({
      endpoint, region,
      credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
      forcePathStyle: true,
      maxAttempts: 1,
      requestHandler: { connectionTimeout: 5000, requestTimeout: 15000 },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
    const probe = `probe-${Date.now()}`;
    await testS3.send(new PutObjectCommand({ Bucket: bucket, Key: '.probe', Body: probe, ContentType: 'text/plain' }));
    const r = await testS3.send(new GetObjectCommand({ Bucket: bucket, Key: '.probe' }));
    const chunks = []; for await (const c of r.Body) chunks.push(c);
    const back = Buffer.concat(chunks).toString();
    if (back !== probe) return res.json({ ok: false, error: 'Read-back mismatch', diag });
    console.log('[bucket-test] ✓ Connected to', endpoint, '/', bucket);
    res.json({ ok: true, message: 'Bucket read/write verified ✓', endpoint, bucket });
  } catch (e) {
    const code = e.Code || e.code || e.name || '';
    let hint = '';
    if (code === 'InvalidAccessKeyId' || code.includes('AccessDenied')) hint = 'Wrong BUCKET_ACCESS_KEY_ID';
    else if (code === 'SignatureDoesNotMatch') hint = 'Wrong BUCKET_SECRET_ACCESS_KEY';
    else if (code === 'NoSuchBucket') hint = 'Wrong BUCKET_NAME';
    else if (e.message && e.message.includes('ECONNREFUSED')) hint = 'Cannot reach BUCKET_ENDPOINT_URL';
    else if (e.message && e.message.includes('getaddrinfo')) hint = 'Cannot resolve BUCKET_ENDPOINT_URL hostname';
    console.error('[bucket-test] ✗', code, e.message);
    res.json({ ok: false, error: hint || e.message || code || 'Unknown error', code, diag });
  }
});


// Apply BOTH seed sources on boot: the bucket snapshot (live data) first, then
// the committed seed (curated additions). INSERT OR IGNORE + the deletions table
// make this a safe merge — committed-seed additions reach production even when
// a bucket snapshot exists, and deleted records never come back.
function applySeeds() {
  const bucketSeedPath = path.join(DATA_DIR, 'latest_seed.json');
  const committedSeedPath = path.join(__dirname, 'seeds', 'sales_2026.json');
  let any = false;
  for (const p of [bucketSeedPath, committedSeedPath]) {
    if (fs.existsSync(p)) { applySeed(p); any = true; }
  }
  if (!any) console.log('[seed] No seed file found — skipping');
}

function applySeed(seedPath) {
  console.log('[seed] Applying seed from', seedPath);
  let data;
  try {
    data = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
  } catch (e) {
    console.error('[seed] Failed to parse seed file:', e.message);
    return;
  }
  const { sales = [], tracking = [], portfolio_listings = [], deletions = [] } = data;

  // Restore deletions table first so subsequent seed steps respect them
  try {
    const ins = db.prepare("INSERT OR REPLACE INTO deletions (id, table_name, deleted_at) VALUES (@id, @table_name, @deleted_at)");
    db.transaction(() => { for (const r of deletions) ins.run(r); })();
    if (deletions.length) console.log(`[seed] ${deletions.length} deletions restored`);
  } catch (e) { console.error('[seed] Deletions error:', e.message); }

  // Each table seeded independently so one failure never blocks the others
  try {
    const deletedSaleIds = new Set(
      db.prepare("SELECT id FROM deletions WHERE table_name='sales'").all().map(r => r.id)
    );
    const saleCols = ['id','address','suburb','region','asset_class','process','status','price',
      'price_guide','adjusted_guide','net_rent','gross_rent','gross_yield','yield_percent','wale','land_area','floor_area','gfa','units','parking',
      'zoning','zoning2','zoning_other','dev_stage','constraint1','constraint2','fsr','height_limit','vendor','purchaser','agent1','agent2','firm1','firm2',
      'exchange_date','settlement_date','campaign_close_date','year','notes'];
    const ins = db.prepare(`INSERT OR IGNORE INTO sales (${saleCols.join(',')})
      VALUES (${saleCols.map(c => '@' + c).join(',')})`);
    // For rows that already exist, fill any BLANK columns from the seed — this
    // lets curated enrichments (agents, zoning, units, dates) reach production
    // without ever overwriting live edits.
    const fillCols = saleCols.filter(c => c !== 'id');
    const fill = db.prepare(`UPDATE sales SET ${fillCols.map(c => `${c}=COALESCE(${c},@${c})`).join(',')} WHERE id=@id`);
    const norm = r => Object.fromEntries(saleCols.map(c => [c, r[c] ?? null]));
    // Blank-filling alone loses curated notes: a record that already has notes
    // would silently drop everything the seed adds. Merge them instead — append
    // any seed segment (split on ' | ') the live note doesn't already carry.
    const getNotes = db.prepare('SELECT notes FROM sales WHERE id = ?');
    const setNotes = db.prepare('UPDATE sales SET notes = ? WHERE id = ?');
    const mergeNotes = (r) => {
      if (!r.notes) return 0;
      const cur = (getNotes.get(r.id) || {}).notes || '';
      const have = cur.toLowerCase();
      const add = String(r.notes).split(' | ')
        .map(x => x.trim()).filter(x => x && !have.includes(x.slice(0, 40).toLowerCase()));
      if (!add.length) return 0;
      setNotes.run([cur, ...add].filter(Boolean).join(' | '), r.id);
      return 1;
    };
    let n = 0, merged = 0;
    db.transaction(() => {
      for (const r of sales) {
        if (deletedSaleIds.has(r.id)) continue;
        const nr = norm(r);
        const ch = ins.run(nr).changes;
        n += ch;
        if (!ch) { fill.run(nr); merged += mergeNotes(r); }
      }
    })();
    console.log(`[seed] ${n}/${sales.length} sales inserted (${deletedSaleIds.size} deletions respected, blanks back-filled, ${merged} notes merged)`);
  } catch (e) { console.error('[seed] Sales error:', e.message); }

  try {
    const deletedIds = new Set(
      db.prepare("SELECT id FROM deletions WHERE table_name='tracking'").all().map(r => r.id)
    );
    const trackCols = ['id','address','suburb','region','asset_class','process','status',
      'price_guide','adjusted_guide','sale_price','net_rent','gross_rent','gross_yield','estimated_yield','wale','land_area','floor_area','units','zoning',
      'fsr','height_limit','vendor','purchaser','agent1','agent2','firm1','firm2',
      'campaign_close_date','exchange_date','expected_settlement_date','year','notes','source_url'];
    const ins = db.prepare(`INSERT OR IGNORE INTO tracking (${trackCols.join(',')})
      VALUES (${trackCols.map(c => '@' + c).join(',')})`);
    // Normalize each row so missing keys (older seeds/snapshots) bind as null
    const norm = r => Object.fromEntries(trackCols.map(c => [c, r[c] ?? null]));
    let n = 0;
    db.transaction(() => {
      for (const r of tracking) {
        if (!deletedIds.has(r.id)) n += ins.run(norm(r)).changes;
      }
    })();
    console.log(`[seed] ${n}/${tracking.length} campaigns inserted (${deletedIds.size} deletions respected)`);
  } catch (e) { console.error('[seed] Tracking error:', e.message); }

  try {
    const deletedPortfolioIds = new Set(
      db.prepare("SELECT id FROM deletions WHERE table_name='portfolio_listings'").all().map(r => r.id)
    );
    const pCols = ['id','tenant','address','suburb','state','region','asset_class','net_rent',
      'price_guide','yield_percent','wale','land_area','floor_area','auction_date','auction_location',
      'agent1','firm1','agent2','firm2','portfolio','notes','status','result_price','tracking_id'];
    const ins = db.prepare(`INSERT OR IGNORE INTO portfolio_listings (${pCols.join(',')})
      VALUES (${pCols.map(c => '@' + c).join(',')})`);
    const norm = r => Object.fromEntries(pCols.map(c => [c, r[c] ?? null]));
    let n = 0;
    db.transaction(() => {
      for (const r of portfolio_listings) {
        if (!deletedPortfolioIds.has(r.id)) n += ins.run(norm(r)).changes;
      }
    })();
    if (portfolio_listings.length) console.log(`[seed] ${n}/${portfolio_listings.length} portfolio listings inserted (${deletedPortfolioIds.size} deletions respected)`);
  } catch (e) { console.error('[seed] Portfolio error:', e.message); }
}
applySeeds();

// ── One-time asset class fixes (idempotent — safe to run on every startup) ────
(function fixAssetClasses() {
  try {
    // All sales with no asset_class are Development Sites (Western Sydney growth corridors)
    const r1 = db.prepare("UPDATE sales SET asset_class='Development Site' WHERE asset_class IS NULL OR asset_class=''").run();
    // Specific reclassifications backed by tenancy/notes evidence
    const fixes = [
      { id: '416f8985-42c9-4424-a418-478183b243bf', cls: 'Retail' },       // 97-99 Queen St Woollahra – Post Office + Bonhams
      { id: 'b72d8c17-3f2d-4c82-85c2-158d71a08010', cls: 'Retail' },       // 354 Oxford St Paddington – Pet Barn 100% occupier
      { id: '9f07836e-8dbf-4dca-a4f2-a2298af852a5', cls: 'Shop Top' },     // 181A Edgecliff Rd – 3 retail + 4 residential flats
      { id: '6c130c5c-e365-4e28-aaf0-f1d8504281e7', cls: 'Shop Top' },     // 286-294a Campbell Pde North Bondi – 4 retail + 6 resi
      { id: '86d8821f-d20c-46f8-9a66-891036dcd7c7', cls: 'Industrial' },   // 48 Oxford St Woollahra – warehouse/tyre tenant
    ];
    const upd = db.prepare("UPDATE sales SET asset_class=? WHERE id=?");
    let n = 0;
    db.transaction(() => { for (const {id, cls} of fixes) n += upd.run(cls, id).changes; })();
    // City Fringe office comps (valuer email, Jul 2026): classify Commercial per request;
    // 1-19 Hargrave St price corrected to the valuer's \$35.5m (was \$39m)
    for (const cid of ['95a81071-10a3-4570-ab25-d2ae5d9c2574','c9032037-fdfe-4335-88d7-05a7e4190079',
                       '5d495e5e-50ad-4606-8a94-ee38a9aaa880','0fbe5f7c-63bc-40a4-87c4-8a101e7589c3']) {
      db.prepare("UPDATE sales SET asset_class='Commercial' WHERE id=? AND asset_class != 'Commercial'").run(cid);
    }
    db.prepare("UPDATE sales SET price=35500000 WHERE id='0fbe5f7c-63bc-40a4-87c4-8a101e7589c3' AND price=39000000").run();
    db.prepare("UPDATE sales SET floor_area=2119.5 WHERE id='95a81071-10a3-4570-ab25-d2ae5d9c2574' AND floor_area=2221").run();

    // 47 The Corso Manly — sale date corrected to 3-Dec-25 per the NSW team comps table
    db.prepare("UPDATE sales SET exchange_date='2025-12-03', year=2025 WHERE id=? AND exchange_date='2025-11-01'").run('30e61857-0337-4401-a7af-ffcead2e634c');

    // 229 Bronte Rd Waverley — 2 shops + 2 x 3-bed resi above (per Jul 2026 comps email)
    db.prepare("UPDATE sales SET asset_class='Shop Top' WHERE id='6487ea7a-f3e3-4a6e-95d3-d86b58f13f77' AND asset_class='Retail'").run();
    // 47-51 Riley Street Woolloomooloo – DA for commercial development
    const r2 = db.prepare("UPDATE sales SET asset_class='Development Site' WHERE address LIKE '47-51 Riley Street%' AND asset_class='Commercial'").run();
    // Recalculate yield_percent where price + net_rent exist but yield is missing
    const r3 = db.prepare("UPDATE sales SET yield_percent=ROUND(net_rent/price*100,2) WHERE price>0 AND net_rent>0 AND yield_percent IS NULL").run();
    if (r1.changes || n || r2.changes || r3.changes) {
      console.log(`[fixup] Asset classes fixed: ${r1.changes} null, ${n} specific, ${r2.changes} Riley St. Yields: ${r3.changes}`);
    }
  } catch (e) { console.error('[fixup] Asset class fix error:', e.message); }

  // ── Comparables deep-dive (Jul 2026): evidence-based reclassifications ──────
  try {
    const reclass = [
      ['874f42d9-e985-4f02-85e3-a69ea705fa8c', 'Shop Top'],        // 56 Campbell Pde — 4 apts + cafe
      ['d3d595ff-55e3-4426-965b-f78426eb50a0', 'Shop Top'],        // 16-18 McKeon St — units + GF shop
      ['71746875-63dd-4f15-8698-7c48dc5af840', 'Apartment Blocks'],// 346 Arden St — existing 4x2-bed block
      ['b5439dab-7aff-4a00-be03-a9f4a6c3091b', 'Shop Top'],        // 217-221 Coogee Bay Rd — 2 shops + 4 units
      ['e2356c2c-fa85-4747-a70a-0155d3d934e4', 'Retail'],          // 115 Avoca St — yielding retail freehold
      ['98b0df2e-8fa5-4685-b9a6-175a9fe5c007', 'Retail'],          // 41 Hall St — retail + commercial freehold
      ['fe569af7-5aa2-4ad6-8b55-190f483a5af8', 'Shop Top'],        // 27 Hall St — 6 apts + 2 retail
      ['c2ceccf9-95c9-429a-93ab-e750373d0e04', 'Retail'],          // 27-29 Knox St — ANZ branch
      ['03837b23-8ec5-4126-ba31-abbf8f4cae5f', 'Shop Top'],        // 32 Campbell Pde
      ['1a6413d0-3307-4df8-a49d-1afd8ed46003', 'Shop Top'],        // 433 Crown St
      ['1a92bd80-f9f2-4b03-8235-d1a5d8fb7cc3', 'Shop Top'],        // 317 Clovelly Rd
      ['2bb209a1-1b1b-4291-9626-0d8802e59697', 'Shop Top'],        // 33 St Pauls St
      ['31875715-eccb-4595-a850-089fad207a87', 'Shop Top'],        // 58 William St
      ['87861383-1b7d-4831-ad36-16e9fae690fa', 'Shop Top'],        // 358 Botany Rd
      ['94458987-e4b3-478b-9adc-7639016fe76b', 'Shop Top'],        // 1 Belmore Rd
      ['ae62e2a7-446c-4f88-a868-d0946bea8405', 'Shop Top'],        // 130-132 Coogee Bay Rd
      ['b96a4e66-1fc3-4bfb-9af5-df398f59dc7c', 'Shop Top'],        // 164-166 Edgecliff Rd
      ['cf5d32a8-a68f-4744-a987-952880e8dde1', 'Shop Top'],        // 5 Canberra St
      ['43da1c7f-cf49-4f9d-926b-596bd4705951', 'Shop Top'],        // 307 Clovelly Rd — "shop top" in notes
      ['2a467025-73d8-45e1-a0a8-0a37ce47e260', 'Retail'],          // 246 Coogee Bay Rd — commercial both levels
    ];
    const upd = db.prepare('UPDATE sales SET asset_class=? WHERE id=? AND asset_class != ?');
    let n = 0;
    db.transaction(() => { for (const [id, cls] of reclass) n += upd.run(cls, id, cls).changes; })();

    // 250 Terrigal Drive is in Erina (Central Coast), not Sydney
    db.prepare("UPDATE sales SET suburb='Erina', region='Regional NSW' WHERE id='12b7c51a-5ca0-4164-b661-2e1cba221b3a' AND suburb='Sydney'").run();

    // Duplicate comparables (same property + price recorded twice) — remove and
    // record in deletions so snapshot merges can't bring them back
    const dupIds = [
      '0c465a11-27c6-4769-a13b-9f94a0047f30','0eecbe06-d9f7-48c9-a18c-e070d78869d1',
      '19026f19-61d1-4e33-8c50-98942278830f','2be7d934-452d-4774-ab85-51022541500d',
      '4451eee6-1aa3-4c09-8c28-2fb2f13fa696','4edc24df-b9f5-4015-a133-010b04b5dc3a',
      '5bac5226-13f0-4c1d-b4e0-1a1d2bd63f02','662c3a68-e4ae-4d28-b156-8ffc08660b06',
      '663f2894-9be0-4c3c-bc7e-8747bcc66e90','9dee972e-cf1f-4cba-9fcd-aa08503e4b09',
      'bc5da840-ae05-4472-ab32-b806feaef83d','be999281-e9d0-4f25-b1fc-3c8d7c05c0b8',
      'c2bec978-43fa-4cd6-b16a-65f0958639ce','ce2e29dd-a5e5-4a8a-973c-4ec6efc4056f',
      'd8055d3c-62a8-44f4-a8a6-260c259c20e1','d8313233-c9fa-45f3-aa64-7db0dc77180c',
      'dcce9cad-b801-41cf-ae3a-a3c01fea30e1','eb7df54a-bcc3-4de6-be20-5de094cb87db',
      'ff205920-7ac7-4e0e-9de0-4dee5311e6cc',
    ];
    const del = db.prepare('DELETE FROM sales WHERE id = ?');
    const rec = db.prepare("INSERT OR REPLACE INTO deletions (id, table_name) VALUES (?, 'sales')");
    let removed = 0;
    db.transaction(() => { for (const id of dupIds) { removed += del.run(id).changes; rec.run(id); } })();

    if (n || removed) console.log(`[fixup] Comparables deep-dive: ${n} reclassified, ${removed} duplicates removed`);
  } catch (e) { console.error('[fixup] Comparables fix error:', e.message); }
})();

// Remove any duplicate campaigns on every boot (idempotent) — the snapshot
// merge can introduce same-property rows with different ids from older backups
try { dedupeTracking(); } catch (e) { console.error('[dedupe] Startup dedupe error:', e.message); }

// ── Dev-comps enrichment (Jul 2026): purchaser/agent/GFA/units from network
//    evidence table — fills blanks only; explicit price fix for 12 Cross St ────
(function enrichDevComps() {
  try {
    const E = [
      ['781a9797-8be9-4f71-af7a-dd6afc90f905', {purchaser:'Market Buyer', firm1:'Savills', exchange_date:'2025-05-01', year:2025, units:39, floor_area:4580, zoning:'R4'}],
      ['b75b09c2-597a-4f26-b611-2bddf2c4a1ee', {purchaser:'Market Buyer', exchange_date:'2025-04-01', year:2025, units:26, floor_area:4571, zoning:'R3'}],
      ['1f8178d4-c014-4836-888d-f59bc9226328', {purchaser:'Premium Private', exchange_date:'2025-04-01', year:2025, units:12, floor_area:1779, zoning:'R3'}],
      ['ad5637f8-cd48-436a-9fbd-e0f322bcc1d5', {purchaser:'Local Syndicate', exchange_date:'2024-09-01', year:2024, units:10, floor_area:1175, zoning:'E1'}],
      ['b6985c49-652d-4721-bb5d-496d5554958e', {purchaser:'Private Developer', exchange_date:'2024-04-01', year:2024, units:12, floor_area:1118, zoning:'R4'}],
      ['c55be61b-2d4f-4f1c-92b6-4e05e8e3bcce', {purchaser:'Private Group', exchange_date:'2023-12-01', year:2023, units:15, floor_area:2021, zoning:'E1'}],
      ['c5db767f-ee8c-4e04-978f-376e973bdb74', {purchaser:'Market Buyer', exchange_date:'2023-12-01', year:2023, units:15, floor_area:2257, zoning:'R4'}],
      ['99a51ae7-4894-452e-98f4-9c035ff21be5', {purchaser:'Wirra Luxury Dev', firm1:'Colliers', exchange_date:'2023-12-01', year:2023, units:20, floor_area:2635, zoning:'R4', suburb:'Neutral Bay'}],
      ['4f9c8ddb-3cee-4d7e-a52d-57497e7670c8', {purchaser:'Private Builder', exchange_date:'2023-05-01', year:2023, units:12, floor_area:1484, zoning:'R3'}],
      ['8d44d3b2-a7d6-4314-bbbe-77fc5277541b', {purchaser:'Private Builder', exchange_date:'2023-10-01', year:2023, units:60, floor_area:5045, fsr:'1.42:1'}],
      ['0855857d-bd00-4e0f-95f0-f1567b137610', {firm1:'CBRE (Off-Market)', exchange_date:'2024-02-01', year:2024, units:140, floor_area:12836, fsr:'2.50:1'}],
      ['9668252d-0efc-4ea5-96aa-aedc56f7461f', {purchaser:'Pallas Capital', firm1:'CBRE (Off-Market)', exchange_date:'2022-04-01', year:2022, units:45, floor_area:4855, zoning:'E1', fsr:'2.50:1'}],
      ['76cbab2b-e610-43e4-ab91-28dee9b36fe3', {purchaser:'Pallas Capital', firm1:'Colliers / Ray White', exchange_date:'2024-10-01', year:2024, fsr:'2.50:1'}],
      ['c57e4e56-2fe1-4688-93ef-43a123b11a56', {purchaser:'Pallas Capital', exchange_date:'2025-02-01', year:2025, floor_area:1012, fsr:'2.50:1', zoning:'E1'}],
      ['3b0f3079-ecf0-4acf-bb15-083109a0ade0', {firm1:'Colliers / Ray White', exchange_date:'2024-08-01', year:2024, floor_area:2215, fsr:'2.50:1', zoning:'E1'}],
      ['d2a5b61b-2cfb-4fe2-b63f-799c0a728bd4', {firm1:'Colliers / CBRE', exchange_date:'2024-06-01', year:2024, units:116, floor_area:8730, fsr:'5.00:1', zoning:'MU1'}],
    ];
    let n = 0;
    db.transaction(() => {
      for (const [id, vals] of E) {
        for (const [col, v] of Object.entries(vals)) {
          n += db.prepare(`UPDATE sales SET ${col}=? WHERE id=? AND (${col} IS NULL OR ${col}='')`).run(v, id).changes;
        }
      }
      // Explicit price correction per network evidence: 12 Cross St $26.4m (was $26.65m)
      db.prepare("UPDATE sales SET price=26400000 WHERE id='c57e4e56-2fe1-4688-93ef-43a123b11a56' AND price=26650000").run();
    })();
    if (n) console.log(`[fixup] Dev comps enriched: ${n} fields filled`);
  } catch (e) { console.error('[fixup] Dev comps enrichment error:', e.message); }
})();

// ── Data hygiene (idempotent): fill region from suburb, year from exchange
//    date; fix known typos and remove the Nelson Rd double-count ──────────────
(function fillSalesGaps() {
  try {
    // Known dup: '2 Nelson Rd' stub + 'Lot 2 Nelson Rd' — same $27m sale as 107-111 Nelson Rd
    const dupIds = ['f73d800d-1c94-4988-9e6c-575da73d1d5e', 'c42744f6-deb0-48e6-bb3f-bae9e69348b2'];
    const del = db.prepare('DELETE FROM sales WHERE id = ?');
    const rec = db.prepare("INSERT OR REPLACE INTO deletions (id, table_name) VALUES (?, 'sales')");
    let removed = 0;
    db.transaction(() => { for (const id of dupIds) { removed += del.run(id).changes; rec.run(id); } })();

    // Address typos
    db.prepare("UPDATE sales SET address='21 Madeline Avenue' WHERE address='21 Madeline Aenue'").run();
    db.prepare("UPDATE sales SET address='3 Montague Street, Balmain' WHERE address='3 Montage Street, Balmain'").run();
    db.prepare("UPDATE sales SET address='125 Manning Road, Woollahra' WHERE address='125 Manning Road , Woollahra'").run();
    db.prepare("UPDATE sales SET address='23 Terry Road, Box Hill' WHERE address='23 Terry Toad, Box Hill'").run();

    // Year from exchange date
    const y = db.prepare("UPDATE sales SET year = CAST(strftime('%Y', exchange_date) AS INTEGER) WHERE year IS NULL AND exchange_date IS NOT NULL").run();

    // Region from suburb where missing (majority conventions in this dataset)
    const REGION_MAP = {
      'Bondi Beach':'Eastern Suburbs','Bondi':'Eastern Suburbs','North Bondi':'Eastern Suburbs',
      'Bondi Junction':'Eastern Suburbs','Tamarama':'Eastern Suburbs','Bronte':'Eastern Suburbs',
      'Clovelly':'Eastern Suburbs','Coogee':'Eastern Suburbs','Randwick':'Eastern Suburbs',
      'Maroubra':'Eastern Suburbs','Matraville':'Eastern Suburbs','Vaucluse':'Eastern Suburbs',
      'Dover Heights':'Eastern Suburbs','Rose Bay':'Eastern Suburbs','Double Bay':'Eastern Suburbs',
      'Bellevue Hill':'Eastern Suburbs','Darling Point':'Eastern Suburbs','Edgecliff':'Eastern Suburbs',
      'Woollahra':'Eastern Suburbs','Paddington':'Eastern Suburbs','Watsons Bay':'Eastern Suburbs',
      'Waverley':'Eastern Suburbs','Darlinghurst':'Eastern Suburbs','Woolloomooloo':'Eastern Suburbs',
      'Balmain':'Inner West','Rozelle':'Inner West','Birchgrove':'Inner West','Marrickville':'Inner West',
      'Dulwich Hill':'Inner West','Ashfield':'Inner West','Summer Hill':'Inner West','Ashbury':'Inner West',
      'Newtown':'Inner West','Glebe':'Inner West',
      'Mosman':'North Shore','Cremorne':'North Shore','Neutral Bay':'North Shore','Kirribilli':'North Shore',
      'Greenwich':'North Shore','St Leonards':'North Shore',
      'Manly':'Northern Beaches','Queenscliff':'Northern Beaches','Freshwater':'Northern Beaches',
      'Dee Why':'Northern Beaches','Brookvale':'Northern Beaches','Mona Vale':'Northern Beaches',
      'Newport':'Northern Beaches','Balgowlah':'Northern Beaches','Bilgola Plateau':'Northern Beaches',
      'Surry Hills':'City Fringe','Chippendale':'City Fringe','Redfern':'City Fringe',
      'Camperdown':'City Fringe','Potts Point':'City Fringe','Millers Point':'City Fringe',
      'The Rocks':'City Fringe','Waterloo':'City Fringe','Zetland':'City Fringe','Beaconsfield':'City Fringe',
    };
    let regions = 0;
    const updR = db.prepare("UPDATE sales SET region=? WHERE suburb=? AND (region IS NULL OR region='')");
    db.transaction(() => { for (const [sub, reg] of Object.entries(REGION_MAP)) regions += updR.run(reg, sub).changes; })();
    // Obvious errors: Mosman is North Shore, Brookvale is Northern Beaches
    db.prepare("UPDATE sales SET region='North Shore' WHERE suburb='Mosman' AND region='Eastern Suburbs'").run();
    db.prepare("UPDATE sales SET region='Northern Beaches' WHERE suburb='Brookvale' AND region<>'Northern Beaches'").run();

    // Suburbs embedded in the address but missing from the suburb field
    db.prepare("UPDATE sales SET suburb='Rosebery', region=COALESCE(region,'City Fringe') WHERE (suburb IS NULL OR suburb='') AND address LIKE '%, Rosebery%'").run();
    db.prepare("UPDATE sales SET suburb='Concord', region=COALESCE(region,'Inner West') WHERE (suburb IS NULL OR suburb='') AND address LIKE '%, Concord%'").run();
    db.prepare("UPDATE sales SET suburb='Kirribilli', region=COALESCE(region,'North Shore'), address='14 McDougall Street' WHERE address='Kirribilli, 14 Mcdougall Street'").run();
    db.prepare("UPDATE sales SET region='Western Sydney' WHERE suburb='Auburn' AND (region IS NULL OR region='')").run();

    if (removed || y.changes || regions) console.log(`[fixup] Gaps: ${removed} dup removed, ${y.changes} years derived, ${regions} regions filled`);
  } catch (e) { console.error('[fixup] Gap fill error:', e.message); }
})();

// ── Sales dedupe on every boot (idempotent, conservative): same street number
//    + name, compatible suburb, price within 1% — keeps the most complete row ──
function dedupeSales() {
  const rows = db.prepare('SELECT * FROM sales').all();
  const groups = new Map();
  for (const r of rows) {
    const key = trackDupKey(r);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const filledCount = r => Object.values(r).filter(v => v !== null && v !== '').length;
  const toDelete = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i], b = group[j];
        if (toDelete.includes(a.id) || toDelete.includes(b.id)) continue;
        if (!suburbsCompatible(a, b)) continue;
        const samePrice = a.price != null && b.price != null &&
          Math.abs(a.price - b.price) <= Math.max(a.price, b.price) * 0.01;
        if (!samePrice) continue;
        toDelete.push(filledCount(a) >= filledCount(b) ? b.id : a.id);
      }
    }
  }
  if (toDelete.length) {
    const del = db.prepare('DELETE FROM sales WHERE id = ?');
    const rec = db.prepare("INSERT OR REPLACE INTO deletions (id, table_name) VALUES (?, 'sales')");
    db.transaction(() => { for (const id of toDelete) { del.run(id); rec.run(id); } })();
    console.log(`[dedupe] Removed ${toDelete.length} duplicate sale(s)`);
  }
  return toDelete.length;
}
// Note: dedupeSales() no longer runs automatically — duplicate detection is
// user-driven via the Find Duplicates button (GET /api/sales/duplicates) so
// every removal is validated by hand. Bulk uploads still skip duplicates on entry.

// ── Agent/firm repair + zoning/height uniformity (idempotent) ─────────────────
// Agent fields must hold PEOPLE; agencies belong in the firm fields. Historical
// entries put firm names in agent1/agent2 — move them across, then normalise.
(function normaliseAgencyData() {
  try {
    let moved = 0, firms = 0, zones = 0, heights = 0;
    for (const table of ['sales', 'tracking']) {
      const rows = db.prepare(`SELECT id, agent1, agent2, firm1, firm2, zoning, height_limit FROM ${table}`).all();
      const upd = db.prepare(`UPDATE ${table} SET agent1=?, agent2=?, firm1=?, firm2=?, zoning=?, height_limit=? WHERE id=?`);
      db.transaction(() => {
        for (const r of rows) {
          let { agent1, agent2, firm1, firm2, zoning, height_limit } = r;
          // Split joint-agency values like "Colliers / Ray White" across firm1/firm2
          if (firm1 && /\s\/\s/.test(firm1) && !firm2) {
            const [f1, f2] = firm1.split(/\s\/\s/); firm1 = f1; firm2 = f2;
          }
          // Firm names sitting in agent slots -> move to the firm slots
          if (looksLikeFirm(agent1)) {
            if (!firm1) { firm1 = agent1; agent1 = null; }
            else if (normFirm(agent1) === normFirm(firm1) || normFirm(agent1) === normFirm(firm2 || '')) { agent1 = null; }
            else if (!firm2) { firm2 = agent1; agent1 = null; }
            else { agent1 = null; } // third firm with no slot — agent fields are for people
            moved++;
          }
          if (looksLikeFirm(agent2)) {
            if (!firm2 && normFirm(agent2) !== normFirm(firm1 || '')) { firm2 = agent2; agent2 = null; }
            else { agent2 = null; }
            moved++;
          }
          const nf1 = normFirm(firm1), nf2 = normFirm(firm2);
          const nz = normZoning(zoning), nh = normHeight(height_limit);
          if (nf1 !== firm1 || nf2 !== firm2) firms++;
          if (nz !== zoning) zones++;
          if (nh !== height_limit) heights++;
          if (agent1 !== r.agent1 || agent2 !== r.agent2 || nf1 !== r.firm1 || nf2 !== r.firm2 || nz !== r.zoning || nh !== r.height_limit) {
            upd.run(agent1, agent2, nf1, nf2, nz, nh, r.id);
          }
        }
      })();
    }
    if (moved || firms || zones || heights) {
      console.log(`[fixup] Agency data: ${moved} firm names moved out of agent fields, ${firms} firms normalised, ${zones} zonings standardised, ${heights} heights standardised`);
    }
  } catch (e) { console.error('[fixup] Agency data error:', e.message); }
})();

// ── One-time migration: dev sites stored adopted GFA in floor_area -> gfa ─────
try {
  const r = db.prepare("UPDATE sales SET gfa = floor_area, floor_area = NULL WHERE asset_class='Development Site' AND gfa IS NULL AND floor_area IS NOT NULL").run();
  if (r.changes) console.log(`[fixup] Moved adopted GFA out of floor_area for ${r.changes} dev sites`);
} catch (e) { console.error('[fixup] GFA migration error:', e.message); }

// ── Backfill gross yield + development stage (idempotent) ─────────────────────
(function backfillDevFields() {
  try {
    const gy = db.prepare("UPDATE sales SET gross_yield = ROUND(gross_rent / price * 100, 2) WHERE gross_yield IS NULL AND price > 0 AND gross_rent > 0").run();
    // Development stage inferred from notes for existing dev sites
    const stages = [
      ["SSD Approved", "%ssd%approv%"], ["SSD Lodged", "%ssd%lodg%"],
      ["DA Approved", "%da approv%"], ["DA Approved", "%da-approv%"], ["DA Approved", "%da2016%"],
      ["DA Lodged", "%da lodged%"], ["Raw", "%raw site%"], ["Raw", "%raw land%"],
    ];
    let n = 0;
    for (const [stage, pat] of stages) {
      n += db.prepare("UPDATE sales SET dev_stage=? WHERE dev_stage IS NULL AND asset_class='Development Site' AND LOWER(COALESCE(notes,'')) LIKE ?").run(stage, pat).changes;
    }
    // Plain 'Raw' notes marker
    n += db.prepare("UPDATE sales SET dev_stage='Raw' WHERE dev_stage IS NULL AND asset_class='Development Site' AND TRIM(COALESCE(notes,''))='Raw'").run().changes;
    if (gy.changes || n) console.log(`[fixup] Dev fields: ${gy.changes} gross yields calculated, ${n} development stages inferred`);
  } catch (e) { console.error('[fixup] Dev fields error:', e.message); }
})();

// ── Backfill units + parking for apartment blocks from notes (idempotent) ─────
(function backfillUnitsParking() {
  try {
    // Rooms/keys for boarding houses, pubs & co-living from notes ("37 rooms", "84 bed")
    const keyRows = db.prepare(
      "SELECT id, notes FROM sales WHERE asset_class IN ('Boarding House','Pub/Hotel','Co-Living') AND units IS NULL AND notes IS NOT NULL"
    ).all();
    const updKeys = db.prepare('UPDATE sales SET units=? WHERE id=?');
    let k = 0;
    for (const { id, notes } of keyRows) {
      const m = notes.match(/(\d+)\s*(?:x\s*)?(?:rooms?|keys?)\b/i) || notes.match(/(\d+)\s*(?:x\s*)?beds?\b/i);
      if (m) { updKeys.run(parseInt(m[1]), id); k++; }
    }
    if (k) console.log(`[fixup] Rooms/keys backfilled for ${k} boarding house / hotel sales`);

    const rows = db.prepare(
      "SELECT id, notes FROM sales WHERE asset_class='Apartment Blocks' AND (units IS NULL OR parking IS NULL) AND notes IS NOT NULL"
    ).all();
    const upd = db.prepare('UPDATE sales SET units=COALESCE(units,?), parking=COALESCE(parking,?) WHERE id=?');
    let n = 0;
    db.transaction(() => {
      for (const { id, notes } of rows) {
        let units = null, parking = null;
        // Explicit "12 units" / "Block of six units" (digits only)
        const um = notes.match(/(\d+)\s*(?:x\s*)?units?\b/i) || notes.match(/block of (\d+)/i);
        if (um) units = parseInt(um[1]);
        // Otherwise sum bedroom-mix patterns: "4 x 2-Beds + 3 x 1-Beds"
        if (!units) {
          const mix = [...notes.matchAll(/(\d+)\s*x\s*(?:\d+(?:\.\d+)?[\s-]*(?:bed|br)|studio)/gi)];
          if (mix.length) units = mix.reduce((t, m) => t + parseInt(m[1]), 0);
        }
        // Parking: "4 car spaces" / "3 x LUGs" / "6 garages" / "9 cars"
        const pm = notes.match(/(\d+)\s*(?:x\s*)?(?:car\s*spaces?|cars?\b|lugs?\b|garages?\b|lock\s*up)/i);
        if (pm) parking = parseInt(pm[1]);
        if (units || parking) { upd.run(units, parking, id); n++; }
      }
    })();
    if (n) console.log(`[fixup] Units/parking backfilled from notes for ${n} apartment block sales`);
  } catch (e) { console.error('[fixup] Units/parking backfill error:', e.message); }
})();


// ── Canonicalise "under contract" → "Exchanged - Awaiting Settlement" ─────────
// Statuses drifted into 8 spellings for the same state. "Under contract" means
// the deal has EXCHANGED but not yet settled, so these are not completed sales.
// Idempotent: re-running is a no-op once the statuses are canonical.
(function canonicaliseExchangedStatus() {
  const EXCHANGED = 'Exchanged - Awaiting Settlement';
  try {
    // 1. Spelling variants of the same state, on both sales and campaigns.
    let n = 0;
    const variants = ['under contract', 'exchanged', 'awaiting settlement',
                      'subject to settlement', 'exchanged - pending settlement'];
    for (const table of ['sales', 'tracking']) {
      const upd = db.prepare(`UPDATE ${table} SET status=? WHERE LOWER(TRIM(status))=? AND status<>?`);
      for (const v of variants) n += upd.run(EXCHANGED, v, EXCHANGED).changes;
    }

    // 2. Records reported to us as "under contract" but filed as Sold. These
    //    were verified individually against the source correspondence — they
    //    have exchanged, none has a settlement date.
    const exchangedIds = [
      '0fed5abe-9773-4c16-add4-0edba19793b7', // 63 Mitchell Street, Bondi Beach
      '4b03c0c0-9e79-4b41-8d69-390482f37766', // 122 O'Brien Street, Bondi Beach
      '84fbaab0-6ab5-4aca-addb-737bc9230797', // Castle Newtown
      '3c17a344-9523-49a9-a6a4-69c7505d7417', // Level 1, The Rocks
      '55aad6a0-c09b-479f-a197-66680942df45', // 207-229 Young Street, Waterloo
      '7bcc5ae6-a698-4957-a9c5-8a608994f3cc', // 15-17 Strachan Street, Kingsford
      '7ecc4b54-3f72-4f34-b302-7264892536b1', // 72 Pozieres Avenue, Matraville
      '6f366b7b-19e6-4da8-83e6-77758d24154e', // 161-165 Botany Road, Waterloo
      '8c712b38-df6d-467c-b729-20bcd48cf2d2', // Lot 20 Commercial Rd, Rouse Hill
      'db06ec1a-2b76-4c87-9cfd-3999221673be', // 4/63-67 The Corso, Manly
      '9b2a53f7-8bdf-495b-b951-b755322cf737', // 140 Macpherson Street, Bronte
    ];
    // Apply the reclassification once only, so a later manual correction in the
    // app is never undone by a redeploy. The marker rides in the DB, so it also
    // survives a bucket restore.
    db.exec('CREATE TABLE IF NOT EXISTS fixups_applied (name TEXT PRIMARY KEY, applied_at TEXT DEFAULT (datetime(\'now\')))');
    const MARK = 'under_contract_means_exchanged_v1';
    const done = db.prepare('SELECT 1 FROM fixups_applied WHERE name=?').get(MARK);
    let p = 0;
    if (!done) {
      // Belt and braces: never touch a record that already has a settlement date.
      const promote = db.prepare(
        `UPDATE sales SET status=? WHERE id=? AND status<>? AND COALESCE(TRIM(settlement_date),'')=''`
      );
      db.transaction(() => {
        for (const id of exchangedIds) p += promote.run(EXCHANGED, id, EXCHANGED).changes;
        db.prepare('INSERT OR IGNORE INTO fixups_applied (name) VALUES (?)').run(MARK);
      })();
    }

    if (n || p) console.log(`[fixup] Exchanged status: ${n} variants canonicalised, ${p} under-contract sales reclassified`);
  } catch (e) { console.error('[fixup] Exchanged status error:', e.message); }
})();


// ── Backfill tenure from the income already on record (idempotent) ───────────
// Income means a tenant was in place; a yield recorded as VP means vacant
// possession. Records with neither stay blank — silence is not evidence that a
// property was empty, and a wrong guess here would skew the analysis.
(function backfillTenure() {
  try {
    let n = 0;
    for (const t of ['sales', 'tracking']) {
      n += db.prepare(`UPDATE ${t} SET tenure='Tenanted'
        WHERE COALESCE(TRIM(tenure),'')='' AND (net_rent > 0 OR gross_rent > 0)`).run().changes;
      n += db.prepare(`UPDATE ${t} SET tenure='Vacant Possession'
        WHERE COALESCE(TRIM(tenure),'')='' AND COALESCE(net_rent,0)=0 AND COALESCE(gross_rent,0)=0
          AND UPPER(TRIM(COALESCE(${t === 'sales' ? 'yield_percent' : 'estimated_yield'},''))) = 'VP'`).run().changes;
    }
    // Income always wins, even over a hand-set value — you cannot collect rent
    // from a property you bought empty.
    for (const t of ['sales', 'tracking']) {
      n += db.prepare(`UPDATE ${t} SET tenure='Tenanted'
        WHERE tenure IS NOT NULL AND tenure <> 'Tenanted' AND (net_rent > 0 OR gross_rent > 0)`).run().changes;
    }
    if (n) console.log(`[fixup] Tenure set on ${n} records from income / VP yield`);
  } catch (e) { console.error('[fixup] Tenure backfill error:', e.message); }
})();

// ── Seed the Stonebridge tracker with the current NSW campaign (once) ─────────
// Details verified from Stonebridge's own campaign announcements and trade
// coverage (commo.com.au, Aug 2026) for the September 2026 National Portfolio.
// Seeded rather than left empty so the tracker is useful before the first scan;
// the scan matches on listing_key, so it refreshes these rows instead of
// duplicating them, and corrects anything that has since changed.
(function seedStonebridge() {
  try {
    db.exec("CREATE TABLE IF NOT EXISTS fixups_applied (name TEXT PRIMARY KEY, applied_at TEXT DEFAULT (datetime('now')))");
    const MARK = 'stonebridge_seed_sept2026_v1';
    if (db.prepare('SELECT 1 FROM fixups_applied WHERE name=?').get(MARK)) return;

    const CAMPAIGN = 'Sept 2026 National Portfolio';
    const rows = [
      { tenant: 'Leaps & Bounds Preschool', address: '45 Pacific Parade', suburb: 'Manly',
        region: 'Northern Beaches', asset_class: 'Childcare', net_rent: 331950, land_area: 613, wale: 15,
        auction_date: '2026-09-09', auction_location: 'Auction',
        agent1: 'Rory Alexander', agent2: "Brett O'Neill",
        source_url: 'https://stonebridge.com.au/september-national-portfolio/',
        notes: '68 childcare places, 15 basement car parks. 15-year net lease to 2037 with options to 2057. Net income $331,950 pa + GST. Corner site with dual street frontage; underlying land value reported above $4.5m. NSW land tax exemption applies to childcare.' },
      { tenant: 'Steam Ahead Childcare', address: 'Pittwater Road', suburb: 'Brookvale',
        region: 'Northern Beaches', asset_class: 'Childcare', wale: 20,
        auction_date: '2026-09-10', auction_location: 'Expressions of Interest',
        agent1: 'Rory Alexander', agent2: "Brett O'Neill",
        source_url: 'https://stonebridge.com.au/listing/i-steam-ahead-childc-pittwater-road-brookvale/',
        notes: 'New 20-year net lease. Sydney Northern Beaches childcare investment. Street number to be confirmed on next web scan.' },
      { tenant: 'Childcare centre (operator to confirm)', address: null, suburb: 'Elanora Heights',
        region: 'Northern Beaches', asset_class: 'Childcare',
        auction_date: '2026-09-10', auction_location: 'Expressions of Interest',
        agent1: 'Rory Alexander', agent2: "Brett O'Neill",
        source_url: 'https://stonebridge.com.au/september-national-portfolio/',
        notes: 'Third of three Northern Beaches childcare centres in the September portfolio. Address and income not yet published — the monthly scan will fill these in. Median house price in catchment $2.6m.' },
    ];

    const stonebridgeLib = require('./scrapers/stonebridge');
    const ins = db.prepare(`
      INSERT INTO portfolio_listings (id, source, portfolio, campaign, tenant, address, suburb,
        state, region, asset_class, net_rent, price_guide, yield_percent, wale, land_area,
        auction_date, auction_location, agent1, firm1, agent2, firm2, notes, source_url,
        listing_key, status, is_new, first_seen_at)
      VALUES (?,'Stonebridge',?,?,?,?,?,'NSW',?,?,?,?,?,?,?,?,?,?,'Stonebridge',?,'Stonebridge',?,?,?,'Active',1,datetime('now'))`);
    const findKey = db.prepare("SELECT 1 FROM portfolio_listings WHERE source='Stonebridge' AND listing_key=?");

    let n = 0;
    db.transaction(() => {
      for (const r of rows) {
        const key = stonebridgeLib.listingKey(r);
        if (findKey.get(key)) continue;
        ins.run(uuidv4(), CAMPAIGN, CAMPAIGN, r.tenant, r.address, r.suburb,
          r.region || regionForSuburb(r.suburb), r.asset_class, r.net_rent || null, r.price_guide || null,
          r.yield_percent || null, r.wale || null, r.land_area || null,
          r.auction_date, r.auction_location, r.agent1, r.agent2, r.notes, r.source_url, key);
        n++;
      }
      db.prepare('INSERT OR IGNORE INTO fixups_applied (name) VALUES (?)').run(MARK);
    })();
    if (n) console.log(`[fixup] Stonebridge: seeded ${n} September 2026 NSW listings`);
  } catch (e) { console.error('[fixup] Stonebridge seed error:', e.message); }
})();

// ── Stamp pre-existing portfolio rows as CBRE (idempotent) ───────────────────
// The source column arrived with the Stonebridge tracker; everything that was
// already in the table came from a CBRE / Burgess Rawson PDF upload.
(function stampPortfolioSource() {
  try {
    const n = db.prepare("UPDATE portfolio_listings SET source='CBRE' WHERE source IS NULL OR TRIM(source)=''").run().changes;
    if (n) console.log(`[fixup] Portfolio: ${n} existing listings stamped as CBRE`);
  } catch (e) { console.error('[fixup] Portfolio source error:', e.message); }
})();

// ── Force reseed endpoint — call this to immediately restore all data ──────────
app.post('/api/admin/reseed', requireAuth, (req, res) => {
  try {
    const seedPath = path.join(__dirname, 'seeds', 'sales_2026.json');
    if (!fs.existsSync(seedPath)) return res.status(404).json({ error: 'Seed file not found' });
    const { sales = [], tracking = [], portfolio_listings = [] } = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
    const insSale = db.prepare(`INSERT OR IGNORE INTO sales (
      id,address,suburb,region,asset_class,process,status,price,price_guide,net_rent,
      yield_percent,wale,land_area,floor_area,zoning,fsr,height_limit,vendor,purchaser,
      agent1,agent2,firm1,firm2,exchange_date,settlement_date,campaign_close_date,year,notes
    ) VALUES (
      @id,@address,@suburb,@region,@asset_class,@process,@status,@price,@price_guide,@net_rent,
      @yield_percent,@wale,@land_area,@floor_area,@zoning,@fsr,@height_limit,@vendor,@purchaser,
      @agent1,@agent2,@firm1,@firm2,@exchange_date,@settlement_date,@campaign_close_date,@year,@notes
    )`);
    const insTrack = db.prepare(`INSERT OR IGNORE INTO tracking (
      id,address,suburb,region,asset_class,process,status,price_guide,net_rent,
      estimated_yield,vendor,agent1,agent2,firm1,firm2,campaign_close_date,
      expected_settlement_date,year,notes
    ) VALUES (
      @id,@address,@suburb,@region,@asset_class,@process,@status,@price_guide,@net_rent,
      @estimated_yield,@vendor,@agent1,@agent2,@firm1,@firm2,@campaign_close_date,
      @expected_settlement_date,@year,@notes
    )`);
    let sc = 0, tc = 0;
    const tx = db.transaction(() => {
      for (const r of sales)    sc += insSale.run(r).changes;
      for (const r of tracking) tc += insTrack.run(r).changes;
    });
    tx();
    console.log(`[reseed] Inserted ${sc} sales, ${tc} campaigns`);
    res.json({ success: true, sales_inserted: sc, tracking_inserted: tc, total_sales: db.prepare('SELECT COUNT(*) as c FROM sales').get().c });
  } catch (e) {
    console.error('[reseed] Error:', e.message);
    res.status(500).json({ error: e.message });
  }
});


app.get('/api/admin/export', requireAuth, (req, res) => {
  try {
    const sales             = db.prepare('SELECT * FROM sales ORDER BY id').all();
    const tracking          = db.prepare('SELECT * FROM tracking ORDER BY id').all();
    const portfolio_listings = db.prepare('SELECT * FROM portfolio_listings ORDER BY id').all();
    const payload = { exported_at: new Date().toISOString(), sales, tracking, portfolio_listings };
    res.setHeader('Content-Disposition', 'attachment; filename="sales_backup.json"');
    res.json(payload);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Last line of defence. Node exits on an unhandled rejection by default, which
// turns any stray background error into an outage. Log it loudly and keep
// serving — a broken backup is not a reason to stop answering requests.
process.on('unhandledRejection', (reason) => {
  console.error('[fatal-guard] Unhandled promise rejection — server kept alive:',
    reason && reason.stack ? reason.stack : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[fatal-guard] Uncaught exception — server kept alive:', err && err.stack ? err.stack : err);
});

app.listen(PORT, () => {
  console.log(`NSW Investment Sales DB running on port ${PORT}`);
  console.log(`Default password: ${APP_PASSWORD === 'CW@Investment2025' ? '(default - set APP_PASSWORD env var)' : '(custom)'}`);
  console.log(hasPersistentDisk()
    ? `[storage] ✓ ${DATA_DIR} is on a persistent volume — data survives redeploys`
    : `[storage] ⚠ ${DATA_DIR} is EPHEMERAL — data survives redeploys only via bucket backup. Mount a Railway volume at ${DATA_DIR} to fix permanently.`);
  // Backup immediately on startup so the bucket is always current after a deploy
  setTimeout(() => backupDb().catch(e => console.error('[db-backup] Startup backup failed:', e.message)), 3000);
});
