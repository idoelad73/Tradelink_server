import Message from '../models/Message.js';
import { BOOKING_TYPES } from './depositLedger.js';
import { bookedTradeName, rateFor } from './tradeList.js';

const lc = (s) => String(s ?? '').trim().toLowerCase();

/**
 * The pro's CONFIRMED bookings that cover this day at this project (or, for a
 * Quick Search booking, with this contractor): [{ tradeName, workers }].
 *   tradeName  the trade it was booked for (null = saved before bookings recorded it)
 *   workers    how many workers were booked (null = not on record)
 * Read from the pro's own booking list (which knows every day of a job that
 * runs over several days) and from the confirmed booking messages.
 *
 * @param pro  the trade pro, with `bookings` and `trades`
 */
export async function bookingsOn(pro, { siteId = null, contractorId = null, date }) {
  const found = [];
  const add = (tradeName, workers) => {
    const name = tradeName ? bookedTradeName(pro, tradeName) : null;
    const same = found.find((b) => lc(b.tradeName) === lc(name));
    const n    = Number(workers) > 0 ? Number(workers) : null;
    if (same) { if (n != null) same.workers = Math.max(same.workers ?? 0, n); }
    else found.push({ tradeName: name, workers: n });
  };
  // An offer the contractor has NOT confirmed yet. The pro's answer already
  // puts the day on their schedule as "booked" — that alone used to let hours
  // through (and with the number of workers the PRO offered).
  const scope   = siteId ? { site: siteId } : { site: null, contractor: contractorId };
  const waiting = await Message.find({ tradePro: pro._id, type: 'worker_offer', status: 'pending', ...scope })
    .select('tradeName requestedDate').lean();
  const stillOffered = (b, days) => waiting.some((w) => days.includes(w.requestedDate)
    && (!w.tradeName || !b.tradeName || lc(w.tradeName) === lc(b.tradeName)));

  // An old Quick Search entry saved WITHOUT its contractor used to count for
  // any contractor: it counts for the one whose confirmed booking is on one
  // of its days.
  const confirmedDays = siteId ? null : new Set((await Message.find({
    tradePro: pro._id, type: { $in: BOOKING_TYPES }, status: 'approved', ...scope,
  }).select('requestedDate').lean()).map((m) => m.requestedDate));

  for (const b of pro?.bookings ?? []) {
    if (b.status !== 'booked') continue;
    const days = b.dates?.length ? b.dates : [b.booking_date];
    if (!days.includes(date)) continue;
    const here = siteId
      ? String(b.siteId ?? '') === String(siteId)
      : !b.siteId && (b.contractorId ? String(b.contractorId) === String(contractorId) : days.some((d) => confirmedDays.has(d)));
    if (here && !stillOffered(b, days)) add(b.tradeName, b.workers_no);
  }
  const msgs = await Message.find({
    tradePro: pro._id, requestedDate: date, type: { $in: BOOKING_TYPES }, status: 'approved',
    ...scope,
  }).select('tradeName workersOffered').sort({ createdAt: -1 }).lean();
  for (const m of msgs) add(m.tradeName, m.workersOffered);
  // An entry saved without its trade (older data) is the SAME booking as the
  // one that names its trade — not a second booking "for any trade" (that let
  // hours through as a trade the pro was not booked for).
  const named = found.filter((b) => b.tradeName);
  if (named.length && named.length < found.length) {
    const loose = Math.max(0, ...found.filter((b) => !b.tradeName).map((b) => b.workers ?? 0));
    if (named.length === 1 && loose > (named[0].workers ?? 0)) named[0].workers = loose;
    return named;
  }
  return found;
}

/**
 * Which trade an hours request or a work order saved WITHOUT its trade was
 * for (records from before they carried one):
 *   • the pro had one job there that day            → that job's trade
 *   • several, and only one of them is at this rate → that one
 *   • otherwise                                      → null (cannot be told)
 */
export async function tradeOfUntagged(pro, { siteId = null, contractorId = null, date, rate = null }) {
  const names = [...new Set((await bookingsOn(pro, { siteId, contractorId, date })).map((b) => b.tradeName).filter(Boolean))];
  if (names.length === 1) return names[0];
  if (names.length > 1 && rate != null) {
    const atRate = names.filter((n) => rateFor(pro, n) === Number(rate));
    if (atRate.length === 1) return atRate[0];
  }
  return null;
}

