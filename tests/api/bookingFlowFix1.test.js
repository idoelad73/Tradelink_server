import { describe, it, expect } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../../app.js';
import Message from '../../models/Message.js';
import TradePro from '../../models/TradePro.js';
import { sendMail } from '../setup.js';
import { bookingStep, sendBookingReminders, REMINDER_MAX } from '../../utils/bookingFlow.js';
import { contractorPayDepositEmail, contractorConfirmWorkersEmail } from '../../email_templates/bookingNotice.js';
import { createContractor, createTradePro, createSite, asContractor, asTrade } from '../helpers/factories.js';

// Review item 1 (Priority 1): "an approved booking never reaches deposit,
// hours or payment".
//
// A Quick Search booking needed three steps — contractor asks, trade pro
// approves, contractor presses "Approve workers" — and only then was the
// deposit asked for. The contractor got no email after step 2, there were no
// reminders, and a trade pro with no hourly rate could approve a request that
// could then never be confirmed (the test case in the review).
//
// Now:  • a trade pro with no rate cannot approve — they are told why;
//       • when the trade pro offers exactly the workers that were asked for,
//         the booking is confirmed at once and the deposit is asked for;
//       • the contractor is emailed the next step, and reminded once a day;
//       • both sides are told what the booking is waiting for (nextStep).

const DATE = '2099-12-01';
const HOUR = 60 * 60 * 1000;

const ask = (contractor, pro, body = {}) =>
  request(app).post(`/api/contractor/trade-pros/${pro._id}/ask-availability`).set(asContractor(contractor))
    .send({ date: DATE, siteName: '', tradeName: 'Painter', workersOffered: 1, totalHours: 8, ...body });
const proApproves = (pro, id, workersOffered) =>
  request(app).patch(`/api/trade/messages/${id}/approve`).set(asTrade(pro)).send({ workersOffered });
const contractorConfirms = (contractor, id) =>
  request(app).patch(`/api/contractor/messages/${id}/approve-worker-offer`).set(asContractor(contractor)).send({});
const pendingDeposits = (contractor) =>
  request(app).get('/api/contractor/pending-deposits').set(asContractor(contractor));
const proMessages = (pro) => request(app).get('/api/trade/messages').set(asTrade(pro));
const applications = (contractor) => request(app).get('/api/contractor/applications').set(asContractor(contractor));

const requestOf = (contractor, pro) => Message.findOne({ contractor: contractor._id, tradePro: pro._id, type: 'availability' });
const offerOf   = (contractor, pro) => Message.findOne({ contractor: contractor._id, tradePro: pro._id, type: 'worker_offer' }).lean();
const mailsTo   = (email) => sendMail.mock.calls.map(([m]) => m).filter((m) => m.to === email);

/** contractor asks `asked` workers for `hours` hours → the pending request */
async function directRequest({ asked = 2, hours = 8, proOver = {} } = {}) {
  const contractor = await createContractor({ companyName: 'Acme Builders' });
  const pro        = await createTradePro({ fullName: 'Pat Tradesman', ...proOver });
  expect((await ask(contractor, pro, { workersOffered: asked, totalHours: hours })).status).toBe(200);
  sendMail.mockClear();
  return { contractor, pro, req: await requestOf(contractor, pro) };
}

