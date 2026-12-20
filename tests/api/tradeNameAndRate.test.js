import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';
import Message from '../../models/Message.js';
import { cleanTradeName } from '../../utils/tradeName.js';
import { acceptableHourlyRate, validHourlyRate } from '../../utils/hourlyRate.js';
import { getWorkersCommitted } from '../../utils/workerSlots.js';
import {
  createAdmin, createContractor, createTradePro, createSite, asContractor, asTrade,
} from '../helpers/factories.js';

/**
 * N21 — a rate like 0.001 was accepted (sign-up, Trade Info, admin edit); the
 *       booking deposit then rounded to $0.00. Saved rates are now $1–$1,000,
 *       in whole dollars (the rate is stored as Int32 — hourlyRateInt32.test.js).
 * N23 — the trade name was saved exactly as sent and used as a search pattern:
 *       "(" made find-jobs fail with a server error, ".*" listed the jobs of
 *       every trade. Names are now checked when saved AND matched literally.
 */

const HERE = { type: 'Point', coordinates: [-73.9857, 40.7484] };
const slot = (name) => ({ name, assigned: false, workers_no: 1, budgetType: 'hours', totalHours: 4, requiredDate: null });

const register = (extra = {}) => {
  const email = `t${Date.now()}${Math.random().toString(36).slice(2)}@test.local`;
  const fields = {
    fullName: 'Field Test', email, password: 'Abcdefg!', phone: '5550200', address: '1 Main St', city: 'New York',
    state: 'NY', zip: '10001', professionality: 'Electrician', employmentType: 'self_employed', hourlyRate: '50', termsVersion: '2026-10-18', ...extra,
  };
  let req = request(app).post('/api/auth/register/trade');
  for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
  return req.then((res) => ({ res, email }));
};
const saveInfo  = (pro, body) => request(app).patch('/api/trade/me').set(asTrade(pro)).send(body);
const adminEdit = (admin, pro, body) => request(app).patch(`/api/admin/tradepros/${pro._id}`).set(asContractor(admin)).send(body);
const findJobs  = (pro) => request(app).get('/api/trade/find-jobs?distance=25&unit=mi').set(asTrade(pro));
// A value that could only have been stored before the check existed
const storeRaw  = (pro, set) => TradePro.collection.updateOne({ _id: pro._id }, { $set: set });

describe('N21 — hourly rate: $1 to $1,000, whole dollars', () => {
  it('the rule', () => {
    for (const ok of [1, '1', 2, '62', 99, 1000]) expect(acceptableHourlyRate(ok), String(ok)).toBe(true);
    for (const bad of [0.001, '0.001', 0.5, 0.99, 1.5, '62.50', 99.99, 12.345, 1000.01, 0, -5, '', null, 'abc', NaN, Infinity]) {
      expect(acceptableHourlyRate(bad), String(bad)).toBe(false);
    }
    // rates already stored are still usable for pricing
    expect(validHourlyRate(0.5)).toBe(true);
  });

  it.each(['0.001', '0.5', '0.99', '12.345', '1000.01'])('sign-up refuses %s', async (hourlyRate) => {
    const { res, email } = await register({ hourlyRate });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('hourly_rate_required');
    expect(res.body.message).toMatch(/\$1 and \$1,000/);
    expect(await TradePro.countDocuments({ email })).toBe(0);
  });

  it('sign-up accepts $1 and stores a number', async () => {
    const { res, email } = await register({ hourlyRate: '1' });
    expect(res.status).toBe(201);
    expect((await TradePro.findOne({ email }).lean()).trades[0].hourlyRate).toBe(1);
  });

  it('Trade Info refuses a rate under $1 or with fractions of a cent, and keeps the old rate', async () => {
    const pro = await createTradePro({ hourlyRate: 50 });
    for (const hourlyRate of [0.001, '0.5', 12.345]) {
      const res = await saveInfo(pro, { hourlyRate });
      expect(res.status, String(hourlyRate)).toBe(400);
      expect(res.body.message).toMatch(/\$1 and \$1,000/);
    }
    expect((await TradePro.findById(pro._id).lean()).trades[0].hourlyRate).toBe(50);

    // whole dollars only since the rate became an Int32 (cents: hourlyRateInt32.test.js)
    expect((await saveInfo(pro, { hourlyRate: '75' })).status).toBe(200);
    expect((await TradePro.findById(pro._id).lean()).trades[0].hourlyRate).toBe(75);
  });

  it('the admin edit follows the same rule', async () => {
    const admin = await createAdmin();
    const pro   = await createTradePro({ hourlyRate: 50 });
    const res = await adminEdit(admin, pro, { hourlyRate: 0.001 });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/\$1 and \$1,000/);
    expect((await adminEdit(admin, pro, { hourlyRate: 80 })).status).toBe(200);
    expect((await TradePro.findById(pro._id).lean()).trades[0].hourlyRate).toBe(80);
  });
});

