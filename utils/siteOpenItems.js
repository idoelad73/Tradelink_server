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
 *
 *   blocking: true  → a trade pro is owed money; must be settled first
 *     • hours submitted, awaiting approval
 *     • approved work order not yet paid
 *
 * Paid orders and receipts are history, not open items — they are kept.
 */

const OPEN_MESSAGE_TYPES = ['application', 'availability', 'approval', 'worker_offer', 'reschedule'];

export async function getSiteOpenItems(site) {
  const siteId = site._id;
  const [bookedPros, msgs, unpaidOrders] = await Promise.all([
    TradePro.find({ 'bookings.siteId': siteId }).select('fullName professionality bookings').lean(),
    Message.find({ site: siteId })
      .populate('tradePro', 'fullName professionality')
      .select('type status tradeName requestedDate workersOffered min_deposit depositStatus stripeDepositIntentId tradePro')
      .lean(),
    WorkHoursOrder.find({ site_id: siteId, status: 'approved', paymentStatus: { $ne: 'paid' } })
      .populate('trade_id', 'fullName professionality')
      .select('date order_sum paymentStatus trade_id')
      .lean(),
  ]);

  const items = [];
  const who = (tp, fallback) => tp?.fullName ? `${tp.fullName}${tp.professionality ? ` (${tp.professionality})` : ''}` : (fallback || 'Trade professional');

  // Bookings on trade pros' schedules
  for (const pro of bookedPros) {
    for (const b of pro.bookings.filter((x) => String(x.siteId) === String(siteId))) {
      const dates = (b.dates?.length ? b.dates : [b.booking_date]).filter(Boolean);
      items.push({
        kind:       'booking',
        label:      `${who(pro)} is booked`,
        detail:     dates.join(', '),
        tradeProId: String(pro._id),
        dates,
        blocking:   false,
      });
    }
  }

  // Assigned slots with no booking found (e.g. older data)
  for (const t of (site.tradesNeeded ?? []).filter((x) => x.assigned)) {
    if (!items.some((i) => i.kind === 'booking' && i.label.includes(`(${t.name})`))) {
      items.push({ kind: 'assigned', label: `${t.name} slot is filled`, detail: t.requiredDate || '', blocking: false });
    }
  }

  for (const m of msgs) {
    // Deposit hold on the contractor's card
    if (m.depositStatus === 'held' && m.stripeDepositIntentId) {
      items.push({
        kind:     'deposit',
        tradeProId: m.tradePro?._id ? String(m.tradePro._id) : null,
        label:    `Deposit held for ${who(m.tradePro, m.tradeName)}`,
        detail:   m.min_deposit != null ? `$${m.min_deposit}` : '',
        amount:   m.min_deposit ?? null,
        blocking: false,
      });
      continue;
    }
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
      label:    `${who(o.trade_id)} — approved work not yet paid`,
      detail:   [o.date, o.order_sum != null ? `$${o.order_sum}` : ''].filter(Boolean).join(' · '),
      blocking: true,
    });
  }

  return { items, blocking: items.some((i) => i.blocking) };
}

/**
 * Cleans up a project's non-blocking open items before it is deleted:
 * releases deposit holds, removes bookings from trade pros' schedules and
 * removes the open arrangement messages. Throws if a deposit is no longer
 * just a hold (already charged) — that needs a refund, not a silent delete.
 */
export async function releaseSiteOpenItems(siteId) {
  const held = await Message.find({ site: siteId, depositStatus: 'held', stripeDepositIntentId: { $ne: null } })
    .select('stripeDepositIntentId').lean();

  for (const id of [...new Set(held.map((m) => m.stripeDepositIntentId))]) {
    const pi = await stripe.paymentIntents.retrieve(id);
    if (pi.status === 'requires_capture' || pi.status === 'requires_payment_method' || pi.status === 'requires_confirmation') {
      await stripe.paymentIntents.cancel(id);
    } else if (pi.status !== 'canceled') {
      const err = new Error('A deposit for this project has already been charged — refund it in Stripe before deleting the project.');
      err.statusCode = 409;
      throw err;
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
