import Message from '../models/Message.js';
import WorkHoursOrder from '../models/WorkHoursOrder.js';
import TradePro from '../models/TradePro.js';
import { jobDays } from './jobDays.js';

/**
 * Deposit ledger — who owns which part of a card hold.
 *
 * A contractor places ONE card hold for a project, and that hold can cover
 * several bookings (several trade pros). It used to be recorded under one trade
 * pro only, for the whole amount:
 *   • that pro's approval took the whole hold, including the others' part;
 *   • the other pros had "no deposit": their full job was charged again to the
 *     contractor's saved card, and their clock said "no deposit held".
 *
 * Now every booking the hold covers gets its own deposit record (a `payment` /
 * `deposited` Message) carrying ITS share:
 *
 *   min_deposit        the share, in dollars
 *   deposit_returned   the part of the share already given back to the contractor
 *   used               the part taken by approved work = Σ order.deposit_sum of
 *                      the orders that point at this record (never stored twice)
 *   remaining          share − used − returned
 *
 * Older data ("pool"): a hold recorded under one trade pro for the whole
 * project. Every booking the hold was stamped on draws from that one record,
 * first come first served — nobody is charged twice, nothing is split.
 */

export const BOOKING_TYPES = ['approval', 'worker_offer'];
// Booking / deposit statuses that mean "a card hold is in place (or was charged)"
export const DEPOSIT_HELD  = ['held', 'captured'];

export const toCents = (dollars) => Math.round((Number(dollars) || 0) * 100);

/**
 * Splits one hold (cents) between the bookings it covers.
 * `weights` are the bookings' own deposit amounts in dollars. When they add up
 * to the hold they are used as they are. When some bookings have no amount on
 * record and the others leave room, the known ones keep theirs and the rest of
 * the hold goes to the unknown ones. Otherwise the hold is divided in the same
 * proportions (equally when no amount is known). Always sums to totalCents.
 */
export function splitDepositCents(totalCents, weights) {
  const n = weights.length;
  if (!n) return [];
  const w   = weights.map((x) => Math.max(0, toCents(x)));
  const sum = w.reduce((s, x) => s + x, 0);
  if (sum === totalCents) return w;

  const unknown = w.map((x, i) => (x === 0 ? i : -1)).filter((i) => i >= 0);
  if (unknown.length && unknown.length < n && sum < totalCents) {
    const rest   = totalCents - sum;
    const each   = Math.floor(rest / unknown.length);
    const shares = [...w];
    unknown.forEach((i, k) => { shares[i] = each + (k < rest - each * unknown.length ? 1 : 0); });
    return shares;
  }

  const basis    = sum > 0 ? w : w.map(() => 1);
  const basisSum = sum > 0 ? sum : n;
  const shares   = basis.map((x) => Math.floor((totalCents * x) / basisSum));
  let left = totalCents - shares.reduce((s, x) => s + x, 0);
  // leftover cents go to the largest remainders first
  const order = basis
    .map((x, i) => ({ i, rem: (totalCents * x) % basisSum }))
    .sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (let k = 0; left > 0; k = (k + 1) % n, left--) shares[order[k].i] += 1;
  return shares;
}

/**
 * The deposit record that pays for one trade pro's hours on one job.
 *   { record, shared: false }  the booking's own record
 *   { record, shared: true }   older data: the project's single record, kept
 *                              under another trade pro
 *   null                       no deposit
 */
