import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';
import WorkHoursOrder from '../../models/WorkHoursOrder.js';
import { stripeMock } from '../mocks/stripe.js';
import { sendMail } from '../setup.js';
import { createTradePro, createContractor, createSite, asTrade, asContractor, TEST_PASSWORD } from '../helpers/factories.js';

// Adding or changing the bank account needs the account password
const PW = { password: TEST_PASSWORD };

const BANK = { id: 'ba_1', last4: '6789', bank_name: 'STRIPE TEST BANK', status: 'new' };
const balance = (availableCents, pendingCents = 0) =>
  stripeMock.balance.retrieve.mockResolvedValue({
    available: [{ amount: availableCents, currency: 'usd' }],
    pending:   [{ amount: pendingCents,   currency: 'usd' }],
  });

async function approvedOrder(pro, overrides = {}) {
  const c = await createContractor({ companyName: 'Acme Builders' });
  const site = await createSite(c, { name: 'Downtown Tower' });
  return WorkHoursOrder.create({
    contractor_id: c._id, trade_id: pro._id, site_id: site._id, date: '2026-11-20',
    actual_hours: 8, hourly_rate: 50, workers_no: 1, order_sum: 400, fee_sum: 40, payment_sum: 360,
    status: 'approved', paymentStatus: 'paid', stripeTransferId: 'tr_1', stripePaymentIntentId: 'pi_test_deposit',
    ...overrides,
  });
}

describe('GET /api/trade/wallet', () => {
  it('lists approved jobs with the amount after commission, and the Stripe balance', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    await approvedOrder(pro);
    await approvedOrder(pro, { date: '2026-11-21', stripeTransferId: null, paymentStatus: 'failed', payoutBlockedCode: 'no_account' });
    balance(36_000, 5_000);
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });

    const res = await request(app).get('/api/trade/wallet').set(asTrade(pro));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ hasAccount: true, available: 360, pending: 50, earned: 720, onHold: 360 });
    expect(res.body.bank).toEqual({ last4: '6789', bankName: 'STRIPE TEST BANK', status: 'new' });
    expect(res.body.jobs).toHaveLength(2);
    expect(res.body.jobs[0]).toMatchObject({ date: '2026-11-21', project: 'Downtown Tower', contractor: 'Acme Builders', amount: 360, status: 'on_hold' });
    // The wallet shows what the pro earns — not the job total or TradeLink's commission
    expect(res.body.jobs[0]).not.toHaveProperty('total');
    expect(res.body.jobs[0]).not.toHaveProperty('fee');
    expect(res.body.jobs[1].status).toBe('in_wallet');
    // Balance is read from the pro's OWN account
    expect(stripeMock.balance.retrieve).toHaveBeenCalledWith({ stripeAccount: 'acct_w' });
  });

  it('works for a pro with no wallet account yet', async () => {
    const pro = await createTradePro({ stripeAccountId: null });
    const res = await request(app).get('/api/trade/wallet').set(asTrade(pro));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ hasAccount: false, available: 0, bank: null, jobs: [] });
  });

  it('is for trade pros only', async () => {
    const c = await createContractor();
    expect([401, 403]).toContain((await request(app).get('/api/trade/wallet').set(asContractor(c))).status);
  });
});

