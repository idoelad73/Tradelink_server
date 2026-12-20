// A trade pro's hourly rate drives everything money-related: the booking
// deposit (workers × rate × hours), the job total and the payout. Without one
// a booking can't be priced, so it's required at registration and can't be
// removed later.
//
// It is stored as a whole number of dollars (Int32). 0 means "no rate" — the
// default for an account that never set one. (null / missing, from before the
// default existed, means the same.)

export const MAX_HOURLY_RATE = 1000;

/** True for a usable rate: a finite number above 0 (up to $1,000/hr). Accepts numeric strings. */
export function validHourlyRate(value) {
  if (value === null || value === undefined || value === '') return false;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= MAX_HOURLY_RATE;
}

export const MIN_HOURLY_RATE = 1;

/**
 * True for a rate that may be SAVED (sign-up, Trade Info, admin edit): $1 to
 * $1,000 an hour, in whole dollars — the rate is stored as Int32, so 62.5 is
 * refused rather than silently changed. validHourlyRate() alone let `0.001`
 * through — the deposit then rounded to $0.00 and the contractor was never
 * asked for one. (Rates already stored are still judged by validHourlyRate.)
 */
export function acceptableHourlyRate(value) {
  if (!validHourlyRate(value)) return false;
  const n = Number(value);
  return n >= MIN_HOURLY_RATE && Number.isInteger(n);
}

/**
 * A stored rate as the whole number the model keeps: 45.5 → 46 (half rounds
 * up), 50.0 → 50. Anything that is not a number is left for the caller.
 */
export const wholeDollars = (value) =>
  (typeof value === 'number' && Number.isFinite(value) && !Number.isInteger(value)) ? Math.floor(value + 0.5) : value;

// ── One-time data fix (scripts/migrateHourlyRateInt32.js) ────────────────────
// Trade pros (still on the OLD single rate — see utils/tradeList.js) whose
// stored rate is not an Int32: no rate, a Double, or cents. Pros with a list
// of trades are left alone: their rates live in `trades`.
export const NOT_INT32_RATE = { hourlyRate: { $not: { $type: 'int' } }, 'trades.0': { $exists: false } };
// → Int32, by the same rule as wholeDollars(); no rate / not a number → 0
export const HOURLY_RATE_TO_INT32 = [{
  $set: {
    hourlyRate: {
      $convert: {
        input:   { $floor: { $add: [{ $convert: { input: '$hourlyRate', to: 'double', onError: 0, onNull: 0 } }, 0.5] } },
        to:      'int',
        onError: 0,
        onNull:  0,
      },
    },
  },
}];

/** A number above 0 that is simply outside the allowed range (as opposed to "no rate given"). */
export const isRateOutOfRange = (value) => {
  const n = Number(value);
  return value !== '' && value !== null && value !== undefined && Number.isFinite(n) && n > 0 && !acceptableHourlyRate(value);
};

export const RATE_RANGE_MESSAGE = 'The hourly rate must be between $1 and $1,000, in whole dollars (no cents).';

/** For the trade pro themselves, when they try to take a job without a rate. */
export const NO_OWN_RATE_MESSAGE =
  'Set your hourly rate in Trade Info first. Without it the deposit and your pay cannot be calculated, so this job cannot be booked.';

export const NO_RATE_MESSAGE = (name) =>
  `${name || 'This trade professional'} hasn't set an hourly rate yet, so the deposit and pay for this booking can't be calculated. ` +
  'Ask them to add their rate in Trade Info, then approve again.';
