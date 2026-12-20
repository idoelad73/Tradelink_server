import bcrypt from 'bcrypt';
import stripe from '../utils/stripe.js';
import TradePro from '../models/TradePro.js';
import WorkHoursOrder from '../models/WorkHoursOrder.js';
import { ensureTradeStripeAccount } from '../utils/tradeStripeAccount.js';
import { deliverMail } from '../utils/safeMail.js';
import { resetWalletNotice } from '../utils/walletReady.js';
import { markReceiptsPaidOut, revertPayout, orderAvailability } from '../utils/receiptPayout.js';
import { walletBankChangedEmail, walletPayoutSentEmail } from '../email_templates/walletNotice.js';
import { cents, deliveredCents, owedCents, owedDollars } from '../utils/orderPayout.js';
import { publicStripeMessage, logStripeError } from '../utils/stripeErrors.js';
import { walletVerification, NO_VERIFICATION } from '../utils/walletVerification.js';
import { issueReceiptsForPaidOrder, retryPendingReceipts } from '../utils/receipts.js';

/**
 * Trade pro wallet.
 *
 * Job earnings (order total minus TradeLink's commission) are transferred into
 * the pro's own Stripe account when the contractor approves the work. Payouts
 * are manual: the money waits there until the pro presses "Payout" and gives a
 * bank routing + account number (tokenized by Stripe.js — we only get btok_…).
 */

const dollars = (cents) => Math.round(cents) / 100;
// How long an approval may be busy sending an order's transfers (see settlingAt)
const SETTLING_WINDOW_MS = 2 * 60 * 1000;
const usd     = (list = []) => list.filter((b) => b.currency === 'usd').reduce((s, b) => s + b.amount, 0);

const jobStatus = (o) => {
  // In the wallet only when the WHOLE payout was delivered (see utils/orderPayout.js)
  const delivered = cents(o.payment_sum) > 0 ? owedCents(o) === 0 : !!o.stripeTransferId;
  if (delivered)                    return 'in_wallet';   // money is in the pro's Stripe account
  if (o.paymentStatus === 'failed') return 'on_hold';     // owed (all or part) — delivered on next wallet payout
  return 'processing';
};

async function bankOf(accountId) {
  const list = await stripe.accounts.listExternalAccounts(accountId, { object: 'bank_account', limit: 1 });
  const b = list.data?.[0];
  return b ? { last4: b.last4, bankName: b.bank_name ?? null, status: b.status ?? null } : null;
}

/**
 * What STRIPE says has already been transferred into this wallet, per order.
 * Every job transfer carries `metadata.orderId`.
 *
 * This is the last check before money is sent: the order record can be wrong
 * (a transfer that went through but whose database write failed, a record
 * edited by a repair script), Stripe's own list of transfers cannot.
 *
 * @returns {Map<string, { cents: number, firstId: string, bySource: Map<string, number> }> | null}
 *          null when Stripe could not give a complete answer — the caller must
 *          then send nothing.
 */
async function transfersAtStripe(accountId, sinceEpochSeconds) {
  const byOrder = new Map();
  let startingAfter;
  try {
    for (let page = 0; page < 50; page++) {
      const res = await stripe.transfers.list({
        destination: accountId,
        created:     { gte: sinceEpochSeconds },
        limit:       100,
        ...(startingAfter && { starting_after: startingAfter }),
      });
      const rows = res?.data ?? [];
      for (const tr of rows) {
        const orderId = tr.metadata?.orderId;
        const net     = (tr.amount ?? 0) - (tr.amount_reversed ?? 0);
        if (!orderId || net <= 0) continue;
        const entry = byOrder.get(orderId) ?? { cents: 0, firstId: tr.id, bySource: new Map() };
        entry.cents += net;
        if (tr.source_transaction) {
          const src = typeof tr.source_transaction === 'string' ? tr.source_transaction : tr.source_transaction.id;
          entry.bySource.set(src, (entry.bySource.get(src) ?? 0) + net);
        }
        byOrder.set(orderId, entry);
      }
      if (!res?.has_more || !rows.length) return byOrder;
      startingAfter = rows[rows.length - 1].id;
    }
    console.error(`[wallet] too many transfers to verify for ${accountId} — nothing settled`);
    return null;
  } catch (err) {
    console.error(`[wallet] could not list transfers for ${accountId}: ${err.message} — nothing settled`);
    return null;
  }
}

