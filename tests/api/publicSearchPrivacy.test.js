import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import { createContractor, createTradePro, createSite, asContractor } from '../helpers/factories.js';

/**
 * QA of 2026-12-21 — what somebody who is NOT signed in can learn about where
 * a trade pro lives. The public search is only a presentation ("you can find
 * trades here"); its address is still open to anyone with a script.
 *
 *  P1  the distance to each pro was answered to the metre, from any position
 *      the caller chose: three searches gave a pro's home to within a metre.
 *  P2  the radius had no minimum: "is the pro inside this 1.6 m circle?"
 *  P3  GET /api/tradepros (the showcase list, also open) gave the full name,
 *      street address and id of every trade pro; the photo tied each row to
 *      the masked card of the public search.
 *
 * Now a visitor's search treats every pro as standing at the centre of a grid
 * square of about 5 km — two pros in the same square cannot be told apart by
 * any search — shows whole miles / kilometres, and keeps the radius between 5
 * and 500 miles. The showcase list gives a preview only.
 */

const MI = 1609.344;
const point = (lng, lat) => ({ type: 'Point', coordinates: [lng, lat] });
const painter = (fullName, location, extra = {}) =>
  createTradePro({ fullName, trades: [{ name: 'Painter', hourlyRate: 60 }], location, ...extra });
const search = (body = {}) =>
  request(app).post('/api/public/find-trades').send({ trade: 'Painter', unit: 'mi', distance: 25, ...body });

// Two homes 5.6 km apart, in the same grid square (its centre: 40.75, -74.00)
const HOME_A = point(-74.020, 40.730);
const HOME_B = point(-73.980, 40.770);
const wholeUnits = (meters, one) => Math.abs(meters / one - Math.round(meters / one)) < 0.001;

