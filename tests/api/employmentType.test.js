import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';
import { createContractor, createTradePro, createSite, asContractor, asTrade } from '../helpers/factories.js';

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
    .field('professionality', 'Painter').field('hourlyRate', '50').field('zip', '10001').field('termsVersion', '2026-10-18');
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

  it('is required — registration without a work type is refused', async () => {
    const a = await register();
    const b = await register({ employmentType: '' });
    for (const { res, email } of [a, b]) {
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('work_type_required');
      expect(await TradePro.findOne({ email })).toBeNull();
    }
  });

  it('rejects an unknown value with 400 and creates no account', async () => {
    const { res, email } = await register({ employmentType: 'employee' });
    expect(res.status).toBe(400);
    expect(await TradePro.findOne({ email })).toBeNull();
  });
});

// ── Trade search card shows the work type ─────────────────────────────────────

describe('GET /contractor/sites/:id/find-trades — employmentType', () => {
  it('returns each pro\'s work type (null when not set)', async () => {
    const c    = await createContractor();
    const here = { type: 'Point', coordinates: [-73.99, 40.73] };
    const site = await createSite(c, { location: here, tradesNeeded: [{ name: 'Painter', workers_no: 1 }] });
    await createTradePro({ fullName: 'Sub Pro',  location: here, employmentType: 'subcontractor' });
    await createTradePro({ fullName: 'Plain Pro', location: here });

    const res = await request(app)
      .get(`/api/contractor/sites/${site._id}/find-trades`)
      .query({ trade: 'Painter' })
      .set(asContractor(c));

    expect(res.status).toBe(200);
    const byName = Object.fromEntries(res.body.results.map((p) => [p.fullName, p]));
    expect(byName['Sub Pro'].employmentType).toBe('subcontractor');
    expect(byName['Plain Pro'].employmentType ?? null).toBeNull();
  });
});

describe('PATCH /trade/me — existing pros can set their work type', () => {
  it('sets and changes it; it cannot be cleared (O13); bad values are refused', async () => {
    const pro = await createTradePro();
    const patch = (employmentType) =>
      request(app).patch('/api/trade/me').set(asTrade(pro)).send({ employmentType });

    expect((await patch('self_employed')).status).toBe(200);
    expect((await TradePro.findById(pro._id).lean()).employmentType).toBe('self_employed');

    expect((await patch('subcontractor')).status).toBe(200);
    expect((await TradePro.findById(pro._id).lean()).employmentType).toBe('subcontractor');

    // Mandatory at sign-up → it can be changed here, never emptied
    for (const empty of ['', null]) {
      const res = await patch(empty);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('work_type_required');
    }
    expect((await patch('employee')).status).toBe(400);
    expect((await TradePro.findById(pro._id).lean()).employmentType).toBe('subcontractor');
  });
});

describe('GET /contractor/trade-pros/:id/profile — employmentType', () => {
  it('includes the work type', async () => {
    const c   = await createContractor();
    const pro = await createTradePro({ employmentType: 'subcontractor' });
    const res = await request(app).get(`/api/contractor/trade-pros/${pro._id}/profile`).set(asContractor(c));
    expect(res.status).toBe(200);
    expect(res.body.pro.employmentType).toBe('subcontractor');
  });
});
