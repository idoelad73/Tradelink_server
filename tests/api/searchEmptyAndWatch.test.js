import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import { createContractor, createTradePro, createSite, asContractor, asTrade } from '../helpers/factories.js';

// Review items 6 and 7 (Priority 2).
//
// 7 — "Search hides the nearest pro": a search that finds nobody now also says
//     how far the nearest matching trade pro is, so the page can offer
//     "The nearest electrician is X mi away — widen your search?".
// 6 — "Empty searches are a dead end": the app remembers the user's last
//     search and asks the server once an hour whether anyone new matches it.
//     `watch=1` is that question: the same search, answered with ids only.

const point = (lng, lat) => ({ type: 'Point', coordinates: [lng, lat] });
// Staten Island project; pros at growing distances to the north
const SITE_AT = point(-74.15, 40.55);
const NEAR    = point(-74.15, 40.60);    // ≈ 3.5 mi
const MID     = point(-73.93, 40.86);    // ≈ 24 mi  (upper Manhattan)
const FAR     = point(-73.80, 41.30);    // ≈ 55 mi
const MI      = 1609.344;

const painterSlot = { name: 'Painter', workers_no: 1, totalHours: 8, budgetType: 'hours', assigned: false, requiredDate: '2099-12-01' };
const find = (contractor, site, query) =>
  request(app).get(`/api/contractor/sites/${site._id}/find-trades`).query({ trade: 'Painter', unit: 'mi', ...query }).set(asContractor(contractor));
const findJobs = (pro, query) =>
  request(app).get('/api/trade/find-jobs').query({ unit: 'mi', ...query }).set(asTrade(pro));

async function project() {
  const contractor = await createContractor();
  const site = await createSite(contractor, { location: SITE_AT, tradesNeeded: [painterSlot] });
  return { contractor, site };
}

describe('find-trades — the nearest pro when the search finds nobody (item 7)', () => {
  it('says how far the nearest matching pro is', async () => {
    const { contractor, site } = await project();
    await createTradePro({ location: MID });
    await createTradePro({ location: FAR });

    const res = await find(contractor, site, { distance: 10 });

    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([]);
    const miles = res.body.nearest.distanceMeters / MI;
    expect(miles).toBeGreaterThan(20);
    expect(miles).toBeLessThan(28);                         // the MID pro, not the FAR one
    // only the distance — never who it is
    expect(Object.keys(res.body.nearest)).toEqual(['distanceMeters']);
  });

  it('widening to that distance finds the pro', async () => {
    const { contractor, site } = await project();
    const pro = await createTradePro({ location: MID });
    const { nearest } = (await find(contractor, site, { distance: 10 })).body;

    const wider = await find(contractor, site, { distance: Math.ceil(nearest.distanceMeters / MI / 5) * 5 });

    expect(wider.body.results.map((p) => String(p._id))).toEqual([String(pro._id)]);
    expect(wider.body.nearest).toBeNull();
  });

  it('no nearest when the search found someone', async () => {
    const { contractor, site } = await project();
    await createTradePro({ location: NEAR });
    await createTradePro({ location: FAR });
    const res = await find(contractor, site, { distance: 10 });
    expect(res.body.results).toHaveLength(1);
    expect(res.body.nearest).toBeNull();
  });

  it('no nearest when nobody of that trade exists anywhere', async () => {
    const { contractor, site } = await project();
    await createTradePro({ professionality: 'Plumber', location: MID });
    const res = await find(contractor, site, { distance: 10 });
    expect(res.body.results).toEqual([]);
    expect(res.body.nearest).toBeNull();
  });

  it('a pro whose address was never found (no map position) is not "the nearest"', async () => {
    const { contractor, site } = await project();
    await createTradePro({ location: point(0, 0) });
    await createTradePro({ location: undefined });
    const res = await find(contractor, site, { distance: 10 });
    expect(res.body.nearest).toBeNull();
  });

  it('follows the same rate and rating filters as the search', async () => {
    const { contractor, site } = await project();
    await createTradePro({ location: MID, hourlyRate: 90, avgGrade: 2 });   // closer, but filtered out
    await createTradePro({ location: FAR, hourlyRate: 40, avgGrade: 5 });

    const any  = (await find(contractor, site, { distance: 10 })).body.nearest.distanceMeters / MI;
    const rate = (await find(contractor, site, { distance: 10, maxRate: 50 })).body.nearest.distanceMeters / MI;
    const star = (await find(contractor, site, { distance: 10, minRating: 4 })).body.nearest.distanceMeters / MI;

    expect(any).toBeLessThan(28);
    expect(rate).toBeGreaterThan(45);
    expect(star).toBeGreaterThan(45);
  });

  it('works in kilometres too', async () => {
    const { contractor, site } = await project();
    await createTradePro({ location: MID });
    const res = await find(contractor, site, { distance: 10, unit: 'km' });
    expect(res.body.nearest.distanceMeters / 1000).toBeGreaterThan(33);
    expect(res.body.nearest.distanceMeters / 1000).toBeLessThan(45);
  });
});