describe('N23 — the trade name is checked when saved', () => {
  it('the rule', () => {
    expect(cleanTradeName('  Mason /  Bricklayer ')).toBe('Mason / Bricklayer');
    for (const ok of ['Electrician', 'HVAC Technician', 'Pool & Spa Technician', 'Glazier / Window Installer', "Carpenter's Helper", 'Plomero', 'Électricien', 'HVAC (Residential)']) {
      expect(cleanTradeName(ok), ok).toBe(ok);
    }
    for (const bad of ['.*', '(', '.', 'a', '', '   ', '^Painter$', 'Painter|Roofer', 'Pa[i]nter', 'Painter\\', '12345', 'x'.repeat(61), null, undefined, 7, ['Painter'], { $ne: null }]) {
      expect(cleanTradeName(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it.each(['.*', '(', 'Painter|Roofer', ''])('sign-up refuses %j', async (professionality) => {
    const { res, email } = await register({ professionality });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('trade_required');
    expect(await TradePro.countDocuments({ email })).toBe(0);
  });

  it('sign-up tidies the spaces of a normal name', async () => {
    const { res, email } = await register({ professionality: '  Mason /  Bricklayer ' });
    expect(res.status).toBe(201);
    expect((await TradePro.findOne({ email }).lean()).trades[0].name).toBe('Mason / Bricklayer');
  });

  it('Trade Info refuses a pattern and keeps the old trade', async () => {
    const pro = await createTradePro({ professionality: 'Painter' });
    for (const professionality of ['.*', '(', { $ne: null }]) {
      const res = await saveInfo(pro, { professionality });
      expect(res.status, JSON.stringify(professionality)).toBe(400);
      expect(res.body.code).toBe('trade_required');
    }
    expect((await TradePro.findById(pro._id).lean()).trades[0].name).toBe('Painter');

    expect((await saveInfo(pro, { professionality: 'Roofer' })).status).toBe(200);
    expect((await TradePro.findById(pro._id).lean()).trades[0].name).toBe('Roofer');
  });

  it('an old account whose stored trade would not pass can still save its other fields', async () => {
    const pro = await createTradePro({ professionality: 'Painter' });
    await storeRaw(pro, { 'trades.0.name': 'Painter (old*)' });

    const res = await saveInfo(pro, { professionality: 'Painter (old*)', phone: '5559999' });

    expect(res.status).toBe(200);
    const after = await TradePro.findById(pro._id).lean();
    expect(after.phone).toBe('5559999');
    expect(after.trades[0].name).toBe('Painter (old*)');
  });

  it('the admin edit refuses a pattern too', async () => {
    const admin = await createAdmin();
    const pro   = await createTradePro({ professionality: 'Painter' });
    expect((await adminEdit(admin, pro, { professionality: '.*' })).status).toBe(400);
    expect((await adminEdit(admin, pro, { professionality: 'Tile Setter' })).status).toBe(200);
    expect((await TradePro.findById(pro._id).lean()).trades[0].name).toBe('Tile Setter');
  });
});

describe('N23 — a trade name is matched literally, whatever is stored', () => {
  it('a stored ".*" no longer lists the jobs of every trade', async () => {
    const c   = await createContractor();
    const pro = await createTradePro({ professionality: 'Painter', location: HERE });
    await createSite(c, { name: 'Needs a painter', location: HERE, tradesNeeded: [slot('Painter')] });
    await createSite(c, { name: 'Needs a roofer',  location: HERE, tradesNeeded: [slot('Roofer')] });
    await storeRaw(pro, { 'trades.0.name': '.*' });

    const res = await findJobs(pro);

    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([]);
  });

  it('a stored "(" no longer makes find-jobs fail', async () => {
    const c   = await createContractor();
    const pro = await createTradePro({ professionality: 'Painter', location: HERE });
    await createSite(c, { location: HERE, tradesNeeded: [slot('Painter')] });
    await storeRaw(pro, { 'trades.0.name': '(' });

    const res = await findJobs(pro);

    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([]);
  });

  it('a name with brackets or a plus finds its own jobs — and only those', async () => {
    const c   = await createContractor();
    const pro = await createTradePro({ professionality: 'HVAC (Residential)', location: HERE });
    const mine   = await createSite(c, { name: 'Mine',   location: HERE, tradesNeeded: [slot('hvac (residential)')] });
    const theirs = await createSite(c, { name: 'Theirs', location: HERE, tradesNeeded: [slot('HVAC Residential')] });

    const ids = (await findJobs(pro)).body.results.map((r) => String(r._id));

    expect(ids).toContain(String(mine._id));
    expect(ids).not.toContain(String(theirs._id));
  });

  it('worker counting for a slot is literal too', async () => {
    const c    = await createContractor();
    const site = await createSite(c);
    const a = await createTradePro(), b = await createTradePro();
    const offer = (pro, tradeName) => Message.create({
      site: site._id, contractor: c._id, tradePro: pro._id, type: 'worker_offer', status: 'approved',
      senderType: 'trade', tradeName, workersOffered: 2, requestedDate: '2099-01-05',
    });
    await offer(a, 'Painter');
    await offer(b, 'Roofer');

    expect(await getWorkersCommitted(site._id, 'Painter')).toBe(2);
    expect(await getWorkersCommitted(site._id, '.*')).toBe(0);       // used to be 4
    expect(await getWorkersCommitted(site._id, '(')).toBe(0);        // used to throw
  });
});
