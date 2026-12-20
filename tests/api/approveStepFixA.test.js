import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Message from '../../models/Message.js';
import TradePro from '../../models/TradePro.js';
import { sendMail } from '../setup.js';
import { rateChange, sendBookingReminders } from '../../utils/bookingFlow.js';
import { contractorConfirmWorkersEmail } from '../../email_templates/bookingNotice.js';
import { createContractor, createTradePro, createSite, asContractor, asTrade } from '../helpers/factories.js';

// QA findings A1–A4 on the trade pro's "approve" step (PATCH /api/trade/messages/:id/approve).
//
// A1  Two approvals arriving together each made their own booking, calendar
//     entry, email and deposit — the contractor could pay twice for one job.
// A2  A Quick Search booking is confirmed at once when the trade pro agrees to
//     the workers that were asked for. But if the trade pro had changed their
//     hourly rate after the contractor asked, it was confirmed at a price the
//     contractor never saw. Now a changed rate goes to the contractor to
//     confirm, and they are told what changed.
// A3  The step did not check WHAT was being approved: a trade pro could approve
//     their own pending worker offer (skipping the contractor's confirmation;
//     two deposits were then asked) …
// A4  … or their own project application (the slot then showed as full).

const DATE = '2099-12-01';
const DAY  = 24 * 60 * 60 * 1000;

const ask = (contractor, pro, body = {}) =>
  request(app).post(`/api/contractor/trade-pros/${pro._id}/ask-availability`).set(asContractor(contractor))
    .send({ date: DATE, siteName: '', tradeName: 'Painter', workersOffered: 2, totalHours: 8, ...body });
const proApproves = (pro, id, workersOffered = 2) =>
  request(app).patch(`/api/trade/messages/${id}/approve`).set(asTrade(pro)).send({ workersOffered });
const contractorConfirms = (contractor, id) =>
  request(app).patch(`/api/contractor/messages/${id}/approve-worker-offer`).set(asContractor(contractor)).send({});
const applications = (contractor) => request(app).get('/api/contractor/applications').set(asContractor(contractor));
const pendingDeposits = (contractor) => request(app).get('/api/contractor/pending-deposits').set(asContractor(contractor));

const requestOf = (contractor, pro) => Message.findOne({ contractor: contractor._id, tradePro: pro._id, type: 'availability' }).lean();
const offersOf  = (contractor, pro) => Message.find({ contractor: contractor._id, tradePro: pro._id, type: 'worker_offer' }).lean();
const calendar  = async (pro) => (await TradePro.findById(pro._id).lean()).bookings ?? [];
const setRate   = (pro, hourlyRate) => TradePro.updateOne({ _id: pro._id }, { 'trades.0.hourlyRate': hourlyRate });

/** contractor asks 2 workers × 8 hours of a $50/hr pro → the pending request */
async function directRequest({ rate = 50 } = {}) {
  const contractor = await createContractor({ companyName: 'Acme Builders' });
  const pro        = await createTradePro({ fullName: 'Pat Tradesman', hourlyRate: rate });
  expect((await ask(contractor, pro)).status).toBe(200);
  sendMail.mockClear();
  return { contractor, pro, req: await requestOf(contractor, pro) };
}

