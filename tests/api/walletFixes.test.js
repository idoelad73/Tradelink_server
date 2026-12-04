import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import WorkHoursOrder from '../../models/WorkHoursOrder.js';
import Receipt from '../../models/Receipt.js';
import TradePro from '../../models/TradePro.js';
import { stripeMock } from '../mocks/stripe.js';
import { sendMail } from '../setup.js';
import {
  createContractor, createTradePro, createSite, asContractor, asTrade, TEST_PASSWORD,
} from '../helpers/factories.js';

/**
 * N25 — owed job money that Stripe REFUSED to move stayed stuck for about a day:
 *       the next Payout repeated the same idempotency key and Stripe answered
 *       with the refusal it had stored. The pro was told only "there is no
 *       money in your wallet". A refusal now gives the next attempt a new key,
 *       and the answer says how much could not be moved and why.
 * N27 — a bank change could succeed at Stripe and be reported as "your bank
 *       details were not accepted" (adding the bank, removing the old one, the
 *       profile flag and the email were one try/catch).
 * N29 — receipts for a job paid from the Wallet were lost when saving them
 *       failed once: the order was already 'paid' and never looked at again.
 */

// 8h × $50 = $400; 10% fee ⇒ $40 fee, $360 to the trade pro
const PAY  = 36_000;
const BANK = { id: 'ba_1', last4: '6789', bank_name: 'STRIPE TEST BANK', status: 'new' };

const payout    = (pro, body = {}) => request(app).post('/api/trade/wallet/payout').set(asTrade(pro)).send(body);
const getWallet = (pro) => request(app).get('/api/trade/wallet').set(asTrade(pro));
const mails        = () => sendMail.mock.calls.map(([m]) => m);
const receiptMails = () => mails().filter((m) => m.attachments?.length);
const fresh = (order) => WorkHoursOrder.findById(order._id).lean();
const keys  = () => stripeMock.transfers.create.mock.calls.map(([, opts]) => opts.idempotencyKey);

const balance = (availableCents, pendingCents = 0) => stripeMock.balance.retrieve.mockResolvedValue({
  available: [{ amount: availableCents, currency: 'usd' }], pending: [{ amount: pendingCents, currency: 'usd' }],
});

/** An error shaped like the ones the Stripe SDK throws. */
const stripeError = (message, extra = {}) => Object.assign(new Error(message), {
  type: 'StripeInvalidRequestError', rawType: 'invalid_request_error', statusCode: 400, requestId: 'req_abc123', ...extra,
});
const INSUFFICIENT = () => stripeError(
  'You have insufficient available funds in your Stripe account acct_1PLATFORM. See https://dashboard.stripe.com/test/balance',
  { code: 'balance_insufficient' },
);

/** An approved $400 job whose $360 payout is still owed; the contractor paid it in full (pi_full). */
async function owedJob(extra = {}) {
  const c    = await createContractor({ companyName: 'Acme Builders' });
  const tp   = await createTradePro({ fullName: 'Pat Tradesman', stripeAccountId: 'acct_w' });
  const site = await createSite(c, { name: 'Downtown Tower' });
  const order = await WorkHoursOrder.create({
    contractor_id: c._id, trade_id: tp._id, site_id: site._id, date: '2026-11-20',
    actual_hours: 8, hourly_rate: 50, workers_no: 1, order_sum: 400, fee_sum: 40, payment_sum: 360,
    status: 'approved', paymentStatus: 'failed', stripeTransferId: null,
    stripeOveragePaymentIntentId: 'pi_full', ...extra,
  });
  stripeMock.paymentIntents.retrieve.mockImplementation(async (id) => {
    if (id !== 'pi_full') throw new Error(`No such payment_intent: '${id}'`);
    return { id, status: 'succeeded', latest_charge: 'ch_full', amount: 40_000, amount_received: 40_000, metadata: { contractorId: String(c._id) } };
  });
  stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
  balance(0);
  return { c, tp, site, order };
}

