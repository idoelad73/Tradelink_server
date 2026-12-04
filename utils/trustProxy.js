// How many reverse proxies sit in front of this server.
//
// The login / sign-up limits are counted per client address (req.ip). Express
// works that address out from the X-Forwarded-For header and must be told how
// many proxies to trust: too FEW and every user appears to come from the same
// proxy address — one shared limit for everybody; too MANY and a client can
// fake its address.
//
//   TRUST_PROXY=1      one proxy (Render alone) — the default
//   TRUST_PROXY=2      two (e.g. Cloudflare in front of Render)
//   TRUST_PROXY=false  none (the server is reached directly)
// A list of addresses / subnets is also accepted, as Express does.
export function trustProxySetting(value = process.env.TRUST_PROXY) {
  const text = String(value ?? '').trim();
  if (text === '') return 1;
  if (/^\d+$/.test(text)) return Number(text);
  if (/^(false|off|no)$/i.test(text)) return false;
  // "true" would trust ANY X-Forwarded-For value: a client could then pick its
  // own address and never be limited. Not accepted — one proxy is used instead.
  if (/^(true|on|yes)$/i.test(text)) return 1;
  return text;
}

/** How many addresses the X-Forwarded-For header lists (0 = no header). */
export function forwardedCount(req) {
  const header = req.headers?.['x-forwarded-for'];
  if (!header) return 0;
  return String(header).split(',').filter((part) => part.trim()).length;
}

/**
 * Logs ONCE, on the first request that came through a proxy, how many
 * addresses the proxy chain reported next to the configured number — so a
 * wrong TRUST_PROXY shows up in the server log instead of as "users are locked
 * out together". Only the count is logged, never an address.
 */
export function proxyCheck({ log = console.log, enabled = process.env.NODE_ENV === 'production' } = {}) {
  let done = !enabled;
  return (req, _res, next) => {
    if (!done) {
      const count = forwardedCount(req);
      if (count > 0) {
        done = true;
        const setting = req.app.get('trust proxy');
        const note = typeof setting === 'number' && count > setting
          ? ' More addresses than trusted proxies: if every request shows this, raise TRUST_PROXY to that number (the login limit is otherwise shared between users).'
          : '';
        log(`[proxy] first proxied request: X-Forwarded-For lists ${count} address(es); TRUST_PROXY = ${setting}.${note}`);
      }
    }
    next();
  };
}
