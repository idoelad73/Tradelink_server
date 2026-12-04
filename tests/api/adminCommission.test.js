import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import WorkHoursOrder from '../../models/WorkHoursOrder.js';
import { createAdmin, createContractor, createTradePro, asContractor } from '../helpers/factories.js';

// Admin dashboard "Commission collected": sum of fee_sum on approved work orders,
// filtered by the New York day the work was approved (the order's createdAt).

async function order({ contractor, trade, fee, sum, status = 'approved', paymentStatus = 'paid', approvedAt, ...extra }) {
  const o = await WorkHoursOrder.create({
    contractor_id: contractor._id, trade_id: trade._id, date: '2026-11-01',
    actual_hours: 1, hourly_rate: sum, workers_no: 1,
    order_sum: sum, fee_sum: fee, payment_sum: sum - fee, status, paymentStatus, ...extra,
  });
  // createdAt can't be set through create() — timestamps overwrite it
  await WorkHoursOrder.collection.updateOne({ _id: o._id }, { $set: { createdAt: new Date(approvedAt) } });
  return o;
}

const get = (user, q = '') => request(app).get(`/api/admin/commission${q}`).set(asContractor(user));

describe('GET /api/admin/commission', () => {
  it('sums commission and approved work by month; money totals count only money that moved', async () => {
    const admin = await createAdmin();
    const contractor = await createContractor();
    const trade = await createTradePro();
    await order({ contractor, trade, fee: 1,  sum: 20,  approvedAt: '2026-11-10T15:00:00Z' });
    await order({ contractor, trade, fee: 40, sum: 400, approvedAt: '2026-12-02T15:00:00Z', paymentStatus: 'failed' });
    await order({ contractor, trade, fee: 99, sum: 990, approvedAt: '2026-12-02T15:00:00Z', status: 'rejected' }); // ignored

    const res = await get(admin);
    expect(res.status).toBe(200);
    // N19 — the $400 job's payout failed and nothing was collected for it. It
    // used to be counted anyway: "Contractors paid $420", "Sent to trade pros $379".
    expect(res.body).toMatchObject({ commission: 41, approvedTotal: 420, jobTotal: 20, paidToPros: 19, jobs: 2, onHold: 40 });
    expect(res.body.byMonth).toEqual([
      { month: '2026-11', commission: 1,  jobs: 1 },
      { month: '2026-12', commission: 40, jobs: 1 },
    ]);
  });

  it('N19 — "Sent to trade pros" is what really reached their wallets', async () => {
    const admin = await createAdmin();
    const contractor = await createContractor();
    const trade = await createTradePro();
    const at = '2026-12-02T15:00:00Z';
    // paid in full
    await order({ contractor, trade, fee: 40, sum: 400, approvedAt: at, transferred_sum: 360, stripePaymentIntentId: 'pi_a' });
    // contractor paid (deposit + extra payment), only the deposit part reached the pro
    await order({ contractor, trade, fee: 40, sum: 400, approvedAt: at, paymentStatus: 'failed', transferred_sum: 100, stripePaymentIntentId: 'pi_b', stripeOveragePaymentIntentId: 'pi_c' });
    // contractor paid, the pro has no wallet yet: nothing sent
    await order({ contractor, trade, fee: 40, sum: 400, approvedAt: at, paymentStatus: 'failed', transferred_sum: 0, stripeOveragePaymentIntentId: 'pi_d' });
    // older record: no amount recorded, but a transfer id → it was paid in full
    await order({ contractor, trade, fee: 40, sum: 400, approvedAt: at, paymentStatus: 'pending', stripeTransferId: 'tr_old' });
    // nothing collected, nothing sent
    await order({ contractor, trade, fee: 40, sum: 400, approvedAt: at, paymentStatus: 'failed' });

    const res = await get(admin);

    expect(res.body).toMatchObject({
      jobs: 5, approvedTotal: 2000,
      jobTotal:   1600,             // the four jobs with a payment (or a transfer) on record
      paidToPros: 360 + 100 + 360,  // not 5 × $360
    });
  });

  it('N19 — a recorded amount never counts for more than the payout', async () => {
    const admin = await createAdmin();
    const contractor = await createContractor();
    const trade = await createTradePro();
    await order({ contractor, trade, fee: 40, sum: 400, approvedAt: '2026-12-02T15:00:00Z', transferred_sum: 999 });
    expect((await get(admin)).body.paidToPros).toBe(360);
  });

  it('filters by New York approval day, inclusive', async () => {
    const admin = await createAdmin();
    const contractor = await createContractor();
    const trade = await createTradePro();
    // 02:00 UTC on Dec 1 is still Nov 30 in New York
    await order({ contractor, trade, fee: 5, sum: 50, approvedAt: '2026-12-01T02:00:00Z' });
    await order({ contractor, trade, fee: 7, sum: 70, approvedAt: '2026-12-01T15:00:00Z' });

    expect((await get(admin, '?from=2026-12-01&to=2026-12-01')).body.commission).toBe(7);
    expect((await get(admin, '?from=2026-11-30&to=2026-11-30')).body.commission).toBe(5);
    expect((await get(admin, '?to=2026-12-31')).body.commission).toBe(12);
  });

  it('rejects badly formatted dates', async () => {
    const admin = await createAdmin();
    expect((await get(admin, '?from=12/01/2026')).status).toBe(400);
  });

  it('is for admins only', async () => {
    const contractor = await createContractor();
    expect([401, 403]).toContain((await get(contractor)).status);
    expect((await request(app).get('/api/admin/commission')).status).toBe(401);
  });

  it('returns zeros when nothing was approved yet', async () => {
    const admin = await createAdmin();
    const res = await get(admin);
    expect(res.body).toMatchObject({ commission: 0, jobs: 0, byMonth: [] });
  });
});
