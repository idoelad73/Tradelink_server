// Single source of truth for the account password policy. Used at every point a
// password is SET — registration (trade + contractor) and password reset — so
// the rule can't drift between them (QA finding A3: reset required ≥8 while
// registration required nothing at all).
//
// Policy (per product decision):
//   • at least 8 characters
//   • at least one uppercase letter   A–Z
//   • at least one lowercase letter   a–z
//   • at least one symbol             e.g. ! # $ % (any non-alphanumeric)
//   • at most 72 characters
//
// Why a maximum: passwords are hashed with bcrypt, which only reads the first
// 72 BYTES. Anything after that is silently ignored, so two long passwords that
// share their first 72 bytes would both log in. Capping the length means every
// character the user types actually counts. Measured in UTF-8 bytes (accented
// or non-Latin letters take more than one). Only enforced when a password is
// SET — login is untouched, so existing longer passwords keep working.
//
// The client mirrors these rules in client/src/utils/passwordPolicy.js for the
// live checklist — keep the two in step.

export const MAX_PASSWORD_BYTES = 72;

const RULES = [
  { test: (p) => p.length >= 8,          label: 'be at least 8 characters long' },
  { test: (p) => /[A-Z]/.test(p),        label: 'include at least one uppercase letter (A–Z)' },
  { test: (p) => /[a-z]/.test(p),        label: 'include at least one lowercase letter (a–z)' },
  { test: (p) => /[^A-Za-z0-9]/.test(p), label: 'include at least one symbol (e.g. ! # $ %)' },
  { test: (p) => Buffer.byteLength(p, 'utf8') <= MAX_PASSWORD_BYTES, label: 'be at most 72 characters long' },
];

/**
 * Human-readable policy description. Hand this to clients so the requirements
 * can be shown up front (and matched against the 400 message on failure).
 */
export const PASSWORD_POLICY_TEXT =
  'Password must be 8 to 72 characters and include an uppercase letter, a lowercase letter, and a symbol (e.g. ! # $).';

/** The rules as data, for a UI that wants to render a live checklist. */
export const PASSWORD_RULES = RULES.map((r) => r.label);

/**
 * @param {unknown} password
 * @returns {{ ok: true } | { ok: false, message: string, unmet: string[] }}
 *   On failure, `message` spells out every unmet rule so the user can fix the
 *   password in one go rather than discovering requirements one at a time.
 */
export function validatePassword(password) {
  if (typeof password !== 'string') {
    return { ok: false, message: PASSWORD_POLICY_TEXT, unmet: PASSWORD_RULES };
  }
  const unmet = RULES.filter((r) => !r.test(password)).map((r) => r.label);
  if (unmet.length === 0) return { ok: true };
  return { ok: false, message: `Password must ${unmet.join(', and ')}.`, unmet };
}
