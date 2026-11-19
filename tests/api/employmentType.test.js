import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';

// Optional "Self-employed" / "Subcontractor" choice on trade registration.
const register = (extra = {}) => {
  const email = `t${Date.now()}${Math.random().toString(36).slice(2)}@test.local`;
  let req = request(app)
    .post('/api/auth/register/trade')
    .field('fullName',        'Pat Tradesman')
    .field('email',           email)
    .field('password',        'Abcdefg!')
    .field('phone',           '5550200')
    .field('address',         '2 Main St, New York, NY')
    .field('professionality', 'Painter');
  for (const [k, v] of Object.entries(extra)) req = req.field(k, v);
  return req.then((res) => ({ res, email }));
};

describe('Trade registration — employmentType', () => {
  it.each(['self_employed', 'subcontractor'])('stores %s', async (value) => {
    const { res, email } = await register({ employmentType: value });
    expect(res.status).toBe(201);
    const saved = await TradePro.findOne({ email }).lean();
    expect(saved.employmentType).toBe(value);
  });

  it('is optional — stored as null when omitted or empty', async () => {
    const a = await register();
    const b = await register({ employmentType: '' });
    expect(a.res.status).toBe(201);
    expect(b.res.status).toBe(201);
    expect((await TradePro.findOne({ email: a.email }).lean()).employmentType).toBeNull();
    expect((await TradePro.findOne({ email: b.email }).lean()).employmentType).toBeNull();
  });

  it('rejects an unknown value with 400 and creates no account', async () => {
    const { res, email } = await register({ employmentType: 'employee' });
    expect(res.status).toBe(400);
    expect(await TradePro.findOne({ email })).toBeNull();
  });
});