/**
 * A payment the contractor made for this job, as Stripe reports it — or null if
 * it can't be counted. Counted only when Stripe says it `succeeded`, it has a
 * charge, and it was not made by a different contractor.
 */
async function collectedPayment(paymentIntentId, order) {
  if (!paymentIntentId) return null;
  try {
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (pi.status !== 'succeeded' || !pi.latest_charge) return null;
    const payer = pi.metadata?.contractorId;
    if (payer && String(payer) !== String(order.contractor_id)) return null;
    return {
      charge: typeof pi.latest_charge === 'string' ? pi.latest_charge : pi.latest_charge.id,
      cents:  pi.amount_received ?? pi.amount ?? 0,
    };
  } catch {
    return null;   // Stripe doesn't know it, or can't be reached → not counted
  }
}

/**
 * How much the contractor has verifiably PAID for one job, and which charge can
 * fund the transfer.
 *
 *   • the job's own extra payment (overage, or the full amount when the deposit
 *     hold had expired) — counted once; ignored if another order claims it too
 *   • the job's share of the project deposit: the deposit is shared by every
 *     job on the project, and earlier jobs are served first
 */
async function collectedForOrder(order) {
  let overage = await collectedPayment(order.stripeOveragePaymentIntentId, order);
  if (overage) {
    const claims = await WorkHoursOrder.countDocuments({ stripeOveragePaymentIntentId: order.stripeOveragePaymentIntentId });
    if (claims > 1) overage = null;
  }

  let depositShare = 0;
  const deposit = await collectedPayment(order.stripePaymentIntentId, order);
  if (deposit) {
    const earlier = await WorkHoursOrder.find({
      stripePaymentIntentId: order.stripePaymentIntentId,
      status:                'approved',
      _id:                   { $ne: order._id },
      createdAt:             { $lt: order.createdAt },
    }).select('order_sum deposit_sum').lean();
    // deposit_sum = the part of a job that was paid from the deposit (recorded
    // at approval). Older orders have none: they drew at most their whole amount.
    const fromDeposit   = (o) => cents(o.deposit_sum ?? o.order_sum);
    const usedByEarlier = earlier.reduce((s, o) => s + fromDeposit(o), 0);
    depositShare = Math.min(fromDeposit(order), Math.max(0, deposit.cents - usedByEarlier));
  }

  return { overage, deposit, depositShare, total: (overage?.cents ?? 0) + depositShare };
}

// Stripe answered and said no: nothing was sent (a 4xx other than "conflict" /
// "slow down"). Anything else — no answer, a 5xx — may or may not have gone
// through, so that request is repeated under the SAME key.
const definiteRefusal = (err) => {
  const status = err?.statusCode;
  if (typeof status === 'number') return status >= 400 && status < 500 && status !== 409 && status !== 429;
  return err?.type === 'StripeInvalidRequestError' || err?.type === 'StripePermissionError';
};

/**
 * Delivers job money that is still owed to the pro (approved, but the transfer
 * didn't happen — e.g. they had no wallet account yet).
 *
 * Money is delivered ONLY for a job the contractor has verifiably paid for in
 * full — checked against Stripe here, every time. This used to fall back to
 * TradeLink's own balance whenever a job had no usable charge, on the
 * assumption that "the job was already charged". It wasn't always: a deposit
 * that failed to capture, or an approval pushed through without paying, left a
 * job nobody had paid for, and the platform paid the trade pro out of pocket.
 *
 * A job that is not fully collected stays owed — nothing is sent, nothing is
 * marked paid — and is looked at again on the next payout.
 *
 * Only the part that has NOT been delivered yet is sent:
 *   • an order already marked 'paid' is never looked at again, with or without
 *     a transfer id on record (it used to be paid a second time);
 *   • a job that was paid in part (the deposit part went through, the extra
 *     payment part failed) gets the missing part only;
 *   • whatever the record says, the amount is capped by what Stripe itself
 *     reports as already transferred for the order.
 *
 * A transfer Stripe REFUSES is reported back (failedCents + a sentence the pro
 * may read) and the order's attempt counter goes up, so the next Payout sends a
 * fresh request instead of getting yesterday's refusal replayed.
 *
 * @returns {{ settled: number, uncollectedCents: number, failedCents: number, failedMessage: string | null }}
 */