/**
 * Which of a pro's trades a job was booked for — read from the confirmed
 * booking itself (its `tradeName`). A pro who offers several trades is paid
 * the rate of THAT trade for the work.
 *
 * Looks for the pro's approved booking with this contractor on this project
 * (or, for a Quick Search booking, with no project), preferring the one for
 * this date. Falls back to the pro's main trade when nothing is found.
 *
 * @param pro  the trade pro (with `trades`, or the old single trade)
 * @param where { siteId?, contractorId?, date? }
 */
export async function tradeOfBooking(pro, { siteId = null, contractorId = null, date = null } = {}) {
  const filter = {
    tradePro: pro._id,
    type:     { $in: BOOKING_TYPES },
    status:   'approved',
    tradeName: { $nin: [null, ''] },
    ...(siteId ? { site: siteId } : { site: null, ...(contractorId && { contractor: contractorId }) }),
  };
  const bookings = await Message.find(filter).select('tradeName requestedDate createdAt').sort({ createdAt: -1 }).lean();
  const best = (date && bookings.find((b) => b.requestedDate === date)) || bookings[0];
  return bookedTradeName(pro, best?.tradeName);
}

/**
 * For each day this pro is booked: WHICH of their trades it is booked for.
 *   { '2026-12-20': ['Painter'], '2026-12-21': ['*'] }
 * '*' = booked, trade unknown (an old booking) → the whole day counts as taken.
 *
 * A pro who offers several trades can be booked for a DIFFERENT trade on a day
 * that is already booked for one (their crew splits) — never twice for the
 * same trade. Read from the pro's bookings and, for bookings saved before they
 * recorded a trade, from the confirmed booking messages of that day.
 */
export async function bookedTradesByDay(pro) {
  const byDay = new Map();
  const add = (day, name) => {
    if (!day) return;
    if (!byDay.has(day)) byDay.set(day, new Set());
    byDay.get(day).add(name);
  };
  const live = (pro?.bookings ?? []).filter((b) => b.status === 'booked' || b.status === 'order');
  const unknown = [];          // bookings saved without their trade
  for (const b of live) {
    for (const d of b.dates ?? []) {
      if (b.tradeName) add(d, b.tradeName);
      else unknown.push({ day: d, booking: b });
    }
  }
  if (unknown.length) {
    // The trade of such a booking is read from the messages of THAT job (same
    // project, or same contractor for a Quick Search booking) — and only from
    // a message that matches the booking's state: a confirmed booking from a
    // confirmed message, a waiting application from the application. It used
    // to take any message of that day (a request the pro never answered, a
    // job at another project), and a day with one known trade hid the
    // unknown one. Nothing found → '*': the whole day counts as taken.
    const msgs = await Message.find({
      tradePro: pro._id,
      requestedDate: { $in: [...new Set(unknown.map((u) => u.day))] },
      tradeName: { $nin: [null, ''] },
      $or: [
        { type: { $in: BOOKING_TYPES }, status: 'approved' },
        { type: 'application', status: { $in: ['accepted', 'pending'] } },
      ],
    }).select('requestedDate tradeName site contractor type status').lean();
    for (const { day, booking: b } of unknown) {
      const mine = msgs.filter((m) => m.requestedDate === day
        && (b.siteId
          ? String(m.site ?? '') === String(b.siteId)
          : !m.site && (!b.contractorId || String(m.contractor) === String(b.contractorId)))
        && (b.status === 'booked'
          ? (m.status === 'approved' || m.status === 'accepted')
          : m.type === 'application'));
      if (mine.length) for (const m of mine) add(day, bookedTradeName(pro, m.tradeName));
      else add(day, '*');
    }
  }
  return Object.fromEntries([...byDay].map(([d, s]) => [d, [...s]]));
}

/** Is this day still open for THIS trade? (booked for another of the pro's trades is fine) */
export function dayOpenForTrade(bookedTrades, day, tradeName) {
  const names = bookedTrades?.[day];
  if (!names?.length) return true;
  if (names.includes('*') || !tradeName) return false;
  return !names.some((n) => String(n).toLowerCase() === String(tradeName).toLowerCase());
}
