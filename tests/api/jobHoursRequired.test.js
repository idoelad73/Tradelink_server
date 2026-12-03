import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Site from '../../models/Site.js';
import Message from '../../models/Message.js';
import { validJobHours, findTradeWithoutHours } from '../../utils/jobHours.js';
import { createContractor, createTradePro, createSite, asContractor, asTrade } from '../helpers/factories.js';

// The deposit is workers × hourly rate × job hours. A trade added with "No
// budget", or with a "$ amount" budget (which never asked for hours), had no
// hours: bookings were approved with min_deposit = null, the contractor was
// never asked for a deposit, and the trade pro's clock stayed locked ("no
// deposit") — the job could not be logged or paid.
// Fix: job hours are mandatory on every trade and on every direct request.

const DATE = '2099-12-01';

// What the two forms used to send
const skipped    = (over = {}) => ({ name: 'Painter', assigned: false, budgetType: null, maxAmount: null, totalHours: null, workers_no: 1, requiredDate: DATE, ...over });
const amountOnly = (over = {}) => ({ name: 'Painter', assigned: false, budgetType: 'amount', maxAmount: 500, totalHours: null, workers_no: 1, requiredDate: DATE, ...over });
// What they send now
const amountWithHours = (over = {}) => ({ ...amountOnly(), totalHours: 8, ...over });
const hoursBudget     = (over = {}) => ({ name: 'Painter', assigned: false, budgetType: 'hours', maxAmount: null, totalHours: 8, workers_no: 1, requiredDate: DATE, ...over });

const postSite = (contractor, trades) =>
  request(app).post('/api/contractor/sites').set(asContractor(contractor))
    .field('name', 'Hours Tower').field('type', 'commercial')
    .field('address', '5 Main St, New York, NY 10001').field('zip', '10001')
    .field('tradesNeeded', JSON.stringify(trades));
const patchSite = (contractor, site, body) =>
  request(app).patch(`/api/contractor/sites/${site._id}`).set(asContractor(contractor)).send(body);
const pendingDeposits = (contractor) =>
  request(app).get('/api/contractor/pending-deposits').set(asContractor(contractor));

const apply = (pro, site) =>
  request(app).post(`/api/trade/jobs/${site._id}/apply`).set(asTrade(pro)).send({ date: DATE });
const approveApplication = (contractor, id) =>
  request(app).patch(`/api/contractor/applications/${id}/approve`).set(asContractor(contractor)).send({});
const approveOffer = (contractor, id) =>
  request(app).patch(`/api/contractor/messages/${id}/approve-worker-offer`).set(asContractor(contractor)).send({});
const approveAvailability = (contractor, id) =>
  request(app).patch(`/api/contractor/messages/${id}/approve-availability`).set(asContractor(contractor)).send({});

describe('validJobHours / findTradeWithoutHours', () => {
  it('accepts positive numbers, rejects missing / zero / negative / non-numbers', () => {
    for (const ok of [8, '8', 0.5, '12.5']) expect(validJobHours(ok)).toBe(true);
    for (const bad of [null, undefined, '', ' ', 0, '0', -4, 'abc', NaN, Infinity]) expect(validJobHours(bad)).toBe(false);
  });

  it('names the first trade without hours; an old trade that never had hours is let through unchanged', () => {
    expect(findTradeWithoutHours([hoursBudget(), amountOnly({ name: 'Plumber' })])).toBe('Plumber');
    expect(findTradeWithoutHours([hoursBudget()])).toBeNull();
    expect(findTradeWithoutHours([skipped()], [skipped()])).toBeNull();              // unchanged old trade
    expect(findTradeWithoutHours([skipped()], [hoursBudget()])).toBe('Painter');     // hours were removed
    expect(findTradeWithoutHours([skipped({ name: 'PAINTER' })], [skipped()])).toBeNull();   // same trade, other case
  });
});

