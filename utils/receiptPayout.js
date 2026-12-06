import Receipt from '../models/Receipt.js';
import stripe from './stripe.js';

// Receipts say where a job's money is (receipt.money_transfer_status):
//   'paid'   — the contractor paid; the pro's share is in their TradeLink
//              wallet (their Stripe account) and has NOT gone to a bank yet
//   'payout' — it was sent to the pro's bank (payout_id / payout_at say which)
//
// A payout sends the whole AVAILABLE balance, not one job. Which jobs that is
// depends on when Stripe released each job's money (each card payment clears
// on its own date — a newer job can be ready before an older one). So each job
// is matched by Stripe's own "available on" date for its transfer: the jobs
// whose money was available when the payout was made, up to the payout amount.
// Both receipts of a job — the contractor's and the trade pro's — carry the
// same status.

export const PAID = 'paid';
export const PAYOUT = 'payout';

const cents = (n) => Math.round(Number(n ?? 0) * 100);
const idOf  = (v) => (v && typeof v === 'object' ? v.id : v);

/** Pages through a Stripe list call (max 50 pages). */
async function listAll(call) {
  const out = [];
  let startingAfter;
  for (let page = 0; page < 50; page++) {
    const res = await call(startingAfter);
    const rows = res?.data ?? [];
    out.push(...rows);
    if (!res?.has_more || !rows.length) break;
    startingAfter = rows[rows.length - 1].id;
  }
  return out;
}

/**
 * When each order's money became available in the pro's wallet, per Stripe:
 * order id → latest available_on (seconds) of its transfers. null if Stripe
 * could not be asked (the caller then falls back to the receipt order).
 */
export async function orderAvailability(accountId) {
  if (!accountId) return null;
  try {
    const [transfers, balanceTxns] = await Promise.all([
      listAll((after) => stripe.transfers.list({ destination: accountId, limit: 100, ...(after && { starting_after: after }) })),
      listAll((after) => stripe.balanceTransactions.list({ limit: 100, ...(after && { starting_after: after }) }, { stripeAccount: accountId })),
    ]);
    // The payment a transfer created inside the pro's account (py_…) → when it clears
    const availableOn = new Map(balanceTxns.filter((b) => idOf(b.source)).map((b) => [idOf(b.source), b.available_on]));
    const byOrder = new Map();
    for (const tr of transfers) {
      const orderId = tr.metadata?.orderId;
      const at = availableOn.get(idOf(tr.destination_payment));
      if (!orderId || at == null) continue;
      byOrder.set(orderId, Math.max(byOrder.get(orderId) ?? 0, at));
    }
    return byOrder;
  } catch (err) {
    console.error(`[receipts] could not read when the money cleared for ${accountId}: ${err.message}`);
    return null;
  }
}

/**
 * Marks the pro's still-in-wallet receipts as paid out by this payout.
 * @param {string} tradeProId
 * @param {{ id: string, amount: number, created?: number }} payout  Stripe payout (amount in cents)
 * @param {Map<string, number> | null} [availability]  from orderAvailability()
 * @returns {Promise<string[]>} order ids marked
 */
export async function markReceiptsPaidOut(tradeProId, payout, availability = null) {
  if (!payout?.id || !(payout.amount > 0)) return [];
  // Already applied (a repeated request / backfill run)
  if (await Receipt.exists({ payout_id: payout.id })) return [];

  const madeAt = payout.created ?? Math.floor(Date.now() / 1000);
  const waiting = (await Receipt.find({
    trade_id: tradeProId, receipt_type: 'trade',
    money_transfer_status: { $ne: PAYOUT },
  }).select('order_id payment_sum createdAt').lean())
    .map((r) => ({ ...r, availableOn: availability?.get(String(r.order_id)) ?? null }))
    // Money Stripe had not released yet when the payout was made can't be in it
    .filter((r) => r.availableOn == null || r.availableOn <= madeAt)
    // Released first = paid out first; unknown (no Stripe data) by receipt date
    .sort((a, b) => (a.availableOn ?? a.createdAt / 1000) - (b.availableOn ?? b.createdAt / 1000));

  let left = payout.amount;
  const orderIds = [];
  const receiptIds = [];
  for (const r of waiting) {
    const amount = cents(r.payment_sum);
    if (amount > left + 1) continue;       // doesn't fit in what's left of this payout
    left -= amount;
    receiptIds.push(r._id);
    if (r.order_id) orderIds.push(r.order_id);
    if (left <= 1) break;
  }
  if (!receiptIds.length) return [];

  const set = { money_transfer_status: PAYOUT, payout_id: payout.id, payout_at: new Date(madeAt * 1000) };
  await Receipt.updateMany({ $or: [{ _id: { $in: receiptIds } }, { order_id: { $in: orderIds } }] }, set);
  return orderIds.map(String);
}

/** A payout failed or was canceled: the money is back in the wallet. */
export async function revertPayout(payoutId) {
  if (!payoutId) return 0;
  const r = await Receipt.updateMany(
    { payout_id: payoutId },
    { money_transfer_status: PAID, payout_id: null, payout_at: null },
  );
  return r.modifiedCount ?? 0;
}
