// TradeLink works on US (New York) calendar days. Dates are stored as
// 'YYYY-MM-DD' strings, so "today" must be computed in that zone — the server's
// own clock (UTC on Render) would flip to tomorrow at 7–8 PM New York time.
export const APP_TIME_ZONE = process.env.APP_TIME_ZONE || 'America/New_York';

/** Today's date as 'YYYY-MM-DD' in the app's time zone. */
export function todayKey(now = new Date(), timeZone = APP_TIME_ZONE) {
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * "Today" for one request.
 *
 * The browser's calendars work on the USER's own day; the server used New York
 * for everyone. From 9 PM to midnight Pacific a job dated "today" was already
 * past on the server: hidden from find-jobs, applying refused — while the
 * calendar still offered that day. The browser now sends its own date and the
 * server uses it, but only when it really is "today" somewhere on Earth right
 * now (so a made-up date gains at most a few hours). Anything else → the app's
 * own day, as before.
 */
export function clientToday(value, now = new Date()) {
  const fallback = todayKey(now);
  if (typeof value !== 'string' || !DAY.test(value)) return fallback;
  const earliest = todayKey(now, 'Etc/GMT+12');          // UTC−12
  const latest   = todayKey(now, 'Pacific/Kiritimati');  // UTC+14
  return value >= earliest && value <= latest ? value : fallback;
}

/** True when a 'YYYY-MM-DD' date is before today (the app's day, or the given one). */
export const isPastDate = (dateKey, now = new Date(), today = todayKey(now)) =>
  !!dateKey && DAY.test(dateKey) && dateKey < today;
