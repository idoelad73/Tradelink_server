import { stripeMock } from '../mocks/stripe.js';

/**
 * A small in-memory Stripe for the money tests: PaymentIntents keep their state
 * between calls, so a test can follow one card hold through capture, partial
 * capture and refund — and one extra payment through "created → paid → reused".
 *
 *   const stripe = useStripeLedger();
 *   stripe.add('pi_dep', { status: 'requires_capture', amount: 72_000 });
 *   stripe.pay('pi_new_1');                 // the contractor pays in the popup
 *   stripe.get('pi_dep').refunded           // cents refunded so far
 *
 * Every call still goes through `stripeMock`, so the usual
 * `expect(stripeMock.paymentIntents.create)…` assertions keep working.
 */
export function useStripeLedger() {
  const pis = new Map();
  let seq = 0;

  const view = (pi, { expand = [] } = {}) => {
    const charge = pi.charge
      ? (expand.includes('latest_charge') ? { id: pi.charge, amount_refunded: pi.refunded } : pi.charge)
      : null;
    return {
      id: pi.id, status: pi.status, amount: pi.amount,
      amount_capturable: pi.status === 'requires_capture' ? pi.amount : 0,
      amount_received:   pi.status === 'succeeded' ? pi.received : 0,
      latest_charge:     charge,
      client_secret:     `${pi.id}_secret`,
      payment_method:    pi.payment_method ?? null,
      payment_method_types: ['card'],
      metadata:          pi.metadata ?? {},
    };
  };
  const must = (id) => {
    const pi = pis.get(id);
    if (!pi) throw new Error(`No such payment_intent: '${id}'`);
    return pi;
  };

  const api = {
    /** Puts a PaymentIntent into Stripe as it stands. */
    add(id, { status = 'requires_capture', amount, metadata = {}, ...rest } = {}) {
      pis.set(id, {
        id, status, amount, metadata, refunded: 0,
        received: status === 'succeeded' ? amount : 0,
        charge:   status === 'succeeded' ? `ch_${id}` : null,
        ...rest,
      });
      return id;
    },
    get: (id) => pis.get(id),
    ids: () => [...pis.keys()],
    /** The cardholder authorises a deposit hold in the popup. */
    authorize(id) { Object.assign(must(id), { status: 'requires_capture', payment_method: 'pm_card' }); },
    /** The cardholder completes a normal payment in the popup. */
    pay(id) { const pi = must(id); Object.assign(pi, { status: 'succeeded', received: pi.amount, charge: `ch_${id}` }); },
    set(id, patch) { Object.assign(must(id), patch); },
  };

  stripeMock.paymentIntents.create.mockImplementation(async (params) => {
    const id = `pi_new_${++seq}`;
    const paidNow = params.confirm && params.off_session;
    pis.set(id, {
      id, amount: params.amount, metadata: params.metadata ?? {}, refunded: 0,
      status:   paidNow ? 'succeeded' : 'requires_payment_method',
      received: paidNow ? params.amount : 0,
      charge:   paidNow ? `ch_${id}` : null,
      manual:   params.capture_method === 'manual',
    });
    return view(pis.get(id));
  });
  stripeMock.paymentIntents.retrieve.mockImplementation(async (id, opts) => view(must(id), opts));
  stripeMock.paymentIntents.capture.mockImplementation(async (id, opts = {}) => {
    const pi = must(id);
    if (pi.status !== 'requires_capture') throw new Error(`This PaymentIntent could not be captured (status ${pi.status})`);
    const take = opts.amount_to_capture ?? pi.amount;
    if (take > pi.amount) throw new Error('amount_to_capture is greater than the authorised amount');
    Object.assign(pi, { status: 'succeeded', received: take, charge: `ch_${id}` });
    return view(pi);
  });
  stripeMock.paymentIntents.cancel.mockImplementation(async (id) => {
    const pi = must(id);
    if (pi.status === 'succeeded') throw new Error('A succeeded PaymentIntent cannot be cancelled');
    pi.status = 'canceled';
    return view(pi);
  });
  stripeMock.refunds.create.mockImplementation(async ({ payment_intent, amount }) => {
    const pi = must(payment_intent);
    const back = amount ?? (pi.received - pi.refunded);
    if (pi.status !== 'succeeded' || back > pi.received - pi.refunded) throw new Error('Refund is greater than the unrefunded amount');
    pi.refunded += back;
    return { id: `re_${payment_intent}_${back}`, payment_intent, amount: back, status: 'succeeded' };
  });

  return api;
}