describe('Trade pro with no hourly rate cannot approve a request', () => {
  it.each([[0], [null]])('rate %s: refused with the reason — nothing is booked, nobody is emailed', async (rate) => {
    const { contractor, pro, req } = await directRequest({ proOver: { hourlyRate: rate } });

    const res = await proApproves(pro, req._id, 2);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('no_hourly_rate');
    expect(res.body.message).toMatch(/hourly rate/i);
    expect(res.body.message).toMatch(/Trade Info/);
    expect((await Message.findById(req._id).lean()).status).toBe('pending');
    expect(await offerOf(contractor, pro)).toBeNull();
    expect((await TradePro.findById(pro._id).lean()).bookings ?? []).toHaveLength(0);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('a project request is refused the same way', async () => {
    const contractor = await createContractor();
    const pro  = await createTradePro({ hourlyRate: 0 });
    const site = await createSite(contractor, { tradesNeeded: [{ name: 'Painter', workers_no: 2, totalHours: 8, budgetType: 'hours', requiredDate: DATE }] });
    await ask(contractor, pro, { siteId: String(site._id), siteName: site.name });
    const req = await requestOf(contractor, pro);

    const res = await proApproves(pro, req._id, 1);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('no_hourly_rate');
    expect(await offerOf(contractor, pro)).toBeNull();
  });

  it('works as soon as the rate is set', async () => {
    const { contractor, pro, req } = await directRequest({ proOver: { hourlyRate: 0 } });
    expect((await proApproves(pro, req._id, 2)).status).toBe(409);

    await request(app).patch('/api/trade/me').set(asTrade(pro)).send({ hourlyRate: '5' }).expect(200);

    const res = await proApproves(pro, req._id, 2);
    expect(res.status).toBe(200);
    // The contractor asked when this trade pro had no rate at all, so they
    // confirm the rate first (QA finding A2) — then the deposit is priced.
    expect(res.body).toMatchObject({ nextStep: 'confirm', rateChanged: true });
    const offer = await offerOf(contractor, pro);
    expect(offer).toMatchObject({ status: 'pending', min_deposit: null });
    expect((await contractorConfirms(contractor, offer._id)).status).toBe(200);
    expect((await offerOf(contractor, pro)).min_deposit).toBe(80);   // 2 workers × $5 × 8 h
  });
});

describe('Quick Search request — the trade pro offers exactly what was asked', () => {
  it('is confirmed at once: the deposit is priced and the contractor is asked to pay it', async () => {
    const { contractor, pro, req } = await directRequest({ asked: 2, hours: 8 });   // rate $50

    const res = await proApproves(pro, req._id, 2);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, nextStep: 'deposit' });

    const offer = await offerOf(contractor, pro);
    expect(offer).toMatchObject({ status: 'approved', min_deposit: 800, workersOffered: 2, totalHours: 8, site: null });

    // No second "Approve workers" click: it is already waiting on the deposit
    const due = (await pendingDeposits(contractor)).body;
    expect(JSON.stringify(due)).toContain(String(offer._id));
  });

  it('emails the contractor: pay the deposit, with the amount', async () => {
    const { contractor, pro, req } = await directRequest({ asked: 2, hours: 8 });

    await proApproves(pro, req._id, 2);

    const [mail, ...more] = mailsTo(contractor.email);
    expect(more).toHaveLength(0);
    expect(mail.subject).toMatch(/deposit/i);
    expect(mail.subject).not.toMatch(/reminder/i);
    expect(mail.html).toContain('$800.00');
    expect(mail.html).toContain('Pat Tradesman');
    expect(mail.html).toContain('Dec 1, 2099');
    expect(mail.html).toContain('/dashboard/contractor');
  });

  it('a failed email does not undo the booking', async () => {
    const { contractor, pro, req } = await directRequest();
    sendMail.mockRejectedValue(new Error('smtp down'));

    const res = await proApproves(pro, req._id, 2);

    expect(res.status).toBe(200);
    expect(await offerOf(contractor, pro)).toMatchObject({ status: 'approved', min_deposit: 800 });
  });

  it('approving twice does not create a second booking or a second email', async () => {
    const { contractor, pro, req } = await directRequest();
    await proApproves(pro, req._id, 2);
    await proApproves(pro, req._id, 2);

    expect(await Message.countDocuments({ contractor: contractor._id, type: 'worker_offer' })).toBe(1);
    expect(mailsTo(contractor.email)).toHaveLength(1);
  });
});

