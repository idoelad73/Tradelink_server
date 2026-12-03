import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Message from '../../models/Message.js';
import { createContractor, createTradePro, createSite, asContractor, asTrade } from '../helpers/factories.js';

// The trade pro's availability request card shows the trade needed, workers,
// hours and the pay at their rate — and, for a quick-search (direct) request,
// the photo of the project it was searched from (only photo + "City · ZIP").

const ask = (contractor, pro, body) =>
  request(app).post(`/api/contractor/trade-pros/${pro._id}/ask-availability`).set(asContractor(contractor))
    .send({ date: '2099-12-04', lang: 'en', tradeName: 'Painter', workersOffered: 2, totalHours: 4, ...body });

const myMessages = async (pro) => (await request(app).get('/api/trade/messages').set(asTrade(pro))).body.messages;

describe('Availability request card details', () => {
  it('direct request: trade, workers, hours, pay — and the source project\'s photo, not its name or address', async () => {
    const contractor = await createContractor();
    const pro  = await createTradePro({ professionality: 'Painter', hourlyRate: 50 });
    const site = await createSite(contractor, {
      name: 'Secret Tower', address: '9 Hidden St, New York, NY 10004', zip: '10004', city: 'New York',
      type: 'commercial', photo: 'https://img.test/tower.jpg',
    });

    expect((await ask(contractor, pro, { sourceSiteId: String(site._id) })).status).toBe(200);

    const [msg] = await myMessages(pro);
    expect(msg).toMatchObject({
      tradeNeeded: 'Painter', workersOffered: 2, hoursPerWorker: 4, estimatedPay: 400,   // 2 × $50 × 4h
      sourceSite: { photo: 'https://img.test/tower.jpg', type: 'commercial', label: 'New York · 10004' },
    });
    expect(msg.site).toBeNull();
    expect(JSON.stringify(msg)).not.toMatch(/Secret Tower|Hidden St/);
  });

  it('ignores a source project that belongs to another contractor', async () => {
    const contractor = await createContractor();
    const stranger   = await createContractor();
    const pro  = await createTradePro({ professionality: 'Painter', hourlyRate: 50 });
    const theirs = await createSite(stranger, { photo: 'https://img.test/theirs.jpg' });

    await ask(contractor, pro, { sourceSiteId: String(theirs._id) });
    expect((await Message.findOne({ tradePro: pro._id }).lean()).sourceSite).toBeNull();
    expect((await myMessages(pro))[0].sourceSite).toBeNull();
  });

  it('still works without a source project, and without a rate shows no pay', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ professionality: 'Painter', hourlyRate: null });
    await ask(contractor, pro, {});
    const [msg] = await myMessages(pro);
    expect(msg).toMatchObject({ tradeNeeded: 'Painter', hoursPerWorker: 4, estimatedPay: null, sourceSite: null });
  });
});
