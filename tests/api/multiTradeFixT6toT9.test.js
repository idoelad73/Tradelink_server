import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';
import Message  from '../../models/Message.js';
import { stripeMock } from '../mocks/stripe.js';
import { useStripeLedger } from '../helpers/stripeLedger.js';
import {
  createContractor, createTradePro, createSite,
  createDepositMessage, asContractor, asTrade,
} from '../helpers/factories.js';

/**
 * QA of 2026-12-20 (several trades per trade pro) — Medium findings, part 1.
 *
 *  T6  a job with no deposit of its own was paid from the pro's OTHER trade's deposit
 *  T7  a pro booked as Electrician could send hours as Painter (at the Painter rate)
 *  T8  hours could be sent with no booking at all, for any workers / day
 *  T9  Quick Search: the same pro asked twice for the same trade and day
 *
 * (T10–T15: multiTradeFixT10toT15.test.js)
 */

const DAY      = '2099-12-04';
const NEXT_DAY = '2099-12-05';
const PAINTER  = { name: 'Painter',     hourlyRate: 80 };
const SPARKY   = { name: 'Electrician', hourlyRate: 20 };

const twoTrades = (extra = {}) => createTradePro({ trades: [PAINTER, SPARKY], ...extra });

/** A confirmed booking for one of the pro's trades (site = null → Quick Search). */
const booking = (c, pro, tradeName, { site = null, ...extra } = {}) => Message.create({
  tradePro: pro._id, contractor: c._id, site: site?._id ?? null, type: 'worker_offer', status: 'approved', senderType: 'trade',
  ...(tradeName && { tradeName }), requestedDate: DAY, workersOffered: 1, totalHours: 1, ...extra,
});
async function bookedWithDeposit(c, pro, tradeName, deposit) {
  await booking(c, pro, tradeName, { min_deposit: deposit, depositStatus: 'held', stripeDepositIntentId: `pi_${tradeName}` });
  return createDepositMessage({ contractor: c, tradePro: pro, site: null, minDeposit: deposit, tradeName, requestedDate: DAY, depositIntentId: `pi_${tradeName}`, deposit_returned: 0 });
}
const hoursRequest = (c, pro, tradeName, { rate, hours = 1 } = {}) => Message.create({
  tradePro: pro._id, contractor: c._id, site: null, requestedDate: DAY, ...(tradeName && { tradeName }),
  text: JSON.stringify({ actual_hours: hours, workers_no: 1, hourly_rate: rate, order_sum: hours * rate }),
  type: 'payment', status: 'pending', senderType: 'trade',
});

const sendHours = (pro, body) => request(app).post('/api/trade/work-log').set(asTrade(pro))
  .send({ date: DAY, totalSeconds: 3600, workers_no: 1, ...body });
const decide = (c, msg, status = 'approved', body = {}) =>
  request(app).patch(`/api/contractor/payment-approvals/${msg._id ?? msg}`).set(asContractor(c)).send({ status, ...body });
const approvalsList = async (c) => (await request(app).get('/api/contractor/payment-approvals').set(asContractor(c))).body.orders;
const captured  = () => stripeMock.paymentIntents.capture.mock.calls.map(([id]) => id);
const pendingOf = (pro) => Message.find({ tradePro: pro._id, type: 'payment', status: 'pending' }).lean();
const snap      = (msg) => JSON.parse(msg.text);

