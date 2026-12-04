// A trade pro's trade ("Electrician", "HVAC / Refrigeration") is matched against
// the trades a project needs, so it must be an ordinary name. It used to be
// saved exactly as sent: through the API a pro could set it to `.*` (find-jobs
// then listed the jobs of every trade) or `(` (find-jobs answered with a
// server error). Every lookup now also escapes the name (utils/escapeRegex.js);
// this keeps such values out of the database in the first place.

export const TRADE_NAME_MAX = 60;

// Letters (any language), digits, spaces and the punctuation real trade names use
const ALLOWED = /^[\p{L}\p{N} &/'.,()+-]+$/u;

/** → the tidy name (trimmed, single spaces), or null when it is not usable. */
export function cleanTradeName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > TRADE_NAME_MAX) return null;
  if (!ALLOWED.test(name) || !/\p{L}/u.test(name)) return null;
  return name;
}

export const TRADE_NAME_MESSAGE =
  'Please choose a trade: 2 to 60 characters — letters, numbers, spaces and & / \' . , ( ) + - only.';