export async function settleOwedTransfers(pro) {
  // Receipts that failed after an earlier payout (N29) — never fails the payout
  await retryPendingReceipts({ trade_id: pro._id });

  const owed = await WorkHoursOrder.find({
    trade_id:      pro._id,
    status:        'approved',
    paymentStatus: { $ne: 'paid' },
    payment_sum:   { $gt: 0 },
    // An order whose approval is sending its transfers right now is left alone
    // (its amounts are on record from the first moment) — otherwise a Payout
    // pressed in those seconds would send the same money a second time.
    $or: [{ settlingAt: null }, { settlingAt: { $lt: new Date(Date.now() - SETTLING_WINDOW_MS) } }],
  }).lean();

  let settled = 0;
  let uncollectedCents = 0;
  let failedCents = 0;
  let failedMessage = null;
  const result = () => ({ settled, uncollectedCents, failedCents, failedMessage });
  if (!owed.length) return result();

  // Stripe's own record of what already reached this wallet for these orders.
  // No answer → send nothing; the orders stay owed for the next payout.
  const oldest   = Math.min(...owed.map((o) => new Date(o.createdAt ?? Date.now()).getTime()));
  const atStripe = await transfersAtStripe(pro.stripeAccountId, Math.floor(oldest / 1000) - 3600);
  if (!atStripe) return result();

  // The job is now paid in full → record it, then issue the receipts both sides
  // were promised at approval ("you'll receive your receipt once it settles").
  // Receipts never fail the payout: issueReceiptsForPaidOrder does not throw.
  const markPaid = async (o, transferId) => {
    await WorkHoursOrder.findByIdAndUpdate(o._id, {
      stripeTransferId:    o.stripeTransferId ?? transferId ?? null,
      transferred_sum:     o.payment_sum,
      paymentStatus:       'paid',
      receiptsPending:     true,   // cleared by issueReceiptsForPaidOrder once both exist
      payoutBlockedCode:   null,
      payoutBlockedReason: null,
    });
    await issueReceiptsForPaidOrder(o._id);
  };

  for (const o of owed) {
    const payCents  = cents(o.payment_sum);
    const dueCents  = cents(o.order_sum);          // what the contractor owes: payout + commission
    const sent      = atStripe.get(String(o._id));
    const delivered = Math.min(payCents, Math.max(deliveredCents(o), sent?.cents ?? 0));
    const remaining = payCents - delivered;

    // Already delivered in full — nothing to send. When Stripe (or the recorded
    // amount) confirms it, the record was simply behind: fix it. An old record
    // that only has a transfer id is left exactly as it is.
    if (remaining <= 0) {
      const confirmed = (sent?.cents ?? 0) >= payCents
        || (o.transferred_sum != null && cents(o.transferred_sum) >= payCents);
      if (confirmed) {
        console.warn(`[wallet] order ${o._id} was already delivered in full (${dollars(delivered)}) — marked paid, nothing sent`);
        await markPaid(o, sent?.firstId);
      }
      continue;
    }

    const paid = await collectedForOrder(o);
    if (paid.total < dueCents) {
      uncollectedCents += remaining;
      console.warn(`[wallet] order ${o._id} NOT settled — contractor has paid ${dollars(paid.total)} of ${dollars(dueCents)} for it. Left owed; nothing sent.`);
      continue;
    }

    // Fund it from one of the job's own charges when that charge still has
    // enough left after what was already drawn from it for this job. Otherwise
    // (paid partly from the deposit and partly by an extra payment) no single
    // charge covers it — the money was verified as collected above, so it is
    // sent from the balance those charges were paid into.
    const drawn       = (charge) => sent?.bySource.get(charge) ?? 0;
    const overageLeft = paid.overage ? paid.overage.cents - drawn(paid.overage.charge) : 0;
    const depositLeft = paid.deposit ? paid.depositShare  - drawn(paid.deposit.charge) : 0;
    const source = overageLeft >= remaining ? paid.overage.charge
                 : depositLeft >= remaining ? paid.deposit.charge
                 : null;

    try {
      const tr = await stripe.transfers.create({
        amount:      remaining,
        currency:    'usd',
        destination: pro.stripeAccountId,
        ...(source && { source_transaction: source }),
        description: 'TradeLink — work payment (wallet)',
        metadata:    { orderId: String(o._id), tradeProId: String(pro._id) },
        // The key names the exact request, so a retry of the same request can
        // never send twice, and a different amount or source is a new request.
        // After a refusal the next attempt gets a new key (settleAttempts).
      }, { idempotencyKey: `wallet-settle-${o._id}-${remaining}-${source ?? 'balance'}${o.settleAttempts ? `-try${o.settleAttempts}` : ''}` });
      await markPaid(o, tr.id);
      settled += 1;
    } catch (err) {
      logStripeError(`wallet delivery of ${dollars(remaining)} for order ${o._id} from ${source ?? 'collected balance'}`, err);
      failedCents += remaining;
      failedMessage ??= publicStripeMessage(err, 'Our payment provider could not move it right now.');
      if (definiteRefusal(err)) {
        await WorkHoursOrder.updateOne({ _id: o._id }, { $inc: { settleAttempts: 1 } }).catch(() => {});
      }
    }
  }
  return result();
}

