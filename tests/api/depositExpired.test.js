import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import WorkHoursOrder from '../../models/WorkHoursOrder.js';
import Message        from '../../models/Message.js';
import { stripeMock } from '../mocks/stripe.js';
import {
  createContractor, createTradePro, createSite,
  createPendingPaymentMessage, createDepositMessage, asContractor,
} from '../helpers/factories.js';

// A card hold (manual-capture PaymentIntent) only lasts ~7 days. When the work
// is approved after that, Stripe has already cancelled the hold — there is
// nothing to capture, so the full amount must be charged now instead of the
// trade pro silently never being paid.

const url = (id) => `/api/contractor/payment-approvals/${id}`;
// 8h × $50 × 1 worker = $400; 10% fee (tests/setup.js) ⇒ $360 payout
const ORDER_SUM = 400;
const PAYOUT    = 360;

let contractor, trade, pending;

const EXPIRED_HOLD = { id: 'pi_test_deposit', status: 'canceled', cancellation_reason: 'automatic', amount: 1_000_000 };

async function setup({ savedCard = false } = {}) {
  contractor = await createContractor({
    companyName: 'Acme Builders',
    ...(savedCard ? { stripeCustomerId: 'cus_test', stripeDefaultPaymentMethod: 'pm_test_saved' } : {}),
  });
  trade   = await createTradePro({ fullName: 'Pat Tradesman', hourlyRate: 50 });
  const site = await createSite(contractor, { name: 'Downtown Tower' });
  await createDepositMessage({ contractor, tradePro: trade, site, minDeposit: 10_000 });
  pending = await createPendingPaymentMessage({ contractor, tradePro: trade, site, actualHours: 8, workersNo: 1 });
}

const approve = (body = {}) =>
  request(app).patch(url(pending._id)).set(asContractor(contractor)).send({ status: 'approved', ...body });

describe('Payment approval after the deposit hold expired', () => {
  beforeEach(() => {
    // Any other id is the contractor's completed payment for THIS request — the
    // approval now verifies amount, payer and job with Stripe before accepting it.
    stripeMock.paymentIntents.retrieve.mockImplementation(async (id) =>
      id === 'pi_test_deposit'
        ? EXPIRED_HOLD
        : {
            id, status: 'succeeded', latest_charge: 'ch_test_created',
            amount: ORDER_SUM * 100, amount_received: ORDER_SUM * 100,
            metadata: { contractorId: String(contractor._id), paymentRequestId: String(pending._id) },
          });
  });

  describe('with a saved card', () => {
    beforeEach(() => setup({ savedCard: true }));

    it('charges the full amount off-session and pays the trade pro from that charge', async () => {
      const res = await approve();
      expect(res.status).toBe(200);

      // Never tries to capture the dead hold
      expect(stripeMock.paymentIntents.capture).not.toHaveBeenCalled();

      // Charges the whole order, not just an "overage"
      expect(stripeMock.paymentIntents.create).toHaveBeenCalledWith(expect.objectContaining({
        amount: ORDER_SUM * 100, off_session: true, payment_method: 'pm_test_saved',
      }));

      // One transfer: the full payout net of the platform fee, funded by the new charge
      expect(stripeMock.transfers.create).toHaveBeenCalledOnce();
      expect(stripeMock.transfers.create).toHaveBeenCalledWith(expect.objectContaining({
        amount: PAYOUT * 100, source_transaction: 'ch_test_created',
      }));

      const order = await WorkHoursOrder.findOne().lean();
      expect(order.paymentStatus).toBe('paid');
    });

    it('marks the deposit record as expired', async () => {
      await approve();
      const dep = await Message.findOne({ type: 'payment', status: 'deposited' }).lean();
      expect(dep.depositStatus).toBe('expired');
    });
  });

  describe('without a saved card', () => {
    beforeEach(() => setup());

    it('asks the contractor to pay the full amount, explaining the hold expired', async () => {
      const res = await approve();

      expect(res.status).toBe(402);
      expect(res.body).toMatchObject({ needsOverage: true, overageAmount: ORDER_SUM, reason: 'deposit_expired' });
      // Nothing approved or paid yet
      expect(await WorkHoursOrder.countDocuments()).toBe(0);
      expect(stripeMock.transfers.create).not.toHaveBeenCalled();
    });

    it('pays the trade pro once the contractor has paid in the popup', async () => {
      const res = await approve({ overagePiId: 'pi_test_popup' });

      expect(res.status).toBe(200);
      expect(stripeMock.transfers.create).toHaveBeenCalledOnce();
      expect(stripeMock.transfers.create).toHaveBeenCalledWith(expect.objectContaining({
        amount: PAYOUT * 100, source_transaction: 'ch_test_created',
      }));
    });
  });
});

describe('Payment approval when the deposit cannot be charged for another reason', () => {
  // N4 — this used to answer "approved" (with a warning): the work order was
  // created and the request deleted BEFORE the capture, nothing ever tried the
  // capture again, the trade pro was never paid, and the contractor could
  // neither approve again (404) nor delete the project. Now nothing is approved
  // until the deposit is really charged, and the contractor can simply retry.
  it('approves nothing when the deposit cannot be charged, and says so', async () => {
    await setup();
    stripeMock.paymentIntents.capture.mockRejectedValueOnce(new Error('card declined on capture'));

    const res = await approve();

    expect(res.status).toBe(502);
    expect(res.body.code).toBe('deposit_capture_failed');
    expect(res.body.message).toMatch(/nothing was approved/i);
    expect(stripeMock.transfers.create).not.toHaveBeenCalled();
    expect(await WorkHoursOrder.countDocuments()).toBe(0);
    // the request is still there, waiting — not deleted, not stuck "in progress"
    const still = await Message.findById(pending._id).lean();
    expect(still).toMatchObject({ type: 'payment', status: 'pending' });
    expect(still.processingAt ?? null).toBeNull();
  });

  it('…and the next attempt goes through: charged once, paid once', async () => {
    await setup();
    stripeMock.paymentIntents.capture.mockRejectedValueOnce(new Error('card declined on capture'));
    expect((await approve()).status).toBe(502);

    const res = await approve();

    expect(res.status).toBe(200);
    expect(res.body.warnings).toBeUndefined();
    expect(stripeMock.transfers.create).toHaveBeenCalledOnce();
    expect(stripeMock.transfers.create).toHaveBeenCalledWith(expect.objectContaining({
      amount: PAYOUT * 100, source_transaction: 'ch_test_deposit',
    }));
    expect(await WorkHoursOrder.countDocuments()).toBe(1);
    expect(await WorkHoursOrder.findOne().lean()).toMatchObject({ paymentStatus: 'paid', transferred_sum: PAYOUT });
    expect(await Message.findById(pending._id)).toBeNull();
  });
});
