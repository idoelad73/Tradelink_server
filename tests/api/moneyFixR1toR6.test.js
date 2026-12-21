import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';
import Message  from '../../models/Message.js';
import WorkHoursOrder from '../../models/WorkHoursOrder.js';
import { stripeMock } from '../mocks/stripe.js';
import { useStripeLedger } from '../helpers/stripeLedger.js';
import {
  createContractor, createTradePro, createSite, createWorkHoursOrder,
  createDepositMessage, asContractor, asTrade,
} from '../helpers/factories.js';

/**
 * QA of 2026-12-21 on the money fixes (T1–T15, T31, deposit popup).
 *
 *  R1  a job of two days was billed the full job hours on EACH day
 *  R2  after an approved reschedule, hours were accepted for the old AND the new day
 *  R3  hours were accepted before the contractor confirmed the pro's offer
 *  R4  on the new day of a reschedule / day 2 of a job: "no deposit held"
 *  R5  Quick Search, same trade on two days: day 2 was paid from day 1's deposit
 *  R6  the "waiting on a deposit" list kept long-gone and already-paid bookings
 */

const D1 = '2099-12-07';
const D2 = '2099-12-08';
const D3 = '2099-12-09';
const PAINTER = { name: 'Painter', hourlyRate: 80 };

const hoursRequest = (c, pro, { site = null, date = D1, hours = 8, tradeName = 'Painter', rate = 80 } = {}) => Message.create({
  tradePro: pro._id, contractor: c._id, site: site?._id ?? null, requestedDate: date, tradeName,
  text: JSON.stringify({ actual_hours: hours, workers_no: 1, hourly_rate: rate, order_sum: hours * rate }),
  type: 'payment', status: 'pending', senderType: 'trade',
});
const bookingMsg = (c, pro, { site = null, date = D1, type = 'worker_offer', status = 'approved', ...extra } = {}) => Message.create({
  tradePro: pro._id, contractor: c._id, site: site?._id ?? null, type, status, senderType: 'trade',
  tradeName: 'Painter', requestedDate: date, workersOffered: 1, totalHours: 1, ...extra,
});
const onSchedule = (pro, entry) => TradePro.updateOne({ _id: pro._id }, { $push: { bookings: { status: 'booked', tradeName: 'Painter', ...entry } } });

const sendHours = (pro, body) => request(app).post('/api/trade/work-log').set(asTrade(pro))
  .send({ date: D1, totalSeconds: 3600, workers_no: 1, tradeName: 'Painter', ...body });
const decide = (c, msg, body = {}) =>
  request(app).patch(`/api/contractor/payment-approvals/${msg._id}`).set(asContractor(c)).send({ status: 'approved', ...body });
const approvalsList = async (c) => (await request(app).get('/api/contractor/payment-approvals').set(asContractor(c))).body.orders;
const pendingDeposits = async (c) => (await request(app).get('/api/contractor/pending-deposits').set(asContractor(c))).body.pending;
const depositStatus = async (pro, query) => (await request(app).get('/api/trade/deposit-status').set(asTrade(pro)).query(query)).body.hasDeposit;
const captured = () => stripeMock.paymentIntents.capture.mock.calls.map(([id]) => id);
const payer = () => createContractor({ stripeCustomerId: 'cus_test', stripeDefaultPaymentMethod: 'pm_saved' });

