import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Site from '../../models/Site.js';
import { geocodeAddress, geocodeZip } from '../../utils/geocode.js';
import { parseUsAddress, siteLocationLabel } from '../../utils/siteLocation.js';
import { createContractor, createTradePro, createSite, createAdmin, asContractor, asTrade } from '../helpers/factories.js';

/**
 * Projects are entered as a private street address + ZIP (required) + city
 * (optional). The street address is geocoded for an exact radius search and is
 * never shown to trade pros before booking — they see "City · ZIP" instead of
 * the project's name.
 */

const post = (contractor, fields) => {
  const req = request(app).post('/api/contractor/sites').set(asContractor(contractor))
    .field('name', 'Neue Galerie').field('type', 'residential')
    .field('tradesNeeded', JSON.stringify([{ name: 'Painter', budgetType: 'hours', totalHours: 8 }]));
  for (const [k, v] of Object.entries(fields)) req.field(k, v);
  return req;
};

describe('project location — street address + ZIP + optional city', () => {
  it('stores the private street address, ZIP and city, geocoding the street address', async () => {
    const c = await createContractor();
    const res = await post(c, { address: '1048 5th Avenue, New York, NY 10028', zip: '10028', city: 'New York' });

    expect(res.status).toBe(201);
    const saved = await Site.findById(res.body.site._id).lean();
    expect(saved).toMatchObject({ address: '1048 5th Avenue, New York, NY 10028', zip: '10028', city: 'New York' });
    expect(geocodeAddress).toHaveBeenCalledWith('1048 5th Avenue, New York, NY 10028');
  });

  it('falls back to the ZIP when the street address cannot be geocoded', async () => {
    geocodeAddress.mockResolvedValueOnce(null);
    const c = await createContractor();
    const res = await post(c, { address: 'Somewhere unknown 1', zip: '11201', city: 'Brooklyn' });

    expect(res.status).toBe(201);
    expect(geocodeZip).toHaveBeenCalledWith('11201', 'Brooklyn');
    const saved = await Site.findById(res.body.site._id).lean();
    expect(saved.location.coordinates).toEqual([-73.9917, 40.6943]);
  });

  it('city is optional', async () => {
    const c = await createContractor();
    const res = await post(c, { address: '206 West 21st St', zip: '10011' });
    expect(res.status).toBe(201);
    expect(res.body.site).toMatchObject({ zip: '10011', city: '' });
  });

  it('requires the street address', async () => {
    const c = await createContractor();
    const res = await post(c, { zip: '10011' });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/address is required/i);
  });

  it('requires a ZIP — read from the address when not sent separately', async () => {
    const c = await createContractor();
    const ok = await post(c, { address: '350 5th Avenue, New York, NY 10118' });
    expect(ok.status).toBe(201);
    expect(ok.body.site).toMatchObject({ zip: '10118', city: 'New York' });

    const missing = await post(c, { address: '350 5th Avenue, New York' });
    expect(missing.status).toBe(400);
    expect(missing.body.message).toMatch(/ZIP code is required/);
  });

  it.each(['1120', 'ABCDE', '11201-12', '112011'])('rejects invalid ZIP %s', async (zip) => {
    const c = await createContractor();
    const res = await post(c, { address: '1 Main St', zip });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/valid 5-digit US ZIP/);
  });

  it('PATCH without location fields leaves the location alone', async () => {
    const c = await createContractor();
    const site = await createSite(c);
    const before = (await Site.findById(site._id).lean()).address;
    const res = await request(app).patch(`/api/contractor/sites/${site._id}`)
      .set(asContractor(c)).send({ name: 'Renamed' });
    expect(res.status).toBe(200);
    expect(res.body.site.address).toBe(before);
  });
});

