import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import { createTradePro } from '../helpers/factories.js';

// The Contractors Area page (before sign-up) runs a REAL trade search for a
// visitor, with the same radius / rate / rating filters as the signed-in
// search: around the position their browser shared — or, without one, pros
// from all areas. It is answered with a preview of each pro only.

const point = (lng, lat) => ({ type: 'Point', coordinates: [lng, lat] });
const HERE = { lat: 40.74, lng: -73.99 };
const NEAR = point(-73.98, 40.75);   // ≈ 1 mi
const FAR  = point(-73.80, 41.30);   // ≈ 40 mi

const search = (body = {}) =>
  request(app).post('/api/public/find-trades').send({ trade: 'Painter', unit: 'mi', distance: 25, ...HERE, ...body });

describe('POST /api/public/find-trades — a visitor\'s search', () => {
  it('needs no sign-in and finds pros of the trade near the visitor', async () => {
    await createTradePro({ fullName: 'Marcus Reed', trades: [{ name: 'Painter', hourlyRate: 60 }], location: NEAR, avgGrade: 4.5, gradeCount: 3 });
    await createTradePro({ fullName: 'Far Away', trades: [{ name: 'Painter', hourlyRate: 50 }], location: FAR });
    await createTradePro({ fullName: 'Paul Plumber', trades: [{ name: 'Plumber', hourlyRate: 70 }], location: NEAR });

    const res = await search();
    expect(res.status).toBe(200);
    expect(res.body.anywhere).toBe(false);
    expect(res.body.results).toHaveLength(1);
    expect(res.body.results[0]).toMatchObject({ displayName: 'Marcus R.', professionality: 'Painter', hourlyRate: 60, avgGrade: 4.5, gradeCount: 3 });
    expect(res.body.results[0].distanceMeters).toBeGreaterThan(0);
  });

  it('no position given: pros of the trade from ALL areas, with no distance', async () => {
    await createTradePro({ fullName: 'Marcus Reed', trades: [{ name: 'Painter', hourlyRate: 60 }], location: NEAR });
    await createTradePro({ fullName: 'Far Away', trades: [{ name: 'Painter', hourlyRate: 50 }], location: FAR });
    await createTradePro({ fullName: 'Paul Plumber', trades: [{ name: 'Plumber', hourlyRate: 70 }], location: NEAR });

    const res = await search({ lat: undefined, lng: undefined });
    expect(res.body.anywhere).toBe(true);
    expect(res.body.results.map((p) => p.displayName).sort()).toEqual(['Far A.', 'Marcus R.']);
    expect(res.body.results.every((p) => p.distanceMeters === null)).toBe(true);
  });

  it('never gives the id, full name, address, phone, e-mail, calendar or bookings', async () => {
    await createTradePro({
      fullName: 'Marcus Reed', phone: '5550999', address: '9 Secret St', email: `private${Date.now()}@test.local`,
      trades: [{ name: 'Painter', hourlyRate: 60 }], location: NEAR, busyDays: ['2099-01-01'],
      bookings: [{ siteName: 'Secret Tower', dates: ['2099-01-02'], status: 'booked' }],
    });
    const res = await search();
    expect(Object.keys(res.body.results[0]).sort()).toEqual(
      ['avgGrade', 'displayName', 'distanceMeters', 'employmentType', 'gradeCount', 'hourlyRate', 'photo', 'professionality'],
    );
    expect(JSON.stringify(res.body)).not.toMatch(/Reed|5550999|Secret|private|2099/);
  });

  it('a name that does not end in a word shows the first name only', async () => {
    await createTradePro({ fullName: 'Test stripe account 3', trades: [{ name: 'Painter', hourlyRate: 60 }], location: NEAR });
    expect((await search()).body.results[0].displayName).toBe('Test');
  });

  it('the rate and rating filters work, and a pro with several trades shows the searched trade\'s rate', async () => {
    await createTradePro({ fullName: 'Multi Trade', trades: [{ name: 'Painter', hourlyRate: 80 }, { name: 'Electrician', hourlyRate: 20 }], location: NEAR, avgGrade: 3 });
    expect((await search({ trade: 'Electrician' })).body.results[0]).toMatchObject({ professionality: 'Electrician', hourlyRate: 20 });
    expect((await search({ maxRate: 50 })).body.results).toHaveLength(0);          // $80 for painting
    expect((await search({ minRating: 4 })).body.results).toHaveLength(0);         // rated 3
  });

  it('nobody in the radius: says how far the nearest one is', async () => {
    await createTradePro({ trades: [{ name: 'Painter', hourlyRate: 50 }], location: FAR });
    const res = await search({ distance: 10 });
    expect(res.body.results).toEqual([]);
    expect(res.body.nearest.distanceMeters).toBeGreaterThan(10 * 1609);
  });

  it('refuses a missing trade and a position that is not on Earth', async () => {
    expect((await search({ trade: '' })).status).toBe(400);
    expect((await search({ lat: 999, lng: 0 })).body.code).toBe('position_invalid');
    expect((await search({ lat: 'abc', lng: 'x' })).status).toBe(400);
  });

  it('"watch" is not answered with ids for a visitor; the old GET address is gone', async () => {
    await createTradePro({ trades: [{ name: 'Painter', hourlyRate: 50 }], location: NEAR });
    expect((await search({ watch: 1 })).body.ids).toBeUndefined();
    expect((await request(app).get('/api/public/find-trades').query({ trade: 'Painter' })).status).toBe(404);
  });
});
