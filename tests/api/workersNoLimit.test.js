import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Message from '../../models/Message.js';
import { createContractor, createTradePro, createSite, asContractor, asTrade } from '../helpers/factories.js';

/**
 * A trade with no workers number has no limit — that is how asking for
 * availability and the approval steps treat it. The "workers left" check read
 * it as 0 instead, so every search card for such a trade said "Slots Full" and
 * the contractor could not contact anyone.
 *
 * And when hours were rejected and sent again, the list the trade pro works
 * from did not carry the number of workers, so the corrected order was billed
 * for 1 worker; a Quick Search job (no project) could not be sent again at all.
 */

const DATE = '2027-01-15';

// ── Workers left ──────────────────────────────────────────────────────────────
describe('GET /contractor/sites/:id/workers-left', () => {
  const left = (contractor, site, tradeName = 'Painter') =>
    request(app).get(`/api/contractor/sites/${site._id}/workers-left`)
      .query({ tradeName, date: DATE }).set(asContractor(contractor));

  const booked = (contractor, site, pro, workersOffered, extra = {}) => Message.create({
    tradePro: pro._id, site: site._id, contractor: contractor._id, requestedDate: DATE,
    type: 'worker_offer', status: 'approved', senderType: 'trade', tradeName: 'Painter', workersOffered, ...extra,
  });

  it('a trade with no workers number is never "full"', async () => {
    const c    = await createContractor();
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter', budgetType: 'hours', totalHours: 8 }] });

    const res = await left(c, site);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ workersNeeded: null, workersOffered: 0, workersLeft: null, isFull: false });
  });

  it('…also when workers are already booked on it', async () => {
    const c    = await createContractor();
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter', budgetType: 'hours', totalHours: 8, workers_no: null }] });
    await booked(c, site, await createTradePro(), 4);

    const res = await left(c, site);
    expect(res.body).toEqual({ workersNeeded: null, workersOffered: 4, workersLeft: null, isFull: false });
  });

  it('a trade with a workers number still counts down and fills up', async () => {
    const c    = await createContractor();
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter', budgetType: 'hours', totalHours: 8, workers_no: 3 }] });

    expect((await left(c, site)).body).toEqual({ workersNeeded: 3, workersOffered: 0, workersLeft: 3, isFull: false });

    await booked(c, site, await createTradePro(), 2);
    expect((await left(c, site)).body).toEqual({ workersNeeded: 3, workersOffered: 2, workersLeft: 1, isFull: false });

    await booked(c, site, await createTradePro(), 1);
    expect((await left(c, site)).body).toEqual({ workersNeeded: 3, workersOffered: 3, workersLeft: 0, isFull: true });
  });

  it('the trade is found whatever letter case its name is asked in', async () => {
    const c    = await createContractor();
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter', budgetType: 'hours', totalHours: 8, workers_no: 3 }] });

    expect((await left(c, site, 'painter')).body).toMatchObject({ workersNeeded: 3, workersLeft: 3, isFull: false });
  });

  it('still asks for the trade name and the date', async () => {
    const c    = await createContractor();
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter', budgetType: 'hours', totalHours: 8 }] });
    const res  = await request(app).get(`/api/contractor/sites/${site._id}/workers-left`).set(asContractor(c));
    expect(res.status).toBe(400);
  });
});