describe('N25 — a refused delivery of owed job money is not stuck, and is explained', () => {
  it('the first attempt uses the plain key; the pro is told how much could not be moved and why', async () => {
    const { tp, order } = await owedJob();
    stripeMock.transfers.create.mockRejectedValueOnce(INSUFFICIENT());

    const res = await payout(tp);

    expect(keys()).toEqual([`wallet-settle-${order._id}-${PAY}-ch_full`]);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('no_funds');
    expect(res.body.undelivered).toBe(360);
    expect(res.body.message).toMatch(/\$360\.00 of your earnings could not be moved into your wallet/);
    expect(res.body.message).toMatch(/tried again the next time you press Payout/);
    // Stripe's own text never reaches the browser
    expect(JSON.stringify(res.body)).not.toMatch(/acct_1PLATFORM|dashboard\.stripe|req_abc123/);

    const after = await fresh(order);
    expect(after.paymentStatus).toBe('failed');
    expect(after.settleAttempts).toBe(1);
    expect(stripeMock.payouts.create).not.toHaveBeenCalled();
  });

  it('the next Payout sends a NEW request (new key) and the money arrives', async () => {
    const { tp, order } = await owedJob();
    stripeMock.transfers.create.mockRejectedValueOnce(INSUFFICIENT());
    await payout(tp);

    balance(PAY);
    const res = await payout(tp);

    expect(keys()).toEqual([
      `wallet-settle-${order._id}-${PAY}-ch_full`,
      `wallet-settle-${order._id}-${PAY}-ch_full-try1`,
    ]);
    expect(res.status).toBe(200);
    expect(res.body.payout.amount).toBe(360);
    expect(res.body.undelivered).toBe(0);
    expect(res.body.note).toBeNull();
    expect((await fresh(order)).paymentStatus).toBe('paid');
  });

  it('every refusal moves to the next key', async () => {
    const { tp, order } = await owedJob();
    stripeMock.transfers.create.mockRejectedValue(INSUFFICIENT());

    await payout(tp); await payout(tp); await payout(tp);

    expect(keys()).toEqual(['', '-try1', '-try2'].map((s) => `wallet-settle-${order._id}-${PAY}-ch_full${s}`));
    expect((await fresh(order)).settleAttempts).toBe(3);
  });

  it.each([
    ['no answer from Stripe',  () => Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' })],
    ['a Stripe server error',  () => stripeError('Internal error', { type: 'StripeAPIError', statusCode: 500 })],
    ['"slow down"',            () => stripeError('Too many requests', { type: 'StripeRateLimitError', statusCode: 429, code: 'rate_limit' })],
    ['"same request running"', () => stripeError('In use', { type: 'StripeIdempotencyError', statusCode: 409, code: 'idempotency_key_in_use' })],
  ])('%s: the outcome is unknown, so the SAME key is repeated (it can never send twice)', async (_name, makeError) => {
    const { tp, order } = await owedJob();
    stripeMock.transfers.create.mockRejectedValueOnce(makeError());

    const first = await payout(tp);
    await payout(tp);

    expect(first.body.undelivered).toBe(360);         // still explained
    const key = `wallet-settle-${order._id}-${PAY}-ch_full`;
    expect(keys()).toEqual([key, key]);
    expect((await WorkHoursOrder.findById(order._id).lean()).settleAttempts).toBe(0);
  });

  it('a payout that goes through still says what could not be moved', async () => {
    const { tp } = await owedJob();
    stripeMock.transfers.create.mockRejectedValueOnce(INSUFFICIENT());
    balance(10_000);                                  // $100 from other jobs is available

    const res = await payout(tp);

    expect(res.status).toBe(200);
    expect(res.body.payout.amount).toBe(100);
    expect(res.body.undelivered).toBe(360);
    expect(res.body.note).toMatch(/\$360\.00 of your earnings could not be moved/);
  });

  it('money that is clearing: the answer carries the same explanation', async () => {
    const { tp } = await owedJob();
    stripeMock.transfers.create.mockRejectedValueOnce(INSUFFICIENT());
    balance(0, 5_000);

    const res = await payout(tp);

    expect(res.status).toBe(200);
    expect(res.body.payout).toBeNull();
    expect(res.body.message).toMatch(/still clearing/);
    expect(res.body.note).toMatch(/of your earnings could not be moved/);
    expect(res.body.message).toMatch(/\$360\.00 of your earnings could not be moved/);
  });
});

describe('N27 — a bank change that went through is never reported as rejected', () => {
  const NEW  = { id: 'ba_new', last4: '4321', bank_name: 'NEW BANK', status: 'new' };
  const body = { bankToken: 'btok_new_bank', password: TEST_PASSWORD };
  const setup = async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w', stripeOnboarded: false });
    stripeMock.accounts.createExternalAccount.mockResolvedValue(NEW);
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [NEW, BANK] });
    balance(PAY);
    return pro;
  };
  const expectChanged = (res) => {
    expect(res.body.code).not.toBe('bank_rejected');
    expect(res.status).toBe(200);
    expect(res.body.bank.last4).toBe('4321');
    expect(res.body.payout.amount).toBe(360);
  };

  it('normal case: new bank added, old one removed, owner emailed, payout sent', async () => {
    const pro = await setup();
    const res = await payout(pro, body);
    expectChanged(res);
    expect(stripeMock.accounts.deleteExternalAccount).toHaveBeenCalledWith('acct_w', 'ba_1');
    expect((await TradePro.findById(pro._id).lean()).stripeOnboarded).toBe(true);
    expect(mails().some((m) => m.to === pro.email && /bank/i.test(m.subject))).toBe(true);
  });

  it('the list of old banks cannot be read → still "changed", not "rejected"', async () => {
    const pro = await setup();
    stripeMock.accounts.listExternalAccounts
      .mockRejectedValueOnce(stripeError('Stripe is down', { type: 'StripeAPIError', statusCode: 500 }));
    expectChanged(await payout(pro, body));
  });

  it('Stripe cannot be read at all afterwards → the bank that was just saved is still reported', async () => {
    const pro = await setup();
    stripeMock.accounts.listExternalAccounts.mockRejectedValue(stripeError('Stripe is down', { type: 'StripeAPIError', statusCode: 500 }));
    expectChanged(await payout(pro, body));
  });

  it('removing the old bank fails → still "changed"', async () => {
    const pro = await setup();
    stripeMock.accounts.deleteExternalAccount.mockRejectedValue(stripeError('Cannot delete'));
    expectChanged(await payout(pro, body));
  });

  it('the profile flag cannot be saved → still "changed"', async () => {
    const pro = await setup();
    const spy = vi.spyOn(TradePro, 'findByIdAndUpdate').mockImplementationOnce(() => Promise.reject(new Error('db down')));
    try {
      expectChanged(await payout(pro, body));
    } finally {
      spy.mockRestore();
    }
  });

  it('the email cannot be sent → still "changed"', async () => {
    const pro = await setup();
    sendMail.mockRejectedValue(new Error('mail provider down'));
    expectChanged(await payout(pro, body));
  });

  it('Stripe refuses the new bank → "not accepted", nothing removed, nothing paid', async () => {
    const pro = await setup();
    stripeMock.accounts.createExternalAccount.mockRejectedValue(stripeError('Invalid routing number', { code: 'routing_number_invalid' }));

    const res = await payout(pro, body);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('bank_rejected');
    expect(res.body.message).toMatch(/routing number is not valid/i);
    expect(stripeMock.accounts.deleteExternalAccount).not.toHaveBeenCalled();
    expect(stripeMock.payouts.create).not.toHaveBeenCalled();
    expect((await TradePro.findById(pro._id).lean()).stripeOnboarded).toBe(false);
  });

  it('nothing to pay out yet: the answer still says the bank was saved', async () => {
    const pro = await setup();
    balance(0);
    const res = await payout(pro, body);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('no_funds');
    expect(res.body.bankSaved).toBe(true);
    expect(res.body.bank.last4).toBe('4321');
  });
});

