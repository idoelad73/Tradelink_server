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

/**
 * Receipts for a job whose payout was completed LATER, from the trade pro's Wallet.
 *
 * When a payout can't be sent at approval, both sides get a notice that says
 * "you'll receive your receipt automatically once it settles". Nothing issued
 * it: the money was delivered on a later Payout and neither side ever got a
 * receipt for the job.
 */

// 8h × $50 = $400; 10% fee ⇒ $40 fee, $360 to the trade pro
const PAY  = 36_000;
const BANK = { id: 'ba_1', last4: '6789', bank_name: 'STRIPE TEST BANK', status: 'new' };

const payout  = (pro) => request(app).post('/api/trade/wallet/payout').set(asTrade(pro)).send({});
const approve = (c, msg, body = {}) =>
  request(app).patch(`/api/contractor/payment-approvals/${msg._id}`).set(asContractor(c)).send({ status: 'approved', ...body });

const mails    = () => sendMail.mock.calls.map(([m]) => m);
const receiptMails = () => mails().filter((m) => m.attachments?.length);
const receiptsOf = (order) => Receipt.find({ order_id: order._id }).sort({ receipt_type: 1 }).lean();

function walletReady(availableCents = PAY) {
  stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
  stripeMock.balance.retrieve.mockResolvedValue({
    available: [{ amount: availableCents, currency: 'usd' }], pending: [{ amount: 0, currency: 'usd' }],
  });
}

/** An approved $400 job whose $360 payout is still owed; the contractor paid it in full (pi_full). */
async function owedJob(extra = {}) {
  const c    = await createContractor({ companyName: 'Acme Builders' });
  const tp   = await createTradePro({ fullName: 'Pat Tradesman', stripeAccountId: 'acct_w' });
  const site = await createSite(c, { name: 'Downtown Tower' });
  const order = await WorkHoursOrder.create({
    contractor_id: c._id, trade_id: tp._id, site_id: site._id, date: '2026-11-20',
    actual_hours: 8, hourly_rate: 50, workers_no: 1, fee_sum: 40, payment_sum: 360,
    status: 'approved', paymentStatus: 'failed', stripeTransferId: null,
    payoutBlockedCode: 'no_account', payoutBlockedReason: 'No TradeLink wallet is set up yet.',
    stripeOveragePaymentIntentId: 'pi_full', ...extra,
  });
  stripeMock.paymentIntents.retrieve.mockImplementation(async (id) => {
    if (id !== 'pi_full') throw new Error(`No such payment_intent: '${id}'`);
    return { id, status: 'succeeded', latest_charge: 'ch_full', amount: 40_000, amount_received: 40_000, metadata: { contractorId: String(c._id) } };
  });
  walletReady();
  return { c, tp, site, order };
}