describe('Add Project — every trade needs job hours', () => {
  it('refuses a trade added with no budget ("Skip")', async () => {
    const contractor = await createContractor();
    const res = await postSite(contractor, [skipped()]);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'job_hours_required', tradeName: 'Painter' });
    expect(res.body.message).toMatch(/hours/i);
    expect(await Site.countDocuments({ contractor: contractor._id })).toBe(0);
  });

  it('refuses a "$ amount" budget that has no hours', async () => {
    const contractor = await createContractor();
    const res = await postSite(contractor, [hoursBudget({ name: 'Plumber' }), amountOnly()]);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'job_hours_required', tradeName: 'Painter' });
    expect(await Site.countDocuments({ contractor: contractor._id })).toBe(0);
  });

  it('refuses hours of 0', async () => {
    const contractor = await createContractor();
    expect((await postSite(contractor, [hoursBudget({ totalHours: 0 })])).status).toBe(400);
  });

  it('saves a "$ amount" budget together with its hours, and an hours budget', async () => {
    const contractor = await createContractor();
    const res = await postSite(contractor, [amountWithHours(), hoursBudget({ name: 'Plumber', totalHours: 6 })]);
    expect(res.status).toBe(201);
    const saved = await Site.findById(res.body.site._id).lean();
    expect(saved.tradesNeeded[0]).toMatchObject({ name: 'Painter', budgetType: 'amount', maxAmount: 500, totalHours: 8 });
    expect(saved.tradesNeeded[1]).toMatchObject({ name: 'Plumber', budgetType: 'hours', totalHours: 6 });
  });
});

describe('Edit Project — hours are required on new and changed trades', () => {
  it('refuses adding a trade without hours — nothing is saved', async () => {
    const contractor = await createContractor();
    const site = await createSite(contractor, { tradesNeeded: [hoursBudget()] });
    const res = await patchSite(contractor, site, { tradesNeeded: [hoursBudget(), amountOnly({ name: 'Plumber' })] });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'job_hours_required', tradeName: 'Plumber' });
    expect((await Site.findById(site._id).lean()).tradesNeeded).toHaveLength(1);
  });

  it('refuses removing the hours of a trade that had them', async () => {
    const contractor = await createContractor();
    const site = await createSite(contractor, { tradesNeeded: [hoursBudget()] });
    const res = await patchSite(contractor, site, { tradesNeeded: [amountOnly()] });
    expect(res.status).toBe(400);
    expect((await Site.findById(site._id).lean()).tradesNeeded[0].totalHours).toBe(8);
  });

  it('an old project whose trade never had hours can still be renamed', async () => {
    const contractor = await createContractor();
    const site = await createSite(contractor, { tradesNeeded: [amountOnly()] });
    const res = await patchSite(contractor, site, { name: 'Renamed Tower', tradesNeeded: [amountOnly()] });
    expect(res.status).toBe(200);
    expect((await Site.findById(site._id).lean()).name).toBe('Renamed Tower');
  });

  it('a rename that does not send the trades at all is not checked', async () => {
    const contractor = await createContractor();
    const site = await createSite(contractor, { tradesNeeded: [amountOnly()] });
    expect((await patchSite(contractor, site, { name: 'Renamed Tower' })).status).toBe(200);
  });

  it('hours can be added to an old trade', async () => {
    const contractor = await createContractor();
    const site = await createSite(contractor, { tradesNeeded: [amountOnly()] });
    expect((await patchSite(contractor, site, { tradesNeeded: [amountWithHours()] })).status).toBe(200);
    expect((await Site.findById(site._id).lean()).tradesNeeded[0]).toMatchObject({ budgetType: 'amount', maxAmount: 500, totalHours: 8 });
  });

  it("refuses another contractor's project", async () => {
    const owner = await createContractor();
    const other = await createContractor();
    const site  = await createSite(owner, { tradesNeeded: [hoursBudget()] });
    expect((await patchSite(other, site, { tradesNeeded: [hoursBudget({ totalHours: 99 })] })).status).toBe(404);
    expect((await Site.findById(site._id).lean()).tradesNeeded[0].totalHours).toBe(8);
  });
});