describe('N29 — receipts for a job paid from the wallet are not lost', () => {
  /** Receipt.create fails on the given call numbers (1 = first), works otherwise. */
  const failReceiptSave = (...failing) => {
    const original = Receipt.create.bind(Receipt);
    let n = 0;
    return vi.spyOn(Receipt, 'create').mockImplementation((...args) => {
      n += 1;
      return failing.includes(n) ? Promise.reject(new Error('database write failed')) : original(...args);
    });
  };

  it('saving the receipts fails once → the payout still goes through and the order remembers it owes receipts', async () => {
    const { tp, order } = await owedJob();
    balance(PAY);
    const spy = failReceiptSave(1);
    let res;
    try { res = await payout(tp); } finally { spy.mockRestore(); }

    expect(res.status).toBe(200);
    const after = await fresh(order);
    expect(after.paymentStatus).toBe('paid');
    expect(after.receiptsPending).toBe(true);
    expect(await Receipt.countDocuments({ order_id: order._id })).toBe(0);
  });

  it('…and they are issued the next time the trade pro opens the wallet', async () => {
    const { c, tp, order } = await owedJob();
    balance(PAY);
    const spy = failReceiptSave(1);
    try { await payout(tp); } finally { spy.mockRestore(); }
    sendMail.mockClear();

    expect((await getWallet(tp)).status).toBe(200);

    const receipts = await Receipt.find({ order_id: order._id }).sort({ receipt_type: 1 }).lean();
    expect(receipts.map((r) => r.receipt_type)).toEqual(['contractor', 'trade']);
    expect(receiptMails().map((m) => m.to).sort()).toEqual([c.email, tp.email].sort());
    expect((await fresh(order)).receiptsPending).toBe(false);

    // and only once
    await getWallet(tp);
    expect(await Receipt.countDocuments({ order_id: order._id })).toBe(2);
    expect(receiptMails()).toHaveLength(2);
  });

  it('only the SECOND receipt failed → the missing one is issued when the contractor opens Receipts', async () => {
    const { c, tp, order } = await owedJob();
    balance(PAY);
    const spy = failReceiptSave(2);
    try { await payout(tp); } finally { spy.mockRestore(); }
    expect((await Receipt.find({ order_id: order._id }).lean()).map((r) => r.receipt_type)).toEqual(['contractor']);
    expect((await fresh(order)).receiptsPending).toBe(true);
    sendMail.mockClear();

    const res = await request(app).get('/api/contractor/receipts').set(asContractor(c));

    expect(res.status).toBe(200);
    expect(res.body.receipts).toHaveLength(1);                  // the contractor's own, issued once
    const receipts = await Receipt.find({ order_id: order._id }).sort({ receipt_type: 1 }).lean();
    expect(receipts.map((r) => r.receipt_type)).toEqual(['contractor', 'trade']);
    expect(receiptMails().map((m) => m.to)).toEqual([tp.email]);
    expect((await fresh(order)).receiptsPending).toBe(false);
  });

  it('the trade pro\'s Receipts page retries too', async () => {
    const { tp, order } = await owedJob();
    balance(PAY);
    const spy = failReceiptSave(1);
    try { await payout(tp); } finally { spy.mockRestore(); }

    const res = await request(app).get('/api/trade/receipts').set(asTrade(tp));

    expect(res.body.receipts).toHaveLength(1);
    expect(await Receipt.countDocuments({ order_id: order._id })).toBe(2);
  });

  it('a normal payout leaves nothing pending', async () => {
    const { tp, order } = await owedJob();
    balance(PAY);
    await payout(tp);
    expect(await Receipt.countDocuments({ order_id: order._id })).toBe(2);
    expect((await fresh(order)).receiptsPending).toBe(false);
  });

  it('old paid orders without receipts are NOT touched by the retry', async () => {
    const { c, tp, order } = await owedJob({ paymentStatus: 'paid', stripeTransferId: 'tr_old', transferred_sum: 360 });

    await getWallet(tp);
    await request(app).get('/api/contractor/receipts').set(asContractor(c));
    await request(app).get('/api/trade/receipts').set(asTrade(tp));

    expect(await Receipt.countDocuments({ order_id: order._id })).toBe(0);
    expect(receiptMails()).toHaveLength(0);
  });
});
