// Stripe error text is for US, not for the browser.
//
// A raw Stripe message can carry our platform account id, a request id, a
// dashboard link, another customer's object ids or internal parameter names.
// It used to be passed straight into API responses, warnings shown to the
// contractor, the "payout blocked" reason shown to the trade pro, and emails.
//
// Rule: the full error goes to the server log (logStripeError); the user gets
// one of the fixed sentences below, chosen by Stripe's machine-readable `code`.

/** True for an error thrown by the Stripe SDK. */
export const isStripeError = (err) =>
  !!err && ((typeof err.type === 'string' && err.type.startsWith('Stripe')) || typeof err.rawType === 'string');

// Stripe error code → sentence that is safe and useful to show.
const BY_CODE = {
  // bank details
  routing_number_invalid:   'The routing number is not valid. Please check it and try again.',
  account_number_invalid:   'The account number is not valid. Please check it and try again.',
  bank_account_unusable:    'This bank account cannot be used for payouts. Please use a different account.',
  bank_account_declined:    'This bank account cannot be used for payouts. Please use a different account.',
  bank_account_exists:      'This bank account is already saved on your wallet.',
  token_already_used:       'These bank details were already submitted. Please enter them again.',
  token_in_use:             'These bank details were already submitted. Please enter them again.',
  invalid_bank_account_iban: 'The account number is not valid. Please check it and try again.',
  // payouts
  balance_insufficient:     'The money is not available for payout yet. Please try again later.',
  insufficient_funds:       'The money is not available for payout yet. Please try again later.',
  payouts_not_allowed:      'Payouts are not enabled on your wallet yet.',
  payouts_limit_exceeded:   'You have reached today\'s payout limit. Please try again tomorrow.',
  debit_not_authorized:     'Your bank did not accept this payout. Please check your bank account.',
  account_closed:           'Your bank reports this account as closed. Please use a different bank account.',
  no_account:               'Your bank could not find this account. Please check the routing and account numbers.',
  // provider trouble
  rate_limit:               'Our payment provider is busy. Please try again in a moment.',
  lock_timeout:             'Our payment provider is busy. Please try again in a moment.',
};

/**
 * The sentence to show a user for a failed Stripe call. Never contains Stripe's
 * own text.
 *
 * @param err       the error that was caught
 * @param fallback  what to say when the code is unknown (or it isn't a Stripe error)
 */
export function publicStripeMessage(err, fallback = 'Our payment provider could not complete this request. Please try again in a few minutes.') {
  return BY_CODE[err?.code] ?? fallback;
}

/** Full detail for the server log — the only place it belongs. */
export function logStripeError(context, err) {
  console.error(`[stripe] ${context} failed`
    + ` | type=${err?.type ?? err?.name ?? '—'}`
    + ` code=${err?.code ?? '—'}`
    + (err?.decline_code ? ` decline=${err.decline_code}` : '')
    + (err?.param ? ` param=${err.param}` : '')
    + (err?.requestId ? ` request=${err.requestId}` : '')
    + ` | ${err?.message ?? err}`);
}
