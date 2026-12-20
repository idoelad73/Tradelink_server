// Moves every trade pro from the old single trade + rate
//   { professionality: 'Painter', hourlyRate: 40 }
// to the list of trades
//   { trades: [{ name: 'Painter', hourlyRate: 40 }] }
// and removes the two old fields. (The steps live in utils/tradeList.js, where
// tests/api/tradeList.test.js runs them.)
//
// Safe to run more than once: a pro who already has a list keeps it (only the
// old fields are removed). A pro with an old trade but no rate gets rate 0
// ("no rate" — they are asked to set it before they can be booked).
//
// Dry run by default (reads only). Add --apply to write.
//   node scripts/migrateTradeList.js [--apply]
import 'dotenv/config';
import mongoose from 'mongoose';
import { NOT_ON_TRADE_LIST, OLD_FIELDS_TO_LIST, ON_TRADE_LIST, REMOVE_OLD_FIELDS } from '../utils/tradeList.js';

const apply = process.argv.includes('--apply');
await mongoose.connect(process.env.MONGO_URI);
const col = mongoose.connection.db.collection('tradepros');
console.log(`DB: ${mongoose.connection.host}  ·  ${apply ? 'APPLY' : 'dry run (add --apply to write)'}`);

const toMove = await col.find(NOT_ON_TRADE_LIST, { projection: { fullName: 1, professionality: 1, hourlyRate: 1 } }).toArray();
const leftover = await col.countDocuments({ ...ON_TRADE_LIST, $or: [{ professionality: { $exists: true } }, { hourlyRate: { $exists: true } }] });
const noTrade = await col.countDocuments({ 'trades.0': { $exists: false }, $or: [{ professionality: { $exists: false } }, { professionality: '' }, { professionality: null }] });

console.log(`To move to a trade list : ${toMove.length}`);
for (const p of toMove) console.log(`  ${p.fullName}: ${p.professionality} · $${p.hourlyRate ?? 0}/hr`);
console.log(`Already on a list, old fields still there: ${leftover}`);
if (noTrade) console.log(`⚠️  Pros with no trade at all (left as they are): ${noTrade}`);

if (apply) {
  const moved   = await col.updateMany(NOT_ON_TRADE_LIST, OLD_FIELDS_TO_LIST);
  const cleaned = await col.updateMany(ON_TRADE_LIST, REMOVE_OLD_FIELDS);
  // the index on the removed field
  try { await col.dropIndex('professionality_1'); console.log('Dropped index professionality_1'); } catch { /* not there */ }
  console.log(`Moved: ${moved.modifiedCount}  ·  old fields removed: ${cleaned.modifiedCount}`);
}

await mongoose.disconnect();