describe('A1 — one request is approved once', () => {
  it('two approvals at the same moment: one booking, one calendar entry, one email, one deposit', async () => {
    const { contractor, pro, req } = await directRequest();

    const answers = await Promise.all([proApproves(pro, req._id), proApproves(pro, req._id)]);

    expect(answers.map((r) => r.status)).toEqual([200, 200]);
    const offers = await offersOf(contractor, pro);
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ status: 'approved', min_deposit: 800 });
    expect(await calendar(pro)).toHaveLength(1);
    expect(sendMail).toHaveBeenCalledTimes(1);
    const { pending } = (await pendingDeposits(contractor)).body;
    expect(pending.map((p) => p.total)).toEqual([800]);
    // exactly one of the two answers carries the booking's next step
    expect(answers.filter((r) => r.body.nextStep === 'deposit')).toHaveLength(1);
  });

  it('five at once are still one booking', async () => {
    const { contractor, pro, req } = await directRequest();

    await Promise.all([1, 2, 3, 4, 5].map(() => proApproves(pro, req._id)));

    expect(await offersOf(contractor, pro)).toHaveLength(1);
    expect(await calendar(pro)).toHaveLength(1);
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('approving again later changes nothing', async () => {
    const { contractor, pro, req } = await directRequest();
    await proApproves(pro, req._id);
    sendMail.mockClear();

    const again = await proApproves(pro, req._id, 5);

    expect(again.status).toBe(200);
    expect(again.body.message).toBe('Already approved');
    const offers = await offersOf(contractor, pro);
    expect(offers).toHaveLength(1);
    expect(offers[0].workersOffered).toBe(2);
    expect((await requestOf(contractor, pro)).workersOffered).toBe(2);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('two approvals of a PROJECT request at once: one offer, one calendar entry', async () => {
    const contractor = await createContractor();
    const pro  = await createTradePro();
    const site = await createSite(contractor, { tradesNeeded: [{ name: 'Painter', workers_no: 4, totalHours: 8, budgetType: 'hours', requiredDate: DATE }] });
    await ask(contractor, pro, { siteId: String(site._id), siteName: site.name });
    const req = await requestOf(contractor, pro);
    sendMail.mockClear();

    await Promise.all([proApproves(pro, req._id), proApproves(pro, req._id)]);

    expect(await offersOf(contractor, pro)).toHaveLength(1);
    expect(await calendar(pro)).toHaveLength(1);
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('a request that is closed (not pending, not approved) cannot be approved', async () => {
    const { contractor, pro, req } = await directRequest();
    await Message.updateOne({ _id: req._id }, { status: 'rejected' });

    const res = await proApproves(pro, req._id);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('request_closed');
    expect(await offersOf(contractor, pro)).toHaveLength(0);
    expect(await calendar(pro)).toHaveLength(0);
    expect(sendMail).not.toHaveBeenCalled();
  });
});

describe('A2 — a rate that changed after the request needs the contractor', () => {
  it('the request remembers the rate the contractor asked at', async () => {
    const { req } = await directRequest({ rate: 50 });
    expect(req.rateAtRequest).toBe(50);
  });

  it('a project request remembers it too', async () => {
    const contractor = await createContractor();
    const pro  = await createTradePro({ hourlyRate: 65 });
    const site = await createSite(contractor, { tradesNeeded: [{ name: 'Painter', workers_no: 2, totalHours: 8, budgetType: 'hours', requiredDate: DATE }] });
    await ask(contractor, pro, { siteId: String(site._id), siteName: site.name });
    expect((await requestOf(contractor, pro)).rateAtRequest).toBe(65);
  });

  it('a new date asked from the Work Plan remembers it as well', async () => {
    const contractor = await createContractor();
    const pro  = await createTradePro({ hourlyRate: 45 });
    const site = await createSite(contractor, { tradesNeeded: [{ name: 'Painter', workers_no: 2, totalHours: 8, budgetType: 'hours', requiredDate: DATE, assigned: true, tradeProId: pro._id }] });

    const res = await request(app).post(`/api/contractor/sites/${site._id}/work-plan/request-date`).set(asContractor(contractor))
      .send({ tradeName: 'Painter', requiredDate: '2099-12-05' });

    expect(res.status).toBe(200);
    expect((await requestOf(contractor, pro)).rateAtRequest).toBe(45);
  });

  it('same rate, same workers: confirmed at once, as before', async () => {
    const { contractor, pro, req } = await directRequest();

    const res = await proApproves(pro, req._id);

    expect(res.body).toMatchObject({ ok: true, nextStep: 'deposit', rateChanged: false });
    expect((await offersOf(contractor, pro))[0]).toMatchObject({ status: 'approved', min_deposit: 800, rateAtRequest: 50 });
  });

  it('the rate went up: NOT confirmed — no deposit amount, and the contractor is asked to confirm the new rate', async () => {
    const { contractor, pro, req } = await directRequest({ rate: 50 });
    await setRate(pro, 1000);

    const res = await proApproves(pro, req._id);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, nextStep: 'confirm', rateChanged: true });
    const [offer] = await offersOf(contractor, pro);
    expect(offer).toMatchObject({ status: 'pending', min_deposit: null, rateAtRequest: 50, workersOffered: 2 });
    expect((await pendingDeposits(contractor)).body.pending).toEqual([]);       // nothing is asked at the new price

    expect(sendMail).toHaveBeenCalledTimes(1);
    const [mail] = sendMail.mock.calls[0];
    expect(mail.to).toBe(contractor.email);
    expect(mail.subject).toMatch(/^✅ Confirm your booking/);
    expect(mail.html).toContain('The hourly rate changed since you sent the request');
    expect(mail.html).toContain('$50.00/hr');
    expect(mail.html).toContain('$1000.00/hr');
    expect(mail.html).toContain('confirm the workers and the new rate');
  });

  it('the rate went DOWN: the contractor still confirms (it is not the price they asked at)', async () => {
    const { contractor, pro, req } = await directRequest({ rate: 50 });
    await setRate(pro, 40);

    const res = await proApproves(pro, req._id);

    expect(res.body).toMatchObject({ nextStep: 'confirm', rateChanged: true });
    expect((await offersOf(contractor, pro))[0]).toMatchObject({ status: 'pending', min_deposit: null });
  });

  it('Job Applications shows the contractor what changed', async () => {
    const { contractor, pro, req } = await directRequest({ rate: 50 });
    await setRate(pro, 80);
    await proApproves(pro, req._id);

    const [offer] = (await applications(contractor)).body.workerOffers;

    expect(offer).toMatchObject({ status: 'pending', nextStep: 'confirm', rateChange: { from: 50, to: 80 } });
  });

  it('the contractor confirms → booked at the NEW rate, and only then is the deposit asked', async () => {
    const { contractor, pro, req } = await directRequest({ rate: 50 });
    await setRate(pro, 80);
    await proApproves(pro, req._id);
    const [offer] = await offersOf(contractor, pro);

    const res = await contractorConfirms(contractor, offer._id);

    expect(res.status).toBe(200);
    expect((await Message.findById(offer._id).lean())).toMatchObject({ status: 'approved', min_deposit: 2 * 80 * 8 });
    expect((await pendingDeposits(contractor)).body.pending.map((p) => p.total)).toEqual([1280]);
    // confirmed → the "rate changed" notice is over
    expect((await applications(contractor)).body.workerOffers[0].rateChange).toBeNull();
  });

  it('the rate changed and was changed back before approval: confirmed at once', async () => {
    const { contractor, pro, req } = await directRequest({ rate: 50 });
    await setRate(pro, 80);
    await setRate(pro, 50);

    const res = await proApproves(pro, req._id);

    expect(res.body).toMatchObject({ nextStep: 'deposit', rateChanged: false });
    expect((await offersOf(contractor, pro))[0]).toMatchObject({ status: 'approved', min_deposit: 800 });
  });

  it('the trade pro puts the old rate back while the contractor has not confirmed yet: no notice any more', async () => {
    const { contractor, pro, req } = await directRequest({ rate: 50 });
    await setRate(pro, 80);
    await proApproves(pro, req._id);
    await setRate(pro, 50);

    expect((await applications(contractor)).body.workerOffers[0].rateChange).toBeNull();
  });

  it('a request from before the rate was remembered: the contractor confirms (nothing to compare with), with no rate notice', async () => {
    const { contractor, pro, req } = await directRequest();
    await Message.updateOne({ _id: req._id }, { $set: { rateAtRequest: null } });

    const res = await proApproves(pro, req._id);

    expect(res.body).toMatchObject({ nextStep: 'confirm', rateChanged: false });
    expect((await offersOf(contractor, pro))[0]).toMatchObject({ status: 'pending', min_deposit: null });
    expect(sendMail.mock.calls[0][0].html).not.toContain('hourly rate changed');
    expect((await applications(contractor)).body.workerOffers[0].rateChange).toBeNull();
  });

  it('different workers AND a different rate: one offer to confirm, with the rate notice', async () => {
    const { contractor, pro, req } = await directRequest({ rate: 50 });
    await setRate(pro, 60);

    const res = await proApproves(pro, req._id, 1);

    expect(res.body).toMatchObject({ nextStep: 'confirm', rateChanged: true });
    expect(await offersOf(contractor, pro)).toHaveLength(1);
  });

  it('different workers, same rate: confirm, and no rate notice', async () => {
    const { contractor, pro, req } = await directRequest();

    const res = await proApproves(pro, req._id, 1);

    expect(res.body).toMatchObject({ nextStep: 'confirm', rateChanged: false });
    expect(sendMail.mock.calls[0][0].html).not.toContain('hourly rate changed');
    expect((await applications(contractor)).body.workerOffers[0].rateChange).toBeNull();
  });

  it('a project booking: the offer carries the asked rate, and the contractor sees the change', async () => {
    const contractor = await createContractor();
    const pro  = await createTradePro({ hourlyRate: 50 });
    const site = await createSite(contractor, { tradesNeeded: [{ name: 'Painter', workers_no: 2, totalHours: 8, budgetType: 'hours', requiredDate: DATE }] });
    await ask(contractor, pro, { siteId: String(site._id), siteName: site.name });
    await setRate(pro, 70);
    sendMail.mockClear();

    const res = await proApproves(pro, (await requestOf(contractor, pro))._id);

    expect(res.body).toMatchObject({ nextStep: 'confirm', rateChanged: true });
    expect((await offersOf(contractor, pro))[0]).toMatchObject({ status: 'pending', rateAtRequest: 50 });
    expect((await applications(contractor)).body.workerOffers[0].rateChange).toEqual({ from: 50, to: 70 });
    expect(sendMail.mock.calls[0][0].html).toContain('$70.00/hr');
  });

  it('the reminder email repeats the rate change', async () => {
    const { contractor, pro, req } = await directRequest({ rate: 50 });
    await setRate(pro, 80);
    await proApproves(pro, req._id);
    sendMail.mockClear();

    expect(await sendBookingReminders({ now: new Date(Date.now() + DAY + 60000) })).toBe(1);

    const [mail] = sendMail.mock.calls[0];
    expect(mail.to).toBe(contractor.email);
    expect(mail.subject).toMatch(/Reminder — confirm/);
    expect(mail.html).toContain('$50.00/hr');
    expect(mail.html).toContain('$80.00/hr');
  });
});

describe('rateChange — when the contractor is told about a new rate', () => {
  const offer = (over = {}) => ({ type: 'worker_offer', status: 'pending', rateAtRequest: 50, ...over });

  it('a different rate on an offer that waits for the contractor', () => {
    expect(rateChange(offer(), 80)).toEqual({ from: 50, to: 80 });
    expect(rateChange(offer(), 40)).toEqual({ from: 50, to: 40 });
  });

  it.each([
    ['the same rate',                 offer(), 50],
    ['an offer already confirmed',    offer({ status: 'approved' }), 80],
    ['no remembered rate',            offer({ rateAtRequest: null }), 80],
    ['no current rate',               offer(), null],
    ['a current rate of 0',           offer(), 0],
    ['not a worker offer',            offer({ type: 'approval' }), 80],
    ['no booking',                    null, 80],
  ])('nothing for %s', (_label, booking, rate) => {
    expect(rateChange(booking, rate)).toBeNull();
  });

  it('the trade pro had no rate when asked (0) and has one now', () => {
    expect(rateChange(offer({ rateAtRequest: 0 }), 80)).toEqual({ from: 0, to: 80 });
  });

  it('the email without a rate change says nothing about rates', () => {
    const { html } = contractorConfirmWorkersEmail({ contractorName: 'Acme', tradeName: 'Pat', displayDate: 'Dec 1, 2099', workers: 2, link: 'https://x.test' });
    expect(html).not.toContain('hourly rate changed');
    expect(html).toContain('confirm the workers in Job Applications');
  });
});

describe('A2 — the trade pro had NO rate when the contractor asked', () => {
  // The review's test case: the request was sent to a trade pro with no hourly
  // rate; the rate was set afterwards.
  async function askedWithNoRate() {
    const made = await directRequest({ rate: 0 });
    expect(made.req.rateAtRequest).toBe(0);
    expect((await proApproves(made.pro, made.req._id)).status).toBe(409);     // still no rate: refused
    await setRate(made.pro, 5);
    sendMail.mockClear();
    return made;
  }

  it('after the rate is set, approving goes to the contractor to confirm the rate — nothing is priced yet', async () => {
    const { contractor, pro, req } = await askedWithNoRate();

    const res = await proApproves(pro, req._id);

    expect(res.body).toMatchObject({ ok: true, nextStep: 'confirm', rateChanged: true });
    expect((await offersOf(contractor, pro))[0]).toMatchObject({ status: 'pending', min_deposit: null, rateAtRequest: 0 });
    expect((await pendingDeposits(contractor)).body.pending).toEqual([]);
  });

  it('the contractor is told the pro had no rate then and what it is now — by email and in Job Applications', async () => {
    const { contractor, pro, req } = await askedWithNoRate();
    await proApproves(pro, req._id);

    const [mail] = sendMail.mock.calls[0];
    expect(mail.to).toBe(contractor.email);
    expect(mail.html).toContain('had no hourly rate when you sent the request');
    expect(mail.html).toContain('$5.00/hr');
    expect(mail.html).toContain('confirm the workers and the rate');
    expect(mail.html).not.toContain('$0.00');
    expect((await applications(contractor)).body.workerOffers[0].rateChange).toEqual({ from: 0, to: 5 });
  });

  it('the contractor confirms → the deposit is asked at that rate', async () => {
    const { contractor, pro, req } = await askedWithNoRate();
    await proApproves(pro, req._id);
    const [offer] = await offersOf(contractor, pro);

    expect((await contractorConfirms(contractor, offer._id)).status).toBe(200);

    expect((await pendingDeposits(contractor)).body.pending.map((p) => p.total)).toEqual([2 * 5 * 8]);
  });
});

describe('A3 — a trade pro cannot approve their own worker offer', () => {
  it('refused: the offer still waits for the contractor, nothing new is created, no deposit is asked', async () => {
    const { contractor, pro, req } = await directRequest();
    await proApproves(pro, req._id, 1);                       // asked 2, offers 1 → waits for the contractor
    const [offer] = await offersOf(contractor, pro);
    expect(offer.status).toBe('pending');
    sendMail.mockClear();
    const calendarBefore = (await calendar(pro)).length;

    const res = await proApproves(pro, offer._id, 1);

    expect(res.status).toBe(404);
    const offers = await offersOf(contractor, pro);
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ status: 'pending', min_deposit: null });
    expect(await calendar(pro)).toHaveLength(calendarBefore);
    expect((await pendingDeposits(contractor)).body.pending).toEqual([]);
    expect(sendMail).not.toHaveBeenCalled();
    // the contractor's own confirmation still works
    expect((await contractorConfirms(contractor, offer._id)).status).toBe(200);
  });
});

