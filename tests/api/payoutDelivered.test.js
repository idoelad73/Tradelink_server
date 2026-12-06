import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import WorkHoursOrder from '../../models/WorkHoursOrder.js';
import Receipt from '../../models/Receipt.js';
import { stripeMock } from '../mocks/stripe.js';
import { sendMail } from '../setup.js';
import {
  createContractor, createTradePro, createSite, createDepositMessage,
  createPendingPaymentMessage, asContractor, asTrade,
} from '../helpers/factories.js';
import { deliveredCents, owedCents, owedDollars } from '../../utils/orderPayout.js';

/**
 * A job is "paid" only when the WHOLE payout reached the trade pro — and money
 * that already reached them is never sent again.
 *
 *  W5. A job paid in two parts (deposit + extra payment) used to be recorded as
 *      fully paid as soon as ONE transfer went through. The missing part was
 *      never sent and nothing showed it was missing.
 *  W4. The wallet used to treat "no transfer id on record" as "never paid", so
 *      an order already marked paid could be paid a second time.
 */

// 8h × $50 × 1 worker = $400; 10% fee (tests/setup.js) ⇒ $360 to the trade pro.
// With a $100 deposit: $100 is sent from the deposit, $260 from the extra payment.
const PAY     = 36_000;
const DEPOSIT = 10_000;
const REST    = 26_000;
const BANK    = { id: 'ba_1', last4: '6789', bank_name: 'STRIPE TEST BANK', status: 'new' };

const approve = (c, msg, body = {}) =>
  request(app).patch(`/api/contractor/payment-approvals/${msg._id}`).set(asContractor(c)).send({ status: 'approved', ...body });
const payout    = (pro) => request(app).post('/api/trade/wallet/payout').set(asTrade(pro)).send({});
const getWallet = (pro) => request(app).get('/api/trade/wallet').set(asTrade(pro));

function stripeKnows(byId) {
  stripeMock.paymentIntents.retrieve.mockImplementation(async (id) => {
    if (!byId[id]) throw new Error(`No such payment_intent: '${id}'`);
    return { id, ...byId[id] };
  });
}
const transfersOnRecordAtStripe = (rows) =>
  stripeMock.transfers.list.mockResolvedValue({ data: rows, has_more: false });

function walletReady(availableCents = 0) {
  stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
  stripeMock.balance.retrieve.mockResolvedValue({
    available: [{ amount: availableCents, currency: 'usd' }], pending: [{ amount: 0, currency: 'usd' }],
  });
}

/**
 * A $400 job on a project with a $100 deposit hold. The contractor has paid the
 * extra $300 (pi_over), so the approval goes ahead and makes two transfers:
 * $100 from the deposit charge and $260 from the extra payment's charge.
 */
async function twoPartJob() {
  const c    = await createContractor();
  const tp   = await createTradePro({ stripeAccountId: 'acct_w' });
  const site = await createSite(c);
  await createDepositMessage({ contractor: c, tradePro: tp, site, minDeposit: 100, depositIntentId: 'pi_dep' });
  const pending = await createPendingPaymentMessage({ contractor: c, tradePro: tp, site });

  const meta = { contractorId: String(c._id), paymentRequestId: String(pending._id) };
  let depositCaptured = false;
  stripeMock.paymentIntents.capture.mockImplementation(async () => {
    depositCaptured = true;
    return { id: 'pi_dep', status: 'succeeded', latest_charge: 'ch_dep' };
  });
  stripeMock.paymentIntents.retrieve.mockImplementation(async (id) => {
    if (id === 'pi_dep') {
      return depositCaptured
        ? { id, status: 'succeeded', latest_charge: 'ch_dep', amount: DEPOSIT, amount_received: DEPOSIT, metadata: { type: 'deposit', contractorId: String(c._id) } }
        : { id, status: 'requires_capture', latest_charge: null, amount: DEPOSIT, metadata: { type: 'deposit', contractorId: String(c._id) } };
    }
    if (id === 'pi_over') return { id, status: 'succeeded', latest_charge: 'ch_over', amount: 30_000, amount_received: 30_000, metadata: meta };
    throw new Error(`No such payment_intent: '${id}'`);
  });
  return { c, tp, site, pending };
}

