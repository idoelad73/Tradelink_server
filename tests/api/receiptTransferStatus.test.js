import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Receipt from '../../models/Receipt.js';
import { stripeMock, stripeWebhookEvent } from '../mocks/stripe.js';
import { createContractor, createTradePro, asTrade } from '../helpers/factories.js';

// receipts.money_transfer_status: 'paid' while the pro's money waits in their
// wallet, 'payout' once a payout sent it to their bank.

let n = 0;
async function job(contractor, pro, paymentSum, createdAt) {
  const order_id = new (await import('mongoose')).default.Types.ObjectId();
  const base = { order_id, contractor_id: contractor._id, trade_id: pro._id, payment_sum: paymentSum, createdAt };
  await Receipt.create({ ...base, receipt_number: `C-${++n}`, receipt_type: 'contractor' });
  await Receipt.create({ ...base, receipt_number: `T-${++n}`, receipt_type: 'trade' });
  return order_id;
}
const statusOf = async (order_id) => (await Receipt.find({ order_id }).lean()).map((r) => r.money_transfer_status);

function payout(pro, cents, id = 'po_1') {
  stripeMock.balance.retrieve.mockResolvedValue({ available: [{ amount: cents, currency: 'usd' }], pending: [{ amount: 0, currency: 'usd' }] });
  stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [{ id: 'ba_1', last4: '6789' }] });
  stripeMock.payouts.create.mockResolvedValueOnce({ id, amount: cents, status: 'pending', created: 1_800_000_000, arrival_date: null });
  return request(app).post('/api/trade/wallet/payout').set(asTrade(pro)).send({});
}

describe('Receipts — money transfer status', () => {
  it('a new receipt is "paid" (money in the wallet)', async () => {
    const r = await Receipt.create({ receipt_number: 'X-1', receipt_type: 'trade' });
    expect(r.money_transfer_status).toBe('paid');
  });

  it('a payout marks the jobs it covers as "payout" — both receipts, oldest first', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ stripeAccountId: 'acct_po' });
    const a = await job(contractor, pro, 38,  new Date('2026-12-01'));
    const b = await job(contractor, pro, 100, new Date('2026-12-02'));
    const c = await job(contractor, pro, 50,  new Date('2026-12-03'));   // still clearing — not in this payout

    expect((await payout(pro, 13_800)).status).toBe(200);

    expect(await statusOf(a)).toEqual(['payout', 'payout']);
    expect(await statusOf(b)).toEqual(['payout', 'payout']);
    expect(await statusOf(c)).toEqual(['paid', 'paid']);
    expect(await Receipt.findOne({ order_id: a, receipt_type: 'trade' }).lean()).toMatchObject({ payout_id: 'po_1' });
  });

  it('uses when Stripe released each job\'s money — a newer job that cleared first is the one paid out', async () => {
    // The real case: two older $19 jobs still clearing, a new $38 job cleared
    // at once and was paid out 30 seconds later
    const contractor = await createContractor();
    const pro = await createTradePro({ stripeAccountId: 'acct_po' });
    const old1 = await job(contractor, pro, 19, new Date('2026-12-02'));
    const old2 = await job(contractor, pro, 19, new Date('2026-12-02T01:00:00Z'));
    const fresh = await job(contractor, pro, 38, new Date('2026-12-06'));
    const PAYOUT_AT = 1_800_000_000;
    stripeMock.transfers.list.mockResolvedValue({ has_more: false, data: [
      { id: 'tr_1', metadata: { orderId: String(old1) },  destination_payment: 'py_1' },
      { id: 'tr_2', metadata: { orderId: String(old2) },  destination_payment: 'py_2' },
      { id: 'tr_3', metadata: { orderId: String(fresh) }, destination_payment: 'py_3' },
    ] });
    stripeMock.balanceTransactions.list.mockResolvedValue({ has_more: false, data: [
      { id: 'txn_1', source: 'py_1', available_on: PAYOUT_AT + 86_400 },   // still clearing
      { id: 'txn_2', source: 'py_2', available_on: PAYOUT_AT + 86_400 },   // still clearing
      { id: 'txn_3', source: 'py_3', available_on: PAYOUT_AT - 30 },       // cleared
    ] });

    expect((await payout(pro, 3_800)).status).toBe(200);   // payout.created = PAYOUT_AT (see payout())

    expect(await statusOf(fresh)).toEqual(['payout', 'payout']);
    expect(await statusOf(old1)).toEqual(['paid', 'paid']);
    expect(await statusOf(old2)).toEqual(['paid', 'paid']);
  });

  it('a failed payout (webhook) puts its receipts back to "paid"', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ stripeAccountId: 'acct_po' });
    const a = await job(contractor, pro, 38, new Date('2026-12-01'));
    await payout(pro, 3_800, 'po_fail');
    expect(await statusOf(a)).toEqual(['payout', 'payout']);

    stripeWebhookEvent({ type: 'payout.failed', account: 'acct_po', data: { object: { id: 'po_fail', status: 'failed' } } });
    await request(app).post('/api/stripe/webhook').set('stripe-signature', 'sig').set('Content-Type', 'application/json').send(Buffer.from('{}')).expect(200);

    expect(await statusOf(a)).toEqual(['paid', 'paid']);
    expect(await Receipt.findOne({ order_id: a, receipt_type: 'trade' }).lean()).toMatchObject({ payout_id: null });
  });

  it('another pro\'s receipts are never touched', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ stripeAccountId: 'acct_po' });
    const other = await createTradePro({ stripeAccountId: 'acct_other' });
    const theirs = await job(contractor, other, 38, new Date('2026-12-01'));
    await payout(pro, 3_800);
    expect(await statusOf(theirs)).toEqual(['paid', 'paid']);
  });
});
