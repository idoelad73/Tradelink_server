import { describe, it, expect } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../../app.js';
import Message from '../../models/Message.js';
import Site from '../../models/Site.js';
import TradePro from '../../models/TradePro.js';
import { createContractor, createTradePro, createSite, asContractor } from '../helpers/factories.js';

// QA finding B17 — a results page kept open, or a saved search run again days
// later, could send a booking request for a trade that had been removed from
// the project meanwhile. The request was saved anyway: no slot, no job hours,
// no limit on workers. The same request with another contractor's project id
// was accepted too.
//
// A project request is now only for one of the contractor's OWN projects and
// for a trade that project still lists.

const DATE = '2099-12-01';
const slot = (name) => ({ name, workers_no: 2, totalHours: 8, budgetType: 'hours', requiredDate: DATE });

const ask = (contractor, pro, body = {}) =>
  request(app).post(`/api/contractor/trade-pros/${pro._id}/ask-availability`).set(asContractor(contractor))
    .send({ date: DATE, siteName: 'Tower', tradeName: 'Painter', ...body });
const requestsTo = (pro) => Message.find({ tradePro: pro._id, type: 'availability' }).lean();
const counter    = async (pro) => (await TradePro.findById(pro._id).lean()).availabilityMessages ?? 0;

async function setup(trades = ['Painter']) {
  const contractor = await createContractor();
  const pro  = await createTradePro();
  const site = await createSite(contractor, { tradesNeeded: trades.map(slot) });
  return { contractor, pro, site };
}

describe('Asking a trade pro for a project day', () => {
  it('a trade the project lists: sent, as before', async () => {
    const { contractor, pro, site } = await setup();

    const res = await ask(contractor, pro, { siteId: String(site._id) });

    expect(res.status).toBe(200);
    expect(await requestsTo(pro)).toHaveLength(1);
  });

  it('the trade name is matched without regard to capitals', async () => {
    const { contractor, pro, site } = await setup();
    expect((await ask(contractor, pro, { siteId: String(site._id), tradeName: 'painter' })).status).toBe(200);
  });

  it('the trade was removed from the project: refused with the reason, nothing is saved', async () => {
    const { contractor, pro, site } = await setup(['Painter', 'Plumber']);
    await Site.updateOne({ _id: site._id }, { $pull: { tradesNeeded: { name: 'Painter' } } });

    const res = await ask(contractor, pro, { siteId: String(site._id) });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('trade_not_on_project');
    expect(res.body.message).toMatch(/no longer lists Painter/);
    expect(await requestsTo(pro)).toHaveLength(0);
    expect(await counter(pro)).toBe(0);
  });

  it('a trade the project never listed: refused', async () => {
    const { contractor, pro, site } = await setup(['Plumber']);

    const res = await ask(contractor, pro, { siteId: String(site._id), tradeName: 'Electrician' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('trade_not_on_project');
    expect(await requestsTo(pro)).toHaveLength(0);
  });

  it('another contractor\'s project: refused as not found', async () => {
    const { pro, site } = await setup();
    const stranger = await createContractor();

    const res = await ask(stranger, pro, { siteId: String(site._id) });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('project_not_found');
    expect(await requestsTo(pro)).toHaveLength(0);
  });

  it('a project that was deleted: refused as not found', async () => {
    const { contractor, pro } = await setup();

    const res = await ask(contractor, pro, { siteId: String(new mongoose.Types.ObjectId()) });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('project_not_found');
    expect(await requestsTo(pro)).toHaveLength(0);
  });

  it('a full slot is still answered with "slots full"', async () => {
    const { contractor, pro, site } = await setup();
    const other = await createTradePro();
    await Message.create({
      tradePro: other._id, contractor: contractor._id, site: site._id, requestedDate: DATE, tradeName: 'Painter',
      workersOffered: 2, status: 'approved', type: 'worker_offer', senderType: 'trade',
    });

    const res = await ask(contractor, pro, { siteId: String(site._id) });

    expect(res.status).toBe(409);
    expect(res.body.slotsFull).toBe(true);
  });
});

describe('A Quick Search request (no project) is not affected', () => {
  it('any trade can be asked, also when the project the search started from does not list it', async () => {
    const { contractor, pro, site } = await setup(['Plumber']);

    const res = await ask(contractor, pro, { tradeName: 'Painter', workersOffered: 2, totalHours: 8, sourceSiteId: String(site._id) });

    expect(res.status).toBe(200);
    const [saved] = await requestsTo(pro);
    expect(saved).toMatchObject({ site: null, tradeName: 'Painter', workersOffered: 2, totalHours: 8 });
    expect(String(saved.sourceSite)).toBe(String(site._id));
  });
});
