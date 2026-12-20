import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';
import Message  from '../../models/Message.js';
import {
  createContractor, createTradePro, createSite, createWorkHoursOrder, asContractor, asTrade,
} from '../helpers/factories.js';

/**
 * QA of 2026-12-20 (several trades per trade pro) — Cosmetic findings, server side.
 *
 *  T34  the list shown before a project is deleted named one booked job twice:
 *       "Pat (Painter, Plumber) is booked" AND "Painter slot is filled" — the
 *       second line was added because "(Painter)" was no longer in the first.
 *       Every line also named ALL the pro's trades, not the trade of the job.
 *  T36  the hourly "new jobs for my search?" check counted projects; the Find
 *       a Job page shows one card per job (project + trade).
 *
 * (T33 and T35 are screen texts: client tests.)
 */

const DAY     = '2099-12-04';
const PAINTER = { name: 'Painter', hourlyRate: 80 };
const PLUMBER = { name: 'Plumber', hourlyRate: 50 };
const openItems = async (c, site) => (await request(app).get(`/api/contractor/sites/${site._id}/open-items`).set(asContractor(c))).body.items;
const labels = (items) => items.map((i) => i.label);

describe('T34 — the list before deleting a project', () => {
  async function setup({ booking = {}, slots } = {}) {
    const c    = await createContractor();
    const pro  = await createTradePro({ fullName: 'Pat Two', trades: [PAINTER, PLUMBER] });
    const site = await createSite(c, { tradesNeeded: slots?.(pro) ?? [
      { name: 'Painter', assigned: true, tradeProId: pro._id, requiredDate: DAY },
    ] });
    await TradePro.updateOne({ _id: pro._id }, { $set: { bookings: [
      { siteId: site._id, siteName: site.name, booking_date: DAY, dates: [DAY], status: 'booked', ...booking },
    ] } });
    return { c, pro, site };
  }

  it('a booked job of a pro with two trades is listed once, with the trade of the job', async () => {
    const { c, site } = await setup({ booking: { tradeName: 'Painter' } });
    expect(labels(await openItems(c, site))).toEqual(['Pat Two (Painter) is booked']);
  });

  it('a booking saved without its trade: the slot the pro fills names it — still one line', async () => {
    const { c, site } = await setup();
    expect(labels(await openItems(c, site))).toEqual(['Pat Two (Painter) is booked']);
  });

  it('the trade cannot be told (no slot for this pro): all their trades, and no second line for them', async () => {
    const { c, site } = await setup({ slots: () => [{ name: 'Painter', assigned: true, requiredDate: DAY }] });
    expect(labels(await openItems(c, site))).toEqual(['Pat Two (Painter, Plumber) is booked']);
  });

  it('a filled slot with NO booking is still listed', async () => {
    const { c, site } = await setup({
      booking: { tradeName: 'Painter' },
      slots: (pro) => [
        { name: 'Painter',     assigned: true, tradeProId: pro._id, requiredDate: DAY },
        { name: 'Electrician', assigned: true, requiredDate: DAY },
      ],
    });
    expect(labels(await openItems(c, site))).toEqual(['Pat Two (Painter) is booked', 'Electrician slot is filled']);
  });

  it('two jobs of the same pro on the project: one line each, each with its own trade', async () => {
    const { c, pro, site } = await setup({
      booking: { tradeName: 'Painter' },
      slots: (p) => [
        { name: 'Painter', assigned: true, tradeProId: p._id, requiredDate: DAY },
        { name: 'Plumber', assigned: true, tradeProId: p._id, requiredDate: DAY },
      ],
    });
    await TradePro.updateOne({ _id: pro._id }, { $push: { bookings: { siteId: site._id, siteName: site.name, booking_date: DAY, dates: [DAY], status: 'booked', tradeName: 'Plumber' } } });
    expect(labels(await openItems(c, site)).sort()).toEqual(['Pat Two (Painter) is booked', 'Pat Two (Plumber) is booked']);
  });

  it('approvals and unpaid work name the trade of their job', async () => {
    const { c, pro, site } = await setup({ booking: { tradeName: 'Plumber' }, slots: (p) => [{ name: 'Plumber', assigned: true, tradeProId: p._id, requiredDate: DAY }] });
    await Message.create({ tradePro: pro._id, contractor: c._id, site: site._id, type: 'approval', status: 'approved', senderType: 'contractor', tradeName: 'Plumber', requestedDate: DAY });
    await createWorkHoursOrder({ contractor: c, tradePro: pro, site, date: DAY, hourly_rate: 50, trade_professionality: 'Plumber', paymentStatus: 'pending' });
    const got = labels(await openItems(c, site));
    expect(got).toContain('Pat Two (Plumber) — booking approved');
    expect(got).toContain('Pat Two (Plumber) — approved work not yet paid');
    expect(got.join('|')).not.toMatch(/Painter/);
  });
});

describe('T36 — the hourly check counts jobs, as the Find a Job page does', () => {
  const AT   = { type: 'Point', coordinates: [-74.0, 40.72] };
  const NEAR = { type: 'Point', coordinates: [-74.01, 40.725] };
  const slot = (name) => ({ name, assigned: false, budgetType: 'hours', totalHours: 8, workers_no: 1, requiredDate: DAY });
  const findJobs = (pro, query) => request(app).get('/api/trade/find-jobs').query({ unit: 'mi', distance: 10, ...query }).set(asTrade(pro));

  it('one project that needs two of the pro\'s trades: one project, two jobs — the two cards of the page', async () => {
    const c    = await createContractor();
    const pro  = await createTradePro({ trades: [PAINTER, PLUMBER], location: AT });
    const site = await createSite(c, { location: NEAR, tradesNeeded: [slot('Painter'), slot('Plumber')] });

    const watch = (await findJobs(pro, { watch: 1 })).body;
    expect(watch.ids).toEqual([String(site._id)]);
    expect(watch.jobIds.sort()).toEqual([`${site._id}:Painter`, `${site._id}:Plumber`]);

    const cards = (await findJobs(pro)).body.results;
    expect(cards.map((j) => `${j._id}:${j.tradeName}`).sort()).toEqual(watch.jobIds.sort());
  });

  it('filtered to one trade: only that trade\'s job', async () => {
    const c    = await createContractor();
    const pro  = await createTradePro({ trades: [PAINTER, PLUMBER], location: AT });
    const site = await createSite(c, { location: NEAR, tradesNeeded: [slot('Painter'), slot('Plumber')] });
    expect((await findJobs(pro, { watch: 1, trade: 'Plumber' })).body.jobIds).toEqual([`${site._id}:Plumber`]);
  });

  it('nothing matches: no jobs', async () => {
    const pro = await createTradePro({ trades: [PAINTER], location: AT });
    expect((await findJobs(pro, { watch: 1 })).body).toEqual({ ids: [], jobIds: [], total: 0 });
  });
});
