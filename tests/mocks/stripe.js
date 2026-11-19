import { vi } from 'vitest';

/**
 * Controllable fake of `utils/stripe.js`.
 *
 * Defaults describe the happy path (payout-ready account, transfers succeed) so
 * a test only has to override the one call it is actually about. Reach for
 * `stripeMock.accounts.retrieve.mockResolvedValueOnce(...)` to drive a specific
 * Stripe state rather than rewriting the whole object.
 */
export const stripeMock = {
  accounts: {
    retrieve: vi.fn(),
  },
  transfers: {
    create: vi.fn(),
  },
  paymentIntents: {
    create:   vi.fn(),
    retrieve: vi.fn(),
    capture:  vi.fn(),
    cancel:   vi.fn(),
  },
  refunds: {
    create: vi.fn(),
  },
  accountLinks: {
    create: vi.fn(),
  },
  webhooks: {
    // Signature verification is Stripe's job, not ours — tests drive the event
    // payload directly via `stripeWebhookEvent()` below.
    constructEvent: vi.fn(),
  },
};

/** Makes the next webhook POST deliver `event`. */
export function stripeWebhookEvent(event) {
  stripeMock.webhooks.constructEvent.mockReturnValue(event);
}

/** A connected account Stripe considers able to receive payouts. */
export const PAYOUT_READY_ACCOUNT = {
  id:              'acct_ready',
  payouts_enabled: true,
  charges_enabled: true,
};

/** Restores every stripe call to its happy-path default. Called before each test. */
export function resetStripeMock() {
  stripeMock.accounts.retrieve.mockReset().mockResolvedValue(PAYOUT_READY_ACCOUNT);

  stripeMock.transfers.create.mockReset().mockImplementation(async ({ amount }) => ({
    id:     `tr_test_${amount}`,
    amount,
    object: 'transfer',
  }));

  stripeMock.paymentIntents.create.mockReset().mockImplementation(async ({ amount }) => ({
    id:            'pi_test_created',
    amount,
    status:        'succeeded',
    client_secret: 'pi_test_created_secret',
    latest_charge: 'ch_test_created',
  }));

  stripeMock.paymentIntents.retrieve.mockReset().mockResolvedValue({
    id:            'pi_test_deposit',
    status:        'requires_capture',
    amount:        100_000,
    latest_charge: 'ch_test_deposit',
  });

  stripeMock.paymentIntents.capture.mockReset().mockResolvedValue({
    id:            'pi_test_deposit',
    status:        'succeeded',
    latest_charge: 'ch_test_deposit',
  });

  stripeMock.paymentIntents.cancel.mockReset().mockResolvedValue({
    id:     'pi_test_deposit',
    status: 'canceled',
  });

  stripeMock.refunds.create.mockReset().mockImplementation(async ({ payment_intent, amount }) => ({
    id:             `re_test_${amount}`,
    payment_intent,
    amount,
    status:         'succeeded',
  }));

  // No default event — a webhook test must state which one it is sending.
  stripeMock.webhooks.constructEvent.mockReset().mockImplementation(() => {
    throw new Error('No webhook event configured — call stripeWebhookEvent() first');
  });
}

export default stripeMock;
