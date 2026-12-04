import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Message from '../../models/Message.js';
import { createContractor, createTradePro, createSite, asContractor } from '../helpers/factories.js';

// A project with two or more trades: the deposit popup must also ask for the
// trades approved AFTER the first deposit was placed — and only for them.

async function scenario() {
  const contractor = await createContractor();
  const painter     = await createTradePro({ fullName: 'Paula Painter', professionality: 'Painter', hourlyRate: 50 });
  const electrician = await createTradePro({ fullName: 'Eli Electrician', professionality: 'Electrician', hourlyRate: 60 });
  const site = await createSite(contractor, {
    tradesNeeded: [
      { name: 'Painter',     assigned: true, workers_no: 1, budgetType: 'hours', totalHours: 8 },
      { name: 'Electrician', assigned: true, workers_no: 2, budgetType: 'hours', totalHours: 4 },
    ],
  });
  const booking = (pro, trade, extra = {}) => Message.create({
    tradePro: pro._id, contractor: contractor._id, site: site._id, type: 'approval', status: 'approved',
    senderType: 'contractor', tradeName: trade, requestedDate: '2099-12-10', ...extra,
  });
  return { contractor, painter, electrician, site, booking };
}

const summary = (contractor, site) =>
  request(app).get(`/api/contractor/sites/${site._id}/deposit-summary`).set(asContractor(contractor));

describe('Deposit popup — later trades on the same project', () => {
  it('asks only for the trade added after the first deposit was placed', async () => {
    const { contractor, painter, electrician, site, booking } = await scenario();
    // Painter's deposit is already held
    await booking(painter, 'Painter', { workersOffered: 1, min_deposit: 400, stripeDepositIntentId: 'pi_first', depositStatus: 'held' });
    await Message.create({ tradePro: painter._id, contractor: contractor._id, site: site._id, type: 'payment', status: 'deposited',
      senderType: 'contractor', tradeName: 'Painter', min_deposit: 400, stripeDepositIntentId: 'pi_first', depositStatus: 'held', requestedDate: '2099-12-10' });
    // Electrician approved later — no deposit yet
    await booking(electrician, 'Electrician', { workersOffered: 2, min_deposit: 480 });

    const res = await summary(contractor, site);
    expect(res.status).toBe(200);
    expect(res.body.alreadyPaid).toBeUndefined();
    expect(res.body.rows.map((r) => r.tradeName)).toEqual(['Electrician']);
    expect(res.body.total).toBe(480);
  });

  it('says alreadyPaid once every booking on the project is covered', async () => {
    const { contractor, painter, site, booking } = await scenario();
    await booking(painter, 'Painter', { min_deposit: 400, stripeDepositIntentId: 'pi_first', depositStatus: 'held' });
    const res = await summary(contractor, site);
    expect(res.body).toMatchObject({ rows: [], total: 0, alreadyPaid: true });
  });

  it('both trades approved before paying → one popup for both', async () => {
    const { contractor, painter, electrician, site, booking } = await scenario();
    await booking(painter, 'Painter', { min_deposit: 400 });
    await booking(electrician, 'Electrician', { workersOffered: 2, min_deposit: 480 });
    const res = await summary(contractor, site);
    expect(res.body.total).toBe(880);
    expect(res.body.rows).toHaveLength(2);
  });

  it('the project card marks a trade "deposit held" only when every booking of it is paid', async () => {
    const { contractor, painter, site, booking } = await scenario();
    const second = await createTradePro({ fullName: 'Pam Painter', professionality: 'Painter', hourlyRate: 50 });
    await booking(painter, 'Painter', { min_deposit: 400, stripeDepositIntentId: 'pi_first', depositStatus: 'held' });
    await Message.create({ tradePro: painter._id, contractor: contractor._id, site: site._id, type: 'payment', status: 'deposited',
      senderType: 'contractor', tradeName: 'Painter', min_deposit: 400, stripeDepositIntentId: 'pi_first', depositStatus: 'held', requestedDate: '2099-12-10' });

    let card = (await request(app).get('/api/contractor/sites').set(asContractor(contractor))).body.sites[0];
    expect(card.tradesNeeded.find((t) => t.name === 'Painter').depositHeld).toBe(true);

    // A second painter is approved later, without a deposit
    await booking(second, 'Painter', { min_deposit: 400 });
    card = (await request(app).get('/api/contractor/sites').set(asContractor(contractor))).body.sites[0];
    expect(card.tradesNeeded.find((t) => t.name === 'Painter').depositHeld).toBe(false);
  });
});
