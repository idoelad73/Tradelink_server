import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';
import Message from '../../models/Message.js';
import WorkHoursOrder from '../../models/WorkHoursOrder.js';
import {
  proTrades, rateFor, bookedTradeName, parseTradeList,
  NOT_ON_TRADE_LIST, OLD_FIELDS_TO_LIST, ON_TRADE_LIST, REMOVE_OLD_FIELDS,
} from '../../utils/tradeList.js';
import {
  createContractor, createTradePro, createSite, createAdmin,
  createDepositMessage, createPendingPaymentMessage, asContractor, asTrade,
} from '../helpers/factories.js';

// A trade pro can offer several trades, each with its own hourly rate:
//   TradePro.trades = [{ name: 'Painter', hourlyRate: 40 }, { name: 'Plumber', hourlyRate: 70 }]
// Everything priced for a booking uses the rate of THAT booking's trade.

const PAINTER_40 = { name: 'Painter', hourlyRate: 40 };
const PLUMBER_70 = { name: 'Plumber', hourlyRate: 70 };
const HERE  = { type: 'Point', coordinates: [-73.99, 40.74] };
const DAY   = '2099-12-04';
const slot  = (name, extra = {}) => ({ name, assigned: false, budgetType: 'hours', totalHours: 5, workers_no: 1, requiredDate: DAY, ...extra });
const twoTradePro = (extra = {}) => createTradePro({ trades: [PAINTER_40, PLUMBER_70], location: HERE, ...extra });

const register = (fields) => {
  const email = `t${Date.now()}${Math.random().toString(36).slice(2)}@test.local`;
  let req = request(app).post('/api/auth/register/trade')
    .field('fullName', 'Multi Trade').field('email', email).field('password', 'Abcdefg!')
    .field('phone', '5550200').field('zip', '10001')
    .field('employmentType', 'self_employed').field('termsVersion', '2026-10-18');
  for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
  return req.then((res) => ({ res, email }));
};

describe('helpers', () => {
  it('the rate for each trade; the main trade is the first', () => {
    const pro = { trades: [PAINTER_40, PLUMBER_70] };
    expect(rateFor(pro, 'Plumber')).toBe(70);
    expect(rateFor(pro, 'plumber')).toBe(70);          // case doesn't matter
    expect(rateFor(pro, 'Painter')).toBe(40);
    expect(rateFor(pro)).toBe(40);                     // no trade given → the main trade
    expect(rateFor(pro, 'Roofer')).toBeNull();         // a trade they don't offer
    expect(bookedTradeName(pro, 'plumber')).toBe('Plumber');
    expect(bookedTradeName(pro, '')).toBe('Painter');
  });

  it('an account not moved to the list yet is read as a one-trade list', () => {
    const old = { professionality: 'Roofer', hourlyRate: 55 };
    expect(proTrades(old)).toEqual([{ name: 'Roofer', hourlyRate: 55 }]);
    expect(rateFor(old, 'Roofer')).toBe(55);
  });

  it('parseTradeList: at least one, no duplicates, valid names and $1–$1,000 whole-dollar rates', () => {
    expect(parseTradeList(JSON.stringify([PAINTER_40, PLUMBER_70])).trades).toEqual([PAINTER_40, PLUMBER_70]);
    expect(parseTradeList([{ name: ' Painter ', hourlyRate: '40' }]).trades).toEqual([PAINTER_40]);
    expect(parseTradeList([]).error.code).toBe('trades_required');
    expect(parseTradeList([PAINTER_40, { name: 'painter', hourlyRate: 50 }]).error.code).toBe('trade_duplicate');
    expect(parseTradeList([{ name: '.*', hourlyRate: 40 }]).error.code).toBe('trade_name_invalid');
    expect(parseTradeList([{ name: 'Plumber', hourlyRate: '' }]).error.code).toBe('hourly_rate_required');
    expect(parseTradeList([{ name: 'Plumber', hourlyRate: 40.5 }]).error.code).toBe('hourly_rate_out_of_range');
    expect(parseTradeList('not json').error.code).toBe('trades_invalid');
  });
});