export async function findDepositFor({ tradeId, siteId, contractorId, date, tradeName = null }) {
  let own = await Message.find({
    tradePro: tradeId, site: siteId ?? null, contractor: contractorId, type: 'payment', status: 'deposited',
  }).sort({ createdAt: -1 }).lean();
  // A pro with several trades can have two jobs — two deposits — with this
  // contractor: only the deposit of THIS job's trade (or one saved without a trade)
  // — never the deposit of their other job. (When this job had no deposit of
  // its own it used to take the other trade's: that job then had to be
  // charged in full again.)
  const otherTrade = (m) => !!tradeName && !!m?.tradeName && String(m.tradeName).toLowerCase() !== String(tradeName).toLowerCase();
  if (tradeName) own = own.filter((m) => !otherTrade(m));

  if (own.length) {
    const live = own.filter((m) => !['expired', 'released'].includes(m.depositStatus));
    // A Quick Search booking (no project): the same pro can be booked for the
    // same trade on two days — two jobs, two deposits. Only the deposit of
    // this job's own day(s) pays for it. (It used to fall back to ANY live
    // deposit of the trade: day 2, with no deposit, was paid from day 1's —
    // and day 1 was then charged in full again.) A deposit saved without a
    // day (older data) still counts.
    if (!siteId && date) {
      const pro  = await TradePro.findById(tradeId).select('bookings').lean();
      const days = jobDays(pro, { contractorId, date, tradeName });
      const mine = own.filter((m) => !m.requestedDate || days.includes(m.requestedDate));
      if (!mine.length) return null;
      const record = mine.find((m) => m.requestedDate === date) || mine.find((m) => live.includes(m)) || mine[0];
      return { record, shared: false };
    }
    const record = (date && own.find((m) => m.requestedDate === date)) || live[0] || own[0];
    return { record, shared: false };
  }

  if (siteId) {
    const bookings = await Message.find({
      tradePro: tradeId, site: siteId, contractor: contractorId,
      type: { $in: BOOKING_TYPES }, stripeDepositIntentId: { $ne: null },
    }).sort({ createdAt: -1 }).lean();
    // this job's booking (the pro may hold two there, one per trade)
    const booking = bookings.find((b) => !otherTrade(b));
    if (booking) {
      const records = await Message.find({
        site: siteId, contractor: contractorId, type: 'payment', status: 'deposited',
        stripeDepositIntentId: booking.stripeDepositIntentId,
      }).lean();
      // the project's single record kept under ANOTHER trade pro (older data)
      // — not this pro's own record for their other trade
      const record = records.find((r) => !(String(r.tradePro) === String(tradeId) && otherTrade(r)));
      if (record) return { record, shared: true };
    }
  }
  return null;
}

/**
 * Where one deposit record stands, in cents.
 *   mode 'ledger'  the record is one booking's own share
 *   mode 'pool'    older data: one record shared by the whole project
 *   piUsedCents    everything approved work has taken from the hold so far
 */
export async function depositAccount(record, { shared = false } = {}) {
  const piId       = record.stripeDepositIntentId ?? null;
  const shareCents = toCents(record.min_deposit);

  let mode = record.deposit_returned != null ? 'ledger' : null;
  if (!mode) {
    const covers = piId
      ? await Message.countDocuments({ stripeDepositIntentId: piId, type: { $in: BOOKING_TYPES } })
      : 0;
    mode = (shared || covers > 1) ? 'pool' : 'ledger';
  }

  const orders = piId
    ? await WorkHoursOrder.find({ contractor_id: record.contractor, stripePaymentIntentId: piId, status: 'approved' })
        .select('order_sum deposit_sum depositMessageId trade_id').lean()
    : [];
  // An order from before deposit_sum existed drew (at most) its whole amount
  const drawn = (o) => toCents(o.deposit_sum ?? o.order_sum);
  const mine  = mode === 'pool'
    ? orders
    : orders.filter((o) => (o.depositMessageId
        ? String(o.depositMessageId) === String(record._id)
        : String(o.trade_id) === String(record.tradePro)));

  const usedCents     = Math.min(shareCents, mine.reduce((s, o) => s + drawn(o), 0));
  const returnedCents = Math.min(shareCents - usedCents, toCents(record.deposit_returned));
  return {
    mode, piId, shareCents, usedCents, returnedCents,
    remainingCents: Math.max(0, shareCents - usedCents - returnedCents),
    piUsedCents:    orders.reduce((s, o) => s + drawn(o), 0),
  };
}

/** What the OTHER bookings covered by the same hold still have left, in cents. */
export async function siblingsRemainingCents(record) {
  if (!record.stripeDepositIntentId) return 0;
  const siblings = await Message.find({
    stripeDepositIntentId: record.stripeDepositIntentId, type: 'payment', status: 'deposited',
    _id: { $ne: record._id },
  }).lean();
  let sum = 0;
  for (const s of siblings) sum += (await depositAccount(s)).remainingCents;
  return sum;
}

/** Records that part of a share went back to the contractor (no live-update noise). */
export const setDepositReturned = (recordId, cents) =>
  Message.collection.updateOne({ _id: recordId }, { $set: { deposit_returned: cents / 100 } });
