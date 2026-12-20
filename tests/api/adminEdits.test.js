import { describe, it, expect } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../app.js';
import Site from '../../models/Site.js';
import TradePro from '../../models/TradePro.js';
import { geocodeAddress, geocodeZip } from '../../utils/geocode.js';
import { mergeAdminTrades } from '../../utils/adminSiteTrades.js';
import { createContractor, createTradePro, createSite, createAdmin, asContractor } from '../helpers/factories.js';

/**
 * The admin dashboard's "Edit Site" and "Edit Trade User" forms only show a few
 * fields, but the server used to save what they sent as the whole truth:
 *  - Edit Site sent each trade as { name, assigned } → every other detail of
 *    the trade (date, workers, budget, job hours, rate note, booked pro) was wiped;
 *  - Edit Site always sent the address → a project whose address text has no ZIP
 *    in it lost its ZIP and city on every save;
 *  - Edit Trade User sent an empty hourly rate as "no rate" (and 0 was accepted)
 *    → the pro could no longer be approved for a job.
 */

const patchSite = (admin, site, body) =>
  request(app).patch(`/api/admin/sites/${site._id ?? site}`).set(asContractor(admin)).send(body);
const patchPro = (admin, pro, body) =>
  request(app).patch(`/api/admin/tradepros/${pro._id ?? pro}`).set(asContractor(admin)).send(body);

