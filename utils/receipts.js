import { primaryTrade } from './tradeList.js';
import { tradeOfUntagged } from './bookedTrade.js';
import TradeProModel from '../models/TradePro.js';

/** The trade of an order that carries none (see utils/bookedTrade.js) — or null. */
async function tradeOfOldOrder(order, tradePro, { siteId, contractorId }) {
  try {
    if (!tradePro?._id || !order?.date) return null;
    const pro = await TradeProModel.findById(tradePro._id).select('trades professionality hourlyRate bookings').lean();
    if (!pro) return null;
    return await tradeOfUntagged(pro, { siteId, contractorId, date: order.date, rate: order.hourly_rate ?? null });
  } catch { return null; }   // a receipt is never held up by this
}
import Counter from '../models/Counter.js';
import Receipt from '../models/Receipt.js';
import WorkHoursOrder from '../models/WorkHoursOrder.js';
import { deliverMailWarning } from './safeMail.js';
import { contractorReceiptEmail, tradeReceiptEmail, DIRECT_BOOKING_LABEL } from '../email_templates/paymentReceipt.js';
import { contractorReceiptPdf, tradeReceiptPdf } from '../email_templates/receiptPdf.js';

const PLATFORM_FEE_PERCENT = parseFloat(process.env.STRIPE_PLATFORM_FEE_PERCENT ?? '0');

/** Next number in the per-type sequence, e.g. C000007 / T000007. */
export async function nextReceiptNumber(type) {
  const prefix    = type === 'contractor' ? 'C' : 'T';
  const counterId = `${type}_receipt`;
  const counter   = await Counter.findOneAndUpdate(
    { _id: counterId },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  return prefix + String(counter.seq).padStart(6, '0');
}

/** "Monday, March 2, 2026" from a YYYY-MM-DD string. */
export function formatReceiptDate(date) {
  if (!date) return '—';
  return new Date(date + 'T12:00:00').toLocaleDateString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  });
}

/**
 * Issues one receipt end to end: writes the ledger row, renders the PDF, emails
 * it, then records on the row what actually happened.
 *
 * The number is allocated because the payout settled, so the document is owed
 * whether or not it reaches anyone — but the row must not silently imply it was
 * delivered. `emailedAt` stays null and `deliveryError` carries the reason, so a
 * resend pass has something to select on.
 *
 * A PDF failure downgrades to an email without the attachment rather than
 * costing the recipient their notice entirely; the body says so and quotes the
 * receipt number.
 *
 * @returns {Promise<{ ok: boolean, skipped?: boolean, error?: string }>}
 */
export async function issueReceipt({ receiptDoc, to, stage, filename, buildPdf, buildEmail, warnings }) {
  const receipt = await Receipt.create(receiptDoc);

  let pdf = null;
  try {
    pdf = await buildPdf();
  } catch (pdfErr) {
    console.error(`[receipt ${receipt.receipt_number}] PDF generation failed: ${pdfErr.message}`);
    warnings?.push({ stage: `${stage}_pdf`, message: pdfErr.message });
  }

  const result = await deliverMailWarning({
    to,
    stage,
    build: () => ({
      ...buildEmail({ pdfAttached: !!pdf, receiptNumber: receipt.receipt_number }),
      ...(pdf ? { attachments: [{ filename, content: pdf }] } : {}),
    }),
  }, warnings);

  await Receipt.findByIdAndUpdate(receipt._id, {
    emailedAt:     result.ok ? new Date() : null,
    deliveryError: result.error ?? (result.skipped ? 'no recipient address' : null),
    pdfAttached:   result.ok && !!pdf,
  });

  return result;
}

/**
 * Issues BOTH receipts for a settled order — the contractor's and the trade
 * pro's — and emails them.
 *
 * This is the single entry point for receipt issuance. There used to be two
 * implementations: the approval flow produced numbered receipts backed by ledger
 * rows, while the Stripe webhook sent a numberless PDF and wrote nothing to the
 * ledger at all, so the record a contractor ended up with depended on which
 * payment route they happened to take. Both callers now come through here.
 *
 * Idempotent per order: a receipt number is a permanent accounting artefact, so
 * an order that already has receipts is never given a second set — whichever
 * flow gets there first wins and the other becomes a no-op.
 *
 * @returns {Promise<{ skipped: boolean, contractor?: object, trade?: object }>}
 */
