import { describe, it, expect } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';
import Message from '../../models/Message.js';
import {
  validHourlyRate, acceptableHourlyRate, wholeDollars, NOT_INT32_RATE, HOURLY_RATE_TO_INT32,
} from '../../utils/hourlyRate.js';
import { rateFor } from '../../utils/tradeList.js';
import { createContractor, createTradePro, createAdmin, asContractor, asTrade } from '../helpers/factories.js';

// Each trade's hourly rate (TradePro.trades[].hourlyRate) is stored as Int32 —
// whole dollars. 0 means "no rate": such a trade pro cannot be booked until
// they set one. Accounts not moved to the list yet keep the old single
// `hourlyRate` field, read the same way (utils/tradeList.js).

const { Double } = mongoose.mongo;
const raw        = (id) => TradePro.collection.findOne({ _id: id });
const isInt32    = async (id) => (await TradePro.collection.countDocuments({ _id: id, 'trades.0.hourlyRate': { $type: 'int' } })) === 1;
const oldIsInt32 = async (id) => (await TradePro.collection.countDocuments({ _id: id, hourlyRate: { $type: 'int' } })) === 1;
const storedRate = async (id) => (await raw(id)).trades[0].hourlyRate;

const register = (hourlyRate) => {
  const email = `t${Date.now()}${Math.random().toString(36).slice(2)}@test.local`;
  let req = request(app).post('/api/auth/register/trade')
    .field('fullName', 'Rate Test').field('email', email).field('password', 'Abcdefg!')
    .field('phone', '5550200').field('address', '1 Main St').field('city', 'New York')
    .field('state', 'NY').field('zip', '10001').field('professionality', 'Electrician')
    .field('employmentType', 'self_employed').field('termsVersion', '2026-10-18');
  if (hourlyRate !== undefined) req = req.field('hourlyRate', hourlyRate);
  return req.then((res) => ({ res, email }));
};

describe('TradePro.trades[].hourlyRate — Int32', () => {
  it('is declared as Int32', () => {
    expect(TradePro.schema.path('trades').schema.path('hourlyRate').instance).toBe('Int32');
  });

  it('a trade without a rate is stored as 0 (no rate), as Int32', async () => {
    const pro = await createTradePro({ hourlyRate: null });
    expect(await storedRate(pro._id)).toBe(0);
    expect(await isInt32(pro._id)).toBe(true);
    expect(rateFor(pro, 'Painter')).toBeNull();   // 0 = no rate
  });

  it('a rate is stored as Int32', async () => {
    const pro = await createTradePro({ hourlyRate: 50 });
    expect(await isInt32(pro._id)).toBe(true);
  });
});

describe('Saving a rate — whole dollars only, $1 to $1,000', () => {
  it('acceptableHourlyRate', () => {
    for (const ok of [1, '1', 5, '75', 1000, '50.0']) expect(acceptableHourlyRate(ok)).toBe(true);
    for (const bad of [0, '0', 0.5, 62.5, '75.25', 0.001, 1000.5, 1001, -5, '', null, undefined, 'abc']) expect(acceptableHourlyRate(bad)).toBe(false);
  });

  it('sign-up refuses cents and stores a whole number as Int32', async () => {
    const cents = await register('62.5');
    expect(cents.res.status).toBe(400);
    expect(cents.res.body.message).toMatch(/whole dollars/i);
    expect(await TradePro.countDocuments({ email: cents.email })).toBe(0);

    const { res, email } = await register('62');
    expect(res.status).toBe(201);
    const saved = await TradePro.findOne({ email }).lean();
    expect(saved.trades).toEqual([{ name: 'Electrician', hourlyRate: 62 }]);
    expect(await isInt32(saved._id)).toBe(true);
  });

  it('sign-up still needs a rate', async () => {
    expect((await register(undefined)).res.status).toBe(400);
    expect((await register('0')).res.status).toBe(400);
  });

  it('Trade Info refuses cents and keeps the old rate', async () => {
    const pro = await createTradePro({ hourlyRate: 50 });
    const res = await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ hourlyRate: '75.25' });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/whole dollars/i);
    expect(await storedRate(pro._id)).toBe(50);

    await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ hourlyRate: '75' }).expect(200);
    expect(await storedRate(pro._id)).toBe(75);
    expect(await isInt32(pro._id)).toBe(true);
  });

  it('the admin edit refuses cents', async () => {
    const admin = await createAdmin();
    const pro   = await createTradePro({ hourlyRate: 50 });
    const res = await request(app).patch(`/api/admin/tradepros/${pro._id}`).set(asContractor(admin)).send({ hourlyRate: '75.5' });
    expect(res.status).toBe(400);
    expect(await storedRate(pro._id)).toBe(50);
  });
});