describe('Quick Search request — the trade pro offers a different number of workers', () => {
  it.each([[3, 2], [2, 3]])('asked %i, offers %i: the contractor still confirms first', async (asked, offered) => {
    const { contractor, pro, req } = await directRequest({ asked, hours: 8 });

    const res = await proApproves(pro, req._id, offered);

    expect(res.body).toMatchObject({ ok: true, nextStep: 'confirm' });
    const offer = await offerOf(contractor, pro);
    expect(offer).toMatchObject({ status: 'pending', workersOffered: offered });
    expect(offer.min_deposit ?? null).toBeNull();
    expect(JSON.stringify((await pendingDeposits(contractor)).body)).not.toContain(String(offer._id));

    // The contractor is told to confirm — not to pay yet
    const [mail] = mailsTo(contractor.email);
    expect(mail.subject).toMatch(/confirm/i);
    expect(mail.html).toContain(`${offered} worker`);
    expect(mail.html).toContain('/dashboard/contractor/applications');
    expect(mail.html).not.toMatch(/\$\d/);

    // …and confirming works as before: workers × rate × hours
    const confirmed = await contractorConfirms(contractor, offer._id);
    expect(confirmed.status).toBe(200);
    expect((await offerOf(contractor, pro)).min_deposit).toBe(offered * 50 * 8);
  });
});

describe('Project request — unchanged flow, but the contractor is now told', () => {
  it('the offer waits for the contractor, who gets a "confirm" email naming the project', async () => {
    const contractor = await createContractor();
    const pro  = await createTradePro();
    const site = await createSite(contractor, { name: 'Bennet House', tradesNeeded: [{ name: 'Painter', workers_no: 2, totalHours: 8, budgetType: 'hours', requiredDate: DATE }] });
    await ask(contractor, pro, { siteId: String(site._id), siteName: site.name });
    sendMail.mockClear();
    const req = await requestOf(contractor, pro);

    const res = await proApproves(pro, req._id, 2);

    expect(res.body).toMatchObject({ ok: true, nextStep: 'confirm' });
    expect(await offerOf(contractor, pro)).toMatchObject({ status: 'pending', workersOffered: 2 });
    const [mail] = mailsTo(contractor.email);
    expect(mail.subject).toMatch(/confirm/i);
    expect(mail.html).toContain('Bennet House');
  });
});