describe('P1 — a visitor cannot work out where a trade pro is', () => {
  it('the distance is in whole miles, never to the metre', async () => {
    await painter('Marcus Reed', point(-73.985512, 40.758321));
    for (const from of [{ lat: 40.70, lng: -74.00 }, { lat: 40.80, lng: -73.95 }, { lat: 40.76, lng: -74.07 }]) {
      const [pro] = (await search(from)).body.results;
      expect(wholeUnits(pro.distanceMeters, MI)).toBe(true);
      expect(pro.distanceMeters).toBeGreaterThanOrEqual(Math.round(MI));
    }
  });

  it('…and in whole kilometres for a search in km', async () => {
    await painter('Marcus Reed', point(-73.985512, 40.758321));
    const [pro] = (await search({ lat: 40.70, lng: -74.00, unit: 'km', distance: 40 })).body.results;
    expect(pro.distanceMeters % 1000).toBe(0);
  });

  it('a few steps from the centre of the pro\'s square: 1 mile, never 0', async () => {
    await painter('Marcus Reed', point(-74.00, 40.75));
    const [pro] = (await search({ lat: 40.751, lng: -74.00 })).body.results;
    expect(pro.distanceMeters).toBe(Math.round(MI));
  });

  it('"the nearest is…" is rounded UP: 20.3 miles away is told as 21', async () => {
    await painter('Far Away', point(-74.00, 41.00));
    const { nearest } = (await search({ lat: 41.00 - 0.2938, lng: -74.00, distance: 10 })).body;
    expect(nearest.distanceMeters).toBe(Math.round(21 * MI));
  });

  it('standing exactly on the pro\'s home does not answer "0"', async () => {
    await painter('Marcus Reed', HOME_A);
    const [pro] = (await search({ lat: 40.730, lng: -74.020 })).body.results;
    expect(pro.distanceMeters).toBeGreaterThanOrEqual(Math.round(MI));
  });

  it('two pros in the same square get the same distance from anywhere — three searches cannot separate them', async () => {
    await painter('Anna Alpha', HOME_A);
    await painter('Bruno Beta', HOME_B);
    for (const from of [{ lat: 40.80, lng: -74.00 }, { lat: 40.70, lng: -73.90 }, { lat: 40.76, lng: -74.15 }, { lat: 40.731, lng: -74.019 }]) {
      const { results } = (await search(from)).body;
      expect(results).toHaveLength(2);
      expect(results[0].distanceMeters).toBe(results[1].distanceMeters);
    }
  });

  it('a radius that reaches one home but not the other finds both or neither — never one of them', async () => {
    await painter('Anna Alpha', HOME_A);
    await painter('Bruno Beta', HOME_B);
    // From here home B is 6.7 km away and home A 11.1 km: with the 5-mile
    // (8 km) radius the exact positions would have answered "B only".
    const res = await search({ lat: 40.83, lng: -73.98, distance: 5 });
    expect(res.body.results).toHaveLength(0);
    expect(wholeUnits(res.body.nearest.distanceMeters, MI)).toBe(true);
  });

  it('"the nearest is X away" is in whole miles, rounded up — widening to it finds the pro', async () => {
    await painter('Far Away', point(-73.80, 41.30));
    const from = { lat: 40.74, lng: -73.99 };
    const { nearest, results } = (await search({ ...from, distance: 10 })).body;
    expect(results).toHaveLength(0);
    expect(wholeUnits(nearest.distanceMeters, MI)).toBe(true);
    const wider = await search({ ...from, distance: nearest.distanceMeters / MI });
    expect(wider.body.results).toHaveLength(1);
  });

  it('the signed-in search is unchanged: exact distances', async () => {
    const c    = await createContractor();
    const site = await createSite(c, { location: point(-73.99, 40.74), tradesNeeded: [{ name: 'Painter' }] });
    await painter('Far Away', point(-73.80, 41.30));
    const res = await request(app).get(`/api/contractor/sites/${site._id}/find-trades`).query({ trade: 'Painter', unit: 'mi', distance: 10 }).set(asContractor(c));
    expect(res.status).toBe(200);
    expect(wholeUnits(res.body.nearest.distanceMeters, MI)).toBe(false);
  });

  it('…and its radius is measured from the pro\'s own position, not from the square', async () => {
    const c    = await createContractor();
    // the project stands on the centre of the square; the pro lives 2.2 km south of it
    const site = await createSite(c, { location: point(-74.02, 40.75), tradesNeeded: [{ name: 'Painter' }] });
    await painter('Marcus Reed', HOME_A);
    const find = (distance) => request(app).get(`/api/contractor/sites/${site._id}/find-trades`).query({ trade: 'Painter', unit: 'mi', distance }).set(asContractor(c));
    expect((await find(1)).body.results).toHaveLength(0);
    expect((await find(3)).body.results).toHaveLength(1);
  });
});

