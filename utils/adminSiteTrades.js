// The admin dashboard's "Edit Site" form edits two things per trade: its name
// and the "assigned" checkbox. It used to send only those two fields, and the
// route saved the list as sent — so every save (even one that only changed the
// project's status) wiped each trade's start date, workers, budget, job hours,
// rate note and the booked trade pro.
//
// Incoming trades are therefore merged onto the stored ones: a field that is
// not sent keeps its stored value. Trades are matched by name (case-insensitive,
// like every other trade lookup). A name that is not on the project yet is a
// new trade and starts empty — the contractor adds its hours in Manage Trade
// before it can be booked (see utils/jobHours.js).

const norm = (name) => String(name ?? '').trim().toLowerCase();

const FIELDS = [
  'assigned', 'tradeProId', 'budgetType', 'maxAmount', 'totalHours',
  'totalWorkingHrs', 'requiredDate', 'workers_no', 'rateComment',
];

/**
 * @param incoming  what the dashboard sent — array of { name, assigned, ... } or plain names
 * @param existing  the project's stored tradesNeeded
 * @returns { trades } or { error } (a message for a 400)
 */
export function mergeAdminTrades(incoming, existing = []) {
  if (!Array.isArray(incoming)) return { error: 'tradesNeeded must be a list of trades' };

  const stored = new Map((existing || []).map((t) => [norm(t?.name), t]));
  const trades = [];

  for (const raw of incoming) {
    const sent = typeof raw === 'string' ? { name: raw } : raw;
    if (!sent || typeof sent !== 'object' || Array.isArray(sent)) return { error: 'Each trade needs a name' };
    const name = String(sent.name ?? '').trim();
    if (!name) return { error: 'Each trade needs a name' };

    const merged = { ...(stored.get(norm(name)) ?? {}), name };
    for (const key of FIELDS) {
      if (sent[key] !== undefined) merged[key] = sent[key];
    }
    trades.push(merged);
  }

  return { trades };
}
