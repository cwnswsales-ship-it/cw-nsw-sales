'use strict';

const Database = require('better-sqlite3');
const path     = require('path');
const fs       = require('fs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'sales.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS sales (
    id TEXT PRIMARY KEY,
    address TEXT NOT NULL,
    suburb TEXT,
    region TEXT,
    asset_class TEXT,
    process TEXT,
    status TEXT DEFAULT 'Sold',
    price REAL,
    price_guide REAL,
    net_rent REAL,
    gross_rent REAL,
    yield_percent REAL,
    wale REAL,
    land_area REAL,
    floor_area REAL,
    units INTEGER,
    parking INTEGER,
    zoning TEXT,
    fsr TEXT,
    height_limit TEXT,
    vendor TEXT,
    purchaser TEXT,
    agent1 TEXT,
    agent2 TEXT,
    firm1 TEXT,
    firm2 TEXT,
    exchange_date TEXT,
    settlement_date TEXT,
    campaign_close_date TEXT,
    year INTEGER,
    notes TEXT,
    source_url TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS tracking (
    id TEXT PRIMARY KEY,
    address TEXT NOT NULL,
    suburb TEXT,
    region TEXT,
    asset_class TEXT,
    process TEXT,
    status TEXT DEFAULT 'Active Campaign',
    price_guide REAL,
    net_rent REAL,
    estimated_yield REAL,
    wale REAL,
    land_area REAL,
    floor_area REAL,
    zoning TEXT,
    fsr TEXT,
    height_limit TEXT,
    vendor TEXT,
    purchaser TEXT,
    agent1 TEXT,
    agent2 TEXT,
    firm1 TEXT,
    firm2 TEXT,
    campaign_close_date TEXT,
    exchange_date TEXT,
    expected_settlement_date TEXT,
    year INTEGER,
    notes TEXT,
    source_url TEXT,
    discovery_id TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS discoveries (
    id TEXT PRIMARY KEY,
    address TEXT,
    suburb TEXT,
    region TEXT,
    asset_class TEXT,
    price_guide TEXT,
    description TEXT,
    agent TEXT,
    firm TEXT,
    source TEXT,
    source_url TEXT,
    status TEXT DEFAULT 'pending',
    scraped_at TEXT DEFAULT (datetime('now')),
    reviewed_at TEXT,
    notes TEXT
  );

  CREATE TABLE IF NOT EXISTS scrape_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT,
    status TEXT,
    found INTEGER DEFAULT 0,
    added INTEGER DEFAULT 0,
    error TEXT,
    ran_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS portfolio_listings (
    id TEXT PRIMARY KEY,
    portfolio TEXT,
    tenant TEXT,
    address TEXT,
    suburb TEXT,
    state TEXT DEFAULT 'NSW',
    asset_class TEXT,
    net_rent REAL,
    price_guide REAL,
    yield_percent REAL,
    wale REAL,
    land_area REAL,
    floor_area REAL,
    auction_date TEXT,
    auction_location TEXT,
    agent1 TEXT,
    firm1 TEXT,
    agent2 TEXT,
    firm2 TEXT,
    status TEXT DEFAULT 'Active',
    result_price REAL,
    tracking_id TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS deletions (
    id TEXT NOT NULL,
    table_name TEXT NOT NULL,
    deleted_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (id, table_name)
  );
`);

module.exports = db;

// Add region column to portfolio_listings if it doesn't exist yet (safe on existing DBs)
try { db.exec('ALTER TABLE portfolio_listings ADD COLUMN region TEXT'); } catch(e) {}

// Add purchaser + exchange_date to tracking so deal details captured at the
// "Exchanged - Pending Settlement" stage carry over when marked Sold (safe on existing DBs)
try { db.exec('ALTER TABLE tracking ADD COLUMN purchaser TEXT'); } catch(e) {}
try { db.exec('ALTER TABLE tracking ADD COLUMN exchange_date TEXT'); } catch(e) {}

// Gross rent for apartment blocks (gross yield analysis alongside net)
try { db.exec('ALTER TABLE sales ADD COLUMN gross_rent REAL'); } catch(e) {}
try { db.exec('ALTER TABLE sales ADD COLUMN gross_yield REAL'); } catch(e) {}

// GFA separate from lettable floor area (auto-calculates from land x FSR)
try { db.exec('ALTER TABLE sales ADD COLUMN gfa REAL'); } catch(e) {}

// Gross income + gross yield on campaigns (mirrors sales)
try { db.exec('ALTER TABLE tracking ADD COLUMN gross_rent REAL'); } catch(e) {}
try { db.exec('ALTER TABLE tracking ADD COLUMN gross_yield REAL'); } catch(e) {}
try { db.exec('ALTER TABLE tracking ADD COLUMN units INTEGER'); } catch(e) {}
// Agreed sale price captured at exchange, carried into the sale on settlement
try { db.exec('ALTER TABLE tracking ADD COLUMN sale_price REAL'); } catch(e) {}
// Revised/adjusted guide when a campaign is repriced — powers quote-accuracy analysis
try { db.exec('ALTER TABLE tracking ADD COLUMN adjusted_guide REAL'); } catch(e) {}
try { db.exec('ALTER TABLE sales ADD COLUMN adjusted_guide REAL'); } catch(e) {}

// Development-site capture spec (Ari, Jul 2026): stage, constraints, extra zonings
try { db.exec('ALTER TABLE sales ADD COLUMN dev_stage TEXT'); } catch(e) {}
try { db.exec('ALTER TABLE sales ADD COLUMN constraint1 TEXT'); } catch(e) {}
try { db.exec('ALTER TABLE sales ADD COLUMN constraint2 TEXT'); } catch(e) {}
try { db.exec('ALTER TABLE sales ADD COLUMN zoning2 TEXT'); } catch(e) {}
try { db.exec('ALTER TABLE sales ADD COLUMN zoning_other TEXT'); } catch(e) {}

// Operating expenses, itemised. These join the existing fire/insurance/pest
// trio in the OPEX group; statutory stays council/water/land tax.
// og_total_override holds a hand-entered total when the itemised sum is not
// the figure to report — kept separate so the computed sum is never lost.
for (const t of ['sales', 'tracking']) {
  for (const c of ['og_aircon', 'og_cleaning', 'og_supervision', 'og_electricity',
                   'og_gas_oil', 'og_lifts', 'og_repairs', 'og_security',
                   'og_gardening', 'og_admin', 'og_total_override']) {
    try { db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} REAL`); } catch(e) {}
  }
  // When the property was first listed — days on market is exchange minus this.
  try { db.exec(`ALTER TABLE ${t} ADD COLUMN listing_date TEXT`); } catch(e) {}
}

