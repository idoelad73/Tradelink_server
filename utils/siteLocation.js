import { geocodeAddress, geocodeZip } from './geocode.js';

// US ZIP: 12345 or 12345-6789
export const ZIP_RE = /^\d{5}(-\d{4})?$/;

const US_STATES = new Set([
  'AL','AK','AZ','AR','CA','CO','CT','DE','DC','FL','GA','HI','ID','IL','IN','IA','KS','KY','LA','ME','MD',
  'MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY','NC','ND','OH','OK','OR','PA','RI','SC','SD',
  'TN','TX','UT','VT','VA','WA','WV','WI','WY',
  'ALABAMA','ALASKA','ARIZONA','ARKANSAS','CALIFORNIA','COLORADO','CONNECTICUT','DELAWARE','FLORIDA','GEORGIA',
  'HAWAII','IDAHO','ILLINOIS','INDIANA','IOWA','KANSAS','KENTUCKY','LOUISIANA','MAINE','MARYLAND','MASSACHUSETTS',
  'MICHIGAN','MINNESOTA','MISSISSIPPI','MISSOURI','MONTANA','NEBRASKA','NEVADA','NEW HAMPSHIRE','NEW JERSEY',
  'NEW MEXICO','NEW YORK','NORTH CAROLINA','NORTH DAKOTA','OHIO','OKLAHOMA','OREGON','PENNSYLVANIA','RHODE ISLAND',
  'SOUTH CAROLINA','SOUTH DAKOTA','TENNESSEE','TEXAS','UTAH','VERMONT','VIRGINIA','WASHINGTON','WEST VIRGINIA',
  'WISCONSIN','WYOMING','DISTRICT OF COLUMBIA',
]);

/**
 * Best-effort ZIP + city from a free-text US address, e.g.
 *   "1048 5th Avenue, New York, NY 10028"          → { zip: '10028', city: 'New York' }
 *   "350 5th Avenue, New York, New York, 10118"   → { zip: '10118', city: 'New York' }
 *   "182 Bennett Avenue, New York, NY 10040, USA" → { zip: '10040', city: 'New York' }
 * Returns { zip: '', city: '' } for what it can't read.
 */
export function parseUsAddress(address = '') {
  const parts = String(address).split(',').map((p) => p.trim()).filter(Boolean)
    .filter((p) => !/^(USA|US|United States( of America)?)$/i.test(p));

  let zip = '';
  let zipIdx = -1;
  for (let i = parts.length - 1; i >= 0; i--) {
    const m = parts[i].match(/\b(\d{5}(?:-\d{4})?)\b/);
    if (m) { zip = m[1]; zipIdx = i; break; }
  }
  if (zipIdx === -1) return { zip: '', city: '' };

  // "NY 10028" / "New York 10018" → state and zip in the same part; city is the part before.
  // "10118" alone → the part before may be a state ("New York"), skip it.
  const withoutZip = parts[zipIdx].replace(zip, '').trim().toUpperCase();
  let i = zipIdx - 1;
  if (!withoutZip && i >= 0 && US_STATES.has(parts[i].toUpperCase())) i--;
  const city = i >= 1 ? parts[i] : '';   // index 0 is the street line
  return { zip, city };
}

/**
 * What trade pros see instead of a project's name/address before booking:
 * "New York · 10028". Falls back to whatever is known.
 */
export function siteLocationLabel(site) {
  let { zip, city } = site ?? {};
  if (!zip && !city) ({ zip, city } = parseUsAddress(site?.address));
  if (city && zip) return `${city} · ${zip}`;
  return zip || city || (site?.type === 'commercial' ? 'Commercial project' : 'Residential project');
}

/**
 * Resolves a project's location from the request body.
 *
 * The contractor enters a street address (kept private — never shown to trade
 * pros before booking), a ZIP (required) and an optional city. The street
 * address is geocoded for an exact radius search; if it can't be found, the
 * ZIP is used instead. A request without `zip` still works when the ZIP can be
 * read from `address` (admin dashboard, older clients).
 *
 * Returns { fields, error } — fields: { address, zip, city, location }.
 */
export async function resolveSiteLocation({ zip, city, address }, { required }) {
  const addr    = typeof address === 'string' ? address.trim() : '';
  let   zipStr  = typeof zip  === 'string' ? zip.trim()  : (zip != null ? String(zip) : '');
  let   cityStr = typeof city === 'string' ? city.trim() : '';
  const touched = Boolean(addr || zipStr || cityStr);

  if (!touched) return required ? { error: 'Project address and ZIP code are required.' } : { fields: null };

  if (!zipStr && addr) ({ zip: zipStr, city: cityStr } = { ...parseUsAddress(addr), ...(cityStr ? { city: cityStr } : {}) });
  if (required && !addr)       return { error: 'Project address is required.' };
  // A ZIP is mandatory for new projects; an update that only changes the street
  // address (admin edit, older client) keeps the project's current ZIP/city.
  if (!zipStr && required)     return { error: 'ZIP code is required.' };
  if (zipStr && !ZIP_RE.test(zipStr)) return { error: 'Please enter a valid 5-digit US ZIP code.' };
  if (cityStr.length > 100)    return { error: 'City name is too long.' };

  // Exact point from the street address; ZIP centre as the fallback
  const coords = (addr && await geocodeAddress(addr)) || (zipStr ? await geocodeZip(zipStr, cityStr) : null);

  const fields = { location: toPoint(coords) };
  if (zipStr) { fields.zip = zipStr; fields.city = cityStr; }
  if (addr)   fields.address = addr;
  return { fields };
}

function toPoint(coords) {
  return {
    type: 'Point',
    coordinates: coords ? [parseFloat(coords.lng), parseFloat(coords.lat)] : [0.0, 0.0],
  };
}