// ─────────────────────────────────────────────────────────────────────────────
describe('R1 — the minimum of job hours is billed once for a job of several days', () => {
  let c, pro, site;
  beforeEach(async () => {
    useStripeLedger();
    c    = await payer();
    pro  = await createTradePro({ trades: [PAINTER] });
    site = await createSite(c, { tradesNeeded: [{ name: 'Painter', budgetType: 'hours', totalHours: 16 }] });
    await onSchedule(pro, { siteId: site._id, siteName: site.name, booking_date: D1, dates: [D1, D2] });
  });
  const row = async (date) => (await approvalsList(c)).find((r) => r.date === date);

  it('8 hours on each of the two days: $640 + $640, not $1,280 + $1,280', async () => {
    await hoursRequest(c, pro, { site, date: D1 });
    await hoursRequest(c, pro, { site, date: D2 });
    expect(await row(D1)).toMatchObject({ actual_hours: 8, order_sum: 640 });
    expect(await row(D2)).toMatchObject({ actual_hours: 8, order_sum: 640 });
  });

  it('approving both days makes two orders that add up to the job: $1,280', async () => {
    const one = await hoursRequest(c, pro, { site, date: D1 });
    const two = await hoursRequest(c, pro, { site, date: D2 });
    expect((await decide(c, one, { expectedSum: 640 })).status).toBe(200);
    expect((await decide(c, two, { expectedSum: 640 })).status).toBe(200);
    const orders = await WorkHoursOrder.find({ trade_id: pro._id }).lean();
    expect(orders.map((o) => o.order_sum).sort()).toEqual([640, 640]);
  });

  it('day 1 alone, 4 hours worked: billed 4 hours — the minimum waits for the last day', async () => {
    await hoursRequest(c, pro, { site, date: D1, hours: 4 });
    expect(await row(D1)).toMatchObject({ actual_hours: 4, order_sum: 320 });
  });

  it('the same bill when the contractor approves the LAST day first', async () => {
    const one = await hoursRequest(c, pro, { site, date: D1 });
    const two = await hoursRequest(c, pro, { site, date: D2 });
    expect((await decide(c, two, { expectedSum: 640 })).status).toBe(200);
    expect((await decide(c, one, { expectedSum: 640 })).status).toBe(200);
    const orders = await WorkHoursOrder.find({ trade_id: pro._id }).lean();
    expect(orders.reduce((s, o) => s + o.order_sum, 0)).toBe(1280);
  });

  it('the minimum is still paid: 4 + 4 hours worked → the last day is topped up to 12', async () => {
    await createWorkHoursOrder({ contractor: c, tradePro: pro, site, date: D1, actual_hours: 4, hourly_rate: 80, trade_professionality: 'Painter' });
    await hoursRequest(c, pro, { site, date: D2, hours: 4 });
    expect(await row(D2)).toMatchObject({ actual_hours: 12, submitted_hours: 4, order_sum: 960 });
  });

  it('more hours than the minimum are billed as worked', async () => {
    await createWorkHoursOrder({ contractor: c, tradePro: pro, site, date: D1, actual_hours: 12, hourly_rate: 80, trade_professionality: 'Painter' });
    await hoursRequest(c, pro, { site, date: D2, hours: 9 });
    expect(await row(D2)).toMatchObject({ actual_hours: 9, order_sum: 720 });
  });

  it('a one-day job is unchanged: 8 hours worked, the 16-hour minimum is billed', async () => {
    const other = await createTradePro({ trades: [PAINTER] });
    // (their other bookings — an earlier job here, a longer job elsewhere — are other jobs)
    const elsewhere = await createSite(c, { name: 'Other Tower' });
    await onSchedule(other, { siteId: elsewhere._id, booking_date: D3, dates: [D3, '2099-12-10'] });
    await onSchedule(other, { siteId: site._id, booking_date: '2099-12-01', dates: ['2099-12-01', '2099-12-02'] });
    await onSchedule(other, { siteId: site._id, booking_date: D3, dates: [D3] });
    await hoursRequest(c, other, { site, date: D3 });
    const r = (await approvalsList(c)).find((x) => x.date === D3);
    expect(r).toMatchObject({ actual_hours: 16, min_hours: 16, order_sum: 1280 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('R2 / R4 — an approved reschedule moves the whole booking', () => {
  let c, pro, site, ask;
  beforeEach(async () => {
    c    = await payer();
    pro  = await createTradePro({ trades: [PAINTER] });
    site = await createSite(c, { tradesNeeded: [{ name: 'Painter', requiredDate: D1 }] });
    await onSchedule(pro, { siteId: site._id, siteName: site.name, booking_date: D1, dates: [D1] });
    await bookingMsg(c, pro, { site, type: 'approval', min_deposit: 80, depositStatus: 'held', stripeDepositIntentId: 'pi_job' });
    await createDepositMessage({ contractor: c, tradePro: pro, site, minDeposit: 80, tradeName: 'Painter', requestedDate: D1, depositIntentId: 'pi_job', deposit_returned: 0 });
    ask = await Message.create({ tradePro: pro._id, contractor: c._id, site: site._id, type: 'reschedule', status: 'pending', senderType: 'trade', tradeName: 'Painter', requestedDate: D2 });
  });
  const approveMove = () => request(app).patch(`/api/contractor/messages/${ask._id}/approve-reschedule`).set(asContractor(c));

  it('hours are accepted for the new day only', async () => {
    expect((await approveMove()).status).toBe(200);
    expect((await sendHours(pro, { siteId: site._id, date: D1 })).body.code).toBe('no_booking');
    expect((await sendHours(pro, { siteId: site._id, date: D2 })).status).toBe(201);
  });

  it('the booking and its deposit record carry the new day', async () => {
    await approveMove();
    const moved = await Message.find({ tradePro: pro._id, site: site._id, type: { $in: ['approval', 'payment'] } }).lean();
    expect(moved.map((m) => m.requestedDate)).toEqual([D2, D2]);
  });

  it('the pro is told a deposit is held on the new day (the clock can start), not on the old one', async () => {
    await approveMove();
    expect(await depositStatus(pro, { siteId: String(site._id), date: D2, tradeName: 'Painter' })).toBe(true);
    expect(await depositStatus(pro, { siteId: String(site._id), date: D1, tradeName: 'Painter' })).toBe(false);
  });

  it('before the contractor approves the move nothing changes', async () => {
    expect((await sendHours(pro, { siteId: site._id, date: D1 })).status).toBe(201);
    expect(await depositStatus(pro, { siteId: String(site._id), date: D1, tradeName: 'Painter' })).toBe(true);
  });

  it("the pro's booking for ANOTHER trade on that project is not moved", async () => {
    await Message.create({ tradePro: pro._id, contractor: c._id, site: site._id, type: 'approval', status: 'approved', senderType: 'contractor', tradeName: 'Electrician', requestedDate: D1 });
    await approveMove();
    expect(await Message.findOne({ tradePro: pro._id, tradeName: 'Electrician' }).lean()).toMatchObject({ requestedDate: D1 });
  });
});

describe('R4 — day 2 of a job of several days', () => {
  it('"is a deposit held?" is yes on every day of the job', async () => {
    const c    = await payer();
    const pro  = await createTradePro({ trades: [PAINTER] });
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter' }] });
    await onSchedule(pro, { siteId: site._id, booking_date: D1, dates: [D1, D2] });
    await createDepositMessage({ contractor: c, tradePro: pro, site, minDeposit: 80, tradeName: 'Painter', requestedDate: D1, depositIntentId: 'pi_job' });
    expect(await depositStatus(pro, { siteId: String(site._id), date: D1 })).toBe(true);
    expect(await depositStatus(pro, { siteId: String(site._id), date: D2 })).toBe(true);
    expect(await depositStatus(pro, { siteId: String(site._id), date: D3 })).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("R3 — the pro's offer is not a booking until the contractor confirms it", () => {
  let c, pro;
  beforeEach(async () => { c = await payer(); pro = await createTradePro({ trades: [PAINTER] }); });

  it('Quick Search: offer of 3 workers not confirmed → no hours; confirmed → hours accepted', async () => {
    await onSchedule(pro, { contractorId: c._id, booking_date: D1, dates: [D1], workers_no: 3 });
    const offer = await bookingMsg(c, pro, { status: 'pending', workersOffered: 3 });
    expect((await sendHours(pro, { contractorId: c._id, workers_no: 3 })).body.code).toBe('no_booking');
    expect(await Message.countDocuments({ type: 'payment', status: 'pending' })).toBe(0);

    await Message.updateOne({ _id: offer._id }, { status: 'approved' });
    expect((await sendHours(pro, { contractorId: c._id, workers_no: 3 })).status).toBe(201);
  });

  it('project: the same', async () => {
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter' }] });
    await onSchedule(pro, { siteId: site._id, booking_date: D1, dates: [D1] });
    const offer = await bookingMsg(c, pro, { site, status: 'pending' });
    expect((await sendHours(pro, { siteId: site._id })).body.code).toBe('no_booking');
    await Message.updateOne({ _id: offer._id }, { status: 'approved' });
    expect((await sendHours(pro, { siteId: site._id })).status).toBe(201);
  });

  it('an offer waiting for ANOTHER day or another contractor does not block a confirmed booking', async () => {
    const other = await createContractor();
    await onSchedule(pro, { contractorId: c._id, booking_date: D1, dates: [D1] });
    await bookingMsg(c, pro, { status: 'pending', date: D2 });
    await bookingMsg(other, pro, { status: 'pending' });
    expect((await sendHours(pro, { contractorId: c._id })).status).toBe(201);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('R5 — Quick Search: each day of the same trade is paid from its own deposit', () => {
  let stripe, c, pro;
  beforeEach(async () => {
    stripe = useStripeLedger();
    c   = await payer();
    pro = await createTradePro({ trades: [PAINTER] });
    stripe.add('pi_day1', { amount: 8000 });
    await bookingMsg(c, pro, { date: D1, min_deposit: 80, depositStatus: 'held', stripeDepositIntentId: 'pi_day1' });
    await createDepositMessage({ contractor: c, tradePro: pro, site: null, minDeposit: 80, tradeName: 'Painter', requestedDate: D1, depositIntentId: 'pi_day1', deposit_returned: 0 });
    await bookingMsg(c, pro, { date: D2, min_deposit: 80 });        // day 2: deposit not placed
  });

  it('Payment Approvals shows no deposit for the day that has none', async () => {
    await hoursRequest(c, pro, { date: D2, hours: 1 });
    await hoursRequest(c, pro, { date: D1, hours: 1 });
    const rows = await approvalsList(c);
    expect(rows.find((r) => r.date === D2)).toMatchObject({ min_deposit: null, deposit_remaining: null });
    expect(rows.find((r) => r.date === D1)).toMatchObject({ min_deposit: 80, deposit_remaining: 80 });
  });

  it("approving day 2 leaves day 1's deposit alone, which then pays day 1", async () => {
    const two = await hoursRequest(c, pro, { date: D2, hours: 1 });
    expect((await decide(c, two, { expectedSum: 80 })).status).toBe(200);
    expect(captured()).toEqual([]);
    const one = await hoursRequest(c, pro, { date: D1, hours: 1 });
    expect((await decide(c, one, { expectedSum: 80 })).status).toBe(200);
    expect(captured()).toEqual(['pi_day1']);
  });

  it('a Quick Search job of two days still uses its one deposit on both days', async () => {
    await onSchedule(pro, { contractorId: c._id, booking_date: D1, dates: [D1, D3] });
    await hoursRequest(c, pro, { date: D3, hours: 1 });
    expect((await approvalsList(c))[0]).toMatchObject({ date: D3, min_deposit: 80 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('R6 — what the contractor is still asked a deposit for', () => {
  let c, pro;
  beforeEach(async () => { c = await payer(); pro = await createTradePro({ trades: [PAINTER] }); });

  it('a Quick Search booking for a coming day is asked for', async () => {
    await bookingMsg(c, pro, { min_deposit: 80 });
    expect(await pendingDeposits(c)).toEqual([expect.objectContaining({ siteId: null, total: 80 })]);
  });

  it('…and for today and yesterday (no time zone is cut short)', async () => {
    const day = (back) => new Date(Date.now() - back * 86400000).toISOString().slice(0, 10);
    await bookingMsg(c, pro, { date: day(0), min_deposit: 80 });
    await bookingMsg(c, pro, { date: day(1), min_deposit: 80 });
    expect(await pendingDeposits(c)).toHaveLength(2);
  });

  it('a Quick Search booking whose day passed long ago is not', async () => {
    await bookingMsg(c, pro, { date: '2020-01-06', min_deposit: 80 });
    expect(await pendingDeposits(c)).toEqual([]);
  });

  it('a job whose hours were already approved and paid is not', async () => {
    await bookingMsg(c, pro, { min_deposit: 80 });
    await createWorkHoursOrder({ contractor: c, tradePro: pro, site: null, date: D1, actual_hours: 1, hourly_rate: 80, trade_professionality: 'Painter' });
    expect(await pendingDeposits(c)).toEqual([]);
  });

  it('…but the same trade booked for another day still is', async () => {
    await bookingMsg(c, pro, { date: D2, min_deposit: 80 });
    await createWorkHoursOrder({ contractor: c, tradePro: pro, site: null, date: D1, actual_hours: 1, hourly_rate: 80, trade_professionality: 'Painter' });
    expect(await pendingDeposits(c)).toHaveLength(1);
  });
});