describe('A "$ amount" budget with hours gets a deposit (the O1 case, end to end)', () => {
  it('apply → approve → deposit = workers × rate × hours, and the contractor is asked for it', async () => {
    const contractor = await createContractor();
    const pro  = await createTradePro();                                   // Painter, $50/h
    const site = (await postSite(contractor, [amountWithHours()]).expect(201)).body.site;

    await apply(pro, site).expect(200);
    const application = await Message.findOne({ tradePro: pro._id, site: site._id, type: 'application' });
    await approveApplication(contractor, application._id).expect(200);

    const approval = await Message.findOne({ tradePro: pro._id, site: site._id, type: 'approval' }).lean();
    expect(approval.min_deposit).toBe(400);                                // 1 × $50 × 8h

    const summary = await request(app).get(`/api/contractor/sites/${site._id}/deposit-summary`).set(asContractor(contractor));
    expect(summary.body.total).toBe(400);

    const pending = await pendingDeposits(contractor);
    expect(pending.body.pending).toHaveLength(1);
    expect(pending.body.pending[0].total).toBe(400);
    expect(pending.body.needsHours).toEqual([]);
  });
});

describe('Approving a booking on an old trade that has no hours', () => {
  it('application: refused with a clear reason — stays pending, no empty deposit; works after hours are added', async () => {
    const contractor = await createContractor();
    const pro  = await createTradePro();
    const site = await createSite(contractor, { tradesNeeded: [amountOnly()] });
    await apply(pro, site).expect(200);
    const application = await Message.findOne({ tradePro: pro._id, site: site._id, type: 'application' });

    const res = await approveApplication(contractor, application._id);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'no_job_hours', siteId: String(site._id), tradeName: 'Painter' });
    expect(res.body.message).toMatch(/hours/i);
    expect((await Message.findById(application._id).lean()).status).toBe('pending');
    expect(await Message.countDocuments({ site: site._id, type: 'approval' })).toBe(0);
    expect((await Site.findById(site._id).lean()).tradesNeeded[0].assigned).toBe(false);

    // The contractor adds the hours in Manage Trade → the approval goes through
    await patchSite(contractor, site, { tradesNeeded: [amountWithHours({ totalHours: 6 })] }).expect(200);
    await approveApplication(contractor, application._id).expect(200);
    expect((await Message.findOne({ site: site._id, type: 'approval' }).lean()).min_deposit).toBe(300);   // 1 × $50 × 6h
  });

  it('worker offer (the pro answered an availability request): refused, then works after hours are added', async () => {
    const contractor = await createContractor();
    const pro  = await createTradePro();
    const site = await createSite(contractor, { tradesNeeded: [skipped({ workers_no: 3 })] });
    const offer = await Message.create({
      tradePro: pro._id, contractor: contractor._id, site: site._id, type: 'worker_offer', status: 'pending',
      senderType: 'trade', tradeName: 'Painter', requestedDate: DATE, workersOffered: 2,
    });

    const res = await approveOffer(contractor, offer._id);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'no_job_hours', siteId: String(site._id), tradeName: 'Painter' });
    expect((await Message.findById(offer._id).lean()).status).toBe('pending');

    await patchSite(contractor, site, { tradesNeeded: [hoursBudget({ workers_no: 3, totalHours: 4 })] }).expect(200);
    const ok = await approveOffer(contractor, offer._id);
    expect(ok.status).toBe(200);
    expect(ok.body.minDeposit).toBe(400);                                  // 2 × $50 × 4h
  });

  it('availability request approved directly by the contractor: refused the same way', async () => {
    const contractor = await createContractor();
    const pro  = await createTradePro();
    const site = await createSite(contractor, { tradesNeeded: [amountOnly()] });
    const ask = await Message.create({
      tradePro: pro._id, contractor: contractor._id, site: site._id, type: 'availability', status: 'pending',
      senderType: 'contractor', tradeName: 'Painter', requestedDate: DATE, workersOffered: 1,
    });

    const res = await approveAvailability(contractor, ask._id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('no_job_hours');
    expect((await Message.findById(ask._id).lean()).status).toBe('pending');
    expect(await Message.countDocuments({ site: site._id, type: 'approval' })).toBe(0);

    await patchSite(contractor, site, { tradesNeeded: [amountWithHours()] }).expect(200);
    await approveAvailability(contractor, ask._id).expect(200);
    expect((await Message.findOne({ site: site._id, type: 'approval' }).lean()).min_deposit).toBe(400);
  });

  it('direct (no project) offer without hours: refused, and told to send a new request', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro();
    const offer = await Message.create({
      tradePro: pro._id, contractor: contractor._id, site: null, type: 'worker_offer', status: 'pending',
      senderType: 'trade', tradeName: 'Painter', requestedDate: DATE, workersOffered: 1, totalHours: null,
    });
    const res = await approveOffer(contractor, offer._id);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'no_job_hours', siteId: null });
    expect(res.body.message).toMatch(/new request/i);
    expect((await Message.findById(offer._id).lean()).status).toBe('pending');
  });
});

