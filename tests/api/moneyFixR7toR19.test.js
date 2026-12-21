import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';
import Message  from '../../models/Message.js';
import { stripeMock } from '../mocks/stripe.js';
import { otherRequestBeingApproved } from '../../utils/workLogJob.js';
import {
  createContractor, createTradePro, createSite,
  asContractor, asTrade,
} from '../helpers/factories.js';

/**
 * QA of 2026-12-21 on the money fixes — the Low findings.
 *
 *  R7   no trade named: day 2 of a job got the trade of ANOTHER job of the project
 *  R8   a schedule entry saved without its trade / contractor let other hours through
 *  R9   a deposit payment was started for an id that is not this contractor's booking
 *  R10  the trade lock: for ever on an unanswered hours request; missed a running job
 *  R11  a booking the pro removed was still treated as confirmed
 *  R12  a reschedule could be asked for a project the pro is not booked on
 *  R14  a Quick Search request the pro ignored blocked asking again for good
 *  R18  a request with the date "not-a-date" was saved
 *  R19  duplicates that differ only in letter case could both be approved
 * (R13, R15, R17: no code change — see the fix report. R16: client.)
 */

const D1 = '2099-12-07';
const D2 = '2099-12-08';
const D3 = '2099-12-10';
const PAINTER = { name: 'Painter',     hourlyRate: 80 };
const SPARKY  = { name: 'Electrician', hourlyRate: 20 };
const ago = (ms) => new Date(Date.now() - ms);
const DAY_MS = 24 * 60 * 60 * 1000;

const bookingMsg = (c, pro, { site = null, date = D1, type = 'worker_offer', status = 'approved', tradeName = 'Painter', ...extra } = {}) => Message.create({
  tradePro: pro._id, contractor: c._id, site: site?._id ?? null, type, status, senderType: 'trade',
  tradeName, requestedDate: date, workersOffered: 1, totalHours: 1, ...extra,
});
const onSchedule = (pro, entry) => TradePro.updateOne({ _id: pro._id }, { $push: { bookings: { status: 'booked', ...entry } } });
const sendHours = (pro, body) => request(app).post('/api/trade/work-log').set(asTrade(pro))
  .send({ date: D1, totalSeconds: 3600, workers_no: 1, ...body });
const lastRequest = async (pro) => {
  const m = await Message.findOne({ tradePro: pro._id, type: 'payment', status: 'pending' }).sort({ createdAt: -1 }).lean();
  return { tradeName: m.tradeName, ...JSON.parse(m.text) };
};

let c, pro;
beforeEach(async () => { c = await createContractor(); pro = await createTradePro({ trades: [PAINTER, SPARKY] }); });

