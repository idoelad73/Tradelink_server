/**
 * Fills `zip` and `city` on existing projects from their street address, so
 * trade pros see "City · ZIP" for them too. Run from server/ directory:
 *
 *   node --env-file=.env.production scripts/backfillSiteZipCity.js           (dry run)
 *   node --env-file=.env.production scripts/backfillSiteZipCity.js --apply
 *
 * Changes only `zip` / `city` on projects that don't have a ZIP yet. Project
 * names, street addresses and map coordinates are left as they are. Projects
 * whose address has no readable US ZIP are listed — the contractor should edit
 * those (or fix them in Compass). Safe to re-run.
 */

import mongoose from 'mongoose';
import Site from '../models/Site.js';
import { parseUsAddress, siteLocationLabel } from '../utils/siteLocation.js';

const MONGO_URI = process.env.MONGO_URI;
if (!MONGO_URI) { console.error('MONGO_URI not set'); process.exit(1); }
const APPLY = process.argv.includes('--apply');

await mongoose.connect(MONGO_URI);
try {
  const db = mongoose.connection;
  console.log(`Target: ${db.host} / "${db.name}"${APPLY ? '' : '   (dry run — add --apply to write)'}\n`);

  const sites = await Site.find({ $or: [{ zip: { $exists: false } }, { zip: '' }, { zip: null }] })
    .select('name address type zip city').lean();

  const updates = [];
  const unreadable = [];
  for (const s of sites) {
    const { zip, city } = parseUsAddress(s.address);
    if (!zip) { unreadable.push(s); continue; }
    updates.push({ s, zip, city });
    console.log(`✓ ${s.name.padEnd(34).slice(0, 34)} "${s.address}"  →  ${siteLocationLabel({ zip, city })}`);
  }

  if (unreadable.length) {
    console.log(`\nNo US ZIP found in the address — trade pros will see "${siteLocationLabel({ type: 'residential' })}" / "${siteLocationLabel({ type: 'commercial' })}":`);
    unreadable.forEach((s) => console.log(`✗ ${s.name}  "${s.address}"  (_id ${s._id})`));
  }

  if (APPLY && updates.length) {
    await Site.bulkWrite(updates.map(({ s, zip, city }) => ({
      updateOne: { filter: { _id: s._id }, update: { $set: { zip, city } } },
    })));
  }
  console.log(`\n${updates.length} project(s) ${APPLY ? 'updated' : 'would be updated'}, ${unreadable.length} need a manual ZIP, ${sites.length} checked.`);
} finally {
  await mongoose.disconnect();
}
