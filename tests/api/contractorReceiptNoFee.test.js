import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Receipt from '../../models/Receipt.js';
import { createContractor, createTradePro, asContractor, asTrade } from '../helpers/factories.js';

// TradeLink's commission is not shown on the contractor's receipt — they see
// what they were charged. The trade pro's copy still shows it.

async function receipts(contractor, trade) {
  const common = {
    contractor_id: contractor._id, trade_id: trade._id, contractor_name: 'Acme', trade_name: 'Pat',
    site_name: 'Tower', date: '2099-01-02', actual_hours: 8, workers_no: 1, hourly_rate: 50,
    order_sum: 400, fee_sum: 40, payment_sum: 360,
  };
  await Receipt.create({ ...common, receipt_number: `C${Date.now()}`, receipt_type: 'contractor' });
  await Receipt.create({ ...common, receipt_number: `T${Date.now()}`, receipt_type: 'trade' });
}

describe('Receipts — commission visibility', () => {
  it('the contractor\'s receipts carry the total charged but no commission or payout split', async () => {
    const contractor = await createContractor();
    const trade = await createTradePro();
    await receipts(contractor, trade);

    const res = await request(app).get('/api/contractor/receipts').set(asContractor(contractor));
    expect(res.status).toBe(200);
    expect(res.body.receipts).toHaveLength(1);
    expect(res.body.receipts[0]).toMatchObject({ order_sum: 400, trade_name: 'Pat' });
    expect(res.body.receipts[0]).not.toHaveProperty('fee_sum');
    expect(res.body.receipts[0]).not.toHaveProperty('payment_sum');
  });

  it('the trade pro\'s receipts carry the payout only — no job total or commission', async () => {
    const contractor = await createContractor();
    const trade = await createTradePro();
    await receipts(contractor, trade);

    const res = await request(app).get('/api/trade/receipts').set(asTrade(trade));
    expect(res.status).toBe(200);
    expect(res.body.receipts[0]).toMatchObject({ payment_sum: 360 });
    expect(res.body.receipts[0]).not.toHaveProperty('fee_sum');
    expect(res.body.receipts[0]).not.toHaveProperty('order_sum');
  });
});
