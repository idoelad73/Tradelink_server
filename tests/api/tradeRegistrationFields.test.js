import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';

// Trade registration: work type, hourly rate and ZIP are required;
// street address, city and state are optional.

const BASE = {
  fullName: 'Field Test', password: 'Abcdefg!', phone: '5550200', professionality: 'Painter',
  employmentType: 'self_employed', hourlyRate: '50', zip: '10001', termsVersion: '2026-10-18',
};
const register = (overrides = {}, omit = []) => {
  const email = `t${Date.now()}${Math.random().toString(36).slice(2)}@test.local`;
  let req = request(app).post('/api/auth/register/trade').field('email', email);
  for (const [k, v] of Object.entries({ ...BASE, ...overrides })) if (!omit.includes(k)) req = req.field(k, v);
  return req.then((res) => ({ res, email }));
};

describe('Trade registration — required and optional fields', () => {
  it('registers with only the required fields — no street, city or state', async () => {
    const { res, email } = await register();
    expect(res.status).toBe(201);
    expect(await TradePro.findOne({ email }).lean()).toMatchObject({ address: '', city: '', state: '', zip: '10001', employmentType: 'self_employed', trades: [{ name: 'Painter', hourlyRate: 50 }] });
  });

  it('keeps street, city and state when given', async () => {
    const { email } = await register({ address: '1 Main St', city: 'New York', state: 'ny' });
    expect(await TradePro.findOne({ email }).lean()).toMatchObject({ address: '1 Main St', city: 'New York', state: 'NY' });
  });

  it.each([
    ['work type',   ['employmentType'], 'work_type_required'],
    ['hourly rate', ['hourlyRate'],     'hourly_rate_required'],
    ['ZIP code',    ['zip'],            'zip_required'],
  ])('refuses a registration without a %s', async (_label, omit, code) => {
    const { res, email } = await register({}, omit);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe(code);
    expect(await TradePro.findOne({ email })).toBeNull();
  });

  it.each(['1234', '123456', 'ABCDE', '10 001'])('refuses the invalid ZIP %s', async (zip) => {
    expect((await register({ zip })).res.status).toBe(400);
  });

  it('accepts a ZIP+4', async () => {
    expect((await register({ zip: '10001-1234' })).res.status).toBe(201);
  });
});
