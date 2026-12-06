/**
 * Live updates for booking / deposit / payment messages.
 *
 * Every socket joins a personal room on connect (`trade:<id>` or
 * `contractor:<id>`, see server.js). Whenever a Message is created, changed or
 * deleted, both people it belongs to get a `messages:changed` event and their
 * open pages reload their messages and badges — instead of only on the next
 * login / page load.
 *
 * Notices are coalesced: many changes to one person within NOTIFY_DELAY_MS go
 * out as a single event (approving a booking can touch several messages).
 */

let io = null;
const NOTIFY_DELAY_MS = 250;
const pending = new Set();   // rooms waiting to be notified
let timer = null;

export function setIO(instance) { io = instance; }

export const roomFor = (type, id) => `${type}:${String(id)}`;

const idOf = (v) => (v && typeof v === 'object' && v._id ? v._id : v);

function flush() {
  timer = null;
  if (!io) { pending.clear(); return; }
  for (const room of pending) io.to(room).emit('messages:changed', { at: Date.now() });
  pending.clear();
}

/** Queue a notice for the trade pro and contractor of each message given. */
export function notifyMessageParticipants(messages) {
  if (!io) return;   // not running a socket server (tests, scripts)
  for (const m of [].concat(messages ?? [])) {
    if (!m) continue;
    const trade      = idOf(m.tradePro);
    const contractor = idOf(m.contractor);
    if (trade)      pending.add(roomFor('trade', trade));
    if (contractor) pending.add(roomFor('contractor', contractor));
  }
  if (pending.size && !timer) timer = setTimeout(flush, NOTIFY_DELAY_MS);
}

/** The trade pro's wallet balance changed (e.g. money cleared at Stripe). */
export function notifyWallet(tradeProId) {
  if (!io || !tradeProId) return;
  io.to(roomFor('trade', tradeProId)).emit('wallet:changed', { at: Date.now() });
}