// ── Sending rejected hours again ──────────────────────────────────────────────
describe('rejected hours can be sent again for the same team', () => {
  const submit   = (pro, body) => request(app).post('/api/trade/work-log').set(asTrade(pro)).send(body);
  const notices  = (pro) => request(app).get('/api/trade/payment-approved').set(asTrade(pro));
  const reject   = (c, id) => request(app).patch(`/api/contractor/payment-approvals/${id}`).set(asContractor(c)).send({ status: 'rejected' });
  const snapshot = (msg) => JSON.parse(msg.text);
  // Hours can only be sent for a confirmed booking (fix T8) — the job is booked first
  const bookJob  = (c, pro, site, workersOffered) => Message.create({
    tradePro: pro._id, site: site?._id ?? null, contractor: c._id, requestedDate: DATE,
    type: 'worker_offer', status: 'approved', senderType: 'trade', workersOffered,
  });

  it('project job: the rejected notice carries the workers, and the new order keeps them', async () => {
    const c    = await createContractor();
    const pro  = await createTradePro({ hourlyRate: 50 });
    const site = await createSite(c, { tradesNeeded: [{ name: 'Painter', budgetType: 'amount', maxAmount: 2000, totalHours: 8, workers_no: 3 }] });

    await bookJob(c, pro, site, 3);
    const first = await submit(pro, { siteId: site._id, date: DATE, totalSeconds: 9 * 3600, workers_no: 3 });
    expect(first.status).toBe(201);
    await reject(c, first.body.workLog._id).expect(200);

    const res = await notices(pro);
    expect(res.status).toBe(200);
    expect(res.body.rejected).toHaveLength(1);
    const row = res.body.rejected[0];
    expect(row).toMatchObject({ _isRejected: true, date: DATE, actual_hours: 9, workers_no: 3, hourly_rate: 50, order_sum: 1350 });

    // What the "Update Order" popup now sends
    const again = await submit(pro, { siteId: row.site_id._id, date: row.date, totalSeconds: 8 * 3600, workers_no: row.workers_no });
    expect(again.status).toBe(201);
    expect(snapshot(again.body.workLog)).toEqual({ actual_hours: 8, hourly_rate: 50, workers_no: 3, order_sum: 1200 });
  });

  it('Quick Search job (no project): it can be sent again through the contractor', async () => {
    const c   = await createContractor();
    const pro = await createTradePro({ hourlyRate: 40 });

    await bookJob(c, pro, null, 2);
    const first = await submit(pro, { contractorId: c._id, date: DATE, totalSeconds: 5 * 3600, workers_no: 2 });
    expect(first.status).toBe(201);
    await reject(c, first.body.workLog._id).expect(200);

    const row = (await notices(pro)).body.rejected[0];
    expect(row.site_id).toBeNull();
    expect(row.contractor_id._id).toBe(String(c._id));
    expect(row.workers_no).toBe(2);

    const again = await submit(pro, { contractorId: row.contractor_id._id, date: row.date, totalSeconds: 4 * 3600, workers_no: row.workers_no });
    expect(again.status).toBe(201);
    expect(snapshot(again.body.workLog)).toEqual({ actual_hours: 4, hourly_rate: 40, workers_no: 2, order_sum: 320 });
    const saved = await Message.findById(again.body.workLog._id).lean();
    expect(saved.site).toBeNull();
    expect(String(saved.contractor)).toBe(String(c._id));
  });

  it('hours waiting for approval show their workers too', async () => {
    const c    = await createContractor();
    const pro  = await createTradePro();
    const site = await createSite(c);

    await bookJob(c, pro, site, 4);
    await submit(pro, { siteId: site._id, date: DATE, totalSeconds: 3600, workers_no: 4 }).expect(201);
    const res = await notices(pro);
    expect(res.body.pending).toHaveLength(1);
    expect(res.body.pending[0]).toMatchObject({ _isPending: true, workers_no: 4, order_sum: 200 });
  });

  it('an old rejected notice with no workers saved counts as 1 worker', async () => {
    const c    = await createContractor();
    const pro  = await createTradePro();
    const site = await createSite(c);
    await Message.create({
      tradePro: pro._id, site: site._id, contractor: c._id, requestedDate: DATE,
      text: JSON.stringify({ actual_hours: 6, hourly_rate: 50, order_sum: 300 }),
      type: 'payment', status: 'rejected', senderType: 'contractor',
    });

    expect((await notices(pro)).body.rejected[0].workers_no).toBe(1);
  });

  it('an order with neither a project nor a contractor is still refused', async () => {
    const pro = await createTradePro();
    const res = await submit(pro, { date: DATE, totalSeconds: 3600, workers_no: 2 });
    expect(res.status).toBe(400);
  });
});
