import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';
import { geocodeAddress, geocodeZip } from '../../utils/geocode.js';
import { createContractor, createTradePro, createSite, asTrade, TEST_PASSWORD } from '../helpers/factories.js';

/**
 * N18 — "sharing off" means "my registered address":
 *   • a GPS position is only saved for a pro whose SAVED setting is "sharing on"
 *     (the Trade Info switch used to send it before Save — Cancel left the pro
 *     moved, and their position stored, while sharing was "off");
 *   • switching sharing off puts the pro back at their address (they used to
 *     stay at the last GPS point).
 *
 * N20 — a failed address lookup at sign-up is no longer silent or final: the
 * answer says so, and login / Trade Info / find-jobs look the address up again.
 * (tests/setup.js mocks utils/geocode.js.)
 */

const HOME = { lat: 40.7411, lng: -73.9897 };   // the registered address
const AWAY = { lat: 40.65,   lng: -73.95 };     // somewhere the pro drove to
const at   = (p) => ({ type: 'Point', coordinates: [p.lng, p.lat] });
const doc  = (pro) => TradePro.findById(pro._id).lean();
const sendGps = (pro, p = AWAY) => request(app).patch('/api/trade/location').set(asTrade(pro)).send(p);
const saveInfo = (pro, body) => request(app).patch('/api/trade/me').set(asTrade(pro)).send(body);

const register = (extra = {}) => {
  const email = `t${Date.now()}${Math.random().toString(36).slice(2)}@test.local`;
  let req = request(app).post('/api/auth/register/trade')
    .field('fullName', 'Loc Test').field('email', email).field('password', 'Abcdefg!')
    .field('phone', '5550200').field('address', '175 Fifth Avenue').field('city', 'New York')
    .field('state', 'NY').field('zip', '10010').field('professionality', 'Painter').field('hourlyRate', '50').field('employmentType', 'self_employed').field('termsVersion', '2026-10-18');
  for (const [k, v] of Object.entries(extra)) req = req.field(k, v);
  return req.then((res) => ({ res, email }));
};
const login = (email, password) => request(app).post('/api/auth/login/trade').send({ email, password });

const notFound = () => {
  vi.mocked(geocodeAddress).mockResolvedValue(null);
  vi.mocked(geocodeZip).mockResolvedValue(null);
};
const found = (p = HOME) => {
  vi.mocked(geocodeAddress).mockResolvedValue(p);
  vi.mocked(geocodeZip).mockResolvedValue(p);
};

let savedMode;
beforeEach(() => { savedMode = process.env.TRADE_LOCATION_SOURCE; delete process.env.TRADE_LOCATION_SOURCE; found(); });
afterEach(() => {
  if (savedMode === undefined) delete process.env.TRADE_LOCATION_SOURCE;
  else process.env.TRADE_LOCATION_SOURCE = savedMode;
  // back to the defaults of tests/setup.js
  vi.mocked(geocodeAddress).mockReset().mockResolvedValue({ lat: '40.7128', lng: '-74.0060' });
  vi.mocked(geocodeZip).mockReset().mockResolvedValue({ lat: '40.6943', lng: '-73.9917' });
});

describe('N18 — a GPS position is saved only with the pro\'s saved consent', () => {
  it('sharing off: the position is not stored and the pro does not move', async () => {
    const pro = await createTradePro({ locationConsent: false, location: at(HOME) });

    const res = await sendGps(pro);

    expect(res.status).toBe(200);
    expect(res.body.saved).toBe(false);
    const after = await doc(pro);
    expect(after.location.coordinates).toEqual([HOME.lng, HOME.lat]);
    expect(after.lastSeenLocation?.lat ?? null).toBeNull();
    expect(after.lastSeenLocation?.at ?? null).toBeNull();
  });

  it('sharing on: the position is stored and the pro moves (live mode)', async () => {
    const pro = await createTradePro({ locationConsent: true, location: at(HOME) });

    const res = await sendGps(pro);

    expect(res.body.saved).toBe(true);
    const after = await doc(pro);
    expect(after.location.coordinates).toEqual([AWAY.lng, AWAY.lat]);
    expect(after.lastSeenLocation).toMatchObject(AWAY);
  });

  it('the switch flipped in Trade Info but not saved (Cancel) changes nothing', async () => {
    const pro = await createTradePro({ locationConsent: false, location: at(HOME) });
    await sendGps(pro);                       // what the old screen sent on the flip
    const after = await doc(pro);
    expect(after.locationConsent).toBe(false);
    expect(after.location.coordinates).toEqual([HOME.lng, HOME.lat]);
  });
});