export async function issueOrderReceipts({
  order,
  contractor,
  tradePro,
  site,
  siteId,
  orderSum,
  feeDollars,
  payoutAmount,
  feePercent = PLATFORM_FEE_PERCENT,
  warnings,
}) {
  // Per side: an order never gets a second contractor receipt or a second
  // trade receipt. (It used to be "any receipt at all": when the first was
  // saved and the second failed, the second was never issued.)
  const issuedTypes = await Receipt.distinct('receipt_type', { order_id: order._id });
  const needContractor = !issuedTypes.includes('contractor');
  const needTrade      = !issuedTypes.includes('trade');
  if (!needContractor && !needTrade) {
    console.log(`[receipts] order ${order._id} already has its receipts — not issuing again`);
    return { skipped: true };
  }

  const tradeName       = tradePro?.fullName        ?? 'Trade Pro';
  // The trade this job was for (a pro may offer several)
  // An order saved before orders recorded their trade: worked out from the
  // bookings of that day and the rate it was paid at (it used to be the pro's
  // MAIN trade, also for a job in their other one).
  const tradeProfession = order.trade_professionality
    || await tradeOfOldOrder(order, tradePro, { siteId: siteId ?? site?._id ?? null, contractorId: contractor?._id ?? null })
    || primaryTrade(tradePro)?.name || '—';
  // A Quick Search job has no project. The receipt used to carry "—" for the
  // project and the address, so the emails were titled "Payment Receipt — — —".
  const siteName        = site?.name    || DIRECT_BOOKING_LABEL;
  const siteAddress     = site?.address || '';
  const displayDate     = formatReceiptDate(order.date);

  // Shared by the email bodies and the PDFs.
  const receiptFields = {
    contractorName: contractor?.companyName ?? '—',
    tradeName,
    // which of the pro's trades the job was for — on the PDF and in the subject
    tradeProfession: tradeProfession === '—' ? null : tradeProfession,
    siteName,
    displayDate,
    actualHours: order.actual_hours,
    workersNo:   order.workers_no,
    hourlyRate:  order.hourly_rate,
    orderSum,
    feePercent,
    feeDollars,
  };

  // Shared by both ledger rows — they describe the same job.
  const receiptBase = {
    order_id:              order._id,
    contractor_id:         contractor?._id ?? null,
    trade_id:              tradePro?._id   ?? null,
    site_id:               siteId ?? site?._id ?? null,
    contractor_name:       contractor?.companyName ?? '—',
    trade_name:            tradeName,
    trade_professionality: tradeProfession,
    site_name:             siteName,
    site_address:          siteAddress,
    date:                  order.date,
    actual_hours:          order.actual_hours,
    workers_no:            order.workers_no,
    hourly_rate:           order.hourly_rate,
    order_sum:             orderSum,
    fee_sum:               feeDollars,
    payment_sum:           payoutAmount,
    paymentStatus:         'paid',
  };

  // Delivered independently — neither party's receipt may depend on the other's
  // address existing or their send succeeding.
  const contractorReceiptNo = needContractor ? await nextReceiptNumber('contractor') : null;
  const contractorResult = !needContractor ? { ok: true, skipped: true } : await issueReceipt({
    receiptDoc: { ...receiptBase, receipt_number: contractorReceiptNo, receipt_type: 'contractor' },
    to:         contractor?.email,
    stage:      'contractor_receipt_email',
    filename:   `TradeLink-Receipt-${contractorReceiptNo}.pdf`,
    buildPdf:   () => contractorReceiptPdf({ ...receiptFields, receiptNumber: contractorReceiptNo }),
    buildEmail: (flags) => contractorReceiptEmail({ ...receiptFields, ...flags }),
    warnings,
  });

  // Same format, but shows their payout rather than the full order sum.
  const tradeReceiptNo = needTrade ? await nextReceiptNumber('trade') : null;
  const tradeResult = !needTrade ? { ok: true, skipped: true } : await issueReceipt({
    receiptDoc: { ...receiptBase, receipt_number: tradeReceiptNo, receipt_type: 'trade' },
    to:         tradePro?.email,
    stage:      'trade_receipt_email',
    filename:   `TradeLink-Receipt-${tradeReceiptNo}.pdf`,
    buildPdf:   () => tradeReceiptPdf({ ...receiptFields, payoutAmount, receiptNumber: tradeReceiptNo }),
    buildEmail: (flags) => tradeReceiptEmail({ ...receiptFields, payoutAmount, ...flags }),
    warnings,
  });

  return { skipped: false, contractor: contractorResult, trade: tradeResult };
}

