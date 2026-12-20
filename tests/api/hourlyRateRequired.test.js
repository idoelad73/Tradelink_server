import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Message from '../../models/Message.js';
import TradePro from '../../models/TradePro.js';
import { validHourlyRate } from '../../utils/hourlyRate.js';
import { createContractor, createTradePro, asContractor, asTrade } from '../helpers/factories.js';

// The deposit is workers × hourly rate × hours. A trade pro with no rate got
// bookings approved with min_deposit = null: the contractor was never asked to
// pay a deposit, while the trade pro was warned it was missing (production case).

const register = (extra = {}) => {
  const email = `t${Date.now()}${Math.random().toString(36).slice(2)}@test.local`;
  let req = request(app).post('/api/auth/register/trade')
    .field('fullName', 'Rate Test').field('email', email).field('password', 'Abcdefg!')
    .field('phone', '5550200').field('address', '1 Main St').field('city', 'New York')
    .field('state', 'NY').field('zip', '10001').field('professionality', 'Electrician').field('employmentType', 'self_employed').field('termsVersion', '2026-10-18');
  for (const [k, v] of Object.entries(extra)) req = req.field(k, v);
  return req.then((res) => ({ res, email }));
};

// The production case: a direct (no project) booking — contractor asked, trade pro offered 1 worker for 4h
async function directWorkerOffer(contractor, pro) {
  return Message.create({
    tradePro: pro._id, contractor: contractor._id, site: null, type: 'worker_offer', status: 'pending',
    senderType: 'trade', tradeName: 'Electrician', requestedDate: '2099-12-02', workersOffered: 1, totalHours: 4,
  });
}
const approveOffer = (contractor, msg) =>
  request(app).patch(`/api/contractor/messages/${msg._id}/approve-worker-offer`).set(asContractor(contractor)).send({});

describe('validHourlyRate', () => {
  it('accepts positive amounts, rejects missing / zero / negative / absurd ones', () => {
    for (const ok of [50, '50', '12.5', 1000]) expect(validHourlyRate(ok)).toBe(true);
    for (const bad of [null, undefined, '', 0, '0', -5, 'abc', 1001, NaN]) expect(validHourlyRate(bad)).toBe(false);
  });
});

describe('Registration — hourly rate is required', () => {
  it('refuses a trade pro with no hourly rate', async () => {
    const { res, email } = await register();
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('hourly_rate_required');
    expect(await TradePro.findOne({ email })).toBeNull();
  });

  it('refuses a rate of 0', async () => {
    expect((await register({ hourlyRate: '0' })).res.status).toBe(400);
  });

  it('stores a valid rate as a number', async () => {
    const { res, email } = await register({ hourlyRate: '62' });   // whole dollars — the rate is an Int32
    expect(res.status).toBe(201);
    expect((await TradePro.findOne({ email }).lean()).trades[0].hourlyRate).toBe(62);
  });
});

describe('Trade Info — the rate can be changed but not removed', () => {
  it('rejects clearing the rate', async () => {
    const pro = await createTradePro({ hourlyRate: 50 });
    const res = await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ hourlyRate: '' });
    expect(res.status).toBe(400);
    expect((await TradePro.findById(pro._id).lean()).trades[0].hourlyRate).toBe(50);
  });

  it('accepts a new rate', async () => {
    const pro = await createTradePro({ hourlyRate: 50 });
    await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ hourlyRate: '75' }).expect(200);
    expect((await TradePro.findById(pro._id).lean()).trades[0].hourlyRate).toBe(75);
  });
});

describe('Approving a booking for a pro with no rate', () => {
  it('is refused with a clear reason — the booking stays pending, with no empty deposit', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ professionality: 'Electrician', hourlyRate: null });
    const offer = await directWorkerOffer(contractor, pro);

    const res = await approveOffer(contractor, offer);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('no_hourly_rate');
    expect(res.body.message).toMatch(/hourly rate/i);
    expect((await Message.findById(offer._id).lean()).status).toBe('pending');
  });

  it('works once the rate is set: deposit = workers × rate × hours', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ professionality: 'Electrician', hourlyRate: 50 });
    const offer = await directWorkerOffer(contractor, pro);

    expect((await approveOffer(contractor, offer)).status).toBe(200);
    expect((await Message.findById(offer._id).lean()).min_deposit).toBe(200);   // 1 × $50 × 4h
  });
});

describe('Bookings already stuck without a deposit amount', () => {
  it('are priced from the pro\'s current rate and shown to the contractor', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ professionality: 'Electrician', hourlyRate: null });
    // Exactly the production record: approved, no deposit amount
    const stuck = await Message.create({
      tradePro: pro._id, contractor: contractor._id, site: null, type: 'worker_offer', status: 'approved',
      senderType: 'trade', tradeName: 'Electrician', requestedDate: '2099-12-02', workersOffered: 1, totalHours: 4, min_deposit: null,
    });

    // Still no rate → nothing to ask for yet
    let res = await request(app).get('/api/contractor/pending-deposits').set(asContractor(contractor));
    expect(res.body.pending).toEqual([]);

    // The pro adds a rate → the contractor is now asked for the deposit
    await TradePro.updateOne({ _id: pro._id }, { 'trades.0.hourlyRate': 50 });
    res = await request(app).get('/api/contractor/pending-deposits').set(asContractor(contractor));
    expect(res.body.pending).toHaveLength(1);
    expect(res.body.pending[0]).toMatchObject({ messageId: String(stuck._id), total: 200 });
    expect((await Message.findById(stuck._id).lean()).min_deposit).toBe(200);
  });

  it('a booking whose deposit is already held is left alone', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ professionality: 'Electrician', hourlyRate: 50 });
    const held = await Message.create({
      tradePro: pro._id, contractor: contractor._id, site: null, type: 'worker_offer', status: 'approved',
      senderType: 'trade', tradeName: 'Electrician', requestedDate: '2099-12-02', workersOffered: 1, totalHours: 4,
      min_deposit: null, depositStatus: 'held',
    });
    await request(app).get('/api/contractor/pending-deposits').set(asContractor(contractor)).expect(200);
    expect((await Message.findById(held._id).lean()).min_deposit).toBeNull();
  });
});