describe('trade pros never see a project name or street address before booking', () => {
  it('job search shows "City · ZIP" instead of the name, and no address', async () => {
    const c  = await createContractor();
    const tp = await createTradePro({ professionality: 'Painter' });
    const site = await createSite(c, {
      name: 'Neue Galerie New York', address: '1048 5th Avenue, New York, NY 10028',
      zip: '10028', city: 'New York',
      location: { type: 'Point', coordinates: [-73.9857, 40.7484] },
      tradesNeeded: [{ name: 'Painter', assigned: false }],
    });
    tp.location = { type: 'Point', coordinates: [-73.9860, 40.7480] };
    await tp.save();

    const res = await request(app).get('/api/trade/find-jobs?distance=25&unit=mi').set(asTrade(tp));
    expect(res.status).toBe(200);
    const job = res.body.results.find((r) => String(r._id) === String(site._id));
    expect(job.name).toBe('New York · 10028');
    expect(job).not.toHaveProperty('address');
    expect(JSON.stringify(job)).not.toMatch(/Neue Galerie|5th Avenue/);
  });

  it('public project list shows "City · ZIP" and no address', async () => {
    const c = await createContractor();
    await createSite(c, { name: 'Neue Galerie New York', address: '1048 5th Avenue, New York, NY 10028', zip: '10028', city: 'New York' });

    const res = await request(app).get('/api/sites').expect(200);
    expect(res.body.sites[0].name).toBe('New York · 10028');
    expect(res.body.sites[0]).not.toHaveProperty('address');
  });
});

describe('parseUsAddress / siteLocationLabel', () => {
  it.each([
    ['1048 5th Avenue, New York, NY 10028',          '10028', 'New York'],
    ['350 5th Avenue, New York, New York, 10118',    '10118', 'New York'],
    ['182 Bennett Avenue, New York, NY 10040, USA',  '10040', 'New York'],
    ['206 west 21st 10011',                          '10011', ''],
    ['Arlozerov 5 Kfar sava,israel',                 '',      ''],
    // City written in the same part as the ZIP
    ['12 Court St, Brooklyn 11201',                  '11201', 'Brooklyn'],
    ['12 Court St, Brooklyn NY 11201',               '11201', 'Brooklyn'],
    ['500 Elm St, Austin, TX 78701-1234',            '78701-1234', 'Austin'],
  ])('%s', (address, zip, city) => {
    expect(parseUsAddress(address)).toEqual({ zip, city });
  });

  // A 5-digit house, apartment or box number is not a ZIP. These used to be
  // saved as the project's ZIP and shown to trade pros as its location.
  it.each([
    '12345 Main Street, Springfield, IL',
    '20500 Pennsylvania Ave, Washington',
    '1 Main St, Apt 10001, New York, NY',
    '1 Main St, Suite 20500, Chicago, IL',
    '1 Main St, Unit #30301, Atlanta, GA',
    'PO Box 12345, Denver, CO',
    '12345 Main Street',
  ])('no ZIP in "%s"', (address) => {
    expect(parseUsAddress(address)).toEqual({ zip: '', city: '' });
  });

  it('a 5-digit house number does not hide the real ZIP later in the address', () => {
    expect(parseUsAddress('12345 Main Street, Springfield, IL 62701')).toEqual({ zip: '62701', city: 'Springfield' });
    expect(parseUsAddress('1 Main St, Apt 10001, New York, NY 10028')).toEqual({ zip: '10028', city: 'New York' });
  });

  it('labels fall back sensibly', () => {
    expect(siteLocationLabel({ zip: '10028', city: 'New York' })).toBe('New York · 10028');
    expect(siteLocationLabel({ zip: '10028' })).toBe('10028');
    expect(siteLocationLabel({ address: 'no zip here', type: 'commercial' })).toBe('Commercial project');
  });
});

describe('editing ZIP / city on an existing project', () => {
  it('updates zip + city and re-geocodes from the stored street address', async () => {
    const c = await createContractor();
    const site = await createSite(c, { address: '1048 5th Avenue, New York, NY 10028', zip: '10028', city: 'New York' });
    geocodeAddress.mockClear();

    const res = await request(app).patch(`/api/contractor/sites/${site._id}`)
      .set(asContractor(c)).send({ zip: '10128', city: 'Manhattan' });

    expect(res.status).toBe(200);
    expect(res.body.site).toMatchObject({ zip: '10128', city: 'Manhattan', address: '1048 5th Avenue, New York, NY 10028' });
    expect(geocodeAddress).toHaveBeenCalledWith('1048 5th Avenue, New York, NY 10028');
  });

  it('rejects an invalid ZIP on edit and leaves the project unchanged', async () => {
    const c = await createContractor();
    const site = await createSite(c, { zip: '10028', city: 'New York' });
    const res = await request(app).patch(`/api/contractor/sites/${site._id}`)
      .set(asContractor(c)).send({ zip: '123' });
    expect(res.status).toBe(400);
    expect((await Site.findById(site._id).lean()).zip).toBe('10028');
  });
});

