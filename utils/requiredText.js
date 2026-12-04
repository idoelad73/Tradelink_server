// Mandatory text fields (name, phone, address…).
//
// "Required" used to mean "not missing": a phone of three spaces passed and was
// saved, and the other side then saw an empty phone or address. Text is trimmed
// here, and spaces-only counts as empty.

/** Trimmed text; '' for anything that is not text (or is only spaces). */
export function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Checks mandatory fields. `fields` = { key: [value, 'Label'] }.
 * → { values: { key: trimmedText } } or { error: { code, field, message } } for the first empty one.
 */
export function requireText(fields) {
  const values = {};
  for (const [key, [value, label]] of Object.entries(fields)) {
    const text = cleanText(value);
    if (!text) {
      return { error: { code: 'field_required', field: key, message: `${label} is required.` } };
    }
    values[key] = text;
  }
  return { values };
}

// ── US ZIP ────────────────────────────────────────────────────────────────────
export const ZIP_PATTERN = /^\d{5}(-\d{4})?$/;
export const ZIP_MESSAGE = 'Please enter a valid 5-digit ZIP code.';
export const validZip = (value) => ZIP_PATTERN.test(String(value ?? '').trim());

// ── Terms of Service ──────────────────────────────────────────────────────────
// The sign-up screens require the checkbox; the API used to create the account
// without it. The client sends the version of the terms it displayed.
export const TERMS_MESSAGE = 'Please accept the Terms of Service to create an account.';
/** The accepted terms version as text, or '' when none was sent. */
export function acceptedTerms(value) {
  return cleanText(value).slice(0, 40);
}
