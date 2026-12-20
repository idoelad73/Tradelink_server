import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import TradePro       from '../../models/TradePro.js';
import Message        from '../../models/Message.js';
import WorkHoursOrder from '../../models/WorkHoursOrder.js';
import { stripeMock } from '../mocks/stripe.js';
import { useStripeLedger } from '../helpers/stripeLedger.js';
import {
  createContractor, createTradePro, createSite, createAdmin,
  createDepositMessage, createWorkHoursOrder, asContractor, asTrade,
} from '../helpers/factories.js';

/**
 * QA of 2026-12-20 (several trades per trade pro) — the five High findings.
 *
 * One JOB = one trade pro + one project (or, Quick Search, one contractor) +
 * one day + one of the pro's trades. A job is paid once, at that trade's rate,
 * from that booking's own deposit.
 *
 *  T1  two hours requests for one job were each approved and paid
 *  T2  two "send hours" at the same moment both saved a request
 *  T3  a booked trade removed / renamed → the job was saved and approved as $0
 *  T4  rejected hours sent again went to the pro's OTHER job that day
 *  T5  one card hold for two trades of the same pro → one deposit record
 */

const DAY     = '2099-12-04';
const PAINTER = { name: 'Painter',     hourlyRate: 80 };
const SPARKY  = { name: 'Electrician', hourlyRate: 20 };
const PLUMBER = { name: 'Plumber',     hourlyRate: 70 };

const twoTrades = (extra = {}) => createTradePro({ trades: [PAINTER, SPARKY], ...extra });

/** A confirmed Quick Search booking (no project) for one of the pro's trades. */
const directBooking = (c, pro, tradeName, extra = {}) => Message.create({
  tradePro: pro._id, contractor: c._id, site: null, type: 'worker_offer', status: 'approved', senderType: 'trade',
  tradeName, requestedDate: DAY, workersOffered: 1, totalHours: 1, ...extra,
});
/** …with its own deposit hold. */
async function bookedWithDeposit(c, pro, tradeName, deposit) {
  await directBooking(c, pro, tradeName, { min_deposit: deposit, depositStatus: 'held', stripeDepositIntentId: `pi_${tradeName}` });
  return createDepositMessage({ contractor: c, tradePro: pro, site: null, minDeposit: deposit, tradeName, requestedDate: DAY, depositIntentId: `pi_${tradeName}`, deposit_returned: 0 });
}
/** An hours request waiting for the contractor. */
const hoursRequest = (c, pro, tradeName, { rate, hours = 1, site = null, date = DAY, ...extra } = {}) => Message.create({
  tradePro: pro._id, contractor: c._id, site: site?._id ?? null, requestedDate: date, tradeName,
  text: JSON.stringify({ actual_hours: hours, workers_no: 1, hourly_rate: rate, order_sum: rate == null ? 0 : hours * rate }),
  type: 'payment', status: 'pending', senderType: 'trade', ...extra,
});

const sendHours = (pro, body) => request(app).post('/api/trade/work-log').set(asTrade(pro))
  .send({ date: DAY, totalSeconds: 3600, workers_no: 1, ...body });
const decide = (c, msg, status = 'approved', body = {}) =>
  request(app).patch(`/api/contractor/payment-approvals/${msg._id ?? msg}`).set(asContractor(c)).send({ status, ...body });
const approvalsList = async (c) => (await request(app).get('/api/contractor/payment-approvals').set(asContractor(c))).body.orders;

const transfers   = () => stripeMock.transfers.create.mock.calls.map(([t]) => t.amount);
const cardCharges = () => stripeMock.paymentIntents.create.mock.calls.map(([p]) => p.amount);
const captures    = () => stripeMock.paymentIntents.capture.mock.calls.map(([id, opts]) => [id, opts?.amount_to_capture ?? null]);
const pendingOf   = (pro) => Message.find({ tradePro: pro._id, type: 'payment', status: 'pending' }).lean();
const ordersOf    = (pro) => WorkHoursOrder.find({ trade_id: pro._id }).lean();

