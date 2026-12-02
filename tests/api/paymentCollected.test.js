import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Message from '../../models/Message.js';
import WorkHoursOrder from '../../models/WorkHoursOrder.js';
import { stripeMock } from '../mocks/stripe.js';
import {
  createContractor, createTradePro, createSite, createDepositMessage,
  createPendingPaymentMessage, asContractor, asTrade,
} from '../helpers/factories.js';

/**
 * Money only moves for work the contractor has actually paid for.
 *
 *  1. Approval: the payment id sent by the contractor's browser is verified with
 *     Stripe (paid, enough, theirs, for this job, not used before). It used to be
 *     taken on trust, so an unpaid or made-up id approved the work for free.
 *  2. Wallet: owed job money is delivered only when Stripe confirms the job was
 *     paid in full. It used to fall back to TradeLink's own balance.
 */

// 8h × $50 × 1 worker = $400; 10% fee (tests/setup.js) ⇒ $360 to the trade pro
const DUE = 40_000;
const PAY = 36_000;
const BANK = { id: 'ba_1', last4: '6789', bank_name: 'STRIPE TEST BANK', status: 'new' };

const approve = (c, msg, body = {}) =>
  request(app).patch(`/api/contractor/payment-approvals/${msg._id}`).set(asContractor(c)).send({ status: 'approved', ...body });

/** Routes paymentIntents.retrieve by id; unknown ids behave like Stripe ("No such payment_intent"). */
function stripeKnows(byId) {
  stripeMock.paymentIntents.retrieve.mockImplementation(async (id) => {
    if (!byId[id]) throw new Error(`No such payment_intent: '${id}'`);
    return { id, ...byId[id] };
  });
}
const paid = ({ cents = DUE, contractor, request: req, site, charge = 'ch_paid', ...extra }) => ({
  status: 'succeeded', latest_charge: charge, amount: cents, amount_received: cents,
  metadata: {
    ...(contractor && { contractorId: String(contractor._id) }),
    ...(req        && { paymentRequestId: String(req._id) }),
    ...(site       && { siteId: String(site._id) }),
  },
  ...extra,
});

