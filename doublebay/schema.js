'use strict';
// Double Bay schema, shared by the server (db.js) and the standalone map app
// (SQLite in the browser via sql.js). Idempotent: CREATE ... IF NOT EXISTS.
//
// Every table is prefixed dbay_. They hold licensed CityScope / RP Data / RCA
// content and owner names: served only from authenticated routes, never
// exported by scripts/export-all.js, never committed.
const SQL = `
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
`;

module.exports = { SQL };