describe('editing the street address', () => {
  it('saves the new private address and re-geocodes from it', async () => {
    const c = await createContractor();
    const site = await createSite(c, { address: '1048 5th Avenue, New York, NY 10028', zip: '10028', city: 'New York' });
    geocodeAddress.mockClear();

    const res = await request(app).patch(`/api/contractor/sites/${site._id}`)
      .set(asContractor(c)).send({ address: '9 Elm St, Brooklyn, NY 11201', zip: '11201', city: 'Brooklyn' });

    expect(res.status).toBe(200);
    expect(res.body.site).toMatchObject({ address: '9 Elm St, Brooklyn, NY 11201', zip: '11201', city: 'Brooklyn' });
    expect(geocodeAddress).toHaveBeenCalledWith('9 Elm St, Brooklyn, NY 11201');
  });
});

// The admin dashboard edits a project through its own route. It used to
// re-geocode the address but leave zip + city alone, so trade pros kept seeing
// the old "City · ZIP".
describe('admin edit keeps ZIP and city in step with the address', () => {
  const adminPatch = (admin, site, body) =>
    request(app).patch(`/api/admin/sites/${site._id}`).set(asContractor(admin)).send(body);
  const nySite = (owner) => createSite(owner, {
    address: '1048 5th Avenue, New York, NY 10028', zip: '10028', city: 'New York',
  });

  it('a new address updates zip, city and the label trade pros see', async () => {
    const admin = await createAdmin();
    const site  = await nySite(await createContractor());

    const res = await adminPatch(admin, site, { address: '99 Beacon St, Boston, MA 02108' });
    expect(res.status).toBe(200);
    expect(res.body.site).toMatchObject({ zip: '02108', city: 'Boston' });

    const saved = await Site.findById(site._id).lean();
    expect(saved).toMatchObject({ address: '99 Beacon St, Boston, MA 02108', zip: '02108', city: 'Boston' });
    expect(siteLocationLabel(saved)).toBe('Boston · 02108');
  });

  it('a new address with no ZIP clears the old one instead of keeping the wrong city', async () => {
    const admin = await createAdmin();
    const site  = await nySite(await createContractor());

    await adminPatch(admin, site, { address: '99 Beacon St, Boston' }).expect(200);

    const saved = await Site.findById(site._id).lean();
    expect(saved.zip).toBe('');
    expect(saved.city).toBe('');
    expect(siteLocationLabel(saved)).not.toMatch(/New York|10028/);
  });

  it('an explicit ZIP + city wins over what the address says', async () => {
    const admin = await createAdmin();
    const site  = await nySite(await createContractor());

    await adminPatch(admin, site, { address: '99 Beacon St, Boston, MA 02108', zip: '02109', city: 'Downtown Boston' }).expect(200);
    expect(await Site.findById(site._id).lean()).toMatchObject({ zip: '02109', city: 'Downtown Boston' });
  });

  it('a ZIP-only edit keeps the street address', async () => {
    const admin = await createAdmin();
    const site  = await nySite(await createContractor());

    await adminPatch(admin, site, { zip: '10029' }).expect(200);
    const saved = await Site.findById(site._id).lean();
    expect(saved.zip).toBe('10029');
    expect(saved.address).toBe('1048 5th Avenue, New York, NY 10028');
  });

  it('rejects an invalid ZIP and changes nothing', async () => {
    const admin = await createAdmin();
    const site  = await nySite(await createContractor());

    const res = await adminPatch(admin, site, { zip: 'abc' });
    expect(res.status).toBe(400);
    expect((await Site.findById(site._id).lean()).zip).toBe('10028');
  });

  it('an edit that does not touch the location leaves it alone', async () => {
    const admin = await createAdmin();
    const site  = await nySite(await createContractor());

    await adminPatch(admin, site, { status: 'on_hold' }).expect(200);
    expect(await Site.findById(site._id).lean()).toMatchObject({ zip: '10028', city: 'New York', status: 'on_hold' });
  });
});