describe('Accounts saved before the change (still on the old single rate)', () => {
  /** A stored rate exactly as an old account holds it */
  async function oldPro(stored) {
    const pro = await createTradePro({ legacy: true, hourlyRate: 50 });
    await TradePro.collection.updateOne({ _id: pro._id },
      stored === undefined ? { $unset: { hourlyRate: '' } } : { $set: { hourlyRate: stored } });
    return pro;
  }

  it('wholeDollars: half rounds up; whole numbers and non-numbers are untouched', () => {
    expect(wholeDollars(45.5)).toBe(46);
    expect(wholeDollars(44.5)).toBe(45);
    expect(wholeDollars(45.49)).toBe(45);
    expect(wholeDollars(50)).toBe(50);
    expect(wholeDollars(null)).toBeNull();
    expect(wholeDollars('75')).toBe('75');
  });

  it('a rate with cents is read as the nearest dollar, and the account can still be saved', async () => {
    const old = await oldPro(new Double(45.5));

    const pro = await TradePro.findById(old._id);
    expect(pro.hourlyRate).toBe(46);
    pro.phone = '5559999';
    await expect(pro.save()).resolves.toBeTruthy();   // used to be: load with no rate, every save fails
  });

  it('a pro with a cents rate can still approve a request (deposit from the rounded rate)', async () => {
    const contractor = await createContractor();
    const old = await oldPro(new Double(45.5));
    await request(app).post(`/api/contractor/trade-pros/${old._id}/ask-availability`).set(asContractor(contractor))
      .send({ date: '2099-12-01', siteName: '', tradeName: 'Painter', workersOffered: 1, totalHours: 2 }).expect(200);
    const req = await Message.findOne({ tradePro: old._id, type: 'availability' });

    const res = await request(app).patch(`/api/trade/messages/${req._id}/approve`).set(asTrade(old)).send({ workersOffered: 1 });

    expect(res.status).toBe(200);
    expect((await Message.findOne({ tradePro: old._id, type: 'worker_offer' }).lean()).min_deposit).toBe(92);   // 1 × $46 × 2 h
  });

  it.each([['null', null], ['missing', undefined]])('no rate (%s) still means "no rate"', async (_label, stored) => {
    const old = await oldPro(stored);
    const pro = await TradePro.findById(old._id);
    expect(validHourlyRate(pro.hourlyRate)).toBe(false);
    await expect(pro.save()).resolves.toBeTruthy();
  });

  it('the one-time data fix rewrites every old value as Int32 — and a second run finds nothing', async () => {
    const cases = [
      [null, 0], [undefined, 0], ['abc', 0],
      [new Double(50), 50], [new Double(45.5), 46], [new Double(44.5), 45], [new Double(45.49), 45],
    ];
    const pros = [];
    for (const [stored] of cases) pros.push(await oldPro(stored));
    const untouchedOld = await createTradePro({ legacy: true, hourlyRate: 75 });
    const onTheList    = await createTradePro({ hourlyRate: 80 });   // rates in `trades` — not this fix's business

    expect(await TradePro.collection.countDocuments(NOT_INT32_RATE)).toBe(cases.length);
    const result = await TradePro.collection.updateMany(NOT_INT32_RATE, HOURLY_RATE_TO_INT32);
    expect(result.modifiedCount).toBe(cases.length);

    for (let i = 0; i < cases.length; i++) {
      expect((await raw(pros[i]._id)).hourlyRate, `stored ${String(cases[i][0])}`).toBe(cases[i][1]);
      expect(await oldIsInt32(pros[i]._id)).toBe(true);
    }
    expect((await raw(untouchedOld._id)).hourlyRate).toBe(75);
    expect((await raw(onTheList._id)).hourlyRate).toBeUndefined();   // no old field added to it
    expect(await TradePro.collection.countDocuments(NOT_INT32_RATE)).toBe(0);
  });
});
