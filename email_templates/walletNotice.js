// Security notices for the trade pro wallet. Sent to the account's own email
// whenever the payout bank account is added or changed, and whenever money is
// paid out — so a change the owner did not make cannot go unnoticed.

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const P = 'color:#475569;font-size:14px;line-height:1.6;margin-bottom:14px';
const ALERT = 'background:#fef2f2;border:1px solid #fecaca;border-radius:12px;padding:12px 14px;color:#b91c1c;font-size:13px;line-height:1.6;margin-bottom:14px';

function shell({ greetingName, headline, accent, bodyHtml }) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:Arial,sans-serif;background:#f8fafc;padding:24px}</style>
</head><body>
<div style="max-width:480px;margin:0 auto;background:#fff;border-radius:20px;overflow:hidden;box-shadow:0 4px 32px rgba(0,0,0,.08)">
  <div style="background:${accent};padding:28px;text-align:center">
    <h1 style="color:#fff;font-size:22px;font-weight:800;letter-spacing:-.5px">TradeLink</h1>
    <p style="color:rgba(255,255,255,.85);font-size:13px;margin-top:4px">${headline}</p>
  </div>
  <div style="padding:32px">
    <p style="color:#0f172a;font-size:15px;margin-bottom:14px">Dear ${esc(greetingName || 'trade professional')},</p>
    ${bodyHtml}
    <p style="color:#475569;font-size:14px;">BR<br>TradeLink.direct</p>
  </div>
</div>
</body></html>`;
}

const bankLabel = ({ bankName, last4 }) => `${bankName ? `${esc(bankName)} ` : ''}ending ••${esc(last4 ?? '????')}`;

const when = (date = new Date()) =>
  `${date.toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' })} (New York time)`;

const NOT_YOU = `<p style="${ALERT}"><b>Wasn't you?</b> Someone may have access to your account. Reset your TradeLink password right away (use "Forgot password" on the login page) and contact TradeLink support.</p>`;

// The payout bank account was added or replaced.
export function walletBankChangedEmail({ tradeName, bank, replaced, at }) {
  const subject = replaced
    ? '🔐 Your TradeLink payout bank account was changed'
    : '🔐 A payout bank account was added to your TradeLink wallet';
  const html = shell({
    greetingName: tradeName,
    headline:     replaced ? 'Payout bank account changed' : 'Payout bank account added',
    accent:       'linear-gradient(135deg,#0ea5e9,#6366f1)',
    bodyHtml: `
      <p style="${P}">${replaced
        ? 'The bank account your TradeLink wallet pays out to was <b>changed</b>.'
        : 'A bank account was <b>added</b> to your TradeLink wallet for payouts.'}</p>
      <p style="${P}">Payouts now go to: <b>${bankLabel(bank ?? {})}</b><br>When: ${esc(when(at))}</p>
      ${NOT_YOU}
      <p style="${P}">If you made this change, no action is needed.</p>`,
  });
  return { subject, html };
}

// Money left the wallet for the bank account.
export function walletPayoutSentEmail({ tradeName, amount, bank, arrivalDate, at }) {
  const amt = `$${Number(amount ?? 0).toFixed(2)}`;
  const subject = `💸 Payout of ${amt} sent from your TradeLink wallet`;
  const html = shell({
    greetingName: tradeName,
    headline:     'Payout sent',
    accent:       'linear-gradient(135deg,#22c55e,#0ea5e9)',
    bodyHtml: `
      <p style="${P}">A payout of <b>${amt}</b> was sent from your TradeLink wallet to your bank account <b>${bankLabel(bank ?? {})}</b>.</p>
      <p style="${P}">When: ${esc(when(at))}${arrivalDate ? `<br>Expected in your bank by: ${esc(arrivalDate)}` : ''}</p>
      ${NOT_YOU}`,
  });
  return { subject, html };
}

// Money finished clearing at Stripe and can now be paid out.
export function walletMoneyReadyEmail({ tradeName, amount, walletUrl }) {
  const amt = `$${Number(amount ?? 0).toFixed(2)}`;
  const subject = `💰 ${amt} is ready to pay out from your TradeLink wallet`;
  const html = shell({
    greetingName: tradeName,
    headline:     'Money ready to pay out',
    accent:       'linear-gradient(135deg,#0ea5e9,#f59e0b)',
    bodyHtml: `
      <p style="${P}">Good news — your earnings have cleared. <b>${amt}</b> is now available in your TradeLink wallet.</p>
      <p style="${P}">Open your wallet and press <b>Payout</b> to send it to your bank (usually arrives in 1–2 business days).</p>
      ${walletUrl ? `<p style="text-align:center;margin:22px 0"><a href="${esc(walletUrl)}" style="display:inline-block;background:#0ea5e9;color:#fff;font-weight:700;text-decoration:none;padding:12px 26px;border-radius:12px">Open my wallet</a></p>` : ''}`,
  });
  return { subject, html };
}