describe('POST /api/trade/wallet/payout', () => {
  const payout = (pro, body) => request(app).post('/api/trade/wallet/payout').set(asTrade(pro)).send(body);

  it('attaches the bank from the token and pays out the whole available balance', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
    balance(36_000);

    const res = await payout(pro, { bankToken: 'btok_us_verified', ...PW });

    expect(res.status).toBe(200);
    expect(stripeMock.accounts.createExternalAccount).toHaveBeenCalledWith('acct_w', { external_account: 'btok_us_verified', default_for_currency: true });
    expect(stripeMock.payouts.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 36_000, currency: 'usd' }), { stripeAccount: 'acct_w' });
    expect(res.body.payout).toMatchObject({ amount: 360, status: 'pending' });
    expect(res.body.bank.last4).toBe('6789');
    expect((await TradePro.findById(pro._id).lean()).stripeOnboarded).toBe(true);
  });

  it('asks for bank details when none are on file', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    const res = await payout(pro, {});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('bank_required');
    expect(stripeMock.payouts.create).not.toHaveBeenCalled();
  });

  it('rejects anything that is not a Stripe bank token', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    const res = await payout(pro, { bankToken: '110000000/000123456789' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('bad_token');
    expect(stripeMock.accounts.createExternalAccount).not.toHaveBeenCalled();
  });

  it('saves the bank and explains when the money is still clearing', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
    balance(0, 1_900);
    const res = await payout(pro, { bankToken: 'btok_us_verified', ...PW });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ payout: null, bankSaved: true, clearing: 19, bank: { last4: '6789' } });
    expect(res.body.message).toMatch(/19\.00 is still clearing/);
    expect(stripeMock.accounts.createExternalAccount).toHaveBeenCalled();
    expect(stripeMock.payouts.create).not.toHaveBeenCalled();
  });

  it('says so when the wallet is empty', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
    balance(0, 0);
    const res = await payout(pro, {});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('no_funds');
  });

  it('delivers owed job money into the wallet before paying out', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    const owed = await approvedOrder(pro, { stripeTransferId: null, paymentStatus: 'failed', payoutBlockedCode: 'no_account' });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
    // The contractor's $1,000 deposit was captured — it covers this $400 job
    stripeMock.paymentIntents.retrieve.mockResolvedValue({
      id: 'pi_test_deposit', status: 'succeeded', latest_charge: 'ch_dep', amount: 100_000, amount_received: 100_000,
    });
    balance(36_000);

    const res = await payout(pro, {});

    expect(res.status).toBe(200);
    expect(stripeMock.transfers.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 36_000, destination: 'acct_w', source_transaction: 'ch_dep' }),
      { idempotencyKey: `wallet-settle-${owed._id}-36000-ch_dep` });
    const after = await WorkHoursOrder.findById(owed._id).lean();
    expect(after).toMatchObject({ paymentStatus: 'paid', payoutBlockedCode: null, transferred_sum: 360 });
  });

  it('creates the wallet for an older pro only after they accept Stripe\'s agreement', async () => {
    const pro = await createTradePro({ stripeAccountId: null });
    const refused = await payout(pro, { bankToken: 'btok_us_verified', ...PW });
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('terms_required');
    expect(stripeMock.accounts.create).not.toHaveBeenCalled();

    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
    balance(0);
    const res = await payout(pro, { bankToken: 'btok_us_verified', acceptStripeTerms: true, ...PW });
    expect(stripeMock.accounts.create).toHaveBeenCalledTimes(1);
    expect((await TradePro.findById(pro._id).lean()).stripeAccountId).toBe('acct_test_new');
    expect(res.body.code).toBe('no_funds');
  });

  it('reports when Stripe needs more identity details before paying out', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
    balance(36_000);
    stripeMock.payouts.create.mockRejectedValueOnce(new Error('Payouts disabled'));
    stripeMock.accounts.retrieve.mockResolvedValueOnce({ id: 'acct_w', requirements: { currently_due: ['individual.ssn_last_4'] } });

    const res = await payout(pro, {});
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'verification_required', requirements: ['ssn'],
      verification: { required: true, items: ['ssn'] },
    });
    // The pro is pointed at something they can do themselves — not "contact support"
    expect(res.body.message).toMatch(/Verify with Stripe/);
    expect(res.body.message).not.toMatch(/contact TradeLink support/i);
  });
});