describe('receipts when owed job money is delivered from the wallet', () => {
  it('issues one numbered receipt to each side once the money is delivered', async () => {
    const { c, tp, order } = await owedJob();

    const res = await payout(tp);

    expect(res.status).toBe(200);
    expect(stripeMock.transfers.create).toHaveBeenCalledOnce();
    const [forContractor, forTrade] = await receiptsOf(order);
    expect(forContractor).toMatchObject({
      receipt_type: 'contractor', receipt_number: 'C000001',
      order_sum: 400, fee_sum: 40, payment_sum: 360, paymentStatus: 'paid',
      contractor_name: 'Acme Builders', trade_name: 'Pat Tradesman', site_name: 'Downtown Tower', date: '2026-11-20',
      deliveryError: null,
    });
    expect(forContractor.emailedAt).toBeTruthy();
    expect(forTrade).toMatchObject({ receipt_type: 'trade', receipt_number: 'T000001', payment_sum: 360 });
    expect(String(forContractor.contractor_id)).toBe(String(c._id));
    expect(String(forTrade.trade_id)).toBe(String(tp._id));
  });

  it('emails each receipt with its PDF — to the contractor and to the trade pro', async () => {
    const { c, tp } = await owedJob();

    await payout(tp);

    const sent = receiptMails();
    expect(sent).toHaveLength(2);
    expect(sent.map((m) => m.to).sort()).toEqual([c.email, tp.email].sort());
    for (const m of sent) {
      expect(m.attachments[0].filename).toMatch(/^TradeLink-Receipt-[CT]\d{6}\.pdf$/);
    }
  });

  it('marks the order as receipted', async () => {
    const { tp, order } = await owedJob();
    await payout(tp);
    expect(await WorkHoursOrder.findById(order._id).lean()).toMatchObject({ paymentStatus: 'paid', receiptSent: true });
  });

  it('a second payout issues nothing more', async () => {
    const { tp, order } = await owedJob();
    await payout(tp);
    sendMail.mockClear();

    await payout(tp);

    expect(await Receipt.countDocuments({ order_id: order._id })).toBe(2);
    expect(receiptMails()).toHaveLength(0);
  });

  it('no receipt while the job is still owed (the contractor\'s payment is not collected)', async () => {
    const { tp, order } = await owedJob({ stripeOveragePaymentIntentId: null });

    await payout(tp);

    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
    expect(await Receipt.countDocuments()).toBe(0);
    expect(receiptMails()).toHaveLength(0);
    expect((await WorkHoursOrder.findById(order._id).lean()).receiptSent).toBe(false);
  });

  it('no receipt when Stripe refuses the delivery', async () => {
    const { tp, order } = await owedJob();
    stripeMock.transfers.create.mockRejectedValue(new Error('Stripe refused this transfer'));

    await payout(tp);

    expect(await Receipt.countDocuments()).toBe(0);
    expect((await WorkHoursOrder.findById(order._id).lean()).paymentStatus).toBe('failed');
  });

  it('an order that already has receipts is not given a second set', async () => {
    const { c, tp, order } = await owedJob();
    const base = { order_id: order._id, contractor_id: c._id, trade_id: tp._id, order_sum: 400, fee_sum: 40, payment_sum: 360 };
    await Receipt.create({ ...base, receipt_number: 'C000777', receipt_type: 'contractor' });
    await Receipt.create({ ...base, receipt_number: 'T000777', receipt_type: 'trade' });

    await payout(tp);

    expect((await receiptsOf(order)).map((r) => r.receipt_number)).toEqual(['C000777', 'T000777']);
    expect(receiptMails()).toHaveLength(0);
  });

  it('N29 — an order with only ONE of its two receipts gets the missing one, never a second of the same kind', async () => {
    const { c, tp, order } = await owedJob();
    await Receipt.create({
      order_id: order._id, contractor_id: c._id, trade_id: tp._id, receipt_number: 'C000777', receipt_type: 'contractor',
      order_sum: 400, fee_sum: 40, payment_sum: 360,
    });

    await payout(tp);

    const receipts = await receiptsOf(order);
    expect(receipts.map((r) => r.receipt_type)).toEqual(['contractor', 'trade']);
    expect(receipts[0].receipt_number).toBe('C000777');
    expect(receiptMails()).toHaveLength(1);
    expect(receiptMails()[0].to).toBe(tp.email);
  });

  it('the money was already at Stripe and only the record was behind → receipts are issued too', async () => {
    const { tp, order } = await owedJob();
    stripeMock.transfers.list.mockResolvedValue({ has_more: false, data: [
      { id: 'tr_at_stripe', amount: PAY, amount_reversed: 0, source_transaction: 'ch_full', metadata: { orderId: String(order._id) } },
    ] });

    await payout(tp);

    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
    expect(await Receipt.countDocuments({ order_id: order._id })).toBe(2);
  });

  it('an old record that is left untouched gets no receipt', async () => {
    const { tp } = await owedJob({ stripeTransferId: 'tr_old' });
    await payout(tp);
    expect(await Receipt.countDocuments()).toBe(0);
  });

  it('a receipt email that fails does not stop the payout — and the failure is on record', async () => {
    const { tp, order } = await owedJob();
    sendMail.mockRejectedValue(new Error('mail provider is down'));

    const res = await payout(tp);

    expect(res.status).toBe(200);
    expect(res.body.payout).toMatchObject({ amount: 360 });
    expect(JSON.stringify(res.body)).not.toContain('mail provider is down');
    const receipts = await receiptsOf(order);
    expect(receipts).toHaveLength(2);                              // the numbers are allocated: the money moved
    for (const r of receipts) {
      expect(r.emailedAt).toBeNull();
      expect(r.deliveryError).toBeTruthy();                        // a resend pass can find them
    }
    expect(await WorkHoursOrder.findById(order._id).lean()).toMatchObject({ paymentStatus: 'paid', receiptSent: false });
  });

  it('a failure inside receipt issuing does not stop the payout either', async () => {
    const { tp, order } = await owedJob();
    await WorkHoursOrder.collection.updateOne({ _id: order._id }, { $set: { site_id: 'not-an-id' } });   // breaks the lookup

    const res = await payout(tp);

    expect(res.status).toBe(200);
    expect((await WorkHoursOrder.findById(order._id).select('paymentStatus').lean()).paymentStatus).toBe('paid');
  });

  it('two owed jobs delivered in one payout → each gets its own pair of receipts', async () => {
    const { c, tp, site, order } = await owedJob();
    const second = await WorkHoursOrder.create({
      contractor_id: c._id, trade_id: tp._id, site_id: site._id, date: '2026-11-21',
      actual_hours: 8, hourly_rate: 50, workers_no: 1, fee_sum: 40, payment_sum: 360,
      status: 'approved', paymentStatus: 'failed', stripeOveragePaymentIntentId: 'pi_second',
    });
    stripeMock.paymentIntents.retrieve.mockImplementation(async (id) => (
      { id, status: 'succeeded', latest_charge: `ch_${id}`, amount: 40_000, amount_received: 40_000, metadata: { contractorId: String(c._id) } }
    ));

    await payout(tp);

    expect(stripeMock.transfers.create).toHaveBeenCalledTimes(2);
    expect(await Receipt.countDocuments({ order_id: order._id })).toBe(2);
    expect(await Receipt.countDocuments({ order_id: second._id })).toBe(2);
    const numbers = (await Receipt.find().lean()).map((r) => r.receipt_number).sort();
    expect(numbers).toEqual(['C000001', 'C000002', 'T000001', 'T000002']);
  });
});

