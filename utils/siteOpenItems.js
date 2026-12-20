import { tradesLabel, tradeNames } from './tradeList.js';
import stripe from './stripe.js';
import Message from '../models/Message.js';
import TradePro from '../models/TradePro.js';
import WorkHoursOrder from '../models/WorkHoursOrder.js';
import { deliverMail } from './safeMail.js';
import { tradeProjectCancelledEmail } from '../email_templates/projectCancelled.js';

/**
 * Open items on a project — what a contractor is shown before deleting it.
 *
 *   blocking: false → cleaned up automatically when the project is deleted
 *     • trade pros booked on the project      → removed from their schedules
 *     • accepted applications / approvals /
 *       worker offers                          → removed
 *     • deposit holds on the contractor's card → Stripe hold cancelled (money released)
 *     • the UNUSED part of a charged deposit   → refunded to the contractor's card
 *
 *   blocking: true  → a trade pro is owed money; must be settled first
 *     • hours submitted, awaiting approval
 *     • approved work order not yet paid
 *
 * Paid orders and receipts are history, not open items — they are kept.
 *
 * Deposits: approving a trade pro's hours CAPTURES (charges) the whole deposit,
 * so a charged deposit is the normal state of a finished job, not an anomaly.
 * What matters is how much of it was used. Stripe is asked for the real state
 * each time — the status saved on our messages is only a hint (older records
 * still say "held" long after the charge).
 */

const OPEN_MESSAGE_TYPES = ['application', 'availability', 'approval', 'worker_offer', 'reschedule'];
const DEPOSIT_LIVE       = ['held', 'captured'];
// PaymentIntent states that are still only an authorisation and can be cancelled
const CANCELLABLE        = ['requires_capture', 'requires_payment_method', 'requires_confirmation', 'requires_action'];

const usd = (cents) => `$${(cents / 100).toFixed(2)}`;

const conflict = (message) => Object.assign(new Error(message), { statusCode: 409 });

/**
 * Real state of one deposit PaymentIntent for a project.
 *   { state: 'hold' }                                   → authorised, not charged
 *   { state: 'charged', chargedCents, usedCents,
 *     refundedCents, unusedCents }                      → captured
 *   { state: 'none' }                                   → cancelled / nothing live
 *   { state: 'processing' }                             → Stripe still working on it
 *
 * "Used" = what the approved work orders took from this deposit (deposit_sum;
 * for older orders order_sum — the amount taken from the contractor for the
 * job: the trade pro's payout plus the platform fee), capped at what was
 * charged — anything above the deposit was charged separately as overage.
 */
async function getDepositState(paymentIntentId, siteId) {
  const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] });

  if (pi.status === 'canceled')            return { state: 'none' };
  if (CANCELLABLE.includes(pi.status))     return { state: 'hold' };
  if (pi.status !== 'succeeded')           return { state: 'processing' };

  const chargedCents  = pi.amount_received ?? pi.amount ?? 0;
  const refundedCents = (pi.latest_charge && typeof pi.latest_charge === 'object'
    ? pi.latest_charge.amount_refunded : 0) ?? 0;

  const orders = await WorkHoursOrder.find({
    site_id: siteId, stripePaymentIntentId: paymentIntentId, status: 'approved',
  }).select('order_sum deposit_sum').lean();
  // deposit_sum = the part of the job that was paid from the deposit. Orders
  // from before it was recorded drew (at most) their whole amount.
  const orderCents = Math.round(orders.reduce((s, o) => s + (o.deposit_sum ?? o.order_sum ?? 0), 0) * 100);
  const usedCents  = Math.min(chargedCents, orderCents);

  return {
    state: 'charged',
    chargedCents, usedCents, refundedCents,
    unusedCents: Math.max(0, chargedCents - usedCents - refundedCents),
  };
}