// ─────────────────────────────────────────────────────────────────────────────
describe("T6 — a job is never paid from the deposit of the pro's other trade", () => {
  let stripe, c, pro;
  beforeEach(async () => {
    stripe = useStripeLedger();
    c   = await createContractor({ stripeCustomerId: 'cus_test', stripeDefaultPaymentMethod: 'pm_saved' });
    pro = await twoTrades();
    stripe.add('pi_Painter', { amount: 8000 });
    await bookedWithDeposit(c, pro, 'Painter', 80);
    await booking(c, pro, 'Electrician');                 // booked, no deposit of its own
  });

  it('Payment Approvals shows no deposit for the job that has none', async () => {
    await hoursRequest(c, pro, 'Electrician', { rate: 20 });
    await hoursRequest(c, pro, 'Painter',     { rate: 80 });
    const rows = await approvalsList(c);
    const row  = (trade) => rows.find((r) => r.trade_id.professionality === trade);
    expect(row('Electrician')).toMatchObject({ min_deposit: null, deposit_remaining: null, order_sum: 20 });
    expect(row('Painter')).toMatchObject({ min_deposit: 80, order_sum: 80 });
  });

  it("approving it leaves the other trade's deposit alone, which then pays its own job", async () => {
    const sparky = await hoursRequest(c, pro, 'Electrician', { rate: 20 });
    expect((await decide(c, sparky, 'approved', { expectedSum: 20 })).status).toBe(200);
    expect(captured()).not.toContain('pi_Painter');
    const deposit = await Message.findOne({ tradePro: pro._id, type: 'payment', status: 'deposited' }).lean();
    expect(deposit).toMatchObject({ tradeName: 'Painter', depositStatus: 'held' });

    const painter = await hoursRequest(c, pro, 'Painter', { rate: 80 });
    expect((await decide(c, painter, 'approved', { expectedSum: 80 })).status).toBe(200);
    expect(captured()).toEqual(['pi_Painter']);
  });

  it('project: a job covered by the project deposit kept under another pro is found through ITS booking, not the other trade\'s', async () => {
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter' }, { name: 'Electrician' }] });
    const ann  = await createTradePro();
    const onSite = (tradeName, extra) => Message.create({
      tradePro: pro._id, contractor: c._id, site: site._id, type: 'approval', status: 'approved', senderType: 'contractor',
      tradeName, requestedDate: DAY, depositStatus: 'held', ...extra,
    });
    // the Painter job is covered by the project's one deposit record (old data, kept under Ann)
    await onSite('Painter', { min_deposit: 80, stripeDepositIntentId: 'pi_project' });
    await createDepositMessage({ contractor: c, tradePro: ann, site, minDeposit: 500, depositIntentId: 'pi_project', requestedDate: DAY });
    // the Electrician job, booked later, has its own hold and record
    await onSite('Electrician', { min_deposit: 20, stripeDepositIntentId: 'pi_sparky' });
    await createDepositMessage({ contractor: c, tradePro: pro, site, minDeposit: 20, tradeName: 'Electrician', depositIntentId: 'pi_sparky', requestedDate: DAY });

    await Message.create({
      tradePro: pro._id, contractor: c._id, site: site._id, requestedDate: DAY, tradeName: 'Painter',
      text: JSON.stringify({ actual_hours: 1, workers_no: 1, hourly_rate: 80, order_sum: 80 }),
      type: 'payment', status: 'pending', senderType: 'trade',
    });
    const [row] = await approvalsList(c);
    expect(row.min_deposit).toBe(500);
  });

  it('a deposit saved before deposits recorded their trade still pays the job', async () => {
    await Message.updateOne({ tradePro: pro._id, type: 'payment', status: 'deposited' }, { $unset: { tradeName: '' } });
    const painter = await hoursRequest(c, pro, 'Painter', { rate: 80 });
    expect((await decide(c, painter, 'approved', { expectedSum: 80 })).status).toBe(200);
    expect(captured()).toEqual(['pi_Painter']);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T7 + T8 — hours are sent for a booked job, as the trade it was booked for', () => {
  let c, pro;
  beforeEach(async () => { c = await createContractor(); pro = await twoTrades(); });

  it('T8: no booking with this contractor on this day → refused, nothing saved', async () => {
    const res = await sendHours(pro, { contractorId: c._id });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('no_booking');
    expect(await pendingOf(pro)).toHaveLength(0);
  });

  it('T8: a booking that is still waiting (not confirmed) does not count', async () => {
    await booking(c, pro, 'Painter', { status: 'pending' });
    expect((await sendHours(pro, { contractorId: c._id, tradeName: 'Painter' })).body.code).toBe('no_booking');
  });

  it('T8: a booking for another day or another contractor does not count', async () => {
    const other = await createContractor();
    await booking(other, pro, 'Painter');
    await booking(c, pro, 'Painter', { requestedDate: NEXT_DAY });
    expect((await sendHours(pro, { contractorId: c._id, tradeName: 'Painter' })).body.code).toBe('no_booking');
    expect((await sendHours(pro, { contractorId: c._id, tradeName: 'Painter', date: NEXT_DAY })).status).toBe(201);
  });

  it('T8: a project job is found too — also on the later days of a job that runs several days', async () => {
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter', budgetType: 'hours', totalHours: 16 }] });
    expect((await sendHours(pro, { siteId: site._id, tradeName: 'Painter' })).body.code).toBe('no_booking');
    await TradePro.updateOne({ _id: pro._id }, { $push: { bookings: {
      siteId: site._id, siteName: site.name, tradeName: 'Painter', booking_date: DAY, dates: [DAY, NEXT_DAY], status: 'booked', workers_no: 1,
    } } });
    expect((await sendHours(pro, { siteId: site._id, tradeName: 'Painter', date: NEXT_DAY })).status).toBe(201);
  });

  it('T8: an application that is only waiting ("order") is not a booking', async () => {
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter', budgetType: 'hours', totalHours: 8 }] });
    await TradePro.updateOne({ _id: pro._id }, { $push: { bookings: {
      siteId: site._id, siteName: site.name, tradeName: 'Painter', booking_date: DAY, dates: [DAY], status: 'order',
    } } });
    expect((await sendHours(pro, { siteId: site._id, tradeName: 'Painter' })).body.code).toBe('no_booking');
  });

  it('T8: never more workers than were booked', async () => {
    await booking(c, pro, 'Painter', { workersOffered: 2 });
    const res = await sendHours(pro, { contractorId: c._id, tradeName: 'Painter', workers_no: 9 });
    expect(res.status).toBe(201);
    expect(snap(res.body.workLog)).toMatchObject({ workers_no: 2, hourly_rate: 80, order_sum: 160 });
  });

  it('T8: fewer workers than booked are kept as sent', async () => {
    await booking(c, pro, 'Painter', { workersOffered: 3 });
    const res = await sendHours(pro, { contractorId: c._id, tradeName: 'Painter', workers_no: 2 });
    expect(snap(res.body.workLog).workers_no).toBe(2);
  });

  it('T8: more than 24 hours in a day, or a date that is not a date, is refused', async () => {
    await booking(c, pro, 'Painter');
    const tooLong = await sendHours(pro, { contractorId: c._id, tradeName: 'Painter', totalSeconds: 25 * 3600 });
    expect([tooLong.status, tooLong.body.code]).toEqual([400, 'hours_invalid']);
    const badDate = await sendHours(pro, { contractorId: c._id, tradeName: 'Painter', date: 'tomorrow' });
    expect([badDate.status, badDate.body.code]).toEqual([400, 'date_invalid']);
    expect(await pendingOf(pro)).toHaveLength(0);
  });

  it('T7: booked as Electrician → hours as Painter are refused, as Electrician they are saved at $20', async () => {
    await booking(c, pro, 'Electrician');
    const wrong = await sendHours(pro, { contractorId: c._id, tradeName: 'Painter' });
    expect(wrong.status).toBe(409);
    expect(wrong.body).toMatchObject({ code: 'not_booked_for_trade', tradeName: 'Painter' });
    expect(wrong.body.message).toContain('Electrician');
    expect(await pendingOf(pro)).toHaveLength(0);

    const right = await sendHours(pro, { contractorId: c._id, tradeName: 'Electrician' });
    expect(right.status).toBe(201);
    expect(snap(right.body.workLog)).toMatchObject({ hourly_rate: 20, order_sum: 20 });
  });

  it('T7: the trade name is matched whatever its letter case', async () => {
    await booking(c, pro, 'Electrician');
    expect((await sendHours(pro, { contractorId: c._id, tradeName: 'electrician' })).status).toBe(201);
  });

  it('T7: booked for both trades → each is logged at its own rate', async () => {
    await booking(c, pro, 'Electrician');
    await booking(c, pro, 'Painter');
    const a = await sendHours(pro, { contractorId: c._id, tradeName: 'Electrician' });
    const b = await sendHours(pro, { contractorId: c._id, tradeName: 'Painter' });
    expect([snap(a.body.workLog).hourly_rate, snap(b.body.workLog).hourly_rate]).toEqual([20, 80]);
  });

  it('a booking saved before bookings recorded their trade still takes the hours', async () => {
    await booking(c, pro, null);
    expect((await sendHours(pro, { contractorId: c._id, tradeName: 'Painter' })).status).toBe(201);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T9 — Quick Search: the same pro is not asked twice for the same trade and day', () => {
  let c, pro;
  const askAs = (who, tradeName = 'Painter', date = DAY) => request(app)
    .post(`/api/contractor/trade-pros/${pro._id}/ask-availability`).set(asContractor(who))
    .send({ date, siteName: 'Acme', tradeName, workersOffered: 1, totalHours: 4 });
  const ask      = (tradeName, date) => askAs(c, tradeName, date);
  const requests = () => Message.find({ tradePro: pro._id, type: 'availability' }).lean();
  beforeEach(async () => { c = await createContractor(); pro = await twoTrades(); });

  it('the second request is refused and not saved', async () => {
    expect((await ask()).status).toBe(200);
    const again = await ask();
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ duplicate: true, code: 'already_asked', proName: pro.fullName });
    expect(await requests()).toHaveLength(1);
  });

  it('…also once the pro said yes (the booking exists)', async () => {
    await booking(c, pro, 'Painter');
    expect((await ask()).status).toBe(409);
    expect(await requests()).toHaveLength(0);
  });

  it("the pro's other trade, or another day, can still be asked", async () => {
    expect((await ask()).status).toBe(200);
    expect((await ask('Electrician')).status).toBe(200);
    expect((await ask('Painter', NEXT_DAY)).status).toBe(200);
    expect(await requests()).toHaveLength(3);
  });

  it('a request that was rejected can be sent again', async () => {
    expect((await ask()).status).toBe(200);
    await Message.updateMany({ tradePro: pro._id, type: 'availability' }, { status: 'rejected' });
    expect((await ask()).status).toBe(200);
  });

  it('another contractor asking the same pro is not a duplicate', async () => {
    expect((await ask()).status).toBe(200);
    expect((await askAs(await createContractor())).status).toBe(200);
  });
});
