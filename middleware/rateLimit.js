import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

// Rate limiters for the authentication surface (QA finding #2: login, register
// and password-reset had no throttling, leaving them open to brute force,
// credential stuffing and password-reset email bombing).
//
// Hard dependency on purpose: if express-rate-limit is ever missing, boot should
// FAIL rather than silently serve these endpoints unprotected. Keyed on client
// IP — see `app.set('trust proxy', 1)` in app.js so the key is the real client
// behind Render's proxy, not the proxy itself.
//
// Skipped under NODE_ENV=test so the integration suite isn't throttled; the
// limiter is infrastructure behaviour, not business logic under test.
const base = {
  standardHeaders: true,   // RateLimit-* headers
  legacyHeaders:   false,  // no X-RateLimit-*
  skip: () => process.env.NODE_ENV === 'test',
};

const TOO_MANY = { success: false, message: 'Too many attempts — please try again in a few minutes.' };

// Registration: stop account-spam. Per IP. (Its own counter — it used to share
// one with the logins.)
export const authLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit:    10,
  message:  TOO_MANY,
});

// Login: stop password guessing without locking out people who merely share an
// address (an office, a mobile carrier — or everybody, if the proxy setup makes
// all requests look alike). The old rule was 10 requests per address, and
// successful logins counted: ten colleagues signing in used it up.
//   • only FAILED logins count;
//   • 10 failures per address + email — guessing one account's password;
//   • 100 failures per address — one address trying many accounts.
export const LOGIN_FAILS_PER_ACCOUNT = 10;
export const LOGIN_FAILS_PER_IP      = 100;

const loginEmail = (req) => String(req.body?.email ?? '').toLowerCase().trim().slice(0, 200);

export function createLoginLimiters(overrides = {}) {
  const common = {
    ...base,
    windowMs: 15 * 60 * 1000, // 15 minutes
    skipSuccessfulRequests: true,
    message: TOO_MANY,
    ...overrides,
  };
  return [
    rateLimit({ ...common, limit: LOGIN_FAILS_PER_IP }),
    rateLimit({
      ...common,
      limit: LOGIN_FAILS_PER_ACCOUNT,
      keyGenerator: (req) => `${ipKeyGenerator(req.ip)}|${loginEmail(req)}`,
    }),
  ];
}
export const loginLimiter = createLoginLimiters();

// Wallet payout / bank change: the request that can move a trade pro's money and
// that checks their password. Counted per ACCOUNT (not per IP — an attacker with
// a stolen session can rotate IPs), and only failed requests count, so a real
// payout never uses up the allowance but password guessing does. Mount after
// `protect` so req.userId is set.
export const walletLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit:    10,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `wallet:${req.userId}`,
  message:  { success: false, code: 'too_many_attempts', message: 'Too many attempts — please try again in a few minutes.' },
});

// Forgot / reset password: stricter. Each forgot-password sends a real email, so
// this also caps reset-link flooding and inbox bombing of a target address.
export const passwordResetLimiter = rateLimit({
  ...base,
  windowMs: 60 * 60 * 1000, // 1 hour
  limit:    5,
  message:  { success: false, message: 'Too many password-reset requests — please try again later.' },
});

// The public trade search (Contractors Area page, no sign-in): open to anyone,
// so it is capped per visitor.
export const publicSearchLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit:    60,
  message:  { success: false, code: 'too_many_searches', message: 'Too many searches — please try again in a few minutes.' },
});