// ── GET /api/trade/wallet ─────────────────────────────────────────────────────
export async function getWallet(req, res, next) {
  try {
    const pro = await TradePro.findById(req.userId).select('fullName stripeAccountId').lean();
    if (!pro) return res.status(404).json({ message: 'TradePro not found' });

    // A receipt that failed after an earlier wallet payout is tried again here
    await retryPendingReceipts({ trade_id: req.userId });

    const orders = await WorkHoursOrder.find({ trade_id: req.userId, status: 'approved' })
      .populate('site_id', 'name')
      .populate('contractor_id', 'companyName')
      .sort({ date: -1, createdAt: -1 })
      .lean();

    const jobs = orders.map((o) => {
      const fee    = o.fee_sum ?? 0;
      const amount = o.payment_sum ?? Math.max(0, (o.order_sum ?? 0) - fee);
      const status = jobStatus(o);
      // The part of `amount` that has not reached the wallet yet
      const owed   = status === 'in_wallet' ? 0 : (cents(o.payment_sum) > 0 ? owedDollars(o) : amount);
      return {
        _id:        o._id,
        date:       o.date,
        project:    o.site_id?.name ?? null,          // null = direct booking (no project)
        contractor: o.contractor_id?.companyName ?? '—',
        hours:      o.actual_hours,
        workers:    o.workers_no ?? 1,
        rate:       o.hourly_rate ?? null,
        amount,
        owed,
        status,
      };
    });

    const earned = jobs.reduce((s, j) => s + j.amount, 0);
    const onHold = jobs.filter((j) => j.status === 'on_hold').reduce((s, j) => s + j.owed, 0);

    let available = 0, pending = 0, bank = null, payouts = [];
    let verification = NO_VERIFICATION;
    // True when Stripe could not be read. The balance and bank are then UNKNOWN
    // (sent as null) — not zero. This used to answer "$0.00, no bank" with a
    // normal 200, so an outage looked like the pro's money had disappeared.
    let stripeUnavailable = false;
    if (pro.stripeAccountId) {
      const acct = pro.stripeAccountId;
      // Each lookup stands alone: one failing does not blank out the others.
      const [bal, bk, po, account] = await Promise.allSettled([
        stripe.balance.retrieve({ stripeAccount: acct }),
        bankOf(acct),
        stripe.payouts.list({ limit: 10 }, { stripeAccount: acct }),
        // Does Stripe need identity details? Optional — never marks the wallet unavailable.
        stripe.accounts.retrieve(acct),
      ]);
      for (const [what, r] of [['balance', bal], ['bank account', bk], ['payout list', po]]) {
        if (r.status === 'rejected') {
          stripeUnavailable = true;
          logStripeError(`wallet ${what} lookup for ${acct}`, r.reason);
        }
      }

      if (bal.status === 'fulfilled') {
        available = dollars(usd(bal.value.available));
        pending   = dollars(usd(bal.value.pending));
      } else {
        available = null;
        pending   = null;
      }
      bank = bk.status === 'fulfilled' ? bk.value : null;
      verification = account.status === 'fulfilled' ? walletVerification(account.value) : NO_VERIFICATION;
      payouts = po.status !== 'fulfilled' ? [] : (po.value.data ?? []).map((p) => ({
        id:          p.id,
        amount:      dollars(p.amount),
        status:      p.status,
        created:     new Date(p.created * 1000).toISOString(),
        arrivalDate: p.arrival_date ? new Date(p.arrival_date * 1000).toISOString().slice(0, 10) : null,
        // Why the bank sent it back (e.g. 'no_account', 'account_closed') —
        // the money returns to the wallet and can be paid out again
        failureCode:    p.status === 'failed' ? (p.failure_code ?? null) : null,
        failureMessage: p.status === 'failed' ? (p.failure_message ?? null) : null,
      }));
      // A payout the bank sent back: its receipts are 'paid' (in the wallet)
      // again — also covered by the payout.failed webhook, this catches it
      // when the webhook isn't set up
      for (const p of payouts) {
        if (['failed', 'canceled'].includes(p.status)) await revertPayout(p.id).catch(() => {});
      }
    }

    res.json({
      hasAccount: !!pro.stripeAccountId,
      // Stripe could not be read — `available` / `pending` are null (unknown) and
      // `bank` / `payouts` may be incomplete. The page must say so, not show $0.
      stripeUnavailable,
      available,                                   // ready to pay out now (null = unknown)
      pending,                                     // in the wallet, still clearing at Stripe (null = unknown)
      onHold:     parseFloat(onHold.toFixed(2)),   // owed, delivered on the next payout
      earned:     parseFloat(earned.toFixed(2)),   // all-time, after commission
      bank,
      // What Stripe needs from the pro before it pays out (identity details).
      // They give it on Stripe's page — see createVerificationLink below.
      verification,
      payouts,
      jobs,
    });
  } catch (err) {
    next(err);
  }
}

