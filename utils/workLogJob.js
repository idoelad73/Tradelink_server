import mongoose from 'mongoose';
import Message from '../models/Message.js';
import TradePro from '../models/TradePro.js';
import WorkHoursOrder from '../models/WorkHoursOrder.js';
import { BOOKING_TYPES } from './depositLedger.js';
import { tradeOfUntagged } from './bookedTrade.js';
import { bookedTradeName } from './tradeList.js';
import { exactCaseInsensitive } from './escapeRegex.js';
import { jobDays } from './jobDays.js';

/**
 * The minimum of hours to bill for ONE hours request.
 *
 * A project trade can carry a minimum (its job hours): the contractor pays at
 * least that much for the job. It used to be applied to every request — a job
 * that runs two days was billed the whole job twice (16 job hours, 8 worked
 * each day → 16 + 16 billed). Now, for a job of several days:
 *   • every day but the last is billed as worked;
 *   • the last day is topped up to what is still missing from the minimum.
 * A one-day job is unchanged.
 */
export async function minimumHoursFor({ proId, siteId = null, date, trade = null, minHours = 0 }) {
  if (!(minHours > 0) || !siteId || !date) return minHours > 0 ? minHours : 0;
  const pro  = await TradePro.findById(proId).select('bookings').lean();
  const days = jobDays(pro, { siteId, date, tradeName: trade });
  if (days.length < 2) return minHours;
  if (date !== days[days.length - 1]) return 0;
  const earlier = await WorkHoursOrder.find({
    trade_id: proId, site_id: siteId, status: 'approved', date: { $in: days.filter((d) => d !== date) },
  }).select('actual_hours trade_professionality').lean();
  const same = (o) => !trade || !o.trade_professionality || String(o.trade_professionality).toLowerCase() === String(trade).toLowerCase();
  const done = earlier.filter(same).reduce((sum, o) => sum + (Number(o.actual_hours) || 0), 0);
  // …and the hours of the other days still waiting for approval, so that the
  // order in which the contractor approves the days does not change the bill
  const waiting = await Message.find({
    tradePro: proId, site: siteId, type: 'payment', status: 'pending', requestedDate: { $in: days.filter((d) => d !== date) },
  }).select('text tradeName').lean();
  const asked = waiting
    .filter((m) => !trade || !m.tradeName || String(m.tradeName).toLowerCase() === String(trade).toLowerCase())
    .reduce((sum, m) => { try { return sum + (Number(JSON.parse(m.text || '{}').actual_hours) || 0); } catch { return sum; } }, 0);
  return Math.max(0, minHours - done - asked);
}

/**
 * One JOB = one trade pro + one project (or, for a Quick Search booking, one
 * contractor) + one day + one of the pro's trades. A job is paid ONCE.
 *
 * Everything that must hold per job lives here, so the trade pro's "send
 * hours" and the contractor's "approve" use the same rule:
 *   • is the job already paid?                      (approvedOrderForJob)
 *   • is another hours request of the same job being approved right now?
 *                                                   (otherRequestBeingApproved)
 *   • one "send hours" at a time per trade pro      (withWorkLogLock)
 *   • does the pro still have open work in a trade? (openWorkInTrades)
 */

const oid = (id) => new mongoose.Types.ObjectId(String(id?._id ?? id));
const lc  = (s) => String(s ?? '').trim().toLowerCase();

const PRO_FIELDS = 'trades professionality hourlyRate bookings';

/**
 * Does a record saved WITHOUT its trade (an old work order or hours request)
 * belong to the job of `trade`? It used to count for EVERY trade of that day,
 * so one old Electrician order closed the pro's Painter job as well.
 * Now: the trade is worked out from the bookings of that day and the record's
 * rate (utils/bookedTrade.js); only when it cannot be told does it still
 * count for every trade — never paying twice comes first.
 */
export async function untaggedIsForTrade({ pro, proId, siteId = null, contractorId = null, date, rate = null, trade }) {
  if (!trade) return true;
  const who = pro ?? await TradePro.findById(proId).select(PRO_FIELDS).lean();
  if (!who) return true;
  const was = await tradeOfUntagged(who, { siteId, contractorId, date, rate });
  return !was || lc(was) === lc(trade);
}

/**
 * The trade an hours request is for. A request saved before requests carried
 * their trade used to be priced at the pro's MAIN trade — also when the job
 * was for their other one. Now it is worked out from the bookings of that day
 * and the rate the request was sent at; the main trade only when it cannot be told.
 *
 * @param msg  the pending payment Message (tradePro populated or an id)
 * @param snap its parsed text (hourly_rate = the rate it was sent at)
 */
