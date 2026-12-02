// TradeLink works on US (New York) calendar days. Dates are stored as
// 'YYYY-MM-DD' strings, so "today" must be computed in that zone — the server's
// own clock (UTC on Render) would flip to tomorrow at 7–8 PM New York time.
export const APP_TIME_ZONE = process.env.APP_TIME_ZONE || 'America/New_York';

/** Today's date as 'YYYY-MM-DD' in the app's time zone. */
export function todayKey(now = new Date(), timeZone = APP_TIME_ZONE) {
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** True when a 'YYYY-MM-DD' date is before today (in the app's time zone). */
export const isPastDate = (dateKey, now = new Date()) =>
  !!dateKey && /^\d{4}-\d{2}-\d{2}$/.test(dateKey) && dateKey < todayKey(now);