// ─────────────────────────────────────────────────────────────────────────────
describe('T1 — a job is paid once, however many hours requests exist for it', () => {
  let stripe, c, pro;
  beforeEach(async () => {
    stripe = useStripeLedger();
    c   = await createContractor({ stripeCustomerId: 'cus_test', stripeDefaultPaymentMethod: 'pm_saved' });
    pro = await twoTrades();
    stripe.add('pi_Painter', { amount: 8000 });
    stripe.add('pi_Electrician', { amount: 2000 });
    await bookedWithDeposit(c, pro, 'Painter', 80);
    await bookedWithDeposit(c, pro, 'Electrician', 20);
  });

  it('two identical Painter requests: the first is approved and paid, the second is refused — no second charge, no second transfer', async () => {
    const first  = await hoursRequest(c, pro, 'Painter', { rate: 80 });
    const second = await hoursRequest(c, pro, 'Painter', { rate: 80 });

    expect((await decide(c, first)).status).toBe(200);
    const again = await decide(c, second);

    expect(again.status).toBe(409);
    expect(again.body.code).toBe('hours_already_approved');
    expect(again.body.message).toMatch(/already approved and paid/i);
    expect(await ordersOf(pro)).toHaveLength(1);
    expect(transfers()).toEqual([7200]);                    // $80 − 10% — once
    expect(cardCharges()).toEqual([]);                      // the saved card is never charged for the duplicate
    expect(captures()).toEqual([['pi_Painter', 8000]]);
    // the duplicate is still there for the contractor to reject
    expect((await pendingOf(pro)).map((m) => String(m._id))).toEqual([String(second._id)]);
  });

  it('the duplicate can be rejected — nothing is charged or paid', async () => {
    const first  = await hoursRequest(c, pro, 'Painter', { rate: 80 });
    const second = await hoursRequest(c, pro, 'Painter', { rate: 80 });
    await decide(c, first).expect(200);

    expect((await decide(c, second, 'rejected')).status).toBe(200);

    expect(await pendingOf(pro)).toHaveLength(0);
    expect(await ordersOf(pro)).toHaveLength(1);
    expect(transfers()).toEqual([7200]);
    expect(cardCharges()).toEqual([]);
  });

  it('a leftover request for a job whose hours were already approved and paid is refused (today\'s Electrician $20 case)', async () => {
    await createWorkHoursOrder({ contractor: c, tradePro: pro, site: null, date: DAY, actual_hours: 1, hourly_rate: 20, trade_professionality: 'Electrician', paymentStatus: 'paid' });
    const leftover = await hoursRequest(c, pro, 'Electrician', { rate: 20 });

    const res = await decide(c, leftover);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('hours_already_approved');
    expect(await ordersOf(pro)).toHaveLength(1);
    expect(transfers()).toEqual([]);
    expect(cardCharges()).toEqual([]);
    expect(captures()).toEqual([]);
  });

  it('with no saved card the duplicate does not open the pay popup either', async () => {
    c = await createContractor({ stripeCustomerId: 'cus_no_card' });
    await directBooking(c, pro, 'Painter');
    await createWorkHoursOrder({ contractor: c, tradePro: pro, site: null, date: DAY, actual_hours: 1, hourly_rate: 80, trade_professionality: 'Painter' });
    const leftover = await hoursRequest(c, pro, 'Painter', { rate: 80 });

    const res = await decide(c, leftover);

    expect(res.status).toBe(409);                           // not 402 "pay $80"
    expect(res.body.needsOverage).toBeUndefined();
    expect(cardCharges()).toEqual([]);
  });

  it('the list marks the request whose job is already paid — and only that one', async () => {
    await createWorkHoursOrder({ contractor: c, tradePro: pro, site: null, date: DAY, actual_hours: 1, hourly_rate: 20, trade_professionality: 'Electrician' });
    await hoursRequest(c, pro, 'Electrician', { rate: 20 });
    await hoursRequest(c, pro, 'Painter', { rate: 80 });

    const rows = (await approvalsList(c)).map((o) => [o.trade_id.professionality, o.already_paid]).sort();

    expect(rows).toEqual([['Electrician', true], ['Painter', false]]);
  });

  it('the pro\'s OTHER trade that day is a different job: it is still approved and paid, from its own deposit', async () => {
    const sparky  = await hoursRequest(c, pro, 'Electrician', { rate: 20 });
    const painter = await hoursRequest(c, pro, 'Painter', { rate: 80 });

    expect((await decide(c, sparky)).status).toBe(200);
    expect((await decide(c, painter)).status).toBe(200);

    expect((await ordersOf(pro)).map((o) => [o.trade_professionality, o.order_sum]).sort()).toEqual([['Electrician', 20], ['Painter', 80]]);
    expect(transfers()).toEqual([1800, 7200]);
    expect(captures()).toEqual([['pi_Electrician', 2000], ['pi_Painter', 8000]]);
    expect(cardCharges()).toEqual([]);
  });

  it('the same trade on another day, and with another contractor, are other jobs', async () => {
    const other = await createContractor({ stripeCustomerId: 'cus_other', stripeDefaultPaymentMethod: 'pm_other' });
    await createWorkHoursOrder({ contractor: c, tradePro: pro, site: null, date: '2099-12-05', actual_hours: 1, hourly_rate: 80, trade_professionality: 'Painter' });
    await createWorkHoursOrder({ contractor: other, tradePro: pro, site: null, date: DAY, actual_hours: 1, hourly_rate: 80, trade_professionality: 'Painter' });
    const mine = await hoursRequest(c, pro, 'Painter', { rate: 80 });

    expect((await decide(c, mine)).status).toBe(200);
  });

  it('two approvals at the same moment — one per duplicate — pay once', async () => {
    const first  = await hoursRequest(c, pro, 'Painter', { rate: 80 });
    const second = await hoursRequest(c, pro, 'Painter', { rate: 80 });

    const answers = await Promise.all([decide(c, first), decide(c, second)]);

    const ok = answers.filter((r) => r.status === 200);
    expect(ok.length).toBeLessThanOrEqual(1);
    expect(answers.filter((r) => r.status === 409).length).toBe(2 - ok.length);
    expect((await ordersOf(pro)).length).toBe(ok.length);
    expect(transfers().length).toBe(ok.length);
    expect(cardCharges()).toEqual([]);

    // whatever happened at that moment, one more try settles it: one order, one payment
    const left = await pendingOf(pro);
    for (const m of left) await decide(c, m);
    expect(await ordersOf(pro)).toHaveLength(1);
    expect(transfers()).toEqual([7200]);
    expect(cardCharges()).toEqual([]);
    expect(await pendingOf(pro)).toHaveLength(1);           // the duplicate, waiting to be rejected
  });

  it('a request of ANOTHER day that is being approved right now does not hold this job back', async () => {
    const otherDay = await hoursRequest(c, pro, 'Painter', { rate: 80, date: '2099-12-09' });
    await Message.updateOne({ _id: otherDay._id }, { $set: { processingAt: new Date() } });
    const today = await hoursRequest(c, pro, 'Painter', { rate: 80 });

    const res = await decide(c, today);
    expect(res.status).toBe(200);
    expect(await ordersOf(pro)).toHaveLength(1);
  });

  it('project job: a second request for the same project, day and trade is refused', async () => {
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter', assigned: true }] });
    await Message.create({ tradePro: pro._id, contractor: c._id, site: site._id, type: 'approval', status: 'approved', senderType: 'contractor', tradeName: 'Painter', requestedDate: DAY });
    const first  = await hoursRequest(c, pro, 'Painter', { rate: 80, site });
    const second = await hoursRequest(c, pro, 'Painter', { rate: 80, site });

    expect((await decide(c, first)).status).toBe(200);
    const again = await decide(c, second);

    expect(again.status).toBe(409);
    expect(again.body.code).toBe('hours_already_approved');
    expect(await ordersOf(pro)).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T2 — "send hours" at the same moment saves one request', () => {
  let c, pro;
  beforeEach(async () => {
    c   = await createContractor();
    pro = await twoTrades();
    await directBooking(c, pro, 'Painter');
    await directBooking(c, pro, 'Electrician');
  });
  const log = (tradeName) => sendHours(pro, { contractorId: String(c._id), tradeName });

  it.each([2, 5])('%i requests at once for the same job → one is saved, the others are told it was already sent', async (n) => {
    const answers = await Promise.all(Array.from({ length: n }, () => log('Painter')));

    expect(answers.filter((r) => r.status === 201)).toHaveLength(1);
    const refused = answers.filter((r) => r.status === 409);
    expect(refused).toHaveLength(n - 1);
    expect(new Set(refused.map((r) => r.body.code))).toEqual(new Set(['hours_already_submitted']));
    expect(await pendingOf(pro)).toHaveLength(1);
  });

  it('two different jobs at once (Painter and Electrician) are both saved', async () => {
    const answers = await Promise.all([log('Painter'), log('Electrician')]);

    expect(answers.map((r) => r.status)).toEqual([201, 201]);
    expect((await pendingOf(pro)).map((m) => m.tradeName).sort()).toEqual(['Electrician', 'Painter']);
  });

  it('nothing is left locked afterwards — also after a refused request', async () => {
    await log('Painter');
    await log('Painter');                                   // refused

    const raw = await TradePro.collection.findOne({ _id: pro._id });
    expect(raw.workLogLockAt).toBeUndefined();
    expect(raw.workLogLockId).toBeUndefined();
    expect((await log('Electrician')).status).toBe(201);
  });

  it('a lock left behind by a crash does not block the pro', async () => {
    await TradePro.collection.updateOne({ _id: pro._id }, { $set: { workLogLockAt: new Date(Date.now() - 60_000), workLogLockId: 'gone' } });

    expect((await log('Painter')).status).toBe(201);
  });

  it('while another request really is running, this one waits and is then answered — never a second request', async () => {
    // held "now" by another request, which finishes (saves its log, frees the lock) shortly
    await TradePro.collection.updateOne({ _id: pro._id }, { $set: { workLogLockAt: new Date(), workLogLockId: 'other' } });
    setTimeout(async () => {
      await Message.create({ tradePro: pro._id, contractor: c._id, site: null, requestedDate: DAY, tradeName: 'Painter', text: '{}', type: 'payment', status: 'pending', senderType: 'trade' });
      await TradePro.collection.updateOne({ _id: pro._id }, { $unset: { workLogLockAt: '', workLogLockId: '' } });
    }, 400);

    const res = await log('Painter');

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('hours_already_submitted');
    expect(await pendingOf(pro)).toHaveLength(1);
  });

  it('the lock is not part of what the app receives', async () => {
    await log('Painter');
    const me = await request(app).get('/api/trade/me').set(asTrade(pro));
    expect(JSON.stringify(me.body)).not.toMatch(/workLogLock/);
  });

  it('end to end: two simultaneous logs → one request → one payment', async () => {
    useStripeLedger().add('pi_Painter', { amount: 8000 });
    await createDepositMessage({ contractor: c, tradePro: pro, site: null, minDeposit: 80, tradeName: 'Painter', requestedDate: DAY, depositIntentId: 'pi_Painter', deposit_returned: 0 });
    await Promise.all([log('Painter'), log('Painter')]);

    const waiting = await pendingOf(pro);
    expect(waiting).toHaveLength(1);
    expect((await decide(c, waiting[0])).status).toBe(200);
    expect(await ordersOf(pro)).toHaveLength(1);
    expect(transfers()).toEqual([7200]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T3 — a booked trade cannot disappear, and a job is never saved or approved at "no rate"', () => {
  let c, pro;
  const PRO_TRADES = [{ name: 'Painter', hourlyRate: 40 }, PLUMBER];
  beforeEach(async () => {
    c   = await createContractor({ stripeCustomerId: 'cus_test', stripeDefaultPaymentMethod: 'pm_saved' });
    pro = await createTradePro({ trades: PRO_TRADES });
  });
  const saveTrades = (trades) => request(app).patch('/api/trade/me').set(asTrade(pro)).send({ trades });
  const storedTrades = async () => (await TradePro.findById(pro._id).lean()).trades.map((t) => [t.name, t.hourlyRate]);

  describe('Trade Info — removing or renaming a trade', () => {
    it('a trade with a confirmed booking ahead cannot be removed', async () => {
      await directBooking(c, pro, 'Plumber');

      const res = await saveTrades([{ name: 'Painter', hourlyRate: 40 }]);

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'trade_in_use', tradeName: 'Plumber' });
      expect(res.body.message).toMatch(/Plumber can't be removed or renamed yet/);
      expect(res.body.message).toContain(DAY);
      expect(await storedTrades()).toEqual([['Painter', 40], ['Plumber', 70]]);
    });

    it('…nor renamed (Plumber → Plumbing)', async () => {
      await directBooking(c, pro, 'Plumber');

      const res = await saveTrades([{ name: 'Painter', hourlyRate: 40 }, { name: 'Plumbing', hourlyRate: 70 }]);

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('trade_in_use');
      expect(await storedTrades()).toEqual([['Painter', 40], ['Plumber', 70]]);
    });

    it('nothing else in the form is saved when the trade change is refused', async () => {
      await directBooking(c, pro, 'Plumber');

      await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ phone: '5559999', trades: [{ name: 'Painter', hourlyRate: 40 }] }).expect(409);

      expect((await TradePro.findById(pro._id).lean()).phone).toBe('5550200');
    });

    it('its RATE can still be changed, the order changed, and another trade added', async () => {
      await directBooking(c, pro, 'Plumber');

      const res = await saveTrades([{ name: 'Plumber', hourlyRate: 75 }, { name: 'Painter', hourlyRate: 40 }, { name: 'Roofer', hourlyRate: 60 }]);

      expect(res.status).toBe(200);
      expect(await storedTrades()).toEqual([['Plumber', 75], ['Painter', 40], ['Roofer', 60]]);
    });

    it('a trade with no open work can be removed', async () => {
      await directBooking(c, pro, 'Plumber');

      expect((await saveTrades([PLUMBER])).status).toBe(200);
      expect(await storedTrades()).toEqual([['Plumber', 70]]);
    });

    it.each([
      ['hours sent and waiting for the contractor', (cc, p) => hoursRequest(cc, p, 'Plumber', { rate: 70, date: '2020-01-06' })],
      ['a request from a contractor waiting for an answer', (cc, p) => Message.create({ tradePro: p._id, contractor: cc._id, site: null, type: 'availability', status: 'pending', senderType: 'contractor', tradeName: 'Plumber', requestedDate: DAY })],
      ['an offer waiting for the contractor to confirm', (cc, p) => Message.create({ tradePro: p._id, contractor: cc._id, site: null, type: 'worker_offer', status: 'pending', senderType: 'trade', tradeName: 'Plumber', requestedDate: DAY })],
      ['a booking saved with other capitals', (cc, p) => directBooking(cc, p, 'plumber')],
    ])('also refused with %s', async (_label, arrange) => {
      await arrange(c, pro);
      const res = await saveTrades([{ name: 'Painter', hourlyRate: 40 }]);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('trade_in_use');
    });

    it.each([
      ['a booking whose hours were approved', async (cc, p) => {
        await directBooking(cc, p, 'Plumber');
        await createWorkHoursOrder({ contractor: cc, tradePro: p, site: null, date: DAY, hourly_rate: 70, trade_professionality: 'Plumber' });
      }],
      ['a booking in the past',  (cc, p) => directBooking(cc, p, 'Plumber', { requestedDate: '2020-01-06' })],
      ['a request that was rejected', (cc, p) => Message.create({ tradePro: p._id, contractor: cc._id, site: null, type: 'availability', status: 'rejected', senderType: 'contractor', tradeName: 'Plumber', requestedDate: DAY })],
      ['another pro\'s booking', async (cc) => { const other = await createTradePro({ trades: [PLUMBER] }); await directBooking(cc, other, 'Plumber'); }],
    ])('allowed after / with %s', async (_label, arrange) => {
      await arrange(c, pro);
      expect((await saveTrades([{ name: 'Painter', hourlyRate: 40 }])).status).toBe(200);
    });

    it('an older app that sends the single trade field cannot rename a booked trade either', async () => {
      const single = await createTradePro({ trades: [{ name: 'Painter', hourlyRate: 40 }] });
      await directBooking(c, single, 'Painter');

      const res = await request(app).patch('/api/trade/me').set(asTrade(single)).send({ professionality: 'Carpenter' });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('trade_in_use');
      expect((await TradePro.findById(single._id).lean()).trades[0].name).toBe('Painter');
    });

    it('the admin edit follows the same rule', async () => {
      const admin = await createAdmin();
      await directBooking(c, pro, 'Plumber');
      const edit = (trades) => request(app).patch(`/api/admin/tradepros/${pro._id}`).set(asContractor(admin)).send({ trades });

      const refused = await edit([{ name: 'Painter', hourlyRate: 40 }]);
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('trade_in_use');
      expect(await storedTrades()).toEqual([['Painter', 40], ['Plumber', 70]]);

      expect((await edit([{ name: 'Painter', hourlyRate: 45 }, PLUMBER])).status).toBe(200);
    });
  });

  describe('a job whose trade is already gone from the list (older data)', () => {
    beforeEach(async () => {
      useStripeLedger().add('pi_Plumber', { amount: 21000 });
      await directBooking(c, pro, 'Plumber', { totalHours: 3, min_deposit: 210, depositStatus: 'held', stripeDepositIntentId: 'pi_Plumber' });
      await createDepositMessage({ contractor: c, tradePro: pro, site: null, minDeposit: 210, tradeName: 'Plumber', requestedDate: DAY, depositIntentId: 'pi_Plumber', deposit_returned: 0 });
      await TradePro.updateOne({ _id: pro._id }, { trades: [{ name: 'Painter', hourlyRate: 40 }] });   // Plumber gone
    });
    const log = () => sendHours(pro, { contractorId: String(c._id), tradeName: 'Plumber', totalSeconds: 3 * 3600 });

    it('sending hours is refused with the way out — nothing is saved as $0', async () => {
      const res = await log();

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'no_rate_for_trade', tradeName: 'Plumber' });
      expect(res.body.message).toMatch(/booked as Plumber, which is no longer in your trades\. Add Plumber with its hourly rate/);
      expect(await pendingOf(pro)).toHaveLength(0);
    });

    it('after the trade is added back the hours go through at its rate, and the job is paid in full', async () => {
      await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ trades: [{ name: 'Painter', hourlyRate: 40 }, PLUMBER] }).expect(200);

      const res = await log();
      expect(res.status).toBe(201);
      expect(JSON.parse(res.body.workLog.text)).toMatchObject({ hourly_rate: 70, order_sum: 210 });

      await decide(c, res.body.workLog).expect(200);
      expect((await ordersOf(pro))[0]).toMatchObject({ trade_professionality: 'Plumber', hourly_rate: 70, order_sum: 210 });
      expect(transfers()).toEqual([18900]);
    });

    it('a trade that is listed but has no rate: told to set the rate', async () => {
      await TradePro.updateOne({ _id: pro._id }, { trades: [{ name: 'Painter', hourlyRate: 40 }, { name: 'Plumber', hourlyRate: 0 }] });

      const res = await log();

      expect(res.status).toBe(409);
      expect(res.body.message).toBe('Set your hourly rate for Plumber in Trade Info, then send the hours again.');
    });

    it('a $0 request already waiting (saved before) is NOT approved as $0 — the deposit stays, the hours can be sent again after a reject', async () => {
      const zero = await hoursRequest(c, pro, 'Plumber', { rate: null, hours: 3 });

      const res = await decide(c, zero);

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'no_rate_for_trade', tradeName: 'Plumber' });
      expect(await ordersOf(pro)).toHaveLength(0);
      expect(await pendingOf(pro)).toHaveLength(1);
      expect(captures()).toEqual([]);

      // reject → trade added back → the hours are sent again and paid
      await decide(c, zero, 'rejected').expect(200);
      await TradePro.updateOne({ _id: pro._id }, { trades: [{ name: 'Painter', hourlyRate: 40 }, PLUMBER] });
      const again = await log();
      expect(again.status).toBe(201);
      await decide(c, again.body.workLog).expect(200);
      expect((await ordersOf(pro)).map((o) => o.order_sum)).toEqual([210]);
    });

    it('hours that were sent BEFORE the trade was removed keep the rate they were sent at', async () => {
      const sent = await hoursRequest(c, pro, 'Plumber', { rate: 70, hours: 3 });

      expect((await decide(c, sent)).status).toBe(200);
      expect((await ordersOf(pro))[0]).toMatchObject({ hourly_rate: 70, order_sum: 210 });
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T4 — rejected hours are sent again for the SAME job', () => {
  let c, pro;
  beforeEach(async () => {
    c   = await createContractor();
    pro = await twoTrades();
  });
  const paymentNotices = async () => (await request(app).get('/api/trade/payment-approved').set(asTrade(pro))).body;
  /** What the app does on "Update Order": sends the notice's own fields back. */
  const resend = (notice) => sendHours(pro, {
    contractorId: String(c._id), date: notice.date, totalSeconds: notice.actual_hours * 3600, workers_no: notice.workers_no,
    ...(notice.tradeName && { tradeName: notice.tradeName }),
  });

  it.each([
    ['the Painter booking is the newer one', ['Electrician', 'Painter']],
    ['the Electrician booking is the newer one', ['Painter', 'Electrician']],
  ])('Electrician hours rejected and sent again stay Electrician at $20 — %s', async (_label, order) => {
    for (const tradeName of order) await directBooking(c, pro, tradeName);
    const sent = await sendHours(pro, { contractorId: String(c._id), tradeName: 'Electrician', totalSeconds: 8 * 3600 });
    expect(sent.status).toBe(201);

    await decide(c, sent.body.workLog, 'rejected').expect(200);

    const { rejected } = await paymentNotices();
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ tradeName: 'Electrician', hourly_rate: 20, order_sum: 160 });

    const again = await resend(rejected[0]);
    expect(again.status).toBe(201);
    expect(again.body.workLog.tradeName).toBe('Electrician');
    expect(JSON.parse(again.body.workLog.text)).toMatchObject({ hourly_rate: 20, order_sum: 160 });
  });

  it('the other job\'s hours waiting for approval do not block the resend', async () => {
    await directBooking(c, pro, 'Painter');
    await directBooking(c, pro, 'Electrician');
    const painter = await sendHours(pro, { contractorId: String(c._id), tradeName: 'Painter' });
    await sendHours(pro, { contractorId: String(c._id), tradeName: 'Electrician' }).expect(201);   // waiting
    await decide(c, painter.body.workLog, 'rejected').expect(200);

    const { rejected } = await paymentNotices();
    const again = await resend(rejected[0]);

    expect(again.status).toBe(201);
    expect(again.body.workLog.tradeName).toBe('Painter');
    expect(JSON.parse(again.body.workLog.text)).toMatchObject({ hourly_rate: 80, order_sum: 80 });
  });

  it('the "approved" notice carries the job\'s trade too', async () => {
    useStripeLedger().add('pi_Electrician', { amount: 2000 });
    await bookedWithDeposit(c, pro, 'Electrician', 20);
    await directBooking(c, pro, 'Painter');
    const sent = await sendHours(pro, { contractorId: String(c._id), tradeName: 'Electrician' });

    await decide(c, sent.body.workLog).expect(200);

    const notice = await Message.findOne({ tradePro: pro._id, type: 'payment', status: 'approved' }).lean();
    expect(notice.tradeName).toBe('Electrician');
  });

  it('a request saved before requests carried a trade is rejected under the pro\'s main trade', async () => {
    await directBooking(c, pro, 'Painter');
    const old = await hoursRequest(c, pro, undefined, { rate: 80 });

    await decide(c, old, 'rejected').expect(200);

    expect((await paymentNotices()).rejected[0].tradeName).toBe('Painter');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T5 — one card hold for two trades of the same pro: each booking has its own deposit', () => {
  let stripe, c, site, pro;
  // Painter 2 h × $80 = $160, Electrician 2 h × $20 = $40 → one $200 hold
  const booking = (tradeName, deposit, extra = {}) => Message.create({
    tradePro: pro._id, site: site._id, contractor: c._id, requestedDate: DAY, tradeName,
    type: 'approval', status: 'approved', senderType: 'contractor', min_deposit: deposit, ...extra,
  });
  const confirm = (paymentIntentId) => request(app).post('/api/contractor/deposit-confirmed').set(asContractor(c))
    .send({ siteId: String(site._id), paymentIntentId });
  async function placeDeposit(amount) {
    const started = await request(app).post('/api/stripe/create-deposit-intent').set(asContractor(c)).send({ siteId: String(site._id), amount });
    expect(started.status).toBe(200);
    const piId = stripe.ids().at(-1);
    stripe.authorize(piId);
    expect((await confirm(piId)).status).toBe(200);
    return piId;
  }
  const records = async () => (await Message.find({ type: 'payment', status: 'deposited' }).sort({ min_deposit: -1 }).lean())
    .map((r) => [r.tradeName, r.min_deposit]);
  const depositStatus = async (tradeName) => (await request(app).get('/api/trade/deposit-status')
    .query({ siteId: String(site._id), date: DAY, tradeName }).set(asTrade(pro))).body.hasDeposit;
  const logOnSite = (tradeName, hours = 2) => sendHours(pro, { siteId: String(site._id), tradeName, totalSeconds: hours * 3600 });

  beforeEach(async () => {
    stripe = useStripeLedger();
    c      = await createContractor({ stripeCustomerId: 'cus_test' });
    site   = await createSite(c, { tradesNeeded: [{ name: 'Painter', assigned: true }, { name: 'Electrician', assigned: true }] });
    pro    = await twoTrades();
    await booking('Painter', 160);
    await booking('Electrician', 40);
  });

  it('two deposit records, each with its own share of the hold', async () => {
    const piId = await placeDeposit(200);

    expect(stripe.get(piId).amount).toBe(20_000);
    expect(await records()).toEqual([['Painter', 160], ['Electrician', 40]]);
  });

  it('the trade pro sees a deposit for BOTH jobs (the Electrician job is not "no deposit")', async () => {
    await placeDeposit(200);

    expect(await depositStatus('Painter')).toBe(true);
    expect(await depositStatus('Electrician')).toBe(true);
  });

  it('reporting the deposit again (refresh, double click) records nothing twice', async () => {
    const piId = await placeDeposit(200);

    const again = await confirm(piId);

    expect(again.body.alreadyProcessed).toBe(true);
    expect(await records()).toEqual([['Painter', 160], ['Electrician', 40]]);
  });

  it('Payment Approvals shows each job against its OWN deposit', async () => {
    await placeDeposit(200);
    await logOnSite('Painter').expect(201);
    await logOnSite('Electrician').expect(201);

    const rows = (await approvalsList(c)).map((o) => [o.trade_id.professionality, o.order_sum, o.min_deposit, o.deposit_remaining]).sort();

    expect(rows).toEqual([['Electrician', 40, 40, 40], ['Painter', 160, 160, 160]]);
  });

  it.each([
    ['Painter first',     ['Painter', 'Electrician']],
    ['Electrician first', ['Electrician', 'Painter']],
  ])('both jobs are paid from the one hold — no new card charge, nothing released early (%s)', async (_label, order) => {
    const piId = await placeDeposit(200);
    const logs = {};
    for (const tradeName of order) logs[tradeName] = (await logOnSite(tradeName)).body.workLog;

    for (const tradeName of order) expect((await decide(c, logs[tradeName])).status).toBe(200);

    expect(captures()).toEqual([[piId, 20_000]]);           // the whole hold, once
    expect(cardCharges()).toEqual([20_000]);                // only the deposit hold itself
    expect(transfers().sort((a, b) => a - b)).toEqual([3600, 14_400]);
    const orders = await ordersOf(pro);
    expect(orders.map((o) => [o.trade_professionality, o.order_sum, o.deposit_sum]).sort()).toEqual([['Electrician', 40, 40], ['Painter', 160, 160]]);
    // each order drew on its own trade's record
    for (const o of orders) expect((await Message.findById(o.depositMessageId).lean()).tradeName).toBe(o.trade_professionality);
    const left = await Message.find({ type: 'payment', status: 'deposited' }).lean();
    expect(left.map((r) => r.deposit_returned)).toEqual([0, 0]);
  });

  it('two pros, one of them with two trades: three records', async () => {
    const bob = await createTradePro({ fullName: 'Bob Roofer', trades: [{ name: 'Roofer', hourlyRate: 50 }], stripeAccountId: 'acct_bob' });
    await Message.create({ tradePro: bob._id, site: site._id, contractor: c._id, requestedDate: DAY, tradeName: 'Roofer', type: 'approval', status: 'approved', senderType: 'contractor', min_deposit: 100 });

    await placeDeposit(300);

    expect(await records()).toEqual([['Painter', 160], ['Roofer', 100], ['Electrician', 40]]);
  });

  it('a record saved before records carried a trade is still found as the booking\'s own (no second record for it)', async () => {
    const single = await createTradePro({ trades: [PLUMBER], stripeAccountId: 'acct_single' });
    const other  = await createSite(c);
    stripe.add('pi_old', { amount: 7000, payment_method: 'pm_card' });
    await Message.create({ tradePro: single._id, site: other._id, contractor: c._id, requestedDate: DAY, tradeName: 'Plumber', type: 'approval', status: 'approved', senderType: 'contractor', min_deposit: 70, stripeDepositIntentId: 'pi_old', depositStatus: 'held' });
    await Message.create({ tradePro: single._id, site: other._id, contractor: c._id, requestedDate: DAY, type: 'payment', status: 'deposited', senderType: 'contractor', min_deposit: 70, deposit_returned: 0, stripeDepositIntentId: 'pi_old', depositStatus: 'held' });

    const res = await request(app).post('/api/contractor/deposit-confirmed').set(asContractor(c)).send({ siteId: String(other._id), paymentIntentId: 'pi_old' });

    expect(res.body.alreadyProcessed).toBe(true);
    expect(await Message.countDocuments({ tradePro: single._id, type: 'payment', status: 'deposited' })).toBe(1);
  });
});
