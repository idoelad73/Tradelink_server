import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';
import Site     from '../../models/Site.js';
import Message, { APPLICATION_INDEX_KEY, OLD_APPLICATION_INDEX_KEY } from '../../models/Message.js';
import { useStripeLedger } from '../helpers/stripeLedger.js';
import {
  createContractor, createTradePro, createSite, createAdmin,
  createWorkHoursOrder, asContractor, asTrade,
} from '../helpers/factories.js';

/**
 * QA of 2026-12-20 (several trades per trade pro) — Medium findings, part 2.
 *
 *  T10  a second trade of the same project could not be applied for
 *  T11  Work Plan showed one row for a pro's two jobs
 *  T12  Remove / Reschedule acted on the project, not on the one job
 *  T13  the old single "trade" field could damage a list of trades
 *  T14  an old order saved without its trade closed the pro's other job too
 *  T15  an old hours request saved without its trade was priced at the main trade
 *
 * (T6–T9: multiTradeFixT6toT9.test.js)
 */

const DAY      = '2099-12-04';
const NEXT_DAY = '2099-12-05';
const PAINTER  = { name: 'Painter',     hourlyRate: 80 };
const SPARKY   = { name: 'Electrician', hourlyRate: 20 };

const twoTrades = (extra = {}) => createTradePro({ trades: [PAINTER, SPARKY], ...extra });

/** A confirmed Quick Search booking for one of the pro's trades. */
const booking = (c, pro, tradeName, extra = {}) => Message.create({
  tradePro: pro._id, contractor: c._id, site: null, type: 'worker_offer', status: 'approved', senderType: 'trade',
  ...(tradeName && { tradeName }), requestedDate: DAY, workersOffered: 1, totalHours: 1, ...extra,
});
const hoursRequest = (c, pro, tradeName, { rate, hours = 1 } = {}) => Message.create({
  tradePro: pro._id, contractor: c._id, site: null, requestedDate: DAY, ...(tradeName && { tradeName }),
  text: JSON.stringify({ actual_hours: hours, workers_no: 1, hourly_rate: rate, order_sum: hours * rate }),
  type: 'payment', status: 'pending', senderType: 'trade',
});
const sendHours = (pro, body) => request(app).post('/api/trade/work-log').set(asTrade(pro))
  .send({ date: DAY, totalSeconds: 3600, workers_no: 1, ...body });
const decide = (c, msg, status = 'approved', body = {}) =>
  request(app).patch(`/api/contractor/payment-approvals/${msg._id ?? msg}`).set(asContractor(c)).send({ status, ...body });
const approvalsList = async (c) => (await request(app).get('/api/contractor/payment-approvals').set(asContractor(c))).body.orders;

