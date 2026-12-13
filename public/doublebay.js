/* Double Bay commercial core tab.
 * Relies on index.html globals: api(), S.token, showToast(), logout().
 * Australian English; no em dashes in UI copy.
 */
(function () {
  'use strict';

  const DB = { tab: 'buildings', buildings: [], review: [], imports: [], summary: null, reviewKind: '', search: '' };
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const $ = id => document.getElementById(id);
  const money = v => (v == null || v === '' ? '' : '$' + Math.round(v).toLocaleString('en-AU'));
  const dmy = iso => { if (!iso) return ''; const [y, m, d] = String(iso).slice(0, 10).split('-'); return `${d}/${m}/${y}`; };
  const when = ts => { if (!ts) return 'never'; const d = new Date(String(ts).replace(' ', 'T') + (String(ts).includes('Z') ? '' : 'Z')); return d.toLocaleString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }); };
  const daysAgo = ts => ts ? Math.floor((Date.now() - Date.parse(String(ts).replace(' ', 'T') + 'Z')) / 86400000) : null;

  // ── Entry from showSection('doublebay') ───────────────────────────────────
  window.loadDoubleBay = async function () {
    await Promise.all([loadSummary(), loadBuildings()]);
    renderTab();
  };

  async function loadSummary() {
    DB.summary = await api('GET', '/dbay/summary');
    const s = DB.summary || {};
    const set = (id, v) => { const el = $(id); if (el) el.textContent = v == null ? '–' : Number(v).toLocaleString('en-AU'); };
    set('dbay-n-buildings', s.buildings); set('dbay-n-sales', s.sales); set('dbay-n-das', s.das); set('dbay-n-review', s.review_open);
    const rc = $('dbay-review-count'); if (rc) rc.textContent = s.review_open || 0;
    // Reminder when an export has not been uploaded for 35 days.
    const lu = s.last_upload || {};
    const stale = ['CityScope', 'RP Data'].filter(k => { const d = daysAgo(lu[k]); return d == null || d > 35; });
    const w = $('dbay-stale');
    if (w) {
      w.classList.toggle('hidden', !stale.length || !s.buildings);
      w.textContent = stale.length ? `No ${stale.join(' or ')} export has been uploaded in the last 35 days. Upload a fresh export to keep sales and owners current.` : '';
    }
    const lab = $('dbay-last-upload');
    if (lab) lab.textContent = `Last uploads: CityScope ${when(lu.CityScope)}, RP Data ${when(lu['RP Data'])}, RCA ${when(lu.RCA)}`;
  }

  async function loadBuildings() { DB.buildings = (await api('GET', '/dbay/buildings')) || []; }
  async function loadReview() { DB.review = (await api('GET', '/dbay/review?status=open')) || []; }
  async function loadImports() { DB.imports = (await api('GET', '/dbay/imports')) || []; }

  window.dbayTab = async function (tab) {
    DB.tab = tab;
    document.querySelectorAll('#section-doublebay .db-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
    if (tab === 'review') await loadReview();
    if (tab === 'imports') await loadImports();
    if (tab === 'buildings') await loadBuildings();
    renderTab();
  };

  function renderTab() {
    const el = $('dbay-pane');
    if (!el) return;
    if (DB.tab === 'buildings') el.innerHTML = renderBuildings();
    if (DB.tab === 'review') el.innerHTML = renderReview();
    if (DB.tab === 'imports') el.innerHTML = renderImports();
    bindDrop();
  }

  // ── Upload ────────────────────────────────────────────────────────────────
  // CityScope builds the register, so it must load before RP Data and RCA,
  // whatever order the files were picked in. Sniff the first bytes.
  async function sniffOrder(file) {
    const b = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    if (b[0] === 0x3c || (b[0] === 0xef && b[3] === 0x3c)) return 0;   // '<' : CityScope HTML
    if (b[0] === 0x50 && b[1] === 0x4b) return 1;                       // zip : RP Data xlsx
    return 2;                                                           // legacy xls : RCA
  }

  window.dbayPickFiles = function () { $('dbay-file').click(); };
  window.dbayFilesChosen = function (input) { dbayUpload([...input.files]); input.value = ''; };

  async function dbayUpload(files) {
    if (!files.length) return;
    const ordered = (await Promise.all(files.map(async f => ({ f, o: await sniffOrder(f) })))).sort((a, b) => a.o - b.o).map(x => x.f);
    const out = $('dbay-upload-results');
    const btn = $('dbay-upload-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Uploading…'; }
    out.innerHTML = '';
    for (const f of ordered) {
      const row = document.createElement('div');
      row.className = 'db-res';
      row.innerHTML = `<div class="db-res-head">${esc(f.name)}</div><div class="db-res-body">Uploading ${(f.size / 1048576).toFixed(1)} MB and importing…</div>`;
      out.appendChild(row);
      try {
        const r = await fetch('/api/dbay/import', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer ' + S.token, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(f.name) },
          body: f,
        });
        if (r.status === 401) { logout(); return; }
        const j = await r.json().catch(() => ({ status: 'failed', error: `Server returned ${r.status}` }));
        row.classList.toggle('failed', j.status !== 'ok');
        row.querySelector('.db-res-body').innerHTML = j.status === 'ok' ? describeImport(j.source, j.counts, j.rows_read) : esc(j.error || 'Import failed');
      } catch (e) {
        row.classList.add('failed');
        row.querySelector('.db-res-body').textContent = 'Could not reach the server. Check your connection and try again.';
      }
    }
    if (btn) { btn.disabled = false; btn.textContent = 'Upload exports'; }
    await loadSummary();
    await dbayTab(DB.tab);
    $('dbay-upload-results').replaceWith(out);   // keep results visible after re-render
  }

  function describeImport(source, c, read) {
    if (!c) return '';
    const n = v => Number(v || 0).toLocaleString('en-AU');
    if (source === 'CityScope') {
      return `CityScope: ${n(read)} rows read. ${n(c.buildings_added)} buildings added, ${n(c.buildings_updated)} updated; ${n(c.sales_added)} sales and ${n(c.das_added)} DAs added; ${n(c.da_status_changes)} DA status changes. ${n(c.review)} sent to Review${c.conflicts ? ` (${n(c.conflicts)} conflicting values kept unchanged)` : ''}.`;
    }
    if (source === 'RP Data') {
      return `RP Data: ${n(c.records_read)} records in the export, ${n(c.kept)} kept for the core, ${n(c.matched)} matched to a building, ${n(c.added)} new. ${n(c.review)} sent to Review (${n(c.unmatched_review)} unmatched, ${n(c.newer_sale_review)} sales newer than CityScope).`;
    }
    if (source === 'RCA') {
      return `RCA: ${n(c.deals_read)} deal rows, ${n(c.matched)} matched to a building. ${n(c.sales_added)} new sales, ${n(c.sales_corroborated)} existing sales confirmed, ${n(c.positions_added)} buildings given a map position. ${n(c.outside_core || 0)} deals outside the core left out. ${n(c.review)} sent to Review${c.pending_review ? ` (${n(c.pending_review)} pending sales)` : ''}.`;
    }
    return esc(JSON.stringify(c));
  }

  function bindDrop() {
    const z = $('dbay-drop');
    if (!z || z.dataset.bound) return;
    z.dataset.bound = '1';
    ['dragenter', 'dragover'].forEach(ev => z.addEventListener(ev, e => { e.preventDefault(); z.classList.add('hot'); }));
    ['dragleave', 'drop'].forEach(ev => z.addEventListener(ev, e => { e.preventDefault(); z.classList.remove('hot'); }));
    z.addEventListener('drop', e => dbayUpload([...e.dataTransfer.files]));
  }

  // ── Buildings register ────────────────────────────────────────────────────
  window.dbaySearch = function (v) { DB.search = v.toLowerCase(); $('dbay-pane').innerHTML = renderBuildings(); bindDrop(); const s = $('dbay-bsearch'); s.focus(); s.setSelectionRange(v.length, v.length); };

  function renderBuildings() {
    const head = dropZone();
    if (!DB.buildings.length) {
      return head + `<div class="empty-state"><h3>No buildings yet</h3><p>Upload a CityScope export of the Double Bay core to build the register, then RP Data and RCA exports to add sales.</p></div>`;
    }
    const q = DB.search;
    const rows = DB.buildings.filter(b => !q || [b.address, b.building_name, b.owner, b.plans].some(v => String(v || '').toLowerCase().includes(q)));
    const longHeld = DB.buildings.filter(b => b.long_held).length;
    return head + `
      <div class="db-toolbar">
        <input class="filter-input" id="dbay-bsearch" placeholder="Search address, building, owner or plan" value="${esc(DB.search)}" oninput="dbaySearch(this.value)" style="min-width:260px">
        <span class="db-muted db-small">${rows.length} of ${DB.buildings.length} buildings. ${longHeld} freehold held 15+ years.</span>
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>Address</th><th>Tenure</th><th>Zone</th><th class="num">FSR</th><th class="num">Height</th><th class="num">Site area</th>
        <th>Owner</th><th class="num">Last sale</th><th class="num">Price</th><th class="num">Years held</th><th class="num">DAs</th></tr></thead>
        <tbody>${rows.map(b => `<tr>
          <td><strong>${esc(b.address)}</strong>${b.building_name ? `<div class="db-small db-muted">${esc(b.building_name)}</div>` : ''}${b.plans ? `<div class="db-src">${esc(b.plans.replace(/;/g, ', '))}</div>` : ''}</td>
          <td>${esc(b.tenure === 'Freehold / single title' ? 'Freehold' : b.tenure)}</td>
          <td>${esc(b.zone || '')}${b.zone_source_code && b.zone_source_code !== b.zone ? `<div class="db-src">was ${esc(b.zone_source_code)}</div>` : ''}</td>
          <td class="num">${b.fsr ? esc(b.fsr) + ':1' : ''}</td>
          <td class="num">${b.height_m != null ? esc(b.height_m) + 'm' : ''}</td>
          <td class="num">${b.site_area ? Math.round(b.site_area).toLocaleString('en-AU') + ' m²' : ''}</td>
          <td class="db-small">${esc(trim(b.owner, 120))}${b.owner_source ? `<div class="db-src">${esc(b.owner_type || '')}${b.owner_type ? ', ' : ''}source: ${esc(b.owner_source)}</div>` : ''}</td>
          <td class="num">${dmy(b.last_sale_date)}${b.last_sale_source ? `<div class="db-src">${esc(b.last_sale_source)}</div>` : ''}</td>
          <td class="num">${money(b.last_sale_price)}</td>
          <td class="num">${b.years_held != null ? b.years_held.toFixed(1) : ''}${b.long_held ? ' <span class="db-pill long">Long held</span>' : ''}</td>
          <td class="num">${b.da_count || ''}</td>
        </tr>`).join('')}</tbody>
      </table></div>`;
  }
  const trim = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

  function dropZone() {
    return `<div class="db-drop" id="dbay-drop"><strong>Drop CityScope, RP Data or RCA exports here</strong>, or use <a href="#" onclick="dbayPickFiles();return false">Upload exports</a>.
      <div class="db-small" style="margin-top:4px">The source is detected from the file itself. CityScope is loaded first, as it builds the register.</div></div>
      <div class="db-results" id="dbay-upload-results"></div>`;
  }

  // ── Review ────────────────────────────────────────────────────────────────
  const KIND_LABEL = { conflict: 'Conflicting value', newer_sale: 'Newer sale in RP Data', unmatched: 'No matching building', pending_sale: 'Pending sale', parse: 'Could not read' };

  window.dbayReviewKind = function (k) { DB.reviewKind = k; renderTab(); };

  function renderReview() {
    const items = DB.review.filter(r => !DB.reviewKind || r.kind === DB.reviewKind);
    const counts = DB.review.reduce((o, r) => { o[r.kind] = (o[r.kind] || 0) + 1; return o; }, {});
    const opts = ['', ...Object.keys(KIND_LABEL).filter(k => counts[k])].map(k =>
      `<option value="${k}" ${k === DB.reviewKind ? 'selected' : ''}>${k ? `${KIND_LABEL[k]} (${counts[k]})` : `All open items (${DB.review.length})`}</option>`).join('');
    if (!DB.review.length) return dropZone() + `<div class="empty-state"><h3>Nothing to review</h3><p>Rows an import could not place, and values it would have overwritten, appear here.</p></div>`;
    return dropZone() + `
      <p class="db-note">Imports never overwrite a value silently. Accept applies the incoming value or links the row; Dismiss closes the item and changes nothing.</p>
      <div class="db-toolbar">
        <select class="filter-select" onchange="dbayReviewKind(this.value)">${opts}</select>
        <button class="btn btn-secondary btn-sm" onclick="dbayBulk('dismiss')">Dismiss all shown (${items.length})</button>
        ${DB.reviewKind === 'newer_sale' || DB.reviewKind === 'conflict' ? `<button class="btn btn-secondary btn-sm" onclick="dbayBulk('accept')">Accept all shown</button>` : ''}
      </div>
      <datalist id="dbay-building-list">${DB.buildings.map(b => `<option value="${esc(b.address)}"></option>`).join('')}</datalist>
      ${items.map(reviewItem).join('')}`;
  }

  function reviewItem(r) {
    const vals = r.kind === 'conflict'
      ? `Current: ${esc(trim(r.current_value, 200))}<br>Incoming: ${esc(trim(r.incoming_value, 200))}`
      : r.kind === 'newer_sale' ? `CityScope last sale: ${esc(r.current_value ? dmy(r.current_value) : 'none')}. RP Data: ${esc(r.incoming_value || '')}${r.payload && r.payload.parcel ? ` (${esc(r.payload.parcel)})` : ''}`
      : r.payload ? esc(Object.entries(r.payload).filter(([k, v]) => v != null && v !== '' && typeof v !== 'object' && !/^(street|no_lo|no_hi|is_summary|plan)$/.test(k)).slice(0, 8).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`).join('; ')) : '';
    const linkable = r.kind === 'unmatched' && (r.source === 'RP Data' || r.source === 'RCA');
    return `<div class="db-review-item" id="dbay-r-${r.id}">
      <div class="db-ri-body">
        <div><span class="db-pill k-${esc(r.kind)}">${esc(KIND_LABEL[r.kind] || r.kind)}</span> <span class="db-src">${esc(r.source || '')}</span>
          ${r.building_address ? ` <strong class="db-small">${esc(r.building_address)}</strong>` : ''}</div>
        <div class="db-ri-msg">${esc(r.message || '')}</div>
        <div class="db-ri-vals">${vals}</div>
      </div>
      <div class="db-ri-actions">
        ${linkable ? `<input type="text" list="dbay-building-list" placeholder="Link to building…" id="dbay-link-${r.id}">` : ''}
        ${r.kind !== 'unmatched' || linkable ? `<button class="btn btn-primary btn-sm" onclick="dbayResolve(${r.id},'accept')">${linkable ? 'Link' : r.kind === 'pending_sale' ? 'Noted' : 'Accept'}</button>` : ''}
        <button class="btn btn-secondary btn-sm" onclick="dbayResolve(${r.id},'dismiss')">Dismiss</button>
      </div>
    </div>`;
  }

  window.dbayResolve = async function (id, action) {
    const body = {};
    const inp = $('dbay-link-' + id);
    if (action === 'accept' && inp) {
      const b = DB.buildings.find(x => x.address === inp.value);
      if (!b) { showToast('Choose a building from the list first', true); return; }
      body.building_id = b.id;
    }
    const r = await api('POST', `/dbay/review/${id}/${action}`, body);
    if (!r || r.error) return;
    DB.review = DB.review.filter(x => x.id !== id);
    const el = $('dbay-r-' + id); if (el) el.remove();
    loadSummary();
  };

  window.dbayBulk = async function (action) {
    const ids = DB.review.filter(r => !DB.reviewKind || r.kind === DB.reviewKind).map(r => r.id);
    if (!ids.length) return;
    if (!confirm(`${action === 'accept' ? 'Accept' : 'Dismiss'} ${ids.length} review item(s)?`)) return;
    const r = await api('POST', '/dbay/review/bulk', { ids, action });
    if (!r) return;
    showToast(`${r.done} item(s) ${action === 'accept' ? 'accepted' : 'dismissed'}${r.failed.length ? `, ${r.failed.length} could not be applied` : ''}`, !!r.failed.length);
    await loadReview(); await loadSummary(); renderTab();
  };

  // ── Import log ────────────────────────────────────────────────────────────
  function renderImports() {
    if (!DB.imports.length) return dropZone() + `<div class="empty-state"><h3>No imports yet</h3></div>`;
    return dropZone() + `<div class="table-wrap"><table>
      <thead><tr><th>Imported</th><th>File</th><th>Source</th><th>Result</th><th class="num">Rows read</th><th class="num">Added</th><th class="num">Updated</th><th class="num">To Review</th></tr></thead>
      <tbody>${DB.imports.map(i => `<tr>
        <td class="db-small">${esc(when(i.imported_at))}</td><td class="db-small">${esc(i.file_name)}</td><td>${esc(i.source)}</td>
        <td><span class="db-pill ${i.status === 'ok' ? 'ok' : 'failed'}">${esc(i.status)}</span>${i.error ? `<div class="db-small">${esc(i.error)}</div>` : ''}</td>
        <td class="num">${i.rows_read ?? ''}</td><td class="num">${i.rows_added ?? ''}</td><td class="num">${i.rows_updated ?? ''}</td><td class="num">${i.rows_review ?? ''}</td>
      </tr>`).join('')}</tbody></table></div>`;
  }
})();
