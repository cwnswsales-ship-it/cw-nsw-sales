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

// ── Verification: how a figure got here and whether a human has confirmed it ──
// Unverified  nothing found yet
// Reported    an agent found a result and recorded where from — NOT yet trusted
// Verified    a person confirmed it; only this state is evidence-grade
for (const t of ['sales', 'tracking']) {
  try { db.exec(`ALTER TABLE ${t} ADD COLUMN verification TEXT DEFAULT 'Unverified'`); } catch(e) {}
  try { db.exec(`ALTER TABLE ${t} ADD COLUMN result_source TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE ${t} ADD COLUMN result_found_at TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE ${t} ADD COLUMN verified_at TEXT`); } catch(e) {}
  // When the result chaser last looked, and how many times it has come back empty.
  try { db.exec(`ALTER TABLE ${t} ADD COLUMN last_chased_at TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE ${t} ADD COLUMN chase_attempts INTEGER DEFAULT 0`); } catch(e) {}
}

// Triage on discovered listings: why a listing was watched, queued or dropped.
try { db.exec("ALTER TABLE discoveries ADD COLUMN triage TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE discoveries ADD COLUMN triage_reason TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE discoveries ADD COLUMN price_guide_num REAL"); } catch(e) {}

// One row per automated run, so the pipeline can be audited rather than trusted.
db.exec(`
  CREATE TABLE IF NOT EXISTS agent_runs (
    id TEXT PRIMARY KEY,
    job TEXT NOT NULL,
    status TEXT NOT NULL,
    trigger TEXT,
    found INTEGER DEFAULT 0,
    watched INTEGER DEFAULT 0,
    queued INTEGER DEFAULT 0,
    dismissed INTEGER DEFAULT 0,
    results_found INTEGER DEFAULT 0,
    error TEXT,
    detail TEXT,
    started_at TEXT DEFAULT (datetime('now')),
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_agent_runs_job ON agent_runs (job, started_at DESC);
`);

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
