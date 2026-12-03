// The job's hours drive the booking deposit (workers × hourly rate × hours).
// A trade with no hours ("no budget", or a "$ amount" budget that never asked
// for hours) got bookings approved with no deposit amount: the contractor was
// never asked to pay it, and the trade pro's clock stayed locked because no
// deposit was held. So hours are required on every trade of a project and on
// every direct (no-project) request.

export const MAX_JOB_HOURS = 10000;

/** True for usable job hours: a finite number above 0. Accepts numeric strings. */
export function validJobHours(value) {
  if (value === null || value === undefined || value === '') return false;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= MAX_JOB_HOURS;
}

/** Shown when a trade is saved without hours. */
export const HOURS_REQUIRED_MESSAGE = (tradeName) =>
  `Enter the number of job hours for ${tradeName ? `"${tradeName}"` : 'this trade'}. ` +
  'The hours are needed to calculate the deposit.';

/** Shown when a booking is approved for a job that has no hours. */
export const NO_HOURS_MESSAGE = (tradeName, { direct = false } = {}) =>
  direct
    ? 'This request has no job hours, so the deposit can\'t be calculated. Send the trade professional a new request that includes the hours.'
    : `${tradeName ? `"${tradeName}"` : 'This trade'} has no job hours yet, so the deposit can't be calculated. ` +
      'Open the project, choose Manage Trade, add the hours and save — then approve again.';

/**
 * Checks the tradesNeeded list of a project being saved.
 * Returns the name of the first trade that has no valid hours, or null.
 *
 * `existing` = the trades stored before this save (project edit only). A trade
 * that already had no hours and still has none is let through, so an old
 * project can still be renamed / moved without touching its trades — the
 * booking approval is what stops such a trade from being booked.
 */
export function findTradeWithoutHours(trades, existing = null) {
  const hadNoHours = new Set(
    (existing || [])
      .filter((t) => !validJobHours(t?.totalHours))
      .map((t) => String(t?.name ?? '').toLowerCase())
  );
  for (const t of trades || []) {
    if (validJobHours(t?.totalHours)) continue;
    if (hadNoHours.has(String(t?.name ?? '').toLowerCase())) continue;
    return t?.name || '';
  }
  return null;
}
