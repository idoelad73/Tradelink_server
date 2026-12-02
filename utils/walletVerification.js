// What Stripe still needs from a trade pro before it will pay out from their
// wallet — read from the Stripe account's `requirements`.
//
// A wallet starts with no SSN / date of birth. Stripe asks for them later (at
// higher earnings). The trade pro gives them to STRIPE, on Stripe's own hosted
// page — TradeLink never sees or stores an SSN or an ID document.

// Not identity checks: the bank is added in the payout dialog, and Stripe's
// agreement is accepted when the wallet is created.
const NOT_IDENTITY = (field) => field === 'external_account' || field.startsWith('tos_acceptance');

// Stripe field → a short, stable key the client turns into words.
function kindOf(field) {
  if (/ssn_last_4|id_number/.test(field))        return 'ssn';
  if (/\.dob(\.|$)/.test(field))                 return 'dob';
  if (/\.address(\.|$)/.test(field))             return 'address';
  if (/verification\.(additional_)?document/.test(field)) return 'id_document';
  if (/\.phone$/.test(field))                    return 'phone';
  if (/first_name|last_name/.test(field))        return 'name';
  if (/\.email$/.test(field))                    return 'email';
  return 'other';
}

/**
 * @param account  a Stripe Account object (or null when it could not be read)
 * @returns {{
 *   required: boolean,        // the pro has to give Stripe something now
 *   pastDue:  boolean,        // …and the deadline already passed (payouts are paused)
 *   pending:  boolean,        // nothing to do: Stripe is checking what was submitted
 *   items:    string[],       // 'ssn' | 'dob' | 'address' | 'id_document' | 'phone' | 'name' | 'email' | 'other'
 *   deadline: string | null,  // YYYY-MM-DD, when Stripe gave one
 * }}
 */
export function walletVerification(account) {
  const req     = account?.requirements ?? {};
  const pastDue = (req.past_due      ?? []).filter((f) => !NOT_IDENTITY(f));
  const due     = (req.currently_due ?? []).filter((f) => !NOT_IDENTITY(f));
  const all     = [...new Set([...pastDue, ...due])];
  const pending = (req.pending_verification ?? []).filter((f) => !NOT_IDENTITY(f));

  return {
    required: all.length > 0,
    pastDue:  pastDue.length > 0,
    pending:  all.length === 0 && pending.length > 0,
    items:    [...new Set(all.map(kindOf))],
    deadline: req.current_deadline ? new Date(req.current_deadline * 1000).toISOString().slice(0, 10) : null,
  };
}

export const NO_VERIFICATION = Object.freeze({ required: false, pastDue: false, pending: false, items: [], deadline: null });
