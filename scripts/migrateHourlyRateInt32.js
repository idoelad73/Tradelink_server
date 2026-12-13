/**
 * One-time data fix: store every trade pro's hourly rate as a whole number
 * (Int32), and 0 where there is none.
 *
 * The model now declares `hourlyRate` as Int32 with default 0. Accounts saved
 * before that can still hold: no rate at all (null / missing), a rate stored as
 * a Double (50.0), or a rate with cents (45.5). This script rewrites them:
 *
 *   null / missing / not a number  → 0   ("no rate" — the pro must set one)
 *   50.0                           → 50
 *   45.5                           → 46  (rounded to the nearest dollar)
 *
 * It only LISTS what it would change, unless you add --apply:
 *
 *   node --env-file=.env.production scripts/migrateHourlyRateInt32.js           (dry run)
 *   node --env-file=.env.production scripts/migrateHourlyRateInt32.js --apply   (writes)
 *
 * No names, emails or passwords are printed — only ids and rates.
 * Safe to run twice: the second run finds nothing to change.
 */
import mongoose from 'mongoose';
import { NOT_INT32_RATE, HOURLY_RATE_TO_INT32 } from '../utils/hourlyRate.js';

const apply = process.argv.includes('--apply');
if (!process.env.MONGO_URI) { console.error('MONGO_URI not set'); process.exit(1); }

await mongoose.connect(process.env.MONGO_URI);
try {
  const pros = mongoose.connection.db.collection('tradepros');
  console.log(`Database: ${mongoose.connection.name} — ${apply ? 'APPLYING changes' : 'dry run (nothing is written)'}\n`);

  const rows = await pros.find(NOT_INT32_RATE, { projection: { hourlyRate: 1 } }).toArray();
  if (!rows.length) {
    console.log('Every hourly rate is already a whole number (Int32). Nothing to do.');
  } else {
    const noRate = rows.filter((r) => typeof r.hourlyRate !== 'number');
    const cents  = rows.filter((r) => typeof r.hourlyRate === 'number' && !Number.isInteger(r.hourlyRate));
    const whole  = rows.length - noRate.length - cents.length;
    console.log(`${rows.length} trade pro(s) to rewrite:`);
    console.log(`  ${noRate.length} with no rate          → 0`);
    console.log(`  ${whole} whole number, old type → same number as Int32`);
    console.log(`  ${cents.length} with cents            → rounded to the nearest dollar`);
    for (const r of cents) console.log(`     ${r._id}: ${r.hourlyRate} → ${Math.floor(r.hourlyRate + 0.5)}`);

    if (apply) {
      const result = await pros.updateMany(NOT_INT32_RATE, HOURLY_RATE_TO_INT32);
      console.log(`\nRewritten: ${result.modifiedCount}`);
    } else {
      console.log('\nDry run only. Add --apply to write these changes.');
    }
  }
} finally {
  await mongoose.disconnect();
}
