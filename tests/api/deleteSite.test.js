import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Site from '../../models/Site.js';
import Message from '../../models/Message.js';
import TradePro from '../../models/TradePro.js';
import { stripeMock } from '../mocks/stripe.js';
import { sendMail } from '../setup.js';
import {
  createContractor, createTradePro, createSite,
  createDepositMessage, createWorkHoursOrder, createPendingPaymentMessage, asContractor,
} from '../helpers/factories.js';

/**
 * Deleting a project from the Edit project form:
 *  - nothing open            → deleted straight away
 *  - open items, no force    → 409 + the list (client shows it, Cancel / Delete)
 *  - open items, ?force=1    → deposit holds released, bookings + open arrangements
 *                              removed, project deleted
 *  - a trade pro still owed  → 409 even with force (hours awaiting approval,
 *                              approved work not yet paid)
 */

const del  = (c, site, force) => request(app).delete(`/api/contractor/sites/${site._id}${force ? '?force=1' : ''}`).set(asContractor(c));
const list = (c, site) => request(app).get(`/api/contractor/sites/${site._id}/open-items`).set(asContractor(c));

describe('delete project with open items', () => {
  it('deletes a project with nothing open', async () => {
    const c = await createContractor();
    const site = await createSite(c);
    expect((await del(c, site)).status).toBe(200);
    expect(await Site.findById(site._id)).toBeNull();
  });

  it('lists bookings and deposit holds, and refuses without force', async () => {
    const c = await createContractor();
    const tp = await createTradePro({ fullName: 'Stripe test 2', professionality: 'Painter' });
    const site = await createSite(c);
    tp.bookings.push({ siteId: site._id, siteName: site.name, dates: ['2026-12-01'], booking_date: '2026-12-01', status: 'booked' });
    await tp.save();
    await createDepositMessage({ contractor: c, tradePro: tp, site, minDeposit: 150 });

    const open = await list(c, site);
    expect(open.status).toBe(200);
    expect(open.body.blocking).toBe(false);
    expect(open.body.items.map((i) => i.kind).sort()).toEqual(['booking', 'deposit']);
    expect(open.body.items.find((i) => i.kind === 'deposit').detail).toBe('$150');

    const res = await del(c, site);
    expect(res.status).toBe(409);
    expect(res.body.items).toHaveLength(2);
    expect(await Site.findById(site._id)).not.toBeNull();
  });

  it('force: releases the deposit hold, removes the booking and open messages, deletes', async () => {
    const c = await createContractor();
    const tp = await createTradePro();
    const site = await createSite(c);
    tp.bookings.push({ siteId: site._id, siteName: site.name, dates: ['2026-12-01'], booking_date: '2026-12-01', status: 'booked' });
    await tp.save();
    await createDepositMessage({ contractor: c, tradePro: tp, site });
    await Message.create({ tradePro: tp._id, site: site._id, contractor: c._id, type: 'application', status: 'accepted', senderType: 'trade' });

    const res = await del(c, site, true);
    expect(res.status).toBe(200);
    expect(stripeMock.paymentIntents.cancel).toHaveBeenCalledWith('pi_test_deposit');
    expect(await Site.findById(site._id)).toBeNull();
    expect((await TradePro.findById(tp._id).lean()).bookings).toHaveLength(0);
    expect(await Message.countDocuments({ site: site._id })).toBe(0);
  });

  it('a deposit held on both the offer and the deposit record is listed once', async () => {
    const c = await createContractor();
    const tp = await createTradePro();
    const site = await createSite(c);
    // confirmDeposit stamps the same PaymentIntent on both messages
    await Message.create({
      tradePro: tp._id, site: site._id, contractor: c._id, type: 'worker_offer', status: 'approved',
      senderType: 'trade', tradeName: 'Painter', stripeDepositIntentId: 'pi_test_deposit', depositStatus: 'held',
    });
    await createDepositMessage({ contractor: c, tradePro: tp, site, minDeposit: 150 });

    const open = await list(c, site);
    expect(open.body.items.filter((i) => i.kind === 'deposit')).toHaveLength(1);

    expect((await del(c, site, true)).status).toBe(200);
    expect(stripeMock.paymentIntents.cancel).toHaveBeenCalledTimes(1);
  });

  it('a pending application is not described as a booking', async () => {
    const c = await createContractor();
    const applicant = await createTradePro({ fullName: 'Ann Applicant' });
    const booked    = await createTradePro({ fullName: 'Bob Booked' });
    const site = await createSite(c);
    // 'order' = applied, contractor has not accepted yet; 'booked' = accepted
    applicant.bookings.push({ siteId: site._id, siteName: site.name, dates: ['2026-12-01'], booking_date: '2026-12-01', status: 'order' });
    booked.bookings.push({ siteId: site._id, siteName: site.name, dates: ['2026-12-02'], booking_date: '2026-12-02', status: 'booked' });
    await applicant.save();
    await booked.save();

    const items = (await list(c, site)).body.items;
    const forAnn = items.find((i) => i.label.includes('Ann Applicant'));
    const forBob = items.find((i) => i.label.includes('Bob Booked'));

    expect(forAnn.label).toMatch(/applied — not confirmed yet/);
    expect(forAnn.label).not.toMatch(/is booked/);
    expect(forAnn.pending).toBe(true);
    expect(forBob.label).toMatch(/is booked/);
    expect(forBob.pending).toBe(false);

    // Both are still cleaned up on delete
    expect((await del(c, site, true)).status).toBe(200);
    expect((await TradePro.findById(applicant._id).lean()).bookings).toHaveLength(0);
  });

  it('hours awaiting approval block deletion, even with force', async () => {
    const c = await createContractor();
    const tp = await createTradePro();
    const site = await createSite(c);
    await createPendingPaymentMessage({ contractor: c, tradePro: tp, site });

    const open = await list(c, site);
    expect(open.body.blocking).toBe(true);
    expect(open.body.items.some((i) => i.kind === 'payment_request' && i.blocking)).toBe(true);
    expect((await del(c, site, true)).status).toBe(409);
    expect(await Site.findById(site._id)).not.toBeNull();
  });

  it('approved but unpaid work blocks deletion; paid work does not', async () => {
    const c = await createContractor();
    const tp = await createTradePro();
    const site = await createSite(c);
    const order = await createWorkHoursOrder({ contractor: c, tradePro: tp, site, paymentStatus: 'unpaid' });
    expect((await del(c, site, true)).status).toBe(409);

    order.paymentStatus = 'paid';
    await order.save();
    expect((await del(c, site, true)).status).toBe(200);
  });

  it("can't touch another contractor's project", async () => {
    const owner = await createContractor();
    const other = await createContractor();
    const site = await createSite(owner);
    expect((await list(other, site)).status).toBe(404);
    expect((await del(other, site, true)).status).toBe(404);
  });
});

