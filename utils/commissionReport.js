import WorkHoursOrder from '../models/WorkHoursOrder.js';
import { APP_TIME_ZONE } from './dateKeys.js';

/**
 * TradeLink commission report.
 *
 * The commission is not a Stripe "application fee": TradeLink charges the
 * contractor the full job amount, transfers the rest to the trade pro, and the
 * difference stays in TradeLink's own balance. Stripe's Balance therefore mixes
 * it with deposits not yet transferred, card fees and top-ups — the reliable
 * figure is `fee_sum`, recorded on every approved work order at approval time.
 *
 * Dates are New York calendar days of the APPROVAL (the order's createdAt —
 * work orders are created when the contractor approves the hours).
 *
 * The money totals count money that MOVED, not every approved job:
 *   jobTotal    what contractors actually paid — jobs whose payment was
 *               collected (a deposit charge or an extra payment is on record,
 *               or the job is paid out)
 *   paidToPros  what actually reached trade pros' wallets (a payout that
 *               failed, or went through in part, counts only for what was sent)
 * They used to add up order_sum / payment_sum of every approved order, so a
 * $400 job whose payout failed still showed as "sent to trade pros".
 * approvedTotal keeps that figure: the value of all approved work.
 *
 * @param {{ from?: string, to?: string }} range  'YYYY-MM-DD', both optional & inclusive
 */
export async function commissionReport({ from, to } = {}) {
  const DAY = /^\d{4}-\d{2}-\d{2}$/;
  if ((from && !DAY.test(from)) || (to && !DAY.test(to))) {
    const err = new Error('from / to must be YYYY-MM-DD');
    err.statusCode = 400;
    throw err;
  }

  const approvedDay = { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: APP_TIME_ZONE } };
  const match = { status: 'approved' };
  const dayFilter = [];
  if (from) dayFilter.push({ $gte: [approvedDay, from] });
  if (to)   dayFilter.push({ $lte: [approvedDay, to] });
  if (dayFilter.length) match.$expr = { $and: dayFilter };

  const orderSum = { $ifNull: ['$order_sum', 0] };
  const payout   = { $ifNull: ['$payment_sum', 0] };
  const isPaid   = { $eq: ['$paymentStatus', 'paid'] };
  const has      = (field) => { const v = { $ifNull: [field, ''] }; return { $ne: [v, ''] }; };
  // Same rule as utils/orderPayout.js deliveredCents(): the recorded amount
  // when there is one; older records: 'paid' or a transfer id = paid in full.
  const delivered = { $cond: [
    { $ne: [{ $ifNull: ['$transferred_sum', null] }, null] },
    { $min: [payout, '$transferred_sum'] },
    { $cond: [{ $or: [isPaid, has('$stripeTransferId')] }, payout, 0] },
  ] };
  // The contractor's money for the job was collected
  const collected = { $or: [isPaid, has('$stripePaymentIntentId'), has('$stripeOveragePaymentIntentId'), has('$stripeTransferId')] };

  const [totals] = await WorkHoursOrder.aggregate([
    { $match: match },
    { $group: {
      _id:        null,
      commission: { $sum: { $ifNull: ['$fee_sum', 0] } },
      approvedTotal: { $sum: orderSum },
      jobTotal:   { $sum: { $cond: [collected, orderSum, 0] } },
      paidToPros: { $sum: delivered },
      jobs:       { $sum: 1 },
      // Commission on jobs whose payout to the pro hasn't gone through yet
      onHold:     { $sum: { $cond: [{ $ne: ['$paymentStatus', 'paid'] }, { $ifNull: ['$fee_sum', 0] }, 0] } },
    } },
  ]);

  const byMonth = await WorkHoursOrder.aggregate([
    { $match: match },
    { $group: {
      _id:        { $dateToString: { format: '%Y-%m', date: '$createdAt', timezone: APP_TIME_ZONE } },
      commission: { $sum: { $ifNull: ['$fee_sum', 0] } },
      jobs:       { $sum: 1 },
    } },
    { $sort: { _id: 1 } },
  ]);

  const round = (n) => Math.round((n ?? 0) * 100) / 100;
  return {
    from: from ?? null,
    to:   to ?? null,
    feePercent: parseFloat(process.env.STRIPE_PLATFORM_FEE_PERCENT ?? '0'),
    commission: round(totals?.commission),
    approvedTotal: round(totals?.approvedTotal),
    jobTotal:   round(totals?.jobTotal),
    paidToPros: round(totals?.paidToPros),
    onHold:     round(totals?.onHold),
    jobs:       totals?.jobs ?? 0,
    byMonth:    byMonth.map((m) => ({ month: m._id, commission: round(m.commission), jobs: m.jobs })),
  };
}