// W7 — when Stripe asks for identity details, the trade pro can give them to
// Stripe directly, on Stripe's own page. It used to end in "contact support".
describe('wallet identity verification', () => {
  const verifyLink = (pro, body) => request(app).post('/api/trade/wallet/verify-link').set(asTrade(pro)).send(body);
  const needs = (requirements) =>
    stripeMock.accounts.retrieve.mockResolvedValue({ id: 'acct_w', capabilities: { transfers: 'active' }, requirements });

  it('GET /wallet says nothing is needed for a healthy account', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    const res = await request(app).get('/api/trade/wallet').set(asTrade(pro));
    expect(res.body.verification).toEqual({ required: false, pastDue: false, pending: false, items: [], deadline: null });
  });

  it('GET /wallet tells the pro what Stripe needs, in plain keys', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    needs({
      currently_due: ['individual.ssn_last_4', 'individual.dob.day', 'individual.dob.month', 'individual.dob.year', 'individual.address.line1'],
      past_due:      ['individual.verification.document'],
      current_deadline: 1796083200,
    });

    const res = await request(app).get('/api/trade/wallet').set(asTrade(pro));

    expect(res.body.verification).toMatchObject({ required: true, pastDue: true, pending: false, deadline: '2026-12-01' });
    expect(res.body.verification.items.sort()).toEqual(['address', 'dob', 'id_document', 'ssn']);
    expect(JSON.stringify(res.body.verification)).not.toMatch(/individual\./);   // no Stripe field names
  });

  it('a missing bank account or agreement is not an identity check', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    needs({ currently_due: ['external_account', 'tos_acceptance.date'], past_due: [] });
    const res = await request(app).get('/api/trade/wallet').set(asTrade(pro));
    expect(res.body.verification).toMatchObject({ required: false, items: [] });
  });

  it('says so when Stripe is still checking what was submitted', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    needs({ currently_due: [], past_due: [], pending_verification: ['individual.verification.document'] });
    const res = await request(app).get('/api/trade/wallet').set(asTrade(pro));
    expect(res.body.verification).toMatchObject({ required: false, pending: true });
  });

  it('the wallet still loads if the account cannot be read', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    balance(36_000);
    stripeMock.accounts.retrieve.mockRejectedValue(new Error('Stripe is unavailable'));
    const res = await request(app).get('/api/trade/wallet').set(asTrade(pro));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: 360, verification: { required: false } });
  });

  it('gives a link to Stripe\'s own page for the pro\'s own account', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    stripeMock.accountLinks.create.mockResolvedValue({ url: 'https://connect.stripe.com/setup/c/acct_w/abc' });

    const res = await verifyLink(pro, PW);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ url: 'https://connect.stripe.com/setup/c/acct_w/abc' });
    expect(stripeMock.accountLinks.create).toHaveBeenCalledWith({
      account:     'acct_w',
      type:        'account_onboarding',
      return_url:  'http://localhost:5173/dashboard/trade/wallet?verify=done',
      refresh_url: 'http://localhost:5173/dashboard/trade/wallet?verify=expired',
    });
  });

  it('the return address cannot be changed by the request', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    await verifyLink(pro, { ...PW, return_url: 'https://evil.example/x', refresh_url: 'https://evil.example/y', account: 'acct_someone_else' });
    const sent = stripeMock.accountLinks.create.mock.calls[0][0];
    expect(sent.account).toBe('acct_w');
    expect(JSON.stringify(sent)).not.toContain('evil.example');
  });

  it('needs the account password — Stripe\'s page can also edit the bank account', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });

    const none  = await verifyLink(pro, {});
    const wrong = await verifyLink(pro, { password: 'not-the-password' });
    const odd   = await verifyLink(pro, { password: { $ne: null } });

    expect([none.status, none.body.code]).toEqual([400, 'password_required']);
    expect([wrong.status, wrong.body.code]).toEqual([403, 'password_incorrect']);
    expect(odd.status).toBe(400);
    expect(stripeMock.accountLinks.create).not.toHaveBeenCalled();
  });

  it('a pro without a wallet is told to set it up first', async () => {
    const pro = await createTradePro({ stripeAccountId: null });
    const res = await verifyLink(pro, PW);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('no_wallet');
    expect(stripeMock.accountLinks.create).not.toHaveBeenCalled();
  });

  it('is for trade pros only', async () => {
    const c = await createContractor();
    const res = await request(app).post('/api/trade/wallet/verify-link').set(asContractor(c)).send(PW);
    expect([401, 403]).toContain(res.status);
    expect((await request(app).post('/api/trade/wallet/verify-link').send(PW)).status).toBe(401);
  });

  it('when Stripe cannot make the link, the answer is plain and hides Stripe\'s text', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    stripeMock.accountLinks.create.mockRejectedValue(stripeError('You must set your platform profile at https://dashboard.stripe.com/settings/connect (acct_1PLATFORM, req_abc123)'));

    const res = await verifyLink(pro, PW);

    expect(res.status).toBe(502);
    expect(res.body.code).toBe('verify_unavailable');
    expectNoStripeText(res.body);
  });
});

