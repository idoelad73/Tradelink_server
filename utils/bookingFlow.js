import { rateFor } from './tradeList.js';
import Message from '../models/Message.js';
import { BOOKING_TYPES, DEPOSIT_HELD } from './depositLedger.js';
import { deliverMail } from './safeMail.js';
import { todayKey } from './dateKeys.js';
import { contractorPayDepositEmail, contractorConfirmWorkersEmail } from '../email_templates/bookingNotice.js';

/**
 * What a booking is waiting for, and telling the contractor about it.
 *
 * A booking is a `worker_offer` (or `approval`) Message. After the trade pro
 * says yes it goes through:
 *
 *   'confirm'    the contractor still has to confirm the workers
 *   'deposit'    confirmed; the deposit is not paid yet
 *   'no_amount'  confirmed, but no deposit amount could be worked out
 *                (no job hours / no hourly rate) — see getPendingDeposits
 *   'booked'     the deposit is in place (or was already used / given back)
 *
 * It used to stop silently at 'confirm' or 'deposit': the contractor got no
 * email, no reminder, and the trade pro could not see what it was waiting for.
 */

// Deposit states that mean "nothing more to pay for this booking"
const DEPOSIT_DONE = [...DEPOSIT_HELD, 'released'];

export function bookingStep(booking) {
  if (!booking) return null;
  if (booking.status === 'pending') return booking.type === 'worker_offer' ? 'confirm' : null;
  if (booking.status !== 'approved') return null;
  if (DEPOSIT_DONE.includes(booking.depositStatus)) return 'booked';
  return booking.min_deposit > 0 ? 'deposit' : 'no_amount';
}

/**
 * The trade pro's rate is no longer the one the contractor saw when they sent
 * the request → { from, to } in dollars per hour; otherwise null. from 0 = the
 * trade pro had no rate at all when the contractor asked, and set one since.
 *
 * Only for a booking that still waits for the contractor: confirming it is how
 * the contractor accepts the new rate. A request from before the rate was kept
 * (rateAtRequest null) has nothing to compare with → null.
 */
export function rateChange(booking, currentRate) {
  if (!booking || booking.type !== 'worker_offer' || booking.status !== 'pending') return null;
  if (booking.rateAtRequest == null || currentRate == null) return null;
  const from = Number(booking.rateAtRequest);
  const to   = Number(currentRate);
  if (!(from >= 0) || !(to > 0) || from === to) return null;
  return { from, to };
}

/** The deposit of a booking: workers × hourly rate × job hours, in dollars */
export const depositAmount = ({ workers, rate, hours }) =>
  parseFloat(((workers ?? 1) * rate * hours).toFixed(2));

const clientUrl = () => (process.env.CLIENT_URL || 'https://tradelink.direct').replace(/\/+$/, '');

// 'YYYY-MM-DD' → 'Dec 2, 2026' (a calendar day — no time zone shifting)
export const displayDay = (key) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(key ?? ''))) return key || null;
  return new Date(`${key}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
};

/**
 * Emails the contractor the next step of this booking (confirm the workers, or
 * pay the deposit). Never throws — a failed email must not undo the booking.
 * @param booking     the worker_offer / approval message
 * @param people      { contractor: { companyName, email }, tradePro: { fullName, trades }, siteName? }
 */
export async function notifyContractorNextStep(booking, { contractor, tradePro, siteName = null, reminder = false }) {
  const step = bookingStep(booking);
  const common = {
    contractorName: contractor?.companyName,
    tradeName:      tradePro?.fullName,
    siteName,
    displayDate:    displayDay(booking?.requestedDate),
    workers:        booking?.workersOffered ?? 1,
    reminder,
  };
  if (step === 'deposit') {
    return deliverMail({
      to:    contractor?.email,
      stage: reminder ? 'booking_deposit_reminder' : 'booking_pay_deposit',
      build: () => contractorPayDepositEmail({ ...common, amount: booking.min_deposit, link: `${clientUrl()}/dashboard/contractor` }),
    });
  }
  if (step === 'confirm') {
    return deliverMail({
      to:    contractor?.email,
      stage: reminder ? 'booking_confirm_reminder' : 'booking_confirm_workers',
      build: () => contractorConfirmWorkersEmail({
        ...common,
        // the pro's rate for THIS booking's trade
        rateChange: rateChange(booking, rateFor(tradePro, booking?.tradeName)),
        link:       `${clientUrl()}/dashboard/contractor/applications`,
      }),
    });
  }
  return { ok: false, skipped: true };
}

// ── Reminders ─────────────────────────────────────────────────────────────────
// A booking that waits for the contractor (to confirm the workers or to pay
// the deposit) gets one reminder email a day, at most REMINDER_MAX, starting a
// day after it began to wait. They stop when the step is done or the job date
// has passed. Nothing is ever cancelled here.
export const REMINDER_MAX      = 3;
export const REMINDER_EVERY_MS = 24 * 60 * 60 * 1000;

/** Sends the reminders that are due now → how many were sent. */
export async function sendBookingReminders({ now = new Date() } = {}) {
  const cutoff = new Date(now.getTime() - REMINDER_EVERY_MS);
  const due = await Message.find({
    type:          { $in: BOOKING_TYPES },
    requestedDate: { $gte: todayKey(now) },                    // the job date has not passed
    reminderCount: { $not: { $gte: REMINDER_MAX } },           // (older bookings have no count yet)
    $and: [
      { $or: [
        { status: 'approved', min_deposit: { $gt: 0 }, depositStatus: { $nin: DEPOSIT_DONE } },   // waits for the deposit
        { type: 'worker_offer', status: 'pending' },                                               // waits to be confirmed
      ] },
      { $or: [
        { remindedAt: { $lte: cutoff } },
        { remindedAt: null, updatedAt: { $lte: cutoff } },
      ] },
    ],
  })
    .populate('contractor', 'companyName email')
    .populate('tradePro',   'fullName hourlyRate trades professionality')
    .populate('site',       'name')
    .limit(200)
    .lean();

  let sent = 0;
  for (const booking of due) {
    // Take the reminder first, so two runs at the same moment never send it twice
    const taken = await Message.updateOne(
      { _id: booking._id, remindedAt: booking.remindedAt ?? null },
      { $inc: { reminderCount: 1 }, $set: { remindedAt: now } },
      { timestamps: false },
    );
    if (!taken.modifiedCount) continue;
    const result = await notifyContractorNextStep(booking, {
      contractor: booking.contractor, tradePro: booking.tradePro, siteName: booking.site?.name ?? null, reminder: true,
    });
    if (result.ok) sent += 1;
  }
  return sent;
}

/**
 * Runs sendBookingReminders once an hour. Started from server.js only when
 * BOOKING_REMINDERS=on — so a developer's machine pointed at the live database
 * never emails real customers by itself.
 */
export function startBookingReminders({ everyMs = 60 * 60 * 1000 } = {}) {
  const run = () => sendBookingReminders()
    .then((n) => { if (n) console.log(`[booking reminders] sent ${n}`); })
    .catch((err) => console.error('[booking reminders] failed:', err?.message ?? err));
  const first = setTimeout(run, 60 * 1000);
  const timer = setInterval(run, everyMs);
  first.unref?.();
  timer.unref?.();
  return timer;
}
