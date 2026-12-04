import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import TradePro from '../../models/TradePro.js';
import Contractor from '../../models/Contractor.js';
import Site from '../../models/Site.js';
import Message from '../../models/Message.js';
import Receipt from '../../models/Receipt.js';
import { geocodeAddress, geocodeZip } from '../../utils/geocode.js';
import { issueReceiptsForPaidOrder } from '../../utils/receipts.js';
import { contractorReceiptEmail, tradeReceiptEmail } from '../../email_templates/paymentReceipt.js';
import { sendMail } from '../setup.js';
import {
  createContractor, createTradePro, createSite, createWorkHoursOrder, asContractor, asTrade,
} from '../helpers/factories.js';

/**
 * The "minor" and "cosmetic" findings O9–O16 of the QA pass.
 * (O13's terms rule is in termsAcceptance.test.js, its work-type rule in
 * employmentType.test.js; O11 and the screens of O16 are client tests.)
 */

const HERE = { type: 'Point', coordinates: [-73.9857, 40.7484] };
const DAY  = '2027-03-10';
const slot = (extra = {}) => ({ name: 'Painter', assigned: false, workers_no: 2, budgetType: 'hours', totalHours: 8, requiredDate: null, ...extra });
const uniq = (p) => `${p}${Date.now()}${Math.random().toString(36).slice(2)}@test.local`;

const calendar = async (pro) => (await request(app).get('/api/trade/schedule-bookings').set(asTrade(pro))).body.bookings;
const onDay    = (bookings, day = DAY) => bookings.filter((b) => b.date === day);
const approve  = (pro, msg, workersOffered = 1) =>
  request(app).patch(`/api/trade/messages/${msg._id}/approve`).set(asTrade(pro)).send({ workersOffered });

