// How much of an approved order's payout has reached the trade pro, and how
// much is still owed — according to the order record.
//
// The single place that answers "is this job paid?". It used to be answered by
// "does the order have a transfer id?", which is wrong in both directions:
//   • a job paid in two parts (deposit + extra payment) got a transfer id as
//     soon as ONE part went through, and was treated as fully paid;
//   • a job marked paid through another route (no transfer id on record) was
//     treated as never paid, and could be paid a second time.

export const cents = (amount) => Math.round((amount || 0) * 100);

/** Cents of the payout the record says were delivered to the trade pro. */
export function deliveredCents(order) {
  const payCents = cents(order.payment_sum);
  if (order.transferred_sum != null) return Math.min(payCents, cents(order.transferred_sum));
  // Record from before transferred_sum existed: 'paid', or any transfer id,
  // meant "paid in full". Never treat those as owed — that would pay twice.
  if (order.paymentStatus === 'paid' || order.stripeTransferId) return payCents;
  return 0;
}

/** Cents of the payout still owed to the trade pro. */
export const owedCents = (order) => Math.max(0, cents(order.payment_sum) - deliveredCents(order));

/** Same, in dollars (2 dp). */
export const owedDollars = (order) => owedCents(order) / 100;
