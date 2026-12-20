import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';
import Message  from '../../models/Message.js';
import Receipt  from '../../models/Receipt.js';
import { sendMail } from '../setup.js';
import { stripeMock } from '../mocks/stripe.js';
import { useStripeLedger } from '../helpers/stripeLedger.js';
import { issueOrderReceipts } from '../../utils/receipts.js';
import { contractorReceiptPdf, tradeReceiptPdf } from '../../email_templates/receiptPdf.js';
import { bookedTradesByDay, dayOpenForTrade } from '../../utils/bookedTrade.js';
import { proTrades, NOT_ON_TRADE_LIST, OLD_FIELDS_TO_LIST } from '../../utils/tradeList.js';
import {
  createContractor, createTradePro, createSite, createWorkHoursOrder, createDepositMessage,
  asContractor, asTrade,
} from '../helpers/factories.js';

/**
 * QA of 2026-12-20 (several trades per trade pro) — Low findings, part 2.
 *
 *  T23  the receipt (PDF and email subject) did not name the trade of the job
 *  T25  the receipt of an old order saved without its trade named the pro's main trade
 *  T26  /trade/me gave both of a pro's bookings on a project the hours of the first trade
 *  T27  an old booking without a trade was read from ANY message of that day
 *  T28  the email approval link approved whatever pending message that day had
 *  T29  the deposit-status check depended on the letter case of the trade name
 *  T30  a rejected notice kept "Update Order" after the job was paid
 *  T31  the deposit hold took whatever amount the browser sent
 *  T32  the move to the trade list kept untrimmed names and out-of-range rates;
 *       an old $45.50 rate was shown as 45.5 in search and booked at $46
 *
 * (T16–T24: multiTradeFixT16toT24.test.js)
 */

const DAY      = '2099-12-04';
const NEXT_DAY = '2099-12-05';
const PAINTER  = { name: 'Painter',     hourlyRate: 80 };
const SPARKY   = { name: 'Electrician', hourlyRate: 20 };
const twoTrades = (extra = {}) => createTradePro({ trades: [PAINTER, SPARKY], ...extra });

