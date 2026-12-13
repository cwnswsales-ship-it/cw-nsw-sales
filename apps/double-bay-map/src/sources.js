/* Double Bay map: public layers fetched by the browser and cached locally.
 *
 *   NSW Spatial Services cadastre (lots, properties with addresses)
 *   NSW Planning Portal EPI Primary Planning Layers (zoning, height, FSR, heritage)
 *   NSW Planning Portal Online DA Data API (optional)
 *
 * The services could not be checked from the build sandbox, so nothing here
 * assumes a layer id or field name: layers are found by name and fields by
 * pattern, and every step reports what it found in the Data sources panel.
 */
(function () {
  'use strict';
  const P = () => DbayCore.parse;
  const Q = () => DbayCore.queries;

  const SERVICES = {
    cadastre: 'https://portal.spatial.nsw.gov.au/server/rest/services/NSW_Land_Parcel_Property_Theme/MapServer',
    planning: 'https://mapprod3.environment.nsw.gov.au/arcgis/rest/services/Planning/EPI_Primary_Planning_Layers/MapServer',
    da: 'https://api.apps1.nsw.gov.au/eplanning/data/v0/OnlineDA',
  };
  // Double Bay village with a margin; widened to cover any positioned building.
  const BASE_BBOX = [151.2368, -33.8818, 151.2476, -33.8742];
  const LAYERS = [
    { key: 'property', service: 'cadastre', match: /^property$/i, label: 'Property boundaries (with addresses)' },
    { key: 'lot', service: 'cadastre', match: /^lot$/i, label: 'Cadastral lots' },
    { key: 'zoning', service: 'planning', match: /land zoning/i, label: 'LEP land zoning' },
    { key: 'height', service: 'planning', match: /height of buildings/i, label: 'LEP height of buildings' },
    { key: 'fsr', service: 'planning', match: /floor space ratio/i, label: 'LEP floor space ratio' },
    { key: 'heritage', service: 'planning', match: /^heritage$/i, label: 'LEP heritage' },
  ];

  // ── Geometry helpers ──────────────────────────────────────────────────────
  const ringArea = r => { let a = 0; for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] + r[i][0]) * (r[j][1] - r[i][1]); return a / 2; };
  function esriToGeoJSON(g) {
    if (!g) return null;
    if (g.rings) {
      // Esri: clockwise rings are outer, anticlockwise are holes.
      const polys = [];
      for (const r of g.rings) {
        if (ringArea(r) >= 0 || !polys.length) polys.push([r]); else polys[polys.length - 1].push(r);
      }
      return polys.length === 1 ? { type: 'Polygon', coordinates: polys[0] } : { type: 'MultiPolygon', coordinates: polys };
    }
    if (g.x != null) return { type: 'Point', coordinates: [g.x, g.y] };
    return null;
  }
  const polysOf = g => !g ? [] : g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  function inRing(pt, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function contains(geom, pt) {
    return polysOf(geom).some(p => inRing(pt, p[0]) && !p.slice(1).some(h => inRing(pt, h)));
  }
  function centroid(geom) {
    let best = null, bestA = -1;
    for (const p of polysOf(geom)) { const a = Math.abs(ringArea(p[0])); if (a > bestA) { bestA = a; best = p[0]; } }
    if (!best) return geom && geom.type === 'Point' ? geom.coordinates : null;
    let cx = 0, cy = 0, a = 0;
    for (let i = 0, j = best.length - 1; i < best.length; j = i++) {
      const f = best[j][0] * best[i][1] - best[i][0] * best[j][1];
      cx += (best[j][0] + best[i][0]) * f; cy += (best[j][1] + best[i][1]) * f; a += f;
    }
    if (!a) return best[0];
    return [cx / (3 * a), cy / (3 * a)];
  }
  function merge(geoms) {
    const polys = geoms.flatMap(polysOf);
    if (!polys.length) return null;
    return polys.length === 1 ? { type: 'Polygon', coordinates: polys[0] } : { type: 'MultiPolygon', coordinates: polys };
  }
  // ~metres to degrees at Double Bay's latitude, for fallback columns.
  function square([lng, lat], metres) {
    const dy = metres / 111320, dx = metres / (111320 * Math.cos(lat * Math.PI / 180));
    return { type: 'Polygon', coordinates: [[[lng - dx, lat - dy], [lng + dx, lat - dy], [lng + dx, lat + dy], [lng - dx, lat + dy], [lng - dx, lat - dy]]] };
  }

  // ── ArcGIS REST ───────────────────────────────────────────────────────────
  async function getJSON(url, opts) {
    const r = await fetch(url, opts);
    if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(url).host}`);
    const j = await r.json();
    if (j && j.error) throw new Error(`${new URL(url).host}: ${j.error.message || JSON.stringify(j.error)}`);
    return j;
  }
  const metaCache = {};
  async function findLayer(service, re) {
    if (!metaCache[service]) {
      // Forget a failed lookup so the next refresh tries again.
      metaCache[service] = getJSON(`${SERVICES[service]}?f=json`).catch(e => { delete metaCache[service]; throw e; });
    }
    const meta = await metaCache[service];
    const layers = meta.layers || [];
    const hit = layers.find(l => re.test(l.name)) || layers.find(l => re.test(String(l.name).replace(/[_-]/g, ' ')));
    if (!hit) throw new Error(`No layer matching ${re} in ${service} (layers: ${layers.map(l => l.name).slice(0, 12).join(', ')})`);
    return hit;
  }
  async function queryBBox(service, layerId, bbox, onPage) {
    const features = [];
    let offset = 0, useGeo = true;
    for (let page = 0; page < 30; page++) {
      const params = new URLSearchParams({
        where: '1=1', geometry: bbox.join(','), geometryType: 'esriGeometryEnvelope', inSR: '4326',
        spatialRel: 'esriSpatialRelIntersects', outFields: '*', outSR: '4326', returnGeometry: 'true',
        f: useGeo ? 'geojson' : 'json', resultOffset: String(offset), resultRecordCount: '1000',
      });
      let j;
      try { j = await getJSON(`${SERVICES[service]}/${layerId}/query?${params}`); }
      catch (e) {
        if (useGeo && page === 0) { useGeo = false; page--; continue; }   // older servers: Esri JSON
        throw e;
      }
      const got = useGeo
        ? (j.features || []).map(f => ({ type: 'Feature', properties: f.properties || {}, geometry: f.geometry }))
        : (j.features || []).map(f => ({ type: 'Feature', properties: f.attributes || {}, geometry: esriToGeoJSON(f.geometry) }));
      features.push(...got);
      if (onPage) onPage(features.length);
      const more = j.exceededTransferLimit || (j.properties && j.properties.exceededTransferLimit);
      if (!more || !got.length) break;
      offset += got.length;
    }
    return { type: 'FeatureCollection', features };
  }

  // Field detection: first property key matching any pattern.
  const field = (props, ...res) => {
    const keys = Object.keys(props || {});
    for (const re of res) { const k = keys.find(x => re.test(x)); if (k) return k; }
    return null;
  };
  const numIn = v => { const m = String(v == null ? '' : v).match(/(\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : null; };

  // Strip suburb from cadastre addresses: "26 BAY STREET DOUBLE BAY" -> street part.
  const STREET_TYPES = 'ST|RD|AVE|LN|PL|PDE|WAY|CRES|CL|CT|DR|TCE|SQ|ROW|WALK|ARC|HWY|BVD|GR|CIR|ESP';
  function cadastreAddress(a) {
    const p = P().addrParts(String(a || '').split(/,|\s{2,}/)[0]);
    if (!p.street) return p;
    const m = p.street.match(new RegExp(`^(.*?\\b(?:${STREET_TYPES})\\b)`));
    return { ...p, street: m ? m[1] : p.street };
  }

  // ── Refresh all public layers and attach footprints/controls ─────────────
  async function refresh(db, onStatus) {
    const status = {};
    const say = (key, s) => { status[key] = s; if (onStatus) onStatus({ ...status }); };
    const B = Q().buildings(db);
    const bbox = BASE_BBOX.slice();
    for (const b of B) if (b.lat != null) {
      bbox[0] = Math.min(bbox[0], b.lng - 0.0006); bbox[2] = Math.max(bbox[2], b.lng + 0.0006);
      bbox[1] = Math.min(bbox[1], b.lat - 0.0005); bbox[3] = Math.max(bbox[3], b.lat + 0.0005);
    }
    const got = {};
    for (const L of LAYERS) {
      say(L.key, { label: L.label, state: 'loading', detail: 'Finding layer' });
      try {
        const layer = await findLayer(L.service, L.match);
        const fc = await queryBBox(L.service, layer.id, bbox, n => say(L.key, { label: L.label, state: 'loading', detail: `${n} features` }));
        Q().cacheSet(db, L.key, fc, null);
        got[L.key] = fc;
        say(L.key, { label: L.label, state: 'ok', detail: `${fc.features.length} features from layer ${layer.id} "${layer.name}"` });
      } catch (e) {
        const cached = Q().cacheGet(db, L.key);
        Q().cacheSet(db, L.key, null, e.message);
        if (cached && cached.payload) got[L.key] = cached.payload;
        const why = /Failed to fetch|NetworkError|Load failed/i.test(e.message) ? 'Could not reach the service (network or browser blocked it)' : e.message;
        say(L.key, { label: L.label, state: 'failed', detail: why + (cached && cached.payload ? `. Using copy from ${cached.fetched_at}` : '') });
      }
    }
    const attached = attach(db, B, got);
    say('attach', { label: 'Footprints matched to buildings', state: 'ok', detail: `${attached.withGeometry} of ${B.length} buildings have a footprint; ${attached.byProperty} by address, ${attached.byLot} by lot/DP, ${attached.byPoint} by position` });
    return { status, attached };
  }

  // Match cadastre features to buildings and copy planning controls.
  function attach(db, B, got) {
    const res = { withGeometry: 0, byProperty: 0, byLot: 0, byPoint: 0 };
    const props = (got.property && got.property.features) || [];
    const lots = (got.lot && got.lot.features) || [];
    const addrKey = props.length ? field(props[0].properties, /^address$/i, /address/i) : null;
    const parsedProps = props.map(f => ({ f, a: addrKey ? cadastreAddress(f.properties[addrKey]) : {} }));
    const lotKey = lots.length ? field(lots[0].properties, /^lotidstring$/i, /lotid/i) : null;
    const planKey = lots.length ? field(lots[0].properties, /^planlabel$/i, /plan.?label/i, /^plan/i) : null;
    const lotNoKey = lots.length ? field(lots[0].properties, /^lotnumber$/i, /^lot.?no/i) : null;
    const lotIndex = new Map();      // "1/DP12345" or "SP12345" -> [features]
    for (const f of lots) {
      const p = f.properties;
      const plan = planKey ? String(p[planKey] || '').replace(/\s/g, '').toUpperCase() : null;
      let lotNo = lotNoKey ? p[lotNoKey] : null;
      if (!lotNo && lotKey) lotNo = String(p[lotKey] || '').split('/')[0];
      if (!plan) continue;
      const k = /^SP/.test(plan) ? plan : `${lotNo}/${plan}`;
      if (!lotIndex.has(k)) lotIndex.set(k, []);
      lotIndex.get(k).push(f);
    }
    const titles = db.prepare('SELECT building_id, rpd FROM dbay_titles WHERE rpd IS NOT NULL').all();
    const titlesBy = new Map();
    for (const t of titles) { if (!titlesBy.has(t.building_id)) titlesBy.set(t.building_id, []); titlesBy.get(t.building_id).push(t.rpd); }

    const control = (fc, pt, pick) => {
      if (!fc || !pt) return null;
      const f = fc.features.find(x => x.geometry && contains(x.geometry, pt));
      return f ? pick(f.properties) : null;
    };
    db.transaction(() => {
      for (const b of B) {
        let geoms = [], how = null, lotDp = [];
        // 1. Property boundaries by address range, same side of the street.
        if (b.street && b.no_lo != null) {
          const hits = parsedProps.filter(x => x.a.street === b.street && x.a.lo != null
            && x.a.lo <= (b.no_hi || b.no_lo) && (x.a.hi || x.a.lo) >= b.no_lo && (x.a.lo % 2) === (b.no_lo % 2));
          if (hits.length) { geoms = hits.map(x => x.f.geometry); how = 'property'; }
        }
        // 2. Lots by lot/DP from CityScope titles.
        const pairs = [];
        for (const rpd of titlesBy.get(b.id) || []) {
          for (const m of String(rpd).matchAll(/(?:(\w+)\/)?(?:\w*\/)?((?:SP|DP)\d+)/g)) pairs.push(/^SP/.test(m[2]) ? m[2] : `${m[1] || ''}/${m[2]}`);
        }
        for (const k of pairs) {
          const fs = lotIndex.get(k);
          if (fs) { lotDp.push(k); if (!how || how === 'lot') { geoms.push(...fs.map(f => f.geometry)); how = 'lot'; } }
        }
        // 3. A known position inside a property polygon.
        if (!geoms.length && b.lat != null) {
          const f = props.find(x => x.geometry && contains(x.geometry, [b.lng, b.lat]));
          if (f) { geoms = [f.geometry]; how = 'point'; }
        }
        const geometry = merge(geoms.filter(Boolean));
        const c = geometry ? centroid(geometry) : (b.lat != null ? [b.lng, b.lat] : null);
        const zoneF = got.zoning && got.zoning.features[0] && field(got.zoning.features[0].properties, /^SYM_CODE$/i, /zone/i, /code/i);
        const hF = got.height && got.height.features[0] && field(got.height.features[0].properties, /^MAX_B_H$/i, /height/i, /^LAY_CLASS$/i, /label/i);
        const fF = got.fsr && got.fsr.features[0] && field(got.fsr.features[0].properties, /^FSR$/i, /fsr/i, /^LAY_CLASS$/i, /label/i);
        const heritF = got.heritage && got.heritage.features[0] && field(got.heritage.features[0].properties, /^H_NAME$/i, /name/i, /^LAY_CLASS$/i);
        const n = Q().setBuildingGeometry(db, b.id, {
          geometry, lat: c ? c[1] : null, lng: c ? c[0] : null,
          lot_dp: lotDp.length ? [...new Set(lotDp)].join('; ') : null,
          zone: control(got.zoning, c, p => p[zoneF]),
          height_m: control(got.height, c, p => numIn(p[hF])),
          fsr: control(got.fsr, c, p => { const v = numIn(p[fF]); return v == null ? null : String(v); }),
          heritage: control(got.heritage, c, p => p[heritF] || 'Heritage item'),
        });
        if (geometry) { res.withGeometry++; if (how === 'property') res.byProperty++; else if (how === 'lot') res.byLot++; else res.byPoint++; }
        void n;
      }
    })();
    return res;
  }

  // Commercial core boundary: E1 / MU1 zoning polygons (old B2 / B4 codes too).
  function coreBoundary(db) {
    const c = Q().cacheGet(db, 'zoning');
    if (!c || !c.payload || !c.payload.features.length) return null;
    const f0 = c.payload.features[0].properties;
    const zk = field(f0, /^SYM_CODE$/i, /zone/i, /code/i), ck = field(f0, /^LAY_CLASS$/i, /class/i);
    const feats = c.payload.features.filter(f => /^(E1|MU1|B2|B4)$/i.test(String(f.properties[zk] || ''))
      || /local centre|mixed use/i.test(String(f.properties[ck] || '')));
    return { type: 'FeatureCollection', features: feats };
  }

  // ── NSW Planning Portal Online DA Data API (optional) ─────────────────────
  // Request shape follows the published API (filters in a JSON header). It
  // could not be tested from the build sandbox: failures are shown, not hidden.
  async function syncDAs(db, { key, since }, onStatus) {
    const B = Q().buildings(db);
    const say = s => onStatus && onStatus(s);
    const headers = { PageSize: '500', PageNumber: '1',
      filters: JSON.stringify({ filters: { CouncilName: ['Woollahra Municipal Council'], ApplicationLastUpdatedFrom: since || '2015-01-01' } }) };
    if (key) headers['Ocp-Apim-Subscription-Key'] = key;
    let page = 1, total = 1, apps = [];
    while (page <= total && page <= 40) {
      headers.PageNumber = String(page);
      say({ state: 'loading', detail: `Page ${page} of ${total}` });
      const j = await getJSON(SERVICES.da, { headers });
      total = j.TotalPages || j.totalPages || 1;
      apps.push(...(j.Application || j.applications || []));
      page++;
    }
    const planMap = P().buildPlanMap(B);
    let matched = 0, added = 0, changed = 0;
    db.transaction(() => {
      for (const a of apps) {
        const loc = (a.Location || [])[0] || {};
        const addr = loc.FullAddress || loc.Address || '';
        const parts = P().addrParts(addr);
        const m = P().matchByOverlap({ street: parts.street, no_lo: parts.lo, no_hi: parts.hi, plans: [] }, planMap, B);
        const pt = loc.X != null && loc.Y != null ? [Number(loc.X), Number(loc.Y)] : null;
        const nearCore = m.building || (pt && B.some(b => b.lat != null && Math.abs(b.lat - pt[1]) < 0.0012 && Math.abs(b.lng - pt[0]) < 0.0015));
        if (!nearCore) continue;
        matched++;
        const num = a.PlanningPortalApplicationNumber || a.CouncilApplicationNumber;
        if (!num) continue;
        const status = a.ApplicationStatus || 'Unknown';
        const ex = db.prepare('SELECT * FROM dbay_das WHERE da_key=? OR portal_id=? OR da_number=?').get(num, num, a.CouncilApplicationNumber || '');
        const desc = (a.DevelopmentType || []).map(d => d.DevelopmentType || d).join(', ') || a.DevelopmentDescription || null;
        if (!ex) {
          const info = db.prepare(`INSERT INTO dbay_das (da_key, da_number, portal_id, building_id, address, status, description,
              application_type, lodged_date, determined_date, cost, lat, lng, portal_url, source)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Planning Portal')`).run(
            num, a.CouncilApplicationNumber || num, a.PlanningPortalApplicationNumber || null, m.building ? m.building.id : null, addr,
            status, desc, a.ApplicationType || 'DA', (a.LodgementDate || '').slice(0, 10) || null, (a.DeterminationDate || '').slice(0, 10) || null,
            a.CostOfDevelopment || null, pt ? pt[1] : null, pt ? pt[0] : null, null);
          db.prepare("INSERT INTO dbay_da_history (da_id, old_status, new_status, source) VALUES (?, NULL, ?, 'Planning Portal')").run(info.lastInsertRowid, status);
          if (m.building) db.prepare("INSERT OR IGNORE INTO dbay_da_sites (da_id, building_id, source) VALUES (?, ?, 'Planning Portal')").run(info.lastInsertRowid, m.building.id);
          added++;
        } else if (ex.status !== status) {
          db.prepare("UPDATE dbay_das SET status=?, source='Planning Portal', determined_date=COALESCE(?, determined_date), updated_at=datetime('now') WHERE id=?")
            .run(status, (a.DeterminationDate || '').slice(0, 10) || null, ex.id);
          db.prepare("INSERT INTO dbay_da_history (da_id, old_status, new_status, source) VALUES (?, ?, ?, 'Planning Portal')").run(ex.id, ex.status, status);
          changed++;
        }
      }
    })();
    return { fetched: apps.length, near_core: matched, added, changed };
  }

  window.Sources = { refresh, attach, coreBoundary, syncDAs, centroid, square, contains, LAYERS, SERVICES };
})();
