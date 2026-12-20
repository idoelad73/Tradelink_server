// A trade pro can offer several trades, each with its own hourly rate:
//
//   TradePro.trades = [{ name: 'Painter', hourlyRate: 40 }, { name: 'Plumber', hourlyRate: 70 }]
//
// The first one is the pro's main trade. Every read of "what does this pro do"
// or "what does this pro charge" goes through the helpers below, so there is
// one rule everywhere.
//
// Accounts saved before the list existed still have the old pair of fields
// (professionality + hourlyRate) until scripts/migrateTradeList.js has run;
// the helpers read those as a one-trade list, so nothing breaks in between.

import { cleanTradeName, TRADE_NAME_MESSAGE } from './tradeName.js';
import { acceptableHourlyRate, validHourlyRate, isRateOutOfRange, RATE_RANGE_MESSAGE } from './hourlyRate.js';

const lc = (s) => String(s ?? '').trim().toLowerCase();
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The pro's trades: [{ name, hourlyRate }] (main trade first). */
export function proTrades(pro) {
  if (!pro) return [];
  if (Array.isArray(pro.trades) && pro.trades.length) {
    return pro.trades
      .filter((t) => t?.name)
      .map((t) => ({ name: t.name, hourlyRate: t.hourlyRate ?? 0 }));
  }
  // Not migrated yet: the old single trade + rate
  // (the name trimmed, the rate in whole dollars — as the move to the list saves them)
  const oldName = typeof pro.professionality === 'string' ? pro.professionality.trim() : pro.professionality;
  return oldName ? [{ name: oldName, hourlyRate: wholeDollars(pro.hourlyRate) }] : [];
}

/** An old rate as it will be after the move to the list: 45.5 → 46, none → 0. */
function wholeDollars(rate) {
  const n = Number(rate);
  return Number.isFinite(n) && n > 0 ? Math.floor(n + 0.5) : 0;
}

/** ['Painter', 'Plumber'] */
export const tradeNames = (pro) => proTrades(pro).map((t) => t.name);

/** The main trade (the first one) — { name, hourlyRate } or null. */
export const primaryTrade = (pro) => proTrades(pro)[0] ?? null;

/** 'Painter, Plumber' — for showing who the person is. */
export const tradesLabel = (pro, fallback = '') => tradeNames(pro).join(', ') || fallback;

/** The pro's entry for one trade (case-insensitive), or null if they don't offer it. */
export function tradeEntry(pro, tradeName) {
  if (!tradeName) return null;
  return proTrades(pro).find((t) => lc(t.name) === lc(tradeName)) ?? null;
}

export const offersTrade = (pro, tradeName) => !!tradeEntry(pro, tradeName);

/**
 * The pro's rate for this trade. No trade given → the main trade's rate.
 * A trade the pro doesn't offer → null (nothing to price the booking with).
 * 0 / missing → null as well ("no rate").
 */
export function rateFor(pro, tradeName) {
  const entry = tradeName ? tradeEntry(pro, tradeName) : primaryTrade(pro);
  return entry && validHourlyRate(entry.hourlyRate) ? Number(entry.hourlyRate) : null;
}

/** Of the pro's trades, the one this booking / job is for — the given name, else the main trade. */
export const bookedTradeName = (pro, tradeName) => tradeEntry(pro, tradeName)?.name || tradeName || primaryTrade(pro)?.name || '';

/**
 * Mongo filter: pros who offer this trade. Matches the list, and — for
 * accounts not migrated yet — the old single field.
 */
export function offersTradeFilter(tradeName) {
  const re = new RegExp(`^${escapeRe(String(tradeName).trim())}$`, 'i');
  return {
    $or: [
      { trades: { $elemMatch: { name: re } } },
      { professionality: re, 'trades.0': { $exists: false } },
    ],
  };
}

/**
 * Aggregation expression: this pro's rate for the trade (a number, or null),
 * from the list or — not migrated yet — the old field.
 */
export function rateForTradeExpr(tradeName) {
  const name = lc(tradeName);
  return {
    $let: {
      vars: {
        hit: {
          $arrayElemAt: [{
            $filter: {
              input: { $ifNull: ['$trades', []] },
              as:    't',
              cond:  { $eq: [{ $toLower: '$$t.name' }, { $literal: name }] },
            },
          }, 0],
        },
      },
      in: {
        $cond: [
          { $gt: [{ $size: { $ifNull: ['$trades', []] } }, 0] },
          { $ifNull: ['$$hit.hourlyRate', null] },
          // not migrated yet: shown as it will be booked (45.5 → 46)
          { $cond: [
            { $isNumber: '$hourlyRate' },
            { $floor: { $add: ['$hourlyRate', 0.5] } },
            null,
          ] },
        ],
      },
    },
  };
}

