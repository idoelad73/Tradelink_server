/**
 * Geocode a plain-text address using Nominatim (OpenStreetMap, no API key).
 * Tries progressively broader sub-queries (city, country) if the full address
 * fails — handles typos and informal formats gracefully.
 * Returns { lat, lng } or null if nothing resolves.
 */

async function tryQuery(query) {
  try {
    const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(query)}&format=json&limit=1`;
    const res  = await fetch(url, {
      headers: { 'User-Agent': 'TradeLink/1.0 contact@tradelink.app' },
    });
    const data = await res.json();
    if (Array.isArray(data) && data.length) {
      return { lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon) };
    }
  } catch { /* network error — fall through */ }
  return null;
}

export async function geocodeAddress(address) {
  // Split "1 hsahlom st, tel aviv, israel" → ["1 hsahlom st", "tel aviv", "israel"]
  const parts = address.split(',').map((s) => s.trim()).filter(Boolean);

  // Build attempts from most-specific to least-specific
  const attempts = [];
  for (let i = 0; i < parts.length; i++) {
    attempts.push(parts.slice(i).join(', '));
  }

  // Deduplicate and try each in order
  for (const query of [...new Set(attempts)]) {
    const result = await tryQuery(query);
    if (result) return result;
  }
  return null;
}

/**
 * Geocode a US ZIP code (optionally with a city) — used for project locations,
 * which are entered as ZIP + optional city instead of a street address.
 * Uses Nominatim's structured search restricted to the US, so a ZIP like
 * "11201" can't resolve to a postcode in another country. If the city doesn't
 * match the ZIP, retries with the ZIP alone. Returns { lat, lng } or null.
 */
async function tryStructured(params) {
  try {
    const qs  = new URLSearchParams({ ...params, countrycodes: 'us', format: 'json', limit: '1' });
    const res = await fetch(`https://nominatim.openstreetmap.org/search?${qs}`, {
      headers: { 'User-Agent': 'TradeLink/1.0 contact@tradelink.app' },
    });
    const data = await res.json();
    if (Array.isArray(data) && data.length) {
      return { lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon) };
    }
  } catch { /* network error — fall through */ }
  return null;
}

export async function geocodeZip(zip, city = '') {
  const postalcode = String(zip).slice(0, 5);   // ZIP+4 → 5-digit ZIP
  if (city) {
    const withCity = await tryStructured({ postalcode, city });
    if (withCity) return withCity;
  }
  return tryStructured({ postalcode });
}
