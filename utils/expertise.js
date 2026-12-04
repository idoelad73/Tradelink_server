// A contractor's areas of expertise — at least one, at sign-up and in the
// profile (the profile used to accept an empty list, and empty text crashed it).

export const EXPERTISE_MESSAGE = 'Please choose at least one area of expertise.';

/**
 * What the client sent → the list, or null when it cannot be read.
 * Accepts an array (JSON body) or a JSON array as text (multipart form).
 * Empty text reads as an empty list.
 */
export function parseExpertise(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  if (!value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Text items only, trimmed, no blanks, no repeats. */
export function cleanExpertise(list) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item !== 'string') continue;
    const text = item.trim().slice(0, 80);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}
