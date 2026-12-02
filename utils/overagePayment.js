import stripe from './stripe.js';
import Message from '../models/Message.js';
import WorkHoursOrder from '../models/WorkHoursOrder.js';

/**
 * Checks, at Stripe, that the payment a contractor says they made for a job's
 * extra charge ("overage" — or the full amount when the deposit hold expired)
 * really exists and really is for this job.
 *
 * The approval endpoint used to take the PaymentIntent id from the request body
 * on trust: any id — the unpaid one the server had just handed back, or a
 * made-up one — skipped the charge and approved the work. The trade pro was
 * then owed money nobody had paid.
 *
 * A payment counts only if ALL of these hold:
 *   • Stripe knows it and its status is `succeeded` (money actually collected)
 *   • it was created for this contractor
 *   • it was created for this payment request (older payments made before that
 *     link existed: for this project)
 *   • it covers at least the amount due
 *   • it is not a deposit, and no other work order has already used it
 *
 * @returns {{ ok: true, pi: object } | { ok: false, code: string }}
 */
export async function verifyOveragePayment({ piId, contractorId, siteId, paymentRequestId, amountCents }) {
  const fail = (code, detail = '') => {
    console.warn(`[overagePayment] rejected ${piId} for contractor ${contractorId}: ${code}${detail ? ` — ${detail}` : ''}`);
    return { ok: false, code };
  };

  if (typeof piId !== 'string' || !/^pi_[A-Za-z0-9_]+$/.test(piId)) return fail('payment_invalid');

  let pi;
  try {
    pi = await stripe.paymentIntents.retrieve(piId);
  } catch (err) {
    return fail('payment_not_found', err.message);
  }

  if (pi.status !== 'succeeded') return fail('payment_not_completed', `status=${pi.status}`);

  const md = pi.metadata ?? {};
  if (md.type === 'deposit')                               return fail('payment_is_deposit');
  if (String(md.contractorId ?? '') !== String(contractorId)) return fail('payment_wrong_account');

  if (md.paymentRequestId) {
    if (String(md.paymentRequestId) !== String(paymentRequestId)) return fail('payment_wrong_job');
  } else if (String(md.siteId ?? '') !== String(siteId)) {
    // Payments created before paymentRequestId was recorded are tied to the project only
    return fail('payment_wrong_job', 'siteId mismatch');
  }

  const paidCents = pi.amount_received ?? pi.amount ?? 0;
  if (paidCents < amountCents) return fail('payment_too_small', `paid=${paidCents} due=${amountCents}`);

  const [usedByOrder, isDepositIntent] = await Promise.all([
    WorkHoursOrder.exists({ stripeOveragePaymentIntentId: piId }),
    Message.exists({ stripeDepositIntentId: piId }),
  ]);
  if (usedByOrder)     return fail('payment_already_used');
  if (isDepositIntent) return fail('payment_is_deposit');

  return { ok: true, pi };
}

// One message for every failure — the caller learns the payment was not
// accepted, not which check it failed.
export const OVERAGE_NOT_VERIFIED_MESSAGE =
  'We could not confirm your payment for this job, so the work was not approved. Please try again.';