// ─────────────────────────────────────────────────────────────────────────────
describe('T10 — a pro can apply for two trades of the same project', () => {
  let c, pro, site;
  const apply = (tradeName) => request(app).post(`/api/trade/jobs/${site._id}/apply`).set(asTrade(pro))
    .send({ date: DAY, workers_no: 1, tradeName, today: '2099-12-01' });
  const applications = () => Message.find({ tradePro: pro._id, type: 'application' }).sort({ createdAt: 1 }).lean();
  const application  = (tradeName, extra = {}) => Message.create({
    tradePro: pro._id, site: site._id, contractor: c._id, type: 'application', status: 'pending', senderType: 'trade',
    requestedDate: DAY, ...(tradeName && { tradeName }), ...extra,
  });
  beforeEach(async () => {
    c    = await createContractor();
    pro  = await twoTrades();
    site = await createSite(c, { tradesNeeded: [
      { name: 'Painter',     budgetType: 'hours', totalHours: 8, requiredDate: DAY },
      { name: 'Electrician', budgetType: 'hours', totalHours: 4, requiredDate: DAY },
    ] });
  });

  it('both applications are saved, each with its trade', async () => {
    expect((await apply('Painter')).status).toBe(200);
    expect((await apply('Electrician')).status).toBe(200);
    expect((await applications()).map((a) => a.tradeName)).toEqual(['Painter', 'Electrician']);
  });

  it('applying again for the same trade does not add a second application', async () => {
    expect((await apply('Painter')).status).toBe(200);
    expect((await apply('Painter')).status).toBe(200);
    expect(await applications()).toHaveLength(1);
  });

  it('an application saved before applications carried their trade is taken over, not doubled', async () => {
    await application(null);
    expect((await apply('Painter')).status).toBe(200);            // the pro's main trade
    expect((await apply('Electrician')).status).toBe(200);
    expect((await applications()).map((a) => a.tradeName)).toEqual(['Painter', 'Electrician']);
  });

  it('…and it is not taken over by the pro\'s second trade', async () => {
    await application(null);
    expect((await apply('Electrician')).status).toBe(200);
    expect((await applications()).map((a) => a.tradeName || null)).toEqual([null, 'Electrician']);
  });

  it('the database allows one application per pro, project AND trade', async () => {
    await Message.init();
    const keys = (await Message.collection.indexes()).filter((i) => i.unique).map((i) => JSON.stringify(i.key));
    expect(keys).toContain(JSON.stringify(APPLICATION_INDEX_KEY));
    expect(keys).not.toContain(JSON.stringify(OLD_APPLICATION_INDEX_KEY));
    await application('Painter');
    await expect(application('Painter')).rejects.toMatchObject({ code: 11000 });
  });

  it('Job Applications: booked there as Painter does not mark the Electrician application "already booked"', async () => {
    await Message.create({ tradePro: pro._id, site: site._id, contractor: c._id, type: 'approval', status: 'approved', senderType: 'contractor', tradeName: 'Painter', requestedDate: DAY });
    await application('Electrician');
    await application('Painter');
    const res = await request(app).get('/api/contractor/applications').set(asContractor(c));
    const row = (trade) => res.body.applications.find((a) => a.tradeName === trade);
    expect(row('Electrician')._alreadyBooked).toBeUndefined();
    expect(row('Painter')._alreadyBooked).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("T11 + T12 — a pro's two jobs on one project are two jobs", () => {
  let c, pro, site;
  const bookedAs = (tradeName, extra = {}) => ({
    siteId: site._id, siteName: site.name, siteAddress: site.address, tradeName,
    booking_date: DAY, dates: [DAY], status: 'booked', ...extra,
  });
  const reload = async () => ({
    pro:  await TradePro.findById(pro._id).lean(),
    site: await Site.findById(site._id).lean(),
  });
  const slot       = (s, name) => s.tradesNeeded.find((t) => t.name === name);
  const workPlan   = () => request(app).get(`/api/contractor/sites/${site._id}/work-plan`).set(asContractor(c));
  const remove     = (body) => request(app).delete('/api/trade/bookings').set(asTrade(pro)).send({ siteId: site._id, ...body });
  const reschedule = (tradeName, newDate = NEXT_DAY) => request(app).post('/api/trade/reschedule').set(asTrade(pro)).send({ siteId: site._id, newDate, tradeName });
  beforeEach(async () => {
    c    = await createContractor();
    pro  = await twoTrades();
    site = await createSite(c, { tradesNeeded: [
      { name: 'Painter',     budgetType: 'hours', totalHours: 8, requiredDate: DAY, assigned: true, tradeProId: pro._id },
      { name: 'Electrician', budgetType: 'hours', totalHours: 4, requiredDate: DAY, assigned: true, tradeProId: pro._id },
    ] });
    await TradePro.updateOne({ _id: pro._id }, { $set: { bookings: [
      bookedAs('Painter',     { totalHours: 8, workers_no: 2 }),
      bookedAs('Electrician', { totalHours: 4, workers_no: 1 }),
    ] } });
  });

  it('T11: Work Plan has one row per job, each with its own hours, workers and rate', async () => {
    const res = await workPlan();
    expect(res.status).toBe(200);
    const rows = [...res.body.rows].sort((a, b) => a.professionality.localeCompare(b.professionality));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ professionality: 'Electrician', tradeProId: String(pro._id), workers_no: 1, totalHours: 4, hourlyRate: 20, budgetTotal: 80 });
    expect(rows[1]).toMatchObject({ professionality: 'Painter',     tradeProId: String(pro._id), workers_no: 2, totalHours: 8, hourlyRate: 80, budgetTotal: 1280 });
  });

  it('T11: a pro with one job still has one row (also a booking saved without its trade)', async () => {
    await TradePro.updateOne({ _id: pro._id }, { $set: { bookings: [{ siteId: site._id, siteName: site.name, booking_date: DAY, dates: [DAY], status: 'booked', totalHours: 8 }] } });
    await Site.updateOne({ _id: site._id }, { $set: { 'tradesNeeded.1.assigned': false, 'tradesNeeded.1.tradeProId': null } });
    const res = await workPlan();
    expect(res.body.rows).toHaveLength(1);
    expect(res.body.rows[0]).toMatchObject({ professionality: 'Painter', hourlyRate: 80 });
  });

  it('T11: a booking saved without its trade is shown as the slot the pro fills — not as their main trade', async () => {
    await TradePro.updateOne({ _id: pro._id }, { $set: { bookings: [{ siteId: site._id, siteName: site.name, booking_date: DAY, dates: [DAY], status: 'booked' }] } });
    await Site.updateOne({ _id: site._id }, { $set: { 'tradesNeeded.0.assigned': false, 'tradesNeeded.0.tradeProId': null } });   // fills Electrician only
    const res = await workPlan();
    expect(res.body.rows).toHaveLength(1);
    expect(res.body.rows[0]).toMatchObject({ professionality: 'Electrician', totalHours: 4, hourlyRate: 20, budgetTotal: 80 });
  });

  it('T12: removing the Electrician job keeps the Painter job and its slot', async () => {
    expect((await remove({ tradeName: 'Electrician' })).status).toBe(200);
    const now = await reload();
    expect(now.pro.bookings.map((b) => b.tradeName)).toEqual(['Painter']);
    expect(slot(now.site, 'Electrician')).toMatchObject({ assigned: false, tradeProId: null });
    expect(slot(now.site, 'Painter').assigned).toBe(true);
    expect(String(slot(now.site, 'Painter').tradeProId)).toBe(String(pro._id));
  });

  it('T12: an older app (no trade named) removes every job of the project, and frees every slot', async () => {
    expect((await remove({})).status).toBe(200);
    const now = await reload();
    expect(now.pro.bookings).toHaveLength(0);
    expect(now.site.tradesNeeded.map((t) => t.assigned)).toEqual([false, false]);
  });

  it("T12: another pro's slot on the project is never freed", async () => {
    const other = await createTradePro({ trades: [SPARKY] });
    await Site.updateOne({ _id: site._id }, { $set: { 'tradesNeeded.1.tradeProId': other._id } });
    expect((await remove({ tradeName: 'Electrician' })).status).toBe(200);
    const now = await reload();
    expect(slot(now.site, 'Electrician').assigned).toBe(true);
    expect(String(slot(now.site, 'Electrician').tradeProId)).toBe(String(other._id));
  });

  it('T12: a reschedule request is saved for the job it was asked for', async () => {
    expect((await reschedule('Electrician')).status).toBe(200);
    const msg = await Message.findOne({ tradePro: pro._id, type: 'reschedule' }).lean();
    expect(msg).toMatchObject({ tradeName: 'Electrician', requestedDate: NEXT_DAY, status: 'pending' });
  });

  it('T12: approving it moves that job only', async () => {
    expect((await reschedule('Electrician')).status).toBe(200);
    const msg = await Message.findOne({ tradePro: pro._id, type: 'reschedule' }).lean();
    const res = await request(app).patch(`/api/contractor/messages/${msg._id}/approve-reschedule`).set(asContractor(c));
    expect(res.status).toBe(200);
    const now = await reload();
    const day = (trade) => now.pro.bookings.find((b) => b.tradeName === trade).dates;
    expect(day('Electrician')).toEqual([NEXT_DAY]);
    expect(day('Painter')).toEqual([DAY]);
    expect(slot(now.site, 'Electrician').requiredDate).toBe(NEXT_DAY);
    expect(slot(now.site, 'Painter').requiredDate).toBe(DAY);
  });

  it('T12: the new day may be one the pro is booked on for their OTHER trade — not for the same trade', async () => {
    const elsewhere = await createSite(c, { name: 'Other project' });
    await TradePro.updateOne({ _id: pro._id }, { $push: { bookings: {
      siteId: elsewhere._id, siteName: elsewhere.name, tradeName: 'Painter', booking_date: NEXT_DAY, dates: [NEXT_DAY], status: 'booked',
    } } });
    expect((await reschedule('Electrician')).status).toBe(200);
    const painter = await reschedule('Painter');
    expect([painter.status, painter.body.notAvailable]).toEqual([409, true]);
  });

  it('T12: a busy day is still refused', async () => {
    await TradePro.updateOne({ _id: pro._id }, { $set: { busyDays: [NEXT_DAY] } });
    expect((await reschedule('Electrician')).status).toBe(409);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T13 — the old single "trade" field cannot damage a list of trades', () => {
  let pro;
  const save      = (body) => request(app).patch('/api/trade/me').set(asTrade(pro)).send(body);
  const tradesNow = async () => (await TradePro.findById(pro._id).lean()).trades.map((t) => [t.name, t.hourlyRate]);
  beforeEach(async () => { pro = await twoTrades(); });

  it('the trade line "Painter, Electrician" sent back by an older app changes nothing', async () => {
    const res = await save({ professionality: 'Painter, Electrician', phone: '5557777' });
    expect(res.status).toBe(200);
    expect(await tradesNow()).toEqual([['Painter', 80], ['Electrician', 20]]);
    expect((await TradePro.findById(pro._id).lean()).phone).toBe('5557777');
  });

  it('the main trade cannot be renamed to a trade already in the list', async () => {
    const res = await save({ professionality: 'electrician' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('trade_duplicate');
    expect(await tradesNow()).toEqual([['Painter', 80], ['Electrician', 20]]);
  });

  it('a real new name still renames the main trade and keeps the rest', async () => {
    expect((await save({ professionality: 'Carpenter' })).status).toBe(200);
    expect(await tradesNow()).toEqual([['Carpenter', 80], ['Electrician', 20]]);
  });

  it("the old rate field changes the main trade's rate only", async () => {
    expect((await save({ hourlyRate: 90 })).status).toBe(200);
    expect(await tradesNow()).toEqual([['Painter', 90], ['Electrician', 20]]);
  });

  it('admin: the same two rules', async () => {
    const admin = await createAdmin();
    const edit  = (body) => request(app).patch(`/api/admin/tradepros/${pro._id}`).set(asContractor(admin)).send(body);
    expect((await edit({ professionality: 'Painter, Electrician', fullName: 'New Name' })).status).toBe(200);
    expect(await tradesNow()).toEqual([['Painter', 80], ['Electrician', 20]]);
    const dupe = await edit({ professionality: 'Electrician' });
    expect([dupe.status, dupe.body.code]).toEqual([400, 'trade_duplicate']);
    expect(await tradesNow()).toEqual([['Painter', 80], ['Electrician', 20]]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('T14 — an old order saved without its trade closes only its own job', () => {
  let c, pro;
  const oldOrder = (rate, who = pro) => createWorkHoursOrder({ contractor: c, tradePro: who, site: null, date: DAY, actual_hours: 1, hourly_rate: rate, order_sum: rate });
  const send     = (tradeName, who = pro) => sendHours(who, { contractorId: c._id, tradeName });
  beforeEach(async () => {
    c   = await createContractor({ stripeCustomerId: 'cus_test', stripeDefaultPaymentMethod: 'pm_saved' });
    pro = await twoTrades();
    await booking(c, pro, 'Painter');
    await booking(c, pro, 'Electrician');
  });

  it('paid at the Electrician rate → the Painter job can still send its hours, the Electrician job cannot', async () => {
    await oldOrder(20);
    expect((await send('Painter')).status).toBe(201);
    const sparky = await send('Electrician');
    expect([sparky.status, sparky.body.code]).toEqual([409, 'hours_already_approved']);
  });

  it('paid at the Painter rate → the other way round', async () => {
    await oldOrder(80);
    expect((await send('Electrician')).status).toBe(201);
    expect((await send('Painter')).body.code).toBe('hours_already_approved');
  });

  it('…and the Painter request can be approved (it is not "already paid")', async () => {
    useStripeLedger();
    await oldOrder(20);
    const painter = await hoursRequest(c, pro, 'Painter', { rate: 80 });
    expect((await approvalsList(c))[0].already_paid).toBe(false);
    expect((await decide(c, painter, 'approved', { expectedSum: 80 })).status).toBe(200);
  });

  it('a rate that fits neither trade → it cannot be told, so both jobs stay closed (never paid twice)', async () => {
    await oldOrder(55);
    expect((await send('Painter')).body.code).toBe('hours_already_approved');
    expect((await send('Electrician')).body.code).toBe('hours_already_approved');
  });

  it('an old hours request waiting without its trade blocks only its own job as well', async () => {
    await hoursRequest(c, pro, null, { rate: 20 });
    expect((await send('Painter')).status).toBe(201);
    expect((await send('Electrician')).body.code).toBe('hours_already_submitted');
  });

  it('a pro with one job that day: the old order closes it, as before', async () => {
    const single = await createTradePro({ trades: [PAINTER] });
    await booking(c, single, 'Painter');
    await oldOrder(80, single);
    expect((await send('Painter', single)).body.code).toBe('hours_already_approved');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("T15 — an old hours request saved without its trade is priced at its own job's trade", () => {
  let c, pro;
  beforeEach(async () => {
    useStripeLedger();
    c   = await createContractor({ stripeCustomerId: 'cus_test', stripeDefaultPaymentMethod: 'pm_saved' });
    pro = await twoTrades();                        // main trade: Painter $80
  });

  it('the only job that day was Electrician → listed and approved as Electrician at $20', async () => {
    await booking(c, pro, 'Electrician');
    const msg = await hoursRequest(c, pro, null, { rate: 20 });
    const [row] = await approvalsList(c);
    expect(row.trade_id.professionality).toBe('Electrician');
    expect(row).toMatchObject({ hourly_rate: 20, order_sum: 20 });

    const res = await decide(c, msg, 'approved', { expectedSum: 20 });
    expect(res.status).toBe(200);
    expect(res.body.order).toMatchObject({ trade_professionality: 'Electrician', hourly_rate: 20, order_sum: 20 });
  });

  it('two jobs that day → the one at the rate the request was sent at', async () => {
    await booking(c, pro, 'Painter');
    await booking(c, pro, 'Electrician');
    await hoursRequest(c, pro, null, { rate: 20 });
    const [row] = await approvalsList(c);
    expect(row.trade_id.professionality).toBe('Electrician');
    expect(row.order_sum).toBe(20);
  });

  it('it cannot be told → the main trade, as before', async () => {
    await booking(c, pro, 'Painter');
    await booking(c, pro, 'Electrician');
    await hoursRequest(c, pro, null, { rate: 55 });
    expect((await approvalsList(c))[0].trade_id.professionality).toBe('Painter');
  });

  it('a request that carries its trade is not touched', async () => {
    await booking(c, pro, 'Electrician');
    await hoursRequest(c, pro, 'Painter', { rate: 80 });
    expect((await approvalsList(c))[0]).toMatchObject({ hourly_rate: 80, order_sum: 80 });
  });
});