describe('Quick Search (direct) request — hours are required', () => {
  const ask = (contractor, pro, body) =>
    request(app).post(`/api/contractor/trade-pros/${pro._id}/ask-availability`).set(asContractor(contractor))
      .send({ date: DATE, siteName: '', tradeName: 'Painter', workersOffered: 1, ...body });

  it('refuses a request with no hours (missing, empty, 0, text) — no message is created', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro();
    for (const totalHours of [undefined, '', 0, '0', 'abc', -2]) {
      const res = await ask(contractor, pro, { totalHours });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('job_hours_required');
    }
    expect(await Message.countDocuments({ contractor: contractor._id })).toBe(0);
  });

  it('accepts a request with hours and stores them', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro();
    await ask(contractor, pro, { totalHours: '4' }).expect(200);
    expect((await Message.findOne({ contractor: contractor._id, type: 'availability' }).lean()).totalHours).toBe(4);
  });

  it('a project request is not asked for hours here — they live on the project trade', async () => {
    const contractor = await createContractor();
    const pro  = await createTradePro();
    const site = await createSite(contractor, { tradesNeeded: [hoursBudget()] });
    await ask(contractor, pro, { siteId: String(site._id) }).expect(200);
  });
});

describe('Bookings already stuck because the trade has no hours', () => {
  async function stuckBooking(trade = amountOnly()) {
    const contractor = await createContractor();
    const pro  = await createTradePro({ fullName: 'Stuck Painter' });
    const site = await createSite(contractor, { name: 'Old Tower', tradesNeeded: [{ ...trade, assigned: true, tradeProId: pro._id }] });
    // Exactly what the old approval left behind: approved, no deposit amount
    const approval = await Message.create({
      tradePro: pro._id, contractor: contractor._id, site: site._id, type: 'approval', status: 'approved',
      senderType: 'contractor', tradeName: 'Painter', requestedDate: DATE, workersOffered: 1, min_deposit: null,
    });
    return { contractor, pro, site, approval };
  }

  it('are listed for the contractor as "needs hours" — not silently skipped', async () => {
    const { contractor, site, approval } = await stuckBooking();
    const res = await pendingDeposits(contractor);
    expect(res.status).toBe(200);
    expect(res.body.pending).toEqual([]);
    expect(res.body.needsHours).toEqual([{
      messageId: String(approval._id), siteId: String(site._id), siteName: 'Old Tower',
      tradeName: 'Painter', tradeProName: 'Stuck Painter',
    }]);
  });

  it('get their deposit as soon as the contractor adds the hours', async () => {
    const { contractor, site, approval } = await stuckBooking(skipped());
    await patchSite(contractor, site, { tradesNeeded: [hoursBudget({ assigned: true, totalHours: 5 })] }).expect(200);

    const res = await pendingDeposits(contractor);
    expect(res.body.needsHours).toEqual([]);
    expect(res.body.pending).toHaveLength(1);
    expect(res.body.pending[0]).toMatchObject({ siteId: String(site._id), total: 250 });   // 1 × $50 × 5h
    expect((await Message.findById(approval._id).lean()).min_deposit).toBe(250);
  });

  it('a booking whose deposit is already held is not listed', async () => {
    const { contractor, approval } = await stuckBooking();
    await Message.updateOne({ _id: approval._id }, { depositStatus: 'held' });
    const res = await pendingDeposits(contractor);
    expect(res.body).toMatchObject({ pending: [], needsHours: [] });
  });

  it("another contractor's stuck booking is not listed", async () => {
    await stuckBooking();
    const other = await createContractor();
    expect((await pendingDeposits(other)).body).toMatchObject({ pending: [], needsHours: [] });
  });
});
