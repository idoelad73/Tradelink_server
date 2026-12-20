import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Site from '../../models/Site.js';
import { locateAddress } from '../../utils/geocode.js';
import { createContractor, createTradePro, asContractor } from '../helpers/factories.js';

// The Quick Search works for a contractor with NO project yet: it searches
// around the contractor's own registered address. (tests/setup.js geocodes
// every address to lower Manhattan, 40.7128 / -74.0060.)

const point = (lng, lat) => ({ type: 'Point', coordinates: [lng, lat] });
const NEAR = point(-74.00, 40.72);   // ≈ 0.6 mi from the contractor's address
const FAR  = point(-73.80, 41.30);   // ≈ 42 mi

const freeSearch = (contractor, query = {}) =>
  request(app).get('/api/contractor/find-trades')
    .query({ trade: 'Painter', unit: 'mi', distance: 25, ...query })
    .set(asContractor(contractor));

describe('GET /api/contractor/find-trades — Quick Search with no project', () => {
  it('finds pros near the contractor\'s own address', async () => {
    const contractor = await createContractor();
    expect(await Site.countDocuments({ contractor: contractor._id })).toBe(0);
    const near = await createTradePro({ professionality: 'Painter', location: NEAR });
    await createTradePro({ professionality: 'Painter', location: FAR });
    await createTradePro({ professionality: 'Plumber', location: NEAR });

    const res = await freeSearch(contractor);
    expect(res.status).toBe(200);
    expect(res.body.results.map((p) => String(p._id))).toEqual([String(near._id)]);
    expect(res.body.requiredDate).toBeNull();
  });

  it('the radius and filters work as in a project search', async () => {
    const contractor = await createContractor();
    await createTradePro({ professionality: 'Painter', location: FAR });
    expect((await freeSearch(contractor, { distance: 60 })).body.results).toHaveLength(1);
    expect((await freeSearch(contractor, { distance: 'abc' })).status).toBe(400);
    expect((await freeSearch(contractor, { trade: '' })).status).toBe(400);
  });

  it('the hourly "anyone new?" check works without a project too', async () => {
    const contractor = await createContractor();
    const near = await createTradePro({ professionality: 'Painter', location: NEAR });
    const res = await freeSearch(contractor, { watch: 1 });
    expect(res.body.ids).toEqual([String(near._id)]);
  });

  it('says so clearly when the contractor\'s address cannot be found', async () => {
    const contractor = await createContractor();
    // (the free search uses locateAddress — it also tells an outage apart, fix T20)
    vi.mocked(locateAddress).mockResolvedValueOnce({ coords: null, approximate: false, unavailable: false });
    const res = await freeSearch(contractor);
    expect(res.status).toBe(422);
    expect(res.body.message).toMatch(/your address/i);
  });

  it('is for contractors only', async () => {
    const { createTradePro: mk, asTrade } = await import('../helpers/factories.js');
    const pro = await mk();
    expect((await request(app).get('/api/contractor/find-trades').query({ trade: 'Painter' }).set(asTrade(pro))).status).toBe(403);
  });
});