describe('Sign-up and Trade Info — the list of trades', () => {
  it('sign-up stores every trade with its rate', async () => {
    const { res, email } = await register({ trades: JSON.stringify([PAINTER_40, PLUMBER_70]) });
    expect(res.status).toBe(201);
    const saved = await TradePro.findOne({ email }).lean();
    expect(saved.trades).toEqual([PAINTER_40, PLUMBER_70]);
    expect(saved.professionality).toBeUndefined();
    expect(saved.hourlyRate).toBeUndefined();
  });

  it('sign-up refuses an empty list or a trade without a rate — nothing is saved', async () => {
    for (const trades of [[], [{ name: 'Plumber', hourlyRate: '' }]]) {
      const { res, email } = await register({ trades: JSON.stringify(trades) });
      expect(res.status).toBe(400);
      expect(await TradePro.findOne({ email })).toBeNull();
    }
  });

  it('Trade Info replaces the list; /me returns it', async () => {
    const pro = await createTradePro({ trades: [PAINTER_40] });
    await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ trades: [PAINTER_40, PLUMBER_70] }).expect(200);
    expect((await TradePro.findById(pro._id).lean()).trades).toEqual([PAINTER_40, PLUMBER_70]);

    const me = await request(app).get('/api/trade/me').set(asTrade(pro));
    expect(me.body.trade.trades).toEqual([PAINTER_40, PLUMBER_70]);
    expect(me.body.trade.professionality).toBe('Painter, Plumber');   // one line for display
  });

  it('Trade Info refuses an empty list and keeps the old one', async () => {
    const pro = await createTradePro({ trades: [PAINTER_40] });
    expect((await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ trades: [] })).status).toBe(400);
    expect((await TradePro.findById(pro._id).lean()).trades).toEqual([PAINTER_40]);
  });

  it('the admin can edit the list', async () => {
    const admin = await createAdmin();
    const pro = await createTradePro({ trades: [PAINTER_40] });
    const res = await request(app).patch(`/api/admin/tradepros/${pro._id}`).set(asContractor(admin)).send({ trades: [PLUMBER_70, PAINTER_40] });
    expect(res.status).toBe(200);
    expect(res.body.tradePro.trades).toEqual([PLUMBER_70, PAINTER_40]);
  });
});

describe('Contractor search — by any of the pro\'s trades, at that trade\'s rate', () => {
  const search = (c, site, trade, extra = {}) =>
    request(app).get(`/api/contractor/sites/${site._id}/find-trades`).query({ trade, unit: 'mi', distance: 25, ...extra }).set(asContractor(c));

  it('a pro who offers Painter and Plumber is found for both, showing the rate of the searched trade', async () => {
    const c = await createContractor();
    const site = await createSite(c, { location: HERE, tradesNeeded: [slot('Plumber')] });
    const pro = await twoTradePro();

    const plumbing = await search(c, site, 'Plumber');
    expect(plumbing.body.results.map((p) => String(p._id))).toEqual([String(pro._id)]);
    expect(plumbing.body.results[0]).toMatchObject({ professionality: 'Plumber', hourlyRate: 70, trades: [PAINTER_40, PLUMBER_70] });

    const painting = await search(c, site, 'Painter');
    expect(painting.body.results[0]).toMatchObject({ professionality: 'Painter', hourlyRate: 40 });
  });

  it('the rate filter uses the searched trade\'s rate', async () => {
    const c = await createContractor();
    const site = await createSite(c, { location: HERE, tradesNeeded: [slot('Plumber')] });
    await twoTradePro();
    expect((await search(c, site, 'Plumber', { maxRate: 50 })).body.results).toHaveLength(0);   // $70 for plumbing
    expect((await search(c, site, 'Painter', { maxRate: 50 })).body.results).toHaveLength(1);   // $40 for painting
  });

  it('an account not moved to the list yet is still found', async () => {
    const c = await createContractor();
    const site = await createSite(c, { location: HERE, tradesNeeded: [slot('Roofer')] });
    const old = await createTradePro({ legacy: true, professionality: 'Roofer', hourlyRate: 55, location: HERE });
    const res = await search(c, site, 'Roofer');
    expect(res.body.results.map((p) => String(p._id))).toEqual([String(old._id)]);
    expect(res.body.results[0].hourlyRate).toBe(55);
  });
});

