// Fills TradePro.bookings[].tradeName on bookings saved before bookings recorded
// which trade they are for (a pro may offer several — utils/tradeList.js).
//
// For each such booking, the trade comes from that job's own booking messages
// (same pro, same day, same project — or, for a Quick Search booking, the same
// contractor). A pro with only one trade gets that trade. Anything else is
// left as it is and listed.
//
// Dry run by default (reads only). Add --apply to write.
//   node scripts/backfillBookingTrades.js [--apply]
import 'dotenv/config';
import mongoose from 'mongoose';
import { proTrades, bookedTradeName } from '../utils/tradeList.js';

const apply = process.argv.includes('--apply');
await mongoose.connect(process.env.MONGO_URI);
const db = mongoose.connection.db;
console.log(`DB: ${mongoose.connection.host}  ·  ${apply ? 'APPLY' : 'dry run (add --apply to write)'}`);

const pros = await db.collection('tradepros').find(
  { bookings: { $elemMatch: { $or: [{ tradeName: { $exists: false } }, { tradeName: null }, { tradeName: '' }] } } },
  { projection: { fullName: 1, bookings: 1, trades: 1, professionality: 1, hourlyRate: 1 } },
).toArray();

let filled = 0, unknown = 0;
for (const pro of pros) {
  const mine = proTrades(pro);
  for (const b of pro.bookings) {
    if (b.tradeName) continue;
    const msgs = await db.collection('messages').find({
      tradePro: pro._id,
      // (an empty list of days used to match nothing: fall back to the booking's day)
      requestedDate: { $in: b.dates?.length ? b.dates : [b.booking_date] },
      tradeName: { $nin: [null, ''] },
      // only a message that PROVES this booking: a confirmed one for a booked
      // day, the application for one that is still waiting. A request that is
      // pending or was rejected says nothing about what was booked.
      $or: b.status === 'order'
        ? [{ type: 'application', status: { $in: ['pending', 'accepted'] } }]
        : [{ type: { $in: ['approval', 'worker_offer', 'availability'] }, status: 'approved' }, { type: 'application', status: 'accepted' }],
      ...(b.siteId ? { site: b.siteId } : { site: null, ...(b.contractorId && { contractor: b.contractorId }) }),
    }).project({ tradeName: 1 }).toArray();
    const names = [...new Set(msgs.map((m) => bookedTradeName(pro, m.tradeName)))];
    const trade = names.length === 1 ? names[0] : (mine.length === 1 ? mine[0].name : null);
    console.log(`  ${pro.fullName} · ${b.dates?.join(',')} · ${b.siteName || '(direct)'} → ${trade ?? `?? (${names.join(' / ') || 'no messages'})`}`);
    if (!trade) { unknown++; continue; }
    filled++;
    if (apply) {
      await db.collection('tradepros').updateOne(
        { _id: pro._id, 'bookings._id': b._id },
        { $set: { 'bookings.$.tradeName': trade } },
      );
    }
  }
}
console.log(`Bookings filled: ${filled}  ·  left unknown: ${unknown}`);
await mongoose.disconnect();
