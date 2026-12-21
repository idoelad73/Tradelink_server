import stripe       from '../utils/stripe.js';
import WorkHoursOrder from '../models/WorkHoursOrder.js';
import Contractor     from '../models/Contractor.js';
import TradePro       from '../models/TradePro.js';
import Message        from '../models/Message.js';
import { issueOrderReceipts } from '../utils/receipts.js';
import { BOOKING_TYPES, DEPOSIT_HELD } from '../utils/depositLedger.js';
import { handleBalanceAvailable } from '../utils/walletReady.js';
import { revertPayout } from '../utils/receiptPayout.js';

// Platform fee % read from .env — e.g. STRIPE_PLATFORM_FEE_PERCENT=5  means 5%
const PLATFORM_FEE_PERCENT = parseFloat(process.env.STRIPE_PLATFORM_FEE_PERCENT ?? '0');

// NOTE: the former `createPaymentIntent` (full-amount charge-split) endpoint was
// removed. The live settlement flow is deposit-hold → approval → transfer the
// deposit + charge the overage difference (contractorController.updatePaymentApproval);
// nothing in the client ever called the full-charge endpoint, and leaving it live
// was a dormant second settlement path (QA finding #10).

// ── POST /api/stripe/create-deposit-intent ───────────────────────────────────
// Creates a PaymentIntent with capture_method:'manual' — authorizes (holds) the
// card but does NOT charge it. Call stripe.paymentIntents.capture() later to settle.
export async function createDepositIntent(req, res, next) {
  try {
    const { siteId, messageId, amount } = req.body;
    const isDirect = !!messageId && !siteId;
    console.log(`\n[createDepositIntent] siteId=${siteId||'(none)'} messageId=${messageId||'(none)'} amount=${amount} contractorId=${req.userId}`);

    // Coerce + bound the amount. It was taken as-is from the body, so a string,
    // NaN, zero, negative, or absurd value flowed straight into the hold and the
    // later payout/overage math (finding #8). The upper bound is a sanity cap,
    // not a business rule — see the note about deriving it from the booking.
    const amt = Number(amount);
    const MAX_DEPOSIT = 1_000_000;
    if ((!siteId && !messageId) || !Number.isFinite(amt) || amt <= 0 || amt > MAX_DEPOSIT) {
      return res.status(400).json({ message: 'siteId or messageId, and a valid amount are required' });
    }

    // Any id was accepted — another contractor's booking, a request not yet
    // confirmed, another contractor's project: a Stripe payment was created
    // for it (the confirm step then refused it).
    const mine = isDirect
      ? await Message.exists({ _id: messageId, contractor: req.userId, type: { $in: BOOKING_TYPES }, status: 'approved' })
      : await Message.exists({ site: siteId, contractor: req.userId, type: { $in: BOOKING_TYPES }, status: 'approved' });
    if (!mine) {
      return res.status(404).json({ code: 'booking_not_found', message: 'No confirmed booking was found for this deposit.' });
    }

    const contractor = await Contractor.findById(req.userId)
      .select('email companyName stripeCustomerId').lean();

    let customerId = contractor.stripeCustomerId;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: contractor.email,
        name:  contractor.companyName,
        metadata: { contractorId: String(contractor._id) },
      });
      customerId = customer.id;
      await Contractor.findByIdAndUpdate(req.userId, { stripeCustomerId: customerId });
    }

    const amountCents = Math.round(amt * 100);

    // The bookings this hold is FOR: the ones that have no deposit yet.
    //
    // A project can get a second trade pro after the first one's deposit was
    // already placed. This used to look at every message on the project, find
    // the first hold, CANCEL it (releasing the first trade pro's deposit) and
    // wipe the deposit ids off the whole project. A hold that is on record as
    // held is never touched here any more — the new hold is only for the
    // bookings that still need one.
    const targets = await Message.find(isDirect
      ? { _id: messageId, contractor: req.userId }
      : { site: siteId, contractor: req.userId, type: { $in: BOOKING_TYPES }, status: 'approved', depositStatus: { $nin: DEPOSIT_HELD } }
    ).select('stripeDepositIntentId depositStatus min_deposit').lean();

    // The amount came from the browser and was held as sent. When every one of
    // these bookings has its deposit on record, the hold must be their sum — a
    // stale page (a booking added or changed meanwhile) or an edited request
    // is refused with the right amount.
    const alreadyHeld = isDirect && targets[0] && DEPOSIT_HELD.includes(targets[0].depositStatus);   // answered just below
    if (!alreadyHeld && targets.length && targets.every((m) => Number(m.min_deposit) > 0)) {
      const expected = parseFloat(targets.reduce((s, m) => s + Number(m.min_deposit), 0).toFixed(2));
      if (Math.abs(expected - amt) > 0.01) {
        return res.status(409).json({
          code:     'deposit_amount_changed',
          expected,
          message:  `The deposit for these bookings is $${expected.toFixed(2)}. Please close this window and open it again.`,
        });
      }
    }

    if (isDirect && targets[0] && DEPOSIT_HELD.includes(targets[0].depositStatus)) {
      return res.status(409).json({ code: 'deposit_already_held', message: 'A deposit is already held for this booking.' });
    }
    if (!isDirect && !targets.length) {
      const anyBooking = await Message.exists({ site: siteId, contractor: req.userId, type: { $in: BOOKING_TYPES }, status: 'approved' });
      if (anyBooking) {
        return res.status(409).json({ code: 'deposit_already_held', message: 'A deposit is already held for every booking on this project.' });
      }
    }
    const targetIds = targets.map((t) => t._id);

    // A payment started earlier for these bookings and never finished: reuse it
    // when it is for the same amount, otherwise cancel it.
    const staleIds = [...new Set(targets.map((t) => t.stripeDepositIntentId).filter(Boolean))];
    for (const staleId of staleIds) {
      // Also stamped on a booking whose deposit IS held → a live hold, leave it alone
      if (await Message.exists({ stripeDepositIntentId: staleId, depositStatus: { $in: DEPOSIT_HELD } })) continue;
      try {
        const existing = await stripe.paymentIntents.retrieve(staleId);
        console.log(`[createDepositIntent] found existing PI ${existing.id} status=${existing.status}`);
        const reusable = ['requires_payment_method', 'requires_confirmation', 'requires_action'];
        if (staleIds.length === 1 && reusable.includes(existing.status)
            && existing.payment_method_types?.includes('card') && existing.amount === amountCents) {
          console.log(`[createDepositIntent] reusing valid PI`);
          await Message.updateMany({ _id: { $in: targetIds } }, { stripeDepositIntentId: existing.id, depositStatus: 'pending' });
          return res.json({ clientSecret: existing.client_secret, amount: amt });
        }
        if (!['succeeded', 'canceled'].includes(existing.status)) {
          await stripe.paymentIntents.cancel(existing.id);
          console.log(`[createDepositIntent] cancelled stale PI ${existing.id}`);
        }
      } catch (e) {
        console.log(`[createDepositIntent] could not retrieve existing PI: ${e.message}`);
      }
    }
    if (staleIds.length) {
      await Message.updateMany({ _id: { $in: targetIds } }, { $unset: { stripeDepositIntentId: '', depositStatus: '' } });
    }

    const refKey = isDirect ? String(messageId) : String(siteId);
    const paymentIntent = await stripe.paymentIntents.create({
      amount:               amountCents,
      currency:             'usd',
      customer:             customerId,
      capture_method:       'manual',
      payment_method_types: ['card'],
      setup_future_usage:   'off_session',
      metadata: {
        ...(isDirect ? { messageId: refKey } : { siteId: refKey }),
        contractorId: String(req.userId),
        type:         'deposit',
      },
      description: isDirect
        ? `TradeLink — Direct booking deposit hold (message ${refKey})`
        : `TradeLink — Deposit hold for project ${refKey}`,
    });

    console.log(`[createDepositIntent] PI created — id=${paymentIntent.id} status=${paymentIntent.status} amountCents=${amountCents}`);

    // Stamp the PI ID onto the bookings it is for — and only those
    const stampResult = await Message.updateMany(
      { _id: { $in: targetIds } },
      { stripeDepositIntentId: paymentIntent.id, depositStatus: 'pending' }
    );
    console.log(`[createDepositIntent] stamped ${stampResult.modifiedCount}/${stampResult.matchedCount} messages`);

    res.json({ clientSecret: paymentIntent.client_secret, amount: amt });
  } catch (err) {
    next(err);
  }
}

