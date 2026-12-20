import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import WorkHoursOrder from '../../models/WorkHoursOrder.js';
import Message        from '../../models/Message.js';
import TradePro       from '../../models/TradePro.js';
import Receipt        from '../../models/Receipt.js';
import { stripeMock } from '../mocks/stripe.js';
import { useStripeLedger } from '../helpers/stripeLedger.js';
import {
  createContractor, createTradePro, createSite,
  createPendingPaymentMessage, createDepositMessage, asContractor, asTrade,
} from '../helpers/factories.js';

/**
 * Approving a trade pro's hours — the ways the contractor could be charged
 * twice, charged the wrong amount, or told "approved" when nothing was paid.
 *
 *  N2  the same approval sent twice at the same moment was paid twice
 *  N3  an extra payment made in the popup was forgotten when the follow-up
 *      call failed → the next "Approve" charged the contractor again
 *  N4  the deposit could not be charged, but the approval said "success"
 *  N5  an extra amount under $0.50 could never be approved (card minimum)
 *  N7  the amount could change after the contractor confirmed it
 *  N8  the payout went out but the record of it was lost → "unpaid" for ever
 */

const DAY = '2026-03-02';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let stripe, contractor, site, pro;

const approve = (msg, body = {}) =>
  request(app).patch(`/api/contractor/payment-approvals/${msg._id}`).set(asContractor(contractor))
    .send({ status: 'approved', ...body });
const reject = (msg) =>
  request(app).patch(`/api/contractor/payment-approvals/${msg._id}`).set(asContractor(contractor))
    .send({ status: 'rejected' });

const hours     = (actualHours = 8, extra = {}) =>
  createPendingPaymentMessage({ contractor, tradePro: pro, site, actualHours, date: DAY, ...extra });
const theOrder  = () => WorkHoursOrder.findOne({ trade_id: pro._id }).lean();
const transfers = () => stripeMock.transfers.create.mock.calls.map(([t]) => [t.amount, t.source_transaction]);
const charges   = () => stripeMock.paymentIntents.create.mock.calls.map(([p]) => p.amount);
const reload    = (msg) => Message.findById(msg._id).lean();

/** A deposit for this job's day, already held on the card. */
async function deposit(dollars, piId = 'pi_dep') {
  stripe.add(piId, { status: 'requires_capture', amount: Math.round(dollars * 100), metadata: { type: 'deposit', contractorId: String(contractor._id) } });
  return createDepositMessage({
    contractor, tradePro: pro, site, minDeposit: dollars, depositIntentId: piId,
    requestedDate: DAY, deposit_returned: 0,
  });
}
const savedCard = () => contractor.updateOne({ stripeCustomerId: 'cus_test', stripeDefaultPaymentMethod: 'pm_saved' });

