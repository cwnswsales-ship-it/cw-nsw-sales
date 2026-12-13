'use strict';
// Double Bay import acceptance test.
//
// Loads the sample exports from private/ (gitignored, never committed) into a
// throwaway database and checks the counts the reference parser produced from
// the 13 Dec 2026 exports. Skips quietly when the samples are not present, so
// `npm test` still passes on a fresh clone or in CI.
//
//   node scripts/check-doublebay.js

const fs = require('fs');
const os = require('os');
const path = require('path');

const PRIVATE = path.join(__dirname, '..', 'private');
const find = re => (fs.existsSync(PRIVATE) ? fs.readdirSync(PRIVATE).find(f => re.test(f)) : null);
const files = {
  cityscope: find(/^\d+_\d+\.xls$/i),
  rp: find(/^propertyExport_.*\.xlsx$/i),
  // newest RCA export (later downloads get a _1, _2 ... suffix)
  rca: fs.existsSync(PRIVATE) ? fs.readdirSync(PRIVATE).filter(f => /RCA_Transactions.*\.xls$/i.test(f))
    .sort((a, b) => fs.statSync(path.join(PRIVATE, b)).mtimeMs - fs.statSync(path.join(PRIVATE, a)).mtimeMs)[0] : null,
};
if (!files.cityscope || !files.rp) {
  console.log('Double Bay acceptance test: sample exports not in private/, skipped');
  process.exit(0);
}

// Point db.js at a temporary directory before it is loaded.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dbay-test-'));
const db = require('../db.js');
const { importFile } = require('../doublebay/importer.js');
const P = require('../doublebay/parse.js');

const read = f => fs.readFileSync(path.join(PRIVATE, f));
let failed = 0;
const expect = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${JSON.stringify(got)}${ok ? '' : ` (expected ${JSON.stringify(want)})`}`);
};

const t0 = Date.now();
const cs = importFile(db, read(files.cityscope), files.cityscope);
if (cs.status !== 'ok') { console.error(cs.error); process.exit(1); }
const one = sql => db.prepare(sql).get();
const all = sql => db.prepare(sql).all();

expect('CityScope rows read', cs.rows_read, 268);
expect('rows without a street address sent to Review', one("SELECT count(*) n FROM dbay_review WHERE source='CityScope' AND kind='unmatched'").n, 2);
expect('buildings', one('SELECT count(*) n FROM dbay_buildings').n, 153);
expect('tenure split', Object.fromEntries(all('SELECT tenure, count(*) n FROM dbay_buildings GROUP BY tenure ORDER BY tenure').map(r => [r.tenure, r.n])),
  { 'Freehold / single title': 128, Strata: 25 });
expect('sale events', one("SELECT count(*) n FROM dbay_sales WHERE source='CityScope'").n, 474);
expect('DA records (DA x site)', one('SELECT count(*) n FROM dbay_da_sites').n, 64);
expect('DA status split', Object.fromEntries(all(`SELECT d.status, count(*) n FROM dbay_da_sites s JOIN dbay_das d ON d.id=s.da_id
  GROUP BY d.status ORDER BY d.status`).map(r => [r.status, r.n])), {
  Approved: 26, 'Approved (amended after refusal)': 7, 'Approved (on appeal)': 7,
  'Lodged (no determination recorded)': 11, Refused: 10, Unknown: 3,
});

const AS_AT = new Date('2026-12-13T00:00:00Z');
const longHeld = () => all(`SELECT b.id, (SELECT max(sale_date) FROM dbay_sales s WHERE s.building_id=b.id AND s.is_partial=0
    AND s.sale_date IS NOT NULL AND s.source='CityScope') last FROM dbay_buildings b WHERE b.tenure!='Strata'`)
  .filter(r => r.last && P.yearsSince(r.last, AS_AT) >= 15).length;
expect('freehold buildings unsold 15+ years', longHeld(), 45);

const rp = importFile(db, read(files.rp), files.rp);
if (rp.status !== 'ok') { console.error(rp.error); process.exit(1); }
expect('RP Data records kept', one('SELECT count(*) n FROM dbay_rp_records').n, 967);
expect('RP Data matched to a building', one('SELECT count(*) n FROM dbay_rp_records WHERE building_id IS NOT NULL').n, 818);
console.log(`     RP Data: ${rp.counts.unmatched_review} unmatched and ${rp.counts.newer_sale_review} newer-than-CityScope sales sent to Review`);
expect('no CityScope owner replaced by RP Data', one("SELECT count(*) n FROM dbay_buildings WHERE owner_source LIKE 'RP Data%' AND owner_import_id=" + cs.id).n, 0);

if (files.rca) {
  const rca = importFile(db, read(files.rca), files.rca);
  if (rca.status !== 'ok') { console.error(rca.error); process.exit(1); }
  console.log(`     RCA: ${JSON.stringify(rca.counts)}`);
}

// Re-importing the same files must add nothing.
const before = one('SELECT (SELECT count(*) FROM dbay_buildings) b, (SELECT count(*) FROM dbay_sales) s, (SELECT count(*) FROM dbay_das) d, (SELECT count(*) FROM dbay_rp_records) r, (SELECT count(*) FROM dbay_review) v');
for (const f of [files.cityscope, files.rp, files.rca].filter(Boolean)) importFile(db, read(f), f);
const after = one('SELECT (SELECT count(*) FROM dbay_buildings) b, (SELECT count(*) FROM dbay_sales) s, (SELECT count(*) FROM dbay_das) d, (SELECT count(*) FROM dbay_rp_records) r, (SELECT count(*) FROM dbay_review) v');
expect('re-import adds nothing', after, before);
expect('import log', one("SELECT count(*) n FROM dbay_imports WHERE status='ok'").n, files.rca ? 6 : 4);

console.log(`\n${failed ? `${failed} check(s) FAILED` : 'All Double Bay checks passed'} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
db.close();
fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
