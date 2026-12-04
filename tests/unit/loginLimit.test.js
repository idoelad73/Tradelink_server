import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createLoginLimiters, LOGIN_FAILS_PER_ACCOUNT, LOGIN_FAILS_PER_IP } from '../../middleware/rateLimit.js';
import { trustProxySetting, forwardedCount, proxyCheck } from '../../utils/trustProxy.js';

/**
 * N30 — the login limit was 10 requests per client address per 15 minutes,
 * shared with sign-up, and SUCCESSFUL logins counted. People behind one address
 * (an office — or everyone, if the proxy setup makes all requests look alike)
 * locked each other out. Now only failed logins count: 10 per address + email,
 * 100 per address.
 *
 * The limiters are switched off under NODE_ENV=test for the API suite, so they
 * are tested here on their own, switched on.
 */

function loginApp(trust = 1) {
  const app = express();
  app.set('trust proxy', trust);
  app.use(express.json());
  // "secret" is the right password for everybody
  app.post('/login', createLoginLimiters({ skip: () => false }), (req, res) =>
    (req.body.password === 'secret' ? res.json({ token: 't' }) : res.status(401).json({ message: 'Invalid email or password' })));
  return app;
}
const login = (app, { ip = '203.0.113.7', email = 'ann@example.com', password = 'secret' } = {}) =>
  request(app).post('/login').set('X-Forwarded-For', ip).send({ email, password });
const times = async (n, fn) => { let last; for (let i = 0; i < n; i++) last = await fn(i); return last; };

describe('N30 — login limit', () => {
  it('successful logins never use up the limit (an office behind one address)', async () => {
    const app = loginApp();
    // more people than the per-address limit…
    const last = await times(LOGIN_FAILS_PER_IP + 10, (i) => login(app, { email: `user${i}@example.com` }));
    expect(last.status).toBe(200);
    // …and one person signing in more often than the per-account limit
    const again = await times(LOGIN_FAILS_PER_ACCOUNT + 5, () => login(app));
    expect(again.status).toBe(200);
  });

  it(`${LOGIN_FAILS_PER_ACCOUNT} wrong passwords for one account → that account is paused from that address`, async () => {
    const app = loginApp();
    const tenth = await times(LOGIN_FAILS_PER_ACCOUNT, () => login(app, { password: 'guess' }));
    expect(tenth.status).toBe(401);

    const blocked = await login(app, { password: 'guess' });
    expect(blocked.status).toBe(429);
    expect(blocked.body.message).toMatch(/Too many attempts/);
    // even the right password has to wait — otherwise guessing could go on
    expect((await login(app)).status).toBe(429);
  });

  it('…while everybody else at the same address still gets in', async () => {
    const app = loginApp();
    await times(LOGIN_FAILS_PER_ACCOUNT + 1, () => login(app, { password: 'guess' }));

    expect((await login(app, { email: 'bob@example.com' })).status).toBe(200);
    expect((await login(app, { email: 'bob@example.com', password: 'typo' })).status).toBe(401);
  });

  it('the email is compared without case or spaces (no dodging the limit with "Ann@…")', async () => {
    const app = loginApp();
    await times(LOGIN_FAILS_PER_ACCOUNT, (i) => login(app, { email: i % 2 ? ' ANN@example.com ' : 'ann@Example.com', password: 'guess' }));
    expect((await login(app, { password: 'guess' })).status).toBe(429);
  });

  it('the same account from another address is not affected', async () => {
    const app = loginApp();
    await times(LOGIN_FAILS_PER_ACCOUNT + 1, () => login(app, { password: 'guess' }));
    expect((await login(app, { ip: '198.51.100.20' })).status).toBe(200);
  });

  it(`one address trying many accounts is stopped after ${LOGIN_FAILS_PER_IP} failures`, async () => {
    const app = loginApp();
    const last = await times(LOGIN_FAILS_PER_IP, (i) => login(app, { email: `victim${i}@example.com`, password: 'guess' }));
    expect(last.status).toBe(401);

    expect((await login(app, { email: 'fresh@example.com', password: 'guess' })).status).toBe(429);
    expect((await login(app, { ip: '198.51.100.20', email: 'fresh@example.com' })).status).toBe(200);
  });

  it('a body that is not what we expect does not break the limiter', async () => {
    const app = loginApp();
    for (const body of [{}, { email: { $ne: null }, password: 'x' }, { email: ['a'], password: 'x' }]) {
      const res = await request(app).post('/login').set('X-Forwarded-For', '203.0.113.9').send(body);
      expect(res.status).toBe(401);
    }
  });
});

