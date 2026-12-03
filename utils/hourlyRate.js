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

export const NO_RATE_MESSAGE = (name) =>
  `${name || 'This trade professional'} hasn't set an hourly rate yet, so the deposit and pay for this booking can't be calculated. ` +
  'Ask them to add their rate in Trade Info, then approve again.';
