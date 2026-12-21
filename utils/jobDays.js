// The days of one JOB.
//
// A job = trade pro + project (or, for a Quick Search booking, the contractor)
// + trade. Most jobs are one day; a booking can also run several days
// (`dates` on the entry in the pro's `bookings`). The hours of a job arrive
// one request per day — but the job has ONE deposit and ONE minimum of hours,
// so the code that looks those up must know which days belong together.

const lc = (s) => String(s ?? '').trim().toLowerCase();

/**
 * The days of the pro's confirmed booking that covers `date` — or just
 * [date] when no such booking is on the pro's schedule.
 *
 * @param pro  a TradePro (lean or document) with `bookings`
 */
export function jobDays(pro, { siteId = null, contractorId = null, date, tradeName = null }) {
  for (const b of pro?.bookings ?? []) {
    if (b.status !== 'booked') continue;
    const days = (b.dates?.length ? b.dates : [b.booking_date]).filter(Boolean);
    if (!days.includes(date)) continue;
    const here = siteId
      ? String(b.siteId ?? '') === String(siteId)
      : !b.siteId && (!b.contractorId || String(b.contractorId) === String(contractorId));
    if (!here) continue;
    // a booking saved without its trade counts for any trade (older data)
    if (tradeName && b.tradeName && lc(b.tradeName) !== lc(tradeName)) continue;
    return [...days].sort();
  }
  return date ? [date] : [];
}
