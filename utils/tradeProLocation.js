import mongoose from 'mongoose';
import TradePro from '../models/TradePro.js';
import { geocodeAddress, geocodeZip } from './geocode.js';

/**
 * Where a trade pro is on the map for search ("pros near this project",
 * "jobs near me") — set by TRADE_LOCATION_SOURCE:
 *
 *   live    (default — production) pros move around by car, so with location
 *           sharing on, the browser's live GPS sets their position. Without
 *           sharing (or before the first GPS fix) it's their registered address.
 *   address (testing) always the registered address; GPS is only recorded as
 *           "last seen". Lets testers outside the US keep pros on the map.
 */
export const locationSource = () =>
  (process.env.TRADE_LOCATION_SOURCE ?? 'live').trim().toLowerCase() === 'address' ? 'address' : 'live';
export const usesLiveGps = () => locationSource() === 'live';

// Street matches further than this from the ZIP's own area are treated as wrong
// (OpenStreetMap sometimes picks a same-named street miles away).
const MAX_STREET_FROM_ZIP_MI = 2;

function milesBetween(a, b) {
  const R = 3958.8, rad = (d) => (d * Math.PI) / 180;
  const la1 = +a.lat, la2 = +b.lat, dLat = rad(la2 - la1), dLng = rad(+b.lng - +a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(la1)) * Math.cos(rad(la2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * Geocodes the pro's registered address → { lat, lng } | null.
 * With a ZIP, the street result is checked against the ZIP's area; if it's
 * further than 2 miles away the ZIP position is used instead. No street match
 * → the ZIP (+ city).
 */
export async function locateByAddress({ address, city, state, zip } = {}) {
  const full = [address, city, state, zip].filter(Boolean).join(', ');
  const street = full ? await geocodeAddress(full).catch(() => null) : null;
  const zipGeo = zip ? await geocodeZip(zip, city).catch(() => null) : null;
  if (street && zipGeo && milesBetween(street, zipGeo) > MAX_STREET_FROM_ZIP_MI) return zipGeo;
  return street ?? zipGeo ?? null;
}

/**
 * Writes the search position. Raw collection update so the coordinates are
 * stored as BSON Double (Mongoose casting would store Int32 for whole numbers).
 */
export async function saveTradeProLocation(tradeProId, { lat, lng }) {
  const { Double } = mongoose.mongo;
  await TradePro.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(String(tradeProId)) },
    { $set: {
      'location.type':        'Point',
      'location.coordinates': [new Double(parseFloat(lng)), new Double(parseFloat(lat))],
    } },
  );
}

/**
 * True while a pro has no map position: sign-up stores the placeholder [0,0]
 * when the address lookup fails. Such a pro is invisible in contractor search
 * and can't use find-jobs.
 */
export function hasNoPosition(pro) {
  const [lng, lat] = pro?.location?.coordinates ?? [];
  return !Number.isFinite(lng) || !Number.isFinite(lat) || (lng === 0 && lat === 0);
}

/**
 * The lookup that failed at sign-up was never tried again — one network hiccup
 * left the pro off the map for good. Called at login, on a Trade Info save and
 * by find-jobs. → { lat, lng } | null (null = still not found). Never throws.
 */
export async function retryMissingPosition(tradeProId) {
  try {
    return await relocateTradePro(tradeProId);
  } catch (err) {
    console.error(`[location] retry for trade pro ${tradeProId} failed: ${err.message}`);
    return null;
  }
}

/** Re-geocodes the pro's stored address and saves it. → { lat, lng } | null */
export async function relocateTradePro(tradeProId) {
  const pro = await TradePro.findById(tradeProId).select('address city state zip').lean();
  if (!pro) return null;
  const geo = await locateByAddress(pro);
  if (geo) await saveTradeProLocation(tradeProId, geo);
  return geo;
}