// ── Edit Site: trade details ──────────────────────────────────────────────────
describe('admin Edit Site keeps the details of each trade', () => {
  const fullTrade = (pro) => ({
    name: 'Painter', assigned: false, tradeProId: pro?._id ?? null,
    budgetType: 'hours', maxAmount: null, totalHours: 8, totalWorkingHrs: 16,
    requiredDate: '2027-01-15', workers_no: 2, rateComment: 'Union rate',
  });
  const details = {
    budgetType: 'hours', totalHours: 8, totalWorkingHrs: 16,
    requiredDate: '2027-01-15', workers_no: 2, rateComment: 'Union rate',
  };

  it('saving a trade as { name, assigned } keeps its date, workers, budget, hours, rate note and booked pro', async () => {
    const admin = await createAdmin();
    const pro   = await createTradePro();
    const site  = await createSite(await createContractor(), { tradesNeeded: [fullTrade(pro)] });

    const res = await patchSite(admin, site, { name: 'Renamed Tower', tradesNeeded: [{ name: 'Painter', assigned: true }] });
    expect(res.status).toBe(200);
    expect(res.body.site.tradesNeeded[0]).toMatchObject({ name: 'Painter', assigned: true, ...details });

    const saved = await Site.findById(site._id).lean();
    expect(saved.name).toBe('Renamed Tower');
    expect(saved.tradesNeeded).toHaveLength(1);
    expect(saved.tradesNeeded[0]).toMatchObject({ name: 'Painter', assigned: true, ...details });
    expect(String(saved.tradesNeeded[0].tradeProId)).toBe(String(pro._id));
  });

  it('an edit that does not send the trades leaves them exactly as they were', async () => {
    const admin = await createAdmin();
    const site  = await createSite(await createContractor(), { tradesNeeded: [fullTrade()] });

    await patchSite(admin, site, { status: 'on_hold' }).expect(200);
    expect((await Site.findById(site._id).lean()).tradesNeeded[0]).toMatchObject({ name: 'Painter', ...details });
  });

  it('a trade added by the admin starts empty; the existing one is untouched', async () => {
    const admin = await createAdmin();
    const site  = await createSite(await createContractor(), { tradesNeeded: [fullTrade()] });

    await patchSite(admin, site, { tradesNeeded: [{ name: 'Painter', assigned: false }, { name: 'Plumber', assigned: false }] }).expect(200);

    const saved = await Site.findById(site._id).lean();
    expect(saved.tradesNeeded.map((t) => t.name)).toEqual(['Painter', 'Plumber']);
    expect(saved.tradesNeeded[0]).toMatchObject(details);
    expect(saved.tradesNeeded[1].totalHours ?? null).toBeNull();
    expect(saved.tradesNeeded[1].workers_no ?? null).toBeNull();
    expect(saved.tradesNeeded[1].requiredDate ?? null).toBeNull();
  });

  it('a trade left out of the list is removed; the others keep their details', async () => {
    const admin = await createAdmin();
    const site  = await createSite(await createContractor(), {
      tradesNeeded: [fullTrade(), { ...fullTrade(), name: 'Plumber', workers_no: 4 }],
    });

    await patchSite(admin, site, { tradesNeeded: [{ name: 'Plumber', assigned: false }] }).expect(200);

    const saved = await Site.findById(site._id).lean();
    expect(saved.tradesNeeded).toHaveLength(1);
    expect(saved.tradesNeeded[0]).toMatchObject({ ...details, name: 'Plumber', workers_no: 4 });
  });

  it('the stored trade is found whatever letter case the name is sent in', async () => {
    const admin = await createAdmin();
    const site  = await createSite(await createContractor(), { tradesNeeded: [fullTrade()] });

    await patchSite(admin, site, { tradesNeeded: [{ name: ' painter ', assigned: false }] }).expect(200);
    expect((await Site.findById(site._id).lean()).tradesNeeded[0]).toMatchObject({ name: 'painter', ...details });
  });

  it('a detail that IS sent is saved', async () => {
    const admin = await createAdmin();
    const site  = await createSite(await createContractor(), { tradesNeeded: [fullTrade()] });

    await patchSite(admin, site, { tradesNeeded: [{ name: 'Painter', assigned: false, workers_no: 5 }] }).expect(200);
    expect((await Site.findById(site._id).lean()).tradesNeeded[0]).toMatchObject({ ...details, workers_no: 5 });
  });

  it('refuses a trades value that is not a list, or a trade with no name — nothing is changed', async () => {
    const admin = await createAdmin();
    const site  = await createSite(await createContractor(), { tradesNeeded: [fullTrade()] });

    for (const bad of ['Painter', { name: 'Painter' }, [{ assigned: true }], [{ name: '   ' }], [null], [['Painter']]]) {
      const res = await patchSite(admin, site, { tradesNeeded: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    expect((await Site.findById(site._id).lean()).tradesNeeded[0]).toMatchObject({ name: 'Painter', ...details });
  });

  it('refuses the same trade twice', async () => {
    const admin = await createAdmin();
    const site  = await createSite(await createContractor(), { tradesNeeded: [fullTrade()] });

    const res = await patchSite(admin, site, { tradesNeeded: [{ name: 'Painter' }, { name: 'painter' }] });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/more than once/i);
    expect((await Site.findById(site._id).lean()).tradesNeeded).toHaveLength(1);
  });

  it('answers 404 for a project that does not exist', async () => {
    const admin = await createAdmin();
    const res = await patchSite(admin, new mongoose.Types.ObjectId(), { name: 'Ghost' });
    expect(res.status).toBe(404);
  });

  it('mergeAdminTrades: plain trade names are accepted too', () => {
    const { trades } = mergeAdminTrades(['Painter', 'Roofer'], [{ name: 'Painter', totalHours: 8, workers_no: 2 }]);
    expect(trades).toEqual([{ name: 'Painter', totalHours: 8, workers_no: 2 }, { name: 'Roofer' }]);
  });
});

// ── Edit Site: ZIP and city ───────────────────────────────────────────────────
describe('admin Edit Site keeps the ZIP and city when the location was not edited', () => {
  // The address text has no ZIP in it — the ZIP and city are stored separately
  const site = (owner) => createSite(owner, { address: '3 Main St', zip: '10001', city: 'New York' });
  const location = async (s) => {
    const { address, zip, city } = await Site.findById(s._id).lean();
    return { address, zip, city };
  };

  it('the form sends the unchanged address with another edit: ZIP and city stay', async () => {
    const admin = await createAdmin();
    const s     = await site(await createContractor());
    geocodeAddress.mockClear(); geocodeZip.mockClear();

    await patchSite(admin, s, { name: 'New Name', status: 'on_hold', address: '3 Main St' }).expect(200);

    expect(await location(s)).toEqual({ address: '3 Main St', zip: '10001', city: 'New York' });
    expect(geocodeAddress).not.toHaveBeenCalled();     // nothing moved, nothing looked up again
    expect(geocodeZip).not.toHaveBeenCalled();
  });

  it('the unchanged address, ZIP and city sent together: nothing changes', async () => {
    const admin = await createAdmin();
    const s     = await site(await createContractor());

    await patchSite(admin, s, { name: 'New Name', address: ' 3 Main St ', zip: '10001', city: 'New York' }).expect(200);
    expect(await location(s)).toEqual({ address: '3 Main St', zip: '10001', city: 'New York' });
  });

  it('fixing a typo in the address, with the ZIP and city sent along, keeps them', async () => {
    const admin = await createAdmin();
    const s     = await site(await createContractor());

    await patchSite(admin, s, { address: '3 Main Street', zip: '10001', city: 'New York' }).expect(200);
    expect(await location(s)).toEqual({ address: '3 Main Street', zip: '10001', city: 'New York' });
  });

  it('a city-only edit keeps the ZIP and the address', async () => {
    const admin = await createAdmin();
    const s     = await site(await createContractor());

    await patchSite(admin, s, { city: 'Manhattan' }).expect(200);
    expect(await location(s)).toEqual({ address: '3 Main St', zip: '10001', city: 'Manhattan' });
  });

  it('a really new address with no ZIP still clears the old ZIP and city', async () => {
    const admin = await createAdmin();
    const s     = await site(await createContractor());

    await patchSite(admin, s, { address: '99 Beacon St, Boston' }).expect(200);
    expect(await location(s)).toEqual({ address: '99 Beacon St, Boston', zip: '', city: '' });
  });

  it('an emptied address is refused', async () => {
    const admin = await createAdmin();
    const s     = await site(await createContractor());

    const res = await patchSite(admin, s, { address: '   ' });
    expect(res.status).toBe(400);
    expect(await location(s)).toEqual({ address: '3 Main St', zip: '10001', city: 'New York' });
  });

  it('the project list gives the dashboard the ZIP and city to show', async () => {
    const admin = await createAdmin();
    const s     = await site(await createContractor());

    const res = await request(app).get('/api/admin/sites').set(asContractor(admin)).expect(200);
    expect(res.body.sites.find((x) => x._id === String(s._id))).toMatchObject({ zip: '10001', city: 'New York' });
  });
});

// ── Edit Trade User: hourly rate ──────────────────────────────────────────────
describe('admin Edit Trade User cannot remove or zero the hourly rate', () => {
  const rateOf = async (pro) => (await TradePro.findById(pro._id).lean()).trades[0].hourlyRate ?? null;

  it('an empty rate is refused and nothing is saved', async () => {
    const admin = await createAdmin();
    const pro   = await createTradePro({ fullName: 'Pat Tradesman', hourlyRate: 50 });

    for (const empty of ['', null]) {
      const res = await patchPro(admin, pro, { fullName: 'Changed', hourlyRate: empty });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('hourly_rate_required');
    }
    const saved = await TradePro.findById(pro._id).lean();
    expect(saved.trades[0].hourlyRate).toBe(50);
    expect(saved.fullName).toBe('Pat Tradesman');
  });

  it('0, a negative number, text and more than $1,000 are refused', async () => {
    const admin = await createAdmin();
    const pro   = await createTradePro({ hourlyRate: 50 });

    for (const bad of [0, '0', -5, 'abc', 1001]) {
      const res = await patchPro(admin, pro, { hourlyRate: bad });
      expect(res.status, String(bad)).toBe(400);
      expect(res.body.code).toBe('hourly_rate_required');
    }
    expect(await rateOf(pro)).toBe(50);
  });

  it('a valid rate is saved as a number', async () => {
    const admin = await createAdmin();
    const pro   = await createTradePro({ hourlyRate: 50 });

    const res = await patchPro(admin, pro, { hourlyRate: '75' });   // whole dollars — the rate is an Int32
    expect(res.status).toBe(200);
    expect(res.body.tradePro.hourlyRate).toBe(75);
    expect(await rateOf(pro)).toBe(75);
  });

  it('an old account with no rate: its other fields can still be edited with the rate left empty', async () => {
    const admin = await createAdmin();
    const pro   = await createTradePro({ hourlyRate: null });

    const res = await patchPro(admin, pro, { fullName: 'New Name', hourlyRate: '' });
    expect(res.status).toBe(200);
    const saved = await TradePro.findById(pro._id).lean();
    expect(saved.fullName).toBe('New Name');
    expect(saved.trades[0].hourlyRate).toBe(0);   // still no rate
  });

  it('an edit that does not send the rate leaves it alone', async () => {
    const admin = await createAdmin();
    const pro   = await createTradePro({ hourlyRate: 50 });

    await patchPro(admin, pro, { fullName: 'New Name' }).expect(200);
    const saved = await TradePro.findById(pro._id).lean();
    expect(saved).toMatchObject({ fullName: 'New Name', trades: [{ name: 'Painter', hourlyRate: 50 }] });
  });

  it('answers 404 for a trade pro that does not exist', async () => {
    const admin = await createAdmin();
    expect((await patchPro(admin, new mongoose.Types.ObjectId(), { hourlyRate: '' })).status).toBe(404);
    expect((await patchPro(admin, new mongoose.Types.ObjectId(), { hourlyRate: 60 })).status).toBe(404);
  });

  it('only an admin can use these routes', async () => {
    const contractor = await createContractor();
    const pro        = await createTradePro({ hourlyRate: 50 });
    const res = await patchPro(contractor, pro, { hourlyRate: 1 });
    expect([401, 403]).toContain(res.status);
    expect(await rateOf(pro)).toBe(50);
  });
});