beforeEach(async () => {
  stripe     = useStripeLedger();
  contractor = await createContractor();
  site       = await createSite(contractor);
  pro        = await createTradePro({ hourlyRate: 50, stripeAccountId: 'acct_pro' });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('N2 — one request is approved (and paid) once', () => {
  it('the same approval sent twice at the same moment: one goes through, the other is told to wait', async () => {
    await deposit(400);
    const pending = await hours(8);
    // Stripe takes a moment — this is the window in which both used to pass
    const capture = stripeMock.paymentIntents.capture.getMockImplementation();
    stripeMock.paymentIntents.capture.mockImplementation(async (...a) => { await sleep(200); return capture(...a); });

    const [a, b] = await Promise.all([approve(pending), approve(pending)]);

    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const refused = a.status === 409 ? a : b;
    expect(refused.body.code).toBe('approval_in_progress');
    expect(refused.body.message).toMatch(/will not be paid twice/i);

    expect(await WorkHoursOrder.countDocuments()).toBe(1);
    expect(stripeMock.paymentIntents.capture).toHaveBeenCalledOnce();
    expect(transfers()).toEqual([[36_000, 'ch_pi_dep']]);
    expect(await Message.countDocuments({ type: 'payment', status: 'approved' })).toBe(1);
  });

  it('three at once, extra payment by saved card: charged once', async () => {
    await savedCard();
    const pending = await hours(8);                  // no deposit → $400 on the saved card
    const create = stripeMock.paymentIntents.create.getMockImplementation();
    stripeMock.paymentIntents.create.mockImplementation(async (...a) => { await sleep(200); return create(...a); });

    const results = await Promise.all([approve(pending), approve(pending), approve(pending)]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(charges()).toEqual([40_000]);
    expect(stripeMock.transfers.create).toHaveBeenCalledOnce();
    expect(await WorkHoursOrder.countDocuments()).toBe(1);
  });

  it('approve and reject at the same moment: only one of them happens', async () => {
    await deposit(400);
    const pending = await hours(8);
    const capture = stripeMock.paymentIntents.capture.getMockImplementation();
    stripeMock.paymentIntents.capture.mockImplementation(async (...a) => { await sleep(200); return capture(...a); });

    const [a, r] = await Promise.all([approve(pending), reject(pending)]);

    expect([a.status, r.status].sort()).toEqual([200, 409]);
    const outcomes = await Message.find({ type: 'payment', status: { $in: ['approved', 'rejected'] } }).lean();
    expect(outcomes).toHaveLength(1);
  });

  it('a request that is being processed right now cannot be started again', async () => {
    await deposit(400);
    const pending = await hours(8);
    await Message.collection.updateOne({ _id: pending._id }, { $set: { processingAt: new Date() } });

    const res = await approve(pending);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('approval_in_progress');
    expect(stripeMock.paymentIntents.capture).not.toHaveBeenCalled();
    expect(await WorkHoursOrder.countDocuments()).toBe(0);
  });

  it('an attempt that died half-way does not block the request for ever', async () => {
    await deposit(400);
    const pending = await hours(8);
    await Message.collection.updateOne({ _id: pending._id }, { $set: { processingAt: new Date(Date.now() - 3 * 60 * 1000) } });

    const res = await approve(pending);

    expect(res.status).toBe(200);
    expect(await WorkHoursOrder.countDocuments()).toBe(1);
  });

  it('the request is free again after an answer that approved nothing', async () => {
    const pending = await hours(8);                  // no deposit, no saved card → payment popup

    const first = await approve(pending);
    expect(first.status).toBe(402);
    expect((await reload(pending)).processingAt ?? null).toBeNull();

    const second = await approve(pending);           // not 409
    expect(second.status).toBe(402);
  });

  it('the request is free again after a server error', async () => {
    await deposit(400);
    const pending = await hours(8);
    const spy = vi.spyOn(WorkHoursOrder, 'create').mockRejectedValueOnce(new Error('database down'));
    try {
      expect((await approve(pending)).status).toBe(500);
    } finally { spy.mockRestore(); }

    expect((await reload(pending)).processingAt ?? null).toBeNull();
  });

  it('an order that already exists for the request is returned — nothing is paid again', async () => {
    // An earlier attempt created the order and stopped before removing the request
    await deposit(400);
    const pending  = await hours(8);
    const existing = await WorkHoursOrder.create({
      contractor_id: contractor._id, trade_id: pro._id, site_id: site._id, date: DAY,
      actual_hours: 8, hourly_rate: 50, workers_no: 1, status: 'approved',
      paymentRequestId: pending._id, payment_sum: 360, fee_sum: 40, transferred_sum: 360, paymentStatus: 'paid',
    });

    const res = await approve(pending);

    expect(res.status).toBe(200);
    expect(String(res.body.order._id)).toBe(String(existing._id));
    expect(await WorkHoursOrder.countDocuments()).toBe(1);
    expect(stripeMock.paymentIntents.capture).not.toHaveBeenCalled();
    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
    expect(await reload(pending)).toBeNull();
  });

  it('the database itself refuses a second order for the same request', async () => {
    await WorkHoursOrder.init();                     // make sure the unique index is built
    const pending = await hours(8);
    const order = () => WorkHoursOrder.create({
      contractor_id: contractor._id, trade_id: pro._id, site_id: site._id, date: DAY,
      actual_hours: 8, hourly_rate: 50, status: 'approved', paymentRequestId: pending._id,
    });
    await order();
    await expect(order()).rejects.toThrow(/duplicate key/i);
    // orders without a request (older data, other routes) are not affected
    await WorkHoursOrder.create({ contractor_id: contractor._id, trade_id: pro._id, date: DAY, actual_hours: 1, hourly_rate: 50 });
    await WorkHoursOrder.create({ contractor_id: contractor._id, trade_id: pro._id, date: DAY, actual_hours: 1, hourly_rate: 50 });
  });

  it('an id that is not an id is a plain "not found"', async () => {
    const res = await request(app).patch('/api/contractor/payment-approvals/not-an-id').set(asContractor(contractor)).send({ status: 'approved' });
    expect(res.status).toBe(404);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('N3 — an extra payment is never taken twice', () => {
  it('the popup payment is remembered on the request', async () => {
    const pending = await hours(8);                  // no deposit → the whole $400 in the popup

    const res = await approve(pending);

    expect(res.status).toBe(402);
    expect(res.body).toMatchObject({ needsOverage: true, overageAmount: 400 });
    expect((await reload(pending)).overageIntentId).toBe(res.body.piId);
  });

  it('opening the popup again shows the SAME payment, not a new one', async () => {
    const pending = await hours(8);
    const first = await approve(pending);

    const second = await approve(pending);

    expect(second.status).toBe(402);
    expect(second.body.piId).toBe(first.body.piId);
    expect(second.body.clientSecret).toBe(first.body.clientSecret);
    expect(stripeMock.paymentIntents.create).toHaveBeenCalledOnce();
  });

  it('paid in the popup, the follow-up call never arrived → the next Approve uses that payment', async () => {
    const pending = await hours(8);
    const { body: { piId } } = await approve(pending);
    stripe.pay(piId);                                // the card was charged $400…
    // …and the page lost the answer (network error, tab closed, reload)

    const res = await approve(pending);              // no overagePiId in the body

    expect(res.status).toBe(200);
    expect(stripeMock.paymentIntents.create).toHaveBeenCalledOnce();   // the bug: a second $400 charge
    expect(await theOrder()).toMatchObject({ stripeOveragePaymentIntentId: piId, paymentStatus: 'paid', order_sum: 400 });
    expect(transfers()).toEqual([[36_000, `ch_${piId}`]]);
    expect(stripeMock.refunds.create).not.toHaveBeenCalled();
  });

  it('saved card charged, then the deposit could not be charged → the retry does not charge the card again', async () => {
    await savedCard();
    await deposit(100);
    const pending = await hours(8);                  // $400: $100 deposit + $300 extra
    stripeMock.paymentIntents.capture.mockRejectedValueOnce(new Error('capture failed'));

    const first = await approve(pending);
    expect(first.status).toBe(502);
    expect(charges()).toEqual([30_000]);

    const second = await approve(pending);

    expect(second.status).toBe(200);
    expect(charges()).toEqual([30_000]);             // still one charge
    expect(transfers()).toEqual([[10_000, 'ch_pi_dep'], [26_000, 'ch_pi_new_1']]);
    expect(await WorkHoursOrder.countDocuments()).toBe(1);
  });

  it('a payment Stripe is still processing: wait — no second payment is started', async () => {
    const pending = await hours(8);
    const { body: { piId } } = await approve(pending);
    stripe.set(piId, { status: 'processing' });

    const res = await approve(pending);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('payment_processing');
    expect(stripeMock.paymentIntents.create).toHaveBeenCalledOnce();
    expect(await WorkHoursOrder.countDocuments()).toBe(0);
  });

  it('the request is rejected after the contractor paid → the payment goes back to the card', async () => {
    const pending = await hours(8);
    const { body: { piId } } = await approve(pending);
    stripe.pay(piId);

    const res = await reject(pending);

    expect(res.status).toBe(200);
    expect(stripeMock.refunds.create).toHaveBeenCalledOnce();
    expect(stripeMock.refunds.create).toHaveBeenCalledWith(
      expect.objectContaining({ payment_intent: piId }),
      { idempotencyKey: `overage-return-${piId}` });
    expect(stripe.get(piId).refunded).toBe(40_000);
    expect(await WorkHoursOrder.countDocuments()).toBe(0);
  });

  it('the request is rejected with an unpaid popup payment → that payment is cancelled', async () => {
    const pending = await hours(8);
    const { body: { piId } } = await approve(pending);

    await reject(pending);

    expect(stripe.get(piId).status).toBe('canceled');
    expect(stripeMock.refunds.create).not.toHaveBeenCalled();
  });

  it('the amount changed before the popup was paid → the old payment is cancelled, a new one is made', async () => {
    const pending = await hours(8);
    const first = await approve(pending);
    await TradePro.findByIdAndUpdate(pro._id, { 'trades.0.hourlyRate': 60 });   // $400 → $480

    const second = await approve(pending);

    expect(second.status).toBe(402);
    expect(second.body.overageAmount).toBe(480);
    expect(second.body.piId).not.toBe(first.body.piId);
    expect(stripe.get(first.body.piId).status).toBe('canceled');
    expect((await reload(pending)).overageIntentId).toBe(second.body.piId);
  });

  it('the amount changed AFTER the popup was paid → that payment is refunded, never kept on the side', async () => {
    const pending = await hours(8);
    const first = await approve(pending);
    stripe.pay(first.body.piId);                     // paid $400
    await TradePro.findByIdAndUpdate(pro._id, { 'trades.0.hourlyRate': 60 });   // now $480 is due

    const second = await approve(pending);

    expect(second.status).toBe(402);
    expect(second.body.overageAmount).toBe(480);
    expect(stripe.get(first.body.piId).refunded).toBe(40_000);
    expect(await WorkHoursOrder.countDocuments()).toBe(0);
  });

  it('a payment that is no longer needed (the deposit now covers the job) is given back', async () => {
    const pending = await hours(8);
    const { body: { piId } } = await approve(pending);
    stripe.pay(piId);                                // paid $400 for the job…
    await deposit(400);                              // …and a deposit for it shows up as well

    const res = await approve(pending);

    expect(res.status).toBe(200);
    expect(stripe.get(piId).refunded).toBe(40_000);  // not paid twice
    expect(await theOrder()).toMatchObject({ deposit_sum: 400, stripeOveragePaymentIntentId: null, paymentStatus: 'paid' });
    expect(transfers()).toEqual([[36_000, 'ch_pi_dep']]);
  });

  it('a payment made for ANOTHER request is not accepted, and nothing is charged for it', async () => {
    const other   = await hours(8, { requestedDate: '2026-03-03' });
    const { body: { piId } } = await approve(other);
    stripe.pay(piId);
    const pending = await hours(8);

    const res = await approve(pending, { overagePiId: piId });

    expect(res.status).toBe(402);
    expect(res.body.code).toBe('payment_not_verified');
    expect(await WorkHoursOrder.countDocuments()).toBe(0);
    expect(stripe.get(piId).refunded).toBe(0);       // the other job's payment is left alone
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('N4 — nothing is approved until the deposit is really charged', () => {
  it('capture fails → not approved, request still waiting, nothing sent', async () => {
    await deposit(400);
    const pending = await hours(8);
    stripeMock.paymentIntents.capture.mockRejectedValueOnce(new Error('capture failed'));

    const res = await approve(pending);

    expect(res.status).toBe(502);
    expect(res.body.code).toBe('deposit_capture_failed');
    expect(await WorkHoursOrder.countDocuments()).toBe(0);
    expect(await Message.countDocuments({ type: 'payment', status: 'approved' })).toBe(0);
    expect(await reload(pending)).toMatchObject({ status: 'pending' });
    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
  });

  it('…and the contractor can approve again', async () => {
    await deposit(400);
    const pending = await hours(8);
    stripeMock.paymentIntents.capture.mockRejectedValueOnce(new Error('capture failed'));
    await approve(pending);

    const res = await approve(pending);

    expect(res.status).toBe(200);
    expect(transfers()).toEqual([[36_000, 'ch_pi_dep']]);
    expect(await theOrder()).toMatchObject({ paymentStatus: 'paid', deposit_sum: 400 });
  });

  it('a failed capture gives the same amounts on the retry (unused part still released once)', async () => {
    await deposit(400);
    const pending = await hours(6);                  // $300 of $400
    stripeMock.paymentIntents.capture.mockRejectedValueOnce(new Error('capture failed'));
    await approve(pending);

    const res = await approve(pending);

    expect(res.status).toBe(200);
    expect(stripeMock.paymentIntents.capture).toHaveBeenLastCalledWith('pi_dep', { amount_to_capture: 30_000 });
    expect(stripe.get('pi_dep').received).toBe(30_000);
    expect(await theOrder()).toMatchObject({ order_sum: 300, deposit_sum: 300 });
    expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
  });

  it('the deposit cannot be checked with Stripe → nothing is approved on a guess', async () => {
    await deposit(400);
    const pending = await hours(8);
    stripeMock.paymentIntents.retrieve.mockRejectedValueOnce(new Error('Stripe is unreachable'));

    const res = await approve(pending);

    expect(res.status).toBe(502);
    expect(res.body.code).toBe('deposit_check_failed');
    expect(await WorkHoursOrder.countDocuments()).toBe(0);
    expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();   // not charged in full "just in case"
    expect(await reload(pending)).toMatchObject({ status: 'pending' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('N5 — an extra amount under the card minimum ($0.50)', () => {
  beforeEach(() => TradePro.findByIdAndUpdate(pro._id, { 'trades.0.hourlyRate': 40 }));

  it('8.01h × $40 against a $320 deposit ($0.40 extra) can be approved — the $0.40 is not billed', async () => {
    await deposit(320);
    const pending = await hours(8.01);               // $320.40

    const res = await approve(pending);

    expect(res.status).toBe(200);                    // was: Stripe refused the $0.40 charge, every time
    expect(res.body.warnings).toBeUndefined();
    expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
    expect(stripeMock.paymentIntents.capture).toHaveBeenCalledWith('pi_dep', { amount_to_capture: 32_000 });
    // The contractor pays $320. The trade pro still gets 90% of the full
    // $320.40 — the $0.40 comes out of TradeLink's fee.
    expect(await theOrder()).toMatchObject({
      order_sum: 320, waived_sum: 0.4, deposit_sum: 320, payment_sum: 288.36, fee_sum: 31.64, paymentStatus: 'paid',
    });
    expect(transfers()).toEqual([[28_836, 'ch_pi_dep']]);
  });

  it('the approvals list and the trade pro\'s "approved" message carry the billed amount', async () => {
    await deposit(320);
    await approve(await hours(8.01));

    const approved = await Message.findOne({ type: 'payment', status: 'approved' }).lean();
    expect(approved.order_sum).toBe(320);
  });

  it('exactly $0.50 extra is charged as usual', async () => {
    await deposit(319.5);
    const pending = await hours(8);                  // $320.00

    const res = await approve(pending);

    expect(res.status).toBe(402);
    expect(res.body).toMatchObject({ needsOverage: true, overageAmount: 0.5 });
    expect(charges()).toEqual([50]);
  });

  it('$0.49 extra is not', async () => {
    await deposit(319.51);
    const res = await approve(await hours(8));

    expect(res.status).toBe(200);
    expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
    expect(await theOrder()).toMatchObject({ order_sum: 319.51, waived_sum: 0.49, payment_sum: 288 });
  });

  it('a whole job under $0.50 with no deposit is closed with nothing billed, not left "unpaid"', async () => {
    const pending = await hours(0.01);               // $0.40

    const res = await approve(pending);

    expect(res.status).toBe(200);
    expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
    expect(await theOrder()).toMatchObject({ order_sum: 0, waived_sum: 0.4, payment_sum: 0, paymentStatus: 'paid' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('N7 — the amount approved is the amount the contractor saw', () => {
  it('the rate changed since the page was loaded → nothing approved, the new total is returned', async () => {
    await deposit(400);
    await savedCard();
    const pending = await hours(8);                  // page shows $400
    await TradePro.findByIdAndUpdate(pro._id, { 'trades.0.hourlyRate': 60 });

    const res = await approve(pending, { expectedSum: 400 });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'amount_changed', order_sum: 480, hourly_rate: 60 });
    expect(res.body.message).toMatch(/nothing was approved/i);
    expect(await WorkHoursOrder.countDocuments()).toBe(0);
    expect(stripeMock.paymentIntents.capture).not.toHaveBeenCalled();
    expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();   // was: the extra $80 charged silently
    expect(await reload(pending)).toMatchObject({ status: 'pending' });
  });

  it('confirming the new total approves it', async () => {
    await deposit(400);
    await savedCard();
    const pending = await hours(8);
    await TradePro.findByIdAndUpdate(pro._id, { 'trades.0.hourlyRate': 60 });

    const res = await approve(pending, { expectedSum: 480 });

    expect(res.status).toBe(200);
    expect(await theOrder()).toMatchObject({ order_sum: 480, hourly_rate: 60 });
  });

  it('the total is unchanged → approved as usual', async () => {
    await deposit(400);
    const res = await approve(await hours(8), { expectedSum: 400 });
    expect(res.status).toBe(200);
  });

  it('a lower total is not approved silently either', async () => {
    await deposit(400);
    const pending = await hours(8);
    await TradePro.findByIdAndUpdate(pro._id, { 'trades.0.hourlyRate': 45 });

    const res = await approve(pending, { expectedSum: 400 });

    expect(res.status).toBe(409);
    expect(res.body.order_sum).toBe(360);
  });

  it('rejecting never depends on the amount', async () => {
    const pending = await hours(8);
    await TradePro.findByIdAndUpdate(pro._id, { 'trades.0.hourlyRate': 60 });
    const res = await request(app).patch(`/api/contractor/payment-approvals/${pending._id}`).set(asContractor(contractor))
      .send({ status: 'rejected', expectedSum: 400 });
    expect(res.status).toBe(200);
  });

  it('a page that sends no total (older version) still works', async () => {
    await deposit(400);
    expect((await approve(await hours(8))).status).toBe(200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('N8 — a payout is never lost from the records', () => {
  const payout = () => request(app).post('/api/trade/wallet/payout').set(asTrade(pro)).send({});
  const walletReady = (cents) => {
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [{ id: 'ba_1', last4: '6789', bank_name: 'STRIPE TEST BANK', status: 'new' }] });
    stripeMock.balance.retrieve.mockResolvedValue({ available: [{ amount: cents, currency: 'usd' }], pending: [{ amount: 0, currency: 'usd' }] });
  };
  const ago = (ms) => new Date(Date.now() - ms);

  /** Approves a $400 job while the write that records the payout fails every time. */
  async function approvedButNotRecorded() {
    await deposit(400);
    const pending = await hours(8);
    const real = WorkHoursOrder.findByIdAndUpdate.bind(WorkHoursOrder);
    const spy  = vi.spyOn(WorkHoursOrder, 'findByIdAndUpdate').mockImplementation((id, update, ...rest) =>
      (update && 'paymentStatus' in update ? Promise.reject(new Error('database write failed')) : real(id, update, ...rest)));
    let res;
    try { res = await approve(pending); } finally { spy.mockRestore(); }
    return res;
  }

  it('the order is created WITH its amounts — before any money is sent', async () => {
    await deposit(400);
    const pending = await hours(8);
    let seenAtTransfer = null;
    const transfer = stripeMock.transfers.create.getMockImplementation();
    stripeMock.transfers.create.mockImplementation(async (...a) => {
      seenAtTransfer = await WorkHoursOrder.findOne({ trade_id: pro._id }).lean();
      return transfer(...a);
    });

    await approve(pending);

    expect(seenAtTransfer).toMatchObject({
      status: 'approved', paymentStatus: 'pending', order_sum: 400, payment_sum: 360, fee_sum: 40,
      transferred_sum: 0, deposit_sum: 400, stripePaymentIntentId: 'pi_dep',
    });
    expect(String(seenAtTransfer.paymentRequestId)).toBe(String(pending._id));
    expect(seenAtTransfer.settlingAt).toBeInstanceOf(Date);
    // …and once everything is recorded, the "being settled" mark is gone
    expect(await theOrder()).toMatchObject({ paymentStatus: 'paid', transferred_sum: 360, settlingAt: null });
  });

  it('money sent, record not updated → the approval says so, and the order still has its amounts', async () => {
    const res = await approvedButNotRecorded();

    expect(res.status).toBe(200);
    expect(res.body.warnings.map((w) => w.stage)).toEqual(['record_update']);
    expect(stripeMock.transfers.create).toHaveBeenCalledOnce();
    // was: paymentStatus 'unpaid', no payment_sum — invisible to the wallet, for good
    expect(await theOrder()).toMatchObject({
      status: 'approved', paymentStatus: 'pending', payment_sum: 360, fee_sum: 40, deposit_sum: 400, stripePaymentIntentId: 'pi_dep',
    });
    // no receipt claims anything yet
    expect(await Receipt.countDocuments()).toBe(0);
  });

  it('the wallet then finds the transfer at Stripe and puts the record right — nothing is sent twice', async () => {
    await approvedButNotRecorded();
    const order = await theOrder();
    await WorkHoursOrder.collection.updateOne({ _id: order._id }, { $set: { settlingAt: ago(3 * 60 * 1000) } });
    stripeMock.transfers.list.mockResolvedValue({ has_more: false, data: [
      { id: 'tr_real', amount: 36_000, amount_reversed: 0, source_transaction: 'ch_pi_dep', metadata: { orderId: String(order._id) } },
    ] });
    walletReady(36_000);
    stripeMock.transfers.create.mockClear();

    const res = await payout();

    expect(res.status).toBe(200);
    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
    expect(await theOrder()).toMatchObject({ paymentStatus: 'paid', transferred_sum: 360, stripeTransferId: 'tr_real' });
    expect(await Receipt.countDocuments()).toBe(2);   // the receipts both sides were promised
  });

  it('a Payout pressed WHILE the approval is still sending the money does not send it a second time', async () => {
    // The order exists with its amounts, the approval's transfer is on its way
    // and Stripe's transfer list does not show it yet.
    stripe.add('pi_paid', { status: 'succeeded', amount: 40_000, metadata: { contractorId: String(contractor._id) } });
    const order = await WorkHoursOrder.create({
      contractor_id: contractor._id, trade_id: pro._id, site_id: site._id, date: DAY,
      actual_hours: 8, hourly_rate: 50, workers_no: 1, status: 'approved',
      stripeOveragePaymentIntentId: 'pi_paid', deposit_sum: 0,
      payment_sum: 360, fee_sum: 40, transferred_sum: 0, paymentStatus: 'pending', settlingAt: new Date(),
    });
    walletReady(0);

    await payout();
    expect(stripeMock.transfers.create).not.toHaveBeenCalled();

    // An approval that died: after a while the wallet does deliver it
    await WorkHoursOrder.collection.updateOne({ _id: order._id }, { $set: { settlingAt: ago(3 * 60 * 1000) } });
    await payout();
    expect(stripeMock.transfers.create).toHaveBeenCalledOnce();
    expect(stripeMock.transfers.create.mock.calls[0][0]).toMatchObject({ amount: 36_000, source_transaction: 'ch_pi_paid' });
  });
});