/**
 * Checks a trade list sent by a form or API:
 *   - an array (or its JSON text) of { name, hourlyRate }
 *   - at least one trade, no trade twice
 *   - each name a valid trade name, each rate $1–$1,000 in whole dollars
 * → { trades } or { error: { code, message } }
 */
export function parseTradeList(input, { stored = [] } = {}) {
  // A trade already saved on the account and sent back UNCHANGED is kept as it
  // is, even if its name would not pass today's name rule (it was saved before
  // the rule). Otherwise such an account could not save any other field.
  const keptAsIs = (raw) => typeof raw?.name === 'string'
    && stored.some((t) => t.name === raw.name) ? raw.name : null;
  let list = input;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { return { error: { code: 'trades_invalid', message: 'The list of trades could not be read.' } }; }
  }
  if (!Array.isArray(list) || list.length === 0) {
    return { error: { code: 'trades_required', message: 'Add at least one trade with its hourly rate.' } };
  }
  if (list.length > 50) return { error: { code: 'trades_invalid', message: 'Too many trades.' } };

  const trades = [];
  const seen = new Set();
  for (const raw of list) {
    const name = cleanTradeName(raw?.name) ?? keptAsIs(raw);
    if (!name) return { error: { code: 'trade_name_invalid', message: TRADE_NAME_MESSAGE } };
    if (seen.has(lc(name))) return { error: { code: 'trade_duplicate', tradeName: name, message: `${name} is in the list twice.` } };
    seen.add(lc(name));

    const rate = raw?.hourlyRate;
    if (!acceptableHourlyRate(rate)) {
      const out = isRateOutOfRange(rate);
      return {
        error: out
          ? { code: 'hourly_rate_out_of_range', tradeName: name, message: `${name}: ${RATE_RANGE_MESSAGE}` }
          : { code: 'hourly_rate_required', tradeName: name, message: `Enter your hourly rate for ${name}.` },
      };
    }
    trades.push({ name, hourlyRate: Number(rate) });
  }
  return { trades };
}

/**
 * The old single-trade form fields (professionality + hourlyRate), as a list.
 * For clients that still send them (older app versions, the admin edit).
 */
export function legacyFieldsToList(professionality, hourlyRate) {
  if (professionality === undefined && hourlyRate === undefined) return undefined;
  return [{ name: professionality, hourlyRate }];
}

/**
 * A pro as sent to the app: the full `trades` list, plus the two old names
 * for display — `professionality` = "Painter, Plumber", `hourlyRate` = the main
 * trade's rate — so a screen that shows one line about the person still works.
 * Pricing never uses these two: it uses rateFor(pro, theBookedTrade).
 */
export function withTrades(pro) {
  if (!pro) return pro;
  const plain = typeof pro.toObject === 'function' ? pro.toObject() : pro;
  return {
    ...plain,
    trades:          proTrades(plain),
    professionality: tradesLabel(plain, plain.professionality ?? ''),
    hourlyRate:      primaryTrade(plain)?.hourlyRate ?? plain.hourlyRate ?? null,
  };
}

// ── One-time move to the list (scripts/migrateTradeList.js) ──────────────────
// Pros still on the old single trade + rate
export const NOT_ON_TRADE_LIST = { 'trades.0': { $exists: false }, professionality: { $type: 'string', $regex: /\S/ } };
// → trades: [{ name, hourlyRate }] — the rate as an Int32 whole dollar, no rate → 0
export const OLD_FIELDS_TO_LIST = [{
  $set: {
    trades: [{
      name: { $trim: { input: '$professionality' } },
      hourlyRate: {
        $let: {
          vars: {
            rate: {
              $convert: {
                input:   { $floor: { $add: [{ $convert: { input: '$hourlyRate', to: 'double', onError: 0, onNull: 0 } }, 0.5] } },
                to:      'int', onError: 0, onNull: 0,
              },
            },
          },
          // outside $1–$1,000 is not a rate the app accepts: saved as "no rate"
          in: { $cond: [{ $and: [{ $gte: ['$$rate', 1] }, { $lte: ['$$rate', 1000] }] }, '$$rate', 0] },
        },
      },
    }],
  },
}];
// Pros who have a list: the two old fields are removed
export const ON_TRADE_LIST = { 'trades.0': { $exists: true } };
export const REMOVE_OLD_FIELDS = { $unset: { professionality: '', hourlyRate: '' } };

/**
 * The pro attached to ONE booking, as sent to the app: their full list, with
 * `professionality` = the booking's trade and `hourlyRate` = their rate for it
 * — so a booking card shows (and prices) the right trade.
 */
export function bookingPro(pro, tradeName) {
  if (!pro || typeof pro !== 'object' || !('_id' in pro)) return pro;
  const shaped = withTrades(pro);
  const trade  = bookedTradeName(shaped, tradeName);
  return { ...shaped, professionality: trade, hourlyRate: rateFor(shaped, trade) };
}
