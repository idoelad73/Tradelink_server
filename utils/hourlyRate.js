// A trade pro's hourly rate drives everything money-related: the booking
// deposit (workers × rate × hours), the job total and the payout. Without one
// a booking can't be priced, so it's required at registration and can't be
// removed later.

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
 * $1,000 an hour, whole cents. validHourlyRate() alone let `0.001` through —
 * the deposit then rounded to $0.00 and the contractor was never asked for
 * one. (Rates already stored are still judged by validHourlyRate.)
 */
export function acceptableHourlyRate(value) {
  if (!validHourlyRate(value)) return false;
  const n = Number(value);
  return n >= MIN_HOURLY_RATE && Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;
}

/** A number above 0 that is simply outside the allowed range (as opposed to "no rate given"). */
export const isRateOutOfRange = (value) => {
  const n = Number(value);
  return value !== '' && value !== null && value !== undefined && Number.isFinite(n) && n > 0 && !acceptableHourlyRate(value);
};

export const RATE_RANGE_MESSAGE = 'The hourly rate must be between $1 and $1,000 (dollars and cents).';

export const NO_RATE_MESSAGE = (name) =>
  `${name || 'This trade professional'} hasn't set an hourly rate yet, so the deposit and pay for this booking can't be calculated. ` +
  'Ask them to add their rate in Trade Info, then approve again.';
