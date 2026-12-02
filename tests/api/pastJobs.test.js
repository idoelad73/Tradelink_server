import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import { todayKey, isPastDate } from '../../utils/dateKeys.js';
import { createContractor, createTradePro, createSite, asTrade } from '../helpers/factories.js';

// Jobs whose date has already passed are no longer relevant: the trade job
// search hides them and applying to one is refused.

const HERE = { type: 'Point', coordinates: [-73.9857, 40.7484] };
const shift = (days) => {
  const d = new Date(`${todayKey()}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const painter = (requiredDate) => ({ name: 'Painter', assigned: false, workers_no: 1, budgetType: 'hours', totalHours: 4, requiredDate });

describe('todayKey / isPastDate', () => {
  it('uses New York calendar days, not the server clock', () => {
    // 02:00 UTC on Dec 3 is still the evening of Dec 2 in New York
    expect(todayKey(new Date('2026-12-03T02:00:00Z'))).toBe('2026-12-02');
    expect(todayKey(new Date('2026-12-03T06:00:00Z'))).toBe('2026-12-03');
  });

  it('treats only dates before today as past', () => {
    const now = new Date('2026-12-02T15:00:00Z');
    expect(isPastDate('2026-12-01', now)).toBe(true);
    expect(isPastDate('2026-12-02', now)).toBe(false);   // today is still open
    expect(isPastDate('2026-12-03', now)).toBe(false);
    expect(isPastDate(null, now)).toBe(false);           // undated jobs stay visible
    expect(isPastDate('not-a-date', now)).toBe(false);
  });
});

describe('GET /api/trade/find-jobs — past jobs', () => {
  it('hides jobs dated before today and keeps today, future and undated jobs', async () => {
    const c   = await createContractor();
    const pro = await createTradePro({ professionality: 'Painter', location: HERE });
    const sites = {
      past:    await createSite(c, { name: 'Past',    location: HERE, tradesNeeded: [painter(shift(-1))] }),
      today:   await createSite(c, { name: 'Today',   location: HERE, tradesNeeded: [painter(shift(0))] }),
      future:  await createSite(c, { name: 'Future',  location: HERE, tradesNeeded: [painter(shift(7))] }),
      undated: await createSite(c, { name: 'Undated', location: HERE, tradesNeeded: [painter(null)] }),
    };

    const res = await request(app).get('/api/trade/find-jobs?distance=25&unit=mi').set(asTrade(pro));
    expect(res.status).toBe(200);
    const ids = res.body.results.map((r) => String(r._id));

    expect(ids).not.toContain(String(sites.past._id));
    expect(ids).toEqual(expect.arrayContaining([sites.today, sites.future, sites.undated].map((s) => String(s._id))));
  });
});

describe('POST /api/trade/jobs/:siteId/apply — past jobs', () => {
  it('refuses a job whose date has passed', async () => {
    const c    = await createContractor();
    const pro  = await createTradePro({ professionality: 'Painter' });
    const site = await createSite(c, { tradesNeeded: [painter(shift(-3))] });

    const res = await request(app).post(`/api/trade/jobs/${site._id}/apply`).set(asTrade(pro)).send({ date: shift(-3) });
    expect(res.status).toBe(410);
    expect(res.body.expired).toBe(true);
  });

  it('refuses a past date even on an undated job', async () => {
    const c    = await createContractor();
    const pro  = await createTradePro({ professionality: 'Painter' });
    const site = await createSite(c, { tradesNeeded: [painter(null)] });

    const res = await request(app).post(`/api/trade/jobs/${site._id}/apply`).set(asTrade(pro)).send({ date: shift(-1) });
    expect(res.status).toBe(410);
  });

  it('still accepts a job dated today', async () => {
    const c    = await createContractor();
    const pro  = await createTradePro({ professionality: 'Painter' });
    const site = await createSite(c, { tradesNeeded: [painter(shift(0))] });

    const res = await request(app).post(`/api/trade/jobs/${site._id}/apply`).set(asTrade(pro)).send({ date: shift(0) });
    expect(res.status).not.toBe(410);
    expect(res.status).toBeLessThan(400);
  });
});