describe('Both sides are told what the booking is waiting for', () => {
  const stepFor = async (pro, req) => (await proMessages(pro)).body.messages.find((m) => String(m._id) === String(req._id)).nextStep;
  const offerStep = async (contractor) => (await applications(contractor)).body.workerOffers[0].nextStep;

  it('a request not answered yet has no next step', async () => {
    const { pro, req } = await directRequest();
    expect(await stepFor(pro, req)).toBeNull();
  });

  it('confirm → deposit → booked, for the trade pro and for the contractor', async () => {
    const { contractor, pro, req } = await directRequest({ asked: 3 });
    await proApproves(pro, req._id, 2);
    expect(await stepFor(pro, req)).toBe('confirm');
    expect(await offerStep(contractor)).toBe('confirm');

    const offer = await offerOf(contractor, pro);
    await contractorConfirms(contractor, offer._id);
    expect(await stepFor(pro, req)).toBe('deposit');
    expect(await offerStep(contractor)).toBe('deposit');

    await Message.updateOne({ _id: offer._id }, { depositStatus: 'held' });
    expect(await stepFor(pro, req)).toBe('booked');
    expect(await offerStep(contractor)).toBe('booked');
  });

  it('one booking does not leak its step to another date or another contractor', async () => {
    const { contractor, pro, req } = await directRequest({ asked: 2 });
    await proApproves(pro, req._id, 2);                                   // → deposit
    const other = await createContractor();
    await ask(other, pro, { workersOffered: 3, date: '2099-12-02' });
    const otherReq = await requestOf(other, pro);
    await proApproves(pro, otherReq._id, 1);                              // → confirm

    expect(await stepFor(pro, req)).toBe('deposit');
    expect(await stepFor(pro, otherReq)).toBe('confirm');
    expect(await offerStep(other)).toBe('confirm');
    expect((await applications(other)).body.workerOffers).toHaveLength(1);
  });

  it('two contractors and the same day: each request keeps its own step', async () => {
    const pro = await createTradePro();
    const [a, b] = [await createContractor(), await createContractor()];
    const save = (contractor, type, over) => Message.create({
      tradePro: pro._id, contractor: contractor._id, site: null, requestedDate: DATE, tradeName: 'Painter',
      workersOffered: 1, totalHours: 8, type, ...over,
    });
    const reqA = await save(a, 'availability', { status: 'approved', senderType: 'contractor' });
    const reqB = await save(b, 'availability', { status: 'approved', senderType: 'contractor' });
    await save(a, 'worker_offer', { status: 'approved', min_deposit: 400, senderType: 'trade' });
    await save(b, 'worker_offer', { status: 'pending', senderType: 'trade' });

    expect(await stepFor(pro, reqA)).toBe('deposit');
    expect(await stepFor(pro, reqB)).toBe('confirm');
  });

  it('the same contractor on two days: each request keeps its own step', async () => {
    const pro = await createTradePro();
    const c = await createContractor();
    const save = (requestedDate, type, over) => Message.create({
      tradePro: pro._id, contractor: c._id, site: null, requestedDate, tradeName: 'Painter',
      workersOffered: 1, totalHours: 8, type, ...over,
    });
    const day1 = await save('2099-12-01', 'availability', { status: 'approved', senderType: 'contractor' });
    const day2 = await save('2099-12-02', 'availability', { status: 'approved', senderType: 'contractor' });
    await save('2099-12-01', 'worker_offer', { status: 'approved', min_deposit: 400, depositStatus: 'held', senderType: 'trade' });
    await save('2099-12-02', 'worker_offer', { status: 'pending', senderType: 'trade' });

    expect(await stepFor(pro, day1)).toBe('booked');
    expect(await stepFor(pro, day2)).toBe('confirm');
  });

  it('bookingStep', () => {
    expect(bookingStep(null)).toBeNull();
    expect(bookingStep({ type: 'worker_offer', status: 'pending' })).toBe('confirm');
    expect(bookingStep({ type: 'approval', status: 'pending' })).toBeNull();
    expect(bookingStep({ type: 'worker_offer', status: 'rejected' })).toBeNull();
    expect(bookingStep({ type: 'worker_offer', status: 'approved', min_deposit: 100, depositStatus: null })).toBe('deposit');
    expect(bookingStep({ type: 'worker_offer', status: 'approved', min_deposit: 100, depositStatus: 'expired' })).toBe('deposit');
    expect(bookingStep({ type: 'worker_offer', status: 'approved', min_deposit: null })).toBe('no_amount');
    for (const depositStatus of ['held', 'captured', 'released']) {
      expect(bookingStep({ type: 'approval', status: 'approved', min_deposit: 100, depositStatus })).toBe('booked');
    }
  });
});