// Outgoings, as annual dollar amounts. Split the way a rent roll splits them:
// statutory charges levied by an authority, and operating costs the owner runs.
// Net rent = gross rent − outgoings, so these are what bridges the two.
for (const t of ['sales', 'tracking']) {
  for (const c of ['og_council', 'og_water', 'og_land_tax',
                   'og_fire', 'og_insurance', 'og_pest']) {
    try { db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} REAL`); } catch(e) {}
  }
}

// What the DA actually approved, as distinct from what the LEP permits.
// fsr / height_limit / gfa hold the planning controls; these hold the consent.
// FSR and height stay TEXT because they are written "2.5:1", "11.5 m", "4 storeys".
for (const t of ['sales', 'tracking']) {
  try { db.exec(`ALTER TABLE ${t} ADD COLUMN approved_fsr TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE ${t} ADD COLUMN approved_gfa REAL`); } catch(e) {}
  try { db.exec(`ALTER TABLE ${t} ADD COLUMN approved_height TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE ${t} ADD COLUMN approved_config TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE ${t} ADD COLUMN da_number TEXT`); } catch(e) {}
}

// Tenure: was the property sold with a tenant in place or with vacant
// possession? Income implies tenanted, so this is derived unless set by hand.
try { db.exec('ALTER TABLE sales ADD COLUMN tenure TEXT'); } catch(e) {}
try { db.exec('ALTER TABLE tracking ADD COLUMN tenure TEXT'); } catch(e) {}

// ── Multi-portfolio support (CBRE from PDF, Stonebridge scraped from the web) ──
// `source` separates the two trackers; the rest supports the new-listing bell.
try { db.exec("ALTER TABLE portfolio_listings ADD COLUMN source TEXT DEFAULT 'CBRE'"); } catch(e) {}
try { db.exec('ALTER TABLE portfolio_listings ADD COLUMN source_url TEXT'); } catch(e) {}
try { db.exec('ALTER TABLE portfolio_listings ADD COLUMN listing_key TEXT'); } catch(e) {}
try { db.exec('ALTER TABLE portfolio_listings ADD COLUMN first_seen_at TEXT'); } catch(e) {}
try { db.exec('ALTER TABLE portfolio_listings ADD COLUMN is_new INTEGER DEFAULT 0'); } catch(e) {}
try { db.exec('ALTER TABLE portfolio_listings ADD COLUMN campaign TEXT'); } catch(e) {}

// One row per scan of a web-sourced portfolio. Drives the monthly schedule
// (last successful run) and gives the user an audit trail of what was found.
db.exec(`
  CREATE TABLE IF NOT EXISTS portfolio_scans (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    status TEXT NOT NULL,
    found INTEGER DEFAULT 0,
    added INTEGER DEFAULT 0,
    updated INTEGER DEFAULT 0,
    trigger TEXT,
    error TEXT,
    detail TEXT,
    started_at TEXT DEFAULT (datetime('now')),
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_scans_source ON portfolio_scans (source, started_at DESC);
  CREATE INDEX IF NOT EXISTS idx_portfolio_source ON portfolio_listings (source);
`);

// Units + parking for apartment block analysis (price per unit, parking spots)
try { db.exec('ALTER TABLE sales ADD COLUMN units INTEGER'); } catch(e) {}
try { db.exec('ALTER TABLE sales ADD COLUMN parking INTEGER'); } catch(e) {}

// ─── Double Bay commercial core map ─────────────────────────────────────────
// Every table here is prefixed dbay_. They hold licensed CityScope / RP Data
// content and owner names, so they are served only from authenticated routes
// and are deliberately left out of scripts/export-all.js (which refuses to
// export any dbay_ table). Dates are ISO yyyy-mm-dd text; money is REAL AUD;
// blank means "not captured", never zero.
db.exec(`
  -- The commercial core boundary. One active row (is_active=1); earlier
  -- versions are kept so an edit on the map can be rolled back.
  CREATE TABLE IF NOT EXISTS dbay_boundary (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    geojson TEXT NOT NULL,
    source TEXT,                       -- 'LEP zoning' | 'Manual edit'
    note TEXT,
    is_active INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now'))
  );

  -- One row per building / site. address_key is the normalised street address
  -- that CityScope rows group on, so a re-import lands on the same row.
  CREATE TABLE IF NOT EXISTS dbay_buildings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    address_key TEXT NOT NULL UNIQUE,
    address TEXT NOT NULL,
    building_name TEXT,
    street TEXT,
    no_lo INTEGER,
    no_hi INTEGER,
    tenure TEXT,                       -- 'Freehold / single title' | 'Strata'
    plans TEXT,                        -- ';'-joined SP/DP numbers
    lot_dp TEXT,                       -- lot/DP references for title searches
    site_area REAL,
    zone TEXT,                         -- current code (E1, MU1 ...)
    zone_source_code TEXT,             -- as recorded by the source (e.g. B2)
    fsr TEXT,
    height_m REAL,
    heritage TEXT,
    owner TEXT,
    owner_type TEXT,                   -- Company | Trust | Private | Government | Strata
    owner_source TEXT,
    owner_import_id INTEGER,
    owner_updated_at TEXT,
    lots_in_export INTEGER,
    description TEXT,
    tenants TEXT,
    managing_agent TEXT,
    council_owned INTEGER DEFAULT 0,
    geometry TEXT,                     -- GeoJSON polygon from the cadastre
    lat REAL,
    lng REAL,
    in_core INTEGER DEFAULT 1,
    source TEXT,                       -- 'Cadastre' | 'CityScope' | 'Manual'
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_dbay_buildings_street ON dbay_buildings (street, no_lo, no_hi);

  -- Lots and titles: CityScope gives one row per title (whole plan + each lot);
  -- the cadastre gives lot/DP polygons. Plan numbers drive RP Data matching.
  CREATE TABLE IF NOT EXISTS dbay_titles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    building_id INTEGER REFERENCES dbay_buildings(id) ON DELETE CASCADE,
    title_key TEXT NOT NULL UNIQUE,    -- source + rpd/lot-dp, for upserts
    rpd TEXT,                          -- e.g. '14/SP12345' or 'SP12345'
    plan TEXT,                         -- e.g. 'SP12345'
    title_ref TEXT,
    record_type TEXT,                  -- 'Whole building / site' | 'Strata lot' | 'Cadastre lot'
    site_area REAL,
    owner TEXT,
    source TEXT,
    import_id INTEGER,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_dbay_titles_plan ON dbay_titles (plan);
  CREATE INDEX IF NOT EXISTS idx_dbay_titles_building ON dbay_titles (building_id);

  -- Sale events from CityScope, RP Data or manual (off-market) entry.
  -- dedupe_key = building + date + price + buyer, so re-importing the same
  -- export adds nothing.
  CREATE TABLE IF NOT EXISTS dbay_sales (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    building_id INTEGER REFERENCES dbay_buildings(id) ON DELETE CASCADE,
    dedupe_key TEXT NOT NULL UNIQUE,
    sale_date TEXT,
    date_precision TEXT,               -- exact | month | year
    price REAL,
    buyer TEXT,
    vendor TEXT,
    agent TEXT,
    sale_type TEXT,
    title_rpd TEXT,
    is_partial INTEGER DEFAULT 0,      -- share / interest transfers: never "last sale"
    is_strata_lot INTEGER DEFAULT 0,
    off_market INTEGER DEFAULT 0,
    source TEXT NOT NULL,              -- 'CityScope' | 'RP Data' | 'RCA' | 'Manual'
    source_ref TEXT,                   -- e.g. RCA deal id
    corroborated_by TEXT,              -- other sources that report the same sale
    source_text TEXT,                  -- the sentence / row it was parsed from
    import_id INTEGER,
    entered_by TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_dbay_sales_building ON dbay_sales (building_id, sale_date);

  -- Development applications. da_key is the council DA number (nnn/yyyy) or
  -- the Planning Portal application id, whichever the source gives.
  CREATE TABLE IF NOT EXISTS dbay_das (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    da_key TEXT NOT NULL UNIQUE,
    da_number TEXT,
    portal_id TEXT,
    building_id INTEGER REFERENCES dbay_buildings(id) ON DELETE SET NULL,
    address TEXT,
    status TEXT,                       -- Lodged | Under assessment | Approved | Approved (on appeal) | Refused | Withdrawn | Under construction | Unknown ...
    status_detail TEXT,
    description TEXT,
    application_type TEXT,             -- DA | Modification | CDC ...
    parent_da TEXT,                    -- for modifications
    lodged_date TEXT,
    determined_date TEXT,
    cost REAL,
    is_past INTEGER DEFAULT 0,         -- CityScope "Past proposals"
    lat REAL,
    lng REAL,
    portal_url TEXT,
    source TEXT,                       -- 'Planning Portal' | 'CityScope' | 'Manual'
    source_text TEXT,
    import_id INTEGER,
    first_seen_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_dbay_das_building ON dbay_das (building_id);

  -- A DA can cover several sites (CityScope lists the same DA number against
  -- each address it affects).
  CREATE TABLE IF NOT EXISTS dbay_da_sites (
    da_id INTEGER NOT NULL REFERENCES dbay_das(id) ON DELETE CASCADE,
    building_id INTEGER NOT NULL REFERENCES dbay_buildings(id) ON DELETE CASCADE,
    source TEXT,
    PRIMARY KEY (da_id, building_id)
  );

  -- Every status a DA has been seen in, with the date it changed. Feeds the
  -- weekly digest ("DA status changes").
  CREATE TABLE IF NOT EXISTS dbay_da_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    da_id INTEGER REFERENCES dbay_das(id) ON DELETE CASCADE,
    old_status TEXT,
    new_status TEXT,
    source TEXT,
    changed_at TEXT DEFAULT (datetime('now'))
  );

  -- State significant / HDA projects (Major Projects portal + manual sheet).
  CREATE TABLE IF NOT EXISTS dbay_projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_key TEXT NOT NULL UNIQUE,
    name TEXT,
    address TEXT,
    building_id INTEGER REFERENCES dbay_buildings(id) ON DELETE SET NULL,
    pathway TEXT,                      -- SSD | SSI | HDA ...
    status TEXT,
    description TEXT,
    cost REAL,
    lat REAL,
    lng REAL,
    url TEXT,
    source TEXT,
    notes TEXT,
    updated_at TEXT DEFAULT (datetime('now'))
  );

  -- RP Data rows kept from a suburb export (matched to a core building, or
  -- unmatched commercial on a core street). Raw row kept for audit.
  CREATE TABLE IF NOT EXISTS dbay_rp_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    record_key TEXT NOT NULL UNIQUE,
    building_id INTEGER REFERENCES dbay_buildings(id) ON DELETE SET NULL,
    match_method TEXT,                 -- 'Plan number' | 'Street number in range' | NULL
    address TEXT,
    property_type TEXT,
    land_size REAL,
    floor_size REAL,
    sale_price REAL,
    sale_date TEXT,
    sale_type TEXT,
    agency TEXT,
    development_zone TEXT,
    parcel_details TEXT,
    plan TEXT,
    owner_names TEXT,
    owner_type TEXT,
    vendor_names TEXT,
    newer_than_cityscope INTEGER DEFAULT 0,
    raw TEXT,
    import_id INTEGER,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_dbay_rp_building ON dbay_rp_records (building_id);

  -- One row per uploaded file.
  CREATE TABLE IF NOT EXISTS dbay_imports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_name TEXT,
    source TEXT,                       -- 'CityScope' | 'RP Data' | 'Planning Portal' ...
    status TEXT,                       -- ok | failed
    rows_read INTEGER DEFAULT 0,
    rows_added INTEGER DEFAULT 0,
    rows_updated INTEGER DEFAULT 0,
    rows_review INTEGER DEFAULT 0,
    summary TEXT,                      -- JSON counts
    error TEXT,
    imported_at TEXT DEFAULT (datetime('now'))
  );

  -- Anything an import could not place or would have overwritten.
  CREATE TABLE IF NOT EXISTS dbay_review (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    import_id INTEGER,
    review_key TEXT UNIQUE,            -- stops a re-import repeating the same item
    source TEXT,
    kind TEXT NOT NULL,                -- unmatched | conflict | newer_sale | parse
    building_id INTEGER REFERENCES dbay_buildings(id) ON DELETE SET NULL,
    field TEXT,
    current_value TEXT,
    incoming_value TEXT,
    message TEXT,
    payload TEXT,                      -- JSON of the source row
    status TEXT DEFAULT 'open',        -- open | accepted | dismissed
    resolved_at TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_dbay_review_status ON dbay_review (status, kind);

  CREATE TABLE IF NOT EXISTS dbay_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    building_id INTEGER REFERENCES dbay_buildings(id) ON DELETE CASCADE,
    note TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );

  -- Cached public layers (zoning, height, FSR, heritage, cadastre) and the
  -- last run of each scheduled job.
  CREATE TABLE IF NOT EXISTS dbay_layer_cache (
    layer TEXT PRIMARY KEY,
    payload TEXT,
    feature_count INTEGER,
    fetched_at TEXT,
    error TEXT
  );
  CREATE TABLE IF NOT EXISTS dbay_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job TEXT NOT NULL,                 -- da-sync | cadastre | zoning | projects | digest
    status TEXT,
    detail TEXT,
    started_at TEXT DEFAULT (datetime('now')),
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_dbay_jobs ON dbay_jobs (job, started_at DESC);
`);