/** Makes Stripe refuse transfers drawn from one charge; every other transfer works. */
const transferFailsFrom = (charge) =>
  stripeMock.transfers.create.mockImplementation(async ({ amount, source_transaction }) => {
    if (source_transaction === charge) throw new Error('Stripe refused this transfer');
    return { id: `tr_test_${amount}`, amount, object: 'transfer' };
  });

const theOrder = (tp) => WorkHoursOrder.findOne({ trade_id: tp._id }).lean();

// ─────────────────────────────────────────────────────────────────────────────
describe('W5 — approval: a job is paid only when the whole payout was sent', () => {
  it('both parts sent → paid in full, receipts issued', async () => {
    const { c, tp, pending } = await twoPartJob();

    const res = await approve(c, pending, { overagePiId: 'pi_over' });

    expect(res.status).toBe(200);
    expect(res.body.warnings).toBeUndefined();
    const sent = stripeMock.transfers.create.mock.calls.map(([a]) => [a.amount, a.source_transaction]);
    expect(sent).toEqual([[DEPOSIT, 'ch_dep'], [REST, 'ch_over']]);
    expect(await theOrder(tp)).toMatchObject({
      paymentStatus: 'paid', payment_sum: 360, transferred_sum: 360, payoutBlockedCode: null,
    });
    expect(await Receipt.countDocuments()).toBe(2);
  });

  it('deposit part sent, extra-payment part refused → NOT paid: $260 stays owed', async () => {
    const { c, tp, pending } = await twoPartJob();
    transferFailsFrom('ch_over');

    const res = await approve(c, pending, { overagePiId: 'pi_over' });

    expect(res.status).toBe(200);                      // the work is still approved
    const order = await theOrder(tp);
    expect(order).toMatchObject({
      status: 'approved', paymentStatus: 'failed', payment_sum: 360, transferred_sum: 100,
      payoutBlockedCode: 'transfer_incomplete', stripeTransferId: `tr_test_${DEPOSIT}`,
    });
    expect(order.payoutBlockedReason).toMatch(/\$100\.00 of your \$360\.00/);
    expect(order.payoutBlockedReason).toMatch(/remaining \$260\.00/);
    expect(owedDollars(order)).toBe(260);
  });

  it('…the contractor is told, no receipt claims the job was paid, and the trade pro is told the amount', async () => {
    const { c, tp, pending } = await twoPartJob();
    transferFailsFrom('ch_over');

    const res = await approve(c, pending, { overagePiId: 'pi_over' });

    const warning = res.body.warnings.find((w) => w.stage === 'payout_incomplete');
    expect(warning.message).toMatch(/Only \$100\.00 of the \$360\.00 payout could be sent/);
    expect(warning.message).toMatch(/\$260\.00 is still owed/);
    expect(await Receipt.countDocuments()).toBe(0);
    const toTrade = sendMail.mock.calls.map(([m]) => m).find((m) => m.to === tp.email);
    expect(toTrade.attachments).toBeUndefined();
    expect(toTrade.html).toContain('$260.00');
  });

  it('extra-payment part sent, deposit part refused → NOT paid: $100 stays owed', async () => {
    const { c, tp, pending } = await twoPartJob();
    transferFailsFrom('ch_dep');

    await approve(c, pending, { overagePiId: 'pi_over' });

    const order = await theOrder(tp);
    expect(order).toMatchObject({ paymentStatus: 'failed', transferred_sum: 260, payoutBlockedCode: 'transfer_incomplete' });
    expect(owedDollars(order)).toBe(100);
    expect(await Receipt.countDocuments()).toBe(0);
  });

  // N4 — a deposit that cannot be charged used to leave an approved, half-paid
  // job that nothing ever completed. Now nothing is approved until it is charged.
  it('deposit could not be charged → nothing approved, nothing sent', async () => {
    const { c, tp, pending } = await twoPartJob();
    stripeMock.paymentIntents.capture.mockRejectedValue(new Error('This PaymentIntent could not be captured'));

    const res = await approve(c, pending, { overagePiId: 'pi_over' });

    expect(res.status).toBe(502);
    expect(res.body.code).toBe('deposit_capture_failed');
    expect(await theOrder(tp)).toBeNull();
    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
  });

  it('…and the retry uses the extra payment already made — the contractor is not charged again', async () => {
    const { c, tp, pending } = await twoPartJob();
    const capture = stripeMock.paymentIntents.capture.getMockImplementation();
    stripeMock.paymentIntents.capture.mockRejectedValueOnce(new Error('This PaymentIntent could not be captured'));
    await approve(c, pending, { overagePiId: 'pi_over' });
    stripeMock.paymentIntents.capture.mockImplementation(capture);

    // the page has forgotten the payment id by now
    const res = await approve(c, pending);

    expect(res.status).toBe(200);
    expect(stripeMock.paymentIntents.create).not.toHaveBeenCalled();
    const sent = stripeMock.transfers.create.mock.calls.map(([a]) => [a.amount, a.source_transaction]);
    expect(sent).toEqual([[DEPOSIT, 'ch_dep'], [REST, 'ch_over']]);
    expect(await theOrder(tp)).toMatchObject({
      paymentStatus: 'paid', transferred_sum: 360, stripeOveragePaymentIntentId: 'pi_over',
    });
  });

  it('nothing sent at all → owed in full, as before', async () => {
    const { c, tp, pending } = await twoPartJob();
    stripeMock.transfers.create.mockRejectedValue(new Error('Stripe refused this transfer'));

    await approve(c, pending, { overagePiId: 'pi_over' });

    const order = await theOrder(tp);
    expect(order).toMatchObject({ paymentStatus: 'failed', transferred_sum: 0, stripeTransferId: null, payoutBlockedCode: 'transfer_failed' });
    expect(owedDollars(order)).toBe(360);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('W5 — a partly paid job in the wallet', () => {
  async function partlyPaid() {
    const job = await twoPartJob();
    transferFailsFrom('ch_over');
    await approve(job.c, job.pending, { overagePiId: 'pi_over' });
    // Stripe works again from here on
    stripeMock.transfers.create.mockReset().mockImplementation(async ({ amount }) => ({ id: `tr_test_${amount}`, amount, object: 'transfer' }));
    return { ...job, order: await theOrder(job.tp) };
  }

  it('shows the job as not yet in the wallet, with the $260 still to come', async () => {
    const { tp } = await partlyPaid();
    walletReady(DEPOSIT);

    const res = await getWallet(tp);

    expect(res.body.onHold).toBe(260);                 // not $360, not $0
    expect(res.body.jobs[0]).toMatchObject({ amount: 360, owed: 260, status: 'on_hold' });
  });

  it('tells the trade pro about the missing $260 on the dashboard', async () => {
    const { tp } = await partlyPaid();
    const res = await request(app).get('/api/trade/payout-blocked').set(asTrade(tp));
    expect(res.body).toMatchObject({ blocked: true, count: 1, totalOwed: 260, code: 'transfer_incomplete' });
    expect(res.body.jobs[0].amount).toBe(260);
  });

  it('the next payout delivers ONLY the missing $260, from the extra payment', async () => {
    const { tp, order } = await partlyPaid();
    walletReady(PAY);
    // Stripe's record: the $100 from the deposit charge went through
    transfersOnRecordAtStripe([{ id: 'tr_dep', amount: DEPOSIT, amount_reversed: 0, source_transaction: 'ch_dep', metadata: { orderId: String(order._id) } }]);

    const res = await payout(tp);

    expect(res.status).toBe(200);
    expect(stripeMock.transfers.create).toHaveBeenCalledOnce();
    expect(stripeMock.transfers.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: REST, destination: 'acct_w', source_transaction: 'ch_over' }),
      { idempotencyKey: `wallet-settle-${order._id}-${REST}-ch_over` });
    expect(await WorkHoursOrder.findById(order._id).lean()).toMatchObject({
      paymentStatus: 'paid', transferred_sum: 360, payoutBlockedCode: null, stripeTransferId: `tr_test_${DEPOSIT}`,
    });
  });

  it('a second payout sends nothing more', async () => {
    const { tp } = await partlyPaid();
    walletReady(PAY);
    await payout(tp);
    stripeMock.transfers.create.mockClear();

    await payout(tp);

    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('W4 — money that already reached the trade pro is never sent again', () => {
  async function order(pro, extra = {}) {
    const c = await createContractor();
    const site = await createSite(c);
    const o = await WorkHoursOrder.create({
      contractor_id: c._id, trade_id: pro._id, site_id: site._id, date: '2026-11-20',
      actual_hours: 8, hourly_rate: 50, workers_no: 1, fee_sum: 40, payment_sum: 360,
      status: 'approved', paymentStatus: 'failed', stripeTransferId: null,
      stripeOveragePaymentIntentId: 'pi_full', ...extra,
    });
    // The contractor did pay for it in full — only "was it already sent?" is in question
    stripeKnows({ pi_full: { status: 'succeeded', latest_charge: 'ch_full', amount: 40_000, amount_received: 40_000, metadata: { contractorId: String(c._id) } } });
    return o;
  }
  const proWithWallet = async (available = PAY) => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    walletReady(available);
    return pro;
  };
  const atStripe = (o, cents, more = {}) =>
    ({ id: 'tr_at_stripe', amount: cents, amount_reversed: 0, source_transaction: 'ch_full', metadata: { orderId: String(o._id) }, ...more });

  it('an order already marked paid — with no transfer id on record — is not paid again', async () => {
    const pro = await proWithWallet();
    const o   = await order(pro, { paymentStatus: 'paid' });

    const res = await payout(pro);

    expect(res.status).toBe(200);                                   // the wallet balance itself still pays out
    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
    expect(await WorkHoursOrder.findById(o._id).lean()).toMatchObject({ paymentStatus: 'paid', stripeTransferId: null });
  });

  it('…and the wallet lists it as in the wallet, not "processing"', async () => {
    const pro = await proWithWallet();
    await order(pro, { paymentStatus: 'paid' });
    const res = await getWallet(pro);
    expect(res.body.jobs[0]).toMatchObject({ status: 'in_wallet', owed: 0 });
    expect(res.body.onHold).toBe(0);
  });

  it('the record says owed, but Stripe already has the transfer → nothing sent, record corrected', async () => {
    const pro = await proWithWallet();
    const o   = await order(pro);
    transfersOnRecordAtStripe([atStripe(o, PAY)]);

    await payout(pro);

    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
    expect(await WorkHoursOrder.findById(o._id).lean()).toMatchObject({
      paymentStatus: 'paid', stripeTransferId: 'tr_at_stripe', transferred_sum: 360, payoutBlockedCode: null,
    });
  });

  it('Stripe already has part of it → only the rest is sent', async () => {
    const pro = await proWithWallet();
    const o   = await order(pro);
    transfersOnRecordAtStripe([atStripe(o, DEPOSIT)]);

    await payout(pro);

    expect(stripeMock.transfers.create).toHaveBeenCalledOnce();
    expect(stripeMock.transfers.create.mock.calls[0][0]).toMatchObject({ amount: REST, source_transaction: 'ch_full' });
  });

  it('a transfer that was reversed does not count as delivered', async () => {
    const pro = await proWithWallet();
    const o   = await order(pro);
    transfersOnRecordAtStripe([atStripe(o, PAY, { amount_reversed: PAY })]);

    await payout(pro);

    expect(stripeMock.transfers.create).toHaveBeenCalledOnce();
    expect(stripeMock.transfers.create.mock.calls[0][0].amount).toBe(PAY);
  });

  it('transfers for OTHER orders are not counted for this one', async () => {
    const pro = await proWithWallet();
    const o   = await order(pro);
    transfersOnRecordAtStripe([
      { id: 'tr_other', amount: PAY, source_transaction: 'ch_x', metadata: { orderId: '64b7f0000000000000000000' } },
      { id: 'tr_plain', amount: PAY, metadata: {} },
    ]);

    await payout(pro);

    expect(stripeMock.transfers.create).toHaveBeenCalledOnce();
    expect(stripeMock.transfers.create.mock.calls[0][0]).toMatchObject({ amount: PAY, metadata: { orderId: String(o._id) } });
  });

  it('reads every page of Stripe\'s transfer list before deciding', async () => {
    const pro = await proWithWallet();
    const o   = await order(pro);
    stripeMock.transfers.list
      .mockResolvedValueOnce({ data: [{ id: 'tr_p1', amount: 5, metadata: {} }], has_more: true })
      .mockResolvedValueOnce({ data: [atStripe(o, PAY)], has_more: false });

    await payout(pro);

    // (later calls: matching the payout to its receipts — utils/receiptPayout.js)
    expect(stripeMock.transfers.list.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(stripeMock.transfers.list.mock.calls[0][0]).toMatchObject({ destination: 'acct_w', limit: 100 });
    expect(stripeMock.transfers.list.mock.calls[1][0].starting_after).toBe('tr_p1');
    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
  });

  it('if Stripe cannot say what was already sent, nothing is sent — the job stays owed', async () => {
    const pro = await proWithWallet();
    const o   = await order(pro);
    stripeMock.transfers.list.mockRejectedValue(new Error('Stripe is unavailable'));

    const res = await payout(pro);

    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
    expect(await WorkHoursOrder.findById(o._id).lean()).toMatchObject({ paymentStatus: 'failed', stripeTransferId: null });
    expect(res.status).toBe(200);                                   // money already in the wallet still pays out
    expect(stripeMock.payouts.create).toHaveBeenCalledOnce();
  });

  it('an old record with a transfer id is treated as delivered and left untouched', async () => {
    const pro = await proWithWallet();
    const o   = await order(pro, { stripeTransferId: 'tr_old' });          // from before transferred_sum existed

    await payout(pro);

    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
    expect(await WorkHoursOrder.findById(o._id).lean()).toMatchObject({ paymentStatus: 'failed', stripeTransferId: 'tr_old', transferred_sum: null });
  });

  it('a genuinely owed order is still delivered once, in full', async () => {
    const pro = await proWithWallet();
    const o   = await order(pro);

    await payout(pro);
    await payout(pro);

    expect(stripeMock.transfers.create).toHaveBeenCalledOnce();
    expect(stripeMock.transfers.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: PAY, source_transaction: 'ch_full' }),
      { idempotencyKey: `wallet-settle-${o._id}-${PAY}-ch_full` });
    expect(await WorkHoursOrder.findById(o._id).lean()).toMatchObject({ paymentStatus: 'paid', transferred_sum: 360 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('utils/orderPayout — what the record says was delivered', () => {
  it.each([
    ['recorded in full',                         { payment_sum: 360, transferred_sum: 360, paymentStatus: 'paid' },   36_000, 0],
    ['recorded in part',                         { payment_sum: 360, transferred_sum: 100, paymentStatus: 'failed', stripeTransferId: 'tr_1' }, 10_000, 26_000],
    ['recorded as nothing',                      { payment_sum: 360, transferred_sum: 0,   paymentStatus: 'failed' }, 0,      36_000],
    ['never more than the payout',               { payment_sum: 360, transferred_sum: 999, paymentStatus: 'paid' },   36_000, 0],
    ['old record, paid, no transfer id',         { payment_sum: 360, paymentStatus: 'paid' },                         36_000, 0],
    ['old record with a transfer id',            { payment_sum: 360, paymentStatus: 'failed', stripeTransferId: 'tr_1' }, 36_000, 0],
    ['old record, owed',                         { payment_sum: 360, paymentStatus: 'failed' },                       0,      36_000],
    ['no payout amount at all',                  { payment_sum: null, paymentStatus: 'unpaid' },                      0,      0],
    ['cents are rounded, not truncated',         { payment_sum: 33.33, transferred_sum: 10.1, paymentStatus: 'failed' }, 1_010, 2_323],
  ])('%s', (_name, order, delivered, owed) => {
    expect(deliveredCents(order)).toBe(delivered);
    expect(owedCents(order)).toBe(owed);
  });
});