// W8 — Stripe's own error text never reaches the browser.
describe('Stripe error text stays on the server', () => {
  const payout = (pro, body) => request(app).post('/api/trade/wallet/payout').set(asTrade(pro)).send(body);

  it('a rejected bank account: plain reason, no Stripe text', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    stripeMock.accounts.createExternalAccount.mockRejectedValue(
      stripeError('No such token: btok_x; request req_abc123 on acct_1PLATFORM — see https://dashboard.stripe.com/logs/req_abc123'));

    const res = await payout(pro, { bankToken: 'btok_x', ...PW });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('bank_rejected');
    expect(res.body.message).toMatch(/bank details were not accepted/i);
    expectNoStripeText(res.body);
  });

  it('a rejected bank account with a known cause says what to fix', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    stripeMock.accounts.createExternalAccount.mockRejectedValue(
      stripeError('Routing number 110000001 is invalid (req_abc123)', { code: 'routing_number_invalid' }));

    const res = await payout(pro, { bankToken: 'btok_x', ...PW });

    expect(res.body.message).toBe('The routing number is not valid. Please check it and try again.');
    expectNoStripeText(res.body);
  });

  it('a failed payout: plain reason, no Stripe text', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
    balance(36_000);
    stripeMock.payouts.create.mockRejectedValue(
      stripeError('Cannot create payouts on acct_1PLATFORM; request req_abc123, see https://dashboard.stripe.com/acct_1PLATFORM'));

    const res = await payout(pro, {});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('payout_failed');
    expect(res.body.message).toMatch(/payout could not be sent/i);
    expectNoStripeText(res.body);
  });

  it('a Stripe error that reaches the central error handler is not passed on', async () => {
    // Wallet creation for an older account fails at Stripe → next(err)
    const pro = await createTradePro({ stripeAccountId: null });
    stripeMock.accounts.create.mockRejectedValue(
      stripeError('Your platform acct_1PLATFORM is not allowed to create custom accounts (req_abc123)', { statusCode: 400 }));

    const res = await payout(pro, { bankToken: 'btok_x', acceptStripeTerms: true, ...PW });

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ success: false, code: 'payment_provider_error' });
    expectNoStripeText(res.body);
  });
});

/** An error shaped like the ones the Stripe SDK throws. */
function stripeError(message, extra = {}) {
  return Object.assign(new Error(message), {
    type: 'StripeInvalidRequestError', rawType: 'invalid_request_error', statusCode: 400, requestId: 'req_abc123', ...extra,
  });
}
function expectNoStripeText(body) {
  const text = JSON.stringify(body);
  expect(text).not.toMatch(/req_[A-Za-z0-9]+/);
  expect(text).not.toMatch(/acct_1PLATFORM/);
  expect(text).not.toMatch(/dashboard\.stripe\.com/);
  expect(text).not.toMatch(/btok_/);
  expect(text).not.toMatch(/No such|Cannot create|platform profile|110000001/);
}