describe('Reminder emails — once a day, at most three, never a cancel', () => {
  /** A booking that began to wait "now" */
  async function waiting(over = {}) {
    const contractor = await createContractor();
    const pro = await createTradePro();
    const booking = await Message.create({
      tradePro: pro._id, contractor: contractor._id, site: null, requestedDate: DATE, tradeName: 'Painter',
      workersOffered: 2, totalHours: 8, status: 'approved', min_deposit: 800, type: 'worker_offer', senderType: 'trade', ...over,
    });
    sendMail.mockClear();
    return { contractor, pro, booking };
  }
  const after = (hours) => new Date(Date.now() + hours * HOUR);

  it('nothing in the first 24 hours; then one reminder to pay the deposit', async () => {
    const { contractor, booking } = await waiting();

    expect(await sendBookingReminders({ now: after(23) })).toBe(0);
    expect(sendMail).not.toHaveBeenCalled();

    expect(await sendBookingReminders({ now: after(25) })).toBe(1);
    const [mail] = mailsTo(contractor.email);
    expect(mail.subject).toMatch(/reminder/i);
    expect(mail.subject).toMatch(/deposit/i);
    expect(mail.html).toContain('$800.00');
    expect((await Message.findById(booking._id).lean()).reminderCount).toBe(1);
  });

  it('a booking waiting to be confirmed gets a "confirm" reminder', async () => {
    const { contractor } = await waiting({ status: 'pending', min_deposit: null });
    expect(await sendBookingReminders({ now: after(25) })).toBe(1);
    expect(mailsTo(contractor.email)[0].subject).toMatch(/reminder.*confirm/i);
  });

  it(`one a day, and no more than ${REMINDER_MAX} in all`, async () => {
    const { contractor, booking } = await waiting();

    await sendBookingReminders({ now: after(25) });
    await sendBookingReminders({ now: after(26) });          // same day → nothing
    expect(mailsTo(contractor.email)).toHaveLength(1);

    for (const h of [50, 75, 100, 125, 150]) await sendBookingReminders({ now: after(h) });
    expect(mailsTo(contractor.email)).toHaveLength(REMINDER_MAX);
    expect((await Message.findById(booking._id).lean()).reminderCount).toBe(REMINDER_MAX);
  });

  it('two runs at the same moment send it once', async () => {
    const { contractor } = await waiting();
    const now = after(25);
    await Promise.all([sendBookingReminders({ now }), sendBookingReminders({ now })]);
    expect(mailsTo(contractor.email)).toHaveLength(1);
  });

  it.each([
    ['the deposit is held',          { depositStatus: 'held' }],
    ['the deposit was captured',     { depositStatus: 'captured' }],
    ['the deposit was given back',   { depositStatus: 'released' }],
    ['the job date has passed',      { requestedDate: '2020-01-01' }],
    ['the booking was rejected',     { status: 'rejected' }],
    ['there is no deposit amount',   { min_deposit: null }],
    ['it is not a booking',          { type: 'availability', senderType: 'contractor' }],
  ])('no reminder when %s', async (_label, over) => {
    const { booking } = await waiting(over);
    expect(await sendBookingReminders({ now: after(25) })).toBe(0);
    expect(sendMail).not.toHaveBeenCalled();
    // …and it is not counted as reminded either
    expect((await Message.findById(booking._id).lean()).reminderCount ?? 0).toBe(0);
  });

  it('never changes the booking itself — nothing is cancelled', async () => {
    const { booking } = await waiting();
    for (const h of [25, 50, 75, 100, 500]) await sendBookingReminders({ now: after(h) });
    expect(await Message.findById(booking._id).lean()).toMatchObject({ status: 'approved', min_deposit: 800, depositStatus: null });
  });

  it('a booking saved before reminders existed (no counter) is reminded too', async () => {
    const { contractor, booking } = await waiting();
    await Message.collection.updateOne({ _id: booking._id }, { $unset: { reminderCount: '', remindedAt: '' } });
    expect(await sendBookingReminders({ now: after(25) })).toBe(1);
    expect(mailsTo(contractor.email)).toHaveLength(1);
  });

  it('a failed email is not counted as sent, and does not stop the others', async () => {
    await waiting();
    const second = await waiting();
    sendMail.mockRejectedValueOnce(new Error('smtp down'));
    expect(await sendBookingReminders({ now: after(25) })).toBe(1);
    expect(sendMail).toHaveBeenCalledTimes(2);
    expect(second.booking).toBeTruthy();
  });
});

describe('Booking emails — names typed by users are escaped', () => {
  const evil = '<img src=x onerror=alert(1)>';
  it.each([
    ['pay the deposit', () => contractorPayDepositEmail({ contractorName: evil, tradeName: evil, siteName: evil, displayDate: 'Dec 1, 2099', workers: 2, amount: 800, link: 'https://x.test/a"b' })],
    ['confirm workers', () => contractorConfirmWorkersEmail({ contractorName: evil, tradeName: evil, siteName: evil, displayDate: 'Dec 1, 2099', workers: 2, link: 'https://x.test/a"b' })],
  ])('%s', (_label, build) => {
    const { html, subject } = build();
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
    expect(html).not.toContain('a"b');
    expect(typeof subject).toBe('string');
  });
});

describe('server start-up — reminders are off unless BOOKING_REMINDERS=on', () => {
  it('server.js starts the timer only behind the switch', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(new URL('../../server.js', import.meta.url), 'utf8');
    expect(src).toMatch(/if \(process\.env\.BOOKING_REMINDERS === 'on'\) \{\s*startBookingReminders\(\);/);
    expect(src.match(/startBookingReminders\(/g)).toHaveLength(1);
    expect(mongoose.connection.readyState).toBe(1);
  });
});