describe('find-trades?watch=1 — the hourly "anyone new?" question (item 6)', () => {
  it('answers with the ids that match now — no profiles', async () => {
    const { contractor, site } = await project();
    const pro = await createTradePro({ location: NEAR, phone: '5550999' });

    const res = await find(contractor, site, { distance: 10, watch: 1 });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ids: [String(pro._id)], total: 1 });
    expect(JSON.stringify(res.body)).not.toContain('5550999');
  });

  it('a trade pro who joins later shows up in the next check', async () => {
    const { contractor, site } = await project();
    expect((await find(contractor, site, { distance: 10, watch: 1 })).body).toEqual({ ids: [], total: 0 });

    const joined = await createTradePro({ location: NEAR });

    expect((await find(contractor, site, { distance: 10, watch: 1 })).body.ids).toEqual([String(joined._id)]);
  });

  it('uses the same radius, trade, rate and rating as the search', async () => {
    const { contractor, site } = await project();
    await createTradePro({ location: MID });                                    // outside 10 mi
    await createTradePro({ location: NEAR, professionality: 'Plumber' });        // other trade
    await createTradePro({ location: NEAR, hourlyRate: 90 });                    // over the rate
    const match = await createTradePro({ location: NEAR, hourlyRate: 40 });

    const res = await find(contractor, site, { distance: 10, maxRate: 50, watch: 1 });
    expect(res.body.ids).toEqual([String(match._id)]);
  });

  it('is only for the project\'s own contractor', async () => {
    const { site } = await project();
    const other = await createContractor();
    expect((await find(other, site, { distance: 10, watch: 1 })).status).toBe(404);
    expect((await request(app).get(`/api/contractor/sites/${site._id}/find-trades`).query({ trade: 'Painter', watch: 1 })).status).toBe(401);
  });
});

describe('find-jobs?watch=1 — the trade pro\'s hourly check (item 6)', () => {
  it('answers with the ids of the jobs that match now — no details', async () => {
    const contractor = await createContractor({ companyName: 'Secret Builders' });
    const pro  = await createTradePro({ location: SITE_AT });
    const site = await createSite(contractor, { name: 'Hidden Tower', location: NEAR, tradesNeeded: [painterSlot] });

    const res = await findJobs(pro, { distance: 10, watch: 1 });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ids: [String(site._id)], jobIds: [`${site._id}:Painter`], total: 1 });
    expect(JSON.stringify(res.body)).not.toMatch(/Hidden Tower|Secret Builders/);
  });

  it('a job posted later shows up in the next check; a job outside the radius or for another trade does not', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ location: SITE_AT });
    expect((await findJobs(pro, { distance: 10, watch: 1 })).body).toEqual({ ids: [], jobIds: [], total: 0 });

    await createSite(contractor, { location: FAR,  tradesNeeded: [painterSlot] });
    await createSite(contractor, { location: NEAR, tradesNeeded: [{ ...painterSlot, name: 'Plumber' }] });
    const posted = await createSite(contractor, { location: NEAR, tradesNeeded: [painterSlot] });

    expect((await findJobs(pro, { distance: 10, watch: 1 })).body.ids).toEqual([String(posted._id)]);
  });

  it('the normal search is unchanged', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ location: SITE_AT });
    await createSite(contractor, { location: NEAR, tradesNeeded: [painterSlot] });
    const res = await findJobs(pro, { distance: 10 });
    expect(res.body.results).toHaveLength(1);
    expect(res.body.professionality).toBe('Painter');
    expect(res.body.ids).toBeUndefined();
  });
});

// QA finding B8 — the radius on screen must be the radius that is searched, in
// miles and in kilometres. The dashboards now show the slider's number with
// its unit ("25 mi" / "25 km") and send exactly that; here: the server reads
// the same number as that many miles, or that many kilometres.
describe('the search radius: N miles is N miles, N kilometres is N kilometres (B8)', () => {
  // The MID pro is ≈ 24 mi ≈ 39 km from the project
  it.each([
    [25, 'mi', true],
    [20, 'mi', false],
    [40, 'km', true],
    [25, 'km', false],     // 25 km is NOT 25 mi — it used to be shown as "40 km"
    [35, 'km', false],
  ])('trade search within %i %s → found: %s', async (distance, unit, found) => {
    const { contractor, site } = await project();
    const pro = await createTradePro({ location: MID });

    const res = await find(contractor, site, { distance, unit });

    expect(res.status).toBe(200);
    expect(res.body.results.map((p) => String(p._id))).toEqual(found ? [String(pro._id)] : []);
    if (!found) {
      // the nearest pro is reported at the same real distance whatever the unit
      expect(res.body.nearest.distanceMeters / 1000).toBeGreaterThan(36);
      expect(res.body.nearest.distanceMeters / 1000).toBeLessThan(41);
      expect(res.body.nearest.distanceMeters / MI).toBeGreaterThan(22.5);
      expect(res.body.nearest.distanceMeters / MI).toBeLessThan(25.5);
    }
  });

  it.each([
    [25, 'mi', true],
    [20, 'mi', false],
    [40, 'km', true],
    [25, 'km', false],
  ])('job search within %i %s → found: %s', async (distance, unit, found) => {
    const { site } = await project();
    const pro = await createTradePro({ location: MID });

    const res = await findJobs(pro, { distance, unit });

    expect(res.status).toBe(200);
    expect(res.body.results.map((s) => String(s._id))).toEqual(found ? [String(site._id)] : []);
  });
});