// W9 — a double-click (or the same request delivered twice) makes ONE payout.
describe('POST /api/trade/wallet/payout — one payout per request', () => {
  const payout = (pro, body = {}) => request(app).post('/api/trade/wallet/payout').set(asTrade(pro)).send(body);
  const mailsTo = (email) => sendMail.mock.calls.map(([m]) => m).filter((m) => m.to === email);
  async function ready(availableCents = 36_000) {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
    balance(availableCents);
    return pro;
  }
  const slowStripe = (ms = 150) =>
    stripeMock.payouts.create.mockImplementation(async ({ amount }) => {
      await new Promise((r) => setTimeout(r, ms));
      return { id: 'po_test', amount, status: 'pending', arrival_date: 1796083200 };
    });

  it('two requests at the same moment → one payout, the other is told it is already being sent', async () => {
    const pro = await ready();
    slowStripe();

    const results = await Promise.all([payout(pro), payout(pro)]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const refused = results.find((r) => r.status === 409);
    expect(refused.body.code).toBe('payout_in_progress');
    expect(refused.body.message).toMatch(/already being sent/i);
    expect(stripeMock.payouts.create).toHaveBeenCalledOnce();
    expect(mailsTo(pro.email)).toHaveLength(1);
  });

  it('five at once → still one payout', async () => {
    const pro = await ready();
    slowStripe();
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => payout(pro)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.body.code === 'payout_in_progress')).toHaveLength(4);
    expect(stripeMock.payouts.create).toHaveBeenCalledOnce();
  });

  it('one pro\'s payout does not block another pro', async () => {
    const a = await ready();
    const b = await createTradePro({ stripeAccountId: 'acct_b' });
    slowStripe();
    const [ra, rb] = await Promise.all([payout(a), payout(b)]);
    expect([ra.status, rb.status]).toEqual([200, 200]);
  });

  it('the next request works again once the first has finished', async () => {
    const pro = await ready();
    expect((await payout(pro)).status).toBe(200);
    expect((await payout(pro)).status).toBe(200);
    expect(stripeMock.payouts.create).toHaveBeenCalledTimes(2);
  });

  it('…also after a request that failed or was refused', async () => {
    const pro = await ready();
    stripeMock.payouts.create.mockRejectedValueOnce(new Error('boom'));
    expect((await payout(pro)).status).toBe(409);                           // payout_failed
    expect((await payout(pro, { bankToken: 'not-a-token' })).status).toBe(400);
    stripeMock.balance.retrieve.mockRejectedValueOnce(new Error('unexpected'));
    expect((await payout(pro)).status).toBe(500);                           // unexpected error
    expect((await payout(pro)).status).toBe(200);                           // not locked out
  });

  it('passes the browser\'s request id to Stripe as the idempotency key', async () => {
    const pro = await ready();
    await payout(pro, { requestId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890' });
    expect(stripeMock.payouts.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 36_000 }),
      { stripeAccount: 'acct_w', idempotencyKey: `wallet-payout-${pro._id}-a1b2c3d4-e5f6-7890-abcd-ef1234567890` });
  });

  it('works without a request id (older clients)', async () => {
    const pro = await ready();
    await payout(pro);
    expect(stripeMock.payouts.create.mock.calls[0][1]).toEqual({ stripeAccount: 'acct_w' });
  });

  it.each([
    ['too short',      'abc'],
    ['odd characters', 'abc def/../ghi!!'],
    ['not text',       { $ne: null }],
    ['too long',       'x'.repeat(65)],
  ])('refuses a request id that is %s — nothing is done', async (_name, requestId) => {
    const pro = await ready();
    const res = await payout(pro, { requestId });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('bad_request_id');
    expect(stripeMock.payouts.create).not.toHaveBeenCalled();
  });

  it('a repeat that Stripe recognises returns the same payout and sends no second email', async () => {
    const pro = await ready();
    stripeMock.payouts.create.mockResolvedValue({
      id: 'po_first', amount: 36_000, status: 'pending', arrival_date: 1796083200,
      lastResponse: { headers: { 'idempotent-replayed': 'true' } },
    });

    const res = await payout(pro, { requestId: 'same-request-0001' });

    expect(res.status).toBe(200);
    expect(res.body.payout).toMatchObject({ id: 'po_first', amount: 360 });
    expect(mailsTo(pro.email)).toHaveLength(0);
  });

  it('Stripe says the same request is still running → "already being sent", not "failed"', async () => {
    const pro = await ready();
    stripeMock.payouts.create.mockRejectedValue(Object.assign(new Error('Keys for idempotent requests can only be used once at a time (req_abc123)'), {
      type: 'StripeIdempotencyError', code: 'idempotency_key_in_use', statusCode: 409,
    }));

    const res = await payout(pro, { requestId: 'same-request-0002' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('payout_in_progress');
    expect(JSON.stringify(res.body)).not.toMatch(/req_abc123|idempotent/i);
  });
});

// W10 — when Stripe cannot be reached the wallet says so. It used to answer
// "$0.00, no bank" with a normal 200, as if the money were gone.
describe('GET /api/trade/wallet — Stripe unavailable', () => {
  const wallet = (pro) => request(app).get('/api/trade/wallet').set(asTrade(pro));
  const down = () => Object.assign(new Error('An error occurred with our connection to Stripe (req_abc123)'), { type: 'StripeConnectionError' });

  it('a healthy wallet is not flagged', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    balance(36_000, 5_000);
    const res = await wallet(pro);
    expect(res.body).toMatchObject({ stripeUnavailable: false, available: 360, pending: 50 });
  });

  it('a pro with no wallet account is not flagged either', async () => {
    const pro = await createTradePro({ stripeAccountId: null });
    const res = await wallet(pro);
    expect(res.body).toMatchObject({ stripeUnavailable: false, available: 0, pending: 0 });
  });

  it('balance cannot be read → flagged, balance unknown (not zero), jobs still listed', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    await approvedOrder(pro);
    await approvedOrder(pro, { date: '2026-11-21', stripeTransferId: null, paymentStatus: 'failed', payoutBlockedCode: 'no_account' });
    stripeMock.balance.retrieve.mockRejectedValue(down());
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });

    const res = await wallet(pro);

    expect(res.status).toBe(200);
    expect(res.body.stripeUnavailable).toBe(true);
    expect(res.body.available).toBeNull();
    expect(res.body.pending).toBeNull();
    // What TradeLink knows by itself is still shown
    expect(res.body).toMatchObject({ earned: 720, onHold: 360, bank: { last4: '6789' } });
    expect(res.body.jobs).toHaveLength(2);
    expect(JSON.stringify(res.body)).not.toMatch(/req_abc123|connection to Stripe/);
  });

  it('everything at Stripe is down → flagged, nothing invented', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    stripeMock.balance.retrieve.mockRejectedValue(down());
    stripeMock.accounts.listExternalAccounts.mockRejectedValue(down());
    stripeMock.payouts.list.mockRejectedValue(down());
    stripeMock.accounts.retrieve.mockRejectedValue(down());

    const res = await wallet(pro);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      hasAccount: true, stripeUnavailable: true, available: null, pending: null, bank: null, payouts: [],
      verification: { required: false },
    });
  });

  it('only the bank lookup fails → balance still shown, flagged because the bank is unknown', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    balance(36_000);
    stripeMock.accounts.listExternalAccounts.mockRejectedValue(down());
    const res = await wallet(pro);
    expect(res.body).toMatchObject({ stripeUnavailable: true, available: 360, bank: null });
  });

  it('only the payout history fails → balance and bank still shown', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    balance(36_000);
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
    stripeMock.payouts.list.mockRejectedValue(down());
    const res = await wallet(pro);
    expect(res.body).toMatchObject({ stripeUnavailable: true, available: 360, bank: { last4: '6789' }, payouts: [] });
  });
});

