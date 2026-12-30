'use strict';
// ── Result chaser ────────────────────────────────────────────────────────────
// When a campaign passes its close date, go and look for the result.
//
// Honest about its own limits. Auction results are usually published; EOI
// results sometimes are; off-market results almost never. So a miss is a normal
// outcome, not a failure, and the job is to say "closed 18 days ago, nothing
// found, go and ask" rather than to pretend.
//
// Nothing this finds is ever treated as true. A hit is recorded as REPORTED,
// with the source it came from, and waits for a person to confirm it.

const SEARCH_URL = 'https://google.serper.dev/search';

async function serper(query, apiKey) {
  const r = await fetch(SEARCH_URL, {
    method: 'POST',
    headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: query, gl: 'au', hl: 'en', num: 10 }),
  });
  if (!r.ok) throw new Error(`Serper ${r.status}`);
  return r.json();
}

// Two angles: the sale itself, and the agency's own results reporting.
function queriesFor(c) {
  const addr = [c.address, c.suburb].filter(Boolean).join(' ');
  if (!addr.trim()) return [];
  const firm = c.firm1 ? ` ${c.firm1}` : '';
  return [
    `"${addr}" sold price NSW commercial`,
    `"${addr}"${firm} auction result OR "sold for" OR "has sold"`,
  ];
}

const EXTRACT_PROMPT = `You are verifying whether a specific NSW commercial property has SOLD, from search results.

The property:
{PROPERTY}

Return ONLY this JSON object, no prose and no markdown fence:
{
  "sold": true | false,
  "price": null or integer dollars (the SALE price, never a price guide or an asking price),
  "sale_date": "YYYY-MM-DD" or null,
  "purchaser": null or "buyer name if stated",
  "source_url": null or "the exact URL of the result that says so",
  "source_note": null or "a short quote or description of what that source said",
  "confidence": "high" | "medium" | "low"
}

Rules, and they matter more than finding an answer:
- The result MUST be about this exact property. A different street number, a different suburb, or a nearby property is NOT a match — return sold:false.
- A price GUIDE, an asking price, a "for sale" listing or a price expectation is NOT a sale. Only report a price the source states the property actually sold for.
- "Under offer", "sold prior" with no figure, or "results pending" means sold:false unless an actual price is given.
- confidence "high" only when the source names the property and the sale price explicitly. If you are inferring, say "low".
- If nothing in the results is about this property, return sold:false with everything else null. Returning nothing found is a correct and useful answer — do not guess.`;

async function chaseOne(campaign, { anthropic, apiKey, log = () => {} }) {
  // Offline path for testing the whole pipeline without network access.
  if (process.env.CHASE_FIXTURE) {
    const fx = JSON.parse(require('fs').readFileSync(process.env.CHASE_FIXTURE, 'utf8'));
    const hit = fx[campaign.address] || fx['*'] || { sold: false };
    log(`fixture result for ${campaign.address}: sold=${hit.sold}`);
    return hit;
  }

  const queries = queriesFor(campaign);
  if (!queries.length) return { sold: false, confidence: 'low', source_note: 'No address to search on' };

  const organic = [];
  for (const q of queries) {
    try {
      const data = await serper(q, apiKey);
      if (data.organic) organic.push(...data.organic);
    } catch (e) { log(`search failed: ${e.message}`); }
  }
  if (!organic.length) return { sold: false, confidence: 'low', source_note: 'No search results' };

  const seen = new Set();
  const unique = organic.filter(r => r.link && !seen.has(r.link) && seen.add(r.link)).slice(0, 12);
  const resultsText = unique
    .map((r, i) => `[${i + 1}] ${r.link}\n${r.title}\n${r.snippet || ''}`)
    .join('\n\n');

  const property = [
    `Address: ${campaign.address || '(unknown)'}`,
    `Suburb: ${campaign.suburb || '(unknown)'}`,
    campaign.asset_class ? `Asset class: ${campaign.asset_class}` : '',
    campaign.firm1 ? `Marketing agency: ${campaign.firm1}` : '',
    campaign.campaign_close_date ? `Campaign closed: ${campaign.campaign_close_date}` : '',
  ].filter(Boolean).join('\n');

  const msg = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 1200,
    messages: [{ role: 'user',
      content: `${EXTRACT_PROMPT.replace('{PROPERTY}', property)}\n\nSearch results:\n${resultsText}` }],
  });
  const text = (msg.content[0]?.text || '').trim();
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return { sold: false, confidence: 'low', source_note: 'Could not read the model response' };

  const out = JSON.parse(m[0]);
  // A sale with no price is not a usable result for a comparables database.
  if (out.sold && !(Number(out.price) > 0)) {
    return { ...out, sold: false, source_note: (out.source_note || '') + ' (reported sold but no price given)' };
  }
  return out;
}

module.exports = { chaseOne, queriesFor };
