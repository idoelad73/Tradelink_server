// A trade pro's weekly working hours (PATCH /trade/working-hours).
//
// The whole week used to be replaced by whatever was sent: an empty value (or
// one day only) wiped the other days. Now only the days that were sent are
// changed, and what is sent is checked first.

export const WEEK_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;   // "08:00" … "23:59"
const bad = (message) => ({ error: { code: 'working_hours_invalid', message } });

/**
 * → { set: { 'workingHours.monday.active': true, … } } for a $set update,
 *   or { error: { code, message } }.
 */
export function cleanWorkingHours(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return bad('Working hours are missing.');
  }
  const set = {};
  for (const day of WEEK_DAYS) {
    const d = value[day];
    if (d === undefined) continue;
    if (!d || typeof d !== 'object' || Array.isArray(d)) return bad(`Working hours for ${day} are not valid.`);

    if (d.active !== undefined) {
      if (typeof d.active !== 'boolean') return bad(`Working hours for ${day} are not valid.`);
      set[`workingHours.${day}.active`] = d.active;
    }
    for (const key of ['start', 'end']) {
      if (d[key] === undefined) continue;
      if (typeof d[key] !== 'string' || !TIME.test(d[key])) {
        return bad(`The ${key} time for ${day} must look like 08:00.`);
      }
      set[`workingHours.${day}.${key}`] = d[key];
    }
  }
  if (!Object.keys(set).length) return bad('Working hours are missing.');
  return { set };
}
