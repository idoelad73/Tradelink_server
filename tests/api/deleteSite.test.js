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

  it('force refuses when a deposit was already charged (needs a refund)', async () => {
    const c = await createContractor();
    const tp = await createTradePro();
    const site = await createSite(c);
    await createDepositMessage({ contractor: c, tradePro: tp, site });
    stripeMock.paymentIntents.retrieve.mockResolvedValueOnce({ id: 'pi_test_deposit', status: 'succeeded' });

    const res = await del(c, site, true);
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/already been charged/);
    expect(await Site.findById(site._id)).not.toBeNull();
    expect(stripeMock.paymentIntents.cancel).not.toHaveBeenCalled();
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
