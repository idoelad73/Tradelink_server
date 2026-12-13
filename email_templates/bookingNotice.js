// Emails that tell a contractor what a booking is waiting for, right after
// the trade pro approved the request — and again as a reminder while it waits.
//
//   contractorPayDepositEmail      the booking is confirmed; the deposit is not paid yet
//   contractorConfirmWorkersEmail  the trade pro answered; the contractor still has to
//                                  confirm the workers (the deposit is asked after that)
//
// Without these the contractor only saw a number on "Job Applications": an
// approved booking could sit for days with no deposit, no hours and no payment.

// Names are typed by users — never put them into HTML as they are
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const P   = 'color:#475569;font-size:14px;line-height:1.6;margin-bottom:14px';
const BTN = 'display:inline-block;background:#f59e0b;color:#fff;font-weight:700;font-size:14px;text-decoration:none;padding:12px 22px;border-radius:12px';

function shell({ greetingName, headline, bodyHtml }) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:Arial,sans-serif;background:#f8fafc;padding:24px}</style>
</head><body>
<div style="max-width:480px;margin:0 auto;background:#fff;border-radius:20px;overflow:hidden;box-shadow:0 4px 32px rgba(0,0,0,.08)">
  <div style="background:linear-gradient(135deg,#f59e0b,#0ea5e9);padding:28px;text-align:center">
    <h1 style="color:#fff;font-size:22px;font-weight:800;letter-spacing:-.5px">TradeLink</h1>
    <p style="color:rgba(255,255,255,.85);font-size:13px;margin-top:4px">${esc(headline)}</p>
  </div>
  <div style="padding:32px">
    <p style="color:#0f172a;font-size:15px;margin-bottom:14px">Dear ${esc(greetingName)},</p>
    ${bodyHtml}
    <p style="color:#475569;font-size:14px;">BR<br>TradeLink.direct</p>
  </div>
</div>
</body></html>`;
}

const money = (n) => `$${Number(n).toFixed(2)}`;
const jobOf = ({ tradeName, siteName, displayDate }) =>
  `<b>${esc(tradeName || 'The trade professional')}</b>${siteName ? ` at <b>${esc(siteName)}</b>` : ''}${displayDate ? ` for <b>${esc(displayDate)}</b>` : ''}`;

/** The booking is confirmed and waits for the deposit. `reminder` = not the first email about it. */
export function contractorPayDepositEmail({ contractorName, tradeName, siteName, displayDate, workers, amount, link, reminder = false }) {
  const subject = `${reminder ? '⏰ Reminder — deposit' : '💳 Deposit'} needed — ${tradeName || 'your booking'}${displayDate ? ` · ${displayDate}` : ''}`;
  const html = shell({
    greetingName: contractorName ?? 'Contractor',
    headline:     reminder ? 'Reminder — Deposit Not Paid Yet' : 'Booking Approved — Pay the Deposit',
    bodyHtml: `
      <p style="${P}">${reminder ? 'This booking is still waiting for its deposit: ' : 'Good news — your request was approved: '}${jobOf({ tradeName, siteName, displayDate })}${workers ? ` (${Number(workers)} worker${Number(workers) === 1 ? '' : 's'})` : ''}.</p>
      <p style="${P}"><b>Next step: pay the refundable deposit of ${money(amount)}.</b> The trade professional can only log hours and be paid once the deposit is in place.</p>
      <p style="margin-bottom:18px"><a href="${esc(link)}" style="${BTN}">Pay the deposit</a></p>
      <p style="${P}">Open your TradeLink dashboard — the booking is listed under "jobs waiting on a deposit".</p>`,
  });
  return { subject, html };
}

/** The trade pro answered; the contractor still has to confirm the workers. */
// rateChange { from, to }: the trade pro's hourly rate is not the one the contractor
// saw when they sent the request — confirming the booking accepts the new rate.
export function contractorConfirmWorkersEmail({ contractorName, tradeName, siteName, displayDate, workers, link, reminder = false, rateChange = null }) {
  const subject = `${reminder ? '⏰ Reminder — confirm' : '✅ Confirm'} your booking — ${tradeName || 'trade professional'}${displayDate ? ` · ${displayDate}` : ''}`;
  const html = shell({
    greetingName: contractorName ?? 'Contractor',
    headline:     reminder ? 'Reminder — Booking Waiting for You' : 'Your Request Was Answered',
    bodyHtml: `
      <p style="${P}">${jobOf({ tradeName, siteName, displayDate })} ${reminder ? 'is still waiting for your confirmation' : 'said yes'}${workers ? `, offering <b>${Number(workers)} worker${Number(workers) === 1 ? '' : 's'}</b>` : ''}.</p>
${rateChange ? `
      <p style="${P};background:#fffbeb;border:1px solid #fde68a;border-radius:12px;padding:12px">${rateChange.from > 0
        ? `<b>The hourly rate changed since you sent the request:</b> it was ${money(rateChange.from)}/hr and is now <b>${money(rateChange.to)}/hr</b>. Nothing is booked at the new rate unless you confirm it.`
        : `<b>This trade professional had no hourly rate when you sent the request.</b> Their rate is now <b>${money(rateChange.to)}/hr</b>. Nothing is booked at this rate unless you confirm it.`}</p>` : ''}
      <p style="${P}"><b>Next step: confirm the workers${rateChange ? (rateChange.from > 0 ? ' and the new rate' : ' and the rate') : ''} in Job Applications.</b> Right after that you are asked for the deposit; the booking is not final until then.</p>
      <p style="margin-bottom:18px"><a href="${esc(link)}" style="${BTN}">Open Job Applications</a></p>`,
  });
  return { subject, html };
}