// ─────────────────────────────────────────────────────────────────────────────
describe('approval verifies the contractor\'s payment with Stripe', () => {
  /** A $400 job with no deposit — the whole amount has to be paid at approval. */
  async function job() {
    const c  = await createContractor();                         // no saved card → popup flow
    const tp = await createTradePro({ stripeAccountId: 'acct_w' });
    const site = await createSite(c);
    const pending = await createPendingPaymentMessage({ contractor: c, tradePro: tp, site });
    return { c, tp, site, pending };
  }
  const nothingHappened = async (pending) => {
    expect(await WorkHoursOrder.countDocuments()).toBe(0);
    expect(await Message.findById(pending._id)).not.toBeNull();   // request still waiting
    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
  };

  it('asks for payment and ties the new payment to this exact request', async () => {
    const { c, pending } = await job();
    const res = await approve(c, pending);

    expect(res.status).toBe(402);
    expect(res.body).toMatchObject({ needsOverage: true, overageAmount: 400, piId: 'pi_test_created' });
    expect(stripeMock.paymentIntents.create.mock.calls[0][0].metadata).toMatchObject({
      contractorId: String(c._id), paymentRequestId: String(pending._id),
    });
  });

  it('refuses the payment id it just handed out if it was never paid', async () => {
    const { c, pending } = await job();
    const first = await approve(c, pending);
    stripeKnows({ [first.body.piId]: { status: 'requires_payment_method', latest_charge: null, amount: DUE,
      metadata: { contractorId: String(c._id), paymentRequestId: String(pending._id) } } });

    const res = await approve(c, pending, { overagePiId: first.body.piId });

    expect(res.status).toBe(402);
    expect(res.body.code).toBe('payment_not_verified');
    expect(res.body.needsOverage).toBeUndefined();
    await nothingHappened(pending);
  });

  it('refuses a made-up payment id', async () => {
    const { c, pending } = await job();
    stripeKnows({});
    const res = await approve(c, pending, { overagePiId: 'pi_made_up' });
    expect(res.status).toBe(402);
    await nothingHappened(pending);
  });

  it.each([
    ['someone else\'s payment',            ({ other, pending })    => paid({ contractor: other, request: pending })],
    ['a payment made for a different job', ({ c, otherRequest })   => paid({ contractor: c, request: otherRequest })],
    ['a payment smaller than what is due', ({ c, pending })        => paid({ contractor: c, request: pending, cents: DUE - 1 })],
    ['a deposit presented as the payment', ({ c, pending })        => paid({ contractor: c, request: pending, metadata: { contractorId: String(c._id), type: 'deposit' } })],
    ['a payment with no owner recorded',   ()                      => paid({})],
  ])('refuses %s', async (_name, build) => {
    const { c, tp, site, pending } = await job();
    const other        = await createContractor();
    const otherRequest = await createPendingPaymentMessage({ contractor: c, tradePro: tp, site, date: '2026-03-09' });
    stripeKnows({ pi_x: build({ c, other, pending, otherRequest }) });

    const res = await approve(c, pending, { overagePiId: 'pi_x' });

    expect(res.status).toBe(402);
    expect(res.body.code).toBe('payment_not_verified');
    await nothingHappened(pending);
  });

  it('refuses a payment another work order has already used', async () => {
    const { c, tp, site, pending } = await job();
    await WorkHoursOrder.create({
      contractor_id: c._id, trade_id: tp._id, site_id: site._id, date: '2026-02-01', actual_hours: 8, hourly_rate: 50,
      status: 'approved', stripeOveragePaymentIntentId: 'pi_x',
    });
    stripeKnows({ pi_x: paid({ contractor: c, site }) });   // genuine, paid — but spent

    const res = await approve(c, pending, { overagePiId: 'pi_x' });
    expect(res.status).toBe(402);
    expect(await WorkHoursOrder.countDocuments()).toBe(1);
  });

  it('refuses an id that is really a deposit hold on record', async () => {
    const { c, tp, site, pending } = await job();
    const otherSite = await createSite(c);
    await createDepositMessage({ contractor: c, tradePro: tp, site: otherSite, depositIntentId: 'pi_dep_other' });
    stripeKnows({ pi_dep_other: paid({ contractor: c, site }) });

    expect((await approve(c, pending, { overagePiId: 'pi_dep_other' })).status).toBe(402);
    await nothingHappened(pending);
  });

  it('gives the same answer whatever the reason', async () => {
    const { c, pending } = await job();
    const other = await createContractor();
    stripeKnows({ pi_theirs: paid({ contractor: other, request: pending }) });

    const unknown = await approve(c, pending, { overagePiId: 'pi_nope' });
    const foreign = await approve(c, pending, { overagePiId: 'pi_theirs' });
    expect(unknown.body).toEqual(foreign.body);
  });

  it('ignores a non-text payment id and simply asks for payment', async () => {
    const { c, pending } = await job();
    const res = await approve(c, pending, { overagePiId: { $ne: null } });
    expect(res.status).toBe(402);
    expect(res.body.needsOverage).toBe(true);
    await nothingHappened(pending);
  });

  it('accepts a genuine payment: approves, pays from that charge, records it', async () => {
    const { c, tp, pending } = await job();
    stripeKnows({ pi_real: paid({ contractor: c, request: pending, charge: 'ch_real' }) });

    const res = await approve(c, pending, { overagePiId: 'pi_real' });

    expect(res.status).toBe(200);
    expect(stripeMock.transfers.create).toHaveBeenCalledOnce();
    expect(stripeMock.transfers.create.mock.calls[0][0]).toMatchObject({ amount: PAY, destination: 'acct_w', source_transaction: 'ch_real' });
    const order = await WorkHoursOrder.findOne({ trade_id: tp._id }).lean();
    expect(order).toMatchObject({ status: 'approved', paymentStatus: 'paid', stripeOveragePaymentIntentId: 'pi_real' });
  });

  it('accepts a payment made just before this change (tied to the project, not the request)', async () => {
    const { c, site, pending } = await job();
    stripeKnows({ pi_legacy: paid({ contractor: c, site }) });
    expect((await approve(c, pending, { overagePiId: 'pi_legacy' })).status).toBe(200);
  });

  it('…but not if that older payment was for another project', async () => {
    const { c, pending } = await job();
    const otherSite = await createSite(c);
    stripeKnows({ pi_legacy: paid({ contractor: c, site: otherSite }) });
    expect((await approve(c, pending, { overagePiId: 'pi_legacy' })).status).toBe(402);
  });

  it('a saved-card charge that did not complete is not treated as paid', async () => {
    const c  = await createContractor({ stripeCustomerId: 'cus_1', stripeDefaultPaymentMethod: 'pm_1' });
    const tp = await createTradePro({ stripeAccountId: 'acct_w' });
    const site = await createSite(c);
    const pending = await createPendingPaymentMessage({ contractor: c, tradePro: tp, site });
    stripeMock.paymentIntents.create
      .mockResolvedValueOnce({ id: 'pi_slow', status: 'processing', latest_charge: null })
      .mockResolvedValueOnce({ id: 'pi_popup', status: 'requires_payment_method', client_secret: 'secret' });

    const res = await approve(c, pending);

    expect(res.status).toBe(402);                                  // falls back to the popup
    expect(res.body).toMatchObject({ needsOverage: true, piId: 'pi_popup' });
    expect(stripeMock.paymentIntents.cancel).toHaveBeenCalledWith('pi_slow');
    await nothingHappened(pending);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('wallet delivers owed money only for work the contractor has paid for', () => {
  const payout = (pro) => request(app).post('/api/trade/wallet/payout').set(asTrade(pro)).send({});

  async function owed(pro, extra = {}, contractor = null) {
    const c = contractor ?? await createContractor();
    const site = await createSite(c);
    const order = await WorkHoursOrder.create({
      contractor_id: c._id, trade_id: pro._id, site_id: site._id, date: '2026-11-20',
      actual_hours: 8, hourly_rate: 50, workers_no: 1, fee_sum: 40, payment_sum: 360,
      status: 'approved', paymentStatus: 'failed', stripeTransferId: null, ...extra,
    });
    return { order, c, site };
  }
  async function wallet(availableCents = 0) {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
    stripeMock.balance.retrieve.mockResolvedValue({
      available: [{ amount: availableCents, currency: 'usd' }], pending: [{ amount: 0, currency: 'usd' }],
    });
    return pro;
  }
  const stillOwed = async (order) => {
    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
    expect(await WorkHoursOrder.findById(order._id).lean()).toMatchObject({ stripeTransferId: null, paymentStatus: 'failed' });
  };

  it('sends nothing for a job with no payment on record — never from TradeLink\'s balance', async () => {
    const pro = await wallet();
    const { order } = await owed(pro);                       // no deposit id, no overage id

    const res = await payout(pro);

    await stillOwed(order);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'no_funds', awaitingContractorPayment: 360 });
    expect(res.body.message).toMatch(/\$360\.00 of your earnings is waiting for the contractor's payment/);
  });

  it('sends nothing while the deposit is only a hold that was never charged', async () => {
    const pro = await wallet();
    const { order } = await owed(pro, { stripePaymentIntentId: 'pi_dep' });
    stripeKnows({ pi_dep: { status: 'requires_capture', latest_charge: null, amount: 100_000 } });

    await payout(pro);
    await stillOwed(order);
  });

  it('sends nothing when the payment on record does not exist at Stripe', async () => {
    const pro = await wallet();
    const { order } = await owed(pro, { stripeOveragePaymentIntentId: 'pi_made_up' });
    stripeKnows({});

    await payout(pro);
    await stillOwed(order);
  });

  it('does not count a payment made by a different contractor', async () => {
    const pro = await wallet();
    const stranger = await createContractor();
    const { order } = await owed(pro, { stripeOveragePaymentIntentId: 'pi_theirs' });
    stripeKnows({ pi_theirs: paid({ contractor: stranger }) });

    await payout(pro);
    await stillOwed(order);
  });

  it('does not count one payment claimed by two work orders', async () => {
    const pro = await wallet();
    const { order, c } = await owed(pro, { stripeOveragePaymentIntentId: 'pi_twice' });
    await owed(pro, { stripeOveragePaymentIntentId: 'pi_twice', date: '2026-11-21' }, c);
    stripeKnows({ pi_twice: paid({ contractor: c }) });

    await payout(pro);
    await stillOwed(order);
  });

  it('sends nothing when the contractor paid only part of the job', async () => {
    const pro = await wallet();
    const { order, c } = await owed(pro, { stripePaymentIntentId: 'pi_dep' });
    stripeKnows({ pi_dep: paid({ contractor: c, cents: 10_000 }) });   // $100 deposit, $400 job

    await payout(pro);
    await stillOwed(order);
  });

  it('a deposit already used up by an earlier job does not pay for a later one', async () => {
    const pro = await wallet();
    const { c } = await owed(pro, { stripePaymentIntentId: 'pi_dep', stripeTransferId: 'tr_done', paymentStatus: 'paid' });   // earlier job, $400
    const { order } = await owed(pro, { stripePaymentIntentId: 'pi_dep', date: '2026-11-21' }, c);                             // later job, $400
    stripeKnows({ pi_dep: paid({ contractor: c, cents: 50_000 }) });                                                           // $500 deposit in total

    await payout(pro);
    await stillOwed(order);                                   // only $100 of the deposit was left for it
  });

  it('delivers from the job\'s own payment when that covers it', async () => {
    const pro = await wallet(PAY);
    const { order, c } = await owed(pro, { stripeOveragePaymentIntentId: 'pi_full' });
    stripeKnows({ pi_full: paid({ contractor: c, charge: 'ch_full' }) });

    const res = await payout(pro);

    expect(res.status).toBe(200);
    expect(stripeMock.transfers.create).toHaveBeenCalledOnce();
    expect(stripeMock.transfers.create.mock.calls[0][0]).toMatchObject({ amount: PAY, destination: 'acct_w', source_transaction: 'ch_full' });
    expect(await WorkHoursOrder.findById(order._id).lean()).toMatchObject({ paymentStatus: 'paid', stripeTransferId: `tr_test_${PAY}` });
    expect(res.body.awaitingContractorPayment).toBe(0);
  });

  it('delivers a job paid partly from the deposit and partly by an extra payment', async () => {
    const pro = await wallet(PAY);
    const { order, c } = await owed(pro, { stripePaymentIntentId: 'pi_dep', stripeOveragePaymentIntentId: 'pi_over' });
    stripeKnows({
      pi_dep:  paid({ contractor: c, cents: 10_000, charge: 'ch_dep' }),    // $100 deposit
      pi_over: paid({ contractor: c, cents: 30_000, charge: 'ch_over' }),   // + $300 extra = $400, paid in full
    });

    await payout(pro);

    expect(stripeMock.transfers.create).toHaveBeenCalledOnce();
    expect(stripeMock.transfers.create.mock.calls[0][0].amount).toBe(PAY);
    expect((await WorkHoursOrder.findById(order._id).lean()).paymentStatus).toBe('paid');
  });

  it('still pays out money already in the wallet while an unpaid job stays owed', async () => {
    const pro = await wallet(12_345);
    const { order } = await owed(pro);

    const res = await payout(pro);

    expect(res.status).toBe(200);
    expect(res.body.payout.amount).toBe(123.45);
    expect(res.body.awaitingContractorPayment).toBe(360);
    await stillOwed(order);
  });

  it('end to end: an approval attempt without paying leaves nothing for the wallet to pay', async () => {
    const c  = await createContractor();
    const tp = await wallet(0);
    const site = await createSite(c);
    const pending = await createPendingPaymentMessage({ contractor: c, tradePro: tp, site });

    const first = await approve(c, pending);                                   // 402 + payment id
    stripeKnows({ [first.body.piId]: { status: 'requires_payment_method', latest_charge: null, amount: DUE,
      metadata: { contractorId: String(c._id), paymentRequestId: String(pending._id) } } });
    expect((await approve(c, pending, { overagePiId: first.body.piId })).status).toBe(402);

    const res = await payout(tp);

    expect(res.body.code).toBe('no_funds');
    expect(res.body.awaitingContractorPayment).toBe(0);                        // no order was ever created
    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
    expect(stripeMock.payouts.create).not.toHaveBeenCalled();
  });
});