// ─────────────────────────────────────────────────────────────────────────────
describe('O9 — Work Plan "request new date" shows once on the pro\'s calendar', () => {
  async function bookedProject() {
    const c   = await createContractor();
    const pro = await createTradePro();
    const site = await createSite(c, { tradesNeeded: [slot({ assigned: true, tradeProId: pro._id })] });
    return { c, pro, site };
  }
  const requestDate = (c, site, tradeName = 'Painter') =>
    request(app).post(`/api/contractor/sites/${site._id}/work-plan/request-date`).set(asContractor(c))
      .send({ tradeName, requiredDate: DAY });

  it('the request is saved with the trade name (as the project spells it)', async () => {
    const { c, pro, site } = await bookedProject();

    const res = await requestDate(c, site, 'painter');
    expect(res.status).toBe(200);

    const msg = await Message.findOne({ tradePro: pro._id, type: 'availability' }).lean();
    expect(msg.tradeName).toBe('Painter');
    expect(msg.requestedDate).toBe(DAY);
  });

  it('after the pro approves: ONE entry for that day (was one "booked" + one "pending")', async () => {
    const { c, pro, site } = await bookedProject();
    await requestDate(c, site);
    const msg = await Message.findOne({ tradePro: pro._id, type: 'availability' });

    expect(onDay(await calendar(pro))).toHaveLength(1);           // the request itself
    expect((await approve(pro, msg)).status).toBe(200);

    const entries = onDay(await calendar(pro));
    expect(entries).toHaveLength(1);
    expect(entries[0].status).toBe('pending');                    // waiting for the contractor to confirm
    expect(entries[0].siteId).toBe(String(site._id));
  });

  it('an older request saved without a trade name: still one entry, and the name is filled in', async () => {
    const { c, pro, site } = await bookedProject();
    const old = await Message.create({
      tradePro: pro._id, site: site._id, contractor: c._id, requestedDate: DAY,
      status: 'pending', type: 'availability', senderType: 'contractor',
    });

    await approve(pro, old);

    expect(onDay(await calendar(pro))).toHaveLength(1);
    expect((await Message.findById(old._id).lean()).tradeName).toBe('Painter');
  });

  it('a pair already in the database (approved before this fix) is shown once', async () => {
    const { c, pro, site } = await bookedProject();
    const base = { tradePro: pro._id, site: site._id, contractor: c._id, requestedDate: DAY };
    await Message.create({ ...base, status: 'approved', type: 'availability', senderType: 'contractor' });           // no tradeName
    await Message.create({ ...base, status: 'pending', type: 'worker_offer', senderType: 'trade', tradeName: 'Painter', workersOffered: 1 });

    const entries = onDay(await calendar(pro));
    expect(entries).toHaveLength(1);
    expect(entries[0].status).toBe('pending');
  });

  it('two different trades on the same project and day stay two entries', async () => {
    const { c, pro, site } = await bookedProject();
    const base = { tradePro: pro._id, site: site._id, contractor: c._id, requestedDate: DAY, status: 'pending', type: 'worker_offer', senderType: 'trade' };
    await Message.create({ ...base, tradeName: 'Painter' });
    await Message.create({ ...base, tradeName: 'Roofer' });

    expect(onDay(await calendar(pro))).toHaveLength(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('O10 — spaces-only is not a value in mandatory fields', () => {
  const tradeSignUp = (over = {}) => {
    const email = uniq('t');
    const fields = {
      fullName: 'Pat Tradesman', email, password: 'Abcdefg!', phone: '5550200', zip: '10001',
      professionality: 'Painter', employmentType: 'self_employed', hourlyRate: '50', termsVersion: '2026-10-18', ...over,
    };
    let req = request(app).post('/api/auth/register/trade');
    for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
    return req.then((res) => ({ res, email }));
  };
  const contractorSignUp = (over = {}) => {
    const body = {
      companyName: 'Smith Construction LLC', email: uniq('c'), password: 'Abcdefg!', phone: '5550100',
      address: '1 Main St, New York, NY', expertise: JSON.stringify(['Residential Construction']), termsVersion: '2026-10-18', ...over,
    };
    return request(app).post('/api/auth/register/contractor').send(body).then((res) => ({ res, email: body.email }));
  };

  it.each([['phone', '   '], ['fullName', '  ']])('trade sign-up refuses %s made of spaces', async (field, value) => {
    const { res, email } = await tradeSignUp({ [field]: value });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'field_required', field });
    expect(await TradePro.findOne({ email })).toBeNull();
  });

  it('trade sign-up stores name and phone without the spaces around them', async () => {
    const { res, email } = await tradeSignUp({ fullName: '  Pat Tradesman ', phone: ' 5550200  ', city: ' Brooklyn ' });
    expect(res.status).toBe(201);
    expect(await TradePro.findOne({ email }).lean()).toMatchObject({ fullName: 'Pat Tradesman', phone: '5550200', city: 'Brooklyn' });
  });

  it.each([['phone', '   '], ['address', ' '], ['companyName', '    ']])('contractor sign-up refuses %s made of spaces', async (field, value) => {
    const { res, email } = await contractorSignUp({ [field]: value });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'field_required', field });
    expect(await Contractor.findOne({ email })).toBeNull();
  });

  it('contractor sign-up stores phone and address without the spaces around them', async () => {
    const { res, email } = await contractorSignUp({ phone: ' 5550100 ', address: '  1 Main St, New York, NY ' });
    expect(res.status).toBe(201);
    expect(await Contractor.findOne({ email }).lean()).toMatchObject({ phone: '5550100', address: '1 Main St, New York, NY' });
  });

  it.each([['phone', '   '], ['fullName', ' ']])('trade profile refuses %s made of spaces and keeps the old value', async (field, value) => {
    const pro = await createTradePro();
    const res = await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ [field]: value });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'field_required', field });
    expect((await TradePro.findById(pro._id).lean())[field]).toBe(pro[field]);
  });

  it.each([['phone', '   '], ['address', '  '], ['companyName', ' ']])('contractor profile refuses %s made of spaces and keeps the old value', async (field, value) => {
    const c = await createContractor();
    const res = await request(app).patch('/api/contractor/me').set(asContractor(c)).send({ [field]: value });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'field_required', field });
    expect((await Contractor.findById(c._id).lean())[field]).toBe(c[field]);
  });

  it('both profiles store text without the spaces around it', async () => {
    const pro = await createTradePro();
    const c   = await createContractor();
    await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ phone: '  5559999 ' });
    await request(app).patch('/api/contractor/me').set(asContractor(c)).send({ phone: ' 5558888  ', address: ' 9 Oak Ave ' });
    expect((await TradePro.findById(pro._id).lean()).phone).toBe('5559999');
    expect(await Contractor.findById(c._id).lean()).toMatchObject({ phone: '5558888', address: '9 Oak Ave' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('O12 — the trade profile can change city, state and ZIP', () => {
  let saved;
  beforeEach(() => { saved = process.env.TRADE_LOCATION_SOURCE; process.env.TRADE_LOCATION_SOURCE = 'address'; });
  afterEach(() => {
    if (saved === undefined) delete process.env.TRADE_LOCATION_SOURCE;
    else process.env.TRADE_LOCATION_SOURCE = saved;
  });
  const save = (pro, body) => request(app).patch('/api/trade/me').set(asTrade(pro)).send(body);

  it('saves them (state in capitals) and returns them', async () => {
    const pro = await createTradePro({ address: '', zip: '10001', location: HERE });

    const res = await save(pro, { city: ' Brooklyn ', state: 'ny', zip: '11201' });

    expect(res.status).toBe(200);
    expect(res.body.trade).toMatchObject({ city: 'Brooklyn', state: 'NY', zip: '11201' });
    expect(await TradePro.findById(pro._id).lean()).toMatchObject({ city: 'Brooklyn', state: 'NY', zip: '11201' });
  });

  it('a new ZIP moves the pro on the map', async () => {
    const pro = await createTradePro({ address: '', zip: '10001', location: HERE });
    geocodeAddress.mockResolvedValue(null);
    geocodeZip.mockResolvedValue({ lat: '40.6955', lng: '-73.9893' });

    await save(pro, { zip: '11201' });

    expect(geocodeZip).toHaveBeenCalledWith('11201', expect.anything());
    const after = await TradePro.findById(pro._id).lean();
    expect(after.location.coordinates[0]).toBeCloseTo(-73.9893, 4);
    expect(after.location.coordinates[1]).toBeCloseTo(40.6955, 4);
  });

  it('the same city, state and ZIP sent back does not look the address up again', async () => {
    const pro = await createTradePro({ city: 'Brooklyn', state: 'NY', zip: '11201', location: HERE });
    geocodeAddress.mockClear(); geocodeZip.mockClear();

    await save(pro, { address: pro.address, city: 'Brooklyn', state: 'NY', zip: '11201', phone: '5550201' });

    expect(geocodeAddress).not.toHaveBeenCalled();
    expect(geocodeZip).not.toHaveBeenCalled();
  });

  it.each(['', '   ', '1234', 'abcde', '123456'])('ZIP "%s" is refused — it is mandatory, as at sign-up', async (zip) => {
    const pro = await createTradePro({ zip: '10001' });
    const res = await save(pro, { zip });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('zip_required');
    expect((await TradePro.findById(pro._id).lean()).zip).toBe('10001');
  });

  it('accepts ZIP+4; street, city and state can be emptied (they are optional)', async () => {
    const pro = await createTradePro({ city: 'Brooklyn', state: 'NY', zip: '10001' });
    const res = await save(pro, { address: '', city: '', state: '', zip: '11201-1234' });
    expect(res.status).toBe(200);
    expect(await TradePro.findById(pro._id).lean()).toMatchObject({ address: '', city: '', state: '', zip: '11201-1234' });
  });

  it.each(['New York', 'N', 'N1'])('state "%s" is refused (2 letters)', async (state) => {
    const pro = await createTradePro({ state: 'NY', zip: '10001' });
    const res = await save(pro, { state });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('state_invalid');
    expect((await TradePro.findById(pro._id).lean()).state).toBe('NY');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('O13 — the same rules on every screen', () => {
  it('contractor profile: expertise cannot be emptied', async () => {
    const c = await createContractor({ expertise: ['Residential Construction'] });
    for (const expertise of [[], '[]', ['  '], JSON.stringify([''])]) {
      const res = await request(app).patch('/api/contractor/me').set(asContractor(c)).send({ expertise });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('expertise_required');
    }
    expect((await Contractor.findById(c._id).lean()).expertise).toEqual(['Residential Construction']);
  });

  it('contractor profile: expertise can be changed (array or JSON text), without repeats', async () => {
    const c = await createContractor({ expertise: ['Residential Construction'] });
    const a = await request(app).patch('/api/contractor/me').set(asContractor(c)).send({ expertise: ['Roofing', ' Roofing ', 'Remodeling'] });
    expect(a.status).toBe(200);
    expect(a.body.contractor.expertise).toEqual(['Roofing', 'Remodeling']);

    const b = await request(app).patch('/api/contractor/me').set(asContractor(c)).send({ expertise: JSON.stringify(['Commercial']) });
    expect(b.status).toBe(200);
    expect((await Contractor.findById(c._id).lean()).expertise).toEqual(['Commercial']);
  });

  it('contractor sign-up through the API needs expertise too', async () => {
    const email = uniq('c');
    const res = await request(app).post('/api/auth/register/contractor').send({
      companyName: 'No Expertise Co', email, password: 'Abcdefg!', phone: '5550100',
      address: '1 Main St, New York, NY', expertise: '[]', termsVersion: '2026-10-18',
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('expertise_required');
    expect(await Contractor.findOne({ email })).toBeNull();
  });

  it('Manage Trades: a project cannot be saved with zero trades', async () => {
    const c = await createContractor();
    const site = await createSite(c, { tradesNeeded: [slot()] });
    for (const tradesNeeded of [[], '[]']) {
      const res = await request(app).patch(`/api/contractor/sites/${site._id}`).set(asContractor(c)).send({ tradesNeeded });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('trades_required');
    }
    expect((await Site.findById(site._id).lean()).tradesNeeded).toHaveLength(1);
  });

  it('Manage Trades: other edits (a new name) still save without touching the trades', async () => {
    const c = await createContractor();
    const site = await createSite(c, { tradesNeeded: [slot()] });
    const res = await request(app).patch(`/api/contractor/sites/${site._id}`).set(asContractor(c)).send({ name: 'Renamed' });
    expect(res.status).toBe(200);
    expect(await Site.findById(site._id).lean()).toMatchObject({ name: 'Renamed' });
  });

  it('Add Project through the API needs at least one trade', async () => {
    const c = await createContractor();
    for (const tradesNeeded of [undefined, '[]']) {
      const res = await request(app).post('/api/contractor/sites').set(asContractor(c))
        .send({ name: 'No Trades', type: 'commercial', address: '3 Main St', zip: '10001', ...(tradesNeeded && { tradesNeeded }) });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('trades_required');
    }
    expect(await Site.countDocuments({ contractor: c._id })).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('O14 — requests the screens do not send no longer crash or wipe data', () => {
  it('contractor profile: expertise as empty or broken text is a clear 400, not a server error', async () => {
    const c = await createContractor({ expertise: ['Residential Construction'] });
    const empty = await request(app).patch('/api/contractor/me').set(asContractor(c)).send({ expertise: '' });
    expect(empty.status).toBe(400);
    expect(empty.body.code).toBe('expertise_required');

    for (const expertise of ['not json', '{"a":1}', 7]) {
      const res = await request(app).patch('/api/contractor/me').set(asContractor(c)).send({ expertise });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('expertise_invalid');
    }
    expect((await Contractor.findById(c._id).lean()).expertise).toEqual(['Residential Construction']);
  });

  it('find-jobs: an empty distance means 25 miles (was a server error)', async () => {
    const c   = await createContractor();
    const pro = await createTradePro({ location: HERE });
    const site = await createSite(c, { location: HERE, tradesNeeded: [slot()] });

    const res = await request(app).get('/api/trade/find-jobs?distance=&unit=mi').set(asTrade(pro));

    expect(res.status).toBe(200);
    expect(res.body.results.map((r) => String(r._id))).toEqual([String(site._id)]);
  });

  it.each(['abc', '0', '-5'])('find-jobs: distance "%s" is a clear 400', async (distance) => {
    const pro = await createTradePro({ location: HERE });
    const res = await request(app).get('/api/trade/find-jobs').query({ distance }).set(asTrade(pro));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('distance_invalid');
  });

  it('find-trades: an empty distance means 25 miles (was "nobody found")', async () => {
    const c    = await createContractor();
    const site = await createSite(c, { location: HERE, tradesNeeded: [slot()] });
    const pro  = await createTradePro({ location: HERE });

    const res = await request(app).get(`/api/contractor/sites/${site._id}/find-trades?trade=Painter&distance=`).set(asContractor(c));

    expect(res.status).toBe(200);
    expect(res.body.results.map((r) => String(r._id))).toEqual([String(pro._id)]);

    const bad = await request(app).get(`/api/contractor/sites/${site._id}/find-trades?trade=Painter&distance=far`).set(asContractor(c));
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('distance_invalid');
  });

  it('"approve-availability" on a Quick Search request: a clear answer, and the request is untouched', async () => {
    const c   = await createContractor();
    const pro = await createTradePro();
    const msg = await Message.create({
      tradePro: pro._id, site: null, contractor: c._id, requestedDate: DAY, tradeName: 'Painter',
      status: 'pending', type: 'availability', senderType: 'trade',
    });

    const res = await request(app).patch(`/api/contractor/messages/${msg._id}/approve-availability`).set(asContractor(c));

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('not_a_project_request');
    expect((await Message.findById(msg._id).lean()).status).toBe('pending');
  });

  describe('working hours', () => {
    const WEEK = {
      monday:  { active: true, start: '07:00', end: '15:30' },
      tuesday: { active: true, start: '09:00', end: '18:00' },
    };
    const send = (pro, body) => request(app).patch('/api/trade/working-hours').set(asTrade(pro)).send(body);
    const stored = async (pro) => (await TradePro.findById(pro._id).lean()).workingHours;

    it.each([[{}], [{ workingHours: null }], [{ workingHours: '' }], [{ workingHours: {} }], [{ workingHours: [] }]])(
      'an empty value %j is refused and the week is kept (it used to be wiped)', async (body) => {
        const pro = await createTradePro({ workingHours: WEEK });
        const res = await send(pro, body);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('working_hours_invalid');
        expect(await stored(pro)).toMatchObject(WEEK);
      });

    it('one day sent: only that day changes', async () => {
      const pro = await createTradePro({ workingHours: WEEK });
      const res = await send(pro, { workingHours: { tuesday: { active: false } } });
      expect(res.status).toBe(200);
      const week = await stored(pro);
      expect(week.monday).toMatchObject(WEEK.monday);
      expect(week.tuesday).toMatchObject({ active: false, start: '09:00', end: '18:00' });
      expect(res.body.workingHours.monday).toMatchObject(WEEK.monday);
    });

    it('the whole week as the screen sends it is saved', async () => {
      const pro = await createTradePro();
      const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
      const week = Object.fromEntries(days.map((d, i) => [d, { active: i < 5, start: '08:00', end: '17:00' }]));
      const res = await send(pro, { workingHours: week });
      expect(res.status).toBe(200);
      expect(await stored(pro)).toMatchObject(week);
    });

    it.each([
      [{ monday: { active: 'yes' } }],
      [{ monday: { start: '' } }],
      [{ monday: { end: '25:00' } }],
      [{ monday: 'all day' }],
    ])('a value that is not valid %j is refused and nothing changes', async (workingHours) => {
      const pro = await createTradePro({ workingHours: WEEK });
      const res = await send(pro, { workingHours });
      expect(res.status).toBe(400);
      expect(await stored(pro)).toMatchObject(WEEK);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('O15 — receipts for a job without a project (Quick Search)', () => {
  it('the email subjects name the job "Direct booking" — no dashes', () => {
    for (const siteName of [undefined, null, '', '—', '  ']) {
      expect(contractorReceiptEmail({ contractorName: 'Acme', tradeName: 'Pat Tradesman', siteName }).subject)
        .toBe('🧾 Payment Receipt — Pat Tradesman · Direct booking — TradeLink');
      expect(tradeReceiptEmail({ tradeName: 'Pat Tradesman', siteName }).subject)
        .toBe('🧾 Payment Receipt — Direct booking — TradeLink');
    }
  });

  it('a project job keeps its project name in the subject', () => {
    expect(contractorReceiptEmail({ contractorName: 'Acme', tradeName: 'Pat', siteName: 'Downtown Tower' }).subject)
      .toBe('🧾 Payment Receipt — Pat · Downtown Tower — TradeLink');
    expect(tradeReceiptEmail({ tradeName: 'Pat', siteName: 'Downtown Tower' }).subject)
      .toBe('🧾 Payment Receipt — Downtown Tower — TradeLink');
  });

  it('issued receipts: "Direct booking" as the project, no address, and the emails say the same', async () => {
    const c   = await createContractor();
    const pro = await createTradePro();
    const order = await createWorkHoursOrder({
      contractor: c, tradePro: pro, site: null,
      order_sum: 400, payment_sum: 380, fee_sum: 20, paymentStatus: 'paid',
    });
    sendMail.mockClear();

    await issueReceiptsForPaidOrder(order._id);

    const receipts = await Receipt.find({ order_id: order._id }).lean();
    expect(receipts).toHaveLength(2);
    for (const r of receipts) {
      expect(r.site_name).toBe('Direct booking');
      expect(r.site_address).toBe('');
    }
    const subjects = sendMail.mock.calls.map(([m]) => m.subject);
    expect(subjects).toHaveLength(2);
    for (const s of subjects) {
      expect(s).toContain('Direct booking');
      expect(s).not.toMatch(/— —|· —/);
    }
  });

  it('a project job keeps its project name and address on the receipts', async () => {
    const c    = await createContractor();
    const pro  = await createTradePro();
    const site = await createSite(c, { tradesNeeded: [slot()] });
    const order = await createWorkHoursOrder({
      contractor: c, tradePro: pro, site,
      order_sum: 400, payment_sum: 380, fee_sum: 20, paymentStatus: 'paid',
    });

    await issueReceiptsForPaidOrder(order._id);

    const receipts = await Receipt.find({ order_id: order._id }).lean();
    expect(receipts).toHaveLength(2);
    for (const r of receipts) expect(r).toMatchObject({ site_name: 'Downtown Tower', site_address: '3 Main St, New York, NY' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('O16 — the search card can show city and ZIP when there is no street', () => {
  it('find-trades returns city, state and ZIP with each pro', async () => {
    const c    = await createContractor();
    const site = await createSite(c, { location: HERE, tradesNeeded: [slot()] });
    await createTradePro({ address: '', city: 'Brooklyn', state: 'NY', zip: '11201', location: HERE });

    const res = await request(app).get(`/api/contractor/sites/${site._id}/find-trades?trade=Painter`).set(asContractor(c));

    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({ address: '', city: 'Brooklyn', state: 'NY', zip: '11201' });
  });
});