export async function tradeOfHoursRequest(msg, snap = {}) {
  const proId = msg.tradePro?._id ?? msg.tradePro;
  const pro   = await TradePro.findById(proId).select(PRO_FIELDS).lean();
  if (msg.tradeName || !pro) return bookedTradeName(pro ?? msg.tradePro, msg.tradeName);
  const was = await tradeOfUntagged(pro, {
    siteId:       msg.site?._id ?? msg.site ?? null,
    contractorId: msg.contractor?._id ?? msg.contractor,
    date:         msg.requestedDate,
    rate:         snap?.hourly_rate ?? null,
  });
  return was ?? bookedTradeName(pro, null);
}

/**
 * The approved work order of this job, or null.
 * (`pro` — optional, the trade pro with trades + bookings, saves a lookup.)
 */
export async function approvedOrderForJob({ proId, siteId = null, contractorId = null, date, trade = null, pro = null }) {
  const orders = await WorkHoursOrder.find({
    trade_id: proId, date, status: 'approved',
    ...(siteId ? { site_id: siteId } : { site_id: null, contractor_id: contractorId }),
    ...(trade && { trade_professionality: { $in: [exactCaseInsensitive(String(trade)), null, ''] } }),
  }).select('_id trade_professionality hourly_rate').lean();
  for (const o of orders) {
    if (o.trade_professionality) return o;
    if (await untaggedIsForTrade({ pro, proId, siteId, contractorId, date, rate: o.hourly_rate, trade })) return o;
  }
  return null;
}

/**
 * An hours request of this job that is waiting for the contractor, or null.
 */
export async function pendingRequestForJob({ proId, siteId = null, contractorId = null, date, trade = null, pro = null }) {
  const msgs = await Message.find({
    tradePro: proId, requestedDate: date, type: 'payment', status: 'pending',
    ...(siteId ? { site: siteId } : { site: null, contractor: contractorId }),
    ...(trade && { tradeName: { $in: [exactCaseInsensitive(String(trade)), null, ''] } }),
  }).select('_id tradeName text').lean();
  for (const m of msgs) {
    if (m.tradeName) return m;
    let rate = null;
    try { rate = JSON.parse(m.text || '{}').hourly_rate ?? null; } catch { /* no snapshot */ }
    if (await untaggedIsForTrade({ pro, proId, siteId, contractorId, date, rate, trade })) return m;
  }
  return null;
}

// How long an approval may hold its request (same as the approval lock)
export const APPROVAL_LOCK_MS = 2 * 60 * 1000;

/**
 * Two hours requests for the SAME job can exist (sent before duplicates were
 * refused). Each approval locks its own request (`processingAt`), so two
 * approvals — one per duplicate — could run side by side and both pay.
 * → true when another pending request of this job is being approved now.
 * Called AFTER this request took its own lock: of two approvals that start
 * together at least one sees the other and stops.
 */
export async function otherRequestBeingApproved({ requestId, proId, siteId = null, contractorId, date, trade = null }) {
  const other = await Message.collection.findOne({
    _id:           { $ne: oid(requestId) },
    tradePro:      oid(proId),
    contractor:    oid(contractorId),
    site:          siteId ? oid(siteId) : null,
    requestedDate: date,
    type:          'payment',
    status:        'pending',
    processingAt:  { $gt: new Date(Date.now() - APPROVAL_LOCK_MS) },
    ...(trade && { tradeName: { $in: [exactCaseInsensitive(String(trade)), null, ''] } }),
  }, { projection: { _id: 1 } });
  return !!other;
}

// ── One "send hours" at a time per trade pro ─────────────────────────────────
// "Is there already a log for this job?" followed by "create the log" is two
// steps: two requests at the same moment (two tabs, a retry) both passed the
// first and both created a log — and each log could then be approved and paid.
// The lock makes the second request wait for the first; it then finds the log
// and is refused like any repeat.
const WORK_LOG_LOCK_MS  = 15 * 1000;   // a lock older than this was left by a crash
const WORK_LOG_WAIT_MS  = 100;
const WORK_LOG_ATTEMPTS = 60;          // ~6 s

export class WorkLogBusyError extends Error {
  constructor() { super('Another hours request is being saved'); this.code = 'hours_in_progress'; }
}