// One entry per deposit PaymentIntent on the project. Confirming a deposit
// stamps the same PaymentIntent on both the worker offer and the deposit
// record, so messages are grouped — otherwise the deposit shows up twice.
function depositsByIntent(msgs) {
  const byIntent = new Map();
  for (const m of msgs) {
    if (!m.stripeDepositIntentId || !DEPOSIT_LIVE.includes(m.depositStatus)) continue;
    const prev = byIntent.get(m.stripeDepositIntentId);
    // Prefer the deposit record itself — it carries the amount and the trade pro
    if (!prev || (m.type === 'payment' && prev.type !== 'payment')) byIntent.set(m.stripeDepositIntentId, m);
  }
  return byIntent;
}

export async function getSiteOpenItems(site) {
  const siteId = site._id;
  const [bookedPros, msgs, unpaidOrders] = await Promise.all([
    TradePro.find({ 'bookings.siteId': siteId }).select('fullName professionality bookings trades hourlyRate').lean(),
    Message.find({ site: siteId })
      .populate('tradePro', 'fullName professionality trades hourlyRate')
      .select('type status tradeName requestedDate workersOffered min_deposit depositStatus stripeDepositIntentId tradePro')
      .lean(),
    WorkHoursOrder.find({ site_id: siteId, status: 'approved', paymentStatus: { $ne: 'paid' } })
      .populate('trade_id', 'fullName professionality trades hourlyRate')
      .select('date order_sum paymentStatus trade_id trade_professionality')
      .lean(),
  ]);

  const items = [];
  // "Pat (Painter)" — the trade of THE JOB. A pro who offers several trades
  // used to be listed with all of them ("Pat (Painter, Plumber)") on every line.
  const who = (tp, trade) => {
    const label = trade || tradesLabel(tp);
    return tp?.fullName ? `${tp.fullName}${label ? ` (${label})` : ''}` : (trade || 'Trade professional');
  };
  const lc = (s) => String(s ?? '').trim().toLowerCase();
  // The trade of a booking saved without one: the slot this pro fills on the project
  const slotOf = (pro) => {
    const mine = (site.tradesNeeded ?? []).filter((t) => t.tradeProId && String(t.tradeProId) === String(pro._id));
    return mine.length === 1 ? mine[0].name : null;
  };
  // Trades that have a booking in the list (a trade unknown → every trade of that pro)
  const bookedTradeNames = new Set();

  // Bookings on trade pros' schedules
  for (const pro of bookedPros) {
    for (const b of pro.bookings.filter((x) => String(x.siteId) === String(siteId))) {
      const dates = (b.dates?.length ? b.dates : [b.booking_date]).filter(Boolean);
      // 'order' = the trade pro applied and the contractor has not accepted yet
      // (it becomes 'booked' on acceptance). Calling that "booked" overstated
      // what the contractor is about to cancel.
      const pending = b.status === 'order';
      const trade   = b.tradeName || slotOf(pro);
      for (const n of (trade ? [trade] : tradeNames(pro))) bookedTradeNames.add(lc(n));
      items.push({
        kind:       'booking',
        pending,
        label:      pending ? `${who(pro, trade)} applied — not confirmed yet` : `${who(pro, trade)} is booked`,
        detail:     dates.join(', '),
        tradeProId: String(pro._id),
        dates,
        blocking:   false,
      });
    }
  }

  // Assigned slots with no booking found (e.g. older data)
  for (const t of (site.tradesNeeded ?? []).filter((x) => x.assigned)) {
    // (This used to look for "(Painter)" in the booking's text — never found
    // once a pro was listed as "(Painter, Plumber)", so a booked job was
    // listed a second time as "Painter slot is filled".)
    if (!bookedTradeNames.has(lc(t.name))) {
      items.push({ kind: 'assigned', label: `${t.name} slot is filled`, detail: t.requiredDate || '', blocking: false });
    }
  }

  // Deposits — one item per PaymentIntent, described by its real state at Stripe
  const deposits = depositsByIntent(msgs);
  for (const [intentId, m] of deposits) {
    let dep;
    try {
      dep = await getDepositState(intentId, siteId);
    } catch (err) {
      // Can't reach Stripe: still show the deposit so it isn't silently dropped.
      // Deleting will re-check and refuse rather than guess.
      console.error(`[siteOpenItems] could not check deposit ${intentId}: ${err.message}`);
      items.push({
        kind:     'deposit',
        label:    `Deposit for ${who(m.tradePro, m.tradeName)}`,
        detail:   'Its status could not be checked right now',
        amount:   m.min_deposit ?? null,
        blocking: false,
      });
      continue;
    }

    if (dep.state === 'hold' || dep.state === 'processing') {
      // One card hold can cover several trade pros — each has their own
      // deposit record with their share, and each is told when it is released.
      const records = msgs.filter((x) => x.type === 'payment' && x.status === 'deposited'
        && x.stripeDepositIntentId === intentId && DEPOSIT_LIVE.includes(x.depositStatus));
      for (const r of (records.length ? records : [m])) {
        items.push({
          kind:       'deposit',
          tradeProId: r.tradePro?._id ? String(r.tradePro._id) : null,
          label:      `Deposit held for ${who(r.tradePro, r.tradeName)}`,
          detail:     r.min_deposit != null ? `$${r.min_deposit}` : '',
          amount:     r.min_deposit ?? null,
          blocking:   false,
        });
      }
    } else if (dep.state === 'charged' && dep.unusedCents > 0) {
      // No tradeProId: this refund is between the contractor and their card —
      // it is not a "your deposit was released" event for the trade pro.
      items.push({
        kind:     'deposit_refund',
        label:    'Unused deposit will be refunded to your card',
        detail:   `${usd(dep.unusedCents)} of the ${usd(dep.chargedCents)} charged`,
        amount:   dep.unusedCents / 100,
        blocking: false,
      });
    }
    // charged and fully used, or cancelled → history, nothing open
  }

  for (const m of msgs) {
    // Deposit-carrying messages were handled above (grouped per PaymentIntent)
    if (m.stripeDepositIntentId && DEPOSIT_LIVE.includes(m.depositStatus)) continue;
    // Hours submitted by a trade pro, waiting for the contractor
    if (m.type === 'payment' && m.status === 'pending') {
      items.push({ kind: 'payment_request', label: `${who(m.tradePro, m.tradeName)} submitted hours — awaiting your approval`, detail: '', blocking: true });
      continue;
    }
    // Accepted / approved arrangements still open
    if (OPEN_MESSAGE_TYPES.includes(m.type) && ['accepted', 'approved'].includes(m.status)) {
      items.push({
        kind:     m.type,
        tradeProId: m.tradePro?._id ? String(m.tradePro._id) : null,
        dates:    m.requestedDate ? [m.requestedDate] : [],
        label:    `${who(m.tradePro, m.tradeName)} — ${m.type === 'application' ? 'application accepted' : m.type === 'worker_offer' ? 'worker offer approved' : 'booking approved'}`,
        detail:   m.requestedDate || '',
        blocking: false,
      });
    }
  }

  for (const o of unpaidOrders) {
    items.push({
      kind:     'unpaid_order',
      label:    `${who(o.trade_id, o.trade_professionality)} — approved work not yet paid`,
      detail:   [o.date, o.order_sum != null ? `$${o.order_sum}` : ''].filter(Boolean).join(' · '),
      blocking: true,
    });
  }

  return { items, blocking: items.some((i) => i.blocking) };
}

