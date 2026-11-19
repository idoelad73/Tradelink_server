// Sent to each trade pro affected when a contractor deletes a project that
// still had open items (see utils/siteOpenItems.js + deleteSite): they were
// booked on it, had an accepted/approved arrangement, or a deposit was held for
// their work. The project is named "City · ZIP" — what trade pros see — never
// by the contractor's private project name or street address.

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const P = 'color:#475569;font-size:13px;line-height:1.6;margin-bottom:13px';

function fmtDate(key) {
  const d = new Date(`${key}T12:00:00`);
  return Number.isNaN(d.getTime())
    ? key
    : d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

export function tradeProjectCancelledEmail({ tradeName, contractorName, siteLabel, dates = [], depositReleased = false }) {
  const who = contractorName ? `<strong>${esc(contractorName)}</strong>` : 'The contractor';
  const dateRows = dates.length
    ? `<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px 14px;margin-bottom:13px">
        <p style="color:#64748b;font-size:10.5px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;margin-bottom:6px">Removed from your schedule</p>
        ${dates.map((d) => `<p style="color:#0f172a;font-size:13px;margin:2px 0">📅 ${esc(fmtDate(d))}</p>`).join('')}
      </div>`
    : '';
  const deposit = depositReleased
    ? `<p style="${P}">The deposit that was held for this job has been released — no payment will be made for it.</p>`
    : '';

  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:Arial,sans-serif;background:#f8fafc;padding:20px;-webkit-text-size-adjust:100%}
@media only screen and (max-width:480px){body{padding:10px !important}.tl-body{padding:20px 16px !important}}</style>
</head><body>
<div style="width:100%;max-width:480px;margin:0 auto;background:#fff;border-radius:20px;overflow:hidden;box-shadow:0 4px 32px rgba(0,0,0,.08)">
  <div style="background:linear-gradient(135deg,#f97316,#f59e0b);padding:26px 24px;text-align:center">
    <h1 style="color:#fff;font-size:21px;font-weight:800;letter-spacing:-.5px">TradeLink</h1>
    <p style="color:rgba(255,255,255,.9);font-size:12.5px;margin-top:4px">Project cancelled</p>
  </div>
  <div class="tl-body" style="padding:26px 24px">
    <p style="color:#0f172a;font-size:14px;margin-bottom:13px">Dear ${esc(tradeName || 'trade professional')},</p>
    <p style="${P}">${who} has cancelled the project in <strong>${esc(siteLabel)}</strong>. Your booking for it has been removed, so you don't need to go to the site.</p>
    ${dateRows}
    ${deposit}
    <p style="${P}">Those days are free again on your TradeLink schedule — you can look for other jobs in <strong>Find a Job</strong>.</p>
    <p style="${P}">BR<br>TradeLink.direct</p>
  </div>
</div>
</body></html>`;

  return { subject: `Project cancelled — ${siteLabel}`, html };
}
