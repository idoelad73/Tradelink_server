// Fills receipts.money_transfer_status on receipts issued before the field existed.
//   1. every receipt without it → 'paid'
//   2. each trade pro's past wallet payouts (from Stripe) mark the receipts they
//      covered as 'payout' — matched by when Stripe released each job's money,
//      the same rule as a new payout (utils/receiptPayout.js)
//
// Dry run by default (reads only). Add --apply to write; add --reset as well to
// clear earlier matches first and redo them (receipts back to 'paid').
//   node scripts/backfillReceiptTransferStatus.js [--apply] [--reset]
import 'dotenv/config';
import mongoose from 'mongoose';
import Receipt from '../models/Receipt.js';
import TradePro from '../models/TradePro.js';
import stripe from '../utils/stripe.js';
import { markReceiptsPaidOut, orderAvailability } from '../utils/receiptPayout.js';

const apply = process.argv.includes('--apply');
const reset = process.argv.includes('--reset');
await mongoose.connect(process.env.MONGO_URI);
console.log(`DB: ${mongoose.connection.host}  ·  ${apply ? 'APPLY' : 'dry run (add --apply to write)'}`);

const missing = await Receipt.countDocuments({ money_transfer_status: { $exists: false } });
console.log(`Receipts without a status: ${missing}`);
if (apply && missing) {
  await Receipt.collection.updateMany(
    { money_transfer_status: { $exists: false } },
    { $set: { money_transfer_status: 'paid', payout_id: null, payout_at: null } },
  );
}

if (apply && reset) {
  const r = await Receipt.updateMany({}, { money_transfer_status: 'paid', payout_id: null, payout_at: null });
  console.log(`Reset ${r.modifiedCount} receipt(s) to 'paid'`);
}

const pros = await TradePro.find({ stripeAccountId: { $ne: null } }).select('fullName stripeAccountId').lean();
for (const pro of pros) {
  let payouts = [];
  try {
    for await (const p of stripe.payouts.list({ limit: 100 }, { stripeAccount: pro.stripeAccountId })) payouts.push(p);
  } catch (err) {
    console.log(`  ${pro.fullName}: could not read payouts (${err.message})`);
    continue;
  }
  payouts = payouts.filter((p) => !['failed', 'canceled'].includes(p.status)).sort((a, b) => a.created - b.created);
  if (!payouts.length) continue;
  console.log(`  ${pro.fullName}: ${payouts.length} payout(s) — ${payouts.map((p) => `${p.id} $${(p.amount / 100).toFixed(2)}`).join(', ')}`);
  if (!apply) continue;
  const availability = await orderAvailability(pro.stripeAccountId);
  for (const p of payouts) {
    const orders = await markReceiptsPaidOut(pro._id, p, availability);
    console.log(`    ${p.id}: ${orders.length} job(s) marked 'payout'`);
  }
}

await mongoose.disconnect();