/**
 * Issues the receipts for an order whose payout was completed LATER than the
 * approval — delivered from the trade pro's Wallet (settleOwedTransfers).
 *
 * At approval, a payout that could not be sent (or was only partly sent) gets a
 * plain notice instead of a receipt, and that notice promises: "You'll receive
 * your receipt automatically once it does". Nothing kept that promise — the
 * money was delivered later and neither side ever got a receipt for the job.
 *
 * Loads the order itself, so the caller only needs the id. Issues only for an
 * order that is now recorded as paid, and (through issueOrderReceipts) never a
 * second set. Never throws: a receipt problem must not fail the payout request
 * that triggered it — the receipt rows record what was and wasn't delivered.
 *
 * @returns {Promise<{ skipped: boolean, contractor?: object, trade?: object }>}
 */
export async function issueReceiptsForPaidOrder(orderId) {
  try {
    const order = await WorkHoursOrder.findById(orderId)
      .populate('contractor_id', 'companyName email')
      .populate('trade_id',      'fullName professionality email trades hourlyRate')
      .populate('site_id',       'name address')
      .lean();
    if (!order || order.paymentStatus !== 'paid') return { skipped: true };
    const receiptsDone = () => WorkHoursOrder.updateOne({ _id: orderId }, { receiptsPending: false });

    const orderSum     = order.order_sum   ?? 0;
    const payoutAmount = order.payment_sum ?? 0;
    const feeDollars   = order.fee_sum ?? parseFloat((orderSum - payoutAmount).toFixed(2));

    const issued = await issueOrderReceipts({
      order,
      contractor: order.contractor_id,
      tradePro:   order.trade_id,
      site:       order.site_id,
      orderSum,
      feeDollars,
      payoutAmount,
    });

    // Both receipts are on record now — nothing left to retry
    await receiptsDone();
    if (issued.skipped) return issued;
    // Same meaning as in the approval flow: the contractor's receipt went out.
    if (issued.contractor?.ok && !issued.contractor.skipped) await WorkHoursOrder.findByIdAndUpdate(orderId, { receiptSent: true });
    console.log(`[receipts] order ${orderId} paid from the wallet — receipts: contractor=${issued.contractor?.ok ? 'sent' : 'NOT sent'} trade=${issued.trade?.ok ? 'sent' : 'NOT sent'}`);
    return issued;
  } catch (err) {
    console.error(`[receipts] could not issue receipts for order ${orderId}: ${err.message}`);
    return { skipped: true, failed: true };
  }
}

/**
 * Tries again for orders that were paid from the Wallet but whose receipts
 * could not be issued at that moment (a database or mail hiccup). The order was
 * already 'paid' by then and nothing ever looked at it again, so the receipt was
 * lost for good. Such orders carry `receiptsPending`; this runs when the trade
 * pro opens the wallet or presses Payout, and when either side opens Receipts.
 *
 * Never throws. At most `limit` orders per call.
 *
 * @param filter  e.g. { trade_id } or { contractor_id }
 * @returns {Promise<number>} how many orders were retried
 */
export async function retryPendingReceipts(filter, limit = 10) {
  try {
    const pending = await WorkHoursOrder.find({ ...filter, paymentStatus: 'paid', receiptsPending: true })
      .select('_id').limit(limit).lean();
    for (const o of pending) await issueReceiptsForPaidOrder(o._id);
    return pending.length;
  } catch (err) {
    console.error(`[receipts] retry pass failed: ${err.message}`);
    return 0;
  }
}
