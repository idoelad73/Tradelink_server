import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import { stripeMock } from '../mocks/stripe.js';
import {
  createContractor, createTradePro, createSite,
  createPendingPaymentMessage, createDepositMessage,
  asContractor, asTrade,
} from '../helpers/factories.js';

// The wallet ACCUMULATES: every approved job adds its payout (after
// commission) to the pro's own Stripe account, and nothing goes to their bank
// until THEY ask. One payout then sends the whole balance — Stripe moves the
// money, on TradeLink's instruction.

const approve = (contractor, pending) =>
  request(app).patch(`/api/contractor/payment-approvals/${pending._id}`).set(asContractor(contractor)).send({ status: 'approved' });

describe('Wallet — many jobs, one payout', () => {
  it('collects three jobs into the wallet without paying out, then pays the total in a single payout', async () => {
    const contractor = await createContractor();
    const trade      = await createTradePro({ hourlyRate: 50, stripeAccountId: 'acct_wallet' });
    const site       = await createSite(contractor);
    await createDepositMessage({ contractor, tradePro: trade, site, minDeposit: 10_000 });

    // Three separate jobs (days), each 8h × $50 = $400 → $360 after the 10% fee
    for (const date of ['2026-03-02', '2026-03-03', '2026-03-04']) {
      const pending = await createPendingPaymentMessage({ contractor, tradePro: trade, site, date, actualHours: 8 });
      expect((await approve(contractor, pending)).status).toBe(200);
    }

    // Each approval moved that job's money into the pro's Stripe wallet…
    const transfers = stripeMock.transfers.create.mock.calls.map(([p]) => p);
    expect(transfers).toHaveLength(3);
    for (const t of transfers) expect(t).toMatchObject({ destination: 'acct_wallet', amount: 36_000 });
    // …and nothing went to the bank: approvals never create payouts
    expect(stripeMock.payouts.create).not.toHaveBeenCalled();

    // Stripe now holds $1,080 in the wallet; the pro presses Payout once
    stripeMock.balance.retrieve.mockResolvedValue({
      available: [{ amount: 108_000, currency: 'usd' }],
      pending:   [{ amount: 0, currency: 'usd' }],
    });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [{ id: 'ba_1', last4: '6789', bank_name: 'STRIPE TEST BANK' }] });

    const res = await request(app).post('/api/trade/wallet/payout').set(asTrade(trade)).send({});
    expect(res.status).toBe(200);
    expect(stripeMock.payouts.create).toHaveBeenCalledTimes(1);
    expect(stripeMock.payouts.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 108_000, currency: 'usd' }),
      { stripeAccount: 'acct_wallet' },   // paid FROM the pro's own Stripe account, by Stripe
    );
    expect(res.body.payout.amount).toBe(1080);

    // The wallet lists all three jobs as being in the wallet
    const wallet = await request(app).get('/api/trade/wallet').set(asTrade(trade));
    expect(wallet.body.jobs).toHaveLength(3);
    expect(wallet.body.jobs.every((j) => j.status === 'in_wallet')).toBe(true);
    expect(wallet.body.earned).toBe(1080);
  });

  it('new wallet accounts are created with MANUAL payouts — Stripe never pays out on its own', async () => {
    const res = await request(app).post('/api/auth/register/trade')
      .field('fullName', 'Agg Test').field('email', `agg${Date.now()}@test.local`).field('password', 'Abcdefg!')
      .field('phone', '5550200').field('address', '1 Main St').field('city', 'New York').field('state', 'NY')
      .field('zip', '10001').field('professionality', 'Painter').field('hourlyRate', '50').field('employmentType', 'subcontractor').field('termsVersion', '2026-10-18').field('stripeTosAccepted', 'true');
    expect(res.status).toBe(201);
    expect(stripeMock.accounts.create.mock.calls[0][0].settings).toEqual({ payouts: { schedule: { interval: 'manual' } } });
  });
});
