import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Site from '../../models/Site.js';
import Message from '../../models/Message.js';
import {
  createContractor, createTradePro, createDepositMessage, createWorkHoursOrder,
  asContractor, asTrade,
} from '../helpers/factories.js';

/**
 * A project's real name and street address are private until the CONTRACTOR
 * confirms the trade pro on it. Applying, being asked "are you available?", or
 * submitting hours yourself must not reveal them — applying is free, so
 * anything shown at that stage is visible to every trade pro.
 */

const NAME   = 'Smith Family Residence';
const STREET = '1048 5th Avenue';
const LABEL  = 'New York · 10028';

const privateSite = (contractor, tradesNeeded = [{ name: 'Painter', assigned: false, workers_no: 2, budgetType: 'hours', totalHours: 8 }]) =>
  Site.create({
    contractor: contractor._id, type: 'residential', name: NAME,
    address: `${STREET}, New York, NY 10028`, zip: '10028', city: 'New York', tradesNeeded,
  });

const leaks = (body) => {
  const s = JSON.stringify(body ?? {});
  return s.includes(NAME) || s.includes(STREET);
};

const apply = (tp, site) =>
  request(app).post(`/api/trade/jobs/${site._id}/apply`).set(asTrade(tp)).send({ date: '2099-12-01' });
const me       = (tp) => request(app).get('/api/trade/me').set(asTrade(tp));
const schedule = (tp) => request(app).get('/api/trade/schedule-bookings').set(asTrade(tp));
const messages = (tp) => request(app).get('/api/trade/messages').set(asTrade(tp));

async function setup(tradesNeeded) {
  const c  = await createContractor();
  const tp = await createTradePro();                      // a Painter
  const site = await privateSite(c, tradesNeeded);
  return { c, tp, site };
}

describe('applying does not reveal the project', () => {
  it('the apply response, bookings and schedule show only "City · ZIP"', async () => {
    const { tp, site } = await setup();

    const res = await apply(tp, site).expect(200);
    expect(res.body.siteName).toBe(LABEL);
    expect(leaks(res.body)).toBe(false);

    const mine = await me(tp).expect(200);
    expect(mine.body.trade.bookings).toHaveLength(1);
    expect(mine.body.trade.bookings[0]).toMatchObject({ siteName: LABEL, siteAddress: '', status: 'order' });
    expect(leaks(mine.body)).toBe(false);

    const sched = await schedule(tp).expect(200);
    expect(sched.body.bookings[0]).toMatchObject({ siteName: LABEL, siteAddress: '', status: 'pending' });
    expect(leaks(sched.body)).toBe(false);
  });

  it('PATCH /trade/me (which returns the bookings too) is masked the same way', async () => {
    const { tp, site } = await setup();
    await apply(tp, site).expect(200);

    const res = await request(app).patch('/api/trade/me').set(asTrade(tp)).send({ phone: '5550999' }).expect(200);
    expect(res.body.trade.phone).toBe('5550999');
    expect(res.body.trade.bookings[0].siteName).toBe(LABEL);
    expect(leaks(res.body)).toBe(false);
  });

  it('the "slot already filled" refusal does not name the project either', async () => {
    const { tp, site } = await setup([{ name: 'Painter', assigned: true }]);

    const res = await apply(tp, site);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ assigned: true, siteName: LABEL });
    expect(leaks(res.body)).toBe(false);
  });

  // (QA 2026-12-21, R12: such a request is refused now — it used to be sent, echoing no name)
  it('a reschedule request for a project you are not on is refused and echoes no name', async () => {
    const { tp, site } = await setup();
    const res = await request(app).post('/api/trade/reschedule').set(asTrade(tp))
      .send({ siteId: String(site._id), newDate: '2026-12-09' }).expect(409);
    expect(res.body.code).toBe('not_booked');
    expect(leaks(res.body)).toBe(false);
  });

  it('submitting hours yourself does not unlock it', async () => {
    const { tp, site } = await setup();
    await apply(tp, site).expect(200);
    await request(app).post('/api/trade/work-log').set(asTrade(tp))
      .send({ siteId: String(site._id), date: '2026-12-01', totalSeconds: 3600 });

    expect(leaks((await me(tp)).body)).toBe(false);
    expect(leaks((await schedule(tp)).body)).toBe(false);
  });
});

