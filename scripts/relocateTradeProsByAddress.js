/**
 * TESTING helper: moves every trade pro's map position (TradePro.location) to
 * their REGISTERED ADDRESS. Meant for environments running with
 * TRADE_LOCATION_SOURCE=address — e.g. testers abroad whose browser GPS put
 * test pros outside the US. In production (live mode) pros' positions follow
 * their live GPS, so don't run this there. From server/ directory:
 *
 *   node --env-file=.env scripts/relocateTradeProsByAddress.js            (dry run)
 *   node --env-file=.env scripts/relocateTradeProsByAddress.js --apply
 *
 * Only `location` is changed. Pros with an INCOMPLETE address (no ZIP code —
 * e.g. placeholder test data like "456 Oak Ave") are skipped and listed, as are
 * pros whose address can't be geocoded; both are left as they are. Geocoding uses OpenStreetMap Nominatim, which allows
 * about one request per second, so the script waits between pros. Safe to re-run.
 */

import mongoose from 'mongoose';
import TradePro from '../models/TradePro.js';
import { locateByAddress, saveTradeProLocation } from '../utils/tradeProLocation.js';

const MONGO_URI = process.env.MONGO_URI;
if (!MONGO_URI) { console.error('MONGO_URI not set'); process.exit(1); }
const APPLY = process.argv.includes('--apply');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Great-circle distance in miles, to show how far each pro moves
function miles([lng1, lat1], [lng2, lat2]) {
  const R = 3958.8, rad = (d) => (d * Math.PI) / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2
    + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

if ((process.env.TRADE_LOCATION_SOURCE ?? 'live').trim().toLowerCase() !== 'address' && APPLY) {
  console.error('TRADE_LOCATION_SOURCE is not "address" — this looks like a live-GPS (production) environment. Not applying.');
  process.exit(1);
}

await mongoose.connect(MONGO_URI);
try {
  const db = mongoose.connection;
  console.log(`Target: ${db.host} / "${db.name}"${APPLY ? '' : '   (dry run — add --apply to write)'}\n`);

  const pros = await TradePro.find({}).select('fullName address city state zip location').lean();
  let moved = 0, same = 0;
  const failed = [], incomplete = [];

  for (const p of pros) {
    // A ZIP (own field or inside the address line) is required — street-only
    // addresses geocode to a random same-named street anywhere in the country
    const zip = p.zip || String(p.address ?? '').match(/\b\d{5}(?:-\d{4})?\b/)?.[0];
    if (!zip) { incomplete.push(p); continue; }

    const geo = await locateByAddress({ ...p, zip });
    await sleep(1100);
    if (!geo) { failed.push(p); continue; }

    const from = p.location?.coordinates ?? [0, 0];
    const dist = miles(from, [geo.lng, geo.lat]);
    if (dist < 0.1) { same += 1; continue; }

    const where = [p.address, p.city, p.zip].filter(Boolean).join(', ');
    console.log(`→ ${String(p.fullName).padEnd(26).slice(0, 26)} moves ${dist.toFixed(1).padStart(7)} mi  to "${where}"`);
    if (APPLY) await saveTradeProLocation(p._id, geo);
    moved += 1;
  }

  if (incomplete.length) {
    console.log('\nIncomplete address (no ZIP code) — skipped, left where they are:');
    for (const p of incomplete) console.log(`  • ${p.fullName}: "${[p.address, p.city, p.state].filter(Boolean).join(', ')}"`);
  }
  if (failed.length) {
    console.log('\nAddress could not be found — left unchanged (fix the address in Trade Info or Compass):');
    for (const p of failed) console.log(`  • ${p.fullName}: "${[p.address, p.city, p.state, p.zip].filter(Boolean).join(', ')}"`);
  }
  console.log(`\n${pros.length} trade pros: ${moved} ${APPLY ? 'moved' : 'would move'}, ${same} already at their address, ${incomplete.length} skipped (incomplete), ${failed.length} not found.`);
} finally {
  await mongoose.disconnect();
}
