import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';
import Message  from '../../models/Message.js';
import { locateAddress } from '../../utils/geocode.js';
import {
  createContractor, createTradePro, createSite, createAdmin, asContractor, asTrade,
} from '../helpers/factories.js';

/**
 * QA of 2026-12-20 (several trades per trade pro) — Low findings, part 1.
 *
 *  T16  a request for a trade the pro does not offer was accepted, and could never be approved
 *  T18  an account whose stored trade name fails today's name rule could not save any field
 *  T19  find-trades?trade=$ answered 500
 *  T20  free search: an outage of the location service was reported as a bad address,
 *       and a street that was not found silently searched from the city centre
 *  T22  an older app (no trade named) could log only one of two jobs of a day
 *  T24  messages without a trade were shown as the pro's main trade; the pro's
 *       Messages showed the other trade's booking step
 *
 * (T25–T32: multiTradeFixT25toT32.test.js. T17, T21, T23 and T30 also have client tests.)
 */

const DAY     = '2099-12-04';
const PAINTER = { name: 'Painter',     hourlyRate: 80 };
const SPARKY  = { name: 'Electrician', hourlyRate: 20 };
const twoTrades = (extra = {}) => createTradePro({ trades: [PAINTER, SPARKY], ...extra });

const booking = (c, pro, tradeName, extra = {}) => Message.create({
  tradePro: pro._id, contractor: c._id, site: null, type: 'worker_offer', status: 'approved', senderType: 'trade',
  ...(tradeName && { tradeName }), requestedDate: DAY, workersOffered: 1, totalHours: 1, ...extra,
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T16 — a pro is only asked for a trade they offer', () => {
  const ask = (c, pro, tradeName, body = {}) => request(app)
    .post(`/api/contractor/trade-pros/${pro._id}/ask-availability`).set(asContractor(c))
    .send({ date: DAY, siteName: 'Acme', tradeName, workersOffered: 1, totalHours: 4, ...body });

  it('Quick Search: a trade the pro does not offer is refused, nothing is saved', async () => {
    const c   = await createContractor();
    const pro = await createTradePro({ trades: [PAINTER] });
    const res = await ask(c, pro, 'Electrician');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'trade_not_offered', tradeName: 'Electrician' });
    expect(res.body.message).toContain(pro.fullName);
    expect(await Message.countDocuments({ tradePro: pro._id })).toBe(0);
  });

  it('project request: the same', async () => {
    const c    = await createContractor();
    const pro  = await createTradePro({ trades: [PAINTER] });
    const site = await createSite(c, { tradesNeeded: [{ name: 'Electrician', budgetType: 'hours', totalHours: 4 }] });
    const res  = await ask(c, pro, 'Electrician', { siteId: site._id });
    expect([res.status, res.body.code]).toEqual([409, 'trade_not_offered']);
    expect(await Message.countDocuments({ tradePro: pro._id })).toBe(0);
  });

  it('a trade the pro offers is asked as before (whatever its letter case)', async () => {
    const c   = await createContractor();
    const pro = await twoTrades();
    expect((await ask(c, pro, 'electrician')).status).toBe(200);
    expect((await Message.findOne({ tradePro: pro._id }).lean()).tradeName).toBe('Electrician');
  });

  it('an old request for a trade the pro took off: approving explains it — not "set your hourly rate"', async () => {
    const c   = await createContractor();
    const pro = await createTradePro({ trades: [PAINTER] });
    const msg = await Message.create({
      tradePro: pro._id, contractor: c._id, site: null, type: 'availability', status: 'pending', senderType: 'contractor',
      tradeName: 'Electrician', requestedDate: DAY, workersOffered: 1, totalHours: 4,
    });
    const res = await request(app).patch(`/api/trade/messages/${msg._id}/approve`).set(asTrade(pro)).send({ workersOffered: 1 });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'trade_not_offered', tradeName: 'Electrician' });
    expect(res.body.message).toMatch(/not in your trades/);
    expect((await Message.findById(msg._id).lean()).status).toBe('pending');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("T18 — a stored trade name that fails today's name rule does not lock the account", () => {
  const OLD_NAME = 'HVAC #1';        // '#' is not allowed in a trade name today
  async function oldAccount() {
    const pro = await createTradePro({ trades: [PAINTER] });
    await TradePro.collection.updateOne({ _id: pro._id }, { $set: { trades: [{ name: OLD_NAME, hourlyRate: 50 }] } });
    return pro;
  }
  const tradesOf = async (pro) => (await TradePro.findById(pro._id).lean()).trades.map((t) => [t.name, t.hourlyRate]);

  it('the list sent back unchanged is accepted, and the other fields are saved', async () => {
    const pro = await oldAccount();
    const res = await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ phone: '5551234', trades: [{ name: OLD_NAME, hourlyRate: 50 }] });
    expect(res.status).toBe(200);
    expect((await TradePro.findById(pro._id).lean()).phone).toBe('5551234');
    expect(await tradesOf(pro)).toEqual([[OLD_NAME, 50]]);
  });

  it('its rate can be changed, and a trade can be added next to it', async () => {
    const pro = await oldAccount();
    const res = await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ trades: [{ name: OLD_NAME, hourlyRate: 60 }, PAINTER] });
    expect(res.status).toBe(200);
    expect(await tradesOf(pro)).toEqual([[OLD_NAME, 60], ['Painter', 80]]);
  });

  it('a NEW name that fails the rule is still refused', async () => {
    const pro = await oldAccount();
    const res = await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ trades: [{ name: OLD_NAME, hourlyRate: 50 }, { name: 'Bad #2', hourlyRate: 40 }] });
    expect([res.status, res.body.code]).toEqual([400, 'trade_name_invalid']);
    expect(await tradesOf(pro)).toEqual([[OLD_NAME, 50]]);
  });

  it('…and so is another account sending that name', async () => {
    const other = await createTradePro({ trades: [PAINTER] });
    const res = await request(app).patch('/api/trade/me').set(asTrade(other)).send({ trades: [{ name: OLD_NAME, hourlyRate: 50 }] });
    expect([res.status, res.body.code]).toEqual([400, 'trade_name_invalid']);
  });

  it('admin: the same', async () => {
    const pro   = await oldAccount();
    const admin = await createAdmin();
    const edit  = (body) => request(app).patch(`/api/admin/tradepros/${pro._id}`).set(asContractor(admin)).send(body);
    expect((await edit({ fullName: 'New Name', trades: [{ name: OLD_NAME, hourlyRate: 50 }] })).status).toBe(200);
    expect((await TradePro.findById(pro._id).lean()).fullName).toBe('New Name');
    expect((await edit({ trades: [{ name: 'Bad #2', hourlyRate: 40 }] })).body.code).toBe('trade_name_invalid');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T19 + T20 — the trade search', () => {
  const freeSearch = (c, query = {}) => request(app).get('/api/contractor/find-trades')
    .query({ trade: 'Painter', unit: 'mi', distance: 25, ...query }).set(asContractor(c));

  it.each(['$', '$hourlyRate', '$$ROOT', '.*', '('])('T19: trade=%s is refused with 400, not a server error', async (trade) => {
    const c   = await createContractor();
    const res = await freeSearch(c, { trade });
    expect([res.status, res.body.code]).toEqual([400, 'trade_invalid']);
  });

  it('T19: the same on a project search', async () => {
    const c    = await createContractor();
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter' }], location: { type: 'Point', coordinates: [-74.0, 40.72] } });
    const res  = await request(app).get(`/api/contractor/sites/${site._id}/find-trades`).query({ trade: '$', distance: 25 }).set(asContractor(c));
    expect([res.status, res.body.code]).toEqual([400, 'trade_invalid']);
  });

  it('T19: a real trade name still searches (surrounding spaces do not matter)', async () => {
    const c    = await createContractor();
    const near = await createTradePro({ trades: [PAINTER], location: { type: 'Point', coordinates: [-74.0, 40.72] } });
    const res  = await freeSearch(c, { trade: '  Painter ' });
    expect(res.status).toBe(200);
    expect(res.body.results.map((p) => String(p._id))).toEqual([String(near._id)]);
  });

  it('T20: the location service does not answer → 503 "try again", not "check your address"', async () => {
    const c = await createContractor();
    vi.mocked(locateAddress).mockResolvedValueOnce({ coords: null, approximate: false, unavailable: true });
    const res = await freeSearch(c);
    expect([res.status, res.body.code]).toEqual([503, 'location_unavailable']);
    expect(res.body.message).not.toMatch(/your address/i);
  });

  it('T20: the address is not found → 422 with its own code', async () => {
    const c = await createContractor();
    vi.mocked(locateAddress).mockResolvedValueOnce({ coords: null, approximate: false, unavailable: false });
    const res = await freeSearch(c);
    expect([res.status, res.body.code]).toEqual([422, 'address_not_found']);
  });

  it('T20: the street is not found and the city is used → the answer says the location is approximate', async () => {
    const c = await createContractor();
    vi.mocked(locateAddress).mockResolvedValueOnce({ coords: { lat: '40.7128', lng: '-74.0060' }, approximate: true, unavailable: false });
    const res = await freeSearch(c);
    expect(res.status).toBe(200);
    expect(res.body.approximateLocation).toBe(true);
  });

  it('T20: an address that is found exactly carries no such mark', async () => {
    const res = await freeSearch(await createContractor());
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('approximateLocation');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T20 — locateAddress itself', () => {
  const answer = (rows, ok = true) => ({ ok, status: ok ? 200 : 503, json: async () => rows });
  async function locate(fetchImpl, address = '1 Nowhere St, Brooklyn, USA') {
    const real = await vi.importActual('../../utils/geocode.js');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(fetchImpl);
    try { return { result: await real.locateAddress(address), calls: fetchSpy.mock.calls.length }; }
    finally { fetchSpy.mockRestore(); }
  }

  it('the full address is found → exact', async () => {
    const { result, calls } = await locate(async () => answer([{ lat: '40.1', lon: '-73.9' }]));
    expect(result).toEqual({ coords: { lat: 40.1, lng: -73.9 }, approximate: false, unavailable: false });
    expect(calls).toBe(1);
  });

  it('only a broader part is found → approximate', async () => {
    let n = 0;
    const { result } = await locate(async () => answer(++n === 1 ? [] : [{ lat: '40.6', lon: '-73.9' }]));
    expect(result).toMatchObject({ coords: { lat: 40.6, lng: -73.9 }, approximate: true, unavailable: false });
  });

  it('nothing is found → no coordinates, and the service was reachable', async () => {
    const { result } = await locate(async () => answer([]));
    expect(result).toEqual({ coords: null, approximate: false, unavailable: false });
  });

  it('every request fails (network down, or the service answers an error) → unavailable', async () => {
    expect((await locate(async () => { throw new Error('ECONNRESET'); })).result).toEqual({ coords: null, approximate: false, unavailable: true });
    expect((await locate(async () => answer([], false))).result.unavailable).toBe(true);
  });

  it('an empty address is "not found", not an outage', async () => {
    expect((await locate(async () => answer([]), '')).result).toEqual({ coords: null, approximate: false, unavailable: false });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T22 — an older app that names no trade can log both jobs of a day', () => {
  const sendHours = (pro, body) => request(app).post('/api/trade/work-log').set(asTrade(pro))
    .send({ date: DAY, totalSeconds: 3600, workers_no: 1, ...body });
  const logged = async (pro) => (await Message.find({ tradePro: pro._id, type: 'payment', status: 'pending' }).sort({ createdAt: 1 }).lean())
    .map((m) => [m.tradeName, JSON.parse(m.text).hourly_rate]);

  it('the second send goes to the job that has no hours yet; a third is refused', async () => {
    const c   = await createContractor();
    const pro = await twoTrades();
    await booking(c, pro, 'Painter');
    await booking(c, pro, 'Electrician');

    expect((await sendHours(pro, { contractorId: c._id })).status).toBe(201);
    expect((await sendHours(pro, { contractorId: c._id })).status).toBe(201);
    const rows = await logged(pro);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([['Painter', 80], ['Electrician', 20]]));

    const third = await sendHours(pro, { contractorId: c._id });
    expect([third.status, third.body.code]).toEqual([409, 'hours_already_submitted']);
  });

  it('one job that day: nothing changes', async () => {
    const c   = await createContractor();
    const pro = await twoTrades();
    await booking(c, pro, 'Electrician');
    expect((await sendHours(pro, { contractorId: c._id })).status).toBe(201);
    expect(await logged(pro)).toEqual([['Electrician', 20]]);
    expect((await sendHours(pro, { contractorId: c._id })).status).toBe(409);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T24 — a message is shown with its own trade', () => {
  it('project Messages: a payment message without a trade is not labelled with the main trade', async () => {
    const c    = await createContractor();
    const pro  = await twoTrades();
    const site = await createSite(c);
    await Message.create({
      tradePro: pro._id, contractor: c._id, site: site._id, requestedDate: DAY, type: 'payment', status: 'approved', senderType: 'contractor',
      text: JSON.stringify({ actual_hours: 2, hourly_rate: 20, order_sum: 40 }),
    });
    await Message.create({
      tradePro: pro._id, contractor: c._id, site: site._id, requestedDate: DAY, type: 'payment', status: 'approved', senderType: 'contractor',
      tradeName: 'Electrician', text: JSON.stringify({ actual_hours: 2, hourly_rate: 20, order_sum: 40 }),
    });
    const res = await request(app).get(`/api/contractor/sites/${site._id}/messages`).set(asContractor(c));
    expect(res.status).toBe(200);
    const [tagged, untagged] = res.body.messages;                  // newest first
    expect(tagged).toMatchObject({ tradeName: 'Electrician', tradePro: { professionality: 'Electrician', hourlyRate: 20 } });
    expect(untagged.tradeName).toBeNull();
    expect(untagged.tradePro).toMatchObject({ professionality: 'Painter, Electrician', hourlyRate: 20 });
  });

  it('…a pro with one trade keeps it', async () => {
    const c    = await createContractor();
    const pro  = await createTradePro({ trades: [PAINTER] });
    const site = await createSite(c);
    await Message.create({ tradePro: pro._id, contractor: c._id, site: site._id, requestedDate: DAY, type: 'approval', status: 'approved', senderType: 'contractor' });
    const res = await request(app).get(`/api/contractor/sites/${site._id}/messages`).set(asContractor(c));
    expect(res.body.messages[0]).toMatchObject({ tradeName: 'Painter', tradePro: { professionality: 'Painter', hourlyRate: 80 } });
  });

  it("the pro's Messages: each answered request shows the step of ITS trade's booking", async () => {
    const c   = await createContractor();
    const pro = await twoTrades();
    const request_ = (tradeName) => Message.create({
      tradePro: pro._id, contractor: c._id, site: null, type: 'availability', status: 'approved', senderType: 'contractor',
      tradeName, requestedDate: DAY, workersOffered: 1, totalHours: 1,
    });
    await request_('Painter');
    await request_('Electrician');
    await booking(c, pro, 'Painter',     { min_deposit: 80, depositStatus: 'held' });        // deposit placed
    await booking(c, pro, 'Electrician', { min_deposit: 20 });                              // newest: waiting for the deposit

    const res = await request(app).get('/api/trade/messages').set(asTrade(pro));
    const step = (trade) => res.body.messages.find((m) => m.type === 'availability' && m.tradeName === trade).nextStep;
    expect(step('Painter')).toBe('booked');
    expect(step('Electrician')).toBe('deposit');
  });

  it('…a booking saved without its trade still gives the request its step', async () => {
    const c   = await createContractor();
    const pro = await twoTrades();
    await Message.create({
      tradePro: pro._id, contractor: c._id, site: null, type: 'availability', status: 'approved', senderType: 'contractor',
      tradeName: 'Painter', requestedDate: DAY, workersOffered: 1, totalHours: 1,
    });
    await booking(c, pro, null, { min_deposit: 80 });
    const res = await request(app).get('/api/trade/messages').set(asTrade(pro));
    expect(res.body.messages.find((m) => m.type === 'availability').nextStep).toBe('deposit');
  });
});
