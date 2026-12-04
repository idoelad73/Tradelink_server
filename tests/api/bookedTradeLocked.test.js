import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Message from '../../models/Message.js';
import Site from '../../models/Site.js';
import { createContractor, createTradePro, createSite, asContractor } from '../helpers/factories.js';

// A trade with a booked pro is locked in Manage Trades: its date, hours,
// workers and budget are what the pro agreed to and what the deposit was
// priced on, so it can't be edited or removed. Other trades stay editable.

const painter = { name: 'Painter',     assigned: false, budgetType: 'hours', totalHours: 3, workers_no: 2, requiredDate: '2099-12-04' };
const plumber = { name: 'Plumber',     assigned: false, budgetType: 'hours', totalHours: 4, workers_no: 1, requiredDate: '2099-12-05' };

async function bookedProject() {
  const contractor = await createContractor();
  const pro  = await createTradePro({ professionality: 'Painter', hourlyRate: 20 });
  const site = await createSite(contractor, { tradesNeeded: [painter, plumber] });
  await Message.create({
    tradePro: pro._id, contractor: contractor._id, site: site._id, type: 'worker_offer', status: 'approved',
    senderType: 'trade', tradeName: 'Painter', requestedDate: '2099-12-04', workersOffered: 2, totalHours: 3,
  });
  return { contractor, site };
}
const save = (contractor, site, tradesNeeded) =>
  request(app).patch(`/api/contractor/sites/${site._id}`).set(asContractor(contractor)).send({ tradesNeeded });

describe('Manage Trades — a booked trade is locked', () => {
  it.each([
    ['its hours',   { ...painter, totalHours: 5 }],
    ['its workers', { ...painter, workers_no: 3 }],
    ['its date',    { ...painter, requiredDate: '2099-12-10' }],
  ])('refuses a change to %s', async (_label, edited) => {
    const { contractor, site } = await bookedProject();
    const res = await save(contractor, site, [edited, plumber]);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'trade_booked', tradeName: 'Painter' });
    expect((await Site.findById(site._id).lean()).tradesNeeded[0].totalHours).toBe(3);
  });

  it('refuses removing it', async () => {
    const { contractor, site } = await bookedProject();
    expect((await save(contractor, site, [plumber])).status).toBe(409);
  });

  it('still lets the other trades and the booked one unchanged be saved', async () => {
    const { contractor, site } = await bookedProject();
    const res = await save(contractor, site, [painter, { ...plumber, totalHours: 6 }]);
    expect(res.status).toBe(200);
    expect((await Site.findById(site._id).lean()).tradesNeeded.find((t) => t.name === 'Plumber').totalHours).toBe(6);
  });

  it('a trade with no booking can be edited', async () => {
    const contractor = await createContractor();
    const site = await createSite(contractor, { tradesNeeded: [painter] });
    expect((await save(contractor, site, [{ ...painter, totalHours: 5 }])).status).toBe(200);
  });
});

describe('Manage Trades — a booked trade still missing its job hours', () => {
  it('can get its hours (so the deposit can be priced) but not a new date', async () => {
    const contractor = await createContractor();
    const pro  = await createTradePro({ professionality: 'Painter', hourlyRate: 20 });
    const noHours = { ...painter, budgetType: null, totalHours: null };
    const site = await createSite(contractor, { tradesNeeded: [noHours] });
    await Message.create({ tradePro: pro._id, contractor: contractor._id, site: site._id, type: 'approval', status: 'approved', senderType: 'contractor', tradeName: 'Painter' });

    expect((await save(contractor, site, [{ ...noHours, requiredDate: '2099-12-10', budgetType: 'hours', totalHours: 3 }])).status).toBe(409);
    expect((await save(contractor, site, [{ ...noHours, budgetType: 'hours', totalHours: 3 }])).status).toBe(200);
  });
});