describe('Find a Job — jobs for every trade the pro offers', () => {
  const findJobs = (pro, q = {}) => request(app).get('/api/trade/find-jobs').query({ unit: 'mi', distance: 25, ...q }).set(asTrade(pro));

  it('lists the jobs of both trades, each with the pro\'s rate for it', async () => {
    const c = await createContractor();
    await createSite(c, { name: 'Paint job', location: HERE, tradesNeeded: [slot('Painter')] });
    await createSite(c, { name: 'Pipe job',  location: HERE, tradesNeeded: [slot('Plumber')] });
    await createSite(c, { name: 'Roof job',  location: HERE, tradesNeeded: [slot('Roofer')] });
    const pro = await twoTradePro();

    const res = await findJobs(pro);
    expect(res.status).toBe(200);
    const jobs = res.body.results.map((j) => [j.tradeName, j.hourlyRate]).sort();
    expect(jobs).toEqual([['Painter', 40], ['Plumber', 70]]);
    expect(res.body.trades).toEqual([PAINTER_40, PLUMBER_70]);
  });

  it('a project that needs both trades gives two jobs; ?trade= narrows to one', async () => {
    const c = await createContractor();
    await createSite(c, { location: HERE, tradesNeeded: [slot('Painter'), slot('Plumber')] });
    const pro = await twoTradePro();
    expect((await findJobs(pro)).body.results.map((j) => j.tradeName).sort()).toEqual(['Painter', 'Plumber']);
    expect((await findJobs(pro, { trade: 'Plumber' })).body.results.map((j) => j.tradeName)).toEqual(['Plumber']);
  });

  it('applying for the Plumber job → the booking is priced at the Plumber rate', async () => {
    const c = await createContractor();
    const site = await createSite(c, { location: HERE, tradesNeeded: [slot('Painter'), slot('Plumber')] });
    const pro = await twoTradePro();

    await request(app).post(`/api/trade/jobs/${site._id}/apply`).set(asTrade(pro))
      .send({ date: DAY, workers_no: 1, tradeName: 'Plumber' }).expect(200);
    const app_ = await Message.findOne({ tradePro: pro._id, type: 'application' }).lean();
    expect(app_.tradeName).toBe('Plumber');

    await request(app).patch(`/api/contractor/applications/${app_._id}/approve`).set(asContractor(c)).send({}).expect(200);
    const approval = await Message.findOne({ tradePro: pro._id, type: 'approval' }).lean();
    expect(approval).toMatchObject({ tradeName: 'Plumber', min_deposit: 350 });   // 1 × $70 × 5h
  });
});

describe('Quick Search booking — priced at the requested trade\'s rate', () => {
  it('asking for a Plumber records the Plumber rate, and the deposit uses it', async () => {
    const c = await createContractor();
    const pro = await twoTradePro();
    await request(app).post(`/api/contractor/trade-pros/${pro._id}/ask-availability`).set(asContractor(c))
      .send({ date: DAY, siteName: '', tradeName: 'Plumber', workersOffered: 1, totalHours: 3 }).expect(200);
    const req = await Message.findOne({ tradePro: pro._id, type: 'availability' }).lean();
    expect(req).toMatchObject({ tradeName: 'Plumber', rateAtRequest: 70 });

    await request(app).patch(`/api/trade/messages/${req._id}/approve`).set(asTrade(pro)).send({ workersOffered: 1 }).expect(200);
    const offer = await Message.findOne({ tradePro: pro._id, type: 'worker_offer' }).lean();
    expect(offer).toMatchObject({ tradeName: 'Plumber', status: 'approved', min_deposit: 210 });   // 1 × $70 × 3h
    // …and the pro's booking says which trade it is for
    expect((await TradePro.findById(pro._id).lean()).bookings.map((b) => b.tradeName)).toEqual(['Plumber']);
  });
});