export async function withWorkLogLock(proId, fn) {
  const _id = oid(proId);
  const token = new mongoose.Types.ObjectId();
  let held = false;
  for (let i = 0; i < WORK_LOG_ATTEMPTS && !held; i++) {
    const now = new Date();
    // Native driver: the lock is not part of the pro's profile and must not
    // run validators or send a "profile changed" update.
    const claim = await TradePro.collection.updateOne(
      { _id, $or: [{ workLogLockAt: null }, { workLogLockAt: { $lt: new Date(now.getTime() - WORK_LOG_LOCK_MS) } }] },
      { $set: { workLogLockAt: now, workLogLockId: token } }
    );
    held = claim.modifiedCount === 1;
    if (!held) await new Promise((r) => setTimeout(r, WORK_LOG_WAIT_MS));
  }
  if (!held) throw new WorkLogBusyError();
  try {
    return await fn();
  } finally {
    await TradePro.collection
      .updateOne({ _id, workLogLockId: token }, { $unset: { workLogLockAt: '', workLogLockId: '' } })
      .catch((err) => console.error('[workLogLock] could not release the lock:', err.message));
  }
}

// ── Open work in a trade ─────────────────────────────────────────────────────
// A job is priced with the pro's rate for the trade it was booked for. When
// that trade is taken off the pro's list (removed or renamed) there is no rate
// left for the job: its hours were saved — and approved — as $0.
const yesterday = () => new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

/**
 * Of `tradeNames`, the ones this pro still has open work in:
 *   • hours sent and waiting for the contractor, or
 *   • a confirmed booking for today or later (yesterday counts: time zones)
 *     whose hours were not approved yet, or
 *   • a request / offer still waiting for an answer.
 * → [{ tradeName, date }] (one per trade, the earliest date)
 */
export const STALE_REQUEST_MS = 30 * 24 * 60 * 60 * 1000;
export async function openWorkInTrades(proId, tradeNames) {
  const wanted = new Map(tradeNames.filter(Boolean).map((n) => [lc(n), n]));
  if (!wanted.size) return [];
  const names = [...wanted.values()].map((n) => new RegExp(`^${String(n).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'));

  const msgs = await Message.find({
    tradePro:  proId,
    tradeName: { $in: names },
    $or: [
      // hours waiting for the contractor — but not for ever: a request the
      // contractor has not answered for 30 days no longer keeps the trade
      // locked (it is still paid, at the rate saved with it, if approved later)
      { type: 'payment', status: 'pending', createdAt: { $gte: new Date(Date.now() - STALE_REQUEST_MS) } },
      { type: { $in: BOOKING_TYPES }, status: 'approved', requestedDate: { $gte: yesterday() } },
      { type: { $in: ['availability', 'worker_offer'] }, status: 'pending', requestedDate: { $gte: yesterday() } },
    ],
  }).select('type status tradeName requestedDate site contractor').sort({ requestedDate: 1 }).lean();

  const open = new Map();
  for (const m of msgs) {
    const key = lc(m.tradeName);
    if (open.has(key)) continue;
    if (BOOKING_TYPES.includes(m.type) && m.status === 'approved') {
      // a confirmed booking whose hours were already approved is finished work
      const paid = await approvedOrderForJob({
        proId, siteId: m.site ?? null, contractorId: m.contractor, date: m.requestedDate, trade: m.tradeName,
      });
      if (paid) continue;
    }
    open.set(key, { tradeName: wanted.get(key) ?? m.tradeName, date: m.requestedDate ?? null });
  }
  // A job of several days whose FIRST day has passed is still running: its
  // booking carries the first day only, so the trade could be taken off the
  // list — and the hours of the later days then had no rate.
  const pro = await TradePro.findById(proId).select('bookings').lean();
  for (const b of pro?.bookings ?? []) {
    const key = lc(b.tradeName);
    if (b.status !== 'booked' || !wanted.has(key) || open.has(key)) continue;
    const coming = (b.dates?.length ? b.dates : [b.booking_date]).filter((d) => d && d >= yesterday()).sort();
    if (coming.length) open.set(key, { tradeName: wanted.get(key), date: coming[0] });
  }
  return [...open.values()];
}

/**
 * The trades of `before` that are no longer in `after` (removed or renamed;
 * other capitals are the same trade). Both are lists of { name }.
 */
export function tradesTakenOff(before, after) {
  const kept = new Set((after ?? []).map((t) => lc(t?.name)));
  return (before ?? []).map((t) => t?.name).filter((n) => n && !kept.has(lc(n)));
}

export const tradeInUseError = (open) => {
  const first = open[0];
  const when  = first.date ? ` (${first.date})` : '';
  return {
    code:      'trade_in_use',
    tradeName: first.tradeName,
    trades:    open.map((o) => o.tradeName),
    message:   `${first.tradeName} can't be removed or renamed yet: there is open work booked as ${first.tradeName}${when}. `
             + 'Its pay is calculated from this trade\'s rate. You can change the rate, and remove the trade after the work is approved.',
  };
};