const booking = (c, pro, tradeName, { site = null, ...extra } = {}) => Message.create({
  tradePro: pro._id, contractor: c._id, site: site?._id ?? null, type: 'worker_offer', status: 'approved', senderType: 'trade',
  ...(tradeName && { tradeName }), requestedDate: DAY, workersOffered: 1, totalHours: 1, ...extra,
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T23 + T25 — the receipt names the trade of the job', () => {
  let c, pro;
  const issue = (order) => issueOrderReceipts({
    order, contractor: c, tradePro: pro, site: null, siteId: null,
    orderSum: order.order_sum ?? 20, feeDollars: 1, payoutAmount: 19, warnings: [],
  });
  const subjects = () => sendMail.mock.calls.map(([m]) => m.subject);
  beforeEach(async () => { c = await createContractor(); pro = await twoTrades(); });

  it('T23: the PDF and the email subject carry the trade', async () => {
    const order = await createWorkHoursOrder({ contractor: c, tradePro: pro, site: null, date: DAY, hourly_rate: 20, trade_professionality: 'Electrician' });
    await issue(order);
    expect(contractorReceiptPdf.mock.calls.at(-1)[0]).toMatchObject({ tradeProfession: 'Electrician' });
    expect(tradeReceiptPdf.mock.calls.at(-1)[0]).toMatchObject({ tradeProfession: 'Electrician' });
    expect(subjects().some((s) => s.includes(`${pro.fullName} (Electrician)`))).toBe(true);
    expect(subjects().some((s) => s.includes('Electrician · '))).toBe(true);
  });

  it('T25: an old order with no trade → the trade of the job it was for, not the main trade', async () => {
    await booking(c, pro, 'Electrician');
    const order = await createWorkHoursOrder({ contractor: c, tradePro: pro, site: null, date: DAY, hourly_rate: 20 });
    await issue(order);
    const receipts = await Receipt.find({ order_id: order._id }).lean();
    expect(receipts).toHaveLength(2);
    expect(receipts.map((r) => r.trade_professionality)).toEqual(['Electrician', 'Electrician']);
  });

  it('T25: two jobs that day → the one at the rate the order was paid at', async () => {
    await booking(c, pro, 'Painter');
    await booking(c, pro, 'Electrician');
    const order = await createWorkHoursOrder({ contractor: c, tradePro: pro, site: null, date: DAY, hourly_rate: 20 });
    await issue(order);
    expect((await Receipt.findOne({ order_id: order._id }).lean()).trade_professionality).toBe('Electrician');
  });

  it('T25: it cannot be told → the main trade, as before', async () => {
    const order = await createWorkHoursOrder({ contractor: c, tradePro: pro, site: null, date: DAY, hourly_rate: 55 });
    await issue(order);
    expect((await Receipt.findOne({ order_id: order._id }).lean()).trade_professionality).toBe('Painter');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T26 — each booking is sent with the hours of its own trade', () => {
  it('two trades on one project: 8 hours and 4 hours, not 8 and 8', async () => {
    const c    = await createContractor();
    const pro  = await twoTrades();
    const site = await createSite(c, { tradesNeeded: [
      { name: 'Painter',     budgetType: 'hours', totalHours: 8, assigned: true, tradeProId: pro._id },
      { name: 'Electrician', budgetType: 'hours', totalHours: 4, assigned: true, tradeProId: pro._id },
    ] });
    const bookedAs = (tradeName) => ({ siteId: site._id, siteName: site.name, tradeName, booking_date: DAY, dates: [DAY], status: 'booked' });
    await TradePro.updateOne({ _id: pro._id }, { $set: { bookings: [bookedAs('Painter'), bookedAs('Electrician')] } });

    const res = await request(app).get('/api/trade/me').set(asTrade(pro));
    expect(res.status).toBe(200);
    const hours = Object.fromEntries(res.body.trade.bookings.map((b) => [b.tradeName, b.totalHours]));
    expect(hours).toEqual({ Painter: 8, Electrician: 4 });
  });

  it('a booking saved without its trade gets the hours of the slot the pro fills', async () => {
    const c    = await createContractor();
    const pro  = await twoTrades();
    const site = await createSite(c, { tradesNeeded: [{ name: 'Electrician', budgetType: 'hours', totalHours: 4, assigned: true, tradeProId: pro._id }] });
    await TradePro.updateOne({ _id: pro._id }, { $set: { bookings: [{ siteId: site._id, siteName: site.name, booking_date: DAY, dates: [DAY], status: 'booked' }] } });
    const res = await request(app).get('/api/trade/me').set(asTrade(pro));
    expect(res.body.trade.bookings[0].totalHours).toBe(4);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T27 — an old booking without a trade is read from its own job only', () => {
  let c, pro, siteA, siteB;
  const oldBooking = (site, extra = {}) => ({ siteId: site._id, siteName: site.name, booking_date: DAY, dates: [DAY], status: 'booked', ...extra });
  const days = async () => bookedTradesByDay(await TradePro.findById(pro._id).lean());
  beforeEach(async () => {
    c     = await createContractor();
    pro   = await twoTrades();
    siteA = await createSite(c, { name: 'Project A' });
    siteB = await createSite(c, { name: 'Project B' });
    await TradePro.updateOne({ _id: pro._id }, { $set: { bookings: [oldBooking(siteA)] } });
  });

  it('a request at ANOTHER project that day says nothing about it → the whole day is taken', async () => {
    await Message.create({ tradePro: pro._id, contractor: c._id, site: siteB._id, type: 'approval', status: 'approved', senderType: 'contractor', tradeName: 'Electrician', requestedDate: DAY });
    const byDay = await days();
    expect(byDay[DAY]).toEqual(['*']);
    expect(dayOpenForTrade(byDay, DAY, 'Painter')).toBe(false);
  });

  it('a pending application does not prove a CONFIRMED booking', async () => {
    await Message.create({ tradePro: pro._id, contractor: c._id, site: siteA._id, type: 'application', status: 'pending', senderType: 'trade', tradeName: 'Electrician', requestedDate: DAY });
    expect((await days())[DAY]).toEqual(['*']);
  });

  it("the confirmed message of that job gives its trade → the pro's other trade stays open that day", async () => {
    await Message.create({ tradePro: pro._id, contractor: c._id, site: siteA._id, type: 'approval', status: 'approved', senderType: 'contractor', tradeName: 'Electrician', requestedDate: DAY });
    const byDay = await days();
    expect(byDay[DAY]).toEqual(['Electrician']);
    expect(dayOpenForTrade(byDay, DAY, 'Painter')).toBe(true);
    expect(dayOpenForTrade(byDay, DAY, 'Electrician')).toBe(false);
  });

  it('a waiting application ("order") is read from its application', async () => {
    await TradePro.updateOne({ _id: pro._id }, { $set: { bookings: [oldBooking(siteA, { status: 'order' })] } });
    await Message.create({ tradePro: pro._id, contractor: c._id, site: siteA._id, type: 'application', status: 'pending', senderType: 'trade', tradeName: 'Painter', requestedDate: DAY });
    expect((await days())[DAY]).toEqual(['Painter']);
  });

  it('a day with one known and one unknown booking is not open for any trade', async () => {
    await TradePro.updateOne({ _id: pro._id }, { $set: { bookings: [oldBooking(siteA), oldBooking(siteB, { tradeName: 'Painter' })] } });
    const byDay = await days();
    expect(byDay[DAY]).toEqual(expect.arrayContaining(['Painter', '*']));
    expect(dayOpenForTrade(byDay, DAY, 'Electrician')).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T28 — the email approval link approves the request of its own trade', () => {
  it('the other trade\'s request and an hours request of that day stay as they are', async () => {
    const c    = await createContractor();
    const pro  = await twoTrades();
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter' }, { name: 'Electrician' }] });
    const ask = (tradeName) => Message.create({
      tradePro: pro._id, contractor: c._id, site: site._id, type: 'availability', status: 'pending', senderType: 'contractor', tradeName, requestedDate: DAY,
    });
    const painter = await ask('Painter');
    const sparky  = await ask('Electrician');
    const hours   = await Message.create({
      tradePro: pro._id, contractor: c._id, site: site._id, type: 'payment', status: 'pending', senderType: 'trade', requestedDate: DAY,
      tradeName: 'Painter', text: JSON.stringify({ actual_hours: 1, hourly_rate: 80, order_sum: 80 }),
    });

    const token = jwt.sign({
      tradeId: String(pro._id), date: DAY, siteName: site.name, siteAddress: site.address,
      siteId: String(site._id), tradeName: 'Electrician', workersOffered: 1,
    }, process.env.JWT_SECRET);
    const res = await request(app).get('/api/trade/approve-booking').query({ token });
    expect(res.status).toBe(200);

    const status = async (m) => (await Message.findById(m._id).lean()).status;
    expect(await status(sparky)).toBe('approved');
    expect(await status(painter)).toBe('pending');
    expect(await status(hours)).toBe('pending');
  });

  it('an hours request of the SAME trade and day is not approved by the link', async () => {
    const c    = await createContractor();
    const pro  = await twoTrades();
    const site = await createSite(c, { tradesNeeded: [{ name: 'Electrician' }] });
    // only an hours request is waiting that day — no availability request
    const hours = await Message.create({
      tradePro: pro._id, contractor: c._id, site: site._id, type: 'payment', status: 'pending', senderType: 'trade', requestedDate: DAY,
      tradeName: 'Electrician', text: JSON.stringify({ actual_hours: 1, hourly_rate: 20, order_sum: 20 }),
    });
    const token = jwt.sign({
      tradeId: String(pro._id), date: DAY, siteName: site.name, siteAddress: site.address,
      siteId: String(site._id), tradeName: 'Electrician', workersOffered: 1,
    }, process.env.JWT_SECRET);
    await request(app).get('/api/trade/approve-booking').query({ token });
    expect((await Message.findById(hours._id).lean()).status).toBe('pending');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T29 — the deposit of a job is found whatever the letter case of its trade', () => {
  it.each(['Painter', 'painter', 'PAINTER'])('asked as %s', async (tradeName) => {
    const c   = await createContractor();
    const pro = await twoTrades();
    await createDepositMessage({ contractor: c, tradePro: pro, site: null, minDeposit: 80, tradeName: 'Painter', requestedDate: DAY });
    const res = await request(app).get('/api/trade/deposit-status').query({ contractorId: String(c._id), date: DAY, tradeName }).set(asTrade(pro));
    expect(res.body).toEqual({ hasDeposit: true });
  });

  it('the other trade still has no deposit', async () => {
    const c   = await createContractor();
    const pro = await twoTrades();
    await createDepositMessage({ contractor: c, tradePro: pro, site: null, minDeposit: 80, tradeName: 'Painter', requestedDate: DAY });
    const res = await request(app).get('/api/trade/deposit-status').query({ contractorId: String(c._id), date: DAY, tradeName: 'electrician' }).set(asTrade(pro));
    expect(res.body).toEqual({ hasDeposit: false });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T30 — a rejected notice says whether its hours can still be sent again', () => {
  let c, pro;
  const rejectedNotice = (tradeName = 'Painter', date = DAY) => Message.create({
    tradePro: pro._id, contractor: c._id, site: null, requestedDate: date, tradeName, type: 'payment', status: 'rejected', senderType: 'contractor',
    text: JSON.stringify({ actual_hours: 3, workers_no: 1, hourly_rate: 80, order_sum: 240 }),
  });
  const notices = async () => (await request(app).get('/api/trade/payment-approved').set(asTrade(pro))).body.rejected;
  beforeEach(async () => { c = await createContractor(); pro = await twoTrades(); });

  it('nothing happened since → the hours can be sent again', async () => {
    await rejectedNotice();
    expect((await notices())[0].resend_blocked).toBeNull();
  });

  it('the job was approved and paid since → blocked: "paid"', async () => {
    await rejectedNotice();
    await createWorkHoursOrder({ contractor: c, tradePro: pro, site: null, date: DAY, hourly_rate: 80, trade_professionality: 'Painter' });
    expect((await notices())[0].resend_blocked).toBe('paid');
  });

  it('corrected hours are already waiting → blocked: "waiting"', async () => {
    await rejectedNotice();
    await Message.create({
      tradePro: pro._id, contractor: c._id, site: null, requestedDate: DAY, tradeName: 'Painter', type: 'payment', status: 'pending', senderType: 'trade',
      text: JSON.stringify({ actual_hours: 2, workers_no: 1, hourly_rate: 80, order_sum: 160 }),
    });
    expect((await notices())[0].resend_blocked).toBe('waiting');
  });

  it("the pro's OTHER job that day, or another day, does not block it", async () => {
    await rejectedNotice('Painter');
    await createWorkHoursOrder({ contractor: c, tradePro: pro, site: null, date: DAY,      hourly_rate: 20, trade_professionality: 'Electrician' });
    await createWorkHoursOrder({ contractor: c, tradePro: pro, site: null, date: NEXT_DAY, hourly_rate: 80, trade_professionality: 'Painter' });
    expect((await notices())[0].resend_blocked).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T31 — the deposit hold is for the amount the booking asks for', () => {
  let c, pro;
  const hold = (body) => request(app).post('/api/stripe/create-deposit-intent').set(asContractor(c)).send(body);
  beforeEach(async () => {
    useStripeLedger();
    c   = await createContractor({ stripeCustomerId: 'cus_test' });
    pro = await twoTrades();
  });

  it('Quick Search booking: another amount is refused with the right one, and nothing is held', async () => {
    const b   = await booking(c, pro, 'Painter', { min_deposit: 80 });
    const res = await hold({ messageId: String(b._id), amount: 5 });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'deposit_amount_changed', expected: 80 });
    expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
  });

  it('the right amount is held', async () => {
    const b   = await booking(c, pro, 'Painter', { min_deposit: 80 });
    const res = await hold({ messageId: String(b._id), amount: 80 });
    expect(res.status).toBe(200);
    expect(stripeMock.paymentIntents.create.mock.calls[0][0].amount).toBe(8000);
  });

  it('project: the hold must be the sum of the bookings that still need a deposit', async () => {
    const site = await createSite(c);
    const on = (tradeName, extra) => Message.create({
      tradePro: pro._id, contractor: c._id, site: site._id, type: 'approval', status: 'approved', senderType: 'contractor',
      tradeName, requestedDate: DAY, ...extra,
    });
    await on('Painter',     { min_deposit: 640 });
    await on('Electrician', { min_deposit: 80 });
    const wrong = await hold({ siteId: String(site._id), amount: 640 });
    expect([wrong.status, wrong.body.expected]).toEqual([409, 720]);
    expect((await hold({ siteId: String(site._id), amount: 720 })).status).toBe(200);
  });

  it('a booking with no deposit on record yet: the amount is taken as sent, as before', async () => {
    const b = await booking(c, pro, 'Painter');
    expect((await hold({ messageId: String(b._id), amount: 55 })).status).toBe(200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T32 — the move to the trade list, and old rates', () => {
  const col = () => TradePro.collection;
  async function oldPro(professionality, hourlyRate) {
    const pro = await createTradePro({ legacy: true, professionality: 'Painter', hourlyRate: 50 });
    await col().updateOne({ _id: pro._id }, { $set: { professionality, hourlyRate }, $unset: { trades: '' } });
    return pro;
  }
  const moved = async (pro) => (await col().findOne({ _id: pro._id })).trades;

  it('the name is trimmed and the rate rounded to whole dollars', async () => {
    const pro = await oldPro('  Painter ', 45.5);
    await col().updateMany(NOT_ON_TRADE_LIST, OLD_FIELDS_TO_LIST);
    expect(await moved(pro)).toEqual([{ name: 'Painter', hourlyRate: 46 }]);
  });

  it.each([[5000], [-3], [0.2], [null]])('a rate of %s is not a rate → saved as "no rate" (0)', async (rate) => {
    const pro = await oldPro('Painter', rate);
    await col().updateMany(NOT_ON_TRADE_LIST, OLD_FIELDS_TO_LIST);
    expect(await moved(pro)).toEqual([{ name: 'Painter', hourlyRate: 0 }]);
  });

  it('the limits $1 and $1,000 are kept', async () => {
    const low  = await oldPro('Painter', 1);
    const high = await oldPro('Painter', 1000);
    await col().updateMany(NOT_ON_TRADE_LIST, OLD_FIELDS_TO_LIST);
    expect([(await moved(low))[0].hourlyRate, (await moved(high))[0].hourlyRate]).toEqual([1, 1000]);
  });

  it('a name that is only spaces is not moved into a list', async () => {
    const pro = await oldPro('   ', 40);
    await col().updateMany(NOT_ON_TRADE_LIST, OLD_FIELDS_TO_LIST);
    expect(await moved(pro)).toBeUndefined();
  });

  it('before the move, an old account reads the same way: trimmed name, whole-dollar rate', () => {
    expect(proTrades({ professionality: ' Painter ', hourlyRate: 45.5 })).toEqual([{ name: 'Painter', hourlyRate: 46 }]);
    expect(proTrades({ professionality: 'Painter' })).toEqual([{ name: 'Painter', hourlyRate: 0 }]);
  });

  it('search shows an old $45.50 rate as $46 — the rate it is booked at', async () => {
    const c   = await createContractor();
    const pro = await oldPro('Painter', 45.5);
    await col().updateOne({ _id: pro._id }, { $set: { location: { type: 'Point', coordinates: [-74.0, 40.72] } } });
    const res = await request(app).get('/api/contractor/find-trades').query({ trade: 'Painter', unit: 'mi', distance: 25 }).set(asContractor(c));
    expect(res.status).toBe(200);
    expect(res.body.results.find((p) => String(p._id) === String(pro._id)).hourlyRate).toBe(46);
  });
});
