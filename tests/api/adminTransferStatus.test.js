import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import WorkHoursOrder from '../../models/WorkHoursOrder.js';
import Receipt from '../../models/Receipt.js';
import { createAdmin, createContractor, createTradePro, asContractor } from '../helpers/factories.js';

// The admin orders list shows where each job's money is: in the trade pro's
// wallet ('paid') or sent to their bank ('payout') — from the trade receipt.

async function order(contractor, trade) {
  return WorkHoursOrder.create({
    contractor_id: contractor._id, trade_id: trade._id, date: '2026-12-06',
    actual_hours: 2, hourly_rate: 20, workers_no: 1, order_sum: 40, fee_sum: 2, payment_sum: 38,
    status: 'approved', paymentStatus: 'paid',
  });
}
let n = 0;
const receipt = (o, type, extra = {}) => Receipt.create({
  receipt_number: `R-${++n}`, receipt_type: type, order_id: o._id, trade_id: o.trade_id, payment_sum: 38, ...extra,
});

describe('GET /api/admin/orders — money transfer status', () => {
  it('in wallet, paid out (with payout id and time), or none when no receipt yet', async () => {
    const admin = await createAdmin();
    const contractor = await createContractor();
    const trade = await createTradePro();
    const inWallet = await order(contractor, trade);
    const paidOut  = await order(contractor, trade);
    const noRcpt   = await order(contractor, trade);
    await receipt(inWallet, 'trade');
    await receipt(paidOut, 'contractor', { money_transfer_status: 'payout', payout_id: 'po_x' });
    await receipt(paidOut, 'trade', { money_transfer_status: 'payout', payout_id: 'po_x', payout_at: new Date('2026-12-06T16:00:00Z') });

    const res = await request(app).get('/api/admin/orders').set(asContractor(admin));
    expect(res.status).toBe(200);
    const byId = new Map(res.body.orders.map((o) => [String(o._id), o]));
    expect(byId.get(String(inWallet._id))).toMatchObject({ money_transfer_status: 'paid', payout_id: null });
    expect(byId.get(String(paidOut._id))).toMatchObject({ money_transfer_status: 'payout', payout_id: 'po_x' });
    expect(byId.get(String(paidOut._id)).payout_at).toBe('2026-12-06T16:00:00.000Z');
    expect(byId.get(String(noRcpt._id)).money_transfer_status).toBeNull();
  });

  it('is admin-only', async () => {
    const contractor = await createContractor();
    expect((await request(app).get('/api/admin/orders').set(asContractor(contractor))).status).toBe(403);
  });
});
