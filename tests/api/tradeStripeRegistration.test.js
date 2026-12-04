import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';
import { stripeMock } from '../mocks/stripe.js';

// Registration creates the trade pro's Stripe wallet account: a Custom account
// with NO bank and NO SSN. Earnings collect there; the bank is only asked for
// when the pro presses "Payout" in their wallet.
const register = (extra = {}) => {
  const email = `t${Date.now()}${Math.random().toString(36).slice(2)}@test.local`;
  let req = request(app)
    .post('/api/auth/register/trade')
    .field('fullName',        'Ziv Segev')
    .field('email',           email)
    .field('password',        'Abcdefg!')
    .field('phone',           '(646) 644-3824')
    .field('address',         '182 Bennett Avenue')
    .field('city',            'New York')
    .field('state',           'ny')
    .field('zip',             '10040')
    .field('professionality', 'Electrician').field('hourlyRate', '50').field('employmentType', 'self_employed').field('termsVersion', '2026-10-18');
  for (const [k, v] of Object.entries(extra)) req = req.field(k, v);
  return req.then((res) => ({ res, email }));
};

describe('Trade registration — Stripe wallet account', () => {
  it('creates a Custom transfers-only account with manual payouts and stores only its id', async () => {
    const { res, email } = await register({ stripeTosAccepted: 'true' });
    expect(res.status).toBe(201);

    expect(stripeMock.accounts.create).toHaveBeenCalledTimes(1);
    const [params, opts] = stripeMock.accounts.create.mock.calls[0];
    expect(params).toMatchObject({
      type:          'custom',
      country:       'US',
      email,
      business_type: 'individual',
      capabilities:  { transfers: { requested: true } },
      settings:      { payouts: { schedule: { interval: 'manual' } } },
      business_profile: { mcc: '1731' },
      individual: {
        first_name: 'Ziv', last_name: 'Segev', email, phone: '+16466443824',
        address: { line1: '182 Bennett Avenue', city: 'New York', state: 'NY', postal_code: '10040', country: 'US' },
      },
    });
    expect(params.capabilities.card_payments).toBeUndefined();
    expect(params.tos_acceptance.ip).toBeTruthy();
    expect(params.tos_acceptance.date).toBeGreaterThan(0);
    expect(opts.idempotencyKey).toMatch(/^trade-wallet-/);

    const saved = await TradePro.findOne({ email }).lean();
    expect(saved.stripeAccountId).toBe('acct_test_new');
    expect(saved.stripeOnboarded).toBe(false);
  });

  it('never sends a bank account or SSN to Stripe', async () => {
    await register({ stripeTosAccepted: 'true', bankToken: 'btok_x', ssnLast4: '1234', routingNumber: '110000000' });
    const [params] = stripeMock.accounts.create.mock.calls[0];
    expect(JSON.stringify(params)).not.toMatch(/btok_x|1234|110000000|ssn|external_account/);
    expect(stripeMock.accounts.createExternalAccount).not.toHaveBeenCalled();
  });

  it('passes the optional date of birth through', async () => {
    await register({ stripeTosAccepted: 'true', dob: '1985-04-12' });
    expect(stripeMock.accounts.create.mock.calls[0][0].individual.dob).toEqual({ year: 1985, month: 4, day: 12 });
  });

  it('does not create the account unless Stripe\'s agreement was accepted', async () => {
    const { res, email } = await register();
    expect(res.status).toBe(201);
    expect(stripeMock.accounts.create).not.toHaveBeenCalled();
    expect((await TradePro.findOne({ email }).lean()).stripeAccountId).toBeNull();
  });

  it('retries with name + email only when Stripe rejects a personal detail', async () => {
    stripeMock.accounts.create
      .mockRejectedValueOnce(Object.assign(new Error('Invalid phone'), { param: 'individual[phone]' }))
      .mockResolvedValueOnce({ id: 'acct_min' });
    const { res, email } = await register({ stripeTosAccepted: 'true' });
    expect(res.status).toBe(201);
    expect(stripeMock.accounts.create).toHaveBeenCalledTimes(2);
    const retry = stripeMock.accounts.create.mock.calls[1][0].individual;
    expect(Object.keys(retry).sort()).toEqual(['email', 'first_name', 'last_name']);
    expect((await TradePro.findOne({ email }).lean()).stripeAccountId).toBe('acct_min');
  });

  it('still registers when Stripe is down — the wallet creates the account later', async () => {
    stripeMock.accounts.create.mockRejectedValueOnce(new Error('stripe down'));
    const { res, email } = await register({ stripeTosAccepted: 'true' });
    expect(res.status).toBe(201);
    expect((await TradePro.findOne({ email }).lean()).stripeAccountId).toBeNull();
  });
});
