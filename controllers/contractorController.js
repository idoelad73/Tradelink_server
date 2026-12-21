import mongoose from 'mongoose';
import Contractor from '../models/Contractor.js';
import Site, { findDuplicateTradeName } from '../models/Site.js';
import { exactCaseInsensitive } from '../utils/escapeRegex.js';
import { receiptIdFilter, receiptTextFilter } from '../utils/receiptFilters.js';
import { retryPendingReceipts } from '../utils/receipts.js';
import TradeGrade, { GRADE_NAMES_MAP } from '../models/TradeGrade.js';
import { parseGrade, normaliseReviewText, sanitisePhotoUrls, canEditGrade } from '../utils/gradeValidation.js';
import { deliverMail, deliverMailWarning } from '../utils/safeMail.js';
import { issueOrderReceipts } from '../utils/receipts.js';

// A 400 the central errorHandler passes through with this exact message.
const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });

// Normalises incoming tradesNeeded — accepts string array OR {name,assigned} object array
function normalizeTrades(raw) {
  let arr = raw;
  if (!Array.isArray(arr)) {
    try {
      arr = JSON.parse(raw);
    } catch {
      throw badRequest('tradesNeeded must be a JSON array');
    }
    if (!Array.isArray(arr)) throw badRequest('tradesNeeded must be a JSON array');
  }

  // One slot per trade (case-insensitive) — see findDuplicateTradeName in
  // models/Site.js. Checked here too so the contractor gets a precise message
  // rather than the schema validator's generic one.
  const dup = findDuplicateTradeName(arr.map((t) => (typeof t === 'string' ? { name: t } : t)));
  if (dup) throw badRequest(`"${dup}" is listed more than once — each trade can only appear once per project`);

  return arr.map((t) =>
    typeof t === 'string'
      ? {
          name: t, assigned: false,
          budgetType: null, maxAmount: null, totalHours: null, totalWorkingHrs: null,
          requiredDate: null, workers_no: null, rateComment: '',
        }
      : {
          name:            t.name,
          assigned:        t.assigned        ?? false,
          tradeProId:      t.tradeProId      ?? null,
          budgetType:      t.budgetType      ?? null,
          maxAmount:       t.maxAmount       ?? null,
          totalHours:      t.totalHours      ?? null,
          totalWorkingHrs: t.totalWorkingHrs ?? null,   // ← was silently dropped before
          requiredDate:    t.requiredDate    ?? null,
          workers_no:      t.workers_no      ?? t.workersNeeded ?? null,
          // This whitelist is exhaustive — anything missing here is dropped on
          // save, so new tradesNeeded fields must be added in both places.
          rateComment:     t.rateComment     ?? '',
        }
  );
}
import TradePro from '../models/TradePro.js';
import Message from '../models/Message.js';
import WorkHoursOrder from '../models/WorkHoursOrder.js';
import Receipt from '../models/Receipt.js';
import { uploadPhoto } from '../utils/cloudinary.js';
import { geocodeAddress, geocodeZip, locateAddress } from '../utils/geocode.js';
import { cleanTradeName as cleanSearchedTrade } from '../utils/tradeName.js';
import { offersTrade } from '../utils/tradeList.js';
import { resolveSiteLocation } from '../utils/siteLocation.js';
import { getSiteOpenItems, releaseSiteOpenItems, notifyTradeProsProjectCancelled } from '../utils/siteOpenItems.js';
import { siteLocationLabel } from '../utils/siteLocation.js';
import { getWorkersCommitted } from '../utils/workerSlots.js';
import { trySyncRateExplanations, tryDeleteRateExplanationsForSite } from '../utils/rateExplanations.js';
import { RATE_EXPLANATION_TYPE } from '../models/Message.js';
import jwt from 'jsonwebtoken';
import stripe from '../utils/stripe.js';
import { contractorApprovalPendingEmail, tradePayoutBlockedEmail } from '../email_templates/approvalNotice.js';
import { contractorDepositHeldEmail, tradeDepositHeldEmail } from '../email_templates/depositHeld.js';
import { verifyCanReceiveTransfers } from '../utils/payoutReadiness.js';
import { validHourlyRate, NO_RATE_MESSAGE } from '../utils/hourlyRate.js';
import { bookedTradesByDay, dayOpenForTrade } from '../utils/bookedTrade.js';
import { approvedOrderForJob, otherRequestBeingApproved, tradeOfHoursRequest, minimumHoursFor } from '../utils/workLogJob.js';
import { proTrades, primaryTrade, tradesLabel, rateFor, bookedTradeName, offersTradeFilter, rateForTradeExpr, withTrades, bookingPro } from '../utils/tradeList.js';
import { bookingStep, rateChange } from '../utils/bookingFlow.js';
import { validJobHours, findTradeWithoutHours, HOURS_REQUIRED_MESSAGE, NO_HOURS_MESSAGE } from '../utils/jobHours.js';
import { verifyOveragePayment, inspectStoredOveragePayment, releaseOveragePayment, OVERAGE_NOT_VERIFIED_MESSAGE } from '../utils/overagePayment.js';
import { logStripeError } from '../utils/stripeErrors.js';
import { splitDepositCents, findDepositFor, depositAccount, siblingsRemainingCents, setDepositReturned, toCents } from '../utils/depositLedger.js';
import { BOOKING_TYPES, DEPOSIT_HELD } from '../utils/depositLedger.js';
import { requireText } from '../utils/requiredText.js';
import { parseExpertise, cleanExpertise, EXPERTISE_MESSAGE } from '../utils/expertise.js';
import { searchRadius } from '../utils/searchRadius.js';

const TRADES_REQUIRED_MESSAGE = 'A project needs at least one trade.';

// What the two sides are told when Stripe refuses a step of the payout. Stripe's
// own error text goes to the server log only (see utils/stripeErrors.js) — these
// sentences are also saved on the order and emailed.
const TRANSFER_FAILED_FOR_CONTRACTOR = 'The payment provider could not send this payment to the trade professional. The work is approved and the amount is still owed — TradeLink will deliver it.';
const TRANSFER_FAILED_FOR_TRADE      = 'Our payment provider could not deliver this payment to your wallet yet. It is still owed to you and will be delivered the next time you press Payout in your Wallet.';

// Approval answers that mean "nothing was approved — try again" (each has a `code`)
const JOB_ALREADY_PAID_MESSAGE = 'The hours for this job were already approved and paid. This is a second request for the same job — reject it; nothing is charged.';
const NO_RATE_FOR_JOB_MESSAGE  = 'This request has no hourly rate: the trade professional no longer lists this trade. Reject it and ask them to add the trade back in Trade Info and send the hours again.';
const APPROVAL_IN_PROGRESS_MESSAGE = 'This request is already being processed. Please wait a moment — it will not be paid twice.';
const AMOUNT_CHANGED_MESSAGE       = 'The amount for these hours has changed since you opened the page. Nothing was approved — please check the new total and approve again.';
const DEPOSIT_CHECK_FAILED_MESSAGE = 'We could not check your deposit with the payment provider right now. Nothing was approved — please try again in a moment.';
const CAPTURE_FAILED_MESSAGE       = 'Your deposit could not be charged by the payment provider right now. Nothing was approved — please try again in a moment.';
const PAYMENT_PROCESSING_MESSAGE   = 'Your payment for this job is still being processed. Nothing was approved yet — please try again in a minute.';

// An approval holds its lock on the request for at most this long; after that a
// new attempt may take over (the first one died half-way).
const APPROVAL_LOCK_MS = 2 * 60 * 1000;
// Stripe refuses card charges below $0.50
const STRIPE_MIN_CHARGE_CENTS = 50;

const PLATFORM_FEE_PERCENT = parseFloat(process.env.STRIPE_PLATFORM_FEE_PERCENT ?? '0');


