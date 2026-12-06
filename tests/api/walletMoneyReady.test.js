import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import { sendMail } from '../setup.js';
import { stripeMock, stripeWebhookEvent } from '../mocks/stripe.js';
import TradePro from '../../models/TradePro.js';
import { createTradePro, asTrade } from '../helpers/factories.js';

// Stripe's balance.available event (from the pro's wallet account) means money
// finished clearing: the pro is emailed once that it's ready to pay out.

const fireAvailable = (account, cents) => {
  stripeWebhookEvent({
    type: 'balance.available', account,
    data: { object: { object: 'balance', available: [{ amount: cents, currency: 'usd' }], pending: [{ amount: 0, currency: 'usd' }] } },
  });
  return request(app).post('/api/stripe/webhook')
    .set('stripe-signature', 'sig_test').set('Content-Type', 'application/json').send(Buffer.from('{}'));
};
const readyMails = (to) => sendMail.mock.calls.map(([m]) => m).filter((m) => m.to === to && /ready to pay out/.test(m.subject));

describe('Wallet — "money ready to pay out" email', () => {
  it('emails the pro the cleared amount, with a link to the wallet', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_ready' });
    expect((await fireAvailable('acct_ready', 14_240)).status).toBe(200);

    const [mail] = readyMails(pro.email);
    expect(mail.subject).toContain('$142.40');
    expect(mail.html).toContain('/dashboard/trade/wallet');
    expect((await TradePro.findById(pro._id).lean()).walletNotifiedCents).toBe(14_240);
  });

  it('a repeated / retried event sends no second email', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_ready' });
    await fireAvailable('acct_ready', 14_240);
    await fireAvailable('acct_ready', 14_240);
    expect(readyMails(pro.email)).toHaveLength(1);
  });

  it('more money clearing later is announced with the new total', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_ready' });
    await fireAvailable('acct_ready', 14_240);
    await fireAvailable('acct_ready', 24_240);
    expect(readyMails(pro.email).map((m) => m.subject)).toEqual([
      expect.stringContaining('$142.40'), expect.stringContaining('$242.40'),
    ]);
  });

  it('after a payout, the next money that clears is announced again', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_ready', hourlyRate: 50 });
    await fireAvailable('acct_ready', 14_240);

    stripeMock.balance.retrieve.mockResolvedValue({ available: [{ amount: 14_240, currency: 'usd' }], pending: [{ amount: 0, currency: 'usd' }] });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [{ id: 'ba_1', last4: '6789', bank_name: 'STRIPE TEST BANK' }] });
    expect((await request(app).post('/api/trade/wallet/payout').set(asTrade(pro)).send({})).status).toBe(200);
    expect((await TradePro.findById(pro._id).lean()).walletNotifiedCents).toBe(0);

    await fireAvailable('acct_ready', 5_000);
    expect(readyMails(pro.email).map((m) => m.subject)).toEqual([
      expect.stringContaining('$142.40'), expect.stringContaining('$50.00'),
    ]);
  });

  it('an account that is not a TradeLink pro is ignored', async () => {
    expect((await fireAvailable('acct_unknown', 10_000)).status).toBe(200);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('nothing available → no email', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_ready' });
    await fireAvailable('acct_ready', 0);
    expect(readyMails(pro.email)).toHaveLength(0);
  });
});