/**
 * Cleans up a project's non-blocking open items before it is deleted:
 * settles each deposit, removes bookings from trade pros' schedules and
 * removes the open arrangement messages.
 *
 * Deposits, by their real state at Stripe (re-checked here, right before any
 * money moves — never taken from the earlier listing):
 *   • still a hold          → cancelled; nothing was ever charged
 *   • charged, part unused  → ONLY the unused part is refunded to the
 *                             contractor's card. Money already paid out to
 *                             trade pros for approved work is not touched.
 *   • charged, fully used   → nothing to do
 *
 * Throws a 409 (project is NOT deleted) if Stripe can't be reached or a
 * cancel/refund fails — better to keep the project than to delete it and leave
 * the contractor's money stranded.
 *
 * @returns {{ refundedCents: number }} total refunded across the project's deposits
 */
export async function releaseSiteOpenItems(siteId) {
  const msgs = await Message.find({
    site: siteId, depositStatus: { $in: DEPOSIT_LIVE }, stripeDepositIntentId: { $ne: null },
  }).select('stripeDepositIntentId depositStatus type').lean();

  let refundedCents = 0;

  for (const intentId of depositsByIntent(msgs).keys()) {
    let dep;
    try {
      dep = await getDepositState(intentId, siteId);
    } catch (err) {
      console.error(`[siteOpenItems] deposit ${intentId} check failed: ${err.message}`);
      throw conflict('We could not check this project\'s deposit with the payment provider. The project was not deleted — please try again in a moment.');
    }

    if (dep.state === 'processing') {
      throw conflict('A deposit payment for this project is still processing. The project was not deleted — please try again in a few minutes.');
    }

    try {
      if (dep.state === 'hold') {
        await stripe.paymentIntents.cancel(intentId);
        await Message.updateMany({ stripeDepositIntentId: intentId }, { depositStatus: 'released' });
      } else if (dep.state === 'charged' && dep.unusedCents > 0) {
        await stripe.refunds.create(
          {
            payment_intent: intentId,
            amount:         dep.unusedCents,
            reason:         'requested_by_customer',
            metadata:       { siteId: String(siteId), why: 'project_deleted_unused_deposit' },
          },
          // Same unused amount on the same charge = same refund. A retried or
          // double-clicked delete can't refund twice; once a refund lands,
          // refundedCents changes and unusedCents drops to zero anyway.
          { idempotencyKey: `unused-deposit-${intentId}-${dep.refundedCents}-${dep.unusedCents}` }
        );
        refundedCents += dep.unusedCents;
        console.log(`[siteOpenItems] refunded unused deposit ${usd(dep.unusedCents)} of ${usd(dep.chargedCents)} — PI ${intentId}, site ${siteId}`);
      }
    } catch (err) {
      console.error(`[siteOpenItems] deposit ${intentId} release failed: ${err.message}`);
      throw conflict('The payment provider could not release or refund this project\'s deposit. The project was not deleted — please try again, or contact support if it keeps happening.');
    }
  }

  await Promise.all([
    TradePro.updateMany({ 'bookings.siteId': siteId }, { $pull: { bookings: { siteId } } }),
    Message.deleteMany({
      site: siteId,
      $or: [
        { type: { $in: OPEN_MESSAGE_TYPES } },
        { type: 'payment', status: 'deposited' },
      ],
    }),
  ]);

  return { refundedCents };
}