describe('P2 — the radius of a visitor\'s search', () => {
  it('a tiny radius is widened to 5 miles: "is the pro inside this small circle?" cannot be asked', async () => {
    await painter('Marcus Reed', HOME_A);
    const onTheSpot = await search({ lat: 40.730, lng: -74.020, distance: 0.001 });
    const steps     = await search({ lat: 40.7301, lng: -74.020, distance: 0.001 });   // 11 m away
    const twoMiles  = await search({ lat: 40.759, lng: -74.020, distance: 0.001 });    // 3.2 km away
    for (const res of [onTheSpot, steps, twoMiles]) {
      expect(res.status).toBe(200);
      expect(res.body.results).toHaveLength(1);
    }
    expect(onTheSpot.body.results[0].distanceMeters).toBe(steps.body.results[0].distanceMeters);
  });

  it('the smallest radius of the search bar (5 mi) and an ordinary one work as asked', async () => {
    await painter('Near One', point(-73.98, 40.75));     // ≈ 1 mi
    await painter('Far Away', point(-73.80, 41.30));     // ≈ 40 mi
    const from = { lat: 40.74, lng: -73.99 };
    expect((await search({ ...from, distance: 5  })).body.results.map((p) => p.displayName)).toEqual(['Near O.']);
    expect((await search({ ...from, distance: 60 })).body.results.map((p) => p.displayName).sort()).toEqual(['Far A.', 'Near O.']);
  });

  it('a huge radius is cut to 500 miles', async () => {
    await painter('Far Away', point(-73.80, 41.30));          // ≈ 40 mi
    await painter('Other Coast', point(-118.24, 34.05));      // ≈ 2,450 mi
    const res = await search({ lat: 40.74, lng: -73.99, distance: 1e300 });
    expect(res.status).toBe(200);
    expect(res.body.results.map((p) => p.displayName)).toEqual(['Far A.']);
  });

  it('no position: still pros from all areas, with no distance', async () => {
    await painter('Other Coast', point(-118.24, 34.05));
    const res = await search({ distance: 5 });
    expect(res.body.anywhere).toBe(true);
    expect(res.body.results).toEqual([expect.objectContaining({ displayName: 'Other C.', distanceMeters: null })]);
  });

  it('a radius that is not a number is still refused', async () => {
    expect((await search({ lat: 40.74, lng: -73.99, distance: 'abc' })).status).toBe(400);
    expect((await search({ lat: 40.74, lng: -73.99, distance: 0 })).status).toBe(400);
  });
});

describe('P3 — the open showcase list gives a preview only', () => {
  const list = (query = {}) => request(app).get('/api/tradepros').query(query);

  it('no full name, street address or id; the name is masked as in the public search', async () => {
    const pro = await painter('Marcus Reed', HOME_A, { address: '9 Secret St, New York', phone: '5550999', photo: 'https://cdn.test/u/marcus.jpg' });
    const res = await list();
    expect(res.status).toBe(200);
    expect(res.body.tradePros).toHaveLength(1);
    const row = res.body.tradePros[0];
    expect(row.fullName).toBe('Marcus R.');
    expect(row).not.toHaveProperty('_id');
    expect(row).not.toHaveProperty('address');
    expect(JSON.stringify(res.body)).not.toMatch(new RegExp(`Reed|Secret St|5550999|${pro._id}`));
    // what the showcase page shows is still there
    expect(row).toMatchObject({ photo: 'https://cdn.test/u/marcus.jpg', professionality: 'Painter', hourlyRate: 60 });
    expect(row.trades).toEqual([{ name: 'Painter', hourlyRate: 60 }]);
  });

  it('the row of the list and the card of the public search say the same about a pro — nothing more to join', async () => {
    await painter('Marcus Reed', HOME_A, { address: '9 Secret St', photo: 'https://cdn.test/u/marcus.jpg' });
    const row  = (await list()).body.tradePros[0];
    const card = (await search({ lat: 40.74, lng: -73.99 })).body.results[0];
    expect(row.fullName).toBe(card.displayName);
    expect(Object.keys(row).sort()).toEqual(['avgGrade', 'fullName', 'gradeCount', 'hourlyRate', 'photo', 'professionality', 'trades']);
  });

  it('?featured=1 keeps working, masked too', async () => {
    await painter('With Photo', HOME_A, { photo: 'https://cdn.test/u/p.jpg' });
    await painter('No Photo', HOME_B);
    expect((await list({ featured: 1 })).body.tradePros.map((p) => p.fullName)).toEqual(['With P.']);
  });

  it('at most 50 rows when no limit is asked for; ?limit still works', async () => {
    await Promise.all(Array.from({ length: 55 }, (_, i) => painter(`Pro Number${String.fromCharCode(65 + (i % 26))}`, HOME_A)));
    expect((await list()).body.tradePros).toHaveLength(50);
    expect((await list({ limit: 3 })).body.tradePros).toHaveLength(3);
    expect((await list({ limit: 9999 })).body.tradePros).toHaveLength(50);
  });
});
