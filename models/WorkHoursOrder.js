import mongoose from 'mongoose';

const { Schema } = mongoose;

/**
 * tradehours_orders collection
 *
 * order_sum is computed by the pre-save hook: actual_hours × hourly_rate.
 * hourly_rate is written by the controller (fetched from TradePro at submit time).
 *
 * GET /payment-approvals always re-enriches from the *current* TradePro.hourlyRate
 * so the displayed amount stays in sync if the rate changes after submission.
 *
 * At approval time the controller locks in both hourly_rate + order_sum via
 * findByIdAndUpdate (bypasses the hook intentionally) so the frozen amount
 * is preserved in the record regardless of future rate changes.
 */
const workHoursOrderSchema = new Schema(
  {
    contractor_id: {
      type:     Schema.Types.ObjectId,
      ref:      'Contractor',
      required: true,
      index:    true,
    },
    trade_id: {
      type:     Schema.Types.ObjectId,
      ref:      'TradePro',
      required: true,
      index:    true,
    },
    site_id: {
      type:    Schema.Types.ObjectId,
      ref:     'Site',
      default: null,
    },
    date: {
      type:     String,   // YYYY-MM-DD
      required: true,
    },
    actual_hours: {
      type:     Number,   // totalSeconds / 3600, rounded to 2 dp
      required: true,
    },
    hourly_rate: {
      type:    Number,    // the pro's rate for `trade_professionality` when the work was approved
      default: null,
    },
    // The trade this work was booked for — a pro may offer several, each with
    // its own rate (utils/tradeList.js). null on orders from before.
    trade_professionality: {
      type:    String,
      default: null,
    },
    workers_no: {
      type:    Number,    // number of workers the trade pro brought (from booking)
      default: 1,
    },
    order_sum: {
      type:    Number,    // actual_hours × hourly_rate × workers_no — set by controller
      default: 0,
    },
    status: {
      type:    String,
      enum:    ['pending', 'approved', 'rejected'],
      default: 'pending',
    },
    // ── Stripe payment tracking ──────────────────────────────────────────────
    stripePaymentIntentId: { type: String, default: null }, // deposit PI that was captured
    stripeTransferId:      { type: String, default: null }, // transfer to trade pro's account
    stripeOveragePaymentIntentId: { type: String, default: null }, // extra charge above the deposit (or full charge when the hold expired)
    // How much of order_sum was taken from the deposit, and from which deposit
    // record (one booking's share of a hold — utils/depositLedger.js).
    // null = order from before this was recorded.
    deposit_sum:      { type: Number, default: null },
    depositMessageId: { type: Schema.Types.ObjectId, ref: 'Message', default: null },
    // An extra amount too small to charge (under Stripe's $0.50 minimum) that
    // TradeLink did not bill: order_sum is what the contractor actually paid.
    waived_sum:       { type: Number, default: 0 },
    // The hours request (pending payment Message) this order was created from —
    // one request can never produce two orders.
    paymentRequestId: { type: Schema.Types.ObjectId, default: null },
    // Set while the approval that created this order is still sending its
    // transfers; cleared when it has recorded the result. The wallet leaves
    // such an order alone for a short while (tradeWalletController).
    settlingAt:       { type: Date, default: null },
    paymentStatus: {
      type:    String,
      enum:    ['unpaid', 'pending', 'paid', 'failed'],
      default: 'unpaid',
    },
    // Set when payment succeeds (webhook):
    payment_sum: { type: Number, default: null }, // amount TradePro receives (order_sum - fee)
    // How much of payment_sum has ACTUALLY been transferred to the trade pro so
    // far. An order is 'paid' only when this reaches payment_sum — one transfer
    // succeeding (e.g. the deposit part) is not the same as the job being paid.
    // null = record from before this field existed (see utils/orderPayout.js).
    transferred_sum: { type: Number, default: null },
    fee_sum:     { type: Number, default: null }, // platform commission amount
    receiptSent: { type: Boolean, default: false }, // true once receipt email sent to contractor
    // Why a payout could not be sent (bank not connected / unverified / Stripe
    // rejected). Drives the "check your bank account" prompt on the trade side.
    // How many times Stripe has REFUSED the wallet's attempt to deliver this
    // order's owed money. Part of the request's idempotency key: Stripe keeps a
    // refusal for about a day and answers a repeat of the same key with it, so
    // without a new key the order stayed stuck after the cause was gone.
    settleAttempts:      { type: Number, default: 0 },
    // Set when the order is marked paid from the Wallet, cleared once both
    // receipts exist — a failed receipt is tried again (utils/receipts.js).
    receiptsPending:     { type: Boolean, default: false },
    payoutBlockedCode:   { type: String, default: null },
    payoutBlockedReason: { type: String, default: null },
  },
  { timestamps: true, collection: 'tradehours_orders' }
);

workHoursOrderSchema.index({ contractor_id: 1, createdAt: -1 });
workHoursOrderSchema.index({ trade_id: 1,     createdAt: -1 });
// One hours request → one order, enforced by the database as well (orders from
// before paymentRequestId existed have none and are not part of the index).
workHoursOrderSchema.index(
  { paymentRequestId: 1 },
  { name: 'one_order_per_payment_request', unique: true, partialFilterExpression: { paymentRequestId: { $type: 'objectId' } } }
);

/**
 * Pre-save hook — synchronous (no async, uses next callback).
 * This is the ONLY safe pattern that guarantees `this.*` mutations
 * are persisted before Mongoose writes to MongoDB.
 * Recalculates order_sum every time a document is created or saved.
 */
workHoursOrderSchema.pre('save', function (next) {
  const hours   = this.actual_hours;
  const rate    = this.hourly_rate;
  const workers = this.workers_no || 1;
  if (hours != null && rate != null) {
    // Full team cost: hours × rate × workers
    this.order_sum = parseFloat((hours * rate * workers).toFixed(2));
  } else {
    this.order_sum = 0;
  }
  next();
});

const WorkHoursOrder = mongoose.model('WorkHoursOrder', workHoursOrderSchema);
export default WorkHoursOrder;