describe('N18 — switching sharing off returns the pro to their registered address', () => {
  it('live mode: off → the address position replaces the last GPS point', async () => {
    const pro = await createTradePro({ locationConsent: true, location: at(AWAY) });

    const res = await saveInfo(pro, { locationConsent: false });

    expect(res.status).toBe(200);
    expect(res.body.trade.locationConsent).toBe(false);
    expect(res.body.trade.location.coordinates).toEqual([HOME.lng, HOME.lat]);
    expect((await doc(pro)).location.coordinates).toEqual([HOME.lng, HOME.lat]);
  });

  it('the same when it arrives as form text ("false")', async () => {
    const pro = await createTradePro({ locationConsent: true, location: at(AWAY) });
    await saveInfo(pro, { locationConsent: 'false' });
    expect((await doc(pro)).location.coordinates).toEqual([HOME.lng, HOME.lat]);
  });

  it('saving with sharing still on does not move the pro', async () => {
    const pro = await createTradePro({ locationConsent: true, location: at(AWAY) });
    vi.mocked(geocodeAddress).mockClear();
    await saveInfo(pro, { locationConsent: true, hourlyRate: 60 });
    expect((await doc(pro)).location.coordinates).toEqual([AWAY.lng, AWAY.lat]);
    expect(vi.mocked(geocodeAddress)).not.toHaveBeenCalled();
  });

  it('address mode (testing): nothing to undo, nothing looked up', async () => {
    process.env.TRADE_LOCATION_SOURCE = 'address';
    const pro = await createTradePro({ locationConsent: true, location: at(HOME) });
    vi.mocked(geocodeAddress).mockClear();
    await saveInfo(pro, { locationConsent: false });
    expect(vi.mocked(geocodeAddress)).not.toHaveBeenCalled();
    expect((await doc(pro)).location.coordinates).toEqual([HOME.lng, HOME.lat]);
  });
});

describe('N20 — a failed address lookup is reported and tried again', () => {
  it('sign-up says so when the address could not be found', async () => {
    notFound();
    const { res, email } = await register();

    expect(res.status).toBe(201);
    expect(res.body.locationMissing).toBe(true);
    expect((await TradePro.findOne({ email }).lean()).location.coordinates).toEqual([0, 0]);
  });

  it('sign-up with a found address carries no warning', async () => {
    const { res } = await register();
    expect(res.status).toBe(201);
    expect(res.body.locationMissing).toBeUndefined();
  });

  it('the next login looks the address up again and puts the pro on the map', async () => {
    notFound();
    const { email } = await register();
    found();

    const res = await login(email, 'Abcdefg!');

    expect(res.status).toBe(200);
    expect(res.body.locationMissing).toBeUndefined();
    expect((await TradePro.findOne({ email }).lean()).location.coordinates).toEqual([HOME.lng, HOME.lat]);
  });

  it('a login while the address still cannot be found says so — and still logs in', async () => {
    notFound();
    const { email } = await register();

    const res = await login(email, 'Abcdefg!');

    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
    expect(res.body.locationMissing).toBe(true);
  });

  it('a lookup that throws does not break the login', async () => {
    const pro = await createTradePro();           // no position
    vi.mocked(geocodeAddress).mockRejectedValue(new Error('network down'));
    vi.mocked(geocodeZip).mockRejectedValue(new Error('network down'));
    const res = await login(pro.email, TEST_PASSWORD);
    expect(res.status).toBe(200);
    expect(res.body.locationMissing).toBe(true);
  });

  it('a pro who has a position is not looked up at login', async () => {
    const pro = await createTradePro({ location: at(HOME) });
    vi.mocked(geocodeAddress).mockClear();
    const res = await login(pro.email, TEST_PASSWORD);
    expect(res.status).toBe(200);
    expect(vi.mocked(geocodeAddress)).not.toHaveBeenCalled();
  });

  it('find-jobs tries again before answering "no location"', async () => {
    const c    = await createContractor();
    const pro  = await createTradePro({ professionality: 'Painter' });          // no position
    const site = await createSite(c, {
      location: at(HOME),
      tradesNeeded: [{ name: 'Painter', assigned: false, workers_no: 1, budgetType: 'hours', totalHours: 4, requiredDate: null }],
    });

    const res = await request(app).get('/api/trade/find-jobs?distance=25&unit=mi').set(asTrade(pro));

    expect(res.status).toBe(200);
    expect(res.body.results.map((r) => String(r._id))).toContain(String(site._id));
    expect((await doc(pro)).location.coordinates).toEqual([HOME.lng, HOME.lat]);
  });

  it('find-jobs still answers "no location" when the address cannot be found', async () => {
    notFound();
    const pro = await createTradePro({ professionality: 'Painter' });
    const res = await request(app).get('/api/trade/find-jobs?distance=25&unit=mi').set(asTrade(pro));
    expect(res.status).toBe(422);
    expect(res.body.message).toBe('no_location');
  });

  it('saving Trade Info tries again too', async () => {
    const pro = await createTradePro();           // no position
    const res = await saveInfo(pro, { hourlyRate: 55 });
    expect(res.status).toBe(200);
    expect(res.body.trade.location.coordinates).toEqual([HOME.lng, HOME.lat]);
  });
});