describe('Work hours and payment — at the booked trade\'s rate', () => {
  it('the work log and the approved order use the Plumber rate and record the trade', async () => {
    const c = await createContractor();
    const pro = await twoTradePro();
    const site = await createSite(c, { tradesNeeded: [slot('Plumber', { assigned: true, tradeProId: pro._id })] });
    await Message.create({ tradePro: pro._id, contractor: c._id, site: site._id, type: 'approval', status: 'approved', senderType: 'contractor', tradeName: 'Plumber', requestedDate: DAY });

    const log = await request(app).post('/api/trade/work-log').set(asTrade(pro))
      .send({ siteId: String(site._id), date: DAY, totalSeconds: 5 * 3600, workers_no: 1 });
    expect(log.status).toBe(201);
    const pending = await Message.findOne({ tradePro: pro._id, type: 'payment', status: 'pending' }).lean();
    expect(pending.tradeName).toBe('Plumber');
    expect(JSON.parse(pending.text)).toMatchObject({ hourly_rate: 70, order_sum: 350 });

    await createDepositMessage({ contractor: c, tradePro: pro, site, minDeposit: 350, tradeName: 'Plumber' });
    await request(app).patch(`/api/contractor/payment-approvals/${pending._id}`).set(asContractor(c)).send({ status: 'approved' }).expect(200);
    const order = await WorkHoursOrder.findOne({ trade_id: pro._id }).lean();
    expect(order).toMatchObject({ hourly_rate: 70, order_sum: 350, trade_professionality: 'Plumber' });
  });

  it('a payment request saved before (no trade on it) is priced at the main trade, as before', async () => {
    const c = await createContractor();
    const pro = await twoTradePro();
    const site = await createSite(c);
    await createDepositMessage({ contractor: c, tradePro: pro, site, minDeposit: 10_000 });
    const pending = await createPendingPaymentMessage({ contractor: c, tradePro: pro, site, actualHours: 2 });
    await request(app).patch(`/api/contractor/payment-approvals/${pending._id}`).set(asContractor(c)).send({ status: 'approved' }).expect(200);
    expect((await WorkHoursOrder.findOne({ trade_id: pro._id }).lean()).hourly_rate).toBe(40);
  });
});

describe('Moving existing accounts to the list (scripts/migrateTradeList.js)', () => {
  it('old trade + rate → a one-trade list, the old fields removed; a second run changes nothing', async () => {
    const old    = await createTradePro({ legacy: true, professionality: 'Roofer', hourlyRate: 55 });
    const noRate = await createTradePro({ legacy: true, professionality: 'Welder', hourlyRate: null });
    const onList = await createTradePro({ trades: [PAINTER_40, PLUMBER_70] });
    const col = TradePro.collection;

    expect(await col.countDocuments(NOT_ON_TRADE_LIST)).toBe(2);
    await col.updateMany(NOT_ON_TRADE_LIST, OLD_FIELDS_TO_LIST);
    await col.updateMany(ON_TRADE_LIST, REMOVE_OLD_FIELDS);

    const a = await col.findOne({ _id: old._id });
    expect(a.trades).toEqual([{ name: 'Roofer', hourlyRate: 55 }]);
    expect(a.professionality).toBeUndefined();
    expect(a.hourlyRate).toBeUndefined();
    expect((await col.findOne({ _id: noRate._id })).trades).toEqual([{ name: 'Welder', hourlyRate: 0 }]);
    expect(await col.countDocuments({ _id: old._id, 'trades.0.hourlyRate': { $type: 'int' } })).toBe(1);
    expect((await col.findOne({ _id: onList._id })).trades).toEqual([PAINTER_40, PLUMBER_70]);

    expect(await col.countDocuments(NOT_ON_TRADE_LIST)).toBe(0);
  });
});