// The account password, required for anything that can change where the money
// goes. Returns null when it matches, otherwise the response to send.
// 403 (not 401) on a wrong password: 401 means "session expired" to the client
// and would trigger a token refresh instead of showing the error.
async function passwordRefusal(passwordHash, password, { required, incorrect }) {
  if (typeof password !== 'string' || !password) {
    return { status: 400, body: { code: 'password_required', message: required } };
  }
  const matches = passwordHash ? await bcrypt.compare(password, passwordHash) : false;
  return matches ? null : { status: 403, body: { code: 'password_incorrect', message: incorrect } };
}

// ── POST /api/trade/wallet/verify-link ────────────────────────────────────────
// Body: { password }
// Returns { url } — a one-time link to STRIPE's own hosted page, where the pro
// gives the identity details Stripe asked for (SSN, date of birth, ID photo…).
// Those details go from the pro's browser straight to Stripe; TradeLink never
// receives them.
//
// Before this existed, a payout that Stripe refused for missing identity
// details ended in "contact TradeLink support" with no way forward.
//
// The password is required because Stripe's page can also edit the payout bank
// account — the same reason a bank change needs it in requestPayout.
export async function createVerificationLink(req, res, next) {
  try {
    const pro = await TradePro.findById(req.userId).select('+password stripeAccountId').lean();
    if (!pro) return res.status(404).json({ message: 'TradePro not found' });
    if (!pro.stripeAccountId) {
      return res.status(400).json({ code: 'no_wallet', message: 'Your wallet is not set up yet. Press Payout to set it up first.' });
    }

    const refusal = await passwordRefusal(pro.password, req.body?.password, {
      required:  'Enter your TradeLink password to continue to Stripe.',
      incorrect: 'That password is not correct.',
    });
    if (refusal) {
      if (refusal.status === 403) console.warn(`[wallet] verification link refused for ${pro._id} — wrong password`);
      return res.status(refusal.status).json(refusal.body);
    }

    // Where Stripe sends the pro back to. Built from our own config only —
    // nothing from the request can change the destination.
    const base = (process.env.CLIENT_URL || 'http://localhost:5173').split(',')[0].trim().replace(/\/+$/, '');
    try {
      const link = await stripe.accountLinks.create({
        account:     pro.stripeAccountId,
        type:        'account_onboarding',
        return_url:  `${base}/dashboard/trade/wallet?verify=done`,
        refresh_url: `${base}/dashboard/trade/wallet?verify=expired`,
      });
      console.log(`[wallet] verification link created for ${pro._id} (${pro.stripeAccountId})`);
      return res.json({ url: link.url });
    } catch (err) {
      logStripeError(`verification link for ${pro.stripeAccountId}`, err);
      return res.status(502).json({
        code:    'verify_unavailable',
        message: 'We could not open Stripe verification right now. Please try again in a few minutes, or contact TradeLink support.',
      });
    }
  } catch (err) {
    next(err);
  }
}