describe('end to end: notice at approval, receipt after the wallet delivers', () => {
  it('payout blocked at approval → notices only; after Payout → receipts', async () => {
    // The trade pro has no wallet account yet when the contractor approves
    const c    = await createContractor({ companyName: 'Acme Builders' });
    const tp   = await createTradePro({ fullName: 'Pat Tradesman', stripeAccountId: null, stripeOnboarded: false });
    const site = await createSite(c, { name: 'Downtown Tower' });
    await createDepositMessage({ contractor: c, tradePro: tp, site, minDeposit: 10_000, depositIntentId: 'pi_dep' });
    const pending = await createPendingPaymentMessage({ contractor: c, tradePro: tp, site });
    let captured = false;
    stripeMock.paymentIntents.capture.mockImplementation(async () => { captured = true; return { id: 'pi_dep', status: 'succeeded', latest_charge: 'ch_dep' }; });
    stripeMock.paymentIntents.retrieve.mockImplementation(async (id) => captured
      ? { id, status: 'succeeded', latest_charge: 'ch_dep', amount: 1_000_000, amount_received: 1_000_000, metadata: { type: 'deposit', contractorId: String(c._id) } }
      : { id, status: 'requires_capture', latest_charge: null, amount: 1_000_000, metadata: { type: 'deposit', contractorId: String(c._id) } });

    const approval = await approve(c, pending);

    expect(approval.status).toBe(200);
    const order = await WorkHoursOrder.findOne({ trade_id: tp._id }).lean();
    expect(order).toMatchObject({ paymentStatus: 'failed', payoutBlockedCode: 'no_account', receiptSent: false });
    expect(await Receipt.countDocuments()).toBe(0);
    expect(receiptMails()).toHaveLength(0);                       // notices, no receipts
    expect(mails().find((m) => m.to === c.email).html).toMatch(/receive your receipt automatically/i);

    // Later the trade pro sets up the wallet and presses Payout
    await tp.updateOne({ stripeAccountId: 'acct_w' });
    walletReady();
    sendMail.mockClear();

    const res = await payout(tp);

    expect(res.status).toBe(200);
    expect(stripeMock.transfers.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: PAY, destination: 'acct_w', source_transaction: 'ch_dep' }), expect.anything());
    const receipts = await receiptsOf(order);
    expect(receipts.map((r) => r.receipt_type)).toEqual(['contractor', 'trade']);
    expect(receiptMails().map((m) => m.to).sort()).toEqual([c.email, tp.email].sort());
    expect(await WorkHoursOrder.findById(order._id).lean()).toMatchObject({ paymentStatus: 'paid', receiptSent: true, payoutBlockedCode: null });
  });
});