describe('Booking cards — the pro is shown with the booking\'s own trade and rate', () => {
  it('Job Applications: a Plumber offer shows Plumber at $70, a Painter application Painter at $40', async () => {
    const c = await createContractor();
    const pro = await twoTradePro();
    const site = await createSite(c, { tradesNeeded: [slot('Painter'), slot('Plumber')] });
    await Message.create({ tradePro: pro._id, contractor: c._id, site: site._id, type: 'application', status: 'pending', senderType: 'trade', tradeName: 'Painter', requestedDate: DAY });
    await Message.create({ tradePro: pro._id, contractor: c._id, site: site._id, type: 'worker_offer', status: 'pending', senderType: 'trade', tradeName: 'Plumber', requestedDate: DAY, workersOffered: 1 });

    const res = await request(app).get('/api/contractor/applications').set(asContractor(c));
    expect(res.body.applications[0].tradePro).toMatchObject({ professionality: 'Painter', hourlyRate: 40 });
    expect(res.body.workerOffers[0].tradePro).toMatchObject({ professionality: 'Plumber', hourlyRate: 70, trades: [PAINTER_40, PLUMBER_70] });
  });
});

describe('Same day, different trade — a pro with several trades', () => {
  const ask = (c, pro, body) => request(app).post(`/api/contractor/trade-pros/${pro._id}/ask-availability`).set(asContractor(c)).send(body);

  it('the calendar says which trade a booked day is booked for', async () => {
    const c = await createContractor();
    const pro = await twoTradePro({ bookings: [{ siteId: null, siteName: 'Ido solutions', tradeName: 'Painter', booking_date: DAY, dates: [DAY], status: 'booked' }] });
    const res = await request(app).get(`/api/contractor/trade-pros/${pro._id}/busy-days`).set(asContractor(c));
    expect(res.body.pro.bookedTrades).toEqual({ [DAY]: ['Painter'] });
  });

  it('an older booking with no trade on it is filled in from its confirmed booking message', async () => {
    const c = await createContractor();
    const pro = await twoTradePro({ bookings: [{ siteId: null, siteName: 'Ido solutions', booking_date: DAY, dates: [DAY], status: 'booked' }] });
    await Message.create({ tradePro: pro._id, contractor: c._id, site: null, type: 'worker_offer', status: 'approved', senderType: 'trade', tradeName: 'Painter', requestedDate: DAY });
    const res = await request(app).get(`/api/contractor/trade-pros/${pro._id}/busy-days`).set(asContractor(c));
    expect(res.body.pro.bookedTrades).toEqual({ [DAY]: ['Painter'] });
  });

  it('on the same project and day: asking for the Electrician after the Painter is not a "duplicate"', async () => {
    const c = await createContractor();
    const pro = await createTradePro({ trades: [PAINTER_40, { name: 'Electrician', hourlyRate: 20 }], location: HERE });
    const site = await createSite(c, { tradesNeeded: [slot('Painter'), slot('Electrician')] });
    expect((await ask(c, pro, { date: DAY, siteId: String(site._id), siteName: 'x', tradeName: 'Painter' })).status).toBe(200);
    expect((await ask(c, pro, { date: DAY, siteId: String(site._id), siteName: 'x', tradeName: 'Electrician' })).status).toBe(200);
    expect((await ask(c, pro, { date: DAY, siteId: String(site._id), siteName: 'x', tradeName: 'Painter' })).status).toBe(409);   // the same trade again is
  });

  it('both trades approved on one project: the pro keeps BOTH bookings', async () => {
    const c = await createContractor();
    const pro = await createTradePro({ trades: [PAINTER_40, { name: 'Electrician', hourlyRate: 20 }], location: HERE });
    const site = await createSite(c, { tradesNeeded: [slot('Painter'), slot('Electrician')] });
    for (const tradeName of ['Painter', 'Electrician']) {
      await ask(c, pro, { date: DAY, siteId: String(site._id), siteName: 'x', tradeName }).expect(200);
      const req = await Message.findOne({ tradePro: pro._id, type: 'availability', tradeName }).lean();
      await request(app).patch(`/api/trade/messages/${req._id}/approve`).set(asTrade(pro)).send({ workersOffered: 1 }).expect(200);
    }
    const bookings = (await TradePro.findById(pro._id).lean()).bookings;
    expect(bookings.map((b) => b.tradeName).sort()).toEqual(['Electrician', 'Painter']);
  });

  it('Find a Job: a day booked as Painter still shows Plumber jobs that day, not Painter ones', async () => {
    const c = await createContractor();
    await createSite(c, { location: HERE, tradesNeeded: [slot('Painter'), slot('Plumber')] });
    const pro = await twoTradePro({ bookings: [{ siteId: null, siteName: 'Elsewhere', tradeName: 'Painter', booking_date: DAY, dates: [DAY], status: 'booked' }] });
    const res = await request(app).get('/api/trade/find-jobs').query({ unit: 'mi', distance: 25 }).set(asTrade(pro));
    expect(res.body.results.map((j) => j.tradeName)).toEqual(['Plumber']);
  });

  it('Find a Job: booked as Painter on a project still shows that project\'s Plumber slot', async () => {
    const c = await createContractor();
    const site = await createSite(c, { location: HERE, tradesNeeded: [slot('Painter', { requiredDate: '2099-12-10' }), slot('Plumber')] });
    const pro = await twoTradePro({ bookings: [{ siteId: site._id, siteName: 'x', tradeName: 'Painter', booking_date: '2099-12-10', dates: ['2099-12-10'], status: 'booked' }] });
    const res = await request(app).get('/api/trade/find-jobs').query({ unit: 'mi', distance: 25 }).set(asTrade(pro));
    expect(res.body.results.map((j) => j.tradeName)).toEqual(['Plumber']);
  });
});