// A session token alone must not be enough to redirect a trade pro's money:
// adding or changing the bank needs the password, and the owner is emailed.
describe('POST /api/trade/wallet/payout — bank change protection', () => {
  const payout = (pro, body) => request(app).post('/api/trade/wallet/payout').set(asTrade(pro)).send(body);
  const mailsTo = (email) => sendMail.mock.calls.map(([m]) => m).filter((m) => m.to === email);
  const noStripeChanges = () => {
    expect(stripeMock.accounts.create).not.toHaveBeenCalled();
    expect(stripeMock.accounts.createExternalAccount).not.toHaveBeenCalled();
    expect(stripeMock.accounts.deleteExternalAccount).not.toHaveBeenCalled();
    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
    expect(stripeMock.payouts.create).not.toHaveBeenCalled();
  };

  it('refuses a new bank without the password — nothing changes, nothing is paid', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w', stripeOnboarded: false });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
    balance(250_000);

    const res = await payout(pro, { bankToken: 'btok_other_bank' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('password_required');
    noStripeChanges();
    expect((await TradePro.findById(pro._id).lean()).stripeOnboarded).toBe(false);
  });

  it('refuses a new bank with the wrong password', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
    balance(250_000);

    const res = await payout(pro, { bankToken: 'btok_other_bank', password: 'not-my-password' });

    expect(res.status).toBe(403);                      // not 401 — the session itself is fine
    expect(res.body.code).toBe('password_incorrect');
    noStripeChanges();
  });

  it.each([[{ $ne: null }], [['Passw0rd!']], [''], [12345678]])('a non-text or empty password (%j) is not accepted', async (password) => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    const res = await payout(pro, { bankToken: 'btok_other_bank', password });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('password_required');
    noStripeChanges();
  });

  it('the password is checked before a wallet account is even created', async () => {
    const pro = await createTradePro({ stripeAccountId: null });
    const res = await payout(pro, { bankToken: 'btok_x', acceptStripeTerms: true, password: 'wrong' });
    expect(res.status).toBe(403);
    noStripeChanges();
  });

  it('with the right password: replaces the bank, removes the old one, and emails the owner', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w', email: 'owner@test.local', fullName: 'Pat Tradesman' });
    stripeMock.accounts.createExternalAccount.mockResolvedValue({ id: 'ba_new', last4: '4321', bank_name: 'NEW BANK', status: 'new' });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [
      { id: 'ba_new', last4: '4321', bank_name: 'NEW BANK' }, { id: 'ba_old', last4: '6789', bank_name: 'OLD BANK' },
    ] });
    balance(0, 5_000);                                  // nothing payable yet — the notice must still go out
    sendMail.mockClear();

    const res = await payout(pro, { bankToken: 'btok_new_bank', ...PW });

    expect(res.status).toBe(200);
    expect(stripeMock.accounts.deleteExternalAccount).toHaveBeenCalledWith('acct_w', 'ba_old');
    const [notice] = mailsTo('owner@test.local');
    expect(notice.subject).toMatch(/payout bank account was changed/i);
    expect(notice.html).toMatch(/NEW BANK ending ••4321/);
    expect(notice.html).toMatch(/Wasn't you\?/);
    expect(notice.html).not.toMatch(/btok_|Passw0rd/);  // no token, no password in the mail
  });

  it('a first bank account is announced as added, not changed', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w', email: 'first@test.local' });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [{ id: 'ba_new', last4: '6789' }] });
    balance(0, 5_000);
    sendMail.mockClear();

    await payout(pro, { bankToken: 'btok_first', ...PW });

    expect(mailsTo('first@test.local')[0].subject).toMatch(/bank account was added/i);
  });

  it('paying out to the bank already on file needs no password, and the owner is emailed', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w', email: 'saved@test.local' });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
    balance(36_000);
    sendMail.mockClear();

    const res = await payout(pro, {});

    expect(res.status).toBe(200);
    expect(stripeMock.accounts.createExternalAccount).not.toHaveBeenCalled();
    const [notice] = mailsTo('saved@test.local');
    expect(notice.subject).toMatch(/Payout of \$360\.00 sent/);
    expect(notice.html).toMatch(/••6789/);
  });

  it('a bank change followed by a payout sends both notices', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w', email: 'both@test.local' });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
    balance(36_000);
    sendMail.mockClear();

    await payout(pro, { bankToken: 'btok_us_verified', ...PW });

    expect(mailsTo('both@test.local').map((m) => m.subject)).toEqual([
      expect.stringMatching(/bank account/i), expect.stringMatching(/Payout of \$360\.00 sent/),
    ]);
  });

  it('a failed email never blocks the payout', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
    balance(36_000);
    sendMail.mockRejectedValue(new Error('mail down'));

    const res = await payout(pro, { bankToken: 'btok_us_verified', ...PW });
    expect(res.status).toBe(200);
    expect(res.body.payout.amount).toBe(360);
  });

  it('never returns the password or its hash', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    stripeMock.accounts.listExternalAccounts.mockResolvedValue({ data: [BANK] });
    balance(36_000);
    const res = await payout(pro, { bankToken: 'btok_us_verified', ...PW });
    expect(JSON.stringify(res.body)).not.toMatch(/Passw0rd|\$2[aby]\$/);
    // …and the hash is not handed to the Stripe account helper
    const wallet = await request(app).get('/api/trade/wallet').set(asTrade(pro));
    expect(JSON.stringify(wallet.body)).not.toMatch(/\$2[aby]\$/);
  });
});

describe('GET /api/trade/wallet — failed payouts', () => {
  it('passes on why the bank sent a payout back', async () => {
    const pro = await createTradePro({ stripeAccountId: 'acct_w' });
    stripeMock.payouts.list.mockResolvedValue({ data: [
      { id: 'po_bad', amount: 924_900, status: 'failed', created: 1796376000, arrival_date: 1796376000,
        failure_code: 'no_account', failure_message: 'No bank account could be located with those details.' },
      { id: 'po_ok', amount: 1_000, status: 'paid', created: 1796300000, arrival_date: 1796300000 },
    ] });

    const res = await request(app).get('/api/trade/wallet').set(asTrade(pro));
    expect(res.status).toBe(200);
    expect(res.body.payouts[0]).toMatchObject({ id: 'po_bad', status: 'failed', failureCode: 'no_account', failureMessage: expect.stringMatching(/No bank account/) });
    expect(res.body.payouts[1]).toMatchObject({ id: 'po_ok', status: 'paid', failureCode: null, failureMessage: null });
  });
});