// ─────────────────────────────────────────────────────────────────────────────
describe('R7 — an app that names no trade', () => {
  it('day 2 of a Painter job is saved as Painter at $80, not as the newer Electrician job of the project', async () => {
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter' }, { name: 'Electrician' }] });
    await onSchedule(pro, { siteId: site._id, tradeName: 'Painter', booking_date: D1, dates: [D1, D2] });
    await bookingMsg(c, pro, { site, date: D1, tradeName: 'Painter', type: 'approval' });
    await onSchedule(pro, { siteId: site._id, tradeName: 'Electrician', booking_date: D3, dates: [D3] });
    await bookingMsg(c, pro, { site, date: D3, tradeName: 'Electrician', type: 'approval' });

    expect((await sendHours(pro, { siteId: site._id, date: D2, totalSeconds: 8 * 3600 })).status).toBe(201);
    expect(await lastRequest(pro)).toMatchObject({ tradeName: 'Painter', hourly_rate: 80, order_sum: 640 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('R8 — a schedule entry saved without its trade or its contractor (older data)', () => {
  it('entry without a trade + the booking says Electrician → hours as Painter are refused', async () => {
    await onSchedule(pro, { contractorId: c._id, booking_date: D1, dates: [D1] });
    await bookingMsg(c, pro, { tradeName: 'Electrician' });
    const res = await sendHours(pro, { contractorId: c._id, tradeName: 'Painter' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('not_booked_for_trade');
    expect((await sendHours(pro, { contractorId: c._id, tradeName: 'Electrician' })).status).toBe(201);
  });

  it('…and the workers of that entry still count for the booking', async () => {
    await onSchedule(pro, { contractorId: c._id, booking_date: D1, dates: [D1], workers_no: 3 });
    await bookingMsg(c, pro, { tradeName: 'Electrician' });
    expect((await sendHours(pro, { contractorId: c._id, tradeName: 'Electrician', workers_no: 3 })).status).toBe(201);
    expect(await lastRequest(pro)).toMatchObject({ workers_no: 3 });
  });

  it('an entry with no trade and no booking that names one still counts for any trade', async () => {
    await onSchedule(pro, { contractorId: c._id, booking_date: D1, dates: [D1] });
    expect((await sendHours(pro, { contractorId: c._id, tradeName: 'Painter' })).status).toBe(201);
  });

  it('Quick Search entry without a contractor: only the contractor whose booking it is', async () => {
    const stranger = await createContractor();
    await onSchedule(pro, { tradeName: 'Painter', booking_date: D1, dates: [D1, D2] });
    await bookingMsg(c, pro);
    expect((await sendHours(pro, { contractorId: stranger._id, tradeName: 'Painter' })).body.code).toBe('no_booking');
    expect((await sendHours(pro, { contractorId: c._id, tradeName: 'Painter', date: D2 })).status).toBe(201);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('R9 — a deposit payment is only started for the contractor\'s own confirmed booking', () => {
  const start = (who, body) => request(app).post('/api/stripe/create-deposit-intent').set(asContractor(who)).send({ amount: 5, ...body });
  const created = () => stripeMock.paymentIntents.create.mock.calls.length;

  it("another contractor's booking → 404, nothing created at Stripe", async () => {
    const other = await createContractor();
    const theirs = await bookingMsg(other, pro, { min_deposit: 5 });
    const res = await start(c, { messageId: String(theirs._id) });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('booking_not_found');
    expect(created()).toBe(0);
  });

  it('a request the pro has not confirmed yet → 404', async () => {
    const ask = await bookingMsg(c, pro, { type: 'availability', status: 'pending' });
    expect((await start(c, { messageId: String(ask._id) })).status).toBe(404);
    expect(created()).toBe(0);
  });

  it("another contractor's project, and a project with no booking → 404", async () => {
    const other = await createContractor();
    const theirSite = await createSite(other, { tradesNeeded: [{ name: 'Painter' }] });
    await bookingMsg(other, pro, { site: theirSite, type: 'approval', min_deposit: 5 });
    const empty = await createSite(c, { tradesNeeded: [{ name: 'Painter' }] });
    expect((await start(c, { siteId: String(theirSite._id) })).status).toBe(404);
    expect((await start(c, { siteId: String(empty._id) })).status).toBe(404);
    expect(created()).toBe(0);
  });

  it('the own confirmed booking still works', async () => {
    c = await createContractor({ stripeCustomerId: 'cus_test' });
    const mine = await bookingMsg(c, pro, { min_deposit: 5 });
    const res = await start(c, { messageId: String(mine._id) });
    expect(res.status).toBe(200);
    expect(created()).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('R10 — when a trade can be taken off the list', () => {
  const save = (trades) => request(app).patch('/api/trade/me').set(asTrade(pro)).send({ trades });
  const hours = (createdAt) => Message.create({
    tradePro: pro._id, contractor: c._id, site: null, requestedDate: '2020-01-06', tradeName: 'Electrician',
    text: JSON.stringify({ actual_hours: 1, workers_no: 1, hourly_rate: 20, order_sum: 20 }),
    type: 'payment', status: 'pending', senderType: 'trade', ...(createdAt && { createdAt }),
  });

  it('hours waiting for the contractor keep the trade locked…', async () => {
    await hours();
    expect((await save([PAINTER])).body.code).toBe('trade_in_use');
  });

  it('…but not for ever: not answered for 30 days → the trade can be removed', async () => {
    await hours(ago(31 * DAY_MS));
    expect((await save([PAINTER])).status).toBe(200);
  });

  it('a job of several days whose first day has passed still locks its trade', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const before = ago(3 * DAY_MS).toISOString().slice(0, 10);
    await onSchedule(pro, { contractorId: c._id, tradeName: 'Electrician', booking_date: before, dates: [before, today] });
    await bookingMsg(c, pro, { tradeName: 'Electrician', date: before });
    const res = await save([PAINTER]);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'trade_in_use', tradeName: 'Electrician' });
  });

  it('a job that is over does not', async () => {
    await onSchedule(pro, { contractorId: c._id, tradeName: 'Electrician', booking_date: '2020-01-06', dates: ['2020-01-06', '2020-01-07'] });
    expect((await save([PAINTER])).status).toBe(200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('R11 — a booking the trade pro removed', () => {
  let site;
  beforeEach(async () => {
    site = await createSite(c, { tradesNeeded: [{ name: 'Painter' }, { name: 'Electrician' }] });
    await onSchedule(pro, { siteId: site._id, tradeName: 'Painter', booking_date: D1, dates: [D1] });
    await bookingMsg(c, pro, { site, type: 'approval', min_deposit: 80 });
  });
  const remove = (body) => request(app).delete('/api/trade/bookings').set(asTrade(pro)).send({ siteId: String(site._id), ...body });
  const pendingDeposits = async () => (await request(app).get('/api/contractor/pending-deposits').set(asContractor(c))).body.pending;

  it('hours are no longer accepted and the contractor is no longer asked for its deposit', async () => {
    expect(await pendingDeposits()).toHaveLength(1);
    expect((await remove({ tradeName: 'Painter' })).status).toBe(200);
    expect((await sendHours(pro, { siteId: site._id, tradeName: 'Painter' })).body.code).toBe('no_booking');
    expect(await pendingDeposits()).toEqual([]);
  });

  it("the pro's other job on that project stays confirmed", async () => {
    await onSchedule(pro, { siteId: site._id, tradeName: 'Electrician', booking_date: D1, dates: [D1] });
    await bookingMsg(c, pro, { site, type: 'approval', tradeName: 'Electrician' });
    await remove({ tradeName: 'Painter' });
    expect((await sendHours(pro, { siteId: site._id, tradeName: 'Electrician' })).status).toBe(201);
    expect(await Message.findOne({ tradePro: pro._id, type: 'approval', tradeName: 'Electrician' }).lean()).toMatchObject({ status: 'approved' });
    expect(await Message.findOne({ tradePro: pro._id, type: 'approval', tradeName: 'Painter' }).lean()).toMatchObject({ status: 'rejected' });
  });

  it('a booking whose deposit is already held is left as it is', async () => {
    await Message.updateMany({ tradePro: pro._id, type: 'approval' }, { depositStatus: 'held', stripeDepositIntentId: 'pi_held' });
    await remove({ tradeName: 'Painter' });
    expect(await Message.findOne({ tradePro: pro._id, type: 'approval' }).lean()).toMatchObject({ status: 'approved', depositStatus: 'held' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('R12 — a reschedule is only asked for a project the pro is booked on', () => {
  const ask = (site, body = {}) => request(app).post('/api/trade/reschedule').set(asTrade(pro)).send({ siteId: String(site._id), newDate: D2, tradeName: 'Painter', ...body });

  it('not booked there → refused, nothing is sent to the contractor', async () => {
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter', requiredDate: D1 }] });
    const res = await ask(site);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('not_booked');
    expect(await Message.countDocuments({ type: 'reschedule' })).toBe(0);
  });

  it('booked there for ANOTHER trade → refused', async () => {
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter' }, { name: 'Electrician' }] });
    await onSchedule(pro, { siteId: site._id, tradeName: 'Electrician', booking_date: D1, dates: [D1] });
    expect((await ask(site)).body.code).toBe('not_booked');
  });

  it('booked there → the request is sent', async () => {
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter', requiredDate: D1 }] });
    await onSchedule(pro, { siteId: site._id, tradeName: 'Painter', booking_date: D1, dates: [D1] });
    expect((await ask(site)).status).toBe(200);
    expect(await Message.countDocuments({ type: 'reschedule', status: 'pending' })).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('R14 / R18 — asking a trade pro (Quick Search)', () => {
  const askPro = (body = {}) => request(app).post(`/api/contractor/trade-pros/${pro._id}/ask-availability`).set(asContractor(c))
    .send({ date: D1, tradeName: 'Painter', workersOffered: 1, totalHours: 8, ...body });

  it('R14: a request sent a moment ago still blocks a second one', async () => {
    expect((await askPro()).status).toBeLessThan(300);
    expect((await askPro()).body.code).toBe('already_asked');
  });

  it('R14: a request the pro has not answered for a day is closed, and the contractor can ask again', async () => {
    const old = await bookingMsg(c, pro, { type: 'availability', status: 'pending', senderType: 'contractor', createdAt: ago(25 * 60 * 60 * 1000) });
    expect((await askPro()).status).toBeLessThan(300);
    expect((await Message.findById(old._id).lean()).status).toBe('rejected');
    expect(await Message.countDocuments({ tradePro: pro._id, type: 'availability', status: 'pending' })).toBe(1);
  });

  it('R14: an old CONFIRMED booking still blocks', async () => {
    await bookingMsg(c, pro, { createdAt: ago(5 * DAY_MS) });
    expect((await askPro()).body.code).toBe('already_asked');
  });

  it('R18: a date that is not a date is refused and nothing is saved', async () => {
    for (const date of ['not-a-date', '2099-13-45', '07/12/2099', '+002099-12-07']) {
      const res = await askPro({ date });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('date_invalid');
    }
    expect(await Message.countDocuments({})).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('R19 — duplicates that differ only in the letter case of the trade', () => {
  it('"Painter" being approved blocks the twin stored as "painter"', async () => {
    const twin = (tradeName, extra = {}) => Message.create({
      tradePro: pro._id, contractor: c._id, site: null, requestedDate: D1, tradeName,
      text: '{}', type: 'payment', status: 'pending', senderType: 'trade', ...extra,
    });
    const first  = await twin('Painter', { processingAt: new Date() });
    const second = await twin('painter');
    const job = { proId: pro._id, contractorId: c._id, date: D1 };
    expect(await otherRequestBeingApproved({ ...job, requestId: second._id, trade: 'painter' })).toBe(true);
    expect(await otherRequestBeingApproved({ ...job, requestId: second._id, trade: 'Electrician' })).toBe(false);
    expect(await otherRequestBeingApproved({ ...job, requestId: first._id, trade: 'Painter' })).toBe(false);
  });
});