/**
 * Approving a trade pro's hours CAPTURES the whole deposit, so "deposit already
 * charged" is the normal state of a finished job. Deleting such a project
 * refunds only the unused part to the contractor's card; money paid out for
 * approved work is never touched.
 */
describe('delete project whose deposit was charged', () => {
  // Stripe's view of a captured $1,000 deposit
  const charged = (extra = {}) => ({
    id: 'pi_test_deposit', status: 'succeeded', amount: 100_000, amount_received: 100_000,
    latest_charge: { id: 'ch_test_deposit', amount_refunded: 0 }, ...extra,
  });
  // A paid $400 work order that drew on the deposit (8h × $50 × 1 worker)
  const paidOrder = (c, tp, site, extra = {}) => createWorkHoursOrder({
    contractor: c, tradePro: tp, site, paymentStatus: 'paid', stripePaymentIntentId: 'pi_test_deposit', ...extra,
  });
  const setup = async () => {
    const c = await createContractor();
    const tp = await createTradePro();
    const site = await createSite(c);
    await createDepositMessage({ contractor: c, tradePro: tp, site, minDeposit: 1000 });
    return { c, tp, site };
  };

  it('lists the unused part as a refund, then refunds exactly that and deletes', async () => {
    const { c, tp, site } = await setup();
    await paidOrder(c, tp, site);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(charged());

    const open = await list(c, site);
    expect(open.body.blocking).toBe(false);
    const item = open.body.items.find((i) => i.kind === 'deposit_refund');
    expect(item).toMatchObject({ amount: 600, detail: '$600.00 of the $1000.00 charged', blocking: false });
    expect(open.body.items.some((i) => /held/i.test(i.label))).toBe(false);   // not described as a hold

    expect((await del(c, site)).status).toBe(409);                            // still asks first
    expect(stripeMock.refunds.create).not.toHaveBeenCalled();

    const res = await del(c, site, true);
    expect(res.status).toBe(200);
    expect(res.body.refundedAmount).toBe(600);
    expect(stripeMock.refunds.create).toHaveBeenCalledTimes(1);
    expect(stripeMock.refunds.create.mock.calls[0][0]).toMatchObject({ payment_intent: 'pi_test_deposit', amount: 60_000 });
    expect(stripeMock.paymentIntents.cancel).not.toHaveBeenCalled();          // a charge can't be cancelled
    expect(await Site.findById(site._id)).toBeNull();
  });

  it('a fully used deposit is not an open item — the finished project just deletes', async () => {
    const { c, tp, site } = await setup();
    await paidOrder(c, tp, site, { actual_hours: 20 });                       // 20h × $50 = $1,000
    stripeMock.paymentIntents.retrieve.mockResolvedValue(charged());

    expect((await list(c, site)).body.items).toEqual([]);
    const res = await del(c, site);                                            // no force needed
    expect(res.status).toBe(200);
    expect(res.body.refundedAmount).toBe(0);
    expect(stripeMock.refunds.create).not.toHaveBeenCalled();
  });

  it('work beyond the deposit (overage) never produces a negative or extra refund', async () => {
    const { c, tp, site } = await setup();
    await paidOrder(c, tp, site, { actual_hours: 30 });                       // $1,500 > $1,000 deposit
    stripeMock.paymentIntents.retrieve.mockResolvedValue(charged());

    expect((await del(c, site)).status).toBe(200);
    expect(stripeMock.refunds.create).not.toHaveBeenCalled();
  });

  it('counts what was already refunded — only the remainder goes back', async () => {
    const { c, tp, site } = await setup();
    await paidOrder(c, tp, site);                                              // $400 used
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      charged({ latest_charge: { id: 'ch_test_deposit', amount_refunded: 25_000 } })   // $250 already back
    );

    const res = await del(c, site, true);
    expect(res.status).toBe(200);
    expect(stripeMock.refunds.create.mock.calls[0][0].amount).toBe(35_000);    // 1000 − 400 − 250
  });

  it('nothing is refunded twice once the unused part has gone back', async () => {
    const { c, tp, site } = await setup();
    await paidOrder(c, tp, site);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(
      charged({ latest_charge: { id: 'ch_test_deposit', amount_refunded: 60_000 } })
    );

    expect((await del(c, site)).status).toBe(200);
    expect(stripeMock.refunds.create).not.toHaveBeenCalled();
  });

  it('charged with no work done refunds the whole deposit', async () => {
    const { c, site } = await setup();
    stripeMock.paymentIntents.retrieve.mockResolvedValue(charged());

    const res = await del(c, site, true);
    expect(res.body.refundedAmount).toBe(1000);
    expect(stripeMock.refunds.create.mock.calls[0][0].amount).toBe(100_000);
  });

  it('keeps the project when the refund fails', async () => {
    const { c, tp, site } = await setup();
    await paidOrder(c, tp, site);
    stripeMock.paymentIntents.retrieve.mockResolvedValue(charged());
    stripeMock.refunds.create.mockRejectedValue(new Error('charge_disputed'));

    const res = await del(c, site, true);
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/not deleted/);
    expect(res.body.message).not.toMatch(/charge_disputed/);                   // no raw Stripe text
    expect(await Site.findById(site._id)).not.toBeNull();
  });

  it('keeps the project and moves no money when Stripe cannot be reached', async () => {
    const { c, site } = await setup();
    stripeMock.paymentIntents.retrieve.mockRejectedValue(new Error('network down'));

    const open = await list(c, site);                                          // still lists the deposit
    expect(open.status).toBe(200);
    expect(open.body.items).toHaveLength(1);

    const res = await del(c, site, true);
    expect(res.status).toBe(409);
    expect(await Site.findById(site._id)).not.toBeNull();
    expect(stripeMock.refunds.create).not.toHaveBeenCalled();
    expect(stripeMock.paymentIntents.cancel).not.toHaveBeenCalled();
  });

  it('end to end: approve hours (deposit captured) → the paid project can be deleted', async () => {
    const { c, tp, site } = await setup();
    const pending = await createPendingPaymentMessage({ contractor: c, tradePro: tp, site });

    // Approval captures the hold (mock: requires_capture → captured)
    await request(app).patch(`/api/contractor/payment-approvals/${pending._id}`)
      .set(asContractor(c)).send({ status: 'approved' }).expect(200);

    // The deposit record no longer claims to be a mere hold
    const record = await Message.findOne({ site: site._id, type: 'payment', status: 'deposited' }).lean();
    expect(record.depositStatus).toBe('captured');

    stripeMock.paymentIntents.retrieve.mockResolvedValue(charged());           // Stripe now reports the charge
    const res = await del(c, site, true);
    expect(res.status).toBe(200);                                              // was 409 "refund it in Stripe"
    expect(res.body.refundedAmount).toBe(600);                                 // $1,000 − the $400 job
    expect(await Site.findById(site._id)).toBeNull();
  });
});

