import { describe, it, expect, vi, afterEach } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import { clientToday, isPastDate, todayKey } from '../../utils/dateKeys.js';
import { createContractor, createTradePro, createSite, asTrade } from '../helpers/factories.js';

/**
 * N22 — "today" was New York's day on the server and the user's own day in the
 * browser. From 9 PM to midnight Pacific a job dated "today" (for the user) was
 * already yesterday for the server: hidden from find-jobs and refused on apply,
 * while the calendar still offered it. The browser now sends its date; the
 * server uses it when it really is "today" somewhere on Earth.
 */

const HERE = { type: 'Point', coordinates: [-73.9857, 40.7484] };
const painter = (requiredDate) => ({ name: 'Painter', assigned: false, workers_no: 1, budgetType: 'hours', totalHours: 4, requiredDate });

// 05:30 UTC on Dec 3 = 00:30 on Dec 3 in New York = 9:30 PM on Dec 2 in Los Angeles
const LATE_EVENING_PACIFIC = new Date('2026-12-03T05:30:00Z');
const freeze = (now) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now); };
afterEach(() => { vi.useRealTimers(); });

describe('clientToday', () => {
  const now = LATE_EVENING_PACIFIC;

  it('uses the browser\'s date when it is "today" somewhere right now', () => {
    expect(todayKey(now)).toBe('2026-12-03');                 // the app's (New York) day
    expect(clientToday('2026-12-02', now)).toBe('2026-12-02'); // Pacific evening
    expect(clientToday('2026-12-03', now)).toBe('2026-12-03');
  });

  it('ignores a date that is not "today" anywhere, and anything that is not a date', () => {
    for (const bad of ['2026-12-01', '2026-11-01', '2026-12-05', '2030-01-01', '12/02/2026', '', null, undefined, 20261202, ['2026-12-02'], { $gt: '' }]) {
      expect(clientToday(bad, now), JSON.stringify(bad)).toBe('2026-12-03');
    }
  });

  it('the furthest-ahead and furthest-behind places are still accepted', () => {
    const noonUtc = new Date('2026-12-03T12:00:00Z');
    expect(clientToday('2026-12-04', noonUtc)).toBe('2026-12-04');   // UTC+14 is already on the 4th
    expect(clientToday('2026-12-02', new Date('2026-12-03T11:00:00Z'))).toBe('2026-12-02');   // UTC−12 is still on the 2nd
    expect(clientToday('2026-12-02', new Date('2026-12-03T13:00:00Z'))).toBe('2026-12-03');   // …and an hour later nowhere is
  });

  it('isPastDate judges by the day it is given', () => {
    expect(isPastDate('2026-12-02', now)).toBe(true);                       // New York's view
    expect(isPastDate('2026-12-02', now, '2026-12-02')).toBe(false);        // the Pacific user's view
    expect(isPastDate('2026-12-01', now, '2026-12-02')).toBe(true);
  });
});

describe('N22 — find-jobs and apply use the user\'s own day', () => {
  const setup = async () => {
    const c   = await createContractor();
    const pro = await createTradePro({ professionality: 'Painter', location: HERE });
    const tonight = await createSite(c, { name: 'Tonight', location: HERE, tradesNeeded: [painter('2026-12-02')] });
    const old     = await createSite(c, { name: 'Old',     location: HERE, tradesNeeded: [painter('2026-12-01')] });
    return { pro, tonight, old };
  };
  const find  = (pro, today) => request(app).get(`/api/trade/find-jobs?distance=25&unit=mi${today ? `&today=${today}` : ''}`).set(asTrade(pro));
  const apply = (pro, site, body) => request(app).post(`/api/trade/jobs/${site._id}/apply`).set(asTrade(pro)).send(body);

  it('9:30 PM Pacific: a job dated today (for the user) is listed', async () => {
    freeze(LATE_EVENING_PACIFIC);
    const { pro, tonight, old } = await setup();

    const res = await find(pro, '2026-12-02');

    expect(res.status).toBe(200);
    const ids = res.body.results.map((r) => String(r._id));
    expect(ids).toContain(String(tonight._id));
    expect(ids).not.toContain(String(old._id));       // yesterday is past for everybody
  });

  it('…and can be applied to', async () => {
    freeze(LATE_EVENING_PACIFIC);
    const { pro, tonight } = await setup();
    const res = await apply(pro, tonight, { date: '2026-12-02', today: '2026-12-02' });
    expect(res.status).toBeLessThan(400);
  });

  it('without the browser\'s date the app day (New York) is used, as before', async () => {
    freeze(LATE_EVENING_PACIFIC);
    const { pro, tonight } = await setup();

    expect((await find(pro)).body.results.map((r) => String(r._id))).not.toContain(String(tonight._id));
    expect((await apply(pro, tonight, { date: '2026-12-02' })).status).toBe(410);
  });

  it('a made-up "today" does not bring old jobs back', async () => {
    freeze(LATE_EVENING_PACIFIC);
    const { pro, tonight, old } = await setup();

    const ids = (await find(pro, '2026-11-01')).body.results.map((r) => String(r._id));
    expect(ids).not.toContain(String(old._id));
    expect(ids).not.toContain(String(tonight._id));   // ignored → New York's day

    expect((await apply(pro, old, { date: '2026-12-01', today: '2026-11-01' })).status).toBe(410);
    expect((await apply(pro, old, { date: '2026-12-01', today: '2026-12-02' })).status).toBe(410);
  });
});
