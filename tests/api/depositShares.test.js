import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import WorkHoursOrder from '../../models/WorkHoursOrder.js';
import Message        from '../../models/Message.js';
import { stripeMock } from '../mocks/stripe.js';
import { sendMail }   from '../setup.js';
import { useStripeLedger } from '../helpers/stripeLedger.js';
import {
  createContractor, createTradePro, createSite,
  createPendingPaymentMessage, createDepositMessage, asContractor, asTrade,
} from '../helpers/factories.js';

/**
 * N1 — two trade pros on one project: the contractor paid too much.
 *
 * The deposit is ONE card hold for the project, but it was recorded under one
 * trade pro only, for the whole amount:
 *   • that pro's approval took the whole hold — including the other pro's part;
 *   • the other pro had "no deposit", so their whole job was charged AGAIN to
 *     the contractor's saved card;
 *   • the extra money only came back if the project was deleted.
 *
 * N6 — the part of a deposit the job did not need stayed with TradeLink until
 * the project was deleted (and for Quick Search jobs, which have no project,
 * for good).
 *
 * Now every booking a hold covers has its own share (utils/depositLedger.js).
 */

const DAY = '2026-03-02';

let stripe, contractor, site, ann, bob;

// Ann: Painter, $50/h — deposit $400.   Bob: Electrician, $40/h — deposit $320.
const ANN = { deposit: 400, rate: 50 };
const BOB = { deposit: 320, rate: 40 };

const booking = (tp, { deposit, date = DAY, ...extra } = {}) => Message.create({
  tradePro: tp._id, site: site._id, contractor: contractor._id, requestedDate: date,
  tradeName: tp.professionality, type: 'approval', status: 'approved', senderType: 'contractor',
  min_deposit: deposit, ...extra,
});

const startDeposit = (amount, body = {}) =>
  request(app).post('/api/stripe/create-deposit-intent').set(asContractor(contractor))
    .send({ siteId: String(site._id), amount, ...body });
const confirmDeposit = (paymentIntentId) =>
  request(app).post('/api/contractor/deposit-confirmed').set(asContractor(contractor))
    .send({ siteId: String(site._id), paymentIntentId });

/** The whole deposit popup: start, the card is authorised, the page reports back. */
async function placeDeposit(amount) {
  const started = await startDeposit(amount);
  expect(started.status).toBe(200);
  const piId = stripe.ids().at(-1);
  stripe.authorize(piId);
  expect((await confirmDeposit(piId)).status).toBe(200);
  return piId;
}

const hours = (tp, actualHours, date = DAY) =>
  createPendingPaymentMessage({ contractor, tradePro: tp, site, actualHours, date });
const approve = (msg, body = {}) =>
  request(app).patch(`/api/contractor/payment-approvals/${msg._id}`).set(asContractor(contractor))
    .send({ status: 'approved', ...body });

const orderOf   = (tp) => WorkHoursOrder.findOne({ trade_id: tp._id }).lean();
const recordOf  = (tp) => Message.findOne({ tradePro: tp._id, type: 'payment', status: 'deposited' }).lean();
const transfers = () => stripeMock.transfers.create.mock.calls.map(([t]) => [t.amount, t.destination, t.source_transaction]);
const charges   = () => stripeMock.paymentIntents.create.mock.calls.map(([p]) => p.amount);

