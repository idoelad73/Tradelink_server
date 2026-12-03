/**
 * READ-ONLY diagnostic: why did a booking never reach the deposit step?
 * Prints the booking / deposit messages between one trade pro and one contractor,
 * plus the project trade slot they belong to. No names, emails or passwords are
 * printed — only ids, statuses, dates and amounts. Nothing is written.
 *
 *   node --env-file=.env.production scripts/diagnoseDeposit.js <tradeProId> <contractorId>
 *
 * Look for: an approved 'approval' / 'worker_offer' message with min_deposit null
 * or 0 — the contractor is then never asked for a deposit.
 */
import mongoose from 'mongoose';

const [tradeId, contractorId] = process.argv.slice(2);
if (!/^[a-f0-9]{24}$/i.test(tradeId ?? '') || !/^[a-f0-9]{24}$/i.test(contractorId ?? '')) {
  console.error('Usage: node --env-file=.env.production scripts/diagnoseDeposit.js <tradeProId> <contractorId>');
  process.exit(1);
}
if (!process.env.MONGO_URI) { console.error('MONGO_URI not set'); process.exit(1); }

const oid = (s) => new mongoose.Types.ObjectId(s);
await mongoose.connect(process.env.MONGO_URI);
try {
  const db = mongoose.connection.db;
  console.log(`Database: ${mongoose.connection.name} (read-only check)\n`);

  const pro = await db.collection('tradepros').findOne({ _id: oid(tradeId) },
    { projection: { professionality: 1, hourlyRate: 1, stripeAccountId: 1, bookings: 1 } });
  const con = await db.collection('contractors').findOne({ _id: oid(contractorId) },
    { projection: { stripeCustomerId: 1, stripeDefaultPaymentMethod: 1 } });

  console.log('TRADE PRO  :', pro
    ? { trade: pro.professionality, hourlyRate: pro.hourlyRate ?? null, wallet: !!pro.stripeAccountId }
    : 'NOT FOUND');
  console.log('CONTRACTOR :', con
    ? { stripeCustomer: !!con.stripeCustomerId, savedCard: !!con.stripeDefaultPaymentMethod }
    : 'NOT FOUND');
  if (!pro || !con) process.exit(0);

  const msgs = await db.collection('messages').find({ tradePro: oid(tradeId), contractor: oid(contractorId) })
    .project({ type: 1, status: 1, site: 1, senderType: 1, requestedDate: 1, workersOffered: 1, totalHours: 1,
      min_deposit: 1, depositStatus: 1, stripeDepositIntentId: 1, tradeName: 1, createdAt: 1 })
    .sort({ createdAt: 1 }).toArray();

  console.log(`\nMESSAGES (${msgs.length}), oldest first:`);
  for (const m of msgs) {
    console.log(' ', JSON.stringify({
      id: m._id, type: m.type, status: m.status, from: m.senderType, site: m.site ?? null,
      trade: m.tradeName ?? null, date: m.requestedDate ?? null, workers: m.workersOffered ?? null,
      totalHours: m.totalHours ?? null, min_deposit: m.min_deposit ?? null,
      depositStatus: m.depositStatus ?? null, depositPI: m.stripeDepositIntentId ? 'yes' : 'no',
      created: m.createdAt,
    }));
  }

  const siteIds = [...new Set(msgs.map((m) => m.site).filter(Boolean).map(String))];
  for (const sid of siteIds) {
    const site = await db.collection('sites').findOne({ _id: oid(sid) }, { projection: { type: 1, tradesNeeded: 1, contractor: 1 } });
    const slot = site?.tradesNeeded?.find((t) => t.name?.toLowerCase() === (pro.professionality ?? '').toLowerCase());
    console.log(`\nSITE ${sid}:`, site ? {
      ownedByThisContractor: String(site.contractor) === contractorId,
      slot: slot ? {
        name: slot.name, budgetType: slot.budgetType ?? null, totalHours: slot.totalHours ?? null,
        maxAmount: slot.maxAmount ?? null, workers_no: slot.workers_no ?? null,
        requiredDate: slot.requiredDate ?? null, assigned: !!slot.assigned,
      } : `no "${pro.professionality}" slot`,
    } : 'NOT FOUND');
  }

  const related = (pro.bookings ?? []).filter((b) =>
    String(b.contractorId ?? '') === contractorId || siteIds.includes(String(b.siteId ?? '')));
  console.log('\nTRADE PRO BOOKINGS for this contractor:', JSON.stringify(related.map((b) => ({
    site: b.siteId ?? null, status: b.status, dates: b.dates, totalHours: b.totalHours ?? null, workers_no: b.workers_no ?? null,
  }))));

  // Plain-language verdict
  const approved = msgs.filter((m) => ['approval', 'worker_offer'].includes(m.type) && m.status === 'approved');
  const deposited = msgs.some((m) => m.type === 'payment' && m.status === 'deposited');
  console.log('\nVERDICT:');
  if (deposited) console.log('  A deposit WAS recorded for this pair.');
  else if (!approved.length) console.log('  No approved booking yet — the flow stopped before the deposit step.');
  else if (approved.every((m) => !(m.min_deposit > 0))) {
    console.log('  Booking approved but min_deposit is empty/0 → the contractor is never asked for a deposit.');
    if (!pro.hourlyRate) console.log('  Cause: the trade pro has no hourly rate.');
    else console.log('  Cause: the job has no hours (fixed $ budget slot, or a direct booking without hours).');
  } else console.log('  Approved with a deposit amount, but no deposit paid yet — the contractor should see the deposit alert.');
} finally {
  await mongoose.disconnect();
}