describe('N30 — how many proxies to trust (TRUST_PROXY)', () => {
  it('reads the setting; default is one proxy; "true" is never accepted', () => {
    expect(trustProxySetting(undefined)).toBe(1);
    expect(trustProxySetting('')).toBe(1);
    expect(trustProxySetting('1')).toBe(1);
    expect(trustProxySetting(' 2 ')).toBe(2);
    expect(trustProxySetting('0')).toBe(0);
    expect(trustProxySetting('false')).toBe(false);
    expect(trustProxySetting('true')).toBe(1);        // would let a client pick its own address
    expect(trustProxySetting('loopback, 10.0.0.0/8')).toBe('loopback, 10.0.0.0/8');
  });

  it('with two proxies in front, TRUST_PROXY=2 keeps users apart; 1 lumps them together', async () => {
    // "client, first proxy" is what the second proxy forwards
    const viaTwo = (app, client, body) => request(app).post('/login').set('X-Forwarded-For', `${client}, 172.16.0.1`).send(body);

    const right = loginApp(2);
    await times(LOGIN_FAILS_PER_ACCOUNT + 1, () => viaTwo(right, '203.0.113.7', { email: 'ann@example.com', password: 'guess' }));
    expect((await viaTwo(right, '198.51.100.20', { email: 'ann@example.com', password: 'secret' })).status).toBe(200);

    const wrong = loginApp(1);
    await times(LOGIN_FAILS_PER_ACCOUNT + 1, () => viaTwo(wrong, '203.0.113.7', { email: 'ann@example.com', password: 'guess' }));
    expect((await viaTwo(wrong, '198.51.100.20', { email: 'ann@example.com', password: 'secret' })).status).toBe(429);
  });

  it('counts the addresses in X-Forwarded-For', () => {
    expect(forwardedCount({ headers: {} })).toBe(0);
    expect(forwardedCount({ headers: { 'x-forwarded-for': '203.0.113.7' } })).toBe(1);
    expect(forwardedCount({ headers: { 'x-forwarded-for': '203.0.113.7, 172.16.0.1 ,10.0.0.1' } })).toBe(3);
  });

  it('logs once how many proxies were seen — the count only, never an address', async () => {
    const log = vi.fn();
    const app = express();
    app.set('trust proxy', 1);
    app.use(proxyCheck({ log, enabled: true }));
    app.get('/', (_req, res) => res.json({ ok: true }));

    await request(app).get('/');                                               // direct request: nothing to report yet
    expect(log).not.toHaveBeenCalled();
    await request(app).get('/').set('X-Forwarded-For', '203.0.113.7, 172.16.0.1');
    await request(app).get('/').set('X-Forwarded-For', '203.0.113.8, 172.16.0.1');

    expect(log).toHaveBeenCalledTimes(1);
    const line = log.mock.calls[0][0];
    expect(line).toMatch(/lists 2 address\(es\); TRUST_PROXY = 1/);
    expect(line).toMatch(/raise TRUST_PROXY/);
    expect(line).not.toMatch(/203\.0\.113|172\.16/);
  });

  it('says nothing extra when the count matches, and stays silent outside production', async () => {
    const log = vi.fn();
    const app = express();
    app.set('trust proxy', 1);
    app.use(proxyCheck({ log, enabled: true }));
    app.get('/', (_req, res) => res.json({ ok: true }));
    await request(app).get('/').set('X-Forwarded-For', '203.0.113.7');
    expect(log.mock.calls[0][0]).not.toMatch(/raise TRUST_PROXY/);

    const quiet = vi.fn();
    const dev = express();
    dev.use(proxyCheck({ log: quiet, enabled: false }));
    dev.get('/', (_req, res) => res.json({ ok: true }));
    await request(dev).get('/').set('X-Forwarded-For', '203.0.113.7');
    expect(quiet).not.toHaveBeenCalled();
  });
});
