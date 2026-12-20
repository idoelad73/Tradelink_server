import mongoose from 'mongoose';
import { notifyMessageParticipants } from '../utils/realtime.js';
const { Schema } = mongoose;

/**
 * Unified "JobRequest / Message" collection.
 *
 * type         | senderType  | status             | meaning
 * -------------|-------------|--------------------|-----------------------------------------
 * application  | trade       | pending/approved   | Trade pro applied to work on a site
 * availability | contractor  | pending            | Contractor asked if trade is available
 * approval     | contractor  | approved           | Contractor approved the trade
 * reschedule   | trade       | pending            | Trade pro asked to change booked date
 * worker_offer | trade       | pending/approved   | Trade pro confirmed workers count — awaits contractor approval
 * payment      | trade       | pending            | Trade submitted hours (no WorkHoursOrder yet)
 * payment      | contractor  | approved           | Contractor approved → WorkHoursOrder created
 * payment      | contractor  | rejected           | Contractor rejected → snapshot in text field
 * total_hours_explanations | contractor | approved | Contractor's rate/hours explanation for one
 *              |             |                    | trade slot (site + tradeName); text = the comment.
 *              |             |                    | Mirrors Site.tradesNeeded[].rateComment — see
 *              |             |                    | utils/rateExplanations.js. No tradePro.
 */
export const RATE_EXPLANATION_TYPE = 'total_hours_explanations';

const messageSchema = new Schema(
  {
    // Required except on contractor rate explanations, which belong to a trade slot, not a pro
    tradePro:      { type: Schema.Types.ObjectId, ref: 'TradePro',   required: function () { return this.type !== RATE_EXPLANATION_TYPE; }, index: true },
    site:          { type: Schema.Types.ObjectId, ref: 'Site',       default: null },
    // Direct (quick-search) requests: the contractor's project the search started from.
    // Only its photo and "City · ZIP" are shown to the trade pro.
    sourceSite:    { type: Schema.Types.ObjectId, ref: 'Site',       default: null },
    contractor:    { type: Schema.Types.ObjectId, ref: 'Contractor', required: true },
    requestedDate: { type: String, default: '' },   // YYYY-MM-DD
    text:          { type: String, default: '' },
    tradeName:      { type: String,  default: '' }, // e.g. 'Painter' — which trade slot this fills
    workersOffered: { type: Number,  default: 1    }, // how many workers this TradePro is offering
    totalHours:     { type: Number,  default: null }, // total job hours — set by contractor on direct-search requests
    // The trade pro's hourly rate when the contractor sent the request — kept on
    // the request and on the booking made from it. A different rate at the
    // moment the trade pro says yes means the contractor has to confirm the
    // booking (and with it the new rate): utils/bookingFlow.js → rateChange.
    // 0 = the trade pro had no rate then; null = saved before this was kept.
    rateAtRequest:  { type: Number,  default: null },
    min_deposit:    { type: Number,  default: null }, // workersOffered × hourlyRate × totalHours (set on approval)
    order_sum:      { type: Number,  default: null }, // locked sum approved by contractor (actual_hours × rate × workers)
    stripeDepositIntentId: { type: String, default: null },
    // Bookings only: reminder emails sent to the contractor while the booking
    // waits for them (confirm the workers / pay the deposit) — utils/bookingFlow.js
    reminderCount: { type: Number, default: 0 },
    remindedAt:    { type: Date,   default: null },
    depositStatus: {
      type:    String,
      // 'expired' — the card hold lapsed (~7 days) before the work was approved
      enum:    ['pending', 'held', 'captured', 'released', 'expired'],
      default: null,
    },
    // Deposit records (type 'payment', status 'deposited') only. One record =
    // ONE booking's share of a card hold (min_deposit). deposit_returned is the
    // part of that share already given back to the contractor (released when the
    // hold was captured, or refunded). null = record from before shares existed
    // — see utils/depositLedger.js.
    deposit_returned: { type: Number, default: null },

    // Hours awaiting approval (type 'payment', status 'pending') only:
    //   processingAt     — an approve/reject is running on this request right now
    //                      (the lock that stops the same request being paid twice)
    //   overageIntentId  — the extra payment created for this request, so a retry
    //                      reuses it instead of charging the contractor again
    processingAt:    { type: Date,   default: null },
    overageIntentId: { type: String, default: null },

    status: {
      type:    String,
      enum:    ['pending', 'approved', 'accepted', 'rejected', 'deposited'],
      default: 'pending',
    },
    type: {
      type:     String,
      enum:     ['application', 'availability', 'approval', 'reschedule', 'worker_offer', 'payment', RATE_EXPLANATION_TYPE],
      required: true,
    },
    senderType: {
      type:     String,
      enum:     ['trade', 'contractor'],
      required: true,
    },
  },
  { timestamps: true }
);

messageSchema.index({ tradePro: 1, contractor: 1, createdAt: 1 });

// Unique: one application per trade pro per site AND trade — a pro who offers
// two trades can apply for both of a project's trades. (It used to be one per
// site: the second trade was refused as "already applied". The old index is
// removed from an existing database by scripts/applicationIndexPerTrade.js.)
export const OLD_APPLICATION_INDEX_KEY = { tradePro: 1, site: 1, type: 1 };
export const APPLICATION_INDEX_KEY     = { tradePro: 1, site: 1, tradeName: 1, type: 1 };
export const APPLICATION_INDEX_OPTIONS = { unique: true, partialFilterExpression: { type: 'application' } };
messageSchema.index(APPLICATION_INDEX_KEY, APPLICATION_INDEX_OPTIONS);

// Unique: one rate explanation per site + trade slot
messageSchema.index(
  { site: 1, tradeName: 1, type: 1 },
  { unique: true, partialFilterExpression: { type: RATE_EXPLANATION_TYPE } }
);

// ── Live updates: tell both people when one of their messages changes ────────
// (utils/realtime.js — a no-op when no socket server is running.)
messageSchema.post('save',             (doc)  => notifyMessageParticipants(doc));
messageSchema.post('insertMany',       (docs) => notifyMessageParticipants(docs));
messageSchema.post('findOneAndUpdate', (doc)  => notifyMessageParticipants(doc));
messageSchema.post('findOneAndDelete', (doc)  => notifyMessageParticipants(doc));
// Bulk updates/deletes don't return documents: note who they touch beforehand.
for (const op of ['updateOne', 'updateMany', 'deleteOne', 'deleteMany']) {
  messageSchema.pre(op, { document: false, query: true }, async function () {
    try {
      this._liveParticipants = await this.model.find(this.getFilter()).select('tradePro contractor').lean();
    } catch { this._liveParticipants = []; }
  });
  messageSchema.post(op, { document: false, query: true }, function () {
    notifyMessageParticipants(this._liveParticipants);
  });
}

const Message = mongoose.model('Message', messageSchema);
export default Message;
