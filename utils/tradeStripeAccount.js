import stripe from './stripe.js';
import TradePro from '../models/TradePro.js';
import { primaryTrade, tradesLabel } from './tradeList.js';

/**
 * Trade pro Stripe "wallet" account.
 *
 * Every trade pro gets a Stripe Connect *Custom* account at registration. It is
 * created with no bank account and no SSN — Stripe lets such an account receive
 * transfers straight away (only the bank account is required before a payout;
 * SSN / date of birth only become due at higher earnings). Job payments are
 * transferred into it as work is approved, and payouts are MANUAL: the money
 * stays in the account until the trade pro presses "Payout" in their wallet
 * and gives a bank routing + account number.
 *
 * We store only the account id. Bank numbers are tokenized by Stripe.js in the
 * browser; our server only ever sees the btok_… token.
 */

// Trade → Stripe MCC (merchant category code), so pros never have to pick one
const MCC_BY_TRADE = {
  'Electrician':                '1731',
  'Plumber':                    '1711',
  'HVAC Technician':            '1711',
  'Carpenter':                  '1750',
  'Painter':                    '1731',
  'Roofer':                     '1761',
  'Mason / Bricklayer':         '1741',
  'Flooring Specialist':        '1750',
  'Tile Setter':                '1750',
  'Welder':                     '7389',
  'Landscaper':                 '0780',
  'Pest Control':               '7342',
  'Locksmith':                  '7251',
  'Glazier / Window Installer': '1750',
  'Drywall / Plasterer':        '1750',
  'Insulation Specialist':      '1711',
  'Concrete & Foundation':      '1771',
  'Pool & Spa Technician':      '7389',
  'Solar Panel Installer':      '1731',
  'Garage Door Specialist':     '7699',
  'Handyman':                   '1520',
  'Demolition Contractor':      '1520',
};

// Stripe rejects localhost URLs on business_profile.url
function businessUrl() {
  const url = process.env.CLIENT_URL || '';
  if (!url || /localhost|127\.0\.0\.1/.test(url)) return process.env.STRIPE_BUSINESS_URL || 'https://tradelink.direct';
  return url;
}

// US numbers only, E.164 — anything else is left out rather than failing the account
function usPhone(raw) {
  const d = String(raw ?? '').replace(/\D/g, '');
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith('1')) return `+${d}`;
  return null;
}

function splitName(fullName = '') {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  return { first_name: parts[0] || 'Trade', last_name: parts.slice(1).join(' ') || parts[0] || 'Pro' };
}

function parseDob(dob) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dob ?? ''));
  return m ? { year: +m[1], month: +m[2], day: +m[3] } : null;
}

/**
 * Makes sure the trade pro has a wallet account and returns its id. Idempotent.
 *
 * @param pro   TradePro (needs _id, email, fullName; phone/address/city/state/zip/professionality used when present)
 * @param opts  { ip, userAgent } of the request where the pro accepted Stripe's agreement; { dob } 'YYYY-MM-DD' optional
 */
export async function ensureTradeStripeAccount(pro, { ip, userAgent, dob } = {}) {
  if (pro.stripeAccountId) return pro.stripeAccountId;

  const phone   = usPhone(pro.phone);
  const dobObj  = parseDob(dob);
  const address = pro.address && pro.city && pro.state && pro.zip
    ? { line1: pro.address, city: pro.city, state: String(pro.state).toUpperCase(), postal_code: pro.zip, country: 'US' }
    : null;

  const individual = {
    ...splitName(pro.fullName),
    email: pro.email,
    ...(phone   && { phone }),
    ...(address && { address }),
    ...(dobObj  && { dob: dobObj }),
  };

  const params = {
    type:          'custom',
    country:       'US',
    email:         pro.email,
    business_type: 'individual',
    capabilities:  { transfers: { requested: true } },
    business_profile: {
      // Stripe takes one category: the pro's main trade
      mcc:                 MCC_BY_TRADE[primaryTrade(pro)?.name] ?? '1520',
      url:                 businessUrl(),
      product_description: `${tradesLabel(pro, 'Trade')} services booked through TradeLink`,
    },
    // The pro accepted Stripe's Connected Account Agreement in TradeLink
    tos_acceptance: {
      date: Math.floor(Date.now() / 1000),
      ip:   ip || '127.0.0.1',
      ...(userAgent && { user_agent: String(userAgent).slice(0, 500) }),
    },
    // Money stays in the wallet until the pro presses "Payout"
    settings: { payouts: { schedule: { interval: 'manual' } } },
    individual,
    metadata: { tradeProId: String(pro._id) },
  };

  let account;
  try {
    account = await stripe.accounts.create(params, { idempotencyKey: `trade-wallet-${pro._id}` });
  } catch (err) {
    // A phone/address/DOB Stripe won't accept must not stop the wallet being
    // created — retry with the bare minimum (those details become "eventually due").
    if (!String(err?.param ?? '').startsWith('individual')) throw err;
    console.warn(`[tradeStripeAccount] ${err.param} rejected (${err.message}) — retrying with name + email only`);
    account = await stripe.accounts.create(
      { ...params, individual: { ...splitName(pro.fullName), email: pro.email } },
      { idempotencyKey: `trade-wallet-min-${pro._id}` },
    );
  }

  await TradePro.findByIdAndUpdate(pro._id, { stripeAccountId: account.id });
  return account.id;
}