// ── POST /api/stripe/webhook ──────────────────────────────────────────────────
// MUST be registered with express.raw({ type: 'application/json' }) — see app.js.
// Verifies Stripe signature (rule #5) then updates order paymentStatus.
export async function handleWebhook(req, res) {
  const sig = req.headers['stripe-signature'];

  // Two Stripe endpoints can point here, each with its own signing secret:
  //   STRIPE_WEBHOOK_SECRET          — "Your account" events (payment_intent.*, charge.*)
  //   STRIPE_CONNECT_WEBHOOK_SECRET  — "Connected accounts" events (account.updated)
  // The event is accepted if it verifies against either one.
  const configured = [process.env.STRIPE_WEBHOOK_SECRET, process.env.STRIPE_CONNECT_WEBHOOK_SECRET].filter(Boolean);
  // None set → still verify once (Stripe then rejects it), same as before this change
  const secrets = configured.length ? configured : [undefined];

  let event;
  let lastErr;
  for (const secret of secrets) {
    try {
      event = stripe.webhooks.constructEvent(
        req.body,                              // raw Buffer
        sig,
        secret
      );
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!event) {
    const message = lastErr?.message ?? 'Webhook signature verification failed';
    console.error('[Stripe webhook] signature verification failed:', message);
    return res.status(400).send(`Webhook Error: ${message}`);
  }

  const pi      = event.data.object;
  const orderId = pi.metadata?.orderId;
  const amount  = pi.amount != null ? `$${(pi.amount / 100).toFixed(2)}` : '';
  const piId    = pi.id ?? '';

  try {
    switch (event.type) {

      case 'payment_intent.created':
        console.log(`\n💳 [Stripe] payment_intent.created`);
        console.log(`   PI ID   : ${piId}`);
        console.log(`   Amount  : ${amount}`);
        console.log(`   Order   : ${orderId ?? '—'}`);
        break;

      case 'charge.succeeded':
        console.log(`\n✅ [Stripe] charge.succeeded`);
        console.log(`   Charge  : ${pi.id ?? ''}`);
        console.log(`   Amount  : $${((pi.amount ?? 0) / 100).toFixed(2)}`);
        // Cardholder email intentionally not logged (PII — finding #6).
        break;

      case 'payment_intent.succeeded': {
        console.log(`\n🎉 [Stripe] payment_intent.succeeded`);
        console.log(`   PI ID       : ${piId}`);
        console.log(`   Order       : ${orderId ?? '—'}`);

        if (orderId) {
          // Fetch order first — order_sum is the authoritative base for fee calculation
          const existing = await WorkHoursOrder.findById(orderId).lean();

          // Idempotency — skip only when the full flow (payment + email) already completed
          if (existing?.receiptSent === true) {
            console.log(`   DB          : receipt already sent — skipping duplicate webhook`);
            break;
          }

          // Calculate fee from order_sum; never rely on PI metadata for amounts
          const orderSum      = existing?.order_sum ?? 0;
          const feeDollars    = parseFloat((orderSum * PLATFORM_FEE_PERCENT / 100).toFixed(2));
          const payoutDollars = parseFloat((orderSum - feeDollars).toFixed(2));

          console.log(`   Order sum   : $${orderSum}`);
          console.log(`   Fee (${PLATFORM_FEE_PERCENT}%)   : $${feeDollars}  (fee_sum)`);
          console.log(`   TradePro    : $${payoutDollars}  (payment_sum)`);

          // Mark paid; flag receipt as pending
          await WorkHoursOrder.findByIdAndUpdate(orderId, {
            paymentStatus: 'paid',
            payment_sum:   payoutDollars,
            fee_sum:       feeDollars,
            receiptSent:   false,
          });
          console.log(`   DB          : paymentStatus → paid ✅  |  payment_sum=$${payoutDollars}  fee_sum=$${feeDollars}`);

          // Issue receipts through the shared path so this route produces the
          // same numbered, ledger-backed records as the approval flow. This
          // branch used to send a lone unnumbered PDF to the contractor and
          // write nothing to the Receipt collection, so what a contractor ended
          // up holding depended on which payment route they took.
          const order = await WorkHoursOrder.findById(orderId)
            .populate('contractor_id', 'companyName email')
            .populate('trade_id',      'fullName professionality email trades hourlyRate')
            .populate('site_id',       'name address')
            .lean();

          const issued = await issueOrderReceipts({
            order,
            contractor:   order?.contractor_id,
            tradePro:     order?.trade_id,
            site:         order?.site_id,
            orderSum,
            feeDollars,
            payoutAmount: payoutDollars,
            feePercent:   PLATFORM_FEE_PERCENT,
          });

          if (issued.skipped) {
            console.log(`   Receipts    : already issued for this order — nothing sent`);
          } else {
            if (issued.contractor?.ok) {
              await WorkHoursOrder.findByIdAndUpdate(orderId, { receiptSent: true });
            }
            console.log(`   Receipts    : contractor=${issued.contractor?.ok ? '✅' : '❌'} trade=${issued.trade?.ok ? '✅' : '❌'}`);
          }
        }
        break;
      }

      case 'charge.updated':
        console.log(`\n🔄 [Stripe] charge.updated`);
        console.log(`   Charge  : ${pi.id ?? ''}`);
        console.log(`   Status  : ${pi.status ?? '—'}`);
        console.log(`   Amount  : $${((pi.amount ?? 0) / 100).toFixed(2)}`);
        break;

      // ── Deposit hold authorized (manual capture PI) ──────────────────────
      case 'payment_intent.amount_capturable_updated': {
        const depositType = pi.metadata?.type;
        const depositSite = pi.metadata?.siteId;
        if (depositType === 'deposit' && depositSite) {
          await Message.updateMany(
            { stripeDepositIntentId: piId, type: 'approval' },
            { depositStatus: 'held' }
          );
          console.log(`\n🔒 [Stripe] deposit held for site ${depositSite} | PI: ${piId}`);
        }
        break;
      }

      case 'payment_intent.payment_failed':
        console.warn(`\n❌ [Stripe] payment_intent.payment_failed`);
        console.warn(`   PI ID   : ${piId}`);
        console.warn(`   Reason  : ${pi.last_payment_error?.message ?? '—'}`);
        console.warn(`   Order   : ${orderId ?? '—'}`);
        if (orderId) {
          await WorkHoursOrder.findByIdAndUpdate(orderId, { paymentStatus: 'failed' });
          console.warn(`   DB      : paymentStatus → failed`);
        }
        break;

      // ── Stripe Custom account verification complete ───────────────────────
      case 'account.updated': {
        const acct = event.data.object;
        // Wallet accounts are transfers-only (never charges_enabled): "onboarded"
        // means a bank is attached and payouts work.
        if (acct.payouts_enabled || (acct.charges_enabled && acct.details_submitted)) {
          const updated = await TradePro.findOneAndUpdate(
            { stripeAccountId: acct.id, stripeOnboarded: false },
            { stripeOnboarded: true },
            { new: true }
          );
          if (updated) {
            console.log(`\n✅ [Stripe] account.updated — ${acct.id} now verified`);
            console.log(`   TradePro : ${updated.email} → stripeOnboarded: true`);
          }
        }
        break;
      }

      // ── A trade pro's wallet money finished clearing (Connect event) ──────
      // Needs "balance.available" on the Connected-accounts webhook endpoint.
      case 'balance.available':
        await handleBalanceAvailable(event.account, event.data.object);
        break;

      // ── A wallet payout was sent back / canceled: money is in the wallet again
      case 'payout.failed':
      case 'payout.canceled':
        await revertPayout(event.data.object.id);
        break;

      default:
        // Silently ignore all other event types
        break;
    }
  } catch (err) {
    // Return 500 so Stripe RETRIES this event (with backoff, for ~3 days).
    // Previously this was swallowed with a 200: a transient DB failure during
    // payment_intent.succeeded left the order not marked paid, no receipt issued,
    // and NO retry and NO alert — money state silently drifted (finding #9).
    //
    // Safe to retry because every branch above is idempotent: payment_intent.
    // succeeded short-circuits on `receiptSent` and issues receipts through an
    // order-level guard; payment_failed / amount_capturable_updated / account.
    // updated are all no-op on replay. A signature failure is handled earlier
    // and still returns 400 (not retryable).
    console.error(`\n[Stripe webhook] ❌ processing failed — Stripe will retry`);
    console.error(`   event   : ${event.type}`);
    console.error(`   pi/obj  : ${piId}`);
    console.error(`   order   : ${orderId ?? '—'}`);
    console.error(`   message : ${err.message}`);
    console.error(`   stack   : ${err.stack}\n`);
    return res.status(500).json({ received: false, error: 'processing_failed' });
  }

  res.json({ received: true });
}