describe('Two jobs, two trades, one contractor, one day — hours and payment', () => {
  it('each work log is its own trade at its own rate, and each is paid from its own deposit', async () => {
    const c = await createContractor();
    const pro = await createTradePro({ trades: [{ name: 'Painter', hourlyRate: 80 }, { name: 'Electrician', hourlyRate: 20 }] });
    // two Quick Search bookings with the same contractor on the same day, each with its deposit
    for (const [tradeName, dep] of [['Electrician', 20], ['Painter', 80]]) {
      await Message.create({ tradePro: pro._id, contractor: c._id, site: null, type: 'worker_offer', status: 'approved', senderType: 'trade', tradeName, requestedDate: DAY, workersOffered: 1, totalHours: 1, min_deposit: dep, depositStatus: 'held' });
      await createDepositMessage({ contractor: c, tradePro: pro, site: null, minDeposit: dep, tradeName, requestedDate: DAY, depositIntentId: `pi_${tradeName}` });
    }
    const log = (tradeName) => request(app).post('/api/trade/work-log').set(asTrade(pro))
      .send({ contractorId: String(c._id), date: DAY, totalSeconds: 3600, workers_no: 1, tradeName });
    expect((await log('Electrician')).status).toBe(201);
    expect((await log('Painter')).status).toBe(201);

    // both reach the contractor, each at its trade's rate
    const list = await request(app).get('/api/contractor/payment-approvals').set(asContractor(c));
    const rows = list.body.orders.map((o) => [o.trade_id.professionality, o.order_sum]).sort();
    expect(rows).toEqual([['Electrician', 20], ['Painter', 80]]);

    // the trade pro's own check: each job is "submitted" on its own
    const dep = await request(app).get('/api/trade/deposit-status').query({ contractorId: String(c._id), date: DAY, tradeName: 'Painter' }).set(asTrade(pro));
    expect(dep.body.hasDeposit).toBe(true);

    // approving the Painter hours: $80, Painter, from the Painter deposit
    const painter = list.body.orders.find((o) => o.trade_id.professionality === 'Painter');
    await request(app).patch(`/api/contractor/payment-approvals/${painter._id}`).set(asContractor(c)).send({ status: 'approved' }).expect(200);
    const order = await WorkHoursOrder.findOne({ trade_id: pro._id }).lean();
    expect(order).toMatchObject({ trade_professionality: 'Painter', order_sum: 80, hourly_rate: 80 });
    const usedDeposit = await Message.findById(order.depositMessageId).lean();
    expect(usedDeposit.tradeName).toBe('Painter');
  });
});