/**
 * Emails each trade pro affected by a deleted project (booked, accepted/approved,
 * or a deposit held for them) — one mail per pro with their removed dates.
 * Called after the project is gone; a failed email never undoes the delete.
 */
export async function notifyTradeProsProjectCancelled(items, { contractorName, siteLabel }) {
  const byPro = new Map();
  for (const it of items) {
    if (!it.tradeProId || it.blocking) continue;
    const entry = byPro.get(it.tradeProId) ?? { dates: new Set(), depositReleased: false };
    (it.dates ?? []).forEach((d) => d && entry.dates.add(d));
    if (it.kind === 'deposit') entry.depositReleased = true;
    byPro.set(it.tradeProId, entry);
  }
  if (!byPro.size) return [];

  const pros = await TradePro.find({ _id: { $in: [...byPro.keys()] } }).select('fullName email').lean();
  const results = [];
  for (const pro of pros) {
    const { dates, depositReleased } = byPro.get(String(pro._id));
    results.push(await deliverMail({
      to:    pro.email,
      stage: 'project_cancelled_trade',
      build: () => tradeProjectCancelledEmail({
        tradeName:  pro.fullName,
        contractorName,
        siteLabel,
        dates:      [...dates].sort(),
        depositReleased,
      }),
    }));
  }
  return results;
}