describe('A4 — a trade pro cannot approve their own project application', () => {
  it('refused: the application stays pending and the slot is not taken', async () => {
    const contractor = await createContractor();
    const pro  = await createTradePro();
    const site = await createSite(contractor, { tradesNeeded: [{ name: 'Painter', workers_no: 2, totalHours: 8, budgetType: 'hours', requiredDate: DATE }] });
    const application = await Message.create({
      tradePro: pro._id, contractor: contractor._id, site: site._id, requestedDate: DATE, tradeName: 'Painter',
      workersOffered: 2, status: 'pending', type: 'application', senderType: 'trade',
    });
    sendMail.mockClear();

    const res = await proApproves(pro, application._id, 2);

    expect(res.status).toBe(404);
    expect((await Message.findById(application._id).lean()).status).toBe('pending');
    expect(await offersOf(contractor, pro)).toHaveLength(0);
    expect(await calendar(pro)).toHaveLength(0);
    expect(sendMail).not.toHaveBeenCalled();
    const left = await request(app).get(`/api/contractor/sites/${site._id}/workers-left`).query({ tradeName: 'Painter', date: DATE }).set(asContractor(contractor));
    expect(left.body).toMatchObject({ workersLeft: 2, isFull: false });
  });

  it.each([
    ['a confirmation the contractor sent', { type: 'approval',   senderType: 'contractor', status: 'approved' }],
    ['a reschedule request',               { type: 'reschedule', senderType: 'trade',      status: 'pending'  }],
    ['a request the trade pro "sent"',     { type: 'availability', senderType: 'trade',    status: 'pending'  }],
  ])('%s cannot be approved here either', async (_label, over) => {
    const contractor = await createContractor();
    const pro = await createTradePro();
    const other = await Message.create({
      tradePro: pro._id, contractor: contractor._id, site: null, requestedDate: DATE, tradeName: 'Painter', workersOffered: 1, totalHours: 8, ...over,
    });

    const res = await proApproves(pro, other._id, 1);

    expect(res.status).toBe(404);
    expect((await Message.findById(other._id).lean()).status).toBe(over.status);
    expect(await offersOf(contractor, pro)).toHaveLength(0);
    expect(await calendar(pro)).toHaveLength(0);
  });

  it('another trade pro\'s request is still refused', async () => {
    const { contractor, pro, req } = await directRequest();
    const stranger = await createTradePro();

    expect((await proApproves(stranger, req._id)).status).toBe(404);
    expect(await offersOf(contractor, pro)).toHaveLength(0);
  });
});