// GET /api/contractor/me
// Returns contractor profile + count of sites
export async function getMe(req, res, next) {
  try {
    const contractor = await Contractor.findById(req.userId).populate('sites', 'name type status');
    res.json({ contractor });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/contractor/me
export async function updateMe(req, res, next) {
  try {
    const { companyName, phone, address, expertise } = req.body;
    const updates = {};
    // Company, phone and address are mandatory: spaces-only is not a value
    const required = {};
    if (companyName !== undefined) required.companyName = [companyName, 'Company name'];
    if (phone       !== undefined) required.phone       = [phone, 'Phone'];
    if (address     !== undefined) required.address     = [address, 'Address'];
    const checked = requireText(required);
    if (checked.error) return res.status(400).json(checked.error);
    Object.assign(updates, checked.values);

    // Expertise: at least one, as at sign-up. Text that is not a list used to
    // crash this request (a server error); an empty list used to be saved.
    if (expertise !== undefined) {
      const list = parseExpertise(expertise);
      if (list === null) return res.status(400).json({ code: 'expertise_invalid', message: 'expertise must be a JSON array' });
      const cleaned = cleanExpertise(list);
      if (!cleaned.length) return res.status(400).json({ code: 'expertise_required', message: EXPERTISE_MESSAGE });
      updates.expertise = cleaned;
    }

    const contractor = await Contractor.findByIdAndUpdate(
      req.userId,
      updates,
      { new: true, runValidators: true }
    ).populate('sites', 'name type status');

    res.json({ contractor });
  } catch (err) {
    next(err);
  }
}

// POST /api/contractor/sites
// Creates site, stores full details, and pushes ref onto contractor.sites
export async function createSite(req, res, next) {
  try {
    const { name, type, tradesNeeded, notes } = req.body;

    // Location: ZIP (required) + optional city — see utils/siteLocation.js
    const loc = await resolveSiteLocation(req.body, { required: true });
    if (loc.error) return res.status(400).json({ message: loc.error });

    let photo;
    if (req.file) {
      const result = await uploadPhoto(req.file.buffer, 'tradelink/sites');
      photo = result.secure_url;
    }

    const tradesArr = tradesNeeded ? normalizeTrades(tradesNeeded) : [];
    // A project needs at least one trade (the Add Project screen requires it)
    if (!tradesArr.length) {
      return res.status(400).json({ code: 'trades_required', message: TRADES_REQUIRED_MESSAGE });
    }

    // Every trade needs its job hours — the deposit is workers × rate × hours.
    const noHours = findTradeWithoutHours(tradesArr);
    if (noHours !== null) {
      return res.status(400).json({ code: 'job_hours_required', tradeName: noHours, message: HOURS_REQUIRED_MESSAGE(noHours) });
    }

    // Create the site document
    const site = await Site.create({
      contractor: req.userId,
      name, type,
      ...loc.fields,
      tradesNeeded: tradesArr,
      notes: notes || '',
      photo,
    });

    // Maintain bidirectional reference on contractor
    await Contractor.findByIdAndUpdate(req.userId, { $push: { sites: site._id } });
    // Non-fatal: the project exists now. Failing here used to return 500 for a
    // site that WAS created, so a retry produced a duplicate project.
    await trySyncRateExplanations(site);

    res.status(201).json({ site });
  } catch (err) {
    next(err);
  }
}

// GET /api/contractor/sites
// Returns all sites for the authenticated contractor with full details
export async function getSites(req, res, next) {
  try {
    const sites = await Site.find({ contractor: req.userId }).sort({ createdAt: -1 });

    // Find all confirmed deposit messages for this contractor
    const depositedMsgs = await Message.find({
      contractor: req.userId,
      type:       'payment',
      status:     'deposited',
    }).select('site tradeName min_deposit').lean();

    // Fast lookup: "siteId::tradeName" → { held, amount }
    const heldMap = new Map(
      depositedMsgs.map(m => [`${m.site}::${m.tradeName}`, m.min_deposit ?? null])
    );

    // Approved bookings that still have no deposit — e.g. a second pro of the
    // same trade booked after the first one's deposit. Such a trade is not
    // "deposit held" yet, so the dashboard asks for the missing deposit.
    const unpaid = await Message.find({
      contractor:    req.userId,
      site:          { $ne: null },
      type:          { $in: BOOKING_TYPES },
      status:        'approved',
      depositStatus: { $nin: DEPOSIT_HELD },
    }).select('site tradeName').lean();
    const unpaidKeys = new Set(unpaid.map(m => `${m.site}::${m.tradeName}`));

    const sitesWithDeposit = sites.map(s => {
      const obj = s.toObject();
      obj.tradesNeeded = (obj.tradesNeeded || []).map(tr => {
        const key = `${obj._id}::${tr.name}`;
        return {
          ...tr,
          depositHeld:   heldMap.has(key) && !unpaidKeys.has(key),
          depositAmount: heldMap.get(key) ?? null,
        };
      });
      return obj;
    });

    res.json({ sites: sitesWithDeposit });
  } catch (err) {
    next(err);
  }
}

// GET /api/contractor/sites/:id
export async function getSite(req, res, next) {
  try {
    const site = await Site.findOne({ _id: req.params.id, contractor: req.userId });
    if (!site) return res.status(404).json({ message: 'Site not found' });
    res.json({ site });
  } catch (err) {
    next(err);
  }
}

const LOCKED_TRADE_FIELDS = ['budgetType', 'maxAmount', 'totalHours', 'workers_no', 'requiredDate'];
const TRADE_BOOKED_MESSAGE = (name) =>
  `${name} is already booked, so it can't be changed or removed. Contact the trade pro first if the job has to change.`;

// Trades (lower-case names) on a project that already have a booked pro
async function bookedTradeNames(siteId, contractorId, trades = []) {
  const names = new Set(trades.filter((t) => t.assigned).map((t) => t.name?.toLowerCase()));
  const msgs = await Message.find({ site: siteId, contractor: contractorId, type: { $in: BOOKING_TYPES }, status: 'approved' })
    .select('tradeName tradePro').populate('tradePro', 'professionality trades hourlyRate').lean();
  for (const m of msgs) {
    const n = (m.tradeName || primaryTrade(m.tradePro)?.name || '').toLowerCase();
    if (n) names.add(n);
  }
  return names;
}

// PATCH /api/contractor/sites/:id
export async function updateSite(req, res, next) {
  try {
    const { name, type, tradesNeeded, notes, status } = req.body;
    const updates = {};
    if (name         !== undefined) updates.name    = name;
    if (type         !== undefined) updates.type    = type;
    if (notes        !== undefined) updates.notes   = notes;
    if (status       !== undefined) updates.status  = status;
    if (tradesNeeded !== undefined) {
      updates.tradesNeeded = normalizeTrades(tradesNeeded);
      // …and keeps at least one: Manage Trades could save an empty list
      if (!updates.tradesNeeded.length) {
        return res.status(400).json({ code: 'trades_required', message: TRADES_REQUIRED_MESSAGE });
      }

      // Every new or edited trade needs its job hours (deposit = workers × rate
      // × hours). A trade that was saved without hours before this rule and is
      // sent back unchanged is let through — see utils/jobHours.js.
      const before = await Site.findOne({ _id: req.params.id, contractor: req.userId }).select('tradesNeeded').lean();
      if (!before) return res.status(404).json({ message: 'Site not found' });
      const noHours = findTradeWithoutHours(updates.tradesNeeded, before.tradesNeeded);
      if (noHours !== null) {
        return res.status(400).json({ code: 'job_hours_required', tradeName: noHours, message: HOURS_REQUIRED_MESSAGE(noHours) });
      }

      // A trade with a booked pro is locked: its date, hours, workers and budget
      // are what the pro agreed to and what the deposit was priced on.
      const locked = await bookedTradeNames(req.params.id, req.userId, before.tradesNeeded);
      const changed = (before.tradesNeeded || []).find((old) => {
        if (!locked.has(old.name?.toLowerCase())) return false;
        const now = updates.tradesNeeded.find((t) => t.name?.toLowerCase() === old.name.toLowerCase());
        if (!now) return true;
        // Booked before job hours were required: the hours (and their budget)
        // can still be added — the deposit can't be priced without them. The
        // date and workers the pro agreed to stay locked.
        const fields = Number(old.totalHours) > 0 ? LOCKED_TRADE_FIELDS : ['workers_no', 'requiredDate'];
        return fields.some((f) => String(now[f] ?? '') !== String(old[f] ?? ''));
      });
      if (changed) {
        return res.status(409).json({ code: 'trade_booked', tradeName: changed.name, message: TRADE_BOOKED_MESSAGE(changed.name) });
      }
    }

    // ZIP / city / address changed — re-geocode so location.coordinates doesn't go stale.
    // A ZIP/city-only edit keeps the stored street address, so the exact
    // street-level point is kept rather than replaced by the ZIP centre.
    let locInput = req.body;
    if ((req.body.zip !== undefined || req.body.city !== undefined) && !req.body.address) {
      const current = await Site.findOne({ _id: req.params.id, contractor: req.userId }).select('address').lean();
      if (current?.address) locInput = { ...req.body, address: current.address };
    }
    const loc = await resolveSiteLocation(locInput, { required: false });
    if (loc.error) return res.status(400).json({ message: loc.error });
    if (loc.fields) Object.assign(updates, loc.fields);

    if (req.file) {
      const result = await uploadPhoto(req.file.buffer, 'tradelink/sites');
      updates.photo = result.secure_url;
    }

    const site = await Site.findOneAndUpdate(
      { _id: req.params.id, contractor: req.userId },
      updates,
      { new: true, runValidators: true }
    );
    if (!site) return res.status(404).json({ message: 'Site not found' });
    if (tradesNeeded !== undefined) await trySyncRateExplanations(site);
    res.json({ site });
  } catch (err) {
    next(err);
  }
}

// PUT /api/contractor/sites/:id/rate-comment  { tradeName, text }
// Add / edit the contractor's rate explanation for one trade slot. Empty text deletes it.
// Allowed at any time — the slot does not have to be open.
export async function updateRateComment(req, res, next) {
  try {
    const tradeName = String(req.body.tradeName ?? '').trim();
    const text      = String(req.body.text ?? '').trim();
    if (!tradeName)         return res.status(400).json({ message: 'tradeName is required' });
    if (text.length > 1000) return res.status(400).json({ message: 'Comment is too long (max 1000 characters)' });

    // Case-insensitive, like every other trade-name lookup in the app (bookings,
    // worker counts). Trade names are unique per site ignoring case, so this
    // can match at most one slot. Escaped so the name is matched literally.
    const site = await Site.findOneAndUpdate(
      { _id: req.params.id, contractor: req.userId, 'tradesNeeded.name': exactCaseInsensitive(tradeName) },
      { $set: { 'tradesNeeded.$.rateComment': text } },
      { new: true, runValidators: true }
    );
    if (!site) return res.status(404).json({ message: 'Trade not found on this project' });

    // Non-fatal: the comment is saved on the site (the source of truth).
    await trySyncRateExplanations(site);
    res.json({ site });
  } catch (err) {
    next(err);
  }
}

// DELETE /api/contractor/sites/:id/rate-comment?tradeName=Painter
export async function deleteRateComment(req, res, next) {
  req.body = { tradeName: req.query.tradeName, text: '' };
  return updateRateComment(req, res, next);
}

// DELETE /api/contractor/sites/:id
// GET /api/contractor/sites/:id/open-items
// What is still open on a project (bookings, deposit holds, unpaid work) —
// shown to the contractor before deleting it. See utils/siteOpenItems.js.
export async function getSiteOpenItemsHandler(req, res, next) {
  try {
    const site = await Site.findOne({ _id: req.params.id, contractor: req.userId }).select('tradesNeeded').lean();
    if (!site) return res.status(404).json({ message: 'Site not found' });
    res.json(await getSiteOpenItems(site));
  } catch (err) {
    next(err);
  }
}

// DELETE /api/contractor/sites/:id[?force=1]
// Without force: refuses (409 + the open-items list) when anything is still open.
// With force: releases deposit holds, removes bookings and open arrangements,
// then deletes — unless a trade pro is still owed money (blocking items).
export async function deleteSite(req, res, next) {
  try {
    const existing = await Site.findOne({ _id: req.params.id, contractor: req.userId }).select('tradesNeeded address zip city type').lean();
    if (!existing) return res.status(404).json({ message: 'Site not found' });

    const open = await getSiteOpenItems(existing);
    if (open.blocking) {
      return res.status(409).json({
        message: 'A trade professional is still owed money on this project — approve or reject their hours and settle payments first.',
        ...open,
      });
    }
    if (open.items.length && req.query.force !== '1') {
      return res.status(409).json({ message: 'This project still has open items.', ...open });
    }

    let refundedCents = 0;
    if (open.items.length) {
      try {
        ({ refundedCents } = await releaseSiteOpenItems(existing._id));
      } catch (err) {
        if (err.statusCode === 409) return res.status(409).json({ message: err.message, ...open });
        throw err;
      }
    }

    const site = await Site.findOneAndDelete({ _id: req.params.id, contractor: req.userId });
    if (!site) return res.status(404).json({ message: 'Site not found' });

    // Remove the reference from contractor.sites
    await Contractor.findByIdAndUpdate(req.userId, { $pull: { sites: site._id } });
    await tryDeleteRateExplanationsForSite(site._id);

    // Tell the affected trade pros — after the delete, never blocking it
    if (open.items.length) {
      const contractor = await Contractor.findById(req.userId).select('companyName').lean();
      await notifyTradeProsProjectCancelled(open.items, {
        contractorName: contractor?.companyName,
        siteLabel:      siteLocationLabel(existing),
      });
    }

    res.json({
      message:  'Site deleted',
      released: open.items.length,
      // Unused part of a charged deposit sent back to the contractor's card (0 if none)
      refundedAmount: refundedCents / 100,
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/contractor/sites/:siteId/workers-left?tradeName=Painter&date=2026-06-22
// Returns how many worker slots remain for a trade+date on a specific site
export async function getWorkersLeft(req, res, next) {
  try {
    const { siteId } = req.params;
    const { tradeName, date } = req.query;
    if (!tradeName || !date)
      return res.status(400).json({ message: 'tradeName and date are required' });

    const site = await Site.findById(siteId).select('tradesNeeded').lean();
    if (!site) return res.status(404).json({ message: 'Site not found' });

    const tradeEntry    = site.tradesNeeded?.find((t) => t.name?.toLowerCase() === String(tradeName).toLowerCase());
    const workersNeeded = tradeEntry?.workers_no ?? null;

    // workers_no is a fixed total — remaining slots are computed live against
    // everyone already approved for this site+trade.
    const alreadyApproved = await getWorkersCommitted(siteId, tradeName);

    // No workers number on the trade = no limit, exactly as askAvailability and
    // the three approval handlers treat it. It used to be read as 0 here, so
    // every search card for such a trade said "Slots Full" and no trade pro
    // could be contacted.
    if (workersNeeded == null) {
      return res.json({ workersNeeded: null, workersOffered: alreadyApproved, workersLeft: null, isFull: false });
    }

    const workersLeft = Math.max(0, workersNeeded - alreadyApproved);
    res.json({ workersNeeded, workersOffered: alreadyApproved, workersLeft, isFull: workersLeft <= 0 });
  } catch (err) {
    next(err);
  }
}

// POST /api/contractor/trade-pros/:tradeId/ask-availability
// Sends an availability-request email to the trade professional
export const UNANSWERED_REQUEST_MS = 24 * 60 * 60 * 1000;
export async function askAvailability(req, res, next) {
  try {
    const { date, siteName, siteAddress = '', lang = 'en', siteId,
            tradeName = '', workersOffered: rawWorkers, totalHours: rawHours, sourceSiteId } = req.body;
    // For direct search (no site) the contractor specifies workers+hours upfront;
    // for site-based requests the trade pro determines workers via the site slot.
    const workersOffered = siteId ? 1 : Math.max(1, parseInt(rawWorkers) || 1);
    const totalHours     = (!siteId && rawHours) ? parseFloat(rawHours) : null;
    console.log(`[askAvailability] date=${date} siteId=${siteId||'(direct)'} workersOffered=${workersOffered} totalHours=${totalHours}`);
    if (!date) return res.status(400).json({ message: 'date is required' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date)) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
      return res.status(400).json({ code: 'date_invalid', message: 'The date of this request is not valid.' });
    }

    // Direct (no-project) request: the hours come from the contractor here and
    // nowhere else. Without them the deposit can never be calculated.
    if (!siteId && !validJobHours(totalHours)) {
      return res.status(400).json({ code: 'job_hours_required', message: 'Enter the number of job hours for this request. The hours are needed to calculate the deposit.' });
    }

    // ── Check worker slots before doing anything else ─────────────────────
    // workers_no is a fixed total set by the contractor — remaining capacity
    // is computed live from already-approved messages for this site+trade.
    if (siteId) {
      // A project request is only for one of THIS contractor's own projects,
      // and only for a trade the project still lists. A results page kept open
      // (or a saved search run again days later) could still send a request
      // for a trade that was removed from the project meanwhile: it was saved
      // as a booking request with no slot, no hours and no limit on workers.
      const site = await Site.findOne({ _id: siteId, contractor: req.userId }).select('tradesNeeded').lean();
      if (!site) {
        return res.status(404).json({ code: 'project_not_found', message: 'This project was not found. It may have been deleted.' });
      }
      if (tradeName) {
        const tradeEntry = site.tradesNeeded?.find((t) => t.name?.toLowerCase() === String(tradeName).toLowerCase());
        if (!tradeEntry) {
          return res.status(409).json({
            code:    'trade_not_on_project',
            message: `This project no longer lists ${tradeName}. Add the trade to the project again, or use Quick Search.`,
          });
        }
        const workersNeeded = tradeEntry.workers_no ?? null;

        if (workersNeeded != null) {
          const alreadyApproved = await getWorkersCommitted(siteId, tradeName);
          if (alreadyApproved >= workersNeeded) {
            return res.status(409).json({ slotsFull: true, message: 'All worker slots are filled for this trade and date.' });
          }
        }
      }
    }

    const pro = await TradePro.findById(req.params.tradeId).select('fullName email professionality photo hourlyRate trades');
    if (!pro) return res.status(404).json({ message: 'Trade professional not found' });
    // The trade this request is for — the one searched for (the pro may offer several)
    const askedTrade = bookedTradeName(pro, tradeName);
    // …and only a trade the pro offers. A results page kept open after the
    // pro took the trade off their list could still send the request: it was
    // saved, could never be approved (no rate for it), and the pro was told to
    // "set your hourly rate".
    if (tradeName && !offersTrade(pro, tradeName)) {
      return res.status(409).json({
        code:      'trade_not_offered',
        tradeName: String(tradeName),
        message:   `${pro.fullName} no longer offers ${tradeName}. Please search again.`,
      });
    }

    // Duplicate check — same contractor + trade pro + site + date
    if (siteId) {
      // …and the same trade: the pro may be asked for two of their trades that day
      const existing = await Message.findOne({
        tradePro:      req.params.tradeId,
        contractor:    req.userId,
        site:          siteId,
        requestedDate: date,
        tradeName:     { $in: [askedTrade, null, ''] },
      });
      if (existing) {
        return res.status(409).json({
          duplicate: true,
          proName:          pro.fullName,
          proProfessionality: tradesLabel(pro),
          proPhoto:         pro.photo || null,
        });
      }
    } else {
      // Quick Search / free search (no project): this check did not exist, so
      // a second click, or the same search run again, asked the same pro for
      // the same trade and day twice — two bookings and two deposits for one
      // job. A request that was rejected or cancelled can be sent again.
      // A request the pro has not answered for a day is closed here, so the
      // contractor can ask again (nothing else could ever close it, and it
      // blocked that pro, day and trade for good).
      await Message.updateMany({
        tradePro: req.params.tradeId, contractor: req.userId, site: null, requestedDate: date,
        type: 'availability', status: 'pending', createdAt: { $lt: new Date(Date.now() - UNANSWERED_REQUEST_MS) },
        tradeName: { $in: [exactCaseInsensitive(askedTrade || ''), null, ''] },
      }, { $set: { status: 'rejected' } });
      const existing = await Message.findOne({
        tradePro:      req.params.tradeId,
        contractor:    req.userId,
        site:          null,
        requestedDate: date,
        type:          { $in: ['availability', 'worker_offer', 'approval'] },
        status:        { $in: ['pending', 'approved'] },
        tradeName:     { $in: [exactCaseInsensitive(askedTrade || ''), null, ''] },
      }).select('_id').lean();
      if (existing) {
        return res.status(409).json({
          duplicate: true,
          code:      'already_asked',
          message:   `You already asked ${pro.fullName} for ${askedTrade || 'this trade'} on this day.`,
          proName:          pro.fullName,
          proProfessionality: tradesLabel(pro),
          proPhoto:         pro.photo || null,
        });
      }
    }

    // Direct request: remember the project it was searched from — only one of
    // THIS contractor's own projects is accepted
    let sourceSite = null;
    if (!siteId && sourceSiteId && mongoose.isValidObjectId(sourceSiteId)) {
      const own = await Site.exists({ _id: sourceSiteId, contractor: req.userId });
      if (own) sourceSite = own._id;
    }

    // Create message record + increment counter (site is optional for direct searches)
    await Message.create({
      tradePro:       req.params.tradeId,
      site:           siteId || null,
      sourceSite,
      contractor:     req.userId,
      requestedDate:  date,
      tradeName:      askedTrade,
      workersOffered,
      totalHours,
      // The rate the contractor is asking at (0 = the trade pro has none yet).
      // If the trade pro's rate is a different one when they say yes, the
      // contractor confirms it first.
      // (the pro's rate for THIS trade)
      rateAtRequest:  rateFor(pro, askedTrade) ?? 0,
      status:         'pending',
      type:           'availability',
      senderType:     'contractor',
    });
    await TradePro.findByIdAndUpdate(req.params.tradeId, {
      $inc: { availabilityMessages: 1 },
    });

    console.log(`[askAvailability] ✓ Email sent to ${pro.email} for date ${date}`);
    res.json({ message: 'Availability request sent successfully.' });
  } catch (err) {
    console.error('[askAvailability] ERROR:', err.message);
    next(err);
  }
}

// GET /api/contractor/notifications
// Returns approved availability messages for this contractor (status is the only truth)
export async function getNotifications(req, res, next) {
  try {
    // Only show availability requests the contractor sent that were approved by the trade pro
    // (senderType:'contractor' + type:'availability' + status:'approved' = trade pro clicked the email link)
    const notifications = await Message.find({
      contractor:  req.userId,
      type:        'availability',
      senderType:  'contractor',
      status:      'approved',
    })
      .populate('tradePro', 'fullName professionality photo trades hourlyRate')
      .populate('site',     'name')
      .sort({ updatedAt: -1 })
      .lean();
    res.json({ notifications: notifications.map((n) => ({ ...n, tradePro: bookingPro(n.tradePro, n.tradeName) })) });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/contractor/notifications/read  (kept for API compatibility, no-op)
export async function markNotificationsRead(req, res, next) {
  res.json({ ok: true });
}

// GET /api/contractor/sites/:id/work-plan
// Returns all trade pros booked to this site (primary: tradepros.bookings.siteId query;
// augmented with slot details from site.tradesNeeded for date/budget).
export async function getWorkPlan(req, res, next) {
  try {
    const siteId = req.params.id;

    const [site, bookedPros] = await Promise.all([
      Site.findOne({ _id: siteId, contractor: req.userId })
        .select('name tradesNeeded')
        .lean(),
      TradePro.find({ 'bookings.siteId': siteId })
        .select('fullName professionality hourlyRate bookings trades')
        .lean(),
    ]);

    if (!site) return res.status(404).json({ message: 'Site not found' });

    // Map tradeProId → assigned slot for date + budget lookup
    const slotByProId = {};
    for (const slot of site.tradesNeeded ?? []) {
      if (slot.tradeProId) slotByProId[String(slot.tradeProId)] = slot;
    }

    // A pro can hold two jobs on the project (Painter and Electrician): one
    // row each, with that job's own hours, workers, rate and date. It used to
    // be one row per pro — the second job was missing from the plan and from
    // its budget total.
    const slotOf = (name) => (site.tradesNeeded ?? []).find((t) => name && t.name?.toLowerCase() === String(name).toLowerCase());
    const jobs = bookedPros.flatMap((pro) => {
      const here = pro.bookings.filter((b) => String(b.siteId) === String(siteId));
      const seen = new Set();
      return here.filter((b) => {
        const key = String(b.tradeName ?? '').toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).map((booking) => ({ pro, booking }));
    });

    const rows = jobs.map(({ pro, booking }) => {
      // The trade this job is for: the booking's own, else the slot the pro fills
      const slot       = slotOf(booking.tradeName) ?? (booking.tradeName ? undefined : slotByProId[String(pro._id)]);
      // Use booking values first — they are snapshotted at approval time and are authoritative.
      // slot.workers_no can be 0 (decremented as workers are assigned) so must not be used as primary.
      const totalHours = booking?.totalHours ?? slot?.totalHours ?? null;
      const workersNo  = booking?.workers_no || slot?.workers_no || 1;
      const trade      = booking.tradeName || slot?.name || primaryTrade(pro)?.name || null;
      const rate       = rateFor(pro, trade);
      const total      = (totalHours && rate) ? parseFloat((workersNo * totalHours * rate).toFixed(2)) : null;

      return {
        professionality: trade,
        tradeName:       pro.fullName,
        tradeProId:      String(pro._id),
        date:            slot?.requiredDate ?? booking?.dates?.[0] ?? '—',
        workers_no:      workersNo,
        totalHours,
        hourlyRate:      rate,
        budgetTotal:     total,   // workers_no × totalHours × hourlyRate
      };
    });

    res.json({ siteName: site.name, rows });
  } catch (err) {
    next(err);
  }
}

// POST /api/contractor/sites/:id/work-plan/request-date
// Checks trade pro availability for a new date, then sends an availability request (same as askAvailability)
export async function requestWorkPlanDate(req, res, next) {
  try {
    const { tradeName, requiredDate, lang = 'en' } = req.body;
    if (!tradeName || !requiredDate) return res.status(400).json({ message: 'tradeName and requiredDate are required' });

    const site = await Site.findOne({ _id: req.params.id, contractor: req.userId })
      .select('name address tradesNeeded')
      .lean();
    if (!site) return res.status(404).json({ message: 'Site not found' });

    const tradeEntry = site.tradesNeeded?.find(t => t.name?.toLowerCase() === tradeName.toLowerCase());
    if (!tradeEntry?.tradeProId) return res.status(400).json({ message: 'No trade pro assigned to this trade' });

    const pro = await TradePro.findById(tradeEntry.tradeProId)
      .select('fullName email professionality photo busyDays bookings hourlyRate trades')
      .lean();
    if (!pro) return res.status(404).json({ message: 'Trade professional not found' });

    // ── Availability check ─────────────────────────────────────────────────────
    const isBusy   = pro.busyDays?.includes(requiredDate);
    // Booked that day for ANOTHER of their trades is fine; for this one it isn't
    const isBooked = !dayOpenForTrade(await bookedTradesByDay(pro), requiredDate, tradeEntry.name);
    if (isBusy || isBooked) {
      return res.status(409).json({ notAvailable: true, tradeName: pro.fullName });
    }

    // ── Send availability request — same logic as askAvailability ──────────────
    const contractor = await Contractor.findById(req.userId).select('companyName').lean();
    const companyName = contractor?.companyName || 'Your contractor';

    const locale      = lang === 'es' ? 'es-ES' : 'en-US';
    const displayDate = new Date(requiredDate + 'T12:00:00').toLocaleDateString(locale, {
      year: 'numeric', month: 'long', day: 'numeric',
    });

    await Message.create({
      tradePro:      pro._id,
      site:          site._id || req.params.id,
      contractor:    req.userId,
      requestedDate: requiredDate,
      // Without the trade name the pro's calendar could not tell that this
      // request and the worker offer that follows it are the same job, and
      // showed the day twice (one "pending", one "booked").
      tradeName:     tradeEntry.name,
      rateAtRequest: rateFor(pro, tradeEntry.name) ?? 0,
      status:        'pending',
      type:          'availability',
      senderType:    'contractor',
    });
    await TradePro.findByIdAndUpdate(pro._id, { $inc: { availabilityMessages: 1 } });

    res.json({ ok: true, tradeName: pro.fullName });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/contractor/sites/:id/work-plan  — update requiredDate for a trade
export async function updateWorkPlanDate(req, res, next) {
  try {
    const { tradeName, requiredDate } = req.body;
    if (!tradeName) return res.status(400).json({ message: 'tradeName required' });
    const result = await Site.updateOne(
      { _id: req.params.id, contractor: req.userId, 'tradesNeeded.name': tradeName },
      { $set: { 'tradesNeeded.$.requiredDate': requiredDate ?? null } }
    );
    if (result.matchedCount === 0) return res.status(404).json({ message: 'Not found' });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
}

// DELETE /api/contractor/sites/:id/work-plan  — unassign a trade (reset assigned + tradeProId)
export async function deleteWorkPlanTrade(req, res, next) {
  try {
    const { tradeName } = req.body;
    if (!tradeName) return res.status(400).json({ message: 'tradeName required' });
    const result = await Site.updateOne(
      { _id: req.params.id, contractor: req.userId, 'tradesNeeded.name': tradeName },
      { $set: { 'tradesNeeded.$.assigned': false, 'tradesNeeded.$.tradeProId': null } }
    );
    if (result.matchedCount === 0) return res.status(404).json({ message: 'Not found' });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
}

// GET /api/contractor/applications
// Everything now lives in the messages collection — applications are type:'application',
// reschedule requests are type:'reschedule'. No separate Application model needed.
export async function getApplications(req, res, next) {
  try {
    // Load all applications (trade-side requests) for this contractor's sites
    const applications = await Message.find({
      contractor: req.userId,
      type:       'application',
    })
      .populate('tradePro', 'fullName professionality photo hourlyRate trades')
      .populate('site',     'name address type photo tradesNeeded')
      .sort({ createdAt: -1 })
      .lean();

    // Build a Set of "tradeProId:date:siteId" for already-approved trades — a trade pro
    // can bring multiple workers and staff a DIFFERENT site on the same date, so the
    // conflict check must be scoped per site, not just per date.
    const approvedMsgs = await Message.find({
      contractor: req.userId,
      status:     'approved',
      type:       'approval',
    }).select('tradePro requestedDate site tradeName').lean();

    // …and per trade: a pro booked on the project as Painter can still apply
    // there as Electrician for the same day (an approval saved without its
    // trade counts for every trade)
    const jobKey = (proId, date, site, trade) => `${String(proId)}:${date}:${site ? String(site) : 'direct'}:${String(trade ?? '').toLowerCase()}`;
    const bookedKeys = new Set(
      approvedMsgs
        .filter(m => m.tradePro && m.requestedDate)
        .map(m => jobKey(m.tradePro, m.requestedDate, m.site, m.tradeName))
    );

    // Flag pending applications where that trade pro is already booked for the SAME
    // site on that date (a different site on the same date is not a conflict).
    const marked = applications.map(app => {
      if (app.status === 'accepted') return app;
      const site = app.site ? (app.site?._id ?? app.site) : null;
      const taken = bookedKeys.has(jobKey(app.tradePro?._id, app.requestedDate || '', site, app.tradeName))
        || bookedKeys.has(jobKey(app.tradePro?._id, app.requestedDate || '', site, ''));
      return taken ? { ...app, _alreadyBooked: true } : app;
    });

    // Reschedule requests sent by trade pros. Approved ones are included so the
    // contractor keeps a record of what they already actioned — same as the
    // trade's own messages modal. The client renders those read-only, and the
    // navbar badge counts only the pending ones.
    const rescheduleRequests = await Message.find({
      contractor: req.userId,
      status:     { $in: ['pending', 'approved'] },
      type:       'reschedule',
    })
      .populate('tradePro', 'fullName professionality photo hourlyRate trades')
      .populate('site',     'name address type photo tradesNeeded')
      .sort({ createdAt: -1 })
      .lean();

    const reschedules = rescheduleRequests.map(m => ({ ...m, _isReschedule: true }));

    // worker_offer messages from trade pros. Approved ones are returned too so
    // the contractor can see what they confirmed, not just what's outstanding.
    const workerOffers = await Message.find({
      contractor: req.userId,
      type:       'worker_offer',
      status:     { $in: ['pending', 'approved'] },
    })
      .populate('tradePro', 'fullName professionality photo hourlyRate trades')
      .populate('site',     'name address type photo tradesNeeded')
      .sort({ createdAt: -1 })
      .lean();

    // nextStep: what each booking is waiting for — 'confirm' (the contractor's
    // confirmation), 'deposit' (confirmed, deposit not paid), 'booked'
    // Each booking's pro is sent with THAT booking's trade and their rate for it
    const withPro = (m) => ({ ...m, tradePro: bookingPro(m.tradePro, m.tradeName) });
    res.json({
      applications: marked.map(withPro), reschedules: reschedules.map(withPro), sentRequests: [],
      // rateChange: { from, to } when the trade pro's rate is not the one this
      // contractor saw when they asked — confirming the offer accepts it
      workerOffers: workerOffers.map((o) => ({ ...withPro(o), nextStep: bookingStep(o), rateChange: rateChange(o, rateFor(o.tradePro, o.tradeName)) })),
    });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/contractor/messages/:id/approve-worker-offer
// Contractor approves the trade pro's worker count → decrements workers_no on site
export async function approveWorkerOffer(req, res, next) {
  try {
    const msg = await Message.findOne({
      _id:        req.params.id,
      contractor: req.userId,
      type:       'worker_offer',
      status:     'pending',
    })
      .populate('tradePro', 'professionality fullName hourlyRate trades')
      .populate('site',     'name address tradesNeeded contractor');

    if (!msg) return res.status(404).json({ message: 'Worker offer not found' });

    // No hourly rate → the deposit (workers × rate × hours) and the job's pay
    // can't be calculated. Approving anyway left the booking without a deposit:
    // the contractor was never asked to pay one, while the trade pro was warned
    // that it was missing.
    // The trade this offer is for (the pro may offer several) and their rate for it
    const professionality = bookedTradeName(msg.tradePro, msg.tradeName);
    const hourlyRate      = rateFor(msg.tradePro, professionality);
    if (!hourlyRate) {
      return res.status(409).json({ code: 'no_hourly_rate', message: NO_RATE_MESSAGE(msg.tradePro?.fullName) });
    }

    const tradeSlot = msg.site?.tradesNeeded?.find(
      (t) => t.name?.toLowerCase() === (professionality || '').toLowerCase()
    );

    const workersOffered = msg.workersOffered ?? 1;
    const totalHours     = tradeSlot?.totalHours ?? msg.totalHours ?? null;

    // No job hours → same dead end as no hourly rate: no deposit amount, the
    // contractor is never asked for it and the trade pro's clock stays locked.
    if (!validJobHours(totalHours)) {
      return res.status(409).json({
        code:      'no_job_hours',
        siteId:    msg.site?._id ? String(msg.site._id) : null,
        tradeName: tradeSlot?.name || professionality || '',
        message:   NO_HOURS_MESSAGE(tradeSlot?.name || professionality, { direct: !msg.site }),
      });
    }

    const minDeposit = (hourlyRate && totalHours)
      ? parseFloat((workersOffered * hourlyRate * totalHours).toFixed(2))
      : null;

    // A trade pro can bring multiple workers, and different trade pros can
    // split one slot's need between them — but the total approved across
    // everyone still can't exceed the site's fixed workers_no for this trade.
    let slotsRemaining = null;
    if (tradeSlot?.workers_no != null && msg.site?._id) {
      const alreadyApproved = await getWorkersCommitted(msg.site._id, professionality);
      console.log(`[approveWorkerOffer] slot check — messageId=${msg._id} siteId=${msg.site._id} siteName="${msg.site.name}" trade="${professionality}" tradeSlot.workers_no=${tradeSlot.workers_no} alreadyApproved=${alreadyApproved} workersOffered=${workersOffered}`);
      if (alreadyApproved + workersOffered > tradeSlot.workers_no) {
        // Dump the raw committed messages behind `alreadyApproved` so a 409 here is debuggable
        // without needing DB access — shows exactly which records are being counted and why.
        const committedMsgs = await Message.find({
          site:      msg.site._id,
          type:      { $in: ['application', 'worker_offer'] },
          status:    { $in: ['accepted', 'approved'] },
          tradeName: exactCaseInsensitive(professionality),
        }).select('_id type status tradePro requestedDate workersOffered').lean();
        console.log(`[approveWorkerOffer] 409 — committed messages counted toward alreadyApproved=${alreadyApproved}:`,
          JSON.stringify(committedMsgs.map(m => ({
            id: String(m._id), type: m.type, status: m.status, tradePro: String(m.tradePro),
            date: m.requestedDate, workersOffered: m.workersOffered,
          }))));
        return res.status(409).json({
          slotsFull:   true,
          workersLeft: Math.max(0, tradeSlot.workers_no - alreadyApproved),
          message:     'Not enough worker slots remaining for this trade.',
        });
      }
      slotsRemaining = Math.max(0, tradeSlot.workers_no - alreadyApproved - workersOffered);
    }

    // Mark message approved + set min_deposit
    msg.status      = 'approved';
    msg.min_deposit = minDeposit;
    await msg.save();

    console.log(`[approveWorkerOffer] trade="${professionality}" workersOffered=${workersOffered} slotsRemaining=${slotsRemaining}`);
    console.log(`[approveWorkerOffer] msg.requestedDate="${msg.requestedDate}" tradeSlot.requiredDate="${tradeSlot?.requiredDate}"`);

    if (professionality && msg.site?._id) {
      // Preserve the existing date if the worker_offer message has no date
      const resolvedDate = msg.requestedDate || tradeSlot?.requiredDate || null;
      console.log(`[approveWorkerOffer] resolvedDate="${resolvedDate}"`);

      // workers_no is a fixed total set by the contractor — it's never
      // decremented; "assigned" (fully staffed) is derived live instead.
      const siteSet = {
        'tradesNeeded.$.assigned':   slotsRemaining === null ? true : slotsRemaining <= 0,
        'tradesNeeded.$.tradeProId': msg.tradePro._id,
      };
      if (resolvedDate) siteSet['tradesNeeded.$.requiredDate'] = resolvedDate;

      console.log('[approveWorkerOffer] siteSet:', JSON.stringify(siteSet));

      const updateResult = await Site.updateOne(
        {
          _id: msg.site._id,
          'tradesNeeded.name': exactCaseInsensitive(professionality),
        },
        { $set: siteSet }
      );
      console.log(`[approveWorkerOffer] Site.updateOne matched=${updateResult.matchedCount} modified=${updateResult.modifiedCount}`);
    }

    res.json({ ok: true, slotsRemaining, siteId: msg.site ? String(msg.site._id) : null, minDeposit, messageId: String(msg._id) });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/contractor/messages/:id/approve-reschedule
// Contractor approves a trade pro's reschedule request → update requiredDate + swap booking date
export async function approveReschedule(req, res, next) {
  try {
    const msg = await Message.findOne({
      _id:        req.params.id,
      contractor: req.userId,
      status:     'pending',
      type:       'reschedule',
    }).populate('tradePro', 'fullName professionality trades hourlyRate');
    if (!msg) return res.status(404).json({ message: 'Request not found' });

    const newDate = msg.requestedDate;
    const siteId  = msg.site;

    // 1. Update site's requiredDate for this trade
    await Site.updateOne(
      { _id: siteId, 'tradesNeeded.name': exactCaseInsensitive(msg.tradeName || primaryTrade(msg.tradePro)?.name || '') },
      { $set: { 'tradesNeeded.$.requiredDate': newDate } }
    );

    // 2. Swap the booking date on the trade pro:
    //    Remove the old booking for this site, then push a fresh one with the new date
    const pro = await TradePro.findOne({ _id: msg.tradePro._id, 'bookings.siteId': siteId })
      .select('bookings').lean();
    // the booking of THIS trade (the pro may also be booked there for another trade)
    const movedTrade = msg.tradeName || primaryTrade(msg.tradePro)?.name || null;
    const sameTrade  = (b) => !b.tradeName || !movedTrade || b.tradeName.toLowerCase() === movedTrade.toLowerCase();
    const oldBooking = pro?.bookings?.find(b => String(b.siteId) === String(siteId) && sameTrade(b));

    if (oldBooking) {
      await TradePro.updateOne(
        { _id: msg.tradePro._id },
        { $pull: { bookings: { siteId: siteId, tradeName: { $in: [movedTrade, null, ''] } } } }
      );
      await TradePro.updateOne(
        { _id: msg.tradePro._id },
        { $push: { bookings: {
          siteId:       oldBooking.siteId,
          siteName:     oldBooking.siteName,
          siteAddress:  oldBooking.siteAddress,
          tradeName:    oldBooking.tradeName ?? movedTrade,
          booking_date: newDate,
          dates:        [newDate],
          status:       'booked',
        }}}
      );
    }

    // 2b. …and the booking itself and its deposit move with it. Only the
    //     calendar entry used to move: the booking and the deposit record kept
    //     the OLD day, so hours were accepted (and could be paid) for both
    //     days, and on the new day the pro was told "no deposit held".
    const oldDays = oldBooking
      ? (oldBooking.dates?.length ? oldBooking.dates : [oldBooking.booking_date]).filter((d) => d && d !== newDate)
      : [];
    if (oldDays.length) {
      await Message.updateMany(
        {
          tradePro: msg.tradePro._id, site: siteId, contractor: req.userId, requestedDate: { $in: oldDays },
          tradeName: { $in: [exactCaseInsensitive(movedTrade || ''), null, ''] },
          $or: [
            { type: { $in: BOOKING_TYPES }, status: 'approved' },
            { type: 'payment', status: 'deposited' },
          ],
        },
        { $set: { requestedDate: newDate } },
      );
    }

    // 3. Mark message as approved
    msg.status = 'approved';
    await msg.save();

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/contractor/messages/:id/decline-reschedule
// Contractor declines a trade pro's reschedule request → delete the message
export async function declineReschedule(req, res, next) {
  try {
    await Message.deleteOne({ _id: req.params.id, contractor: req.userId, status: 'pending', type: 'reschedule' });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/contractor/applications/:id/approve
export async function approveApplication(req, res, next) {
  try {
    const { scheduledDate } = req.body; // YYYY-MM-DD

    // Application is now stored as a Message with type:'application'
    const app = await Message.findOne({ _id: req.params.id, type: 'application' })
      .populate('tradePro', 'professionality fullName email hourlyRate trades')
      .populate('site',     'name address tradesNeeded contractor');
    if (!app) return res.status(404).json({ message: 'Application not found' });

    if (String(app.site.contractor) !== String(req.userId))
      return res.status(403).json({ message: 'Not authorized' });

    if (app.status === 'accepted') return res.json({ message: 'Already approved' });

    // No hourly rate → the deposit (workers × rate × hours) and the job's pay
    // can't be calculated. Approving anyway left the booking without a deposit:
    // the contractor was never asked to pay one, while the trade pro was warned
    // that it was missing.
    // The trade applied for (the pro may offer several) and their rate for it
    const appTrade = bookedTradeName(app.tradePro, app.tradeName);
    const appRate  = rateFor(app.tradePro, appTrade);
    if (!appRate) {
      return res.status(409).json({ code: 'no_hourly_rate', message: NO_RATE_MESSAGE(app.tradePro?.fullName) });
    }

    const tradeSlot = app.site.tradesNeeded?.find(
      (t) => t.name?.toLowerCase() === appTrade.toLowerCase()
    );

    // No job hours → same dead end as no hourly rate: no deposit amount, the
    // contractor is never asked for it and the trade pro's clock stays locked.
    if (!validJobHours(tradeSlot?.totalHours)) {
      return res.status(409).json({
        code:      'no_job_hours',
        siteId:    String(app.site._id),
        tradeName: tradeSlot?.name || appTrade || '',
        message:   NO_HOURS_MESSAGE(tradeSlot?.name || appTrade),
      });
    }

    // A trade pro can bring multiple workers, and different trade pros can
    // split one slot's need between them — but the total approved across
    // everyone still can't exceed the site's fixed workers_no for this trade.
    const workersOffered = app.workersOffered ?? 1;
    let slotsRemaining = null;
    if (tradeSlot?.workers_no != null) {
      const alreadyApproved = await getWorkersCommitted(app.site._id, appTrade);
      if (alreadyApproved + workersOffered > tradeSlot.workers_no) {
        return res.status(409).json({
          slotsFull:   true,
          workersLeft: Math.max(0, tradeSlot.workers_no - alreadyApproved),
          message:     'Not enough worker slots remaining for this trade.',
        });
      }
      slotsRemaining = Math.max(0, tradeSlot.workers_no - alreadyApproved - workersOffered);
    }

    app.status = 'accepted';
    if (scheduledDate) app.requestedDate = scheduledDate;
    await app.save();

    const finalDate = app.requestedDate || scheduledDate || null;

    // ── Update site slot. workers_no is a fixed total set by the contractor —
    // it's never decremented; "assigned" (fully staffed) is derived live from
    // the messages collection instead.
    const siteUpdate = {
      'tradesNeeded.$.tradeProId': app.tradePro._id,
      'tradesNeeded.$.assigned':   slotsRemaining === null ? true : slotsRemaining <= 0,
    };
    const appResolvedDate = finalDate || tradeSlot?.requiredDate || null;
    if (appResolvedDate) siteUpdate['tradesNeeded.$.requiredDate'] = appResolvedDate;

    await Site.updateOne(
      {
        _id: app.site._id,
        'tradesNeeded.name': exactCaseInsensitive(appTrade),
      },
      { $set: siteUpdate }
    );

    // Upgrade the 'order' booking to 'booked' (turns calendar from orange → dark red)
    await TradePro.updateOne(
      // this trade's booking (the pro may also have one there for another trade)
      { _id: app.tradePro._id, bookings: { $elemMatch: { siteId: app.site._id, status: 'order', tradeName: { $in: [appTrade, null, ''] } } } },
      { $set: { 'bookings.$.status': 'booked', 'bookings.$.tradeName': appTrade || null } }
    );

    // Get contractor name for the notification
    const contractor = await Contractor.findById(req.userId).select('companyName');
    const companyName = contractor?.companyName || 'Your contractor';

    // Create in-app approval message for the trade pro
    const approvalWorkers = app.workersOffered ?? 1;
    const approvalRate    = appRate;
    const approvalHours   = tradeSlot?.totalHours ?? null;
    const minDeposit = (approvalRate && approvalHours)
      ? parseFloat((approvalWorkers * approvalRate * approvalHours).toFixed(2))
      : null;

    await Message.create({
      tradePro:       app.tradePro._id,
      site:           app.site._id,
      contractor:     req.userId,
      requestedDate:  finalDate || '',
      tradeName:      appTrade || '',
      workersOffered: approvalWorkers,
      min_deposit:    minDeposit,
      status:         'approved',
      type:           'approval',
      senderType:     'contractor',
    });
    await TradePro.findByIdAndUpdate(app.tradePro._id, { $inc: { availabilityMessages: 1 } });

    // Check messages collection: find any other pending applications from the SAME
    // trade pro for the SAME site + date (a duplicate application to this exact job).
    // A different site on the same date is NOT a conflict — a trade pro can bring
    // multiple workers and staff more than one site on the same day.
    const siblingApplicationIds = finalDate
      ? await Message.find({
          type:          'application',
          site:          app.site._id,
          tradePro:      app.tradePro._id,
          requestedDate: finalDate,
          status:        'pending',
          // of the same trade — their application for the project's other trade stays open
          tradeName:     { $in: [exactCaseInsensitive(appTrade || ''), null, ''] },
        }).distinct('_id')
      : [];

    res.json({
      ok:                  true,
      blockedTradeProId:   String(app.tradePro._id),
      blockedDate:         finalDate || null,
      blockedApplicationIds: siblingApplicationIds.map(String),
      slotsRemaining:      slotsRemaining,
      siteId:              String(app.site._id),
    });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/contractor/messages/:id/approve-availability
// Contractor directly approves a sent availability request (books the trade pro without waiting for their response)
export async function approveAvailabilityRequest(req, res, next) {
  try {
    const msg = await Message.findOne({
      _id:        req.params.id,
      contractor: req.userId,
      type:       'availability',
      status:     'pending',
    })
      .populate('tradePro', 'professionality fullName email hourlyRate trades')
      .populate('site',     'name address tradesNeeded contractor');

    if (!msg) return res.status(404).json({ message: 'Request not found' });
    // A Quick Search request has no project. This route only handles project
    // requests — it used to crash here (a server error) instead of saying so.
    if (!msg.site) {
      return res.status(409).json({
        code:    'not_a_project_request',
        message: 'This request is not linked to a project, so it cannot be approved here. The trade pro answers it, then you confirm their offer.',
      });
    }
    if (String(msg.site.contractor) !== String(req.userId))
      return res.status(403).json({ message: 'Not authorized' });

    // No hourly rate → the deposit (workers × rate × hours) and the job's pay
    // can't be calculated. Approving anyway left the booking without a deposit:
    // the contractor was never asked to pay one, while the trade pro was warned
    // that it was missing.
    // The trade asked for (the pro may offer several) and their rate for it
    const avTrade = bookedTradeName(msg.tradePro, msg.tradeName);
    const avRate  = rateFor(msg.tradePro, avTrade);
    if (!avRate) {
      return res.status(409).json({ code: 'no_hourly_rate', message: NO_RATE_MESSAGE(msg.tradePro?.fullName) });
    }

    const tradeSlot = msg.site.tradesNeeded?.find(
      (t) => t.name?.toLowerCase() === avTrade.toLowerCase()
    );

    // No job hours → same dead end as no hourly rate: no deposit amount, the
    // contractor is never asked for it and the trade pro's clock stays locked.
    if (!validJobHours(tradeSlot?.totalHours)) {
      return res.status(409).json({
        code:      'no_job_hours',
        siteId:    String(msg.site._id),
        tradeName: tradeSlot?.name || avTrade || '',
        message:   NO_HOURS_MESSAGE(tradeSlot?.name || avTrade),
      });
    }

    const finalDate = msg.requestedDate || null;

    // A trade pro can bring multiple workers, and different trade pros can
    // split one slot's need between them — but the total approved across
    // everyone still can't exceed the site's fixed workers_no for this trade.
    const workersOffered = msg.workersOffered ?? 1;
    let slotsRemaining = null;
    if (tradeSlot?.workers_no != null) {
      const alreadyApproved = await getWorkersCommitted(msg.site._id, avTrade);
      if (alreadyApproved + workersOffered > tradeSlot.workers_no) {
        return res.status(409).json({
          slotsFull:   true,
          workersLeft: Math.max(0, tradeSlot.workers_no - alreadyApproved),
          message:     'Not enough worker slots remaining for this trade.',
        });
      }
      slotsRemaining = Math.max(0, tradeSlot.workers_no - alreadyApproved - workersOffered);
    }

    // 1. Mark this availability message as accepted
    msg.status = 'accepted';
    await msg.save();

    // 2. Update trade slot: mark assigned once fully staffed. workers_no is a
    //    fixed total set by the contractor, so it's never decremented here.
    const avReqSlotSet = {
      'tradesNeeded.$.assigned':   slotsRemaining === null ? true : slotsRemaining <= 0,
      'tradesNeeded.$.tradeProId': msg.tradePro._id,
    };
    const avReqResolvedDate = finalDate || tradeSlot?.requiredDate || null;
    if (avReqResolvedDate) avReqSlotSet['tradesNeeded.$.requiredDate'] = avReqResolvedDate;

    await Site.updateOne(
      {
        _id: msg.site._id,
        'tradesNeeded.name': exactCaseInsensitive(avTrade),
      },
      { $set: avReqSlotSet }
    );

    // 3. Push booking onto trade pro (as 'booked')
    //    totalHours = minimum job hours (for clock validation)
    //    workers_no = how many workers this specific trade pro is bringing
    if (finalDate) {
      await TradePro.updateOne(
        { _id: msg.tradePro._id },
        { $push: { bookings: {
          siteId:       msg.site._id,
          siteName:     msg.site.name,
          siteAddress:  msg.site.address,
          tradeName:    avTrade || null,
          booking_date: finalDate,
          dates:        [finalDate],
          status:       'booked',
          totalHours:   tradeSlot?.totalHours ?? null,
          workers_no:   workersOffered,
        }}}
      );
    }

    // 4. Create in-app approval message for the trade pro
    const avReqWorkers  = msg.workersOffered ?? 1;
    const avReqRate     = avRate;
    const avReqHours    = tradeSlot?.totalHours ?? null;
    const avReqDeposit  = (avReqRate && avReqHours)
      ? parseFloat((avReqWorkers * avReqRate * avReqHours).toFixed(2))
      : null;

    await Message.create({
      tradePro:       msg.tradePro._id,
      site:           msg.site._id,
      contractor:     req.userId,
      requestedDate:  finalDate || '',
      tradeName:      avTrade || '',
      workersOffered: avReqWorkers,
      min_deposit:    avReqDeposit,
      status:         'approved',
      type:           'approval',
      senderType:     'contractor',
    });
    await TradePro.findByIdAndUpdate(msg.tradePro._id, { $inc: { availabilityMessages: 1 } });

    res.json({ ok: true, slotsRemaining, siteId: String(msg.site._id) });
  } catch (err) {
    next(err);
  }
}

// GET /api/contractor/sites/:siteId/deposit-summary
export async function getSiteDepositSummary(req, res, next) {
  try {
    const { siteId } = req.params;
    console.log(`\n[depositSummary] ── siteId=${siteId} contractorId=${req.userId}`);

    // Only the bookings that still NEED a deposit. A project can get a second
    // (or third) trade after the first one's deposit was placed — this used to
    // stop at "a deposit exists on this project", so the popup never asked for
    // the later trades. Same selection as POST /stripe/create-deposit-intent.
    const messages = await Message.find({
      site:          siteId,
      contractor:    req.userId,
      type:          { $in: BOOKING_TYPES },
      status:        'approved',
      depositStatus: { $nin: DEPOSIT_HELD },
    })
      .populate('tradePro', 'fullName professionality hourlyRate trades')
      .populate('site', 'name tradesNeeded')
      .lean();

    console.log(`[depositSummary] messages found: ${messages.length}`);
    messages.forEach((m, i) => {
      console.log(`  [${i}] type=${m.type} status=${m.status} tradeName=${m.tradeName} workersOffered=${m.workersOffered} min_deposit=${m.min_deposit} rate=${rateFor(m.tradePro, m.tradeName)}`);
    });

    const rows = messages.map((msg) => {
      const trade     = bookedTradeName(msg.tradePro, msg.tradeName);
      const tradeSlot = msg.site?.tradesNeeded?.find(
        (t) => t.name?.toLowerCase() === trade.toLowerCase()
      );
      const workers = msg.workersOffered ?? 1;
      const rate    = rateFor(msg.tradePro, trade);
      const hours   = tradeSlot?.totalHours ?? null;
      const deposit = msg.min_deposit ??
        (rate && hours ? parseFloat((workers * rate * hours).toFixed(2)) : null);

      console.log(`  row: tradeName=${msg.tradeName} workers=${workers} rate=${rate} hours=${hours} tradeSlot=${JSON.stringify(tradeSlot?.name)} deposit=${deposit}`);

      return {
        messageId:       String(msg._id),
        tradeName:       trade || '—',
        professionality: trade || '—',
        tradeProName:    msg.tradePro?.fullName || '—',
        workers,
        hourlyRate:      rate,
        totalHours:      hours,
        min_deposit:     deposit,
      };
    });

    const total = parseFloat(rows.reduce((s, r) => s + (r.min_deposit ?? 0), 0).toFixed(2));
    const siteName = messages[0]?.site?.name || '';

    // Nothing left to pay, but bookings exist → every one of them is covered
    if (!rows.length) {
      const anyBooking = await Message.exists({ site: siteId, contractor: req.userId, type: { $in: BOOKING_TYPES }, status: 'approved' });
      if (anyBooking) return res.json({ rows: [], total: 0, siteName: '', alreadyPaid: true });
    }
    console.log(`[depositSummary] total=$${total} siteName="${siteName}" → sending response`);

    res.json({ rows, total, siteName });
  } catch (err) {
    next(err);
  }
}

// GET /api/contractor/pending-deposits
// Finds approved worker_offer/approval messages that still require a deposit
// (min_deposit > 0) but were never paid (depositStatus !== 'held') — e.g. the
// contractor approved a trade, closed the tab before finishing Stripe checkout,
// and got stuck. Grouped by site (site-based flow) or by message (direct search).
export async function getPendingDeposits(req, res, next) {
  try {
    // Repair bookings approved while the deposit couldn't be calculated (the
    // trade pro had no hourly rate yet): now that the rate may be set, work the
    // deposit out and save it, so the contractor is asked for it below.
    const unpriced = await Message.find({
      contractor:    req.userId,
      type:          { $in: ['approval', 'worker_offer'] },
      status:        'approved',
      depositStatus: { $ne: 'held' },
      $or: [{ min_deposit: null }, { min_deposit: { $lte: 0 } }],
    })
      .populate('tradePro', 'fullName professionality hourlyRate trades')
      .populate('site', 'name tradesNeeded');
    // Bookings that still can't be priced because the project's trade has no
    // job hours — the contractor is asked to add them (Manage Trade); the next
    // call here then prices the booking and asks for the deposit.
    const needsHours = [];
    for (const m of unpriced) {
      const tradeName = bookedTradeName(m.tradePro, m.tradeName);
      const slot  = m.site?.tradesNeeded?.find(
        (t) => t.name?.toLowerCase() === tradeName.toLowerCase()
      );
      const rate  = rateFor(m.tradePro, tradeName);
      const hours = slot?.totalHours ?? m.totalHours ?? null;
      if (validHourlyRate(rate) && hours > 0) {
        m.min_deposit = parseFloat(((m.workersOffered ?? 1) * rate * hours).toFixed(2));
        await m.save();
        console.log(`[pendingDeposits] priced booking ${m._id} → deposit $${m.min_deposit}`);
      } else if (!validJobHours(hours) && m.site?._id && slot) {
        needsHours.push({
          messageId:    String(m._id),
          siteId:       String(m.site._id),
          siteName:     m.site.name || '',
          tradeName:    slot.name,
          tradeProName: m.tradePro?.fullName || '—',
        });
      }
    }

    const messages = await Message.find({
      contractor:    req.userId,
      type:          { $in: ['approval', 'worker_offer'] },
      status:        'approved',
      min_deposit:   { $gt: 0 },
      depositStatus: { $ne: 'held' },
    })
      .populate('tradePro', 'fullName professionality hourlyRate trades')
      .populate('site', 'name tradesNeeded')
      .lean();

    // A Quick Search booking whose day has passed (more than a day ago, so
    // that no time zone is cut short) is not asked for a deposit any more —
    // its hours, if any, are simply charged when they are approved. Nor is a
    // job whose hours were already approved and paid. (Both used to stay in
    // the list for ever — and the popup opens for what is in this list.)
    const longAgo = new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString().slice(0, 10);

    const groups = new Map();
    for (const msg of messages) {
      const siteId = msg.site?._id ? String(msg.site._id) : null;
      const key     = siteId ?? `direct:${msg._id}`;

      const trade     = bookedTradeName(msg.tradePro, msg.tradeName);
      if (!siteId && msg.requestedDate && msg.requestedDate < longAgo) continue;
      if (msg.requestedDate && await approvedOrderForJob({
        proId: msg.tradePro?._id ?? msg.tradePro, siteId, contractorId: req.userId, date: msg.requestedDate, trade: trade || null,
      })) continue;
      const tradeSlot = msg.site?.tradesNeeded?.find(
        (t) => t.name?.toLowerCase() === trade.toLowerCase()
      );

      const row = {
        messageId:       String(msg._id),
        tradeProName:    msg.tradePro?.fullName || '—',
        professionality: trade || '—',
        workers:         msg.workersOffered ?? 1,
        hourlyRate:      rateFor(msg.tradePro, trade),
        totalHours:      tradeSlot?.totalHours ?? msg.totalHours ?? null,
        min_deposit:     msg.min_deposit,
      };

      if (!groups.has(key)) {
        groups.set(key, {
          key,
          siteId,
          messageId: siteId ? null : String(msg._id),
          siteName:  siteId ? (msg.site?.name || '') : (msg.tradePro?.fullName || 'Direct Request'),
          rows:      [],
          total:     0,
        });
      }
      const group = groups.get(key);
      group.rows.push(row);
      group.total = parseFloat((group.total + (msg.min_deposit ?? 0)).toFixed(2));
    }

    res.json({ pending: [...groups.values()], needsHours });
  } catch (err) {
    next(err);
  }
}

// POST /api/contractor/deposit-confirmed
// Called from client after stripe.confirmPayment succeeds.
// Verifies the PI hold with Stripe, marks depositStatus='held' on the worker_offer message,
// and creates a new type:'payment' status:'deposited' message to record the deposit event.
export async function confirmDeposit(req, res, next) {
  try {
    const { siteId, messageId, paymentIntentId } = req.body;
    const isDirect = !!messageId && !siteId;
    console.log(`\n[confirmDeposit] siteId=${siteId||'(none)'} messageId=${messageId||'(none)'} piId=${paymentIntentId} contractorId=${req.userId}`);

    if ((!siteId && !messageId) || !paymentIntentId) {
      return res.status(400).json({ message: 'siteId or messageId, and paymentIntentId are required' });
    }

    // Verify with Stripe that the hold is in place
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
    console.log(`[confirmDeposit] PI status=${pi.status}`);
    if (!['requires_capture', 'succeeded'].includes(pi.status)) {
      return res.status(400).json({ message: `Unexpected PI status: ${pi.status}` });
    }

    // EVERY booking this hold was stamped on — worker_offer OR approval type.
    // One hold can cover several trade pros on a project. Only the first one
    // found used to be recorded: it got the whole amount, and the others were
    // left with "no deposit" (their clock stayed blocked, the contractor was
    // asked for a second deposit, and their job was charged again at approval).
    const sources = await Message.find({
      ...(isDirect ? { _id: messageId } : { site: siteId }),
      contractor: req.userId,
      stripeDepositIntentId: paymentIntentId,
      type:       { $in: ['worker_offer', 'approval'] },
    }).sort({ createdAt: 1, _id: 1 }).lean();

    if (!sources.length) {
      console.log(`[confirmDeposit] ❌ no stamped source message found for PI=${paymentIntentId} site=${siteId}`);
      return res.status(404).json({ message: 'Source message not found — deposit intent may not have been stamped' });
    }
    console.log(`[confirmDeposit] ${sources.length} source message(s): ${sources.map((s) => `${s._id}(${s.type})`).join(', ')}`);

    // Mark every covered booking as held
    await Message.updateMany({ _id: { $in: sources.map((s) => s._id) } }, { depositStatus: 'held' });

    // Save payment method for future off-session overage charges (no card modal needed)
    if (pi.payment_method) {
      await Contractor.findByIdAndUpdate(req.userId, { stripeDefaultPaymentMethod: pi.payment_method });
      console.log(`[confirmDeposit] saved PM ${pi.payment_method} on contractor for future off-session charges`);
    }

    // Stripe's amount is the authoritative total (cents). Each booking gets its
    // own share of it — see utils/depositLedger.js.
    const shares = splitDepositCents(pi.amount, sources.map((s) => s.min_deposit));

    // One deposit record per booking — upsert keyed on the PaymentIntent + the
    // booking, so a retry, refresh or double-click cannot record it twice.
    const created = [];   // [{ source, record }] recorded by THIS call
    const records = [];
    for (const [i, source] of sources.entries()) {
      const upserted = await Message.findOneAndUpdate(
        {
          contractor:            source.contractor,
          stripeDepositIntentId: paymentIntentId,
          type:                  'payment',
          status:                'deposited',
          tradePro:              source.tradePro,
          requestedDate:         source.requestedDate,
          // …and the booking's trade: one pro can hold two bookings (two of
          // their trades) on one project and day under one hold. Without it
          // the second booking found the first one's record and got none of
          // its own — its job had "no deposit". (A record saved before
          // records carried a trade still counts as this booking's.)
          tradeName:             { $in: [source.tradeName || null, null, ''] },
        },
        {
          $setOnInsert: {
            site:             source.site,
            tradeName:        source.tradeName,
            workersOffered:   source.workersOffered,
            min_deposit:      shares[i] / 100,
            deposit_returned: 0,
            depositStatus:    'held',
            senderType:       'contractor',
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true, includeResultMetadata: true }
      );
      records.push(upserted.value);
      if (!upserted.lastErrorObject?.updatedExisting) created.push({ source, record: upserted.value });
    }

    const depositMsg = records[0];

    // Already recorded by an earlier call — return the same id and, crucially,
    // do not send the deposit-held emails a second time.
    if (!created.length) {
      console.log(`[confirmDeposit] ↩️ deposit already recorded _id=${depositMsg._id} — skipping duplicate notification`);
      return res.json({ ok: true, messageId: String(depositMsg._id), alreadyProcessed: true });
    }

    const stripeAmount = pi.amount / 100;
    console.log(`[confirmDeposit] ✅ hold $${stripeAmount} recorded as ${created.length} deposit record(s): ${created.map((c) => `$${c.record.min_deposit}`).join(' + ')}`);

    // ── Notify both sides that the deposit is held ──────────────────────────
    // Wrapped so a mail failure can never fail the deposit itself — the hold is
    // already recorded at Stripe and in the messages collection by this point.
    try {
      const first = created[0].source;
      const [contractorDoc, tradeDocs, siteDoc] = await Promise.all([
        Contractor.findById(first.contractor).select('companyName email').lean(),
        TradePro.find({ _id: { $in: created.map((c) => c.source.tradePro) } }).select('fullName email').lean(),
        first.site ? Site.findById(first.site).select('name address').lean() : null,
      ]);
      const tradeOf = (source) => tradeDocs.find((t) => String(t._id) === String(source.tradePro));
      const dateOf  = (source) => (source.requestedDate
        ? new Date(source.requestedDate + 'T12:00:00').toLocaleDateString('en-US', {
            weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
          })
        : null);

      // Direct/quick-search deposits carry no site, so fall back to the trade
      // name the request was raised under rather than printing an empty row.
      const siteName    = siteDoc?.name ?? first.tradeName ?? null;
      const siteAddress = siteDoc?.address ?? null;

      // Delivered independently — a failure on the contractor's mail must not
      // cancel a trade pro's. The trade pro's copy is their signal that the job
      // is funded and they are clear to start work.
      const sameDate = created.every((c) => c.source.requestedDate === first.requestedDate);
      await deliverMail({
        to:    contractorDoc?.email,
        stage: 'deposit_held_contractor',
        build: () => contractorDepositHeldEmail({
          contractorName: contractorDoc?.companyName,
          tradeName:      created.map((c) => tradeOf(c.source)?.fullName).filter(Boolean).join(', ') || undefined,
          siteName,
          displayDate:    sameDate ? dateOf(first) : null,
          amount:         created.reduce((s, c) => s + Math.round(c.record.min_deposit * 100), 0) / 100,
        }),
      });

      // Each trade pro is told about THEIR part of the hold
      for (const { source, record } of created) {
        const tradeDoc = tradeOf(source);
        await deliverMail({
          to:    tradeDoc?.email,
          stage: 'deposit_held_trade',
          build: () => tradeDepositHeldEmail({
            tradeName:      tradeDoc?.fullName,
            contractorName: contractorDoc?.companyName,
            siteName,
            siteAddress,
            displayDate:    dateOf(source),
            amount:         record.min_deposit,
          }),
        });
      }
    } catch (mailErr) {
      console.error('[confirmDeposit] deposit-held email failed:', mailErr.message);
    }

    res.json({ ok: true, messageId: String(depositMsg._id) });
  } catch (err) {
    next(err);
  }
}

// GET /api/contractor/trade-pros/:tradeId/busy-days
// Returns the busy-days calendar for a specific trade professional (read-only)
export async function getTradeBusyDays(req, res, next) {
  try {
    const pro = await TradePro.findById(req.params.tradeId).select('fullName professionality busyDays bookings photo trades hourlyRate');
    if (!pro) return res.status(404).json({ message: 'Trade professional not found' });
    // { day: ['Painter'] } — a pro with several trades can still be booked
    // that day for one of the others ('*' = whole day taken)
    res.json({ pro: { ...withTrades(pro), bookedTrades: await bookedTradesByDay(pro) } });
  } catch (err) {
    next(err);
  }
}

// GET /api/contractor/trade-pros/:tradeId/profile
// Returns full public profile of a trade pro (for the contractor's info modal)
export async function getTradeProProfile(req, res, next) {
  try {
    const pro = await TradePro.findById(req.params.tradeId).select(
      'fullName professionality employmentType photo hourlyRate address phone email licenseDoc insuranceDoc cv avgGrade gradeCount workingHours portfolioPhotos createdAt trades'
    );
    if (!pro) return res.status(404).json({ message: 'Trade professional not found' });
    res.json({ pro: withTrades(pro) });
  } catch (err) {
    next(err);
  }
}

// GET /api/contractor/sites/:id/find-trades?trade=Plumber&distance=25&unit=mi
// GET /api/contractor/find-trades?trade=Plumber&distance=25&unit=mi
//   — the free Quick Search for a contractor with NO project yet: searched
//     around the contractor's own registered address instead of a project
// Uses MongoDB $geoNear to find nearby trade professionals of the requested type
// "Marcus Reed" → "Marcus R." — what a visitor who is not signed in sees
export const publicName = (fullName) => {
  const parts = String(fullName ?? '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Trade pro';
  const last = parts[parts.length - 1];
  // a last initial only when it is a letter ("Test account 3" → "Test")
  return parts.length > 1 && /^\p{L}/u.test(last) ? `${parts[0]} ${last[0].toUpperCase()}.` : parts[0];
};

// ── What a visitor (nobody signed in) may learn about WHERE a trade pro is ──
// The public search is open to anyone, with any position they choose. It used
// to measure from the pro's exact stored position and answer to the metre:
// three searches from three points gave a pro's home to within a metre, and a
// tiny radius asked "is the pro inside this circle?" directly.
//
// For a visitor every pro is therefore treated as standing at the centre of a
// coarse grid square (about 5 km): the radius filter, the distance and the
// "nearest" hint are all measured from there. However many searches are made,
// from wherever, the square is all that can be learned. On top of that the
// distance is shown in whole miles / kilometres and the radius is kept
// between 5 and 500 miles.
export const PUBLIC_GRID_DEG   = 0.05;                // ≈ 5.5 km north–south
export const PUBLIC_MIN_METERS = 5 * 1609.344;        // 5 mi — the smallest radius of the search bar
export const PUBLIC_MAX_METERS = 500 * 1609.344;
const coarse = (expr) => ({ $multiply: [{ $round: [{ $divide: [expr, PUBLIC_GRID_DEG] }, 0] }, PUBLIC_GRID_DEG] });
// Whole miles / kilometres, never less than 1 (and for "nearest", rounded UP,
// so that widening the search to it does find that pro)
const publicDistance = (meters, unit, up = false) => {
  const one = unit === 'km' ? 1000 : 1609.344;
  return Math.round(Math.max(1, (up ? Math.ceil : Math.round)(meters / one)) * one);
};

// POST /api/public/find-trades  { trade, distance, unit, maxRate?, minRating?, lat?, lng? }
// The same search for a VISITOR (the Contractors Area page, before sign-up):
// around the position their browser shared (lat/lng) — or, without one, pros
// from all areas — answered with a preview of each pro only.
export function findTradesPublic(req, res, next) {
  req.publicSearch = true;
  req.params = { ...req.params, id: undefined };
  return findTrades(req, res, next);
}

export async function findTrades(req, res, next) {
  // A visitor's search (public) arrives in the request body — their position is
  // not put in the address; everyone else's in the query string, as before.
  const q = req.publicSearch ? (req.body ?? {}) : req.query;
  console.log(`[findTrades] HIT  siteId=${req.params.id ?? (req.publicSearch ? '(visitor)' : '(none — free search)')}  trade=${JSON.stringify(q.trade)}`);
  try {
    const { distance, unit = 'mi', maxRate, minRating } = q;
    if (!q.trade) return res.status(400).json({ message: 'trade query param is required' });
    // An ordinary trade name only. "$" (or an array) went into the search
    // expression as it was and the server answered 500.
    const trade = cleanSearchedTrade(q.trade);
    if (!trade) return res.status(400).json({ code: 'trade_invalid', message: 'This is not a valid trade name.' });
    // Empty distance → 25 (it used to find nobody); not a number → a clear 400
    const radius = searchRadius(distance, unit);
    if (radius.error) return res.status(400).json(radius.error);
    const minGrade = minRating ? parseInt(minRating, 10) : 0;

    // No project: search around the contractor's own address
    let site;
    let approximateLocation = false;
    // A visitor's search with no position: pros from ALL areas (no radius)
    let anywhere = false;
    if (req.publicSearch) {
      // A visitor (not signed in) on the Contractors Area page: around the
      // position their browser shared — or, without one, everywhere
      const lat = Number(q.lat), lng = Number(q.lng);
      const given = q.lat != null && q.lng != null && q.lat !== '' && q.lng !== '';
      if (given && !(Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) {
        return res.status(400).json({ code: 'position_invalid', message: 'This is not a valid position.' });
      }
      anywhere = !given;
      site = { name: 'visitor', address: '', tradesNeeded: [], location: { coordinates: given ? [lng, lat] : [0, 0] } };
    } else if (!req.params.id) {
      const me = await Contractor.findById(req.userId).select('companyName address').lean();
      const located = me?.address ? await locateAddress(me.address) : { coords: null, approximate: false, unavailable: false };
      // The location service did not answer: that is not a bad address (it
      // used to be reported as one)
      if (located.unavailable) {
        return res.status(503).json({ code: 'location_unavailable', message: 'The location service is not answering right now. Please try again in a minute.' });
      }
      const coords = located.coords;
      if (!coords) {
        return res.status(422).json({ code: 'address_not_found', message: 'Your location could not be determined from your address. Add a project, or check the address in Contractor Info.' });
      }
      // Street not found → the search runs from the city instead: say so
      approximateLocation = located.approximate === true;
      site = {
        name: me.companyName, address: me.address, tradesNeeded: [],
        location: { coordinates: [parseFloat(coords.lng), parseFloat(coords.lat)] },
      };
    } else {
      site = await Site.findOne({ _id: req.params.id, contractor: req.userId });
      if (!site) {
        console.log('[findTrades] Site not found or not owned by this contractor');
        return res.status(404).json({ message: 'Site not found' });
      }
    }

    // Pull the requiredDate for this trade from the site
    const tradeEntry  = site.tradesNeeded.find((t) => t.name === trade);
    const requiredDate = tradeEntry?.requiredDate ?? null;

    let [lng, lat] = site.location.coordinates;

    // Site was created before geocoding was added — geocode now and persist
    if (site._id && lng === 0 && lat === 0) {
      const coords = site.zip ? await geocodeZip(site.zip, site.city) : await geocodeAddress(site.address);
      if (!coords) {
        return res.status(422).json({ message: 'Site location could not be determined from its address.' });
      }
      lng = coords.lng;
      lat = coords.lat;
      await Site.findByIdAndUpdate(site._id, {
        location: { type: 'Point', coordinates: [parseFloat(lng), parseFloat(lat)] },
      });
    }

    // ("everywhere" = a radius larger than the Earth)
    const meters = anywhere ? 1e9
      : req.publicSearch ? Math.min(PUBLIC_MAX_METERS, Math.max(PUBLIC_MIN_METERS, radius.meters))
      : radius.meters;

    const radiusKm = (meters / 1000).toFixed(1);
    const radiusMi = (meters / 1609.344).toFixed(1);
    console.log(
      `\n[findTrades] Site: "${site.name}" (${site.address})\n` +
      `             Location : lat=${lat.toFixed(6)}, lng=${lng.toFixed(6)}\n` +
      `             Trade    : ${trade}\n` +
      `             Radius   : ${radiusMi} mi / ${radiusKm} km (${Math.round(meters)} m)`
    );

    // Today's date key for availability sort
    const now = new Date();
    const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

    // Haversine distance (meters) computed purely from stored coordinates.
    // Uses no geo index — works regardless of BSON type or index state.
    // A visitor's search measures from the centre of the pro's grid square,
    // never from the pro's own position (see PUBLIC_GRID_DEG above).
    const stored = (i) => ({ $arrayElemAt: ['$location.coordinates', i] });
    const proLat = req.publicSearch ? coarse(stored(1)) : stored(1);
    const proLng = req.publicSearch ? coarse(stored(0)) : stored(0);
    const haversineExpr = {
      $let: {
        vars: {
          dLat: { $degreesToRadians: { $subtract: [lat, proLat] } },
          dLng: { $degreesToRadians: { $subtract: [lng, proLng] } },
          lat1: { $degreesToRadians: proLat },
          lat2: { $degreesToRadians: lat },
        },
        in: {
          $multiply: [
            2 * 6371000,
            { $asin: {
              $sqrt: {
                $add: [
                  { $pow: [{ $sin: { $divide: ['$$dLat', 2] } }, 2] },
                  { $multiply: [
                    { $cos: '$$lat1' },
                    { $cos: '$$lat2' },
                    { $pow: [{ $sin: { $divide: ['$$dLng', 2] } }, 2] },
                  ]},
                ],
              },
            }},
          ],
        },
      },
    };

    // A pro may offer several trades, each with its own rate (utils/tradeList.js).
    // In this search a pro's `hourlyRate` is their rate for THE SEARCHED trade,
    // and `professionality` that trade — filters, sorting and the result cards
    // all use it. `trades` is their full list.
    const tradeFields = {
      hourlyRate:      rateForTradeExpr(trade),
      professionality: trade,
      trades:          { $ifNull: ['$trades', [{ name: '$professionality', hourlyRate: '$hourlyRate' }]] },
    };

    const pipeline = [
      // 1. Pros who offer this trade (uses the trades.name index)
      { $match: offersTradeFilter(trade) },
      { $addFields: tradeFields },
      // 2. Compute Haversine distance from the site to each trade's stored coordinates
      { $addFields: { distance: haversineExpr } },
      // 3. Keep only trades within the requested radius
      { $match: { distance: { $lte: meters } } },
    ];
    // The rate and grade filters of this search — also applied when looking
    // for the nearest pro outside the radius (below)
    const filterFrom = pipeline.length;

    // Optional rate ceiling — include pros with no rate set
    if (maxRate) {
      pipeline.push({
        $match: {
          $or: [
            { hourlyRate: { $lte: parseFloat(maxRate) } },
            { hourlyRate: null },
            { hourlyRate: { $exists: false } },
          ],
        },
      });
    }

    // Optional minimum grade filter — graded trades must meet the minimum;
    // ungraded trades (avgGrade: null) are always included regardless of the filter.
    if (minGrade > 0) {
      pipeline.push({
        $match: {
          $or: [
            { avgGrade: { $gte: minGrade } },
            { avgGrade: null },
            { avgGrade: { $exists: false } },
          ],
        },
      });
    }

    const searchFilters = pipeline.slice(filterFrom);

    // No hard filter on the project's requiredDate: pros busy or booked that day
    // are still listed (sorted after available ones) so the contractor can pick
    // another date in the calendar.

    // Sort: available on requiredDate (or today) first, then by hourlyRate
    const sortDateKey = requiredDate || todayKey;
    pipeline.push(
      {
        $addFields: {
          isAvailableOnDate: {
            $not: [{ $in: [sortDateKey, { $ifNull: ['$busyDays', []] }] }],
          },
        },
      },
      // When a min grade is set: sort by avgGrade desc first, then availability
      // Otherwise: keep availability-first, then hourlyRate
      minGrade > 0
        ? { $sort: { avgGrade: -1, isAvailableOnDate: -1, hourlyRate: 1 } }
        : { $sort: { isAvailableOnDate: -1, hourlyRate: 1 } },
      {
        $project: {
          fullName:        1,
          phone:           1,
          address:         1,
          city:            1,
          state:           1,
          zip:             1,
          professionality: 1,
          trades:          1,
          employmentType:  1,
          photo:           1,
          hourlyRate:      1,
          avgGrade:        1,
          gradeCount:      1,
          busyDays:        1,
          bookings:        1,
          distance:        1,
          location:        1,
        },
      },
      { $limit: 50 },
    );

    const results = await TradePro.aggregate(pipeline);

    if (results.length === 0) {
      console.log(`[findTrades] No ${trade} professionals found within radius.`);
    } else {
      console.log(`[findTrades] Found ${results.length} result(s):`);
      results.forEach((pro, i) => {
        const [proLng, proLat] = pro.location?.coordinates ?? [0, 0];
        const distKm = (pro.distance / 1000).toFixed(2);
        const distMi = (pro.distance / 1609.344).toFixed(2);
        console.log(
          `  ${i + 1}. ${pro.fullName} | lat=${proLat.toFixed(6)}, lng=${proLng.toFixed(6)} | ` +
          `${distMi} mi / ${distKm} km from site`
        );
      });
    }
    console.log('');

    // The hourly "anyone new for my last search?" check (client: SearchWatcher)
    // only needs to know WHO matches now — not their profiles.
    if (q.watch && !req.publicSearch) {
      return res.json({ ...(approximateLocation && { approximateLocation: true }), ids: results.map((p) => String(p._id)), total: results.length });
    }

    // Nobody in the radius: how far is the nearest pro who fits the same
    // filters? The page then offers "The nearest … is X mi away — widen your
    // search?" instead of a dead end. Only the distance is sent, never who.
    let nearest = null;
    if (results.length === 0) {
      const [closest] = await TradePro.aggregate([
        // Pros whose address was never found sit at the placeholder [0, 0]
        { $match: { ...offersTradeFilter(trade), 'location.coordinates': { $ne: [0, 0] } } },
        { $addFields: tradeFields },
        { $addFields: { distance: haversineExpr } },
        { $match: { distance: { $gt: meters } } },
        ...searchFilters,
        { $sort: { distance: 1 } },
        { $limit: 1 },
        { $project: { distance: 1 } },
      ]);
      if (closest) {
        nearest = { distanceMeters: req.publicSearch ? publicDistance(closest.distance, radius.unit, true) : Math.round(closest.distance) };
      }
    }

    // A visitor sees a preview only: first name + last initial, photo, the
    // searched trade and its rate, the rating and how far — never the id,
    // address, phone, calendar or bookings.
    if (req.publicSearch) {
      const preview = results
        .sort((a, b) => (b.avgGrade ?? 0) - (a.avgGrade ?? 0))
        .slice(0, 20)
        .map((p) => ({
          displayName:     publicName(p.fullName),
          photo:           p.photo ?? null,
          professionality: p.professionality,
          hourlyRate:      p.hourlyRate ?? null,
          employmentType:  p.employmentType ?? null,
          avgGrade:        p.avgGrade ?? null,
          gradeCount:      p.gradeCount ?? 0,
          // no position given → no distance to show
          distanceMeters:  anywhere ? null : publicDistance(p.distance, radius.unit),
        }));
      return res.json({ results: preview, total: results.length, nearest, anywhere });
    }

    // Strip location from response (internal use only)
    const sanitised = results.map(({ location: _loc, ...rest }) => rest);
    // Sort by avgGrade descending — 5-star pros appear first
    sanitised.sort((a, b) => (b.avgGrade ?? 0) - (a.avgGrade ?? 0));
    res.json({ ...(approximateLocation && { approximateLocation: true }), results: sanitised, total: sanitised.length, requiredDate, nearest });
  } catch (err) {
    next(err);
  }
}

// ── Payment Approvals ────────────────────────────────────────────────────────
// GET /api/contractor/receipts
export async function getMyReceipts(req, res, next) {
  try {
    const { tradeName, siteName, tradeId, siteId, dateFrom, dateTo } = req.query;

    // A receipt that could not be issued when the job was paid from the trade
    // pro's wallet is tried again before the list is read
    await retryPendingReceipts({ contractor_id: req.userId });

    const filter = { contractor_id: req.userId, receipt_type: 'contractor' };

    // The pickers send ids: a receipt keeps the name it was issued with, so
    // filtering by today's name found nothing after a rename. Free text is
    // still accepted and matched literally — "A+ Electric" or "Tower (Phase 2)"
    // used to be read as a pattern (and an unclosed "(" was a server error).
    const idIn = receiptIdFilter(tradeId), siteIn = receiptIdFilter(siteId);
    if (idIn)   filter.trade_id = idIn;
    if (siteIn) filter.site_id  = siteIn;
    const tradeText = receiptTextFilter(tradeName), siteText = receiptTextFilter(siteName);
    if (tradeText) filter.trade_name = tradeText;
    if (siteText)  filter.site_name  = siteText;
    if (dateFrom || dateTo) {
      filter.date = {};
      if (dateFrom) filter.date.$gte = dateFrom;
      if (dateTo)   filter.date.$lte = dateTo;
    }

    // TradeLink's commission (and the pro's share, which would reveal it) is not
    // part of the contractor's receipt
    const receipts = await Receipt.find(filter)
      .select({ fee_sum: 0, payment_sum: 0 })
      .sort({ createdAt: -1 })
      .lean();
    res.json({ receipts });
  } catch (err) {
    next(err);
  }
}

// GET /api/contractor/sites/:siteId/messages
// Every message tied to one project, for the "Messages Status" modal on the
// project card. Ownership is enforced against the Site, not just the message's
// contractor field, so another contractor's siteId can't be probed.
export async function getSiteMessages(req, res, next) {
  try {
    const { siteId } = req.params;

    const site = await Site.findOne({ _id: siteId, contractor: req.userId })
      .select('name address')
      .lean();
    if (!site) return res.status(404).json({ message: 'Project not found' });

    // Rate explanations are project settings, not conversation — keep them out
    const messages = await Message.find({ site: siteId, type: { $ne: RATE_EXPLANATION_TYPE } })
      .populate('tradePro', 'fullName professionality photo hourlyRate trades')
      .sort({ createdAt: -1 })
      .lean();

    // 'payment' messages carry a JSON snapshot in `text` rather than prose —
    // decode it here so the client doesn't need to know that storage detail.
    const shaped = messages.map((m) => {
      let snapshot = null;
      if (m.type === 'payment' && m.text) {
        try { snapshot = JSON.parse(m.text); } catch { /* not JSON — leave null */ }
      }
      return {
        _id:            m._id,
        type:           m.type,
        status:         m.status,
        senderType:     m.senderType,
        requestedDate:  m.requestedDate || null,
        // A message saved without its trade: the pro's trade when they have
        // one — never a guess when they have several (an Electrician job was
        // listed as "Painter $80")
        tradeName:      m.tradeName || (proTrades(m.tradePro).length === 1 ? primaryTrade(m.tradePro).name : null),
        workersOffered: m.workersOffered ?? null,
        totalHours:     m.totalHours ?? null,
        min_deposit:    m.min_deposit ?? null,
        depositStatus:  m.depositStatus ?? null,
        createdAt:      m.createdAt,
        updatedAt:      m.updatedAt,
        tradePro:       m.tradePro
          ? {
              _id:             m.tradePro._id,
              fullName:        m.tradePro.fullName,
              // this message's trade, and the pro's rate for it
              professionality: (m.tradeName || proTrades(m.tradePro).length === 1)
                ? bookedTradeName(m.tradePro, m.tradeName)
                : tradesLabel(m.tradePro),
              trades:          proTrades(m.tradePro),
              photo:           m.tradePro.photo ?? null,
              // the rate of that trade — for a message without one, the rate it was sent at
              hourlyRate:      (m.tradeName || proTrades(m.tradePro).length === 1)
                ? rateFor(m.tradePro, bookedTradeName(m.tradePro, m.tradeName))
                : (snapshot?.hourly_rate ?? null),
            }
          : null,
        snapshot,
        text: m.type === 'payment' ? null : (m.text || null),
      };
    });

    res.json({ site, messages: shaped });
  } catch (err) {
    next(err);
  }
}

// GET /api/contractor/receipts/filters
// Drives the two pickers on the contractor's receipts search bar. Both lists are
// derived from real documents rather than free text, so the contractor can only
// filter by values that can actually return a result.
//   trades — trade pros this contractor has an order with (tradehours_orders),
//            which is exactly the set that can appear on one of their receipts.
//   sites  — every project this contractor owns, the same source as the dashboard
//            project cards (Site.contractor), including ones with no receipt yet.
export async function getReceiptFilters(req, res, next) {
  try {
    const [tradeIds, sites] = await Promise.all([
      WorkHoursOrder.distinct('trade_id', { contractor_id: req.userId }),
      Site.find({ contractor: req.userId }).select('name address').sort({ createdAt: -1 }).lean(),
    ]);

    const tradePros = await TradePro.find({ _id: { $in: tradeIds.filter(Boolean) } })
      .select('fullName professionality trades hourlyRate')
      .sort({ fullName: 1 })
      .lean();

    res.json({
      trades: tradePros.map((p) => ({
        id:              String(p._id),
        name:            p.fullName,
        professionality: tradesLabel(p) || null,
      })),
      sites: sites.map((s) => ({
        id:      String(s._id),
        name:    s.name,
        address: s.address ?? '',
      })),
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/contractor/orders — all paid WorkHoursOrders for the logged-in contractor
export async function getMyOrders(req, res, next) {
  try {
    const orders = await WorkHoursOrder.find({ contractor_id: req.userId })
      .populate('trade_id', 'fullName professionality photo trades hourlyRate')
      .populate('site_id',  'name address')
      .sort({ createdAt: -1 })
      .lean();
    // each order's pro with the trade that job was for, and the rate it was paid at
    res.json({ orders: orders.map((o) => ({ ...o, trade_id: o.trade_id && { ...bookingPro(o.trade_id, o.trade_professionality), hourlyRate: o.hourly_rate ?? rateFor(o.trade_id, o.trade_professionality) } })) });
  } catch (err) {
    next(err);
  }
}

// tradehours_orders is APPROVED-ONLY. Pending requests arrive as payment_pending
// Messages. On approve: create WorkHoursOrder (approved) + payment_approved msg
// + delete the pending msg. On reject: create payment_rejected msg + delete pending.

// GET /api/contractor/payment-approvals/count
// Badge count — payment messages with status 'pending' awaiting contractor action.
export async function getPaymentApprovalsCount(req, res, next) {
  try {
    const pendingCount = await Message.countDocuments({
      contractor: req.userId,
      type:       'payment',
      status:     'pending',
    });
    res.json({ pendingCount });
  } catch (err) {
    next(err);
  }
}

// GET /api/contractor/payment-approvals
// Returns pending payment messages shaped to look like order objects so the
// existing UI (PaymentApprovalsPage) works without changes.
export async function getPaymentApprovals(req, res, next) {
  try {
    const msgs = await Message.find({ contractor: req.userId, type: 'payment', status: 'pending' })
      .populate('tradePro', 'fullName professionality photo hourlyRate trades')
      .populate('site',     'name address tradesNeeded')   // ← include tradesNeeded for min hours
      .sort({ createdAt: -1 })
      .lean();

    const orders = await Promise.all(msgs.map(async (m) => {
      const snap = (() => { try { return JSON.parse(m.text || '{}'); } catch { return {}; } })();

      // The trade this work was for, and the pro's rate for it now
      const professionality = await tradeOfHoursRequest(m, snap);
      const liveRate  = rateFor(m.tradePro, professionality) ?? snap.hourly_rate ?? null;
      const actual    = snap.actual_hours ?? 0;
      const workersNo = snap.workers_no   ?? 1;

      // ── Enforce minimum hours from site's tradesNeeded ──────────────────────
      const siteEntry = professionality
        ? m.site?.tradesNeeded?.find(t => t.name?.toLowerCase() === professionality.toLowerCase())
        : null;
      // (a job of several days: the minimum counts once for the job — utils/workLogJob.js)
      const minHours    = await minimumHoursFor({
        proId: m.tradePro?._id ?? m.tradePro, siteId: m.site?._id ?? m.site ?? null, date: m.requestedDate, trade: professionality,
        minHours: (siteEntry?.budgetType === 'hours' && siteEntry?.totalHours > 0) ? siteEntry.totalHours : 0,
      });
      // Use what the trade pro submitted in their work log (snap.workers_no), NOT the site's
      // remaining slots (siteEntry.workers_no) which drops to 0 after everyone is approved.
      const effectiveWorkers = workersNo;  // snap.workers_no ?? 1
      const effective        = minHours > 0 ? Math.max(actual, minHours) : actual;
      const orderSum         = liveRate ? parseFloat((effective * liveRate * effectiveWorkers).toFixed(2)) : 0;

      // ── The deposit that pays for this job: this booking's own share, and
      //    how much of it is still there (same lookup the approval uses) ──────
      const found = await findDepositFor({
        tradeId:      m.tradePro?._id ?? m.tradePro,
        siteId:       m.site?._id ?? m.site ?? null,
        contractorId: req.userId,
        date:         m.requestedDate,
        tradeName:    professionality,
      });
      const depositMsg = found?.record ?? null;
      const usable     = depositMsg && !['expired', 'released'].includes(depositMsg.depositStatus);
      const account    = usable ? await depositAccount(depositMsg, { shared: found.shared }) : null;

      return {
        _id:          m._id,
        trade_id:     bookingPro(m.tradePro, professionality),
        site_id:      { _id: m.site?._id, name: m.site?.name, address: m.site?.address },
        date:         m.requestedDate,
        actual_hours: effective,         // min-enforced billing hours
        submitted_hours: actual,         // what the trade pro actually submitted
        min_hours:    minHours,          // minimum from site (0 if not set)
        hourly_rate:  liveRate,
        workers_no:   effectiveWorkers,  // workers the trade pro submitted in work log
        order_sum:    orderSum,
        min_deposit:  depositMsg?.min_deposit ?? null,
        // What the deposit can still pay towards THIS job (null = no deposit)
        deposit_remaining: depositMsg ? (account ? account.remainingCents / 100 : 0) : null,
        // The hours of this job were already approved and paid (a second
        // request for the same job): it can only be rejected.
        already_paid: !!(await approvedOrderForJob({
          proId:        m.tradePro?._id ?? m.tradePro,
          siteId:       m.site?._id ?? m.site ?? null,
          contractorId: req.userId,
          date:         m.requestedDate,
          trade:        professionality,
        })),
        status:       'pending',
        createdAt:    m.createdAt,
      };
    }));

    res.json({ orders });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/contractor/payment-approvals/:orderId
// Body: { status: 'approved' | 'rejected', overagePiId?, expectedSum? }
// orderId is the _id of the pending payment Message (not a WorkHoursOrder).
// On approval : create WorkHoursOrder (approved, amounts locked) + payment msg (approved) + delete pending msg.
// On rejection: create payment msg (rejected, snapshot in text) + delete pending msg.
//
// ONE approve/reject runs on a request at a time. The request is claimed
// (processingAt) before anything else happens; a second click, a second tab or
// a retry that arrives meanwhile gets 409 `approval_in_progress`. Without this,
// two requests both passed "is it still pending?" while Stripe was being called
// and the same work was paid twice.
export async function updatePaymentApproval(req, res, next) {
  const { orderId } = req.params;
  const body        = req.body ?? {};
  const { status }  = body;

  if (!['approved', 'rejected'].includes(status)) {
    return res.status(400).json({ message: 'status must be "approved" or "rejected"' });
  }
  if (!mongoose.isValidObjectId(orderId)) {
    return res.status(404).json({ message: 'Pending request not found' });
  }

  // Native driver calls: taking and releasing the lock must not send a
  // "messages changed" live update to both users.
  const requestId   = new mongoose.Types.ObjectId(orderId);
  const releaseLock = () => Message.collection
    .updateOne({ _id: requestId }, { $unset: { processingAt: '' } })
    .catch((err) => console.error('[updatePaymentApproval] could not release the lock:', err.message));

  let locked = false;
  try {
    const request = { _id: requestId, contractor: new mongoose.Types.ObjectId(String(req.userId)), type: 'payment', status: 'pending' };
    const now     = new Date();
    const claim   = await Message.collection.updateOne(
      { ...request, $or: [{ processingAt: null }, { processingAt: { $lt: new Date(now.getTime() - APPROVAL_LOCK_MS) } }] },
      { $set: { processingAt: now } }
    );
    if (!claim.modifiedCount) {
      const waiting = await Message.collection.findOne(request, { projection: { _id: 1 } });
      if (!waiting) return res.status(404).json({ message: 'Pending request not found' });
      return res.status(409).json({ code: 'approval_in_progress', message: APPROVAL_IN_PROGRESS_MESSAGE });
    }
    locked = true;

    const out = await settlePaymentRequest({ orderId, userId: req.userId, status, body });

    // Released BEFORE the answer goes out, so the caller's next attempt (e.g.
    // after paying in the popup) never meets its own lock.
    await releaseLock();
    locked = false;
    res.status(out.http).json(out.body);
  } catch (err) {
    if (locked) await releaseLock();
    next(err);
  }
}

const chargeIdOf       = (charge) => (typeof charge === 'string' ? charge : charge?.id ?? null);
const refundedCentsOf  = (pi) => ((pi?.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge.amount_refunded : 0) ?? 0);
const dollarsOf        = (cents) => Math.round(cents) / 100;

// A database write that must not be lost: tried a few times before giving up.
async function withRetry(fn, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); } catch (err) {
      lastErr = err;
      await new Promise((resolve) => setTimeout(resolve, 100 * (i + 1)));
    }
  }
  throw lastErr;
}

/**
 * Approves or rejects one hours request. Runs under the request's lock (see
 * updatePaymentApproval). Returns { http, body }; every early return leaves the
 * request pending, so the contractor can simply try again.
 *
 * Order of the money steps on approval — nothing is approved until the
 * contractor's side is secured:
 *   1. the extra payment above the deposit (verified / charged / asked for)
 *   2. the deposit capture
 *   3. the work order (created once per request, with its amounts)
 *   4. the transfers to the trade pro
 *   5. the unused part of the deposit goes back to the contractor
 */
async function settlePaymentRequest({ orderId, userId, status, body }) {
  const reply = (http, payload) => ({ http, body: payload });

  // The "order" is actually a pending payment message
  const pendingMsg = await Message.findOne({ _id: orderId, contractor: userId, type: 'payment', status: 'pending' })
    .populate('tradePro', 'fullName professionality photo hourlyRate email stripeAccountId stripeOnboarded trades')
    .populate('site',     'name address tradesNeeded')   // ← tradesNeeded for min hours
    .lean();

  if (!pendingMsg) return reply(404, { message: 'Pending request not found' });

  // the order with its pro shown for the trade the job was for, at the rate it was paid
  const populatedOrder = (id) => WorkHoursOrder.findById(id)
    .populate('trade_id', 'fullName professionality photo hourlyRate trades')
    .populate('site_id',  'name address')
    .lean()
    .then((o) => (o?.trade_id ? { ...o, trade_id: { ...bookingPro(o.trade_id, o.trade_professionality), hourlyRate: o.hourly_rate ?? null } } : o));

  // An earlier attempt already created the work order for this request and
  // stopped before removing the request. One request = one order, always.
  const earlier = await WorkHoursOrder.findOne({ paymentRequestId: orderId }).select('_id').lean();
  if (earlier) {
    console.warn(`[updatePaymentApproval] request ${orderId} already has order ${earlier._id} — removing the leftover request, nothing paid again`);
    await Message.findByIdAndDelete(orderId);
    return reply(200, { deleted: true, _id: orderId, order: await populatedOrder(earlier._id) });
  }

  const snap = (() => { try { return JSON.parse(pendingMsg.text || '{}'); } catch { return {}; } })();
  // The trade this work was for, and the pro's rate for it now
  const professionality = await tradeOfHoursRequest(pendingMsg, snap);
  const liveRate = rateFor(pendingMsg.tradePro, professionality) ?? snap.hourly_rate ?? null;
  const actual   = snap.actual_hours ?? 0;

  // ── Enforce minimum hours + site workers from tradesNeeded ───────────────
  const siteEntry = professionality
    ? pendingMsg.site?.tradesNeeded?.find(t => t.name?.toLowerCase() === professionality.toLowerCase())
    : null;
  // (a job of several days: the minimum counts once for the job — utils/workLogJob.js)
  const minHours    = await minimumHoursFor({
    proId: pendingMsg.tradePro._id ?? pendingMsg.tradePro, siteId: pendingMsg.site?._id ?? pendingMsg.site ?? null,
    date: pendingMsg.requestedDate, trade: professionality,
    minHours: (siteEntry?.budgetType === 'hours' && siteEntry?.totalHours > 0) ? siteEntry.totalHours : 0,
  });
  // Use snap.workers_no (submitted in work log) — NOT siteEntry.workers_no (remaining slots)
  const effectiveWorkers = snap.workers_no ?? 1;
  const effective        = minHours > 0 ? Math.max(actual, minHours) : actual;
  const lockedSum        = liveRate ? parseFloat((effective * liveRate * effectiveWorkers).toFixed(2)) : 0;
  const lockedCents      = toCents(lockedSum);

  const tradeId = pendingMsg.tradePro._id ?? pendingMsg.tradePro;
  const siteId  = pendingMsg.site?._id    ?? pendingMsg.site ?? null;

  // The payment remembered from an earlier attempt, and the id the contractor's
  // browser says it paid with. Neither is trusted as-is: one only becomes
  // `overagePiId` after verifyOveragePayment() confirms with Stripe that it is
  // paid, for this contractor, for this request.
  const storedOveragePiId  = pendingMsg.overageIntentId || null;
  const claimedOveragePiId = typeof body.overagePiId === 'string' && body.overagePiId.trim() ? body.overagePiId.trim() : null;
  const thisRequest        = { contractorId: userId, paymentRequestId: orderId };
  const rememberOveragePayment = (piId) => Message.collection
    .updateOne({ _id: pendingMsg._id }, { $set: { overageIntentId: piId } });

  // ── REJECTION ────────────────────────────────────────────────────────────
  if (status === 'rejected') {
    // A payment the contractor already made for this request (paid in the
    // popup, then the approval did not finish) goes back to them.
    if (storedOveragePiId) await releaseOveragePayment({ piId: storedOveragePiId, ...thisRequest, why: 'request_rejected' });
    await Promise.all([
      Message.create({
        tradePro:      tradeId,
        site:          siteId,
        contractor:    userId,
        requestedDate: pendingMsg.requestedDate,
        // which of the pro's trades the hours were for — "Update Order" sends
        // them again for THIS job (the pro may have two that day)
        tradeName:     professionality || null,
        text:       JSON.stringify({ actual_hours: effective, hourly_rate: liveRate, workers_no: effectiveWorkers, order_sum: lockedSum }),
        status:     'rejected',
        type:       'payment',
        senderType: 'contractor',
      }),
      Message.findByIdAndDelete(orderId),
    ]);
    return reply(200, { deleted: true, _id: orderId });
  }

  // ── One job is paid once ──────────────────────────────────────────────────
  // Two hours requests for the same job (same pro, project/contractor, day and
  // trade) can exist. Each one used to be approved and paid on its own: the
  // deposit was taken once, and the second approval charged the card again.
  const job = { proId: tradeId, siteId, contractorId: userId, date: pendingMsg.requestedDate, trade: professionality };
  if (await approvedOrderForJob(job)) {
    return reply(409, { code: 'hours_already_approved', message: JOB_ALREADY_PAID_MESSAGE });
  }
  // …and two of them are never approved side by side
  if (await otherRequestBeingApproved({ requestId: orderId, ...job })) {
    return reply(409, { code: 'approval_in_progress', message: APPROVAL_IN_PROGRESS_MESSAGE });
  }

  // ── No rate, no approval ──────────────────────────────────────────────────
  // The pro no longer has a rate for this job's trade and the request carries
  // none: it used to be approved as $0 — the pro was not paid, the deposit
  // stayed held, and the hours could not be sent again.
  if (liveRate == null) {
    return reply(409, { code: 'no_rate_for_trade', tradeName: professionality || null, message: NO_RATE_FOR_JOB_MESSAGE });
  }

  // ── The amount the contractor confirmed must be the amount approved ───────
  // The total follows the trade pro's CURRENT rate (and the project's minimum
  // hours), so it can change after the page was loaded. The page sends the
  // total it showed; if it is no longer right, nothing is approved and the
  // contractor is shown the new total instead of being charged it silently.
  if (body.expectedSum != null && body.expectedSum !== '') {
    const expected = Number(body.expectedSum);
    if (Number.isFinite(expected) && toCents(expected) !== lockedCents) {
      return reply(409, { code: 'amount_changed', message: AMOUNT_CHANGED_MESSAGE, order_sum: lockedSum, hourly_rate: liveRate });
    }
  }

  // ── The deposit for this job ─────────────────────────────────────────────
  // dep = { record, pi, account } when a hold (or its charge) is there to draw on
  let dep = null;
  let depositExpired = false;     // card hold lapsed — nothing left to capture
  if (lockedCents > 0) {
    const found = await findDepositFor({ tradeId, siteId, contractorId: userId, date: pendingMsg.requestedDate, tradeName: professionality });
    const depositPiId = found?.record?.stripeDepositIntentId;
    if (depositPiId) {
      let pi;
      try {
        pi = await stripe.paymentIntents.retrieve(depositPiId, { expand: ['latest_charge'] });
      } catch (err) {
        // Without Stripe's answer we would have to guess whether the deposit
        // can pay for this job. Nothing is approved on a guess.
        logStripeError('[updatePaymentApproval] deposit check', err);
        return reply(502, { code: 'deposit_check_failed', message: DEPOSIT_CHECK_FAILED_MESSAGE });
      }

      if (pi.status === 'canceled') {
        // A card hold only lasts ~7 days. If it lapsed before this approval,
        // Stripe has already cancelled it and there is nothing to capture:
        // the full amount is charged now (saved card, or the payment popup)
        // and the trade pro is still paid.
        depositExpired = true;
        console.log(`[updatePaymentApproval] ⚠️ deposit hold ${depositPiId} expired (canceled by Stripe) — charging the full amount instead`);
        await Message.updateMany(
          { stripeDepositIntentId: depositPiId, type: 'payment', status: 'deposited' },
          { depositStatus: 'expired' }
        );
      } else if (pi.status === 'requires_capture' || pi.status === 'succeeded') {
        dep = { record: found.record, pi, account: await depositAccount(found.record, { shared: found.shared }) };
      } else {
        // Never authorised (or still processing): there is no money behind this record
        console.warn(`[updatePaymentApproval] deposit ${depositPiId} has status=${pi.status} — not usable, charging the full amount`);
      }
    }
  }

  // What can really be taken from the deposit: this booking's share, and never
  // more than Stripe still has on that hold / charge.
  let availableCents = 0;
  if (dep) {
    const { pi, account } = dep;
    const total = pi.status === 'requires_capture' ? (pi.amount_capturable ?? pi.amount) : (pi.amount_received ?? pi.amount);
    const stripeLeft = total == null ? Infinity
      : pi.status === 'requires_capture' ? total
      : Math.max(0, total - refundedCentsOf(pi) - account.piUsedCents);
    availableCents = Math.min(account.remainingCents, stripeLeft);
  }
  const drawCents  = Math.min(lockedCents, availableCents);   // paid from the deposit
  let overageCents = lockedCents - drawCents;                 // to be paid on top of it

  // An extra amount under $0.50 cannot be charged — Stripe refuses it, and the
  // request could never be approved (only rejected). TradeLink does not bill
  // it: the contractor pays what the deposit covers, and the difference comes
  // out of TradeLink's fee, not out of the trade pro's pay.
  let waivedCents = 0;
  if (overageCents > 0 && overageCents < STRIPE_MIN_CHARGE_CENTS) {
    waivedCents  = overageCents;
    overageCents = 0;
    console.log(`[updatePaymentApproval] extra amount $${dollarsOf(waivedCents)} is under the card minimum — not billed`);
  }
  const billedCents = lockedCents - waivedCents;              // what the contractor pays for this job
  const billedSum   = dollarsOf(billedCents);

  console.log(`[updatePaymentApproval] lockedSum=$${lockedSum} deposit: mode=${dep?.account.mode ?? 'none'} share=$${dollarsOf(dep?.account.shareCents ?? 0)} remaining=$${dollarsOf(dep?.account.remainingCents ?? 0)} draw=$${dollarsOf(drawCents)} overage=$${dollarsOf(overageCents)}`);

  // ── The extra payment (or the full amount when there is no usable deposit) ─
  let overagePiId = null;
  const overageAmt    = dollarsOf(overageCents);
  const overageReason = depositExpired ? 'deposit_expired' : 'overage';
  // Every payment created for this approval is tied to THIS payment request,
  // so it cannot be presented later for a different job.
  const overageMetadata = { siteId: String(siteId), contractorId: String(userId), paymentRequestId: String(orderId) };

  if (overageCents > 0) {
    // A payment that is already there: the one the browser reports, or the one
    // remembered from an earlier attempt. Confirmed with Stripe before anything
    // is approved — an unpaid, foreign, reused or made-up id is never accepted.
    for (const piId of new Set([claimedOveragePiId, storedOveragePiId].filter(Boolean))) {
      const check = await verifyOveragePayment({ piId, contractorId: userId, siteId, paymentRequestId: orderId, amountCents: overageCents });
      if (check.ok) { overagePiId = piId; break; }
    }
    // Kept on the request, so a later attempt finds it even if the browser no
    // longer sends it.
    if (overagePiId && overagePiId !== storedOveragePiId) {
      await rememberOveragePayment(overagePiId)
        .catch((err) => console.error(`[updatePaymentApproval] could not remember payment ${overagePiId}: ${err.message}`));
    }
    if (!overagePiId && claimedOveragePiId) {
      return reply(402, { code: 'payment_not_verified', message: OVERAGE_NOT_VERIFIED_MESSAGE });
    }

    // The remembered payment was not usable as it is: show the same unpaid
    // payment again, wait for it, or give it back and start a new one. A new
    // charge is never made while an earlier one for this request is still live.
    if (!overagePiId && storedOveragePiId) {
      const stored = await inspectStoredOveragePayment({ piId: storedOveragePiId, ...thisRequest, amountCents: overageCents });
      if (stored.action === 'wait') {
        return reply(409, { code: 'payment_processing', message: PAYMENT_PROCESSING_MESSAGE });
      }
      if (stored.action === 'reuse') {
        return reply(402, { needsOverage: true, overageAmount: overageAmt, clientSecret: stored.clientSecret, piId: stored.piId, reason: overageReason });
      }
      await rememberOveragePayment(null);
    }

    if (!overagePiId) {
      // Try to charge off-session using the contractor's saved payment method (no modal)
      const contractor = await Contractor.findById(userId).select('stripeCustomerId stripeDefaultPaymentMethod').lean();
      const description = `TradeLink — Work overage for ${professionality}`;
      const askInPopup = async (customer) => {
        const pi = await stripe.paymentIntents.create({
          amount:                    overageCents,
          currency:                  'usd',
          ...(customer ? { customer } : {}),
          automatic_payment_methods: { enabled: true },
          description,
          metadata:                  overageMetadata,
        });
        await rememberOveragePayment(pi.id);
        return reply(402, { needsOverage: true, overageAmount: overageAmt, clientSecret: pi.client_secret, piId: pi.id, reason: overageReason });
      };

      if (contractor?.stripeDefaultPaymentMethod && contractor?.stripeCustomerId) {
        let charged = null;
        try {
          const offSessionPi = await stripe.paymentIntents.create({
            amount:           overageCents,
            currency:         'usd',
            customer:         contractor.stripeCustomerId,
            payment_method:   contractor.stripeDefaultPaymentMethod,
            confirm:          true,
            off_session:      true,
            description,
            metadata:         overageMetadata,
          });
          // Only a completed charge counts. Anything else (still processing,
          // needs the cardholder) is handled like a failed attempt: cancel it
          // if possible and fall back to the popup.
          if (offSessionPi.status !== 'succeeded') {
            await stripe.paymentIntents.cancel(offSessionPi.id).catch(() => {});
            throw new Error(`off-session payment not completed (status: ${offSessionPi.status})`);
          }
          charged = offSessionPi;
        } catch (offErr) {
          // Off-session failed (3DS required, expired card, etc.) — fall back to modal
          console.warn(`[updatePaymentApproval] off-session overage failed: ${offErr.message} — returning 402 for modal`);
          return askInPopup(contractor.stripeCustomerId);
        }
        overagePiId = charged.id;
        // Remembered at once: if anything below stops this attempt, the next
        // one uses this charge instead of making another. (Outside the try
        // above on purpose — a failure here must never lead to a second charge.)
        await rememberOveragePayment(overagePiId)
          .catch((err) => console.error(`[updatePaymentApproval] could not remember payment ${overagePiId}: ${err.message}`));
        console.log(`[updatePaymentApproval] ✅ off-session overage charge $${overageAmt} — PI ${overagePiId} status=${charged.status}`);
      } else {
        // No saved PM — show modal
        return askInPopup(null);
      }
    }
  } else {
    // Nothing extra is due (any more). A payment made for this request in an
    // earlier attempt is not needed — it goes back to the contractor.
    for (const piId of new Set([storedOveragePiId, claimedOveragePiId].filter(Boolean))) {
      await releaseOveragePayment({ piId, ...thisRequest, why: 'no_longer_needed' });
    }
    if (storedOveragePiId) await rememberOveragePayment(null);
  }

  // ── Stripe: capture the deposit hold ─────────────────────────────────────
  // BEFORE the work order exists. The order used to be created (and the request
  // deleted) first: when the capture then failed, the approval still said
  // "success", nothing ever retried the capture, the trade pro was never paid,
  // and the contractor could neither approve again nor delete the project.
  // Now a failed capture approves nothing and the contractor can try again; an
  // extra payment already made above is remembered and reused.
  let capturedPiId   = null;
  let sourceChargeId = null;      // charge to use as source_transaction for the transfer
  let releasedCents  = 0;         // unused part of this booking's share, back to the contractor
  let releasedOnCard = 0;         // …and what Stripe really let go of on the card
  // The unused part of a deposit goes back when the job it was placed for is
  // approved: the deposit record is this booking's own share AND is for this
  // job's date. A deposit found for another date (or with no date — older
  // data) may still have to pay for other work, so it is left as it is.
  const closesBooking = !!dep && dep.account.mode === 'ledger'
    && !!dep.record.requestedDate && dep.record.requestedDate === pendingMsg.requestedDate;
  if (dep && drawCents > 0) {
    const { pi, record, account } = dep;
    if (pi.status === 'requires_capture') {
      const capturable = pi.amount_capturable ?? pi.amount ?? null;
      let captureCents = capturable;          // older shared record: the whole hold, as before
      if (account.mode === 'ledger') {
        // This booking's part, plus the full share of every OTHER booking the
        // hold covers (a hold can only be captured once — their money must
        // stay). What this booking does not need is simply not captured:
        // Stripe releases it to the contractor's card.
        // (A deposit that is not for this very job date keeps its whole share
        // — see closesBooking.)
        const others = await siblingsRemainingCents(record);
        const keep   = (closesBooking ? drawCents : account.remainingCents) + others;
        captureCents  = capturable == null ? keep : Math.min(capturable, keep);
        releasedCents = closesBooking ? account.remainingCents - drawCents : 0;
        releasedOnCard = capturable == null ? releasedCents : Math.min(releasedCents, Math.max(0, capturable - captureCents));
        // Recorded BEFORE the capture: once Stripe has released the unused
        // part, the books must never still offer it to a later approval.
        if (releasedCents > 0) await setDepositReturned(record._id, account.returnedCents + releasedCents);
      }
      let captured;
      try {
        captured = await stripe.paymentIntents.capture(pi.id, captureCents == null ? {} : { amount_to_capture: captureCents });
      } catch (err) {
        logStripeError('[updatePaymentApproval] deposit capture', err);
        return reply(502, { code: 'deposit_capture_failed', message: CAPTURE_FAILED_MESSAGE });
      }
      capturedPiId   = captured.id ?? pi.id;
      sourceChargeId = chargeIdOf(captured.latest_charge);
      console.log(`[updatePaymentApproval] ✅ captured $${dollarsOf(captureCents)} of PI ${capturedPiId} — chargeId=${sourceChargeId} released=$${dollarsOf(releasedCents)}`);

      // The deposit is now CHARGED, not merely held — record that on the
      // deposit records. Own try: a failed status write must not be reported
      // as a Stripe capture problem.
      try {
        await Message.updateMany(
          { stripeDepositIntentId: capturedPiId, type: 'payment', status: 'deposited', depositStatus: 'held' },
          { depositStatus: 'captured' }
        );
      } catch (statusErr) {
        console.error('[updatePaymentApproval] could not mark deposit captured:', statusErr.message);
      }
    } else {
      // Already charged by an earlier approval on the same hold
      capturedPiId   = pi.id;
      sourceChargeId = chargeIdOf(pi.latest_charge);
      console.log(`[updatePaymentApproval] PI already captured — chargeId=${sourceChargeId}, using as source_transaction`);
    }
  }

  // ── Amounts ──────────────────────────────────────────────────────────────
  // Fee and payout follow the full job amount. When a tiny extra amount was
  // not billed, the trade pro still gets their full payout and the fee absorbs
  // the difference (the payout can never exceed what the contractor paid).
  const feeFull      = parseFloat((lockedSum * PLATFORM_FEE_PERCENT / 100).toFixed(2));
  const payoutCents  = Math.min(toCents(lockedSum - feeFull), billedCents);
  const payoutAmount = dollarsOf(payoutCents);
  const feeDollars   = dollarsOf(billedCents - payoutCents);
  const depositTransferCents = Math.min(payoutCents, drawCents);
  const overageTransferCents = payoutCents - depositTransferCents;

  // ── APPROVAL ─────────────────────────────────────────────────────────────
  // Create the WorkHoursOrder now (first and only time it enters the
  // collection) — with every amount and payment id already on it. They used to
  // be added by a second write after the transfers: when that write failed, an
  // order that HAD been paid stayed "unpaid" with no amounts, for good. With
  // the amounts on record from the start, the wallet's check against Stripe's
  // own transfer list (settleOwedTransfers) can always put such an order right.
  const newOrder = await WorkHoursOrder.create({
    contractor_id: userId,
    trade_id:      tradeId,
    site_id:       siteId,
    date:          pendingMsg.requestedDate,
    actual_hours:  effective,     // min-enforced hours
    hourly_rate:   liveRate,
    trade_professionality: professionality || null,
    workers_no:    effectiveWorkers,  // workers submitted in work log
    order_sum:     lockedSum,
    status:        'approved',
    paymentRequestId: pendingMsg._id,
    waived_sum:       dollarsOf(waivedCents),
    ...(billedCents > 0 ? {
      stripePaymentIntentId:        capturedPiId,
      stripeOveragePaymentIntentId: overagePiId,
      deposit_sum:                  dollarsOf(drawCents),
      depositMessageId:             dep && drawCents > 0 ? dep.record._id : null,
      payment_sum:                  payoutAmount,
      fee_sum:                      feeDollars,
      transferred_sum:              0,
      paymentStatus:                'pending',
      // The transfers below are being sent — the wallet must not send them too
      settlingAt:                   new Date(),
    } : waivedCents > 0 ? {
      // The whole job is under the card minimum: nothing is billed and nothing
      // is owed — the order is closed, not left "unpaid" for ever.
      payment_sum: 0, fee_sum: 0, transferred_sum: 0, paymentStatus: 'paid',
    } : {}),
  });
  // order_sum is recalculated from hours × rate when the order is created; when
  // part of it was not billed it is set to what the contractor really pays.
  if (waivedCents > 0) await WorkHoursOrder.findByIdAndUpdate(newOrder._id, { order_sum: billedSum });

  await Promise.all([
    Message.create({
      tradePro:      tradeId,
      site:          siteId,
      contractor:    userId,
      requestedDate: pendingMsg.requestedDate,
      tradeName:     professionality || null,
      order_sum:     billedSum,
      status:        'approved',
      type:          'payment',
      senderType:    'contractor',
    }),
    Message.findByIdAndDelete(orderId),
  ]);

  // ── Stripe: transfer to the trade pro ────────────────────────────────────
  const stripeAccountId = pendingMsg.tradePro?.stripeAccountId ?? null;
  let transferId   = null;
  // Cents that Stripe actually accepted as transfers to the trade pro. The
  // order is 'paid' only when this covers the whole payout — a job can be paid
  // in two parts (deposit + extra payment) and one part can fail.
  let transferredCents = 0;
  let fullyPaid        = false;
  let owedAmount       = 0;
  // Set when the payout could not be sent — drives the trade pro's
  // "check your bank account" prompt and suppresses receipt issuance.
  let payoutBlocked = null;
  // Non-fatal Stripe problems are collected and returned to the caller rather
  // than only reaching the server log — approval still succeeded, but the
  // contractor needs to know the payout didn't actually reach the trade pro.
  const stripeWarnings = [];
  let returnedToContractorCents = releasedOnCard;

  if (billedCents > 0) {
    // ── Verify the trade pro's wallet can receive the money ──────────────────
    // Earnings collect in the pro's Stripe wallet account (no bank needed —
    // they add one when they press "Payout"). Only an active transfers
    // capability is required; otherwise the amount stays owed and is
    // delivered from the Wallet page later (POST /trade/wallet/payout).
    const readiness = await verifyCanReceiveTransfers(stripeAccountId);
    if (!readiness.ready) {
      payoutBlocked = readiness;
      console.log(`[updatePaymentApproval] ⚠️ payout blocked (${readiness.code}) — ${readiness.message}`);
      stripeWarnings.push({
        stage:   'payout_blocked',
        code:    readiness.code,
        message: `${pendingMsg.tradePro?.fullName ?? 'The trade professional'} could not be paid — ${readiness.message} They have been emailed. The work is approved and the amount is still owed.`,
      });
    }

    if (readiness.ready && depositTransferCents > 0 && sourceChargeId) {
      try {
        const transfer = await stripe.transfers.create({
          amount:             depositTransferCents,
          currency:           'usd',
          destination:        stripeAccountId,
          source_transaction: sourceChargeId,
          description:        `TradeLink — ${professionality} work payment (deposit)`,
          metadata:           { orderId: String(newOrder._id), siteId: String(siteId) },
        });
        transferId = transfer.id;
        transferredCents += depositTransferCents;
        console.log(`[updatePaymentApproval] ✅ deposit transfer $${dollarsOf(depositTransferCents)} → ${stripeAccountId} — transfer_id: ${transferId}`);
      } catch (err) {
        logStripeError('[updatePaymentApproval] deposit transfer', err);
        stripeWarnings.push({ stage: 'deposit_transfer', message: TRANSFER_FAILED_FOR_CONTRACTOR });
        payoutBlocked = { code: 'transfer_failed', message: TRANSFER_FAILED_FOR_TRADE };
      }
    }

    if (readiness.ready && depositTransferCents > 0 && !sourceChargeId) {
      stripeWarnings.push({
        stage:   'deposit_unavailable',
        message: 'The deposit could not be charged, so this payment was not sent to the trade professional yet. The work is approved and the amount is still owed.',
      });
    }

    // Overage transfer from the extra PI the contractor just paid
    if (readiness.ready && overageTransferCents > 0 && overagePiId) {
      try {
        const overagePI      = await stripe.paymentIntents.retrieve(overagePiId);
        const overageCharge  = chargeIdOf(overagePI.latest_charge);
        if (overageCharge) {
          const ovTr = await stripe.transfers.create({
            amount:             overageTransferCents,
            currency:           'usd',
            destination:        stripeAccountId,
            source_transaction: overageCharge,
            description:        `TradeLink — ${professionality} work payment (overage)`,
            metadata:           { orderId: String(newOrder._id), siteId: String(siteId) },
          });
          console.log(`[updatePaymentApproval] ✅ overage transfer $${dollarsOf(overageTransferCents)} → ${stripeAccountId} — transfer_id: ${ovTr.id}`);
          transferredCents += overageTransferCents;
          if (!transferId) transferId = ovTr.id; // fallback if no deposit transfer
        } else {
          console.error(`[updatePaymentApproval] overage PI ${overagePiId} has no charge — overage part not transferred`);
        }
      } catch (err) {
        logStripeError('[updatePaymentApproval] overage transfer', err);
        stripeWarnings.push({ stage: 'overage_transfer', message: TRANSFER_FAILED_FOR_CONTRACTOR });
        payoutBlocked = payoutBlocked ?? { code: 'transfer_failed', message: TRANSFER_FAILED_FOR_TRADE };
      }
    }

    // ── Was the WHOLE payout delivered? ──────────────────────────────────────
    // A transfer id only proves that one transfer went through. The job counts
    // as paid when the transferred amount covers the payout. A part that did
    // not go through stays owed and is delivered from the trade pro's Wallet
    // (settleOwedTransfers) — it used to be written off as 'paid'.
    fullyPaid  = !!transferId && transferredCents >= payoutCents;
    owedAmount = Math.max(0, payoutCents - transferredCents) / 100;

    if (transferId && !fullyPaid) {
      const sent = (transferredCents / 100).toFixed(2);
      const partial = `Only $${sent} of the $${payoutAmount.toFixed(2)} payout could be sent. The remaining $${owedAmount.toFixed(2)} is still owed and will be delivered to the trade professional's wallet.`;
      console.error(`[updatePaymentApproval] ⚠️ PARTIAL payout for order ${newOrder._id}: sent $${sent} of $${payoutAmount} — $${owedAmount} still owed`);
      stripeWarnings.push({ stage: 'payout_incomplete', message: partial });
      payoutBlocked = {
        code:    'transfer_incomplete',
        message: `$${sent} of your $${payoutAmount.toFixed(2)} was delivered to your wallet. The remaining $${owedAmount.toFixed(2)} could not be sent yet — it will be delivered the next time you press Payout in your Wallet.`,
      };
    }

    // Store the transfer result + payment status on the order. Written
    // unconditionally so a skipped or failed payout is still reflected. The
    // money has already moved at this point, so the write is retried; if it
    // still fails the order keeps its amounts and 'pending' status, and the
    // wallet's check against Stripe corrects it — it is never left blank.
    let recordSaved = true;
    try {
      await withRetry(() => WorkHoursOrder.findByIdAndUpdate(newOrder._id, {
        stripePaymentIntentId: capturedPiId,
        stripeOveragePaymentIntentId: overagePiId ?? null,
        stripeTransferId:      transferId,
        transferred_sum:       transferredCents / 100,
        paymentStatus:         fullyPaid ? 'paid' : (payoutBlocked ? 'failed' : 'pending'),
        payment_sum:           payoutAmount,
        fee_sum:               feeDollars,
        receiptSent:           false,
        payoutBlockedCode:     fullyPaid ? null : (payoutBlocked?.code    ?? null),
        payoutBlockedReason:   fullyPaid ? null : (payoutBlocked?.message ?? null),
        settlingAt:            null,
      }));
    } catch (writeErr) {
      recordSaved = false;
      console.error(`[updatePaymentApproval] ❌ could not record the payout of order ${newOrder._id} (sent ${transferredCents} cents, transfer ${transferId ?? '—'}): ${writeErr.message}`);
      stripeWarnings.push({
        stage:   'record_update',
        message: 'The work is approved, but our records could not be updated right now. They will be corrected automatically — nothing will be paid twice.',
      });
    }

    // ── The unused part of this booking's deposit goes back ──────────────────
    // Only needed when the hold was already charged by an earlier approval (a
    // capture made here simply did not take the unused part). It used to stay
    // with TradeLink until the project was deleted — and for Quick Search
    // bookings, which have no project, for good.
    if (closesBooking && dep.pi.status === 'succeeded') {
      const { pi, record, account } = dep;
      const unusedCents = account.remainingCents - drawCents;
      if (unusedCents > 0) {
        // Never more than Stripe still has on the charge after what belongs to
        // approved work and to the other bookings.
        const received    = pi.amount_received ?? pi.amount ?? 0;
        const othersCents = await siblingsRemainingCents(record);
        const freeCents   = received - refundedCentsOf(pi) - account.piUsedCents - drawCents - othersCents;
        const refundCents = Math.min(unusedCents, Math.max(0, freeCents));
        if (refundCents > 0) {
          try {
            await stripe.refunds.create(
              {
                payment_intent: pi.id,
                amount:         refundCents,
                reason:         'requested_by_customer',
                metadata:       { orderId: String(newOrder._id), depositMessageId: String(record._id), why: 'unused_deposit_after_approval' },
              },
              // the same unused amount of the same booking is refunded once
              { idempotencyKey: `unused-share-${record._id}-${account.returnedCents}-${refundCents}` }
            );
            await setDepositReturned(record._id, account.returnedCents + refundCents);
            returnedToContractorCents += refundCents;
            console.log(`[updatePaymentApproval] ✅ refunded unused deposit $${dollarsOf(refundCents)} — PI ${pi.id}, deposit record ${record._id}`);
          } catch (err) {
            logStripeError('[updatePaymentApproval] unused deposit refund', err);
            stripeWarnings.push({
              stage:   'deposit_refund',
              message: `The unused part of your deposit ($${dollarsOf(refundCents).toFixed(2)}) could not be returned to your card right now. Please contact TradeLink support.`,
            });
          }
        }
      }
    }

    // Receipts are proof that money moved, so they are issued ONLY once Stripe
    // confirms the payout. Issuing one earlier would burn a sequential receipt
    // number on a non-payment and produce a duplicate when the payout later
    // clears. When the payout hasn't settled, both parties get a plain notice
    // instead — no receipt number consumed, no PDF, no false claim of payment.
    // (Skipped when the payout could not be recorded: the receipts are then
    // issued when the record is corrected.)
    if (recordSaved) try {
      const contractor = await Contractor.findById(userId).select('companyName email').lean();
      const contractorEmail = contractor?.email;
      const tradeName        = pendingMsg.tradePro?.fullName        ?? 'Trade Pro';
      const siteDoc          = await Site.findById(siteId).select('name address').lean();
      const siteName         = siteDoc?.name    ?? '—';
      const tradeEmail       = pendingMsg.tradePro?.email;
      const displayDate      = newOrder.date
        ? new Date(newOrder.date + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
        : '—';

      // ── Payout did NOT settle in full: notices only, no receipts ────
      if (!fullyPaid) {
        const reasonMessage = payoutBlocked?.message
          ?? 'The payment provider has not confirmed the transfer yet.';

        // Delivered independently. The trade pro's notice is the whole point
        // of this branch — it is the only thing telling them their payout is
        // stuck — so it must not depend on the contractor's send succeeding.
        await deliverMailWarning({
          to:    contractorEmail,
          stage: 'contractor_notice_email',
          build: () => contractorApprovalPendingEmail({
            contractorName: contractor?.companyName, tradeName, siteName, displayDate,
            orderSum: billedSum, reasonMessage,
          }),
        }, stripeWarnings);

        await deliverMailWarning({
          to:    tradeEmail,
          stage: 'trade_notice_email',
          build: () => tradePayoutBlockedEmail({
            // the part that is still owed (the whole payout when nothing was sent)
            tradeName, siteName, displayDate, payoutAmount: owedAmount || payoutAmount, reasonMessage,
          }),
        }, stripeWarnings);

      } else {
        // ── Payout confirmed: issue numbered receipts + receipt emails ──
        // Shared with the Stripe webhook so both payment routes produce the
        // same numbered, ledger-backed record. See utils/receipts.js.
        const issued = await issueOrderReceipts({
          order:        newOrder,
          contractor:   contractor ?? { _id: userId },
          tradePro:     pendingMsg.tradePro,
          site:         siteDoc,
          siteId,
          orderSum:     billedSum,
          feeDollars,
          payoutAmount,
          feePercent:   PLATFORM_FEE_PERCENT,
          warnings:     stripeWarnings,
        });

        // Unchanged meaning: tracks that the contractor's receipt went out.
        if (issued.contractor?.ok) {
          await WorkHoursOrder.findByIdAndUpdate(newOrder._id, { receiptSent: true });
        }
      }
    } catch (emailErr) {
      console.error('[updatePaymentApproval] approval email failed:', emailErr.message);
      stripeWarnings.push({ stage: 'approval_email', message: 'An email about this approval could not be sent. The approval itself was saved.' });
    }
  }

  return reply(200, {
    deleted: true,
    _id:     orderId,
    order:   await populatedOrder(newOrder._id),
    // Unused deposit that went back to the contractor's card with this approval
    ...(returnedToContractorCents > 0 ? { depositReturned: dollarsOf(returnedToContractorCents) } : {}),
    // Present only when something went wrong downstream of approval (payout
    // skipped/failed, receipt email failed). The approval itself succeeded.
    ...(stripeWarnings.length ? { warnings: stripeWarnings } : {}),
  });
}

// ── GET /contractor/trade-grades/eligible ────────────────────────────────────
// Returns every approved order for this contractor that hasn't been graded yet.
// Each order is independently gradable — same trade on the same site can appear
// multiple times if they completed multiple orders.
export async function getGradableTrades(req, res, next) {
  try {
    const contractorId = req.userId;

    // All approved orders for this contractor (each row = one gradable opportunity)
    const orders = await WorkHoursOrder.find({ contractor_id: contractorId, status: 'approved' })
      .populate('trade_id', 'fullName professionality photo trades hourlyRate')
      .populate('site_id',  'name')
      .sort({ createdAt: -1 })
      .lean();

    if (!orders.length) return res.json({ trades: [] });

    // The trade pro must still exist — they are the subject of the rating.
    // The site must NOT be required: direct-search bookings carry site_id: null,
    // and demanding one made every direct-hire job permanently unratable.
    const valid = orders.filter(o => o.trade_id);

    // Remove orders that have already been graded as 'trade' type (keyed by order_id)
    const existing = await TradeGrade.find({ contractor_id: contractorId, grade_type: 'trade' }).select('order_id').lean();
    const gradedOrderIds = new Set(existing.map(g => String(g.order_id)));

    const gradable = valid
      .filter(o => !gradedOrderIds.has(String(o._id)))
      .map(o => ({
        order_id:        o._id,
        order_date:      o.date,          // YYYY-MM-DD string for display
        trade_id:        o.trade_id._id,
        trade_name:      o.trade_id.fullName,
        professionality: o.trade_professionality ?? tradesLabel(o.trade_id),
        photo:           o.trade_id.photo || null,
        site_id:         o.site_id?._id  ?? null,
        site_name:       o.site_id?.name ?? null,
      }));

    res.json({ trades: gradable });
  } catch (err) {
    next(err);
  }
}

// ── POST /contractor/trade-grades/photo ──────────────────────────────────────
// Upload a single grade review photo to Cloudinary. Returns { url }.
export async function uploadGradePhoto(req, res, next) {
  try {
    if (!req.file) return res.status(400).json({ message: 'No file uploaded.' });
    const result = await uploadPhoto(req.file.buffer, 'tradelink/grade-photos');
    res.json({ url: result.secure_url });
  } catch (err) {
    next(err);
  }
}

// ── POST /contractor/trade-grades ────────────────────────────────────────────
// Submit a grade (1–5) with optional review text and photo URLs.
export async function submitTradeGrade(req, res, next) {
  try {
    const { order_id, trade_grade, review_text, photos } = req.body;
    const grade = parseGrade(trade_grade);
    if (!order_id || grade === null) {
      return res.status(400).json({ message: 'order_id and trade_grade (1–5) are required.' });
    }

    const review = normaliseReviewText(review_text);
    if (!review.ok) return res.status(400).json({ message: review.message });

    // The order is the only source of truth for who may grade whom. Taking
    // trade_id / site_id from the body instead would let any signed-in
    // contractor rate any trade pro on a job they had no part in — including a
    // job that does not exist — which is a review-bombing vector.
    const order = await WorkHoursOrder.findOne({
      _id:           order_id,
      contractor_id: req.userId,
      status:        'approved',
    }).lean();

    if (!order) {
      return res.status(404).json({ message: 'No approved order found for this account.' });
    }

    // A rating is only editable for a short window after it was first left,
    // otherwise a score could be quietly rewritten long after the fact.
    const existing = await TradeGrade.findOne({ order_id: order._id, grade_type: 'trade' }).lean();
    const editable = canEditGrade(existing);
    if (!editable.allowed) return res.status(409).json({ message: editable.message });

    const photoUrls = sanitisePhotoUrls(photos);

    // Keyed on (order, direction). Without grade_type in the filter this upsert
    // matches the trade pro's review OF this contractor for the same order and
    // silently overwrites it.
    const doc = await TradeGrade.findOneAndUpdate(
      { order_id: order._id, grade_type: 'trade' },
      {
        contractor_id: req.userId,
        trade_id:      order.trade_id,
        site_id:       order.site_id ?? null,
        order_id:      order._id,
        grade_type:   'trade',
        trade_grade: grade, grade_name: GRADE_NAMES_MAP[grade],
        review_text: review.text,
        photos: photoUrls,
        date: new Date(),
        ...(existing
          ? { editedAt: new Date(), editCount: (existing.editCount ?? 0) + 1 }
          : {}),
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    // Recalculate average and count for this trade across ALL contractors/sites.
    // grade_type is essential: contractor-type rows store trade_id = the pro who
    // WROTE the review, so without it a pro's public score absorbs the grades
    // they hand out to contractors.
    const [agg] = await TradeGrade.aggregate([
      { $match: { trade_id: doc.trade_id, grade_type: 'trade' } },
      { $group: { _id: '$trade_id', avg: { $avg: '$trade_grade' }, count: { $sum: 1 } } },
    ]);

    if (agg) {
      await TradePro.findByIdAndUpdate(doc.trade_id, {
        avgGrade:   Math.round(agg.avg * 10) / 10,  // 1 decimal place, e.g. 4.3
        gradeCount: agg.count,
      });
    }

    res.status(201).json({ grade: doc, avgGrade: agg?.avg ?? grade, gradeCount: agg?.count ?? 1 });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: 'Already graded.' });
    next(err);
  }
}

// ── GET /contractor/trade-grades/:tradeId/reviews ─────────────────────────────
// Returns all reviews (text + photos) for a specific trade pro, newest first.
// Uses the { trade_id: 1, createdAt: -1 } index for fast lookup.
export async function getTradeReviews(req, res, next) {
  try {
    const { tradeId } = req.params;

    const [pro, reviews] = await Promise.all([
      TradePro.findById(tradeId).select('fullName professionality photo avgGrade gradeCount trades hourlyRate').lean(),
      // grade_type is required: rows this pro wrote ABOUT contractors also carry
      // trade_id, and without the filter they surface here as reviews OF the pro.
      TradeGrade.find({ trade_id: tradeId, grade_type: 'trade' })
        .sort({ createdAt: -1 })
        .populate('contractor_id', 'companyName')
        .populate('site_id', 'name')
        .lean(),
    ]);

    if (!pro) return res.status(404).json({ message: 'Trade pro not found.' });

    res.json({
      pro: {
        _id:           String(pro._id),
        fullName:      pro.fullName,
        professionality: tradesLabel(pro),
        trades:        proTrades(pro),
        photo:         pro.photo ?? null,
        avgGrade:      pro.avgGrade ?? null,
        gradeCount:    pro.gradeCount ?? 0,
      },
      reviews: reviews.map(r => ({
        _id:          String(r._id),
        trade_grade:  r.trade_grade,
        grade_name:   r.grade_name,
        review_text:  r.review_text ?? '',
        photos:       r.photos ?? [],
        date:         r.date,
        createdAt:    r.createdAt,
        edited:       (r.editCount ?? 0) > 0,
        editedAt:     r.editedAt ?? null,
        contractorName: r.contractor_id?.companyName ?? 'Anonymous',
        siteName:       r.site_id?.name ?? null,
      })),
    });
  } catch (err) {
    next(err);
  }
}
