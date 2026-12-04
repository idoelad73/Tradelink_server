import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';
import { geocodeAddress, geocodeZip } from '../../utils/geocode.js';
import { createTradePro, asTrade } from '../helpers/factories.js';

// Where a trade pro is on the map is set by TRADE_LOCATION_SOURCE:
//   live    (default, production) — live GPS when sharing is on; pros drive between jobs
//   address (testing)             — always the registered address; GPS kept as "last seen"
// (tests/setup.js mocks utils/geocode.js.)

const NY       = { lat: 40.7411, lng: -73.9897 };   // 175 Fifth Ave
const ZIP_10010 = { lat: 40.7390, lng: -73.9826 };   // ZIP area centre, ~0.4 mi away
const HARLEM   = { lat: 40.8022, lng: -73.9454 };    // a wrong "Fifth Avenue" match, ~4.8 mi away
const ISRAEL   = { lat: 32.1716, lng: 34.9018 };

const register = (extra = {}) => {
  const email = `t${Date.now()}${Math.random().toString(36).slice(2)}@test.local`;
  let req = request(app).post('/api/auth/register/trade')
    .field('fullName', 'Wallet Test').field('email', email).field('password', 'Abcdefg!')
    .field('phone', '5550200').field('address', '175 Fifth Avenue').field('city', 'New York')
    .field('state', 'NY').field('zip', '10010').field('professionality', 'Painter').field('hourlyRate', '50').field('employmentType', 'self_employed').field('termsVersion', '2026-10-18');
  for (const [k, v] of Object.entries(extra)) req = req.field(k, v);
  return req.then((res) => ({ res, email }));
};
const coords = async (q) => (await TradePro.findOne(q).lean()).location.coordinates;
const withGps = (p) => ({ locationConsent: 'true', latitude: String(p.lat), longitude: String(p.lng) });

let saved;
beforeEach(() => {
  saved = process.env.TRADE_LOCATION_SOURCE;
  vi.mocked(geocodeZip).mockResolvedValue(ZIP_10010);
});
afterEach(() => {
  if (saved === undefined) delete process.env.TRADE_LOCATION_SOURCE;
  else process.env.TRADE_LOCATION_SOURCE = saved;
});

describe('live mode (default — production)', () => {
  beforeEach(() => { delete process.env.TRADE_LOCATION_SOURCE; });

  it('registration uses the GPS the pro shared', async () => {
    const { email } = await register(withGps(ISRAEL));
    expect(await coords({ email })).toEqual([ISRAEL.lng, ISRAEL.lat]);
  });

  it('registration without location sharing uses the address', async () => {
    vi.mocked(geocodeAddress).mockResolvedValueOnce(NY);
    const { email } = await register();
    expect(await coords({ email })).toEqual([NY.lng, NY.lat]);
  });

  it('live GPS updates move the pro on the map (they drive between jobs)', async () => {
    const pro = await createTradePro({ locationConsent: true, location: { type: 'Point', coordinates: [NY.lng, NY.lat] } });
    await request(app).patch('/api/trade/location').set(asTrade(pro)).send({ lat: 40.65, lng: -73.95 }).expect(200);
    const doc = await TradePro.findById(pro._id).lean();
    expect(doc.location.coordinates).toEqual([-73.95, 40.65]);
    expect(doc.lastSeenLocation).toMatchObject({ lat: 40.65, lng: -73.95 });
  });

  it('an address change does not override live GPS while sharing is on', async () => {
    const pro = await createTradePro({ locationConsent: true, location: { type: 'Point', coordinates: [-73.95, 40.65] } });
    vi.mocked(geocodeAddress).mockClear();
    await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ address: '175 Fifth Avenue' }).expect(200);
    expect(vi.mocked(geocodeAddress)).not.toHaveBeenCalled();
    expect(await coords({ _id: pro._id })).toEqual([-73.95, 40.65]);
  });

  it('an address change moves a pro who does not share location', async () => {
    const pro = await createTradePro({ locationConsent: false, location: { type: 'Point', coordinates: [ISRAEL.lng, ISRAEL.lat] } });
    vi.mocked(geocodeAddress).mockResolvedValueOnce(NY);
    await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ address: '175 Fifth Avenue' }).expect(200);
    expect(await coords({ _id: pro._id })).toEqual([NY.lng, NY.lat]);
  });
});

