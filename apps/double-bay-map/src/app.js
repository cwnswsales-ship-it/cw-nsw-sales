/* Double Bay commercial core: 3D map app.
 * Data: Store.db (SQLite in the browser) via DbayCore.queries / importer.
 * Australian English; no em dashes in UI copy; red never on money figures.
 */
(function () {
  'use strict';
  const Q = DbayCore.queries, IMP = DbayCore.importer, PARSE = DbayCore.parse;
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const fdate = (iso, prec) => {
    if (!iso) return '';
    const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
    if (prec === 'year') return String(y);
    if (prec === 'month') return `${MON[m - 1]} ${y}`;
    return `${d} ${MON[m - 1]} ${y}`;
  };
  const money = v => {
    if (v == null || v === '') return '';
    v = Number(v);
    if (v >= 1e6) return `$${(v / 1e6).toFixed(v >= 1e8 ? 0 : v >= 1e7 ? 1 : 2)}m`;
    if (v >= 1e3) return `$${Math.round(v / 1e3).toLocaleString('en-AU')}k`;
    return `$${Math.round(v).toLocaleString('en-AU')}`;
  };
  const moneyFull = v => (v == null ? '' : '$' + Math.round(v).toLocaleString('en-AU'));
  const when = ts => {
    if (!ts) return 'never';
    const d = new Date(String(ts).replace(' ', 'T') + (/[zZ]|\+/.test(ts) ? '' : 'Z'));
    return d.toLocaleString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  };
  const daysSince = ts => ts ? (Date.now() - Date.parse(String(ts).replace(' ', 'T') + 'Z')) / 864e5 : Infinity;
  const short = a => String(a || '').replace(/,\s*Double Bay$/i, '');

  function toast(msg, err) {
    const t = $('toast');
    t.textContent = msg; t.className = err ? 'err' : '';
    clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), err ? 6000 : 3200);
  }

  // ── Palettes ──────────────────────────────────────────────────────────────
  const BANDS = [
    { k: '0-2 yrs', label: 'Sold within 2 years', c: '#3d4fa8' },
    { k: '2-5 yrs', label: '2 to 5 years', c: '#5b7be0' },
    { k: '5-10 yrs', label: '5 to 10 years', c: '#9b7bf0' },
    { k: '10-20 yrs', label: '10 to 20 years', c: '#f5a524' },
    { k: '20+ yrs', label: '20 years or more', c: '#ed1c24' },
    { k: 'No recorded sale', label: 'No recorded sale', c: '#8a8db0' },
    { k: 'Strata', label: 'Strata (many owners)', c: '#4a4870' },
  ];
  const BAND_C = Object.fromEntries(BANDS.map(b => [b.k, b.c]));
  const DA_GROUPS = [
    { k: 'lodged', label: 'Lodged or under assessment', c: '#f5a524', re: /lodged|assess|exhibit|pending|additional information|received|deferred/i },
    { k: 'approved', label: 'Approved', c: '#2dd4bf', re: /approved|determined|upheld|consent/i },
    { k: 'construction', label: 'Under construction', c: '#5ec8f2', re: /construct|commenced|occupation/i },
    { k: 'refused', label: 'Refused', c: '#a78bfa', re: /refused|reject/i },
    { k: 'withdrawn', label: 'Withdrawn', c: '#8a8db0', re: /withdrawn|cancel/i },
    { k: 'other', label: 'Status unknown', c: '#6b6990', re: /.*/ },
  ];
  const daGroup = s => DA_GROUPS.find(g => g.re.test(String(s || ''))) || DA_GROUPS[DA_GROUPS.length - 1];
  const ZONE_C = { E1: '#7b6cf0', MU1: '#2dd4bf', E2: '#5ec8f2', R3: '#f5a524', R2: '#f7c873', RE1: '#4ade80', SP2: '#8a8db0' };
  const PRICE_RAMP = ['#1f3b73', '#1f6fa8', '#22a6c9', '#5fd3c4', '#c8f3e6'];
  const OWNER_TYPES = ['Company', 'Trust', 'Private', 'Government', 'Strata'];

  // ── State ─────────────────────────────────────────────────────────────────
  const S = {
    B: [], byId: new Map(), feats: null, selected: null, mode: 'hold', base: 'night',
    f: { long: false, band: new Set(), owner: new Set(), tenure: new Set(), da: new Set(), y0: null, y1: null, p0: null, p1: null, zone: '', q: '' },
    sort: 'years', touring: false, mapReady: false, sources: {}, drawerTab: 'upload', reviewKind: '',
  };

  // ── Data ──────────────────────────────────────────────────────────────────
  function load() {
    S.B = Q.buildings(Store.db, { withGeometry: true });
    S.byId = new Map(S.B.map(b => [b.id, b]));
    for (const b of S.B) {
      b.geom = b.geometry ? JSON.parse(b.geometry) : null;
      b.daGroups = String(b.da_statuses || '').split(',').filter(Boolean).map(s => daGroup(s).k);
    }
    estimatePositions(S.B);
    S.das = Store.db.prepare(`SELECT d.id, d.da_number, d.status, d.description, d.cost, d.is_past, d.lodged_date, d.determined_date,
        d.lat, d.lng, s.building_id FROM dbay_das d LEFT JOIN dbay_da_sites s ON s.da_id=d.id`).all();
    S.summary = Q.summary(Store.db);
  }

  // Buildings with no footprint and no known point get an approximate
  // position by interpolating street numbers between known neighbours on
  // the same side of the street. Shown as columns, marked approximate.
  // Approximate street lines (number, lng, lat at each end) for the main core
  // streets. Used only where a street has fewer than two buildings with a
  // known position, so a CityScope file on its own still draws a map.
  const STREET_GUIDE = {
    'BAY ST': [[2, 151.24126, -33.87851], [63, 151.24215, -33.8761]],
    'CROSS ST': [[1, 151.2438, -33.8771], [53, 151.24222, -33.87543]],
    'KNOX ST': [[1, 151.24311, -33.87712], [45, 151.24217, -33.87652]],
    'NEW SOUTH HEAD RD': [[302, 151.24168, -33.87808], [481, 151.24459, -33.87747]],
    'TRANSVAAL AVE': [[1, 151.24378, -33.87635], [20, 151.2441, -33.87575]],
  };
  function fromGuide(b, n) {
    const g = STREET_GUIDE[b.street];
    if (!g) return null;
    const [[n0, x0, y0], [n1, x1, y1]] = g;
    const t = (n - n0) / ((n1 - n0) || 1);
    const pt = [x0 + (x1 - x0) * t, y0 + (y1 - y0) * t];
    // Odd and even numbers on opposite sides, about 12 m off the centre line.
    const k = Math.cos(y0 * Math.PI / 180), dx = (x1 - x0) * k, dy = y1 - y0, len = Math.hypot(dx, dy) || 1;
    const side = b.no_lo % 2 ? 1 : -1, off = 12 / 111320;
    return [pt[0] + (-dy / len) * off * side / k, pt[1] + (dx / len) * off * side];
  }
  function estimatePositions(B) {
    const known = B.filter(b => b.geom || b.lat != null).map(b => {
      const c = b.geom ? Sources.centroid(b.geom) : [b.lng, b.lat];
      b.pt = c; b.approx = false;
      return b;
    });
    for (const b of B) {
      if (b.pt) continue;
      b.pt = null; b.approx = true;
      if (!b.street || b.no_lo == null) continue;
      const n = (b.no_lo + (b.no_hi || b.no_lo)) / 2;
      let pts = known.filter(k => k.street === b.street && k.no_lo != null && (k.no_lo % 2) === (b.no_lo % 2));
      if (pts.length < 2) pts = known.filter(k => k.street === b.street && k.no_lo != null);
      if (pts.length < 2) { const g = fromGuide(b, n); if (g) { b.pt = g; continue; } }
      if (!pts.length) continue;
      const kn = k => (k.no_lo + (k.no_hi || k.no_lo)) / 2;
      pts.sort((a, c) => kn(a) - kn(c));
      if (pts.length === 1) { b.pt = pts[0].pt.slice(); continue; }
      let lo = pts.filter(k => kn(k) <= n).pop(), hi = pts.find(k => kn(k) >= n);
      if (!lo) { lo = pts[0]; hi = pts[1]; } else if (!hi) { hi = pts[pts.length - 1]; lo = pts[pts.length - 2]; }
      const span = kn(hi) - kn(lo) || 1;
      let t = (n - kn(lo)) / span;
      t = Math.max(-1.5, Math.min(2.5, t));
      b.pt = [lo.pt[0] + (hi.pt[0] - lo.pt[0]) * t, lo.pt[1] + (hi.pt[1] - lo.pt[1]) * t];
    }
  }

  const matches = b => {
    const f = S.f;
    if (f.long && !b.long_held) return false;
    if (f.band.size && !f.band.has(b.hold_band)) return false;
    if (f.owner.size && !f.owner.has(b.owner_type || 'Private')) return false;
    if (f.tenure.size && !f.tenure.has(b.tenure === 'Strata' ? 'Strata' : 'Freehold')) return false;
    if (f.da.size && !b.daGroups.some(g => f.da.has(g))) return false;
    const y = b.last_sale_date ? +b.last_sale_date.slice(0, 4) : null;
    if (f.y0 && (!y || y < f.y0)) return false;
    if (f.y1 && (!y || y > f.y1)) return false;
    if (f.p0 && (!b.last_sale_price || b.last_sale_price < f.p0 * 1e6)) return false;
    if (f.p1 && (!b.last_sale_price || b.last_sale_price > f.p1 * 1e6)) return false;
    if (f.zone && b.zone !== f.zone) return false;
    return true;
  };

  // ── Visual encoding per mode ──────────────────────────────────────────────
  function rampColour(ramp, t) {
    t = Math.max(0, Math.min(1, t));
    const i = Math.min(ramp.length - 2, Math.floor(t * (ramp.length - 1))), f = t * (ramp.length - 1) - i;
    const h = s => [1, 3, 5].map(j => parseInt(s.slice(j, j + 2), 16));
    const a = h(ramp[i]), c = h(ramp[i + 1]);
    return '#' + a.map((v, j) => Math.round(v + (c[j] - v) * f).toString(16).padStart(2, '0')).join('');
  }
  function encode(b) {
    if (S.mode === 'price') {
      if (!b.last_sale_price) return { c: '#4a4870', h: 4 };
      const t = (Math.log10(b.last_sale_price) - 6) / 2.2;
      return { c: rampColour(PRICE_RAMP, t), h: 6 + Math.max(0, t) * 60 };
    }
    if (S.mode === 'envelope') {
      return { c: ZONE_C[b.zone] || '#6b6990', h: b.height_m ? Number(b.height_m) : 3 };
    }
    if (S.mode === 'da') {
      if (!b.daGroups.length) return { c: '#3a3760', h: 4 };
      const g = DA_GROUPS.find(x => b.daGroups.includes(x.k));
      return { c: g.c, h: 8 + 12 * Math.min(6, b.da_count) };
    }
    const c = BAND_C[b.hold_band] || '#8a8db0';
    if (b.tenure === 'Strata') return { c, h: 9 };
    if (b.years_held == null) return { c, h: 5 };
    return { c, h: 6 + Math.min(45, b.years_held) * 1.25 };
  }

  function buildingFC() {
    const feats = [];
    for (const b of S.B) {
      const geom = b.geom || (b.pt ? Sources.square(b.pt, b.approx ? 7 : 9) : null);
      if (!geom) continue;
      const e = encode(b);
      feats.push({ type: 'Feature', id: b.id, geometry: geom,
        properties: { id: b.id, c: e.c, h: e.h, m: matches(b) ? 1 : 0, council: b.council_owned ? 1 : 0, approx: b.geom ? 0 : 1 } });
    }
    return { type: 'FeatureCollection', features: feats };
  }

  function daFC() {
    const groups = new Map();
    for (const d of S.das) {
      if (d.is_past) continue;
      const b = d.building_id ? S.byId.get(d.building_id) : null;
      const pt = b && b.pt ? b.pt : (d.lng != null ? [d.lng, d.lat] : null);
      if (!pt) continue;
      const g = daGroup(d.status);
      if (S.f.da.size && !S.f.da.has(g.k)) continue;
      const key = pt.join(',');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ d, g, pt, b });
    }
    const feats = [];
    for (const list of groups.values()) {
      list.forEach((x, i) => {
        const r = list.length > 1 ? 0.000055 : 0, a = (i / list.length) * Math.PI * 2;
        feats.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [x.pt[0] + Math.cos(a) * r * 1.2, x.pt[1] + Math.sin(a) * r] },
          properties: { id: x.d.id, bid: x.b ? x.b.id : null, c: x.g.c, cost: x.d.cost || 0, label: x.d.da_number, status: x.d.status } });
      });
    }
    return { type: 'FeatureCollection', features: feats };
  }

  // ── Map ───────────────────────────────────────────────────────────────────
  const OFM = 'https://tiles.openfreemap.org';
  const NSW_IMAGERY = 'https://maps.six.nsw.gov.au/arcgis/rest/services/public/NSW_Imagery/MapServer/tile/{z}/{y}/{x}';
  const ESRI_IMAGERY = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
  const HOME = { center: [151.2424, -33.8781], zoom: 16.55, pitch: 60, bearing: -24 };
  let map, styleCache = null;

  async function vectorStyle() {
    if (styleCache) return JSON.parse(JSON.stringify(styleCache));
    const r = await fetch(`${OFM}/styles/positron`);
    if (!r.ok) throw new Error('style ' + r.status);
    styleCache = await r.json();
    return JSON.parse(JSON.stringify(styleCache));
  }
  function nightify(st) {
    for (const l of st.layers) {
      const id = l.id.toLowerCase(), p = l.paint = l.paint || {};
      if (l.type === 'background') p['background-color'] = '#0d0b24';
      else if (l.type === 'fill') {
        p['fill-color'] = /water/.test(id) ? '#091634' : /park|wood|grass|landcover|landuse/.test(id) ? '#121030' : '#15123a';
        delete p['fill-pattern'];
      } else if (l.type === 'line') {
        p['line-color'] = /water|river/.test(id) ? '#0e1d44' : /boundary|admin/.test(id) ? '#3a3870' : /motorway|trunk|primary/.test(id) ? '#3d3a78' : '#28265a';
      } else if (l.type === 'symbol') {
        if (l.layout && l.layout['text-field']) { p['text-color'] = '#8a8db0'; p['text-halo-color'] = '#0d0b24'; p['text-halo-width'] = 1.2; }
        if (l.layout && l.layout['icon-image']) p['icon-opacity'] = 0.6;
      }
    }
    return st;
  }
  async function styleFor(kind) {
    const blank = { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': kind === 'day' ? '#e9eaf0' : '#0d0b24' } }] };
    try {
      if (kind === 'aerial') {
        const st = await vectorStyle().catch(() => null);
        return {
          version: 8, glyphs: st ? st.glyphs : undefined,
          sources: {
            esri: { type: 'raster', tiles: [ESRI_IMAGERY], tileSize: 256, maxzoom: 19, attribution: 'Imagery © Esri and its data providers' },
            nsw: { type: 'raster', tiles: [NSW_IMAGERY], tileSize: 256, maxzoom: 21, attribution: '© Spatial Services NSW (CC BY 4.0)' },
            ...(st ? { openmaptiles: st.sources.openmaptiles } : {}),
          },
          layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#0d0b24' } },
            { id: 'esri', type: 'raster', source: 'esri' }, { id: 'nsw', type: 'raster', source: 'nsw' }],
        };
      }
      const st = await vectorStyle();
      st.layers = st.layers.filter(l => !/building/i.test(l.id));
      return kind === 'night' ? nightify(st) : st;
    } catch (e) {
      console.warn('Base map unavailable', e);
      S.baseFailed = true;
      return blank;
    }
  }

  async function initMap() {
    map = new maplibregl.Map({
      container: 'map', style: await styleFor(S.base), center: [151.2424, -33.8781], zoom: 14.6, pitch: 20, bearing: 0,
      maxPitch: 78, antialias: true, attributionControl: { compact: true }, hash: false,
    });
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
    map.on('style.load', addLayers);
    // 'style.load' rather than 'load': 'load' waits for every tile, and an
    // unreachable tile server would hold back the opening camera move.
    map.on('error', e => { if (e && e.error) console.debug('map error', e.error.message); });
    map.once('style.load', () => {
      S.mapReady = true;
      const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
      const fit = fitView();
      if (reduce) map.jumpTo(fit); else map.flyTo({ ...fit, duration: 3200, essential: true });
    });
    wireMapEvents();
  }

  function fitView() {
    const pts = S.B.filter(b => b.pt).map(b => b.pt);
    if (pts.length < 3) return HOME;
    const lng = pts.map(p => p[0]).sort((a, b) => a - b), lat = pts.map(p => p[1]).sort((a, b) => a - b);
    const q = (a, f) => a[Math.floor((a.length - 1) * f)];
    // Leave room for the sidebar on wide screens.
    const padding = innerWidth > 820 ? { left: 330, top: 40, right: 0, bottom: 0 } : { left: 0, top: 40, right: 0, bottom: 0 };
    return { ...HOME, zoom: innerWidth < 600 ? 15.85 : HOME.zoom, padding, center: [(q(lng, .1) + q(lng, .9)) / 2, (q(lat, .1) + q(lat, .9)) / 2] };
  }

  function firstSymbol() { const l = map.getStyle().layers.find(x => x.type === 'symbol'); return l ? l.id : undefined; }

  function addLayers() {
    const before = firstSymbol();
    try {
      map.setSky({ 'sky-color': '#120f33', 'horizon-color': '#2c2a57', 'fog-color': '#0d0b24', 'sky-horizon-blend': 0.55, 'horizon-fog-blend': 0.7, 'fog-ground-blend': 0.25 });
    } catch (e) { /* older renderer */ }
    map.setLight({ anchor: 'viewport', color: '#ffffff', intensity: 0.38, position: [1.4, 205, 35] });

    // Context buildings from OpenStreetMap (OpenFreeMap vector tiles). Skipped
    // when the base map could not be reached: a dead source would stop the map
    // from ever reporting that it has loaded.
    if (!map.getSource('openmaptiles') && !S.baseFailed) {
      try { map.addSource('openmaptiles', { type: 'vector', url: `${OFM}/planet` }); } catch (e) { /* offline */ }
    }
    if (map.getSource('openmaptiles')) {
      map.addLayer({ id: 'ctx-3d', type: 'fill-extrusion', source: 'openmaptiles', 'source-layer': 'building', minzoom: 14,
        paint: {
          'fill-extrusion-color': S.base === 'day' ? '#cfd2de' : S.base === 'aerial' ? '#e8e8f0' : '#24214d',
          'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 8],
          'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
          'fill-extrusion-opacity': S.base === 'aerial' ? 0.35 : 0.7,
        } }, before);
    }

    map.addSource('core', { type: 'geojson', data: coreFC() });
    map.addLayer({ id: 'core-glow', type: 'line', source: 'core', paint: { 'line-color': '#ed1c24', 'line-width': 9, 'line-blur': 7, 'line-opacity': 0.45 } }, before);
    map.addLayer({ id: 'core-line', type: 'line', source: 'core', paint: { 'line-color': '#ff5a60', 'line-width': 1.6, 'line-dasharray': [2, 1.5] } }, before);

    map.addSource('bld', { type: 'geojson', data: S.feats || { type: 'FeatureCollection', features: [] }, promoteId: 'id' });
    map.addLayer({ id: 'bld-ghost', type: 'fill-extrusion', source: 'bld', filter: ['==', ['get', 'm'], 0],
      paint: { 'fill-extrusion-color': S.base === 'day' ? '#b9bccb' : '#302d5c', 'fill-extrusion-height': 2.5, 'fill-extrusion-opacity': 0.75 } }, before);
    map.addLayer({ id: 'bld-3d', type: 'fill-extrusion', source: 'bld', filter: ['==', ['get', 'm'], 1],
      paint: {
        'fill-extrusion-color': ['case', ['boolean', ['feature-state', 'sel'], false], '#ffffff',
          ['boolean', ['feature-state', 'hover'], false], '#dcdaf5', ['get', 'c']],
        'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], 14, 0, 15.2, ['get', 'h']],
        'fill-extrusion-base': 0, 'fill-extrusion-opacity': 0.92, 'fill-extrusion-vertical-gradient': true,
      } }, before);
    map.addLayer({ id: 'bld-council', type: 'line', source: 'bld', filter: ['==', ['get', 'council'], 1],
      layout: { visibility: $('t-council').checked ? 'visible' : 'none' }, paint: { 'line-color': '#4ade80', 'line-width': 3 } }, before);
    map.addLayer({ id: 'bld-sel-line', type: 'line', source: 'bld', filter: ['==', ['get', 'id'], S.selected || -1],
      paint: { 'line-color': '#ffffff', 'line-width': 10, 'line-blur': 8, 'line-opacity': 0.8 } }, before);
    if (S.selected) map.setFeatureState({ source: 'bld', id: S.selected }, { sel: true });

    map.addSource('das', { type: 'geojson', data: daFC() });
    map.addLayer({ id: 'da-halo', type: 'circle', source: 'das', layout: { visibility: $('t-das').checked ? 'visible' : 'none' },
      paint: { 'circle-color': ['get', 'c'], 'circle-opacity': 0.25, 'circle-blur': 0.6, 'circle-pitch-alignment': 'map',
        'circle-radius': ['interpolate', ['linear'], ['get', 'cost'], 0, 10, 5e6, 16, 2e7, 24, 1e8, 34] } });
    map.addLayer({ id: 'da-dot', type: 'circle', source: 'das', layout: { visibility: $('t-das').checked ? 'visible' : 'none' },
      paint: { 'circle-color': ['get', 'c'], 'circle-stroke-color': '#0d0b24', 'circle-stroke-width': 1.5, 'circle-pitch-alignment': 'map',
        'circle-radius': ['interpolate', ['linear'], ['get', 'cost'], 0, 4.5, 5e6, 6.5, 2e7, 9, 1e8, 13] } });
    applyToggles();
  }

  function coreFC() {
    const fc = Sources.coreBoundary(Store.db);
    return fc || { type: 'FeatureCollection', features: [] };
  }

  function refreshMap() {
    S.feats = buildingFC();
    if (!S.mapReady && !map) return;
    const src = map && map.getSource('bld');
    if (src) src.setData(S.feats);
    const d = map && map.getSource('das');
    if (d) d.setData(daFC());
    const c = map && map.getSource('core');
    if (c) c.setData(coreFC());
  }

  function applyToggles() {
    const vis = (ids, on) => ids.forEach(id => map.getLayer(id) && map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none'));
    vis(['da-halo', 'da-dot'], $('t-das').checked);
    vis(['ctx-3d'], $('t-context').checked);
    vis(['core-glow', 'core-line'], $('t-boundary').checked);
    vis(['bld-council'], $('t-council').checked);
  }

  function setSelected(id) {
    const prev = S.selected;
    S.selected = id;
    if (!map || !map.getSource('bld')) return;
    if (prev) map.setFeatureState({ source: 'bld', id: prev }, { sel: false });
    if (id) map.setFeatureState({ source: 'bld', id }, { sel: true });
    map.setFilter('bld-sel-line', ['==', ['get', 'id'], id || -1]);
  }

  let hoverId = null;
  function wireMapEvents() {
    const tip = $('tip');
    const showTip = (e, html) => { tip.innerHTML = html; tip.classList.remove('hidden'); tip.style.left = (e.originalEvent.clientX + 14) + 'px'; tip.style.top = (e.originalEvent.clientY + 14) + 'px'; };
    const hideTip = () => tip.classList.add('hidden');
    for (const layer of ['bld-3d', 'bld-ghost']) {
      map.on('mousemove', layer, e => {
        const f = e.features[0]; if (!f) return;
        map.getCanvas().style.cursor = 'pointer';
        if (hoverId !== f.id) {
          if (hoverId != null) map.setFeatureState({ source: 'bld', id: hoverId }, { hover: false });
          hoverId = f.id; map.setFeatureState({ source: 'bld', id: hoverId }, { hover: true });
        }
        const b = S.byId.get(f.properties.id);
        if (b) showTip(e, `<b>${esc(short(b.address))}</b><span>${esc(b.building_name || '')}${b.building_name ? '<br>' : ''}${b.tenure === 'Strata' ? 'Strata' : b.years_held != null ? `Held ${b.years_held.toFixed(1)} years, last sold ${esc(money(b.last_sale_price) || 'price undisclosed')}` : 'No recorded sale'}${f.properties.approx ? '<br>Approximate position' : ''}</span>`);
      });
      map.on('mouseleave', layer, () => {
        map.getCanvas().style.cursor = '';
        if (hoverId != null) map.setFeatureState({ source: 'bld', id: hoverId }, { hover: false });
        hoverId = null; hideTip();
      });
      map.on('click', layer, e => { const f = e.features[0]; if (f) select(f.properties.id, { fly: false }); });
    }
    map.on('mousemove', 'da-dot', e => {
      const p = e.features[0].properties; map.getCanvas().style.cursor = 'pointer';
      showTip(e, `<b>DA ${esc(p.label)}</b><span>${esc(p.status)}${p.cost ? `<br>Est. cost ${esc(money(p.cost))}` : ''}</span>`);
    });
    map.on('mouseleave', 'da-dot', () => { map.getCanvas().style.cursor = ''; hideTip(); });
    map.on('click', 'da-dot', e => { const p = e.features[0].properties; if (p.bid) select(p.bid, { fly: false, focus: 'das' }); });
    map.on('dragstart', () => { if (S.touring) stopTour(); });
  }

  function flyTo(b, opts = {}) {
    if (!b || !b.pt || !map) return;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const mobile = innerWidth < 900;
    const cam = { center: b.pt, zoom: opts.zoom || 18.1, pitch: 62, bearing: opts.bearing != null ? opts.bearing : map.getBearing(),
      padding: mobile ? { bottom: innerHeight * 0.45, top: 60 } : { right: 440, left: 330, top: 60 }, essential: true };
    if (reduce) map.jumpTo(cam); else map.flyTo({ ...cam, duration: opts.duration || 1800, curve: 1.5 });
  }

  // ── Sidebar ───────────────────────────────────────────────────────────────
  function renderKpis() {
    const vis = S.B.filter(matches);
    const lh = vis.filter(b => b.long_held).length;
    const activeDAs = S.das.filter(d => !d.is_past && /lodged|assess/.test(daGroup(d.status).k)).length;
    $('kpis').innerHTML = `
      <div class="kpi"><b>${vis.length}</b><span>buildings shown of ${S.B.length}</span></div>
      <div class="kpi hot"><b>${lh}</b><span>long-held targets</span></div>
      <div class="kpi"><b>${activeDAs}</b><span>DAs in play</span></div>`;
  }

  function renderLegend() {
    const L = $('legend');
    const count = pred => S.B.filter(b => matches(b) && pred(b)).length;
    if (S.mode === 'hold') {
      L.innerHTML = BANDS.map(b => `<div class="lg-row"><i style="background:${b.c}"></i>${esc(b.label)}<em>${count(x => x.hold_band === b.k)}</em></div>`).join('')
        + `<div class="lg-note">Height grows with years held, so long-held sites stand tallest.</div>`;
    } else if (S.mode === 'price') {
      L.innerHTML = `<div class="lg-ramp" style="background:linear-gradient(90deg,${PRICE_RAMP.join(',')})"></div>
        <div class="lg-row"><span>$1m</span><span style="margin-left:auto">$10m</span><span style="margin-left:auto">$150m+</span></div>
        <div class="lg-row"><i style="background:#4a4870"></i>No disclosed price<em>${count(b => !b.last_sale_price)}</em></div>
        <div class="lg-note">Last whole-building sale. Height and colour scale with price.</div>`;
    } else if (S.mode === 'envelope') {
      const zones = [...new Set(S.B.map(b => b.zone).filter(Boolean))].sort();
      L.innerHTML = zones.map(z => `<div class="lg-row"><i style="background:${ZONE_C[z] || '#6b6990'}"></i>${esc(z)}<em>${count(b => b.zone === z)}</em></div>`).join('')
        + `<div class="lg-note">Each site is drawn to its LEP maximum building height, beside the existing buildings, to show the envelope.</div>`;
    } else {
      L.innerHTML = DA_GROUPS.slice(0, 5).map(g => `<div class="lg-row"><i style="background:${g.c}"></i>${esc(g.label)}<em>${count(b => b.daGroups.includes(g.k))}</em></div>`).join('')
        + `<div class="lg-note">Colour is the most active current DA; height grows with the number of DAs. Markers are sized by estimated cost of works.</div>`;
    }
  }

  function renderChips() {
    const chip = (set, k, label, colour) => `<button data-k="${esc(k)}" class="${set.has(k) ? 'on' : ''}" aria-pressed="${set.has(k)}">${colour ? `<i style="background:${colour}"></i>` : ''}${esc(label)}</button>`;
    $('f-band').innerHTML = BANDS.map(b => chip(S.f.band, b.k, b.k === 'No recorded sale' ? 'No sale' : b.k.replace(' yrs', ''), b.c)).join('');
    $('f-owner').innerHTML = OWNER_TYPES.map(o => chip(S.f.owner, o, o)).join('');
    $('f-tenure').innerHTML = ['Freehold', 'Strata'].map(o => chip(S.f.tenure, o, o)).join('');
    $('f-da').innerHTML = DA_GROUPS.slice(0, 5).map(g => chip(S.f.da, g.k, g.label.replace(' or under assessment', ''), g.c)).join('');
    const zones = [...new Set(S.B.map(b => b.zone).filter(Boolean))].sort();
    $('f-zone').innerHTML = `<option value="">Any zone</option>` + zones.map(z => `<option ${S.f.zone === z ? 'selected' : ''}>${esc(z)}</option>`).join('');
  }

  function sorted(list) {
    const by = {
      years: (a, b) => (b.years_held ?? -1) - (a.years_held ?? -1),
      recent: (a, b) => String(b.last_sale_date || '').localeCompare(String(a.last_sale_date || '')),
      price: (a, b) => (b.last_sale_price || 0) - (a.last_sale_price || 0),
      address: (a, b) => String(a.street).localeCompare(String(b.street)) || (a.no_lo || 0) - (b.no_lo || 0),
    }[S.sort];
    return list.slice().sort(by);
  }
  function renderList() {
    const vis = sorted(S.B.filter(matches));
    $('list-title').textContent = `${vis.length} building${vis.length === 1 ? '' : 's'}`;
    const show = vis.slice(0, 250);
    $('list').innerHTML = show.map(b => `<button class="row${S.selected === b.id ? ' sel' : ''}" data-id="${b.id}">
        <i style="background:${encode(b).c}"></i>
        <span><b>${esc(short(b.address))}</b><small>${esc(b.building_name || ownerShort(b))}</small></span>
        <span class="yr">${b.tenure === 'Strata' ? '<small>Strata</small>' : b.years_held != null ? `${b.years_held.toFixed(0)}<small>yrs</small>` : '<small>No sale</small>'}</span>
      </button>`).join('') + (vis.length > show.length ? `<div class="more">${vis.length - show.length} more. Narrow the filters to see them.</div>` : '')
      + (!S.B.length ? `<div class="more">No buildings yet. Open Data to upload a CityScope export.</div>` : '');
  }
  const ownerShort = b => String(b.owner || '').split(/[.,;]/)[0].slice(0, 60);

  function renderAll() {
    renderKpis(); renderLegend(); renderList();
    refreshMap();
    const n = S.summary ? S.summary.review_open : 0;
    $('review-count').textContent = n; $('review-count').classList.toggle('hidden', !n);
    $('new-dot').classList.toggle('hidden', !whatsNew().length);
  }

  // ── Building panel ────────────────────────────────────────────────────────
  function select(id, opts = {}) {
    const b = S.byId.get(id);
    if (!b) return;
    setSelected(id);
    renderPanel(id, opts.focus);
    if (opts.fly !== false || !b.geom) flyTo(b);
    else if (innerWidth < 900) flyTo(b);
    document.querySelectorAll('.row.sel').forEach(r => r.classList.remove('sel'));
    const row = document.querySelector(`.row[data-id="${id}"]`); if (row) row.classList.add('sel');
    if (innerWidth < 900) $('side').classList.remove('open');
  }

  function renderPanel(id, focus) {
    const d = Q.building(Store.db, id);
    if (!d) return;
    const b = S.byId.get(id) || {};
    const last = d.sales.find(s => !s.is_partial && !s.is_strata_lot && s.sale_date);
    const lotdp = d.lot_dp || d.titles.map(t => t.rpd).filter(Boolean).slice(0, 6).join('; ') || d.plans || '';
    const pill = (t, cls) => `<span class="pill ${cls || ''}">${esc(t)}</span>`;
    const activeDAs = d.das.filter(x => !x.is_past);
    const sales = d.sales.map(s => `<li class="${s.is_partial ? 'partial' : s.is_strata_lot ? 'lot' : ''}">
        <div class="tl-top"><span class="tl-date">${esc(fdate(s.sale_date, s.date_precision) || 'Date not recorded')}</span><span class="tl-price">${esc(moneyFull(s.price) || 'Undisclosed')}</span></div>
        <div class="tl-meta">${s.buyer ? `To ${esc(s.buyer)}` : 'Buyer not recorded'}${s.vendor ? `. From ${esc(s.vendor)}` : ''}</div>
        ${s.agent ? `<div class="tl-meta">${esc(s.agent)}</div>` : ''}
        <div class="tl-src">${esc(s.source)}${s.off_market ? ', off-market' : ''}${s.is_partial ? ', part share (not counted as last sale)' : ''}${s.is_strata_lot ? ', strata lot' : ''}${s.corroborated_by ? `, confirmed by ${esc(s.corroborated_by)}` : ''}${s.notes ? `. ${esc(s.notes)}` : ''}</div>
        ${s.source_text ? `<details class="src-text"><summary>Source text</summary><p>${esc(s.source_text)}</p></details>` : ''}
      </li>`).join('');
    const das = d.das.map(x => {
      const g = daGroup(x.status);
      return `<div class="da" style="border-color:${g.c}">
        <div class="da-top"><span class="da-no">DA ${esc(x.da_number)}</span><span class="pill" style="background:${g.c}33;color:#fff">${esc(x.status)}</span>${x.is_past ? pill('Past proposal') : ''}</div>
        <p>${esc(x.description || 'No description recorded')}</p>
        <div class="tl-src">${x.lodged_date ? `Lodged ${esc(fdate(x.lodged_date, 'month'))}` : ''}${x.determined_date ? `. Determined ${esc(fdate(x.determined_date, 'month'))}` : ''}${x.cost ? `. Est. cost ${esc(moneyFull(x.cost))}` : ''}. Source: ${esc(x.source)}.
          <a href="${esc(x.portal_url || 'https://www.planningportal.nsw.gov.au/')}" target="_blank" rel="noopener">Planning Portal</a></div>
      </div>`;
    }).join('');
    const rp = d.rp_records.filter(r => r.sale_date).slice(0, 40);
    const hero = d.tenure === 'Strata'
      ? `<div><b>${d.titles.filter(t => t.record_type === 'Strata lot').length || d.lots_in_export || '–'}</b><span>strata lots recorded</span></div>`
      : `<div class="${b.long_held ? 'target' : ''}"><b>${b.years_held != null ? b.years_held.toFixed(1) : '–'}</b><span>years held</span></div>`;
    $('panel-body').innerHTML = `
      <div class="p-kicker">${esc(d.building_name || (d.tenure === 'Strata' ? 'Strata building' : 'Building'))}</div>
      <h2 class="p-title">${esc(short(d.address))}</h2>
      <div class="p-sub">Double Bay NSW 2028</div>
      <div class="pills">
        ${b.long_held ? pill('Long-held target', 'target') : ''}
        ${pill(d.tenure === 'Strata' ? 'Strata' : 'Freehold')}
        ${d.zone ? pill(`Zone ${d.zone}${d.zone_source_code && d.zone_source_code !== d.zone ? ` (was ${d.zone_source_code})` : ''}`) : ''}
        ${d.heritage ? pill('Heritage', 'warn') : ''}
        ${d.council_owned ? pill('Council-owned', 'ok') : ''}
        ${activeDAs.length ? pill(`${activeDAs.length} current DA${activeDAs.length > 1 ? 's' : ''}`, 'warn') : ''}
        ${b.approx ? pill('Approximate position') : ''}
      </div>
      <div class="hero">
        ${hero}
        <div><b>${esc(money(last && last.price) || '–')}</b><span>last sale${last ? `, ${esc(fdate(last.sale_date, last.date_precision))}` : ''}</span></div>
        <div><b>${d.site_area ? Math.round(d.site_area).toLocaleString('en-AU') : '–'}</b><span>site area m²</span></div>
      </div>
      <dl class="facts">
        <dt>Lot / DP</dt><dd>${esc(lotdp || 'Not recorded')}</dd>
        <dt>FSR</dt><dd>${d.fsr ? esc(d.fsr) + ':1' : 'Not recorded'}</dd>
        <dt>Height limit</dt><dd>${d.height_m ? esc(d.height_m) + ' m' : 'Not recorded'}</dd>
        <dt>Heritage</dt><dd>${esc(d.heritage || 'None recorded')}</dd>
        ${d.tenants ? `<dt>Tenants</dt><dd>${esc(d.tenants)}</dd>` : ''}
        ${d.managing_agent ? `<dt>Managing agent</dt><dd>${esc(d.managing_agent)}</dd>` : ''}
      </dl>
      <div class="p-sec"><h4>Current owner</h4>
        <div class="owner">${esc(d.owner || 'Not recorded')}
          <div class="src">${esc(d.owner_type || '')}${d.owner_type ? '. ' : ''}Source: ${esc(d.owner_source || 'none')}${d.owner_updated_at ? `, ${esc(when(d.owner_updated_at))}` : ''}${last ? `. Acquired ${esc(fdate(last.sale_date, last.date_precision))}${last.price ? ` for ${esc(moneyFull(last.price))}` : ''} (${esc(last.source)})` : ''}</div></div>
      </div>
      <div class="actions">
        <button class="btn sm" data-act="title">Order title search</button>
        <button class="btn sm" data-act="note">Add note</button>
        <button class="btn sm" data-act="sale">Add off-market sale</button>
        <button class="btn sm" data-act="orbit">Orbit</button>
        <button class="btn sm" data-act="print">Save as PDF</button>
      </div>
      <div class="p-sec"><h4>Sales history <small>${d.sales.length}</small></h4>
        ${d.sales.length ? `<ul class="timeline">${sales}</ul>` : '<div class="muted">No sales recorded.</div>'}</div>
      <div class="p-sec" id="sec-das"><h4>Development applications <small>${d.das.length}</small></h4>${das || '<div class="muted">None recorded.</div>'}</div>
      ${d.description ? `<div class="p-sec"><h4>Description</h4><div class="muted">${esc(d.description)}</div></div>` : ''}
      <div class="p-sec"><h4>Notes <small>${d.notes.length}</small></h4><div class="notes">${d.notes.map(n => `<div class="note">${esc(n.note)}<small>${esc(when(n.created_at))}</small></div>`).join('') || '<div class="muted">No notes yet.</div>'}</div></div>
      ${rp.length ? `<div class="p-sec"><h4>RP Data records <small>${d.rp_records.length}</small></h4>
        <table class="mini"><thead><tr><th>Address</th><th>Sold</th><th class="n">Price</th></tr></thead><tbody>
        ${rp.map(r => `<tr><td>${esc(r.address)}<div class="muted">${esc(r.property_type || '')}</div></td><td>${esc(fdate(r.sale_date))}</td><td class="n">${esc(moneyFull(r.sale_price) || 'Undisclosed')}</td></tr>`).join('')}
        </tbody></table><div class="muted" style="font-size:11.5px;margin-top:6px">Owner names in RP Data are surnames only and never replace the CityScope owner.</div></div>` : ''}
      ${d.review_open ? `<div class="p-sec note-box">${d.review_open} open review item(s) for this building. Open Data, then Review.</div>` : ''}`;
    $('panel').classList.remove('hidden');
    $('panel').scrollTop = 0;
    $('panel-body').querySelectorAll('[data-act]').forEach(btn => btn.addEventListener('click', () => panelAction(btn.dataset.act, d)));
    if (focus === 'das') { const s = $('sec-das'); if (s) s.scrollIntoView({ block: 'start' }); }
  }

  async function panelAction(act, d) {
    if (act === 'title') {
      const ref = d.lot_dp || d.titles.map(t => t.rpd).filter(Boolean).join('; ') || d.plans || '';
      try { await navigator.clipboard.writeText(ref); toast(`Copied ${ref || 'address'} for the title search`); } catch (e) { toast(`Lot/DP: ${ref}`); }
      modal(`<h3>Order title search</h3>
        <p class="muted">Lot/DP for ${esc(short(d.address))}: <b style="color:#fff">${esc(ref || 'not recorded')}</b> (copied). Paste it into your title search provider. Nothing is ordered automatically.</p>
        <div class="modal-actions">
          <a class="btn sm" href="https://www.infotrack.com.au/" target="_blank" rel="noopener">Open InfoTrack</a>
          <a class="btn sm" href="https://www.nswlrs.com.au/" target="_blank" rel="noopener">Open NSW LRS</a>
          <button class="btn sm solid" data-close>Done</button></div>`);
    } else if (act === 'note') {
      modal(`<h3>Add note</h3><label><span>${esc(short(d.address))}</span><textarea id="m-note" placeholder="Call notes, owner intentions, leasing intel"></textarea></label>
        <div class="modal-actions"><button class="btn sm" data-close>Cancel</button><button class="btn sm solid" id="m-save">Save note</button></div>`);
      $('m-note').focus();
      $('m-save').onclick = () => {
        try { Q.addNote(Store.db, d.id, $('m-note').value); Store.changed(); closeModal(); reload(d.id); toast('Note saved'); } catch (e) { toast(e.message, true); }
      };
    } else if (act === 'sale') {
      modal(`<h3>Add off-market sale</h3>
        <label><span>Sale date</span><input type="date" id="m-date" required></label>
        <label><span>Price (leave blank if undisclosed)</span><input id="m-price" inputmode="decimal" placeholder="$12,500,000"></label>
        <label><span>Buyer</span><input id="m-buyer"></label>
        <label><span>Vendor</span><input id="m-vendor"></label>
        <label><span>Agents</span><input id="m-agent"></label>
        <label><span>Notes and source</span><textarea id="m-notes" placeholder="How the team knows about it"></textarea></label>
        <div class="modal-actions"><button class="btn sm" data-close>Cancel</button><button class="btn sm solid" id="m-save">Save sale</button></div>`);
      $('m-save').onclick = () => {
        try {
          Q.addManualSale(Store.db, d.id, { sale_date: $('m-date').value, price: $('m-price').value, buyer: $('m-buyer').value, vendor: $('m-vendor').value, agent: $('m-agent').value, notes: $('m-notes').value, off_market: true });
          Store.changed(); closeModal(); reload(d.id); toast('Sale added');
        } catch (e) { toast(e.message, true); }
      };
    } else if (act === 'orbit') {
      orbit(S.byId.get(d.id));
    } else if (act === 'print') {
      window.print();
    }
  }

  let orbitRaf = null;
  function orbit(b) {
    if (!b || !b.pt) return;
    stopOrbit();
    flyTo(b, { zoom: 18.4 });
    map.once('moveend', () => {
      let last = performance.now();
      const spin = t => { map.setBearing(map.getBearing() + (t - last) * 0.012); last = t; orbitRaf = requestAnimationFrame(spin); };
      orbitRaf = requestAnimationFrame(spin);
      const stop = () => { stopOrbit(); map.off('mousedown', stop); map.off('touchstart', stop); map.off('wheel', stop); };
      map.on('mousedown', stop); map.on('touchstart', stop); map.on('wheel', stop);
    });
  }
  function stopOrbit() { if (orbitRaf) cancelAnimationFrame(orbitRaf); orbitRaf = null; }

  function reload(keepId) {
    const had = S.B.length;
    load(); renderChips(); renderAll();
    // First data on an empty map: sweep in to the core.
    if (!had && S.B.length && map && S.mapReady) map.flyTo({ ...fitView(), duration: 2600, essential: true });
    if (keepId && S.byId.has(keepId)) renderPanel(keepId);
  }

  // ── Tour of long-held targets ─────────────────────────────────────────────
  let tourTimer = null;
  function startTour() {
    const list = sorted(S.B.filter(b => matches(b) && b.long_held && b.pt)).slice(0, 15);
    if (!list.length) { toast('No long-held sites on the map with the current filters'); return; }
    S.touring = true; let i = 0;
    $('tour-bar').classList.remove('hidden');
    const step = () => {
      if (!S.touring) return;
      const b = list[i % list.length];
      $('tour-label').textContent = `${i % list.length + 1} of ${list.length}: ${short(b.address)}, held ${b.years_held.toFixed(0)} years`;
      select(b.id, { fly: false });
      flyTo(b, { bearing: (map.getBearing() + 55) % 360, duration: 3800, zoom: 17.9 });
      i++;
      tourTimer = setTimeout(step, 6500);
    };
    step();
  }
  function stopTour() { S.touring = false; clearTimeout(tourTimer); $('tour-bar').classList.add('hidden'); }

  // ── Search ────────────────────────────────────────────────────────────────
  function search(q) {
    q = q.trim().toLowerCase();
    const out = $('q-results');
    if (!q) { out.classList.add('hidden'); return; }
    const hits = [];
    for (const b of S.B) {
      const hay = [b.address, b.building_name, b.owner, b.plans, b.lot_dp, b.tenants].join(' ').toLowerCase();
      if (hay.includes(q)) hits.push({ id: b.id, t: short(b.address), s: b.building_name || ownerShort(b) });
    }
    for (const d of S.das) {
      if (String(d.da_number || '').toLowerCase().includes(q) && d.building_id) {
        const b = S.byId.get(d.building_id);
        hits.push({ id: d.building_id, t: `DA ${d.da_number}`, s: `${d.status}, ${b ? short(b.address) : ''}`, focus: 'das' });
      }
    }
    out.innerHTML = hits.slice(0, 12).map((h, i) => `<button data-id="${h.id}" data-focus="${h.focus || ''}" class="${i === 0 ? 'act' : ''}"><div>${esc(h.t)}</div><div class="r-sub">${esc(h.s || '')}</div></button>`).join('')
      || `<div class="r-sub" style="padding:10px">No matches</div>`;
    out.classList.remove('hidden');
  }

  // ── What's new ────────────────────────────────────────────────────────────
  function whatsNew() {
    if (!Store.db) return [];
    const db = Store.db, items = [];
    const since = "datetime('now','-7 days')";
    const newDAs = db.prepare(`SELECT d.da_number, d.status, d.address FROM dbay_das d WHERE d.first_seen_at >= ${since} AND d.is_past=0`).all();
    const changes = db.prepare(`SELECT d.da_number, h.old_status, h.new_status, d.address FROM dbay_da_history h JOIN dbay_das d ON d.id=h.da_id
      WHERE h.changed_at >= ${since} AND h.old_status IS NOT NULL`).all();
    const sales = db.prepare(`SELECT s.sale_date, s.price, s.source, b.address FROM dbay_sales s JOIN dbay_buildings b ON b.id=s.building_id
      WHERE s.created_at >= ${since} AND s.sale_date >= date('now','-2 years') ORDER BY s.sale_date DESC LIMIT 20`).all();
    if (newDAs.length) items.push({ t: `${newDAs.length} DA${newDAs.length > 1 ? 's' : ''} new to the register`, s: newDAs.slice(0, 6).map(d => `${d.da_number} ${short(d.address)} (${d.status})`).join('; ') });
    for (const c of changes) items.push({ t: `DA ${c.da_number}: ${c.old_status} to ${c.new_status}`, s: short(c.address) });
    if (sales.length) items.push({ t: `${sales.length} recent sale${sales.length > 1 ? 's' : ''} added this week`, s: sales.slice(0, 6).map(x => `${short(x.address)} ${fdate(x.sale_date)} ${money(x.price) || 'undisclosed'} (${x.source})`).join('; ') });
    if (S.summary && S.summary.review_open) items.push({ t: `${S.summary.review_open} import item${S.summary.review_open > 1 ? 's' : ''} need review`, s: 'Open Data, then Review.' });
    const lu = (S.summary && S.summary.last_upload) || {};
    for (const k of ['CityScope', 'RP Data']) {
      if (S.B.length && daysSince(lu[k]) > 35) items.push({ t: `No ${k} export in the last 35 days`, s: `Last upload: ${when(lu[k])}. Upload a fresh export to keep sales and owners current.`, warn: true });
    }
    return items;
  }
  function showWhatsNew() {
    const items = whatsNew();
    modal(`<h3>What's new this week</h3>
      <div class="new-list">${items.map(i => `<div class="new-item" style="${i.warn ? 'border-color:#f5a524' : ''}">${esc(i.t)}<small>${esc(i.s)}</small></div>`).join('') || '<div class="muted">Nothing new in the last 7 days.</div>'}</div>
      <div class="modal-actions"><button class="btn sm solid" data-close>Close</button></div>`);
  }

  // ── Exports ───────────────────────────────────────────────────────────────
  function download(name, text, type = 'text/csv') {
    const blob = new Blob([type === 'text/csv' ? '﻿' + text : text], { type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  const csvCell = v => { const s = v == null ? '' : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const csv = rows => rows.map(r => r.map(csvCell).join(',')).join('\r\n');
  const stamp = () => { const d = new Date(); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`; };

  function exportView() {
    const cols = ['address', 'building_name', 'tenure', 'plans', 'lot_dp', 'site_area', 'zone', 'zone_source_code', 'fsr', 'height_m', 'heritage',
      'owner', 'owner_type', 'owner_source', 'last_sale_date', 'last_sale_price', 'last_buyer', 'last_sale_source', 'years_held', 'hold_band',
      'long_held', 'da_count', 'da_statuses', 'council_owned', 'lat', 'lng', 'tenants', 'description'];
    const rows = sorted(S.B.filter(matches)).map(b => cols.map(c => c === 'lat' ? (b.pt ? b.pt[1].toFixed(6) : '') : c === 'lng' ? (b.pt ? b.pt[0].toFixed(6) : '') : c === 'long_held' ? (b.long_held ? 'Yes' : 'No') : b[c]));
    download(`double-bay-buildings-${stamp()}.csv`, csv([cols, ...rows]));
    toast(`Exported ${rows.length} buildings`);
  }

  // Property One import: one row per owner. Company is the owning entity
  // where there is one, else PRIVATE (per the team's convention).
  function exportPropertyOne() {
    const head = ['Company', 'Contact Name', 'Owner Type', 'Property Address', 'Suburb', 'State', 'Postcode', 'Lot/DP', 'Last Sale Date', 'Last Sale Price', 'Years Held', 'Source', 'Notes'];
    const rows = [];
    for (const b of sorted(S.B.filter(matches))) {
      if (b.tenure === 'Strata' || !b.owner) continue;
      const first = String(b.owner).split(/\.\s|;|\(/)[0].trim();
      const entity = /pty|ltd|limited|trust|holdings|nominees|investments|group|council|corporation|inc\b/i.test(first) ? first.replace(/,\s*(level|suite|\d).*$/i, '').trim() : '';
      rows.push([entity || 'PRIVATE', entity ? '' : first, b.owner_type || '', short(b.address), 'Double Bay', 'NSW', '2028', b.lot_dp || b.plans || '',
        b.last_sale_date || '', b.last_sale_price || '', b.years_held != null ? b.years_held.toFixed(1) : '', b.owner_source || '', b.long_held ? 'Long-held target' : '']);
    }
    download(`double-bay-owners-property-one-${stamp()}.csv`, csv([head, ...rows]));
    toast(`Exported ${rows.length} owners. Strata buildings are left out.`);
  }

  // ── Modal ─────────────────────────────────────────────────────────────────
  function modal(html) {
    $('modal-card').innerHTML = html; $('modal').classList.remove('hidden');
    $('modal-card').querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', closeModal));
  }
  function closeModal() { $('modal').classList.add('hidden'); }

  // ── Data drawer ───────────────────────────────────────────────────────────
  function openDrawer(tab) { S.drawerTab = tab || S.drawerTab; $('drawer').classList.remove('hidden'); renderDrawer(); }
  function closeDrawer() { $('drawer').classList.add('hidden'); }

  function renderDrawer() {
    document.querySelectorAll('#drawer .tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === S.drawerTab));
    const n = S.summary ? S.summary.review_open : 0;
    $('review-count-2').textContent = n ? `(${n})` : '';
    const body = $('drawer-body');
    if (S.drawerTab === 'upload') body.innerHTML = uploadHTML();
    if (S.drawerTab === 'review') body.innerHTML = reviewHTML();
    if (S.drawerTab === 'imports') body.innerHTML = importsHTML();
    if (S.drawerTab === 'sources') body.innerHTML = sourcesHTML();
    if (S.drawerTab === 'file') body.innerHTML = fileHTML();
    bindDrawer();
  }

  function uploadHTML() {
    const lu = (S.summary && S.summary.last_upload) || {};
    return `<div class="drop" id="drop"><b>Drop CityScope, RP Data or RCA exports here</b>
        <p>The source is detected from each file. CityScope loads first, because it builds the register of buildings.</p>
        <button class="btn sm solid" id="pick">Choose files</button></div>
      <div id="results"></div>
      <div class="note-box">Last uploads: CityScope ${esc(when(lu.CityScope))}. RP Data ${esc(when(lu['RP Data']))}. RCA ${esc(when(lu.RCA))}.<br>
        Files are read in this browser and stored only on this device. Nothing is uploaded to a server. Imports never overwrite a value silently: conflicts and rows that cannot be placed go to Review.</div>`;
  }

  async function doImport(files) {
    const sniff = async f => { const b = new Uint8Array(await f.slice(0, 8).arrayBuffer()); return b[0] === 0x3c || (b[0] === 0xef && b[3] === 0x3c) ? 0 : b[0] === 0x50 ? 1 : 2; };
    const ordered = (await Promise.all(files.map(async f => ({ f, o: await sniff(f) })))).sort((a, b) => a.o - b.o).map(x => x.f);
    const out = $('results');
    let importedCityScope = false;
    for (const f of ordered) {
      const row = document.createElement('div'); row.className = 'res';
      row.innerHTML = `<b>${esc(f.name)}</b><span>Reading ${(f.size / 1048576).toFixed(1)} MB…</span>`;
      out.appendChild(row);
      await new Promise(r => setTimeout(r, 30));            // let the message paint
      try {
        const bytes = new Uint8Array(await f.arrayBuffer());
        const r = IMP.importFile(Store.db, bytes, f.name);
        row.classList.toggle('failed', r.status !== 'ok');
        row.querySelector('span').textContent = r.status === 'ok' ? describe(r) : r.error;
        if (r.status === 'ok' && r.source === 'CityScope') importedCityScope = true;
      } catch (e) {
        row.classList.add('failed'); row.querySelector('span').textContent = e.message;
      }
    }
    await Store.saveNow();
    reload(S.selected);
    if (importedCityScope && !Q.cacheGet(Store.db, 'property')) {
      const note = document.createElement('div'); note.className = 'res';
      note.innerHTML = '<b>Fetching lot boundaries and planning controls</b><span>From NSW Spatial Services and the Planning Portal. See Public layers for progress.</span>';
      out.appendChild(note);
      refreshLayers();
    }
  }
  function describe(r) {
    const c = r.counts || {}, n = v => Number(v || 0).toLocaleString('en-AU');
    if (r.source === 'CityScope') return `CityScope: ${n(r.rows_read)} rows. ${n(c.buildings_added)} buildings added, ${n(c.buildings_updated)} updated; ${n(c.sales_added)} sales and ${n(c.das_added)} DAs added. ${n(c.review)} to Review.`;
    if (r.source === 'RP Data') return `RP Data: ${n(c.records_read)} records, ${n(c.kept)} kept for the core, ${n(c.matched)} matched, ${n(c.added)} new. ${n(c.review)} to Review.`;
    if (r.source === 'RCA') return `RCA: ${n(c.deals_read)} deals, ${n(c.matched)} matched. ${n(c.sales_added)} new sales, ${n(c.sales_corroborated)} confirmed, ${n(c.positions_added)} positions added, ${n(c.outside_core)} outside the core. ${n(c.review)} to Review.`;
    return 'Imported';
  }

  const KIND = { conflict: 'Conflicting value', newer_sale: 'Newer sale in RP Data', unmatched: 'No matching building', pending_sale: 'Pending sale' };
  function reviewHTML() {
    const all = Q.reviewList(Store.db, 'open');
    S.review = all;
    const items = all.filter(r => !S.reviewKind || r.kind === S.reviewKind);
    if (!all.length) return `<div class="note-box">Nothing to review. Rows an import could not place, and values it would have overwritten, appear here.</div>`;
    const counts = all.reduce((o, r) => { o[r.kind] = (o[r.kind] || 0) + 1; return o; }, {});
    const shown = items.slice(0, 300);
    return `<div class="toolbar">
        <select id="rv-kind"><option value="">All open items (${all.length})</option>${Object.keys(KIND).filter(k => counts[k]).map(k => `<option value="${k}" ${S.reviewKind === k ? 'selected' : ''}>${KIND[k]} (${counts[k]})</option>`).join('')}</select>
        <button class="btn sm" data-bulk="dismiss">Dismiss all shown (${items.length})</button>
        ${['newer_sale', 'conflict', 'pending_sale'].includes(S.reviewKind) ? '<button class="btn sm" data-bulk="accept">Accept all shown</button>' : ''}
      </div>
      <datalist id="bl">${S.B.map(b => `<option value="${esc(b.address)}"></option>`).join('')}</datalist>
      ${shown.map(r => {
        const linkable = r.kind === 'unmatched' && (r.source === 'RP Data' || r.source === 'RCA');
        const vals = r.kind === 'conflict' ? `Current: ${esc(String(r.current_value).slice(0, 220))}<br>Incoming: ${esc(String(r.incoming_value).slice(0, 220))}` : r.kind === 'newer_sale' ? `CityScope last sale: ${esc(r.current_value || 'none')}. RP Data: ${esc(r.incoming_value || '')}` : '';
        return `<div class="ri" id="ri-${r.id}"><div class="ri-body"><span class="tag ${esc(r.kind)}">${esc(KIND[r.kind] || r.kind)}</span><span class="muted" style="font-size:12px">${esc(r.source || '')}${r.building_address ? ` · ${esc(short(r.building_address))}` : ''}</span>
          <div class="ri-msg">${esc(r.message || '')}</div><div class="ri-vals">${vals}</div></div>
          <div class="ri-act">${linkable ? `<input list="bl" placeholder="Link to building" id="ln-${r.id}">` : ''}
          ${r.kind !== 'unmatched' || linkable ? `<button class="btn sm solid" data-rv="${r.id}" data-a="accept">${linkable ? 'Link' : r.kind === 'pending_sale' ? 'Noted' : 'Accept'}</button>` : ''}
          <button class="btn sm" data-rv="${r.id}" data-a="dismiss">Dismiss</button></div></div>`;
      }).join('')}${items.length > shown.length ? `<div class="more">${items.length - shown.length} more not shown.</div>` : ''}`;
  }

  function importsHTML() {
    const rows = Q.imports(Store.db);
    if (!rows.length) return '<div class="note-box">No imports yet.</div>';
    return `<table class="mini"><thead><tr><th>Imported</th><th>File</th><th>Source</th><th>Result</th><th class="n">Read</th><th class="n">Added</th><th class="n">Updated</th><th class="n">Review</th></tr></thead><tbody>
      ${rows.map(i => `<tr><td>${esc(when(i.imported_at))}</td><td>${esc(i.file_name)}</td><td>${esc(i.source)}</td><td>${esc(i.status)}${i.error ? `<div class="muted">${esc(i.error)}</div>` : ''}</td>
        <td class="n">${i.rows_read ?? ''}</td><td class="n">${i.rows_added ?? ''}</td><td class="n">${i.rows_updated ?? ''}</td><td class="n">${i.rows_review ?? ''}</td></tr>`).join('')}</tbody></table>`;
  }

  function sourcesHTML() {
    const rows = Sources.LAYERS.map(L => {
      const live = S.sources[L.key];
      const c = Q.cacheGet(Store.db, L.key);
      const state = live ? live.state : c ? (c.payload ? 'ok' : 'failed') : 'none';
      const detail = live ? live.detail : c ? (c.payload ? `${c.feature_count} features, fetched ${when(c.fetched_at)}${c.error ? `. Last refresh failed: ${c.error}` : ''}` : `Failed: ${c.error}`) : 'Not fetched yet';
      return `<div class="src-row"><i class="${state}"></i><div>${esc(L.label)}<small>${esc(detail)}</small></div></div>`;
    }).join('') + (S.sources.attach ? `<div class="src-row"><i class="ok"></i><div>${esc(S.sources.attach.label)}<small>${esc(S.sources.attach.detail)}</small></div></div>` : '');
    const da = S.sources.da;
    let key = ''; try { key = localStorage.getItem('dbay-da-key') || ''; } catch (e) { /* storage off */ }
    return `<div class="toolbar"><button class="btn sm solid" id="src-refresh">Refresh public layers</button><span class="muted" style="font-size:12px">Fetched by this browser from NSW Spatial Services and the NSW Planning Portal, then cached. Refreshed automatically when older than 30 days.</span></div>
      ${rows}
      <h3 style="margin:22px 0 8px">Development applications (NSW Planning Portal)</h3>
      <div class="note-box" style="margin-top:0">DAs from CityScope are already on the map. To add live DAs for Woollahra, paste the Online DA Data API subscription key and sync. This connection has not been tested yet; any failure is shown here.</div>
      <div class="toolbar" style="margin-top:10px"><input id="da-key" type="password" placeholder="Subscription key (optional)" value="${esc(key)}" style="max-width:320px">
        <button class="btn sm" id="da-sync">Sync DAs</button></div>
      ${da ? `<div class="src-row"><i class="${da.state}"></i><div>Planning Portal DAs<small>${esc(da.detail)}</small></div></div>` : ''}`;
  }

  function fileHTML() {
    return `<div class="note-box" style="margin-top:0">Your data lives in this browser on this device${Store.persistent ? '' : '. <b>This browser is not keeping it between visits</b>, so save a data file before closing'}. To move it to another computer, save a data file here and load it there.
      The file contains licensed CityScope, RP Data and RCA content and owner names: keep it within the team and never upload it to a public place.</div>
      <div class="toolbar" style="margin-top:14px">
        <button class="btn sm solid" id="f-save">Save data file</button>
        <button class="btn sm" id="f-load">Load data file</button>
        <button class="btn sm" id="f-reset">Clear all data in this browser</button></div>
      <div class="muted" style="font-size:12px">${S.summary ? `${S.summary.buildings} buildings, ${S.summary.sales} sales, ${S.summary.das} DAs, ${S.summary.rp_records} RP Data records.` : ''}${Store.savedAt ? ` Saved ${esc(Store.savedAt.toLocaleTimeString('en-AU'))}.` : ''}</div>`;
  }

  function bindDrawer() {
    const on = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };
    on('pick', 'click', () => $('file').click());
    const z = $('drop');
    if (z) {
      ['dragenter', 'dragover'].forEach(ev => z.addEventListener(ev, e => { e.preventDefault(); z.classList.add('hot'); }));
      ['dragleave', 'drop'].forEach(ev => z.addEventListener(ev, e => { e.preventDefault(); z.classList.remove('hot'); }));
      z.addEventListener('drop', e => doImport([...e.dataTransfer.files]));
    }
    on('rv-kind', 'change', e => { S.reviewKind = e.target.value; renderDrawer(); });
    $('drawer-body').querySelectorAll('[data-rv]').forEach(btn => btn.addEventListener('click', () => {
      const id = Number(btn.dataset.rv), a = btn.dataset.a;
      let bid = null;
      const inp = $('ln-' + id);
      if (a === 'accept' && inp) {
        const b = S.B.find(x => x.address === inp.value);
        if (!b) { toast('Choose a building from the list first', true); return; }
        bid = b.id;
      }
      try {
        Store.db.transaction(() => Q.resolveReview(Store.db, id, a, bid))();
        Store.changed(); $('ri-' + id).remove(); load(); renderAll();
        $('review-count-2').textContent = S.summary.review_open ? `(${S.summary.review_open})` : '';
      } catch (e) { toast(e.message, true); }
    }));
    $('drawer-body').querySelectorAll('[data-bulk]').forEach(btn => btn.addEventListener('click', () => {
      const ids = (S.review || []).filter(r => !S.reviewKind || r.kind === S.reviewKind).map(r => r.id);
      const r = Q.resolveBulk(Store.db, ids, btn.dataset.bulk);
      Store.changed(); load(); renderAll(); renderDrawer();
      toast(`${r.done} item(s) done${r.failed.length ? `, ${r.failed.length} could not be applied` : ''}`, !!r.failed.length);
    }));
    on('src-refresh', 'click', refreshLayers);
    on('da-sync', 'click', async () => {
      const key = $('da-key').value.trim();
      try { localStorage.setItem('dbay-da-key', key); } catch (e) { /* storage off */ }
      S.sources.da = { state: 'loading', detail: 'Contacting the Planning Portal' }; renderDrawer();
      try {
        const r = await Sources.syncDAs(Store.db, { key }, s => { S.sources.da = s; if (S.drawerTab === 'sources') renderDrawer(); });
        S.sources.da = { state: 'ok', detail: `${r.fetched} Woollahra DAs fetched, ${r.near_core} in or near the core. ${r.added} new, ${r.changed} status changes.` };
        Store.changed(); reload(S.selected);
      } catch (e) {
        S.sources.da = { state: 'failed', detail: /Failed to fetch|NetworkError|Load failed/i.test(e.message) ? 'Could not reach the Planning Portal API from this browser (network or cross-site request blocked).' : e.message };
      }
      renderDrawer();
    });
    on('f-save', 'click', () => {
      const bytes = Store.exportBytes();
      const blob = new Blob([bytes], { type: 'application/x-sqlite3' });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `double-bay-data-${stamp()}.sqlite`; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
    on('f-load', 'click', () => $('dbfile').click());
    on('f-reset', 'click', () => {
      modal(`<h3>Clear all data?</h3><p class="muted">This removes every building, sale, DA, note and review item from this browser. Save a data file first if you may need it.</p>
        <div class="modal-actions"><button class="btn sm" data-close>Cancel</button><button class="btn sm primary" id="m-clear">Clear data</button></div>`);
      $('m-clear').onclick = async () => { await Store.reset(); closeModal(); reload(); renderDrawer(); $('panel').classList.add('hidden'); toast('Data cleared'); };
    });
  }

  async function refreshLayers() {
    S.sources = {};
    if (S.drawerTab === 'sources' && !$('drawer').classList.contains('hidden')) renderDrawer();
    try {
      await Sources.refresh(Store.db, st => { S.sources = st; if (S.drawerTab === 'sources' && !$('drawer').classList.contains('hidden')) renderDrawer(); });
      Store.changed();
      reload(S.selected);
      if (map && map.getSource('core')) map.getSource('core').setData(coreFC());
    } catch (e) { toast('Public layers: ' + e.message, true); }
    if (S.drawerTab === 'sources' && !$('drawer').classList.contains('hidden')) renderDrawer();
  }

  // ── Wiring ────────────────────────────────────────────────────────────────
  function wire() {
    $('mode').addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      S.mode = b.dataset.mode;
      $('mode').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
      renderAll(); renderList();
    });
    $('basemaps').addEventListener('click', async e => {
      const b = e.target.closest('button'); if (!b || b.dataset.base === S.base) return;
      S.base = b.dataset.base;
      $('basemaps').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
      map.setStyle(await styleFor(S.base), { diff: false });
    });
    ['t-das', 't-context', 't-boundary', 't-council'].forEach(id => $(id).addEventListener('change', applyToggles));
    const chipSet = { 'f-band': 'band', 'f-owner': 'owner', 'f-tenure': 'tenure', 'f-da': 'da' };
    for (const [id, key] of Object.entries(chipSet)) {
      $(id).addEventListener('click', e => {
        const b = e.target.closest('button'); if (!b) return;
        const set = S.f[key]; set.has(b.dataset.k) ? set.delete(b.dataset.k) : set.add(b.dataset.k);
        renderChips(); renderAll();
      });
    }
    $('f-long').addEventListener('change', e => { S.f.long = e.target.checked; renderAll(); });
    const numF = (id, key) => $(id).addEventListener('input', e => { const v = parseFloat(e.target.value); S.f[key] = Number.isFinite(v) ? v : null; renderAll(); });
    numF('f-y0', 'y0'); numF('f-y1', 'y1'); numF('f-p0', 'p0'); numF('f-p1', 'p1');
    $('f-zone').addEventListener('change', e => { S.f.zone = e.target.value; renderAll(); });
    $('f-clear').addEventListener('click', () => {
      S.f = { long: false, band: new Set(), owner: new Set(), tenure: new Set(), da: new Set(), y0: null, y1: null, p0: null, p1: null, zone: '', q: '' };
      ['f-y0', 'f-y1', 'f-p0', 'f-p1'].forEach(id => { $(id).value = ''; }); $('f-long').checked = false;
      renderChips(); renderAll();
    });
    $('sort').addEventListener('change', e => { S.sort = e.target.value; renderList(); });
    $('list').addEventListener('click', e => { const r = e.target.closest('.row'); if (r) select(Number(r.dataset.id)); });
    $('panel-close').addEventListener('click', () => { $('panel').classList.add('hidden'); setSelected(null); stopOrbit(); });
    $('btn-tour').addEventListener('click', () => (S.touring ? stopTour() : startTour()));
    $('tour-stop').addEventListener('click', stopTour);
    $('btn-new').addEventListener('click', showWhatsNew);
    $('btn-data').addEventListener('click', () => openDrawer());
    $('drawer-close').addEventListener('click', closeDrawer);
    $('drawer').addEventListener('click', e => { if (e.target.id === 'drawer') closeDrawer(); });
    $('modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });
    document.querySelectorAll('#drawer .tabs button').forEach(b => b.addEventListener('click', () => { S.drawerTab = b.dataset.tab; renderDrawer(); }));
    $('file').addEventListener('change', e => { const f = [...e.target.files]; e.target.value = ''; if (f.length) doImport(f); });
    $('dbfile').addEventListener('change', async e => {
      const f = e.target.files[0]; e.target.value = ''; if (!f) return;
      try { await Store.loadBytes(new Uint8Array(await f.arrayBuffer())); reload(); renderDrawer(); toast('Data file loaded'); }
      catch (err) { toast('That file is not a Double Bay data file', true); }
    });
    $('x-csv').addEventListener('click', exportView);
    $('x-p1').addEventListener('click', exportPropertyOne);
    $('btn-filters').addEventListener('click', () => $('side').classList.toggle('open'));
    const q = $('q');
    q.addEventListener('input', () => search(q.value));
    q.addEventListener('keydown', e => {
      const res = [...$('q-results').querySelectorAll('button')];
      const i = res.findIndex(b => b.classList.contains('act'));
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); if (!res.length) return;
        const n = (i + (e.key === 'ArrowDown' ? 1 : -1) + res.length) % res.length;
        res.forEach((b, j) => b.classList.toggle('act', j === n));
      } else if (e.key === 'Enter' && res[Math.max(0, i)]) { res[Math.max(0, i)].click(); }
      else if (e.key === 'Escape') { $('q-results').classList.add('hidden'); q.blur(); }
    });
    $('q-results').addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      $('q-results').classList.add('hidden'); q.value = '';
      select(Number(b.dataset.id), { focus: b.dataset.focus || undefined });
    });
    document.addEventListener('click', e => { if (!e.target.closest('.search')) $('q-results').classList.add('hidden'); });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        if (!$('modal').classList.contains('hidden')) closeModal();
        else if (!$('drawer').classList.contains('hidden')) closeDrawer();
        else if (S.touring) stopTour();
        else if (!$('panel').classList.contains('hidden')) $('panel-close').click();
      }
      if (e.key === '/' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'TEXTAREA') { e.preventDefault(); q.focus(); }
    });
  }

  // ── Boot ──────────────────────────────────────────────────────────────────
  async function boot() {
    try {
      $('boot-msg').textContent = 'Opening your data…';
      await Store.init();
      load();
      wire(); renderChips();
      S.feats = buildingFC();
      $('boot-msg').textContent = 'Drawing the map…';
      await initMap();
      renderAll();
      $('boot').classList.add('hidden');
      if (!S.B.length) {
        openDrawer('upload');
      } else {
        const c = Q.cacheGet(Store.db, 'property');
        if (!c || daysSince(c.fetched_at) > 30) refreshLayers();
      }
      if (!Store.persistent) toast('This browser is not keeping data between visits. Save a data file before closing.', true);
      window.__dbay = { S, map: () => map, select, refreshLayers, reload };   // for testing
    } catch (e) {
      console.error(e);
      $('boot-msg').textContent = `Could not start: ${e.message}`;
    }
  }
  boot();
})();