// ── POST /api/trade/wallet/payout ─────────────────────────────────────────────
// Body: { bankToken?: 'btok_…', password?: string, acceptStripeTerms?: true }
// bankToken is required the first time (or to change bank). Pays out the whole
// available balance to that bank account.
//
// Adding or changing the bank account needs the account PASSWORD as well as the
// session. A session token alone (stolen, or a device left logged in) used to be
// enough to point the wallet at a different bank and empty it in one request.
// Paying out to the bank already on file needs no password — that money can only
// go to the owner's own account. Every bank change and every payout is emailed
// to the account owner.
//
// ONE payout request at a time per trade pro. A double-click used to send two
// requests that both read the same balance and both asked Stripe for a payout
// of the full amount. Now:
//   • a second request while the first is still running gets 409
//     `payout_in_progress` and does nothing (payoutInFlight, this process);
//   • the browser sends a `requestId` per attempt, used as Stripe's idempotency
//     key, so the same request delivered twice — by any route, to any server
//     instance — creates one payout only.
const payoutInFlight = new Set();
const PAYOUT_IN_PROGRESS = {
  code:    'payout_in_progress',
  message: 'Your payout is already being sent. Please wait a moment — there is no need to press again.',
};

export async function requestPayout(req, res, next) {
  const lockKey = String(req.userId);
  if (payoutInFlight.has(lockKey)) return res.status(409).json(PAYOUT_IN_PROGRESS);
  payoutInFlight.add(lockKey);
  try {
    await runPayout(req, res);
  } catch (err) {
    next(err);
  } finally {
    payoutInFlight.delete(lockKey);
  }
}