beforeEach(async () => {
  stripe     = useStripeLedger();
  contractor = await createContractor({ stripeCustomerId: 'cus_test' });
  site       = await createSite(contractor);
  ann        = await createTradePro({ fullName: 'Ann Painter', professionality: 'Painter',     hourlyRate: ANN.rate, stripeAccountId: 'acct_ann' });
  bob        = await createTradePro({ fullName: 'Bob Sparks',  professionality: 'Electrician', hourlyRate: BOB.rate, stripeAccountId: 'acct_bob' });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('N1 — one card hold, two trade pros: recording the deposit', () => {
  beforeEach(async () => {
    await booking(ann, { deposit: ANN.deposit });
    await booking(bob, { deposit: BOB.deposit });
  });

  it('every trade pro gets a deposit record with THEIR part of the hold', async () => {
    const piId = await placeDeposit(720);

    expect(stripe.get(piId).amount).toBe(72_000);
    const records = await Message.find({ type: 'payment', status: 'deposited' }).lean();
    expect(records).toHaveLength(2);
    expect(await recordOf(ann)).toMatchObject({ min_deposit: 400, depositStatus: 'held', deposit_returned: 0, stripeDepositIntentId: piId, requestedDate: DAY });
    expect(await recordOf(bob)).toMatchObject({ min_deposit: 320, depositStatus: 'held', deposit_returned: 0, stripeDepositIntentId: piId, requestedDate: DAY });
  });

  it('both bookings are marked as having their deposit (no second deposit is asked for)', async () => {
    await placeDeposit(720);

    const bookings = await Message.find({ type: 'approval' }).lean();
    expect(bookings.map((b) => b.depositStatus)).toEqual(['held', 'held']);
    const pending = await request(app).get('/api/contractor/pending-deposits').set(asContractor(contractor));
    expect(pending.body.pending).toEqual([]);
  });

  it('each trade pro is told about their own amount; the contractor about the total', async () => {
    await placeDeposit(720);

    const mails = sendMail.mock.calls.map(([m]) => m);
    const to = (email) => mails.filter((m) => m.to === email);
    expect(to(ann.email)).toHaveLength(1);
    expect(to(ann.email)[0].html).toContain('$400.00');
    expect(to(bob.email)).toHaveLength(1);
    expect(to(bob.email)[0].html).toContain('$320.00');
    expect(to(contractor.email)).toHaveLength(1);
    expect(to(contractor.email)[0].html).toContain('$720.00');
  });

  it('reporting the same deposit twice records nothing twice and mails nobody twice', async () => {
    const piId = await placeDeposit(720);
    sendMail.mockClear();

    const again = await confirmDeposit(piId);

    expect(again.body).toMatchObject({ ok: true, alreadyProcessed: true });
    expect(await Message.countDocuments({ type: 'payment', status: 'deposited' })).toBe(2);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('both trade pros\' clocks see a deposit for the job', async () => {
    await placeDeposit(720);
    for (const tp of [ann, bob]) {
      const res = await request(app).get('/api/trade/deposit-status').set(asTrade(tp)).query({ siteId: String(site._id), date: DAY });
      expect(res.body).toEqual({ hasDeposit: true });
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('N1 — one card hold, two trade pros: approving the hours', () => {
  let piId;
  beforeEach(async () => {
    await booking(ann, { deposit: ANN.deposit });
    await booking(bob, { deposit: BOB.deposit });
    piId = await placeDeposit(720);
    stripeMock.paymentIntents.create.mockClear();   // from here on: any call is a NEW charge
  });

  it('each job is paid from its own part — the contractor is charged nothing more', async () => {
    const a = await approve(await hours(ann, 8));    // $400
    const b = await approve(await hours(bob, 8));    // $320

    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.warnings).toBeUndefined();
    expect(b.body.warnings).toBeUndefined();

    // the bug: Bob's whole job was charged again to the saved card
    expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
    // one hold → one capture, for exactly what the two jobs need
    expect(stripeMock.paymentIntents.capture).toHaveBeenCalledOnce();
    expect(stripeMock.paymentIntents.capture).toHaveBeenCalledWith(piId, { amount_to_capture: 72_000 });
    expect(stripeMock.refunds.create).not.toHaveBeenCalled();

    // 10% fee: $360 to Ann, $288 to Bob — both from the deposit charge
    expect(transfers()).toEqual([
      [36_000, 'acct_ann', `ch_${piId}`],
      [28_800, 'acct_bob', `ch_${piId}`],
    ]);
    expect(await orderOf(ann)).toMatchObject({ order_sum: 400, deposit_sum: 400, paymentStatus: 'paid', stripePaymentIntentId: piId, stripeOveragePaymentIntentId: null });
    expect(await orderOf(bob)).toMatchObject({ order_sum: 320, deposit_sum: 320, paymentStatus: 'paid', stripePaymentIntentId: piId, stripeOveragePaymentIntentId: null });
  });

  it('the same holds when the second trade pro is approved first', async () => {
    const b = await approve(await hours(bob, 8));
    const a = await approve(await hours(ann, 8));

    expect([b.status, a.status]).toEqual([200, 200]);
    expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
    expect(transfers()).toEqual([
      [28_800, 'acct_bob', `ch_${piId}`],
      [36_000, 'acct_ann', `ch_${piId}`],
    ]);
  });

  it('one trade pro working overtime does not eat the other\'s deposit', async () => {
    // Ann: 10h = $500 against her $400 part → $100 extra, charged to the saved card
    const a = await approve(await hours(ann, 10));
    expect(a.status).toBe(200);
    expect(charges()).toEqual([10_000]);
    // Bob's $320 is still there, untouched
    expect(stripeMock.paymentIntents.capture).toHaveBeenCalledWith(piId, { amount_to_capture: 72_000 });

    const b = await approve(await hours(bob, 8));
    expect(b.status).toBe(200);
    expect(charges()).toEqual([10_000]);              // nothing charged for Bob's job
    expect(await orderOf(bob)).toMatchObject({ deposit_sum: 320, paymentStatus: 'paid' });
    expect(await orderOf(ann)).toMatchObject({ order_sum: 500, deposit_sum: 400, paymentStatus: 'paid' });
  });

  it('the approvals page shows each request its own deposit', async () => {
    await hours(ann, 8);
    await hours(bob, 8);

    const res = await request(app).get('/api/contractor/payment-approvals').set(asContractor(contractor));

    const byPro = Object.fromEntries(res.body.orders.map((o) => [o.trade_id.fullName, o]));
    expect(byPro['Ann Painter']).toMatchObject({ order_sum: 400, min_deposit: 400, deposit_remaining: 400 });
    expect(byPro['Bob Sparks']).toMatchObject({ order_sum: 320, min_deposit: 320, deposit_remaining: 320 });   // was: no deposit
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('N1 — a second trade pro joins after the first deposit was placed', () => {
  let firstPi;
  beforeEach(async () => {
    await booking(ann, { deposit: ANN.deposit });
    firstPi = await placeDeposit(400);
    await booking(bob, { deposit: BOB.deposit });
    stripeMock.paymentIntents.cancel.mockClear();
  });

  it('asking for the new deposit leaves the first hold alone', async () => {
    const res = await startDeposit(320);

    expect(res.status).toBe(200);
    // the bug: the first hold was cancelled and its id wiped off the project
    expect(stripeMock.paymentIntents.cancel).not.toHaveBeenCalled();
    expect(stripe.get(firstPi).status).toBe('requires_capture');
    const annBooking = await Message.findOne({ tradePro: ann._id, type: 'approval' }).lean();
    expect(annBooking).toMatchObject({ stripeDepositIntentId: firstPi, depositStatus: 'held' });
    // the new hold is for Bob's booking only
    const newPi = stripe.ids().at(-1);
    expect(newPi).not.toBe(firstPi);
    expect(stripe.get(newPi).amount).toBe(32_000);
    const bobBooking = await Message.findOne({ tradePro: bob._id, type: 'approval' }).lean();
    expect(bobBooking).toMatchObject({ stripeDepositIntentId: newPi, depositStatus: 'pending' });
  });

  it('the second deposit is recorded for the second trade pro only', async () => {
    const newPi = await placeDeposit(320);

    expect(await recordOf(ann)).toMatchObject({ min_deposit: 400, stripeDepositIntentId: firstPi });
    expect(await recordOf(bob)).toMatchObject({ min_deposit: 320, stripeDepositIntentId: newPi });
    expect(await Message.countDocuments({ type: 'payment', status: 'deposited' })).toBe(2);
  });

  it('each job is then paid from its own hold', async () => {
    const newPi = await placeDeposit(320);
    stripeMock.paymentIntents.create.mockClear();

    await approve(await hours(ann, 8));
    await approve(await hours(bob, 8));

    expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
    expect(transfers()).toEqual([
      [36_000, 'acct_ann', `ch_${firstPi}`],
      [28_800, 'acct_bob', `ch_${newPi}`],
    ]);
  });

  it('once every booking has its deposit, another one is refused', async () => {
    await placeDeposit(320);
    const before = stripe.ids().length;

    const res = await startDeposit(320);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('deposit_already_held');
    expect(stripe.ids()).toHaveLength(before);
  });

  it('a deposit started and abandoned for the new booking is replaced, not the live one', async () => {
    await startDeposit(320);                         // popup opened, then closed
    const abandoned = stripe.ids().at(-1);

    // The booking's deposit changed meanwhile (the hold must equal what the
    // bookings ask for — fix T31), so the amount differs → a new payment
    await Message.updateOne({ tradePro: bob._id, type: 'approval' }, { $set: { min_deposit: 350 } });
    await startDeposit(350);

    expect(stripe.get(abandoned).status).toBe('canceled');
    expect(stripe.get(firstPi).status).toBe('requires_capture');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('N1 — deposits recorded the old way (one record for the whole project)', () => {
  // Data from before the fix: the hold is on both bookings, but there is one
  // deposit record, under Ann, for the whole $720.
  beforeEach(async () => {
    stripe.add('pi_old', { status: 'requires_capture', amount: 72_000, metadata: { type: 'deposit', contractorId: String(contractor._id) } });
    await booking(ann, { deposit: ANN.deposit, stripeDepositIntentId: 'pi_old', depositStatus: 'held' });
    await booking(bob, { deposit: BOB.deposit, stripeDepositIntentId: 'pi_old', depositStatus: 'held' });
    await createDepositMessage({ contractor, tradePro: ann, site, minDeposit: 720, depositIntentId: 'pi_old', requestedDate: DAY });
    await contractor.updateOne({ stripeDefaultPaymentMethod: 'pm_saved' });
  });

  it('the second trade pro is paid from that deposit — not charged again', async () => {
    const b = await approve(await hours(bob, 8));

    expect(b.status).toBe(200);
    expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
    expect(transfers()).toEqual([[28_800, 'acct_bob', 'ch_pi_old']]);
    expect(await orderOf(bob)).toMatchObject({ deposit_sum: 320, paymentStatus: 'paid' });
  });

  it('…and the first one afterwards, from what is left; nothing is given back early', async () => {
    await approve(await hours(bob, 8));
    const a = await approve(await hours(ann, 8));

    expect(a.status).toBe(200);
    expect(a.body.depositReturned).toBeUndefined();
    expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
    expect(stripeMock.refunds.create).not.toHaveBeenCalled();
    expect(stripeMock.paymentIntents.capture).toHaveBeenCalledOnce();
    expect(await orderOf(ann)).toMatchObject({ deposit_sum: 400, paymentStatus: 'paid' });
  });

  it('only what is really left in the deposit is used: the rest is charged as extra', async () => {
    await approve(await hours(ann, 10));             // $500 of the $720
    const b = await approve(await hours(bob, 8));    // $320 — only $220 left

    expect(b.status).toBe(200);
    expect(charges()).toEqual([10_000]);             // the missing $100, once
    expect(await orderOf(bob)).toMatchObject({ order_sum: 320, deposit_sum: 220 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('N6 — the unused part of a deposit goes back when the job is approved', () => {
  it('hold not charged yet: only what the job needs is charged, the rest is released', async () => {
    await booking(ann, { deposit: 400 });
    const piId = await placeDeposit(400);

    const res = await approve(await hours(ann, 6));  // $300 of the $400

    expect(res.status).toBe(200);
    expect(res.body.depositReturned).toBe(100);
    expect(stripeMock.paymentIntents.capture).toHaveBeenCalledWith(piId, { amount_to_capture: 30_000 });
    expect(stripe.get(piId).received).toBe(30_000);  // the card was charged $300, not $400
    expect(stripeMock.refunds.create).not.toHaveBeenCalled();
    expect(await recordOf(ann)).toMatchObject({ min_deposit: 400, deposit_returned: 100, depositStatus: 'captured' });
    expect(await orderOf(ann)).toMatchObject({ order_sum: 300, deposit_sum: 300, payment_sum: 270, fee_sum: 30, paymentStatus: 'paid' });
    expect(transfers()).toEqual([[27_000, 'acct_ann', `ch_${piId}`]]);
  });

  it('nothing is "returned" when the job uses the whole deposit', async () => {
    await booking(ann, { deposit: 400 });
    await placeDeposit(400);

    const res = await approve(await hours(ann, 8));

    expect(res.body.depositReturned).toBeUndefined();
    expect(await recordOf(ann)).toMatchObject({ deposit_returned: 0 });
  });

  it('two trade pros: the first one\'s unused part is released, the second one\'s part stays', async () => {
    await booking(ann, { deposit: ANN.deposit });
    await booking(bob, { deposit: BOB.deposit });
    const piId = await placeDeposit(720);

    const a = await approve(await hours(ann, 6));    // $300 of Ann's $400

    expect(a.body.depositReturned).toBe(100);
    // $300 for Ann + Bob's whole $320 — a hold can only be charged once
    expect(stripeMock.paymentIntents.capture).toHaveBeenCalledWith(piId, { amount_to_capture: 62_000 });
    expect(await recordOf(bob)).toMatchObject({ min_deposit: 320, deposit_returned: 0 });
  });

  it('hold already charged: the second trade pro\'s unused part is refunded to the card', async () => {
    await booking(ann, { deposit: ANN.deposit });
    await booking(bob, { deposit: BOB.deposit });
    const piId = await placeDeposit(720);
    await approve(await hours(ann, 6));

    const b = await approve(await hours(bob, 5));    // $200 of Bob's $320

    expect(b.status).toBe(200);
    expect(b.body.depositReturned).toBe(120);
    const bobRecord = await recordOf(bob);
    expect(stripeMock.refunds.create).toHaveBeenCalledOnce();
    expect(stripeMock.refunds.create).toHaveBeenCalledWith(
      expect.objectContaining({ payment_intent: piId, amount: 12_000 }),
      { idempotencyKey: `unused-share-${bobRecord._id}-0-12000` });
    expect(bobRecord.deposit_returned).toBe(120);
    // Stripe's books: charged $620, refunded $120 → exactly the two jobs ($300 + $200)
    expect(stripe.get(piId)).toMatchObject({ received: 62_000, refunded: 12_000 });
    expect(transfers()).toEqual([
      [27_000, 'acct_ann', `ch_${piId}`],
      [18_000, 'acct_bob', `ch_${piId}`],
    ]);
  });

  it('a refund that fails is reported — the approval itself stands', async () => {
    await booking(ann, { deposit: ANN.deposit });
    await booking(bob, { deposit: BOB.deposit });
    await placeDeposit(720);
    await approve(await hours(ann, 8));
    stripeMock.refunds.create.mockRejectedValueOnce(new Error('refund refused'));

    const b = await approve(await hours(bob, 5));

    expect(b.status).toBe(200);
    expect(b.body.depositReturned).toBeUndefined();
    expect(b.body.warnings.map((w) => w.stage)).toContain('deposit_refund');
    expect(b.body.warnings.find((w) => w.stage === 'deposit_refund').message).toContain('$120.00');
    expect(await orderOf(bob)).toMatchObject({ paymentStatus: 'paid', deposit_sum: 200 });
    // still on record as not returned, so it is not lost
    expect((await recordOf(bob)).deposit_returned).toBe(0);
  });

  // A job is paid once (tests/api/multiTradeFixT1toT5.test.js, T1): a second
  // hours request for the same pro, project, day and trade used to be approved
  // and charged to the saved card as "extra". It is refused now.
  it('money that went back is not offered again: a second request for the same job shows no deposit left, and is refused', async () => {
    await booking(ann, { deposit: 400 });
    await placeDeposit(400);
    await approve(await hours(ann, 6));              // $300 used, $100 released
    stripeMock.paymentIntents.create.mockClear();

    const page = await request(app).get('/api/contractor/payment-approvals').set(asContractor(contractor));
    expect(page.body.orders).toEqual([]);
    const more = await hours(ann, 2);                // another $100 for the same day
    const list = await request(app).get('/api/contractor/payment-approvals').set(asContractor(contractor));
    expect(list.body.orders[0]).toMatchObject({ order_sum: 100, min_deposit: 400, deposit_remaining: 0, already_paid: true });

    const res = await approve(more);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('hours_already_approved');
    expect(charges()).toEqual([]);                   // the saved card is not charged
    expect(stripeMock.paymentIntents.capture).toHaveBeenCalledOnce();   // the hold is not touched again
  });

  it('money that went back is not offered again: the next day\'s hours on the same deposit are charged as extra', async () => {
    await booking(ann, { deposit: 400 });
    await placeDeposit(400);
    await approve(await hours(ann, 6));              // $300 used, $100 released
    stripeMock.paymentIntents.create.mockClear();

    const more = await hours(ann, 2, '2026-03-03');  // another $100, the day after
    const list = await request(app).get('/api/contractor/payment-approvals').set(asContractor(contractor));
    expect(list.body.orders[0]).toMatchObject({ order_sum: 100, min_deposit: 400, deposit_remaining: 0, already_paid: false });

    const res = await approve(more);

    expect(res.status).toBe(200);
    expect(charges()).toEqual([10_000]);             // saved card, the full $100
    expect(stripeMock.paymentIntents.capture).toHaveBeenCalledOnce();   // the hold is not touched again
  });

  it('Quick Search job (no project): the unused part goes back as well', async () => {
    const direct = await Message.create({
      tradePro: ann._id, site: null, contractor: contractor._id, requestedDate: DAY, tradeName: 'Painter',
      type: 'worker_offer', status: 'approved', senderType: 'trade', min_deposit: 400,
    });
    const started = await request(app).post('/api/stripe/create-deposit-intent').set(asContractor(contractor))
      .send({ messageId: String(direct._id), amount: 400 });
    expect(started.status).toBe(200);
    const piId = stripe.ids().at(-1);
    stripe.authorize(piId);
    await request(app).post('/api/contractor/deposit-confirmed').set(asContractor(contractor))
      .send({ messageId: String(direct._id), paymentIntentId: piId }).expect(200);

    const pending = await createPendingPaymentMessage({ contractor, tradePro: ann, site: null, actualHours: 6, date: DAY });
    const res = await approve(pending);

    expect(res.status).toBe(200);
    expect(res.body.depositReturned).toBe(100);
    expect(stripe.get(piId).received).toBe(30_000);
  });

  it('a deposit that is not tied to this job\'s date keeps its money for the other days', async () => {
    // older record: no date on it
    stripe.add('pi_dep', { status: 'requires_capture', amount: 100_000, metadata: { type: 'deposit' } });
    await createDepositMessage({ contractor, tradePro: ann, site, minDeposit: 1000, depositIntentId: 'pi_dep' });

    const first  = await approve(await hours(ann, 8, '2026-03-02'));
    const second = await approve(await hours(ann, 8, '2026-03-03'));

    expect([first.status, second.status]).toEqual([200, 200]);
    expect(first.body.depositReturned).toBeUndefined();
    expect(stripeMock.paymentIntents.capture).toHaveBeenCalledWith('pi_dep', { amount_to_capture: 100_000 });
    expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();   // day two is paid from the same deposit
    expect(stripeMock.refunds.create).not.toHaveBeenCalled();
  });
});
