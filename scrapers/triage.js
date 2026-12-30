'use strict';
// ── Watch scope and triage ───────────────────────────────────────────────────
// Decides, without a human, which discovered listing is worth following.
//
// The scope below is "all Sydney metro": the regions the book actually trades
// in, the asset classes with real depth in the database, and a price floor that
// cuts the long tail. Edit WATCH and nothing else changes.
//
// Three outcomes, and the reason is always recorded:
//   watch     in scope and confidently identified — tracked automatically
//   review    in scope but something is missing or ambiguous — queued for you
//   dismiss   out of scope — kept with a reason, never silently discarded

const WATCH = {
  regions: [
    'CBD/City', 'Sydney CBD', 'City Fringe', 'Eastern Suburbs', 'Inner West',
    'North Shore', 'Northern Beaches', 'Western Sydney', 'Hills District',
    'Southern Sydney', 'South West Sydney', 'Macarthur',
  ],
  // The classes with ten or more sales on the book — where a comparable is
  // actually useful. Everything else goes to review rather than straight in.
  assetClasses: [
    'Development Site', 'Apartment Blocks', 'Commercial', 'Shop Top', 'Retail',
    'Strata Retail', 'Service Station', 'Cinema', 'Commercial Office',
  ],
  // Only 40 of 559 sales sit under $2m, so below this is noise for this book.
  minPrice: 2_000_000,
  // A guide of "contact agent" is common and is not a reason to drop a listing.
  allowUnknownPrice: true,
};

const norm = v => String(v || '').trim();

// Pull a dollar figure out of whatever the listing said: "$4.5m", "4,500,000",
// "Offers over $4.5 million". Returns null when there is no number to find —
// which is different from zero and must not be treated as cheap.
function parsePriceGuide(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  const t = String(v).toLowerCase().replace(/,/g, '');
  const m = t.match(/(\d+(?:\.\d+)?)\s*(m\b|mil|million|k\b)?/);
  if (!m) return null;
  let n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = m[2] || '';
  if (/^m|mil/.test(unit)) n *= 1_000_000;
  else if (/^k/.test(unit)) n *= 1_000;
  // A bare number under 1000 in a price field is almost certainly millions
  // written loosely ("4.5"), not four dollars fifty.
  else if (n < 1000) n *= 1_000_000;
  return n > 0 ? n : null;
}

function triage(listing, scope = WATCH) {
  const region = norm(listing.region);
  const asset  = norm(listing.asset_class);
  const price  = parsePriceGuide(listing.price_guide);

  // Nothing to track without somewhere to put it.
  if (!norm(listing.address) && !norm(listing.suburb)) {
    return { decision: 'dismiss', reason: 'No address or suburb', price };
  }
  if (region && !scope.regions.includes(region)) {
    return { decision: 'dismiss', reason: `Outside the watched regions (${region})`, price };
  }
  if (price !== null && price < scope.minPrice) {
    return { decision: 'dismiss',
             reason: `Guide $${Math.round(price).toLocaleString()} is under the $${(scope.minPrice/1e6)}m floor`, price };
  }

  // In scope, but not confident enough to track without a look.
  if (!region) return { decision: 'review', reason: 'Region could not be determined', price };
  if (!asset)  return { decision: 'review', reason: 'Asset class could not be determined', price };
  if (!scope.assetClasses.includes(asset)) {
    return { decision: 'review', reason: `${asset} is outside the core asset classes`, price };
  }
  if (price === null && !scope.allowUnknownPrice) {
    return { decision: 'review', reason: 'No price guide given', price };
  }
  if (!norm(listing.address)) {
    return { decision: 'review', reason: 'Suburb only — no street address', price };
  }

  return {
    decision: 'watch',
    reason: `${asset} in ${region}${price ? ` at $${(price/1e6).toFixed(1)}m` : ', guide not stated'}`,
    price,
  };
}

module.exports = { WATCH, triage, parsePriceGuide };