describe('trade pros are emailed when a project they were on is deleted', () => {
  const setup = async () => {
    const c = await createContractor({ companyName: 'Ido solutions' });
    const tp = await createTradePro({ fullName: 'Stripe test 2', email: 'pro@example.com' });
    const site = await createSite(c, {
      name: 'Neue Galerie New York', address: '1048 5th Avenue, New York, NY 10028', zip: '10028', city: 'New York',
    });
    tp.bookings.push({ siteId: site._id, siteName: site.name, dates: ['2026-12-01', '2026-12-02'], booking_date: '2026-12-01', status: 'booked' });
    await tp.save();
    await createDepositMessage({ contractor: c, tradePro: tp, site });
    return { c, tp, site };
  };

  it('sends one email per affected pro with dates and the released deposit — never the private name/address', async () => {
    const { c, site } = await setup();
    sendMail.mockClear();

    expect((await del(c, site, true)).status).toBe(200);

    const toPro = sendMail.mock.calls.map(([m]) => m).filter((m) => m.to === 'pro@example.com');
    expect(toPro).toHaveLength(1);
    expect(toPro[0].subject).toBe('Project cancelled — New York · 10028');
    expect(toPro[0].html).toMatch(/Ido solutions/);
    expect(toPro[0].html).toMatch(/Dec 1, 2026/);
    expect(toPro[0].html).toMatch(/Dec 2, 2026/);
    expect(toPro[0].html).toMatch(/deposit that was held for this job has been released/);
    expect(toPro[0].html).not.toMatch(/Neue Galerie|5th Avenue/);
  });

  it('a failed email does not stop the delete', async () => {
    const { c, site } = await setup();
    sendMail.mockRejectedValue(new Error('SMTP down'));

    expect((await del(c, site, true)).status).toBe(200);
    expect(await Site.findById(site._id)).toBeNull();
  });

  it('no email when the project had nothing open', async () => {
    const c = await createContractor();
    const site = await createSite(c);
    sendMail.mockClear();
    expect((await del(c, site)).status).toBe(200);
    expect(sendMail).not.toHaveBeenCalled();
  });
});