describe('once the contractor confirms, the real name and address appear', () => {
  it('accepting the application reveals them in bookings and schedule', async () => {
    const { c, tp, site } = await setup();
    await apply(tp, site).expect(200);
    const application = await Message.findOne({ tradePro: tp._id, site: site._id, type: 'application' });

    await request(app).patch(`/api/contractor/applications/${application._id}/approve`)
      .set(asContractor(c)).send({ scheduledDate: '2026-12-01' }).expect(200);

    const mine = await me(tp).expect(200);
    expect(mine.body.trade.bookings[0].siteName).toBe(NAME);
    expect(mine.body.trade.bookings[0].siteAddress).toContain(STREET);

    const sched = await schedule(tp).expect(200);
    expect(sched.body.bookings[0]).toMatchObject({ siteName: NAME, status: 'booked' });
    expect(sched.body.bookings[0].siteAddress).toContain(STREET);

    const resched = await request(app).post('/api/trade/reschedule').set(asTrade(tp))
      .send({ siteId: String(site._id), newDate: '2026-12-15' }).expect(200);
    expect(resched.body.siteName).toBe(NAME);
  });

  it('a deposit the contractor recorded for the trade pro counts as confirmed', async () => {
    const { c, tp, site } = await setup();
    await apply(tp, site).expect(200);
    await createDepositMessage({ contractor: c, tradePro: tp, site });

    expect((await me(tp)).body.trade.bookings[0].siteName).toBe(NAME);
  });

  it('so does an existing work order', async () => {
    const { c, tp, site } = await setup();
    await apply(tp, site).expect(200);
    await createWorkHoursOrder({ contractor: c, tradePro: tp, site });

    expect((await me(tp)).body.trade.bookings[0].siteName).toBe(NAME);
  });

  it("another trade pro's confirmation does not unlock it for you", async () => {
    const { c, tp, site } = await setup();
    const other = await createTradePro();
    await apply(tp, site).expect(200);
    await Message.create({ tradePro: other._id, site: site._id, contractor: c._id, type: 'approval', status: 'approved', senderType: 'contractor' });

    expect(leaks((await me(tp)).body)).toBe(false);
  });
});

describe('availability requests (contractor → trade pro, before booking)', () => {
  const TRADES = [
    { name: 'Painter', assigned: false, workers_no: 2, budgetType: 'hours', totalHours: 16, rateComment: 'painter note' },
    { name: 'Plumber', assigned: true,  workers_no: 1, budgetType: 'amount', maxAmount: 4000, rateComment: 'plumber budget is tight' },
  ];
  const ask = (c, tp, site, extra = {}) => Message.create({
    tradePro: tp._id, site: site._id, contractor: c._id, type: 'availability', status: 'pending',
    senderType: 'contractor', tradeName: 'Painter', requestedDate: '2026-12-02', ...extra,
  });

  it('hides the name and address, and other trades\' budgets and notes', async () => {
    const { c, tp, site } = await setup(TRADES);
    await ask(c, tp, site);

    const res = await messages(tp).expect(200);
    const s = res.body.messages[0].site;

    expect(s.name).toBe(LABEL);
    expect(s.address).toBe('');
    expect(leaks(res.body)).toBe(false);

    const plumber = s.tradesNeeded.find((t) => t.name === 'Plumber');
    expect(plumber).toEqual({ name: 'Plumber', assigned: true });                 // nothing else
    expect(JSON.stringify(res.body)).not.toContain('plumber budget is tight');
    expect(JSON.stringify(res.body)).not.toContain('4000');
  });

  it('keeps the trade pro\'s own slot details the approve dialog needs', async () => {
    const { c, tp, site } = await setup(TRADES);
    await ask(c, tp, site);

    const own = (await messages(tp)).body.messages[0].site.tradesNeeded.find((t) => t.name === 'Painter');
    expect(own).toMatchObject({ workers_no: 2, budgetType: 'hours', totalHours: 16, rateComment: 'painter note' });
    expect(own).not.toHaveProperty('tradeProId');
  });

  it('stays hidden after the trade pro says yes — the contractor has not confirmed yet', async () => {
    const { c, tp, site } = await setup(TRADES);
    const msg = await ask(c, tp, site);

    await request(app).patch(`/api/trade/messages/${msg._id}/approve`).set(asTrade(tp)).send({ workersOffered: 1 }).expect(200);

    expect(leaks((await messages(tp)).body)).toBe(false);
    expect(leaks((await me(tp)).body)).toBe(false);
    expect(leaks((await schedule(tp)).body)).toBe(false);
  });

  it('is revealed once the contractor sends the approval — other trades stay reduced', async () => {
    const { c, tp, site } = await setup(TRADES);
    await ask(c, tp, site);
    await Message.create({
      tradePro: tp._id, site: site._id, contractor: c._id, type: 'approval', status: 'approved',
      senderType: 'contractor', tradeName: 'Painter', requestedDate: '2026-12-02',
    });

    const res = await messages(tp).expect(200);
    for (const m of res.body.messages) {
      expect(m.site.name).toBe(NAME);
      expect(m.site.address).toContain(STREET);
      expect(m.site.tradesNeeded.find((t) => t.name === 'Plumber')).toEqual({ name: 'Plumber', assigned: true });
    }
  });

  it('direct requests with no project are passed through untouched', async () => {
    const c  = await createContractor();
    const tp = await createTradePro();
    await Message.create({
      tradePro: tp._id, site: null, contractor: c._id, type: 'availability', status: 'pending',
      senderType: 'contractor', requestedDate: '2026-12-02', totalHours: 8,
    });

    const res = await messages(tp).expect(200);
    expect(res.body.messages).toHaveLength(1);
    expect(res.body.messages[0].site).toBeNull();
  });
});