async function runPayout(req, res) {
  {
    const { bankToken, acceptStripeTerms, password, requestId } = req.body ?? {};
    if (bankToken !== undefined && !/^btok_[A-Za-z0-9_]+$/.test(String(bankToken))) {
      return res.status(400).json({ code: 'bad_token', message: 'Invalid bank details token.' });
    }
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(requestId))) {
      return res.status(400).json({ code: 'bad_request_id', message: 'Invalid request id.' });
    }

    const pro = await TradePro.findById(req.userId)
      .select('+password fullName email phone address city state zip trades professionality hourlyRate stripeAccountId').lean();
    if (!pro) return res.status(404).json({ message: 'TradePro not found' });

    // Keep the hash out of everything below (Stripe helpers, logs)
    const passwordHash = pro.password;
    delete pro.password;

    // Checked BEFORE anything is created or changed at Stripe.
    if (bankToken) {
      const refusal = await passwordRefusal(passwordHash, password, {
        required:  'Enter your TradeLink password to add or change your bank account.',
        incorrect: 'That password is not correct. Your bank account was not changed.',
      });
      if (refusal) {
        if (refusal.status === 403) console.warn(`[wallet] bank change refused for ${pro._id} — wrong password`);
        return res.status(refusal.status).json(refusal.body);
      }
    }

    // Older accounts without a wallet: create it now — only with the pro's
    // explicit acceptance of Stripe's agreement in the payout dialog.
    if (!pro.stripeAccountId) {
      if (acceptStripeTerms !== true) {
        return res.status(400).json({ code: 'terms_required', message: 'Please accept the Stripe Connected Account Agreement to set up your wallet.' });
      }
      pro.stripeAccountId = await ensureTradeStripeAccount(pro, { ip: req.ip, userAgent: req.get('user-agent') });
    }
    const accountId = pro.stripeAccountId;

    // Attach / replace the bank account
    let savedBank = null;
    // Each step stands alone. They used to share one try/catch: the new bank
    // was added (and made the default), then a failure while tidying up — the
    // list of old banks, the profile flag, the email — answered "your bank
    // details were not accepted", although payouts already went to the new bank.
    if (bankToken) {
      // 1. Add the new bank. ONLY a failure here means "not accepted".
      let ext;
      try {
        ext = await stripe.accounts.createExternalAccount(accountId, {
          external_account: bankToken, default_for_currency: true,
        });
      } catch (err) {
        // Stripe's own text is logged, never returned (utils/stripeErrors.js)
        logStripeError(`bank account for ${accountId}`, err);
        return res.status(400).json({
          code:    'bank_rejected',
          message: publicStripeMessage(err, 'Your bank details were not accepted. Please check the routing and account numbers and try again.'),
        });
      }

      // 2. Remove the old bank(s) so payouts can't go to one. The new bank is
      //    already the default — a failure here does not undo the change.
      let replaced = false;
      try {
        const all = await stripe.accounts.listExternalAccounts(accountId, { object: 'bank_account', limit: 10 });
        const previous = (all.data ?? []).filter((b) => b.id !== ext.id);
        replaced = previous.length > 0;
        for (const b of previous) {
          await stripe.accounts.deleteExternalAccount(accountId, b.id)
            .catch((err) => logStripeError(`removing old bank ${b.id} from ${accountId}`, err));
        }
      } catch (err) {
        logStripeError(`listing old banks of ${accountId} after a bank change`, err);
      }

      // 3. Profile flag
      await TradePro.findByIdAndUpdate(pro._id, { stripeOnboarded: true })
        .catch((err) => console.error(`[wallet] could not mark ${pro._id} as onboarded: ${err.message}`));

      // 4. Tell the owner — sent now, whether or not a payout follows.
      console.log(`[wallet] bank ${replaced ? 'changed' : 'added'} for ${pro._id} → ••${ext.last4}`);
      try {
        await deliverMail({
          to:    pro.email,
          stage: 'wallet_bank_changed',
          build: () => walletBankChangedEmail({
            tradeName: pro.fullName,
            bank:      { last4: ext.last4, bankName: ext.bank_name ?? null },
            replaced,
          }),
        });
      } catch (err) {
        console.error(`[wallet] bank-change email for ${pro._id} failed: ${err.message}`);
      }
      savedBank = { last4: ext.last4, bankName: ext.bank_name ?? null, status: ext.status ?? null };
    }

    // The bank just saved is known even if the lookup fails right now
    const bank = savedBank
      ? await bankOf(accountId).catch((err) => { logStripeError(`bank lookup for ${accountId}`, err); return savedBank; }) ?? savedBank
      : await bankOf(accountId);
    if (!bank) {
      return res.status(400).json({ code: 'bank_required', message: 'Enter your bank routing and account number to get paid.' });
    }

    // Bring in any job money that is still owed before paying out — only for
    // jobs the contractor has actually paid for (see settleOwedTransfers).
    const { uncollectedCents, failedCents, failedMessage } = await settleOwedTransfers(pro);
    // Earnings for approved work whose payment from the contractor has not been
    // collected yet. Shown to the pro so the amount isn't simply "missing".
    const awaitingContractorPayment = dollars(uncollectedCents);
    const awaitingNote = uncollectedCents > 0
      ? ` $${awaitingContractorPayment.toFixed(2)} of your earnings is waiting for the contractor's payment to be collected and can't be paid out yet — contact TradeLink support if this doesn't clear.`
      : '';
    // Owed job money that could not be moved into the wallet just now. The pro
    // used to be told only "there is no money in your wallet", with no reason.
    const undelivered = dollars(failedCents);
    const failedNote = failedCents > 0
      ? ` $${undelivered.toFixed(2)} of your earnings could not be moved into your wallet just now: ${failedMessage} It will be tried again the next time you press Payout — contact TradeLink support if it keeps happening.`
      : '';
    const notes = `${awaitingNote}${failedNote}`;

    const bal       = await stripe.balance.retrieve({ stripeAccount: accountId });
    const available = usd(bal.available);
    if (available <= 0) {
      const pending = usd(bal.pending);
      // Money is in the wallet but still clearing at Stripe (card payments take
      // about 2 business days). The bank is saved — they press Payout again
      // once it's available.
      if (pending > 0) {
        return res.json({
          payout:    null,
          bank,
          bankSaved: !!bankToken,
          clearing:  dollars(pending),
          awaitingContractorPayment,
          undelivered,
          note:      notes.trim() || null,
          message:   `Your $${dollars(pending).toFixed(2)} is still clearing at Stripe (usually about 2 business days). Your bank account is saved — press Payout again once the money is available.${notes}`,
        });
      }
      return res.status(400).json({
        code:    'no_funds',
        bank,
        awaitingContractorPayment,
        undelivered,
        bankSaved: !!bankToken,
        message: `There is no money in your wallet to pay out yet.${notes}`,
      });
    }

    try {
      const payout = await stripe.payouts.create(
        { amount: available, currency: 'usd', description: 'TradeLink wallet payout', metadata: { tradeProId: String(pro._id) } },
        // Same requestId → Stripe returns the payout it already made instead of making another
        { stripeAccount: accountId, ...(requestId && { idempotencyKey: `wallet-payout-${pro._id}-${requestId}` }) },
      );
      // Stripe answered a repeat of a request it already handled: same payout,
      // nothing new was sent — so no second "payout sent" email either.
      const replayed = payout.lastResponse?.headers?.['idempotent-replayed'] === 'true';
      console.log(`[wallet] payout ${payout.id} $${dollars(available)} → ${accountId} bank ••${bank.last4}${replayed ? ' (repeat of an earlier request — nothing new sent)' : ''}`);
      const arrival = payout.arrival_date ? new Date(payout.arrival_date * 1000).toISOString().slice(0, 10) : null;
      // Everything announced as "ready" was just paid out — the next money that
      // clears gets its own "ready to pay out" email (utils/walletReady.js)
      await resetWalletNotice(pro._id, 0).catch(() => {});
      // The receipts of the jobs this payout covers: 'paid' → 'payout'
      await markReceiptsPaidOut(pro._id, payout, await orderAvailability(accountId)).catch((err) => console.error(`[wallet] receipts not marked for ${payout.id}: ${err.message}`));
      if (!replayed) await deliverMail({
        to:    pro.email,
        stage: 'wallet_payout_sent',
        build: () => walletPayoutSentEmail({
          tradeName: pro.fullName, amount: dollars(payout.amount), bank, arrivalDate: arrival,
        }),
      });
      res.json({
        payout: {
          id:          payout.id,
          amount:      dollars(payout.amount),
          status:      payout.status,
          arrivalDate: payout.arrival_date ? new Date(payout.arrival_date * 1000).toISOString().slice(0, 10) : null,
        },
        bank,
        awaitingContractorPayment,
        undelivered,
        // Why the payout may be smaller than the pro expected (null = nothing to add)
        note: notes.trim() || null,
      });
    } catch (err) {
      logStripeError(`payout for ${accountId}`, err);
      // The same request is being handled right now on another connection (or
      // was sent before with different details): this one must not report a
      // failure for a payout that is going through.
      if (err?.type === 'StripeIdempotencyError' || err?.code === 'idempotency_key_in_use') {
        return res.status(409).json(PAYOUT_IN_PROGRESS);
      }
      // e.g. Stripe now needs identity details (SSN / date of birth) after higher earnings
      const account      = await stripe.accounts.retrieve(accountId).catch(() => null);
      const verification = walletVerification(account);
      return res.status(409).json({
        code:         verification.required ? 'verification_required' : 'payout_failed',
        requirements: verification.items,
        verification,
        bank,
        // The pro can fix this themselves: "Verify with Stripe" in the wallet
        // (POST /trade/wallet/verify-link) opens Stripe's own page.
        message:      verification.required
          ? 'Stripe needs to verify your identity before this payout can be sent. Press "Verify with Stripe" — it takes a few minutes, and your details go straight to Stripe.'
          : publicStripeMessage(err, 'The payout could not be sent. Please try again in a few minutes.'),
      });
    }
  }
}