describe('address mode (testing)', () => {
  beforeEach(() => { process.env.TRADE_LOCATION_SOURCE = 'address'; });

  it('registration uses the address even when the browser sends GPS from abroad', async () => {
    vi.mocked(geocodeAddress).mockResolvedValueOnce(NY);
    const { res, email } = await register(withGps(ISRAEL));
    expect(res.status).toBe(201);
    expect(await coords({ email })).toEqual([NY.lng, NY.lat]);
  });

  it('tries the ZIP code when the street address cannot be found', async () => {
    vi.mocked(geocodeAddress).mockResolvedValueOnce(null);
    const { email } = await register(withGps(ISRAEL));
    expect(await coords({ email })).toEqual([ZIP_10010.lng, ZIP_10010.lat]);   // ZIP, not the GPS
  });

  it('uses the ZIP area when the street match is far from it (wrong same-named street)', async () => {
    vi.mocked(geocodeAddress).mockResolvedValueOnce(HARLEM);
    const { email } = await register();
    expect(await coords({ email })).toEqual([ZIP_10010.lng, ZIP_10010.lat]);
  });

  it('keeps the exact street position when it lies inside the ZIP area', async () => {
    vi.mocked(geocodeAddress).mockResolvedValueOnce(NY);
    const { email } = await register();
    expect(await coords({ email })).toEqual([NY.lng, NY.lat]);
  });

  it('falls back to GPS only when neither address nor ZIP can be found', async () => {
    vi.mocked(geocodeAddress).mockResolvedValueOnce(null);
    vi.mocked(geocodeZip).mockResolvedValue(null);
    const { email } = await register(withGps({ lat: 40.70, lng: -74.01 }));
    expect(await coords({ email })).toEqual([-74.01, 40.70]);
  });

  it('live GPS updates are kept as "last seen" only — the pro stays at their address', async () => {
    const pro = await createTradePro({ locationConsent: true, location: { type: 'Point', coordinates: [NY.lng, NY.lat] } });
    await request(app).patch('/api/trade/location').set(asTrade(pro)).send(ISRAEL).expect(200);
    const doc = await TradePro.findById(pro._id).lean();
    expect(doc.location.coordinates).toEqual([NY.lng, NY.lat]);
    expect(doc.lastSeenLocation).toMatchObject({ lat: ISRAEL.lat, lng: ISRAEL.lng });
  });

  it('changing the address in Trade Info moves the pro to the new address', async () => {
    const pro = await createTradePro({ locationConsent: true, address: '1 Old St', city: 'New York', state: 'NY', zip: '10001', location: { type: 'Point', coordinates: [ISRAEL.lng, ISRAEL.lat] } });
    vi.mocked(geocodeAddress).mockResolvedValueOnce(NY);
    const res = await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ address: '175 Fifth Avenue' });
    expect(res.status).toBe(200);
    expect(vi.mocked(geocodeAddress)).toHaveBeenLastCalledWith('175 Fifth Avenue, New York, NY, 10001');
    expect(res.body.trade.location.coordinates).toEqual([NY.lng, NY.lat]);
  });
});

describe('both modes', () => {
  it('rejects a GPS update that is not numbers', async () => {
    const pro = await createTradePro();
    const res = await request(app).patch('/api/trade/location').set(asTrade(pro)).send({ lat: 'x', lng: 'y' });
    expect(res.status).toBe(400);
  });

  // W11 — a position that is not on Earth used to reach the database, fail in
  // the map index and come back as a 500 (after "last seen" was already saved).
  it.each([
    ['latitude too high',        { lat: 9999,  lng: -73.95 }],
    ['latitude too low',         { lat: -90.1, lng: -73.95 }],
    ['longitude too high',       { lat: 40.65, lng: 180.5 }],
    ['longitude too low',        { lat: 40.65, lng: -9999 }],
    ['text that starts with a number', { lat: '40abc', lng: '-73.95' }],
    ['an empty text',            { lat: '',    lng: '' }],
    ['a list',                   { lat: [40.65], lng: [-73.95] }],
    ['true / false',             { lat: true,  lng: false }],
    ['nothing (null)',           { lat: null,  lng: null }],
    ['infinity as text',         { lat: 'Infinity', lng: '0' }],
  ])('rejects a GPS update with %s — 400, nothing saved', async (_name, body) => {
    const pro = await createTradePro({ locationConsent: true, location: { type: 'Point', coordinates: [NY.lng, NY.lat] } });

    const res = await request(app).patch('/api/trade/location').set(asTrade(pro)).send(body);

    expect(res.status).toBe(400);
    const doc = await TradePro.findById(pro._id).lean();
    expect(doc.location.coordinates).toEqual([NY.lng, NY.lat]);
    expect(doc.lastSeenLocation?.lat ?? null).toBeNull();
  });

  it.each([
    ['numbers',            { lat: 40.65,   lng: -73.95 }],
    ['numbers as text',    { lat: '40.65', lng: '-73.95' }],
    ['the edges of the map', { lat: -90,   lng: 180 }],
    ['zero, zero',         { lat: 0,       lng: 0 }],
  ])('accepts a GPS update with %s', async (_name, body) => {
    const pro = await createTradePro({ locationConsent: true });
    const res = await request(app).patch('/api/trade/location').set(asTrade(pro)).send(body);
    expect(res.status).toBe(200);
    expect((await TradePro.findById(pro._id).lean()).lastSeenLocation).toMatchObject({ lat: Number(body.lat), lng: Number(body.lng) });
  });

  it('saving Trade Info without an address change does not re-geocode', async () => {
    // (a pro who HAS a map position — one without is looked up again on every
    // save, see locationFixes.test.js)
    const pro = await createTradePro({ location: { type: 'Point', coordinates: [NY.lng, NY.lat] } });
    vi.mocked(geocodeAddress).mockClear();
    await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ hourlyRate: 60 });
    expect(vi.mocked(geocodeAddress)).not.toHaveBeenCalled();
  });
});