describe('Work hours are sent once per job', () => {
  it('a second log for the same job is refused — waiting, then after it was paid; another trade that day is fine', async () => {
    const c = await createContractor();
    const pro = await createTradePro({ trades: [{ name: 'Painter', hourlyRate: 80 }, { name: 'Electrician', hourlyRate: 20 }] });
    for (const [tradeName, dep] of [['Electrician', 20], ['Painter', 80]]) {
      await Message.create({ tradePro: pro._id, contractor: c._id, site: null, type: 'worker_offer', status: 'approved', senderType: 'trade', tradeName, requestedDate: DAY, workersOffered: 1, totalHours: 1, min_deposit: dep, depositStatus: 'held' });
      await createDepositMessage({ contractor: c, tradePro: pro, site: null, minDeposit: dep, tradeName, requestedDate: DAY, depositIntentId: `pi_${tradeName}` });
    }
    const log = (tradeName) => request(app).post('/api/trade/work-log').set(asTrade(pro))
      .send({ contractorId: String(c._id), date: DAY, totalSeconds: 3600, workers_no: 1, tradeName });
    const check = (tradeName) => request(app).get('/api/trade/work-log/check').query({ contractorId: String(c._id), date: DAY, tradeName }).set(asTrade(pro));

    expect((await log('Electrician')).status).toBe(201);
    expect((await check('Electrician')).body).toEqual({ hasPending: true, approved: false });
    expect((await check('Painter')).body).toEqual({ hasPending: false, approved: false });
    const again = await log('Electrician');
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('hours_already_submitted');

    // paid → still refused
    const pending = await Message.findOne({ tradePro: pro._id, type: 'payment', status: 'pending' }).lean();
    await request(app).patch(`/api/contractor/payment-approvals/${pending._id}`).set(asContractor(c)).send({ status: 'approved' }).expect(200);
    expect((await check('Electrician')).body).toEqual({ hasPending: false, approved: true });
    expect((await log('Electrician')).body.code).toBe('hours_already_approved');

    // the other trade that day goes through
    expect((await log('Painter')).status).toBe(201);
  });

  it('after the contractor rejects the hours, they can be sent again', async () => {
    const c = await createContractor();
    const pro = await createTradePro({ trades: [{ name: 'Painter', hourlyRate: 80 }] });
    await Message.create({ tradePro: pro._id, contractor: c._id, site: null, type: 'worker_offer', status: 'approved', senderType: 'trade', tradeName: 'Painter', requestedDate: DAY, workersOffered: 1, totalHours: 1 });
    const log = () => request(app).post('/api/trade/work-log').set(asTrade(pro)).send({ contractorId: String(c._id), date: DAY, totalSeconds: 3600, tradeName: 'Painter' });
    expect((await log()).status).toBe(201);
    await Message.updateOne({ tradePro: pro._id, type: 'payment', status: 'pending' }, { status: 'rejected' });
    expect((await log()).status).toBe(201);
  });
});
