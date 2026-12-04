// Search distance for "find jobs" (trade pro) and "find trades" (contractor).
//
// Only a MISSING distance fell back to 25: an empty one (?distance=) became
// "not a number" — find-jobs answered with a server error and find-trades
// silently found nobody.

export const DEFAULT_DISTANCE = 25;
export const DISTANCE_MESSAGE = 'Distance must be a number above 0.';

const METERS = { mi: 1609.344, km: 1000 };

/**
 * → { meters, distance, unit } or { error: { code, message } }.
 * Missing or empty distance → 25. Unit: 'km' or miles (anything else).
 */
export function searchRadius(distance, unit) {
  const u = unit === 'km' ? 'km' : 'mi';
  const raw = Array.isArray(distance) ? distance[0] : distance;
  const text = raw === undefined || raw === null ? '' : String(raw).trim();
  const value = text === '' ? DEFAULT_DISTANCE : Number(text);
  if (!Number.isFinite(value) || value <= 0) {
    return { error: { code: 'distance_invalid', message: DISTANCE_MESSAGE } };
  }
  return { meters: value * METERS[u], distance: value, unit: u };
}
