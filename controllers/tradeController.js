import mongoose from 'mongoose';
import { siteLocationLabel } from '../utils/siteLocation.js';
import { getBookedSiteIds, siteForTrade, maskBookingsForTrade } from '../utils/siteVisibility.js';
import TradePro, { EMPLOYMENT_TYPES } from '../models/TradePro.js';
import Contractor from '../models/Contractor.js';
import Message from '../models/Message.js';
import Site from '../models/Site.js';
import WorkHoursOrder from '../models/WorkHoursOrder.js';
import Receipt from '../models/Receipt.js';
import TradeGrade, { GRADE_NAMES_MAP } from '../models/TradeGrade.js';
import { parseGrade, normaliseReviewText, sanitisePhotoUrls, canEditGrade } from '../utils/gradeValidation.js';
import jwt from 'jsonwebtoken';
import { uploadPhoto } from '../utils/cloudinary.js';
import { geocodeAddress } from '../utils/geocode.js';
import { getWorkersCommitted } from '../utils/workerSlots.js';
import { isPastDate, clientToday } from '../utils/dateKeys.js';
import { validHourlyRate, acceptableHourlyRate, isRateOutOfRange, RATE_RANGE_MESSAGE, NO_OWN_RATE_MESSAGE } from '../utils/hourlyRate.js';
import { validJobHours } from '../utils/jobHours.js';
import { bookingStep, depositAmount, notifyContractorNextStep, rateChange } from '../utils/bookingFlow.js';
import { saveTradeProLocation, usesLiveGps, hasNoPosition, retryMissingPosition } from '../utils/tradeProLocation.js';
import { owedDollars } from '../utils/orderPayout.js';
import { exactCaseInsensitive } from '../utils/escapeRegex.js';
import { cleanTradeName, TRADE_NAME_MESSAGE } from '../utils/tradeName.js';
import { tradeOfBooking, bookedTradesByDay, dayOpenForTrade, bookingsOn } from '../utils/bookedTrade.js';
import { jobDays } from '../utils/jobDays.js';
import { BOOKING_TYPES, DEPOSIT_HELD } from '../utils/depositLedger.js';
import { withWorkLogLock, WorkLogBusyError, openWorkInTrades, tradesTakenOff, tradeInUseError, approvedOrderForJob, pendingRequestForJob } from '../utils/workLogJob.js';
import { tradesLabel } from '../utils/tradeList.js';
import { proTrades, tradeNames, primaryTrade, rateFor, bookedTradeName, offersTrade, parseTradeList, withTrades, offersTradeFilter, tradeEntry as proTradeEntry } from '../utils/tradeList.js';
import { receiptIdFilter, receiptTextFilter } from '../utils/receiptFilters.js';
import { retryPendingReceipts } from '../utils/receipts.js';
import { cleanText, requireText, validZip, ZIP_MESSAGE } from '../utils/requiredText.js';
import { searchRadius } from '../utils/searchRadius.js';
import { cleanWorkingHours } from '../utils/workingHours.js';

// Force BSON Double so MongoDB stores as Float64, not Int32
const toDouble = (v) => new mongoose.mongo.Double(parseFloat(v));

// ── Working-day helpers (mirrors client-side logic) ───────────────────────────
const _hCache = {};
function _nthWeekday(y, m, wd, n) {
  let c = 0;
  for (let d = 1; d <= 31; d++) {
    const dt = new Date(y, m, d);
    if (dt.getMonth() !== m) break;
    if (dt.getDay() === wd && ++c === n)
      return `${y}-${String(m+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
  }
}
function _lastWeekday(y, m, wd) {
  for (let d = new Date(y, m+1, 0).getDate(); d >= 1; d--)
    if (new Date(y, m, d).getDay() === wd)
      return `${y}-${String(m+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
}
function getUSHolidays(y) {
  if (_hCache[y]) return _hCache[y];
  const h = new Set();
  [[0,1],[5,19],[6,4],[10,11],[11,25]].forEach(([mo, da]) => {
    const dt = new Date(y, mo, da); const dow = dt.getDay();
    if (dow === 6) dt.setDate(da - 1); else if (dow === 0) dt.setDate(da + 1);
    h.add(`${dt.getFullYear()}-${String(dt.getMonth()+1).padStart(2,'0')}-${String(dt.getDate()).padStart(2,'0')}`);
  });
  [_nthWeekday(y,0,1,3), _nthWeekday(y,1,1,3), _lastWeekday(y,4,1),
   _nthWeekday(y,8,1,1), _nthWeekday(y,9,1,2), _nthWeekday(y,10,4,4)]
    .filter(Boolean).forEach(d => h.add(d));
  return (_hCache[y] = h);
}
function isWorkingDay(dateStr) {
  const dt = new Date(dateStr + 'T12:00:00'); const dow = dt.getDay();
  return dow !== 0 && dow !== 6 && !getUSHolidays(dt.getFullYear()).has(dateStr);
}
function computeWorkingRange(startDateStr, totalHours) {
  const need = Math.ceil(totalHours / 8);
  const dt = new Date(startDateStr + 'T12:00:00'); const days = [];
  while (days.length < need) {
    const key = `${dt.getFullYear()}-${String(dt.getMonth()+1).padStart(2,'0')}-${String(dt.getDate()).padStart(2,'0')}`;
    if (isWorkingDay(key)) days.push(key);
    dt.setDate(dt.getDate() + 1);
  }
  return days;
}
// GET /api/trade/me
export async function getMe(req, res, next) {
  try {
    // Badge count = items still awaiting this trade pro's action. The status
    // filter matters: without it an availability request the trade pro already
    // approved kept counting forever, so the navbar badge never cleared. Note
    // 'approval' messages are born status:'approved' (they're contractor→trade
    // notices, not requests), so they correctly never contribute to the badge.
    // getMessages() still returns every status — the modal needs the approved
    // ones both to show history and to derive its same-site/date conflict set.
    const [trade, messageCount] = await Promise.all([
      TradePro.findById(req.userId),
      Message.countDocuments({
        tradePro: req.userId,
        type:     { $in: ['availability', 'approval'] },
        status:   'pending',
      }),
    ]);

    const tradeObj = trade.toObject();

    // ── Enrich bookings with totalHours + workers_no from site + message ──────
    // TradePro.bookings only stores siteId/siteName/dates/status.
    // WorkingHoursModal needs:
    //   • totalHours  — minimum hours guard (from site tradesNeeded)
    //   • workers_no  — workers THIS trade pro is bringing (from accepted application msg)
    if (tradeObj.bookings?.length && proTrades(tradeObj).length) {
      const siteIds = [...new Set(
        tradeObj.bookings.filter(b => b.siteId).map(b => String(b.siteId))
      )];

      if (siteIds.length > 0) {
        // 1. Fetch totalHours from site tradesNeeded
        const [sites, acceptedMsgs] = await Promise.all([
          Site.find(
            { _id: { $in: siteIds } },
            { 'tradesNeeded.name': 1, 'tradesNeeded.totalHours': 1, 'tradesNeeded.budgetType': 1, 'tradesNeeded.tradeProId': 1 }
          ).lean(),
          // 2. Fetch workersOffered from the trade pro's accepted application for each site
          Message.find({
            tradePro: req.userId,
            site:     { $in: siteIds },
            type:     'application',
            status:   'accepted',
          }).select('site workersOffered').lean(),
        ]);

        const siteMap = {};
        const slotsBySite = {};      // every slot of the project, for a booking that names its trade
        for (const site of sites) {
          slotsBySite[String(site._id)] = site.tradesNeeded ?? [];
          // The slot this pro fills (they may offer several trades)
          const entry = site.tradesNeeded?.find((t) => String(t.tradeProId) === String(req.userId) && offersTrade(tradeObj, t.name))
            ?? site.tradesNeeded?.find((t) => offersTrade(tradeObj, t.name));
          if (entry) {
            siteMap[String(site._id)] = {
              totalHours: entry.totalHours ?? null,
              budgetType: entry.budgetType ?? null,
            };
          }
        }
        // A pro booked on one project for two trades: each booking gets the
        // hours of ITS trade (both used to get the hours of the first one)
        const infoFor = (b) => {
          const own = b.tradeName && slotsBySite[String(b.siteId)]
            ?.find((t) => String(t.name ?? '').toLowerCase() === String(b.tradeName).toLowerCase());
          return own
            ? { totalHours: own.totalHours ?? null, budgetType: own.budgetType ?? null }
            : siteMap[String(b.siteId)];
        };

        // workers_no = what this trade pro offered (from their accepted application)
        const workersBySite = {};
        for (const msg of acceptedMsgs) {
          workersBySite[String(msg.site)] = msg.workersOffered ?? 1;
        }

        tradeObj.bookings = tradeObj.bookings.map(b => {
          const siteInfo = infoFor(b);
          // Booking document stores workers_no directly; fall back to accepted application message
          const workers  = b.workers_no || workersBySite[String(b.siteId)] || 1;
          return siteInfo
            ? { ...b, totalHours: siteInfo.totalHours, budgetType: siteInfo.budgetType, workers_no: workers }
            : { ...b, workers_no: workers };
        });
      }
    }

    // The bookings snapshot stores a project's real name + address from the
    // moment the trade pro APPLIED — hide them until the contractor confirms.
    tradeObj.bookings = await maskBookingsForTrade(req.userId, tradeObj.bookings);

    res.json({ trade: { ...withTrades(tradeObj), availabilityMessages: messageCount } });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/trade/me
export async function updateMe(req, res, next) {
  try {
    const { fullName, phone, address, city, state, zip, professionality, hourlyRate, locationConsent, employmentType, trades: tradesInput } = req.body;
    const updates = {};
    // Work type is mandatory, as at sign-up: it can be changed, not cleared
    // ('' used to clear it here).
    if (employmentType !== undefined) {
      if (!EMPLOYMENT_TYPES.includes(employmentType)) {
        return res.status(400).json({ code: 'work_type_required', message: 'Please choose your work type: "self_employed" or "subcontractor".' });
      }
      updates.employmentType = employmentType;
    }
    // Name and phone are mandatory: spaces-only is not a value
    const required = {};
    if (fullName !== undefined) required.fullName = [fullName, 'Full name'];
    if (phone    !== undefined) required.phone    = [phone, 'Phone'];
    const checked = requireText(required);
    if (checked.error) return res.status(400).json(checked.error);
    Object.assign(updates, checked.values);

    // Address: street, city and state are optional; the ZIP is mandatory (it
    // places the pro on the map), so it can be changed but not emptied.
    if (address !== undefined) updates.address = cleanText(address);
    if (city    !== undefined) updates.city    = cleanText(city).slice(0, 80);
    if (state   !== undefined) {
      const st = cleanText(state).toUpperCase();
      if (st && !/^[A-Z]{2}$/.test(st)) {
        return res.status(400).json({ code: 'state_invalid', field: 'state', message: 'State must be a 2-letter code, for example NY.' });
      }
      updates.state = st;
    }
    if (zip !== undefined) {
      if (!validZip(zip)) return res.status(400).json({ code: 'zip_required', field: 'zip', message: ZIP_MESSAGE });
      updates.zip = String(zip).trim();
    }
    // ── Trades and their rates (utils/tradeList.js) ──
    // The app sends the whole list. An older client may still send one trade
    // and/or one rate: those change the MAIN trade (the first in the list).
    let newTrades;
    if (tradesInput !== undefined) {
      const storedPro = await TradePro.findById(req.userId).select('professionality trades hourlyRate').lean();
      const parsed = parseTradeList(tradesInput, { stored: proTrades(storedPro) });
      if (parsed.error) return res.status(400).json(parsed.error);
      newTrades = parsed.trades;
    } else if (professionality !== undefined || hourlyRate !== undefined) {
      const current = await TradePro.findById(req.userId).select('professionality trades hourlyRate').lean();
      newTrades = proTrades(current).map((t) => ({ ...t }));
      if (!newTrades.length) newTrades = [{ name: '', hourlyRate: 0 }];
      // The app shows "Painter, Plumber" as the pro's trade line; an older
      // version sends that line back with its form. It is not a trade name:
      // it used to REPLACE the main trade (the pro was no longer found as a
      // Painter). The line as it stands means "unchanged".
      const unchangedLine = professionality !== undefined && String(professionality).trim() === tradesLabel(current);
      if (professionality !== undefined && !unchangedLine) {
        const tradeName = cleanTradeName(professionality);
        if (tradeName) {
          // …and it cannot turn the main trade into one already in the list
          if (newTrades.slice(1).some((t) => String(t.name).toLowerCase() === tradeName.toLowerCase())) {
            return res.status(400).json({ code: 'trade_duplicate', tradeName, message: `${tradeName} is already in your trades.` });
          }
          newTrades[0].name = tradeName;
        } else if (newTrades[0].name !== professionality) {
          // Trade Info sends the whole form back: an old account whose stored
          // trade would not pass today can still save its other fields.
          return res.status(400).json({ code: 'trade_required', message: TRADE_NAME_MESSAGE });
        }
      }
      if (hourlyRate !== undefined) {
        // Can be changed, not removed — bookings and deposits need it
        if (!validHourlyRate(hourlyRate) && !isRateOutOfRange(hourlyRate)) {
          return res.status(400).json({ code: 'hourly_rate_required', message: 'Your hourly rate must be a number above $0.' });
        }
        if (!acceptableHourlyRate(hourlyRate)) {
          return res.status(400).json({ code: 'hourly_rate_required', message: RATE_RANGE_MESSAGE });
        }
        newTrades[0].hourlyRate = Number(hourlyRate);
      }
    }
    if (newTrades) {
      // A trade with open work stays on the list (its rate can change): the
      // job's pay is that trade's rate, and with the trade gone the hours
      // were saved and approved as $0.
      const current  = await TradePro.findById(req.userId).select('professionality trades hourlyRate').lean();
      const takenOff = tradesTakenOff(proTrades(current), newTrades);
      if (takenOff.length) {
        const open = await openWorkInTrades(req.userId, takenOff);
        if (open.length) return res.status(409).json(tradeInUseError(open));
      }
      updates.trades = newTrades;
      // the list replaces the old single trade + rate
      updates.$unset = { professionality: '', hourlyRate: '' };
    }
    if (locationConsent !== undefined) updates.locationConsent = locationConsent === true || locationConsent === 'true';

    if (req.file) {
      const result = await uploadPhoto(req.file.buffer, 'tradelink/profiles');
      updates.photo = result.secure_url;
    }

    const before = await TradePro.findById(req.userId).select('address city state zip locationConsent location').lean();

    let trade = await TradePro.findByIdAndUpdate(
      req.userId,
      updates,
      { new: true, runValidators: true }
    );

    // New address → move the pro's map position to it, unless live GPS is
    // driving their position (production with location sharing on)
    const addressChanged = before && trade && ['address', 'city', 'state', 'zip'].some(
      (k) => updates[k] !== undefined && (before[k] ?? '') !== (trade[k] ?? ''));
    // Sharing switched off → back to the registered address. The pro used to
    // stay at their last GPS point, for as long as they kept sharing off.
    // (Only 'live' mode ever moves a pro away from their address.)
    const sharingTurnedOff = usesLiveGps() && before && trade && before.locationConsent === true && trade.locationConsent === false;
    if (trade && (
      (addressChanged && (!usesLiveGps() || !trade.locationConsent)) ||
      sharingTurnedOff ||
      hasNoPosition(before)   // the sign-up lookup failed: every save tries again
    )) {
      if (await retryMissingPosition(req.userId)) trade = await TradePro.findById(req.userId);
    }
    // Same masking as GET /me — this response carries the bookings snapshot too.
    const tradeObj = withTrades(trade.toObject());
    tradeObj.bookings = await maskBookingsForTrade(req.userId, tradeObj.bookings);
    res.json({ trade: tradeObj });
  } catch (err) {
    next(err);
  }
}

// GET /api/trade/approve-booking?token=...  (public — clicked from email)
export async function approveBooking(req, res) {
  const page = (title, body, color = '#0ea5e9') => `
    <!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${title} — TradeLink</title>
    <style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:Arial,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f8fafc;padding:24px}</style>
    </head><body>
    <div style="max-width:480px;width:100%;background:#fff;border-radius:20px;box-shadow:0 4px 32px rgba(0,0,0,.08);overflow:hidden">
      <div style="background:linear-gradient(135deg,${color},#f59e0b);padding:28px;text-align:center">
        <h1 style="color:#fff;font-size:24px;font-weight:800;letter-spacing:-.5px">TradeLink</h1>
      </div>
      <div style="padding:32px;text-align:center">${body}</div>
    </div></body></html>`;

  try {
    const { token } = req.query;
    if (!token) return res.status(400).send(page('Error', '<p style="color:#ef4444;font-size:15px">Missing booking token.</p>', '#ef4444'));

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const { tradeId, date, siteName, siteAddress,
            siteId = null, tradeName = '', workersOffered = 1 } = decoded;

    console.log(`\n[approveBooking] ── TOKEN ────────────────────────────`);
    console.log(`  tradeId       : ${tradeId}`);
    console.log(`  date          : ${date}`);
    console.log(`  siteName      : ${siteName}`);
    console.log(`  siteId        : ${siteId ?? '⚠️  NULL (old token)'}`);
    console.log(`  tradeName     : "${tradeName}"`);
    console.log(`  workersOffered: ${workersOffered}`);

    const pro = await TradePro.findById(tradeId);
    if (!pro) return res.status(404).send(page('Error', '<p style="color:#ef4444;font-size:15px">Trade professional not found.</p>', '#ef4444'));

    // The trade this booking is for (the pro may offer several)
    const bookedTrade = bookedTradeName(pro, tradeName);
    console.log(`  booked trade  : ${bookedTrade}`);

    const displayDate = new Date(date + 'T12:00:00').toLocaleDateString('en-US', {
      weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    });

    // Fetch site data for totalHours and workers_no calculation
    const site = siteId ? await Site.findById(siteId).select('tradesNeeded').lean() : null;
    const tradeSlot = site?.tradesNeeded?.find(
      (t) => t.name?.toLowerCase() === (bookedTrade || '').toLowerCase()
    );
    console.log(`  site found    : ${site ? 'YES' : 'NO (siteId was null)'}`);
    console.log(`  tradeSlot     : ${tradeSlot ? JSON.stringify({ name: tradeSlot.name, workers_no: tradeSlot.workers_no }) : 'NOT FOUND'}`);

    // Pull any existing entry for same site, then push confirmed 'booked' with full context
    await TradePro.findByIdAndUpdate(tradeId, {
      // only this trade's booking — the pro may also be booked there for another trade
      $pull: siteId ? { bookings: { siteId, tradeName: { $in: [bookedTrade, null, ''] } } } : { bookings: { siteName } },
    });
    await TradePro.findByIdAndUpdate(tradeId, {
      $push: { bookings: {
        siteId:       siteId ?? undefined,
        siteName,
        siteAddress,
        tradeName:    bookedTrade || null,
        booking_date: date,
        dates:        [date],
        status:       'booked',
        totalHours:   tradeSlot?.totalHours ?? null,
        workers_no:   workersOffered,
      }},
    });
    console.log(`[approveBooking] ✓ booking pushed for "${siteName}" on ${date}`);

    // Mark the matching pending availability message as approved
    // Also handles already-approved messages (re-click) by looking up by any status
    // …the availability request of THIS trade. It used to take any pending
    // message of that day — the request for the pro's other trade, or an hours
    // request waiting for the contractor.
    const thisRequest = {
      tradePro: tradeId, requestedDate: date, type: 'availability',
      tradeName: { $in: [exactCaseInsensitive(bookedTrade || ''), null, ''] },
      ...(siteId ? { site: siteId } : {}),
    };
    const approvedMsg = await Message.findOneAndUpdate(
      { ...thisRequest, status: 'pending' },
      { status: 'approved' },
      { new: true }
    );
    // Fallback: message may already be approved (link clicked twice) — still find it for siteId
    const msgForSite = approvedMsg
      ?? await Message.findOne(thisRequest).lean();

    console.log(`[approveBooking] approvedMsg : ${approvedMsg ? 'FOUND+UPDATED' : 'null (already approved or not found)'}`);
    console.log(`[approveBooking] msgForSite  : ${msgForSite ? `site=${msgForSite.site}` : 'null'}`);

    // Decrement workers_no and set assigned on the site trade slot
    const resolvedSiteId = siteId || msgForSite?.site;
    console.log(`[approveBooking] resolvedSiteId: ${resolvedSiteId ?? '⚠️  NONE — skipping site update'}`);

    if (resolvedSiteId && bookedTrade) {
      const resolvedSite = site ?? await Site.findById(resolvedSiteId).select('tradesNeeded').lean();
      const tradeKey = bookedTrade;
      const slot = resolvedSite?.tradesNeeded?.find(
        (t) => t.name?.toLowerCase() === tradeKey.toLowerCase()
      );
      console.log(`[approveBooking] slot lookup key="${tradeKey}" → ${slot ? `workers_no=${slot.workers_no}` : '⚠️  NOT FOUND'}`);

      // workers_no is a fixed total set by the contractor — it's never
      // decremented; "assigned" (fully staffed) is derived live instead.
      let isFullyStaffed = true;
      if (slot?.workers_no != null) {
        const alreadyApproved = await getWorkersCommitted(resolvedSiteId, tradeKey);
        isFullyStaffed = alreadyApproved >= slot.workers_no;
      }
      console.log(`[approveBooking] isFullyStaffed=${isFullyStaffed}`);

      const siteSet = {
        'tradesNeeded.$.assigned':     isFullyStaffed,
        'tradesNeeded.$.tradeProId':   tradeId,
        'tradesNeeded.$.requiredDate': date,
      };

      const updateResult = await Site.updateOne(
        {
          _id: resolvedSiteId,
          'tradesNeeded.name': exactCaseInsensitive(tradeKey),
        },
        { $set: siteSet }
      );
      console.log(`[approveBooking] Site.updateOne result: matched=${updateResult.matchedCount} modified=${updateResult.modifiedCount}`);
    } else {
      console.log(`[approveBooking] ⚠️  SKIPPED site update — resolvedSiteId=${resolvedSiteId} trade=${bookedTrade}`);
    }

    const body = `
      <div style="font-size:48px;margin-bottom:16px">✅</div>
      <h2 style="color:#0f172a;font-size:20px;font-weight:800;margin-bottom:8px">You're confirmed!</h2>
      <p style="color:#475569;font-size:14px;line-height:1.6;margin-bottom:20px">
        Hi <strong>${pro.fullName}</strong>, your availability for the job below has been recorded.
      </p>
      <div style="background:#f0f9ff;border:2px solid #0ea5e9;border-radius:12px;padding:16px;margin-bottom:8px">
        <p style="color:#0369a1;font-size:16px;font-weight:800;margin-bottom:6px">📅 ${displayDate}</p>
        <p style="color:#0f172a;font-size:14px;font-weight:700;margin-bottom:2px">🏗️ ${siteName}</p>
        ${siteAddress ? `<p style="color:#64748b;font-size:13px">📍 ${siteAddress}</p>` : ''}
      </div>
      <p style="color:#94a3b8;font-size:12px;margin-top:16px">This day has been marked as booked in your TradeLink calendar.</p>`;

    res.send(page('Booking Confirmed', body));
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(400).send(page('Link Expired', '<p style="color:#f59e0b;font-size:15px">This approval link has expired. Please ask the contractor to send a new request.</p>', '#f59e0b'));
    }
    res.status(400).send(page('Invalid Link', '<p style="color:#ef4444;font-size:15px">This link is invalid or has already been used.</p>', '#ef4444'));
  }
}

// PATCH /api/trade/location
// body: { lat, lng }  — called every minute from the trade dashboard
export async function updateLocation(req, res, next) {
  try {
    const { lat, lng } = req.body;
    if (lat === undefined || lng === undefined)
      return res.status(400).json({ message: 'lat and lng are required' });

    // A number, or text that is entirely a number ("40.65") — not "40abc", an
    // array, or true (parseFloat used to accept those).
    const coord = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) ? Number(v) : NaN;
    const la = coord(lat), ln = coord(lng);
    if (!Number.isFinite(la) || !Number.isFinite(ln))
      return res.status(400).json({ message: 'lat and lng must be numbers' });
    // A position that is not on Earth. Checked here because the map index
    // rejects it at write time — that surfaced as a 500, after "last seen" had
    // already been saved with the bad value.
    if (la < -90 || la > 90 || ln < -180 || ln > 180)
      return res.status(400).json({ message: 'lat must be between -90 and 90, and lng between -180 and 180' });

    // Only with the pro's SAVED consent. The Trade Info switch used to send the
    // position the moment it was flipped — before Save, so Cancel left the pro
    // moved (and their position recorded) while sharing was still "off".
    const pro = await TradePro.findById(req.userId).select('locationConsent').lean();
    if (!pro) return res.status(404).json({ message: 'Trade pro not found' });
    if (!pro.locationConsent) {
      return res.json({ message: 'Location sharing is off — position not saved', saved: false });
    }

    // Always kept as "last seen". In 'live' mode (production) it also moves the
    // pro on the map — they drive between jobs. In 'address' mode (testing)
    // the map position stays at their registered address.
    await TradePro.updateOne(
      { _id: req.userId },
      { $set: { lastSeenLocation: { lat: la, lng: ln, at: new Date() } } },
    );
    if (usesLiveGps()) await saveTradeProLocation(req.userId, { lat: la, lng: ln });
    res.json({ message: 'Location updated', saved: true });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/trade/schedule
// body: { busyDays: ["2026-05-18", "2026-05-22", ...] }
export async function updateSchedule(req, res, next) {
  try {
    const { busyDays } = req.body;
    const trade = await TradePro.findByIdAndUpdate(
      req.userId,
      { busyDays: Array.isArray(busyDays) ? busyDays : [] },
      { new: true }
    );
    res.json({ busyDays: trade.busyDays });
  } catch (err) {
    next(err);
  }
}

// GET /api/trade/messages
// Returns availability requests + approvals sent TO this trade pro (not their own applications)
export async function getMessages(req, res, next) {
  try {
    const [messages, pro, offers] = await Promise.all([
      Message.find({
        tradePro: req.userId,
        type: { $in: ['availability', 'approval'] },
      })
        .populate('site',       'name address zip city type photo tradesNeeded')
        .populate('sourceSite', 'zip city address type photo')
        .populate('contractor', 'companyName email')
        .sort({ createdAt: -1 })
        .lean(),
      TradePro.findById(req.userId).select('professionality hourlyRate trades').lean(),
      // The bookings made when this trade pro said yes to a request — they
      // carry what each one is waiting for (confirmation, deposit, nothing)
      Message.find({ tradePro: req.userId, type: 'worker_offer' })
        .select('contractor site requestedDate type status min_deposit depositStatus tradeName')
        .sort({ createdAt: -1 })
        .lean(),
    ]);

    // What a request the trade pro already answered is waiting for now — so
    // they are not left with "approved" and no idea what happens next.
    // …of the same trade: a pro asked for two trades by one contractor on one
    // day has two bookings (it used to show the other trade's step on both).
    // A booking saved without its trade stands for any trade.
    const jobKey = (m, trade) => `${String(m.contractor?._id ?? m.contractor ?? '')}:${m.site ? String(m.site._id ?? m.site) : 'direct'}:${m.requestedDate || ''}:${String(trade ?? '').toLowerCase()}`;
    const offerByKey = new Map();
    for (const o of offers) {                                                                   // newest first
      const key = jobKey(o, o.tradeName);
      if (!offerByKey.has(key)) offerByKey.set(key, o);
    }
    const nextStepOf = (m) => {
      if (m.status !== 'approved') return null;
      if (m.type === 'approval') return bookingStep(m);
      return bookingStep(offerByKey.get(jobKey(m, m.tradeName)) ?? offerByKey.get(jobKey(m, '')));
    };

    // An availability request arrives BEFORE the contractor has confirmed
    // anyone, so the project's name/address stay hidden until they do — and
    // other trades' budgets and rate notes are never included at all.
    const booked = await getBookedSiteIds(req.userId, messages.map((m) => m.site?._id));
    // Card details for the trade pro: what is needed and what it would pay
    const details = (m) => {
      const trade   = bookedTradeName(pro, m.tradeName);
      const slot    = m.site?.tradesNeeded?.find((t) => t.name?.toLowerCase() === (trade || '').toLowerCase());
      const hours   = slot?.totalHours ?? m.totalHours ?? null;
      const workers = m.workersOffered ?? 1;
      const rate    = rateFor(pro, trade);
      return {
        tradeNeeded:  trade || slot?.name || null,
        hoursPerWorker: hours,
        estimatedPay: rate && hours ? parseFloat((workers * rate * hours).toFixed(2)) : null,
        // Direct request: only the project's photo, type and "City · ZIP"
        sourceSite: m.sourceSite
          ? { photo: m.sourceSite.photo ?? null, type: m.sourceSite.type ?? null, label: siteLocationLabel(m.sourceSite) }
          : null,
      };
    };

    res.json({
      messages: messages.map((m) => ({
        ...m,
        ...details(m),
        nextStep: nextStepOf(m),
        ...(m.site && {
          site: siteForTrade(m.site, {
            booked:       booked.has(String(m.site._id)),
            ownTradeName: bookedTradeName(pro, m.tradeName),
          }),
        }),
      })),
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/trade/schedule-bookings
// Every date commitment for this trade pro, read live from the messages
// collection (applications, availability requests, worker offers) rather
// than the tradepros.bookings snapshot — a trade pro can be booked at more
// than one site on the same date (different workers), and the snapshot only
// ever holds one entry per date. 'approval' messages are excluded since
// they're just a notification copy of an 'application'/'availability' that's
// already counted.
export async function getScheduleBookings(req, res, next) {
  try {
    const [messages, trade] = await Promise.all([
      Message.find({
        tradePro: req.userId,
        type: { $in: ['application', 'availability', 'worker_offer'] },
        requestedDate: { $nin: [null, ''] },
      })
        .populate('site', 'name address zip city type')
        .select('site contractor requestedDate workersOffered totalHours status tradeName type')
        .lean(),
      TradePro.findById(req.userId).select('professionality trades hourlyRate').lean(),
    ]);

    // approveMessage() always spawns a 'worker_offer' successor the moment an
    // 'availability' request is approved — the availability record itself never
    // represents a standalone commitment. Keep only the most authoritative record
    // per site(+contractor)/date (worker_offer > application/availability) so this
    // is the single source of truth for BOTH the calendar cell and the action strip —
    // a 'worker_offer' still pending contractor confirmation correctly shows as
    // 'pending', not 'booked', even though the trade's own approval already exists.
    const rank = { worker_offer: 2, application: 1, availability: 1 };
    const bestByKey = new Map();
    for (const m of messages) {
      // A request saved without a trade name is for the pro's own trade — the
      // same name approveMessage() puts on the worker offer that follows it.
      const tradeKey = bookedTradeName(trade, m.tradeName).toLowerCase();
      const key = `${m.site?._id ?? `direct:${m.contractor}`}_${m.requestedDate}_${tradeKey}`;
      const existing = bestByKey.get(key);
      if (!existing || (rank[m.type] ?? 0) > (rank[existing.type] ?? 0)) {
        bestByKey.set(key, m);
      }
    }

    // Message.totalHours is only ever set for direct-search requests — for
    // site-based bookings the minimum-hours guard lives on Site.tradesNeeded,
    // so it has to be looked up per site+trade (same as getMe() already does
    // for tradeObj.bookings). Without this, WorkingHoursModal's min-hours
    // SweetAlert2 never fires for site-based clock lines.
    const siteIds = [...new Set([...bestByKey.values()].filter(m => m.site?._id).map(m => String(m.site._id)))];
    const siteHoursMap = {};
    // keyed by project AND trade — a pro may work two of their trades on one project
    const hoursKey = (siteId, tradeName) => `${siteId}:${String(tradeName ?? '').toLowerCase()}`;
    if (siteIds.length && proTrades(trade).length) {
      const sites = await Site.find(
        { _id: { $in: siteIds } },
        { 'tradesNeeded.name': 1, 'tradesNeeded.totalHours': 1 }
      ).lean();
      for (const site of sites) {
        for (const entry of site.tradesNeeded ?? []) {
          if (offersTrade(trade, entry.name)) siteHoursMap[hoursKey(site._id, entry.name)] = entry.totalHours ?? null;
        }
      }
    }

    // Real project name + address only once the contractor has confirmed this
    // trade pro — a pending application shows "City · ZIP" instead.
    const confirmedSites = await getBookedSiteIds(req.userId, siteIds);

    const bookings = [...bestByKey.values()].map((m) => {
      const siteId = m.site?._id ? String(m.site._id) : null;
      const reveal = siteId && confirmedSites.has(siteId);
      return {
        date:         m.requestedDate,
        siteId,
        siteName:     m.site
          ? (reveal ? m.site.name : siteLocationLabel(m.site))
          : (m.tradeName || '—'),
        siteAddress:  reveal ? (m.site.address || '') : '',
        contractorId: m.contractor ? String(m.contractor) : null,
        workers:      m.workersOffered ?? 1,
        totalHours:   siteId ? (siteHoursMap[hoursKey(siteId, bookedTradeName(trade, m.tradeName))] ?? null) : (m.totalHours ?? null),
        tradeName:    bookedTradeName(trade, m.tradeName),
        status:       ['accepted', 'approved'].includes(m.status) ? 'booked' : 'pending',
      };
    });

    res.json({ bookings });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/trade/messages/:id/approve
export async function approveMessage(req, res, next) {
  try {
    const workersOffered = Math.max(1, parseInt(req.body?.workersOffered) || 1);

    // Only a contractor's availability request can be approved here. Without
    // the type, a trade pro could "approve" their own worker offer (skipping
    // the contractor's confirmation, and asking for the deposit twice) or their
    // own project application (the slot then showed as full).
    const msg = await Message.findOne({ _id: req.params.id, tradePro: req.userId, type: 'availability', senderType: 'contractor' })
      .populate('site',       'name address tradesNeeded')
      .populate('contractor', 'companyName email');
    if (!msg) return res.status(404).json({ message: 'Message not found' });
    if (msg.status === 'approved') return res.json({ message: 'Already approved' });
    if (msg.status !== 'pending') {
      return res.status(409).json({ code: 'request_closed', message: 'This request is no longer open.' });
    }

    const pro = await TradePro.findById(req.userId).select('professionality hourlyRate fullName trades');

    // No hourly rate → the deposit (workers × rate × hours) can never be
    // calculated. Saying yes anyway led to a dead end: the contractor could not
    // confirm the booking, was never asked for a deposit, and the trade pro —
    // the only one who can fix it — was never told. Stop here and say so.
    // The trade asked for (the pro may offer several) and their rate for it
    const tradeName = bookedTradeName(pro, msg.tradeName);
    const proRate   = rateFor(pro, tradeName);
    // Asked for a trade that is not in the pro's list (it was taken off after
    // the request): "set your hourly rate" was the wrong thing to say.
    if (msg.tradeName && !offersTrade(pro, msg.tradeName)) {
      return res.status(409).json({
        code:      'trade_not_offered',
        tradeName: String(msg.tradeName),
        message:   `This request is for ${msg.tradeName}, which is not in your trades. Add ${msg.tradeName} with its hourly rate in Trade Info to approve it, or decline the request.`,
      });
    }
    if (!proRate) {
      return res.status(409).json({ code: 'no_hourly_rate', message: NO_OWN_RATE_MESSAGE });
    }

    // How many workers the contractor asked for (before the trade pro's answer replaces it)
    const workersRequested = msg.workersOffered ?? 1;

    // Find the relevant trade slot for context
    const tradeSlot = msg.site?.tradesNeeded?.find(
      (t) => t.name?.toLowerCase() === tradeName.toLowerCase()
    );

    const totalHours = tradeSlot?.totalHours ?? null;

    // Mark the request as approved + save the workers chosen by the trade pro
    // — in ONE step that only succeeds while it is still pending. Two approvals
    // arriving together (two tabs, a retry) used to both read "pending", and
    // each made its own booking, calendar entry, email and deposit.
    const claimed = await Message.findOneAndUpdate(
      { _id: msg._id, tradePro: req.userId, type: 'availability', status: 'pending' },
      { $set: {
        status: 'approved',
        workersOffered,
        // Keep the trade name on the request too, so it always pairs up with the
        // worker offer created below (older requests were saved without one).
        ...(!msg.tradeName && tradeName ? { tradeName } : {}),
      } },
      { new: true },
    );
    if (!claimed) return res.json({ message: 'Already approved' });   // the other approval took it

    let offer;   // the booking created below — what the contractor acts on next
    if (msg.site) {
      // Site-linked flow — push booking and notify contractor
      await TradePro.findByIdAndUpdate(req.userId, {
        // only this trade's booking — the pro may also be booked there for another trade
        $pull: { bookings: { siteId: msg.site._id, tradeName: { $in: [tradeName, null, ''] } } },
      });
      await TradePro.findByIdAndUpdate(req.userId, {
        $push: { bookings: {
          siteId:       msg.site._id,
          siteName:     msg.site.name,
          siteAddress:  msg.site.address,
          tradeName:    tradeName || null,
          booking_date: msg.requestedDate,
          dates:        [msg.requestedDate],
          status:       'booked',
          totalHours:   totalHours,
          workers_no:   workersOffered,
        }},
      });
      offer = await Message.create({
        tradePro:      req.userId,
        site:          msg.site._id,
        contractor:    msg.contractor,
        requestedDate: msg.requestedDate,
        tradeName:     tradeName,
        workersOffered,
        rateAtRequest: msg.rateAtRequest ?? null,
        status:        'pending',
        type:          'worker_offer',
        senderType:    'trade',
      });
      console.log(`[approveMessage] worker_offer created — ${tradeName} offering ${workersOffered} workers for "${msg.site.name}"`);
    } else {
      // Direct search — no site, but still mark the date in trade's calendar and notify contractor
      await TradePro.findByIdAndUpdate(req.userId, {
        $push: { bookings: {
          siteId:       null,
          contractorId: msg.contractor?._id ?? msg.contractor ?? null,
          tradeName:    tradeName || null,
          siteName:     msg.contractor?.companyName || tradeName || 'Direct Request',
          siteAddress:  '',
          booking_date: msg.requestedDate,
          dates:        [msg.requestedDate],
          status:       'booked',
          totalHours:   msg.totalHours ?? null,
          workers_no:   workersOffered,
        }},
      });
      // Quick Search request: the contractor already said how many workers and
      // how many hours. When the trade pro agrees to exactly that, there is
      // nothing left to confirm — the booking is confirmed here and the
      // contractor is asked for the deposit at once. (It used to wait for a
      // second "Approve workers" click in Job Applications, which is where an
      // approved booking got stuck.) A different number of workers still goes
      // to the contractor to confirm — and so does a different PRICE: when the
      // trade pro's hourly rate is no longer the one the contractor saw when
      // they asked, the contractor confirms the new rate first. (A request
      // from before the rate was kept has nothing to compare with, so it is
      // confirmed by the contractor too.)
      const sameRate = msg.rateAtRequest != null && Number(msg.rateAtRequest) === Number(proRate);
      const agreed   = workersOffered === workersRequested && validJobHours(msg.totalHours) && sameRate;
      offer = await Message.create({
        tradePro:      req.userId,
        site:          null,
        contractor:    msg.contractor,
        requestedDate: msg.requestedDate,
        tradeName:     tradeName,
        workersOffered,
        totalHours:    msg.totalHours ?? null,
        rateAtRequest: msg.rateAtRequest ?? null,
        status:        agreed ? 'approved' : 'pending',
        min_deposit:   agreed ? depositAmount({ workers: workersOffered, rate: proRate, hours: msg.totalHours }) : null,
        type:          'worker_offer',
        senderType:    'trade',
      });
      console.log(`[approveMessage] direct-search worker_offer created (${offer.status}) — ${tradeName} offering ${workersOffered} workers on ${msg.requestedDate}`);
    }

    // Tell the contractor what happens next (pay the deposit / confirm the
    // workers). An email that fails must not undo the booking.
    await notifyContractorNextStep(offer, {
      contractor: msg.contractor, tradePro: pro, siteName: msg.site?.name ?? null,
    });

    // rateChanged: the booking waits for the contractor because of the new rate
    res.json({ ok: true, nextStep: bookingStep(offer), rateChanged: !!rateChange(offer, proRate) });
  } catch (err) {
    next(err);
  }
}

// POST /api/trade/reschedule
// Trade pro requests a new date for an existing booking — sends pending message to contractor
export async function requestReschedule(req, res, next) {
  try {
    const { siteId, newDate, tradeName: movedTrade } = req.body;
    if (!siteId || !newDate) return res.status(400).json({ message: 'siteId and newDate required' });

    const pro = await TradePro.findById(req.userId).select('fullName professionality busyDays bookings trades hourlyRate');
    if (!pro) return res.status(404).json({ message: 'Trade pro not found' });

    const site = await Site.findById(siteId).select('contractor name address zip city type tradesNeeded');
    if (!site) return res.status(404).json({ message: 'Site not found' });

    // Which of the pro's trades this booking is: the one the app names (a pro
    // can hold two jobs on a project — the request used to be saved for the
    // first slot found, so rescheduling the Electrician job moved the Painter
    // one), else the slot they fill on the project
    const sameName = (t) => String(t.name ?? '').toLowerCase() === String(movedTrade ?? '').trim().toLowerCase();
    const mySlot = (movedTrade && site.tradesNeeded?.find((t) => sameName(t) && offersTrade(pro, t.name)))
      || (site.tradesNeeded?.find((t) => String(t.tradeProId) === String(req.userId) && offersTrade(pro, t.name))
      ?? site.tradesNeeded?.find((t) => offersTrade(pro, t.name)));
    const myTrade = mySlot?.name ?? primaryTrade(pro)?.name ?? '';

    // Only for a job the pro is booked on. Any project id was accepted: if the
    // contractor then approved the request, the date of that project's trade
    // changed for a pro who was never on it.
    const bookedHere = (pro.bookings ?? []).some((b) => b.status === 'booked' && String(b.siteId ?? '') === String(siteId)
      && (!b.tradeName || !myTrade || b.tradeName.toLowerCase() === myTrade.toLowerCase()));
    if (!bookedHere) {
      return res.status(409).json({ code: 'not_booked', message: 'You are not booked on this project, so its date cannot be changed.' });
    }

    // Availability check — the new date must not be a busy day, and must be
    // open for THIS trade (a day booked for the pro's other trade is fine)
    const isBusy = pro.busyDays?.includes(newDate);
    const isOpen = dayOpenForTrade(await bookedTradesByDay(pro), newDate, myTrade);
    if (isBusy || !isOpen) {
      return res.status(409).json({ notAvailable: true });
    }

    // Create a reschedule request message to the contractor
    await Message.create({
      tradePro:      req.userId,
      site:          siteId,
      contractor:    site.contractor,
      requestedDate: newDate,
      tradeName:     myTrade,
      status:        'pending',
      senderType:    'trade',
      type:          'reschedule',
    });

    // This endpoint accepts any siteId, so the real name is only echoed back to
    // a trade pro the contractor has confirmed on the project.
    const confirmed = (await getBookedSiteIds(req.userId, [siteId])).has(String(siteId));
    res.json({ ok: true, siteName: confirmed ? site.name : siteLocationLabel(site) });
  } catch (err) {
    next(err);
  }
}

// DELETE /api/trade/bookings
// Trade pro removes a booking and resets the site's assignment
export async function removeBooking(req, res, next) {
  try {
    const { siteId, tradeName } = req.body;
    if (!siteId) return res.status(400).json({ message: 'siteId required' });

    const pro = await TradePro.findById(req.userId).select('professionality trades hourlyRate');
    if (!pro) return res.status(404).json({ message: 'Trade pro not found' });

    // The job the app names — ONE of the pro's trades on this project. (A pro
    // can hold two jobs there: removing one used to remove both, and freed
    // only one of the two slots.) An older app names none: every job, as before.
    const trade = tradeName ? bookedTradeName(pro, String(tradeName).trim()) : null;
    const thisTrade = trade ? exactCaseInsensitive(trade) : null;

    await TradePro.findByIdAndUpdate(req.userId, {
      $pull: { bookings: { siteId: siteId, ...(thisTrade && { tradeName: { $in: [thisTrade, null, ''] } }) } },
    });

    // …and the booking itself is over. Only the schedule entry used to go:
    // the server still treated the job as confirmed — hours were accepted and
    // the contractor was still asked for its deposit. (A booking whose deposit
    // is already held stays as it is: that money is settled with the hours.)
    await Message.updateMany(
      {
        tradePro: req.userId, site: siteId, type: { $in: BOOKING_TYPES }, status: 'approved',
        depositStatus: { $nin: DEPOSIT_HELD },
        ...(thisTrade && { tradeName: { $in: [thisTrade, null, ''] } }),
      },
      { $set: { status: 'rejected' } },
    );

    // Reset the assignment of that slot (or of every slot this pro fills)
    await Site.updateOne(
      { _id: siteId },
      { $set: { 'tradesNeeded.$[slot].assigned': false, 'tradesNeeded.$[slot].tradeProId': null } },
      { arrayFilters: [{
        'slot.tradeProId': new mongoose.Types.ObjectId(String(req.userId)),
        ...(trade && { 'slot.name': { $regex: thisTrade.source, $options: 'i' } }),
      }] }
    );

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
}

// GET /api/trade/find-jobs?distance=25&unit=mi
export async function findJobs(req, res, next) {
  try {
    const pro = await TradePro.findById(req.userId).select('professionality location hourlyRate bookings trades');
    if (!pro) return res.status(404).json({ message: 'Trade pro not found' });

    let [lng, lat] = pro.location?.coordinates ?? [0, 0];
    if (hasNoPosition(pro)) {
      // The address lookup failed at sign-up — try again before giving up
      const found = await retryMissingPosition(req.userId);
      if (!found) return res.status(422).json({ message: 'no_location' });
      ({ lat, lng } = found);
    }

    const { distance, unit = 'mi', minGrade: rawMinGrade } = req.query;
    // Empty distance → 25 (it used to be a server error); not a number → a clear 400
    const radius = searchRadius(distance, unit);
    if (radius.error) return res.status(400).json(radius.error);
    const { meters } = radius;
    const minGrade = rawMinGrade ? parseInt(rawMinGrade, 10) : 0;
    // Optional project type filter — anything else means "any type"
    const siteType = ['residential', 'commercial'].includes(req.query.siteType) ? req.query.siteType : null;
    // The user's own calendar day (see utils/dateKeys.js clientToday)
    const today = clientToday(req.query.today);

    // A pro may offer several trades (utils/tradeList.js): jobs for all of them,
    // or only one when the search asks for it (?trade=Painter)
    const allMine = proTrades(pro);
    const wanted  = req.query.trade ? allMine.filter((t) => t.name.toLowerCase() === String(req.query.trade).toLowerCase()) : allMine;
    if (!wanted.length) return res.json({ results: [], professionality: tradeNames(pro).join(', '), trades: allMine, hourlyRate: primaryTrade(pro)?.hourlyRate ?? null });
    const myNames  = wanted.map((t) => t.name.toLowerCase());
    const nameIn   = { $in: wanted.map((t) => exactCaseInsensitive(t.name)) };
    const isMine   = (slotName) => myNames.includes(String(slotName ?? '').toLowerCase());
    const professionality = wanted.map((t) => t.name).join(', ');   // for the log

    // ── Build exclusion sets from confirmed bookings (status:'booked') ────────
    // bookedOnSite : project → the trades this pro already works there ('*' =
    //                unknown, an old booking) → those slots are hidden; a slot of
    //                ANOTHER of their trades on the same project is still shown
    // bookedTrades : day → trades booked that day → a slot of the same trade on
    //                a booked day is hidden (another trade that day is fine)
    const confirmedBookings = (pro.bookings ?? []).filter(b => b.status === 'booked');
    const bookedOnSite = new Map();
    const markSite = (siteId, trade) => {
      if (!siteId) return;
      const k = String(siteId);
      if (!bookedOnSite.has(k)) bookedOnSite.set(k, new Set());
      bookedOnSite.get(k).add(trade ? String(trade).toLowerCase() : '*');
    };
    for (const b of confirmedBookings) markSite(b.siteId, b.tradeName);
    const bookedTrades  = await bookedTradesByDay({ _id: pro._id, trades: pro.trades, professionality: pro.professionality, bookings: confirmedBookings });

    // Also exclude the slots the pro already has an accepted application for
    const accepted = await Message.find({
      tradePro: req.userId,
      type:     'application',
      status:   'accepted',
    }).select('site tradeName').lean();
    for (const a of accepted) markSite(a.site, a.tradeName);
    const workingThere = (siteId, slotName) => {
      const s = bookedOnSite.get(String(siteId));
      return !!s && (s.has('*') || s.has(String(slotName).toLowerCase()));
    };

    // Geocode any active sites that still have placeholder [0,0] coordinates
    const ungeocoded = await Site.find({
      status: 'active',
      'location.coordinates': [0, 0],
      tradesNeeded: {
        $elemMatch: {
          name:     nameIn,
          assigned: false,
        },
      },
    }).select('_id address');

    await Promise.all(ungeocoded.map(async (s) => {
      const coords = await geocodeAddress(s.address).catch(() => null);
      if (coords) {
        const { Double } = mongoose.mongo;
        await Site.collection.updateOne(
          { _id: s._id },
          { $set: {
            'location.type': 'Point',
            'location.coordinates': [new Double(parseFloat(coords.lng)), new Double(parseFloat(coords.lat))],
          }}
        );
      }
    }));

    const pipeline = [
      {
        $geoNear: {
          near:          { type: 'Point', coordinates: [toDouble(lng), toDouble(lat)] },
          distanceField: 'distanceMeters',
          maxDistance:   meters,
          query: {
            status: 'active',
            ...(siteType && { type: siteType }),
            tradesNeeded: {
              $elemMatch: {
                name:     nameIn,
                assigned: false,
              },
            },
          },
          spherical: true,
        },
      },
      {
        $lookup: {
          from:         'contractors',
          localField:   'contractor',
          foreignField: '_id',
          as:           'contractorInfo',
        },
      },
      { $unwind: { path: '$contractorInfo', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          name: 1, address: 1, zip: 1, city: 1, type: 1, photo: 1,
          tradesNeeded: 1, distanceMeters: 1,
          'contractorInfo._id': 1,
          'contractorInfo.companyName': 1,
          'contractorInfo.avgGrade': 1,
          'contractorInfo.gradeCount': 1,
        },
      },
    ];

    const sites = await Site.aggregate(pipeline);
    console.log(`[findJobs] pro=${req.userId} trade="${professionality}" lat=${lat} lng=${lng} dist=${meters}m → ${sites.length} site(s) found`);

    // One job = one open slot of one of the pro's trades on a project. A project
    // that needs two of their trades gives two jobs.
    const jobs = [];
    for (const site of sites) {
      // Optional minimum contractor grade — mirrors the contractor-side trade
      // rating filter: graded contractors must meet the bar, while ungraded ones
      // (avgGrade null/absent) are always kept so new contractors aren't buried.
      if (minGrade > 0) {
        const avg = site.contractorInfo?.avgGrade;
        if (avg != null && avg < minGrade) continue;
      }
      for (const slot of site.tradesNeeded ?? []) {
        if (!isMine(slot.name) || slot.assigned) continue;
        if (workingThere(site._id, slot.name)) continue;
        // a day booked for ANOTHER of the pro's trades is still open for this one
        if (slot.requiredDate && !dayOpenForTrade(bookedTrades, slot.requiredDate, slot.name)) continue;
        // Jobs whose date has already passed are no longer relevant
        if (isPastDate(slot.requiredDate, undefined, today)) continue;
        jobs.push({ site, slot });
      }
    }

    // The hourly "any new job for my last search?" check (client: SearchWatcher)
    // only needs to know WHICH jobs match now — not their details.
    if (req.query.watch) {
      const ids = [...new Set(jobs.map((j) => String(j.site._id)))];
      // One per job (project + trade) — what the results page shows as cards.
      // `ids` (projects) stays for an app that has not been reloaded yet.
      const jobIds = [...new Set(jobs.map((j) => `${j.site._id}:${j.slot.name}`))];
      return res.json({ ids, jobIds, total: ids.length });
    }
    const filtered = [...new Map(jobs.map((j) => [String(j.site._id), j.site])).values()];

    // Attach deposit status per site+trade from payment messages
    const filteredSiteIds = filtered.map(s => s._id);
    const depositMsgs = await Message.find({
      site:   { $in: filteredSiteIds },
      type:   'payment',
      status: 'deposited',
    }).select('site tradeName min_deposit').lean();
    const depositMap = new Map(depositMsgs.map(m => [`${m.site}::${m.tradeName}`, m.min_deposit ?? null]));

    const results = jobs.map(({ site, slot: trade }) => {
      const depositKey    = trade ? `${site._id}::${trade.name}` : null;
      const depositHeld   = depositKey ? depositMap.has(depositKey) : false;
      const depositAmount = depositKey ? (depositMap.get(depositKey) ?? null) : null;
      return {
        _id:            site._id,
        // Before booking a trade pro sees only "City · ZIP" — never the
        // project's name or street address (the name often gives it away)
        name:           siteLocationLabel(site),
        type:           site.type,
        photo:          site.photo,
        distanceMeters: site.distanceMeters,
        tradeEntry:     trade ? { ...trade, depositHeld, depositAmount } : null,
        // which of the pro's trades this job is, and their rate for it
        tradeName:      trade.name,
        hourlyRate:     rateFor(pro, trade.name),
        // Every trade slot on the project — shown on the job details page
        projectTrades:  (site.tradesNeeded ?? []).map((t) => ({ name: t.name, assigned: !!t.assigned })),
        contractorId:         site.contractorInfo?._id || null,
        contractorName:       site.contractorInfo?.companyName || null,
        contractorAvgGrade:   site.contractorInfo?.avgGrade  ?? null,
        contractorGradeCount: site.contractorInfo?.gradeCount ?? 0,
      };
    });

    // Sort by contractor avgGrade descending — highest-rated contractors first
    results.sort((a, b) => (b.contractorAvgGrade ?? 0) - (a.contractorAvgGrade ?? 0));

    res.json({
      results,
      professionality: tradeNames(pro).join(', '),
      trades:          allMine,
      hourlyRate:      primaryTrade(pro)?.hourlyRate ?? null,   // main trade — each job carries its own
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/trade/jobs/:siteId/apply
export async function applyToJob(req, res, next) {
  try {
    const { siteId } = req.params;
    const { lang = 'en', date, workers_no, tradeName: askedTrade } = req.body;
    const today = clientToday(req.body?.today);   // the user's own calendar day

    const [pro, site] = await Promise.all([
      TradePro.findById(req.userId).select('fullName professionality photo hourlyRate email trades'),
      Site.findById(siteId).populate('contractor', 'companyName email'),
    ]);
    if (!pro)  return res.status(404).json({ message: 'Trade pro not found' });
    if (!site) return res.status(404).json({ message: 'Site not found' });

    // The slot applied for: the trade named in the request, if the pro offers
    // it — otherwise the first open slot of any of the pro's trades
    // Block only if the position is already filled (assigned:true in site)
    const slotsOfMine = (site.tradesNeeded ?? []).filter((t) => offersTrade(pro, t.name));
    const tradeEntry = askedTrade
      ? slotsOfMine.find((t) => t.name.toLowerCase() === String(askedTrade).toLowerCase())
      : (slotsOfMine.find((t) => !t.assigned) ?? slotsOfMine[0]);
    if (!tradeEntry || tradeEntry.assigned) {
      // Never the real name here — this answers ANY trade pro, booked or not.
      return res.status(409).json({ assigned: true, siteName: siteLocationLabel(site) });
    }

    // A job whose date has passed can't be applied to (the search hides them;
    // this also covers a stale page or a direct API call)
    if (isPastDate(tradeEntry.requiredDate, undefined, today) || isPastDate(date, undefined, today)) {
      return res.status(410).json({ expired: true, message: "This job's date has already passed." });
    }

    // ── Validate worker slots ──────────────────────────────────────────────
    // workers_no is a fixed total set by the contractor — remaining capacity
    // is computed live against everyone else's pending + already-approved
    // commitments (this trade pro's own prior application to this site is
    // excluded since it's about to be replaced by this one).
    const workersNeeded  = tradeEntry.workers_no ?? 0;
    const workersOffered = (Number.isFinite(Number(workers_no)) && Number(workers_no) >= 1)
      ? Math.round(Number(workers_no))
      : 1;

    if (workersNeeded > 0) {
      const totalClaimed = await getWorkersCommitted(
        siteId, tradeEntry.name, ['accepted', 'approved', 'pending'], req.userId
      );
      const workersLeft = Math.max(0, workersNeeded - totalClaimed);

      if (workersLeft <= 0) {
        return res.status(409).json({ slotsFull: true, message: 'All worker slots are currently full.' });
      }
      if (workersOffered > workersLeft) {
        return res.status(409).json({ tooMany: true, workersLeft, message: `Only ${workersLeft} slot(s) remaining.` });
      }
    }

    // Upsert: single Message record with type:'application' replaces the old
    // Application collection — one document tracks the whole flow.
    // (An application saved before applications carried their trade was for
    // the pro's main trade — it is taken over, not doubled.)
    const isMainTrade = String(primaryTrade(pro)?.name ?? '').toLowerCase() === String(tradeEntry.name).toLowerCase();
    const mine = await Message.findOne({ tradePro: req.userId, site: siteId, type: 'application', tradeName: exactCaseInsensitive(tradeEntry.name) }).select('_id').lean()
      ?? (isMainTrade
        ? await Message.findOne({ tradePro: req.userId, site: siteId, type: 'application', tradeName: { $in: [null, ''] } }).select('_id').lean()
        : null);
    await Message.findOneAndUpdate(
      mine ? { _id: mine._id } : { tradePro: req.userId, site: siteId, type: 'application', tradeName: exactCaseInsensitive(tradeEntry.name) },
      { $set: {
          contractor:    site.contractor._id,
          requestedDate: date || '',
          status:        'pending',
          senderType:    'trade',
          tradeName:     tradeEntry.name,
          workersOffered,
        }
      },
      { upsert: true, new: true }
    );

    // Push/replace booking in TradePro with status 'order' (orange on calendar)
    if (date) {
      const dates = (tradeEntry.budgetType === 'hours' && tradeEntry.totalHours)
        ? computeWorkingRange(date, tradeEntry.totalHours)
        : [date];
      await TradePro.findByIdAndUpdate(req.userId, {
        $pull: { bookings: { siteId: site._id, status: 'order', tradeName: { $in: [tradeEntry.name, null, ''] } } },
      });
      await TradePro.findByIdAndUpdate(req.userId, {
        $push: { bookings: { siteId: site._id, siteName: site.name, siteAddress: site.address, tradeName: tradeEntry.name, booking_date: date, dates, status: 'order' } },
      });
    }

    // Email to contractor
    const locale      = lang === 'es' ? 'es-ES' : 'en-US';
    const contractorEmail = site.contractor?.email;
    const companyName     = site.contractor?.companyName || 'Contractor';

    // Applying does not reveal the project — the contractor has not confirmed yet.
    res.json({ ok: true, siteName: siteLocationLabel(site), contractorName: companyName });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ duplicate: true });
    }
    next(err);
  }
}

// GET /api/trade/approved-orders
// Called on TradeDashboard mount. Returns minimal approved records so the client can:
//   1. Colour those calendar days light-blue
//   2. Disable the clock icon (can't log hours twice for an approved date)
// GET /api/trade/receipts
export async function getMyReceipts(req, res, next) {
  try {
    const { contractorName, siteName, contractorId, siteId, dateFrom, dateTo } = req.query;

    // A receipt that could not be issued when the job was paid from the wallet
    // is tried again before the list is read
    await retryPendingReceipts({ trade_id: req.userId });

    const filter = { trade_id: req.userId, receipt_type: 'trade' };

    // Ids from the pickers (a renamed company keeps its receipts); free text is
    // matched literally — see utils/receiptFilters.js
    const contractorIn = receiptIdFilter(contractorId), siteIn = receiptIdFilter(siteId);
    if (contractorIn) filter.contractor_id = contractorIn;
    if (siteIn)       filter.site_id       = siteIn;
    const contractorText = receiptTextFilter(contractorName), siteText = receiptTextFilter(siteName);
    if (contractorText) filter.contractor_name = contractorText;
    if (siteText)       filter.site_name       = siteText;
    if (dateFrom || dateTo) {
      filter.date = {};
      if (dateFrom) filter.date.$gte = dateFrom;
      if (dateTo)   filter.date.$lte = dateTo;
    }

    // The pro sees what they were paid — not the job total or TradeLink's commission
    const receipts = await Receipt.find(filter)
      .select({ fee_sum: 0, order_sum: 0 })
      .sort({ createdAt: -1 })
      .lean();
    res.json({ receipts });
  } catch (err) {
    next(err);
  }
}

// GET /api/trade/receipts/filters
// Drives the two pickers on the trade pro's receipts search bar. Both lists are
// derived from real documents rather than free text, so the trade pro can only
// filter by values that can actually return a result.
// Unlike the contractor side — where sites come from Site.contractor because the
// contractor owns them — a trade pro owns no sites, so both lists are derived
// from the orders they actually worked (tradehours_orders). Direct/quick-search
// orders carry site_id: null and simply contribute no site entry.
export async function getReceiptFilters(req, res, next) {
  try {
    const [contractorIds, siteIds] = await Promise.all([
      WorkHoursOrder.distinct('contractor_id', { trade_id: req.userId }),
      WorkHoursOrder.distinct('site_id',       { trade_id: req.userId }),
    ]);

    const [contractors, sites] = await Promise.all([
      Contractor.find({ _id: { $in: contractorIds.filter(Boolean) } })
        .select('companyName')
        .sort({ companyName: 1 })
        .lean(),
      Site.find({ _id: { $in: siteIds.filter(Boolean) } })
        .select('name address')
        .sort({ name: 1 })
        .lean(),
    ]);

    res.json({
      contractors: contractors.map((c) => ({
        id:   String(c._id),
        name: c.companyName,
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

// GET /api/trade/orders — all WorkHoursOrders for this trade pro (receipts)
export async function getMyOrders(req, res, next) {
  try {
    const orders = await WorkHoursOrder.find({ trade_id: req.userId })
      .populate('contractor_id', 'companyName')
      .populate('site_id',       'name address')
      .sort({ createdAt: -1 })
      .lean();
    res.json({ orders });
  } catch (err) {
    next(err);
  }
}

export async function getApprovedOrderDates(req, res, next) {
  try {
    const orders = await WorkHoursOrder.find({ trade_id: req.userId, status: 'approved' })
      .select('date site_id trade_professionality')
      .lean();
    // Return as an array of { date, siteId, tradeName } — small payload, fast to parse on client
    res.json({ orders: orders.map(o => ({ date: o.date, siteId: String(o.site_id), tradeName: o.trade_professionality ?? null })) });
  } catch (err) {
    next(err);
  }
}

/**
 * Where one job's hours stand: 'approved' (paid — a work order exists),
 * 'pending' (submitted, waiting for the contractor), or null (not sent yet).
 * One job = this pro + project (or, Quick Search, contractor) + day + trade.
 * Hours sent before logs recorded their trade count for every trade that day.
 */
async function workLogState({ proId, siteId = null, contractorId = null, date, trade = null, pro = null }) {
  const job = { proId, siteId, contractorId, date, trade, pro };
  if (await approvedOrderForJob(job)) return 'approved';
  return (await pendingRequestForJob(job)) ? 'pending' : null;
}

// GET /api/trade/work-log/check?siteId=...&date=...
// Returns { hasPending: bool } — true if there is already a pending payment
// message for this trade + site + date. Used by the client to disable the
// clock icon so a trade cannot submit duplicate hours for the same day.
export async function checkWorkLog(req, res, next) {
  try {
    // A project job by its project; a Quick Search job by its contractor.
    // Per trade: the pro may have two of their trades there that day.
    const { siteId, contractorId, date, tradeName } = req.query;
    if ((!siteId && !contractorId) || !date) {
      return res.status(400).json({ message: 'siteId (or contractorId) and date are required' });
    }
    const state = await workLogState({ proId: req.userId, siteId: siteId || null, contractorId: contractorId || null, date, trade: tradeName || null });
    res.json({ hasPending: state === 'pending', approved: state === 'approved' });
  } catch (err) {
    next(err);
  }
}

// GET /api/trade/deposit-status?contractorId=...&date=...
// Direct/quick-search bookings only (no siteId). Returns { hasDeposit: bool } —
// true once the contractor has held a deposit ('payment' + status:'deposited')
// for this trade + contractor + date. Used to keep the working-hours clock
// disabled until the deposit actually exists, instead of enabling it as soon
// as the trade pro approves availability.
// Works for BOTH flows: pass siteId for a site-based (project-card) booking, or
// contractorId for a direct/quick-search booking (siteId omitted → site:null).
export async function getDepositStatus(req, res, next) {
  try {
    const { siteId, contractorId, date, tradeName } = req.query;
    if (!date || (!siteId && !contractorId)) {
      return res.status(400).json({ message: 'date and (siteId or contractorId) are required' });
    }

    // The deposit of a job that runs several days is recorded on one of its
    // days: on the other days the pro was told "no deposit held" and could
    // not start the clock.
    const me   = await TradePro.findById(req.userId).select('bookings').lean();
    const days = jobDays(me, { siteId: siteId || null, contractorId: contractorId || null, date, tradeName: tradeName ? String(tradeName) : null });
    const query = {
      tradePro:      req.userId,
      requestedDate: { $in: days.includes(date) ? days : [date] },
      type:          'payment',
      status:        'deposited',
    };
    if (siteId) query.site = siteId;
    else        { query.site = null; query.contractor = contractorId; }
    // this trade's deposit (the pro may have two jobs with this contractor that day)
    if (tradeName) query.tradeName = { $in: [exactCaseInsensitive(String(tradeName)), null, ''] };

    const existing = await Message.findOne(query).lean();

    res.json({ hasDeposit: !!existing });
  } catch (err) {
    next(err);
  }
}

// GET /api/trade/deposited-requests
// Bulk list of every direct/quick-search deposit this trade pro has had held —
// { contractorId, date } pairs. Lets the calendar colour a direct-search booked
// day correctly (amber = booked, awaiting deposit; red = deposit held) without
// a round-trip per day.
export async function getDepositedRequests(req, res, next) {
  try {
    const deposits = await Message.find({
      tradePro: req.userId,
      site:     null,
      type:     'payment',
      status:   'deposited',
    }).select('contractor requestedDate').lean();

    res.json({
      deposits: deposits.map(d => ({
        contractorId: String(d.contractor),
        date:         d.requestedDate,
      })),
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/trade/work-log
// Trade pro submits actual hours worked for a booking date.
// Creates a payment_pending Message — tradehours_orders is ONLY written to when
// the contractor approves (via updatePaymentApproval). This keeps the collection
// as a clean approved-only billing ledger.
export async function submitWorkLog(req, res, next) {
  try {
    const { siteId, contractorId, date, totalSeconds, workers_no, tradeName: loggedTrade } = req.body;
    console.log(`[submitWorkLog] siteId=${siteId||'(none)'} contractorId=${contractorId||'(none)'} date=${date} totalSeconds=${totalSeconds} workers_no=${workers_no}`);

    if (!date || totalSeconds == null) {
      console.log(`[submitWorkLog] 400 — missing date or totalSeconds`);
      return res.status(400).json({ message: 'date and totalSeconds are required' });
    }

    const totalSec = Number(totalSeconds);
    if (!Number.isFinite(totalSec) || totalSec <= 0) {
      console.log(`[submitWorkLog] 400 — totalSec=${totalSec} not positive`);
      return res.status(400).json({ message: 'totalSeconds must be a positive number' });
    }

    let site        = null;
    let contractorDoc = null;

    if (siteId) {
      // Normal flow — resolve contractor via site
      site = await Site.findById(siteId).select('contractor').populate('contractor', 'companyName').lean();
      if (!site) return res.status(404).json({ message: 'Site not found' });
      contractorDoc = site.contractor;
      console.log(`[submitWorkLog] site found, contractor=${contractorDoc?._id}`);
    } else if (contractorId) {
      // Direct-search flow — no site, look up contractor directly
      contractorDoc = await Contractor.findById(contractorId).select('_id companyName').lean();
      if (!contractorDoc) return res.status(404).json({ message: 'Contractor not found' });
      console.log(`[submitWorkLog] direct search, contractor=${contractorDoc._id}`);
    } else {
      console.log(`[submitWorkLog] 400 — neither siteId nor contractorId provided`);
      return res.status(400).json({ message: 'siteId or contractorId is required' });
    }

    const pro = await TradePro.findById(req.userId).select('hourlyRate trades professionality bookings').lean();
    if (!pro)  return res.status(404).json({ message: 'Trade pro not found' });

    // ── Hours are for a job the pro is BOOKED for ───────────────────────────
    // Nothing was checked here: hours could be sent to any contractor or
    // project, for any day, for a trade the pro was not booked as (an
    // Electrician booking at $20 logged as Painter at $80), with any number of
    // workers. Each such request then waited for the contractor's approval.
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) {
      return res.status(400).json({ code: 'date_invalid', message: 'The work date is not valid.' });
    }
    if (totalSec > 24 * 3600) {
      return res.status(400).json({ code: 'hours_invalid', message: 'One day cannot have more than 24 work hours.' });
    }
    const booked = await bookingsOn(pro, { siteId: siteId || null, contractorId: contractorDoc._id, date });
    if (!booked.length) {
      return res.status(409).json({ code: 'no_booking', message: 'You have no confirmed booking for this job on this day, so hours cannot be sent for it.' });
    }
    // The job the hours are for: the trade the app names, else the day's booking
    const forTrade = (b) => !b.tradeName || !loggedTrade || b.tradeName.toLowerCase() === String(loggedTrade).trim().toLowerCase();
    const myBookings = booked.filter(forTrade);
    if (loggedTrade && !myBookings.length) {
      return res.status(409).json({
        code:      'not_booked_for_trade',
        tradeName: String(loggedTrade),
        message:   `You are not booked as ${loggedTrade} for this job on this day (booked as ${booked.map((b) => b.tradeName).filter(Boolean).join(', ')}).`,
      });
    }
    // Workers: never more than were booked for the job
    const bookedWorkers = Math.max(0, ...myBookings.map((b) => b.workers ?? 0)) || null;

    // The trade this job was booked for, and the pro's rate for it. The app
    // says which (a pro may have two jobs, two trades, with one contractor on
    // one day); an older app → read it from the booking.
    let trade = (loggedTrade && offersTrade(pro, loggedTrade))
      ? bookedTradeName(pro, loggedTrade)
      : await tradeOfBooking(pro, { siteId: siteId || null, contractorId: contractorDoc._id, date });
    // An older app names no trade. With two jobs that day it always got the
    // same one, so the second job's hours were refused as "already sent":
    // take the first job of the day that has no hours yet.
    if (!loggedTrade) {
      const named = booked.map((b) => b.tradeName).filter(Boolean);
      // one job that day: its trade. (On day 2 of a job of several days the
      // trade was read from the NEWEST booking of the project — another job,
      // another rate.)
      if (named.length === 1) trade = named[0];
      if (named.length > 1) {
        for (const name of named) {
          const state = await workLogState({ proId: req.userId, siteId: siteId || null, contractorId: contractorDoc._id, date, trade: name, pro });
          if (!state) { trade = name; break; }
        }
      }
    }
    const actual_hours  = parseFloat((totalSec / 3600).toFixed(2));
    const hourly_rate   = rateFor(pro, trade);
    // No rate for this job's trade (the trade was taken off the pro's list, or
    // its rate is missing): the hours used to be saved as $0, approved as $0,
    // and could not be sent again. Nothing is saved until there is a rate.
    if (hourly_rate == null) {
      const name = trade || 'this trade';
      return res.status(409).json({
        code:      'no_rate_for_trade',
        tradeName: trade || null,
        message:   offersTrade(pro, trade)
          ? `Set your hourly rate for ${name} in Trade Info, then send the hours again.`
          : `This job was booked as ${name}, which is no longer in your trades. Add ${name} with its hourly rate in Trade Info, then send the hours again.`,
      });
    }
    const askedWorkers  = (Number.isFinite(Number(workers_no)) && Number(workers_no) > 0)
      ? Math.floor(Number(workers_no)) || 1
      : 1;
    const workers_count = bookedWorkers ? Math.min(askedWorkers, bookedWorkers) : askedWorkers;
    // order_sum = hours × rate × workers (covers the full team cost)
    const order_sum = parseFloat((actual_hours * (hourly_rate ?? 0) * workers_count).toFixed(2));

    // "Is there a log for this job?" and "save the log" run as ONE step per
    // trade pro: two requests at the same moment (two tabs, a retry) used to
    // both pass the check and both save a log — two requests for one job.
    const saved = await withWorkLogLock(req.userId, async () => {
      // Hours for this job were already sent (and not rejected) or already paid:
      // a second log would be paid twice
      const state = await workLogState({ proId: req.userId, siteId: siteId || null, contractorId: contractorDoc._id, date, trade, pro });
      if (state) return { state };

      // Store as a pending payment message — contractor will approve/reject from their dashboard.
      // The snapshot (hours / rate / sum) is JSON-encoded in the text field so the
      // data is preserved until the contractor acts. type='payment', status drives the colour.
      const workLog = await Message.create({
        tradePro:      req.userId,
        site:          siteId || null,
        contractor:    contractorDoc._id,
        requestedDate: date,
        tradeName:     trade,
        text:          JSON.stringify({ actual_hours, hourly_rate, workers_no: workers_count, order_sum }),
        status:        'pending',
        type:          'payment',
        senderType:    'trade',
      });
      return { workLog };
    });
    if (saved.state) {
      return res.status(409).json(saved.state === 'approved'
        ? { code: 'hours_already_approved', message: 'The hours for this job were already approved and paid.' }
        : { code: 'hours_already_submitted', message: 'The hours for this job were already sent and are waiting for the contractor.' });
    }

    const contractorName = contractorDoc?.companyName ?? '';
    res.status(201).json({ workLog: saved.workLog, contractorName });
  } catch (err) {
    if (err instanceof WorkLogBusyError) {
      return res.status(409).json({ code: 'hours_in_progress', message: 'Your hours are already being saved. Please wait a moment and check Payment Notices before sending again.' });
    }
    next(err);
  }
}

// GET /api/trade/payment-approved/count
// Badge count — only jobs the contractor has actually paid for, i.e. an
// approved WorkHoursOrder row exists (tradehours_orders collection). Deposit
// and pending-submission payment Messages don't count — those exist before
// the job is paid/started and shouldn't light up the "payment approved" icon.
export async function getPaymentApprovedCount(req, res, next) {
  try {
    const count = await WorkHoursOrder.countDocuments({
      trade_id: req.userId,
      status:   'approved',
    });
    res.json({ count });
  } catch (err) {
    next(err);
  }
}

// GET /api/trade/payout-blocked
// Approved work whose payout could not be sent because the trade pro's bank
// details are missing/unverified. Drives the "check your bank account" prompt
// on the trade dashboard so a stuck payout isn't invisible to the person owed.
export async function getPayoutBlocked(req, res, next) {
  try {
    const blocked = await WorkHoursOrder.find({
      trade_id:          req.userId,
      status:            'approved',
      paymentStatus:     'failed',
      payoutBlockedCode: { $ne: null },
    })
      .populate('site_id', 'name')
      .sort({ createdAt: -1 })
      .lean();

    if (!blocked.length) return res.json({ blocked: false });

    // Only the part that has not been delivered — a job can be partly paid.
    const owedOf = (o) => (o.payment_sum > 0 ? owedDollars(o) : 0);
    const totalOwed = parseFloat(
      blocked.reduce((sum, o) => sum + owedOf(o), 0).toFixed(2)
    );

    res.json({
      blocked:   true,
      count:     blocked.length,
      totalOwed,
      code:      blocked[0].payoutBlockedCode,
      reason:    blocked[0].payoutBlockedReason,
      jobs: blocked.map(o => ({
        site:   o.site_id?.name ?? '—',
        date:   o.date,
        amount: owedOf(o),
      })),
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/trade/payment-approved
// Returns:
//   orders   — approved tradehours_orders (clean billing ledger)
//   rejected — payment_rejected messages (snapshot in text field)
//   pending  — payment_pending messages (submitted, awaiting contractor action)
// tradehours_orders is a clean approved-only ledger; all other states live in messages.
export async function getPaymentApproved(req, res, next) {
  try {
    const [orders, rejectedMsgs, pendingMsgs] = await Promise.all([
      WorkHoursOrder.find({ trade_id: req.userId, status: 'approved' })
        .populate('site_id',       'name address')
        .populate('contractor_id', 'companyName')
        .sort({ createdAt: -1 })
        .lean(),

      Message.find({ tradePro: req.userId, type: 'payment', status: 'rejected' })
        .populate('site',       'name address')
        .populate('contractor', 'companyName')
        .sort({ createdAt: -1 })
        .lean(),

      Message.find({ tradePro: req.userId, type: 'payment', status: 'pending' })
        .populate('site',       'name address')
        .populate('contractor', 'companyName')
        .sort({ createdAt: -1 })
        .lean(),
    ]);

    const parseSnap = (m) => { try { return JSON.parse(m.text || '{}'); } catch { return {}; } };

    // "Update Order" stayed on a rejected notice after the job was paid, or
    // while corrected hours were already waiting — it could only end in "already
    // sent". Each notice now says whether its hours can still be sent again.
    const me = await TradePro.findById(req.userId).select('trades professionality hourlyRate bookings').lean();
    const resendState = async (m) => {
      const job = {
        proId: req.userId, pro: me, date: m.requestedDate, trade: m.tradeName || null,
        siteId: m.site?._id ?? m.site ?? null, contractorId: m.contractor?._id ?? m.contractor ?? null,
      };
      if (await approvedOrderForJob(job))  return 'paid';
      if (await pendingRequestForJob(job)) return 'waiting';
      return null;
    };
    const resend = new Map();
    for (const m of rejectedMsgs) resend.set(String(m._id), await resendState(m));

    // Normalize rejected messages into the same shape as order rows
    const rejected = rejectedMsgs.map((m) => {
      const snapshot = parseSnap(m);
      return {
        // null = the hours can be sent again; 'paid' / 'waiting' = they cannot
        resend_blocked: resend.get(String(m._id)),
        _id:           m._id,
        _isRejected:   true,
        date:          m.requestedDate,
        site_id:       m.site       ?? null,
        contractor_id: m.contractor ?? null,
        actual_hours:  snapshot.actual_hours ?? 0,
        // Needed to send the hours again for the same team — without it the
        // corrected order was billed for 1 worker
        workers_no:    snapshot.workers_no   ?? 1,
        hourly_rate:   snapshot.hourly_rate  ?? null,
        order_sum:     snapshot.order_sum    ?? 0,
        tradeName:     m.tradeName || null,   // which of the pro's trades the hours were for
        createdAt:     m.createdAt,
      };
    });

    // Normalize pending messages the same way
    const pending = pendingMsgs.map((m) => {
      const snapshot = parseSnap(m);
      return {
        _id:           m._id,
        _isPending:    true,
        date:          m.requestedDate,
        site_id:       m.site       ?? null,
        contractor_id: m.contractor ?? null,
        actual_hours:  snapshot.actual_hours ?? 0,
        workers_no:    snapshot.workers_no   ?? 1,
        hourly_rate:   snapshot.hourly_rate  ?? null,
        order_sum:     snapshot.order_sum    ?? 0,
        tradeName:     m.tradeName || null,
        createdAt:     m.createdAt,
      };
    });

    res.json({ orders, rejected, pending });
  } catch (err) {
    next(err);
  }
}

// ── GET /trade/contractor-grades/eligible ─────────────────────────────────────
// Returns all contractors this trade pro has approved/paid orders with but
// hasn't graded yet. Uses the { trade_id: 1, createdAt: -1 } index on orders.
export async function getGradableContractors(req, res, next) {
  try {
    // All orders for this trade pro that are approved
    const orders = await WorkHoursOrder.find({
      trade_id: req.userId,
      status:   'approved',
    })
      .populate('contractor_id', 'companyName email address')
      .populate('site_id', 'name')
      .sort({ createdAt: -1 })
      .lean();

    // Grades already submitted by this trade pro for contractors
    const submitted = await TradeGrade.find({
      trade_id:   req.userId,
      grade_type: 'contractor',
    }).select('order_id').lean();
    const gradedOrderIds = new Set(submitted.map(g => String(g.order_id)));

    const gradable = orders
      .filter(o => !gradedOrderIds.has(String(o._id)))
      .map(o => ({
        order_id:        String(o._id),
        contractor_id:   String(o.contractor_id?._id ?? o.contractor_id),
        contractor_name: o.contractor_id?.companyName ?? 'Unknown',
        contractor_email:o.contractor_id?.email ?? '',
        site_id:         o.site_id ? String(o.site_id._id ?? o.site_id) : null,
        site_name:       o.site_id?.name ?? null,
        date:            o.date,
        order_sum:       o.order_sum,
      }));

    res.json({ contractors: gradable });
  } catch (err) {
    next(err);
  }
}

// ── GET /trade/contractor-grades/:contractorId/reviews ────────────────────────
// Returns contractor profile + all 'contractor'-type grades submitted by trade pros.
export async function getContractorReviews(req, res, next) {
  try {
    const { contractorId } = req.params;

    const contractor = await Contractor.findById(contractorId)
      .select('companyName address avgGrade gradeCount')
      .lean();
    if (!contractor) return res.status(404).json({ message: 'Contractor not found.' });

    const reviews = await TradeGrade.find({ contractor_id: contractorId, grade_type: 'contractor' })
      .populate('trade_id', 'fullName professionality photo trades hourlyRate')
      .populate('site_id',  'name')
      .sort({ createdAt: -1 })
      .lean();

    res.json({
      contractor: {
        companyName: contractor.companyName,
        address:     contractor.address,
        avgGrade:    contractor.avgGrade,
        gradeCount:  contractor.gradeCount,
      },
      reviews: reviews.map(r => ({
        _id:         r._id,
        trade_grade: r.trade_grade,
        grade_name:  r.grade_name,
        review_text: r.review_text,
        photos:      r.photos ?? [],
        createdAt:   r.createdAt,
        date:        r.date,
        edited:      (r.editCount ?? 0) > 0,
        editedAt:    r.editedAt ?? null,
        tradeName:   r.trade_id?.fullName ?? 'Unknown',
        tradeProfessionality: r.trade_id ? (tradeNames(r.trade_id).join(', ') || null) : null,
        siteName:    r.site_id?.name ?? null,
      })),
    });
  } catch (err) {
    next(err);
  }
}

// ── POST /trade/contractor-grades/photo ───────────────────────────────────────
// Upload a single contractor-grade review photo to Cloudinary.
export async function uploadContractorGradePhoto(req, res, next) {
  try {
    if (!req.file) return res.status(400).json({ message: 'No file uploaded.' });
    const result = await uploadPhoto(req.file.buffer, 'tradelink/grade-photos');
    res.json({ url: result.secure_url });
  } catch (err) {
    next(err);
  }
}

// ── POST /trade/contractor-grades ─────────────────────────────────────────────
// Trade pro submits a grade (1–5) for a contractor.
export async function submitContractorGrade(req, res, next) {
  try {
    const { order_id, trade_grade, review_text, photos } = req.body;
    const grade = parseGrade(trade_grade);
    if (!order_id || grade === null) {
      return res.status(400).json({ message: 'order_id and trade_grade (1–5) are required.' });
    }

    const review = normaliseReviewText(review_text);
    if (!review.ok) return res.status(400).json({ message: review.message });

    // Derive the counterparty from the order rather than trusting the body —
    // otherwise any signed-in trade pro can rate any contractor, on any job,
    // including one that never existed.
    const order = await WorkHoursOrder.findOne({
      _id:      order_id,
      trade_id: req.userId,
      status:   'approved',
    }).lean();

    if (!order) {
      return res.status(404).json({ message: 'No approved order found for this account.' });
    }

    // Ratings lock a short while after submission — see the matching check in
    // contractorController.submitTradeGrade.
    const existing = await TradeGrade.findOne({ order_id: order._id, grade_type: 'contractor' }).lean();
    const editable = canEditGrade(existing);
    if (!editable.allowed) return res.status(409).json({ message: editable.message });

    const photoUrls = sanitisePhotoUrls(photos);

    // Keyed on (order, direction) — see the matching comment in
    // contractorController.submitTradeGrade. Dropping grade_type here overwrites
    // the contractor's review of this trade pro for the same order.
    const doc = await TradeGrade.findOneAndUpdate(
      { order_id: order._id, grade_type: 'contractor' },
      {
        trade_id:      req.userId,
        contractor_id: order.contractor_id,
        site_id:       order.site_id ?? null,
        order_id:      order._id,
        grade_type:   'contractor',
        trade_grade:  grade,
        grade_name:   GRADE_NAMES_MAP[grade],
        review_text:  review.text,
        photos:       photoUrls,
        date:         new Date(),
        ...(existing
          ? { editedAt: new Date(), editCount: (existing.editCount ?? 0) + 1 }
          : {}),
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    // Recalculate contractor's average grade
    const [agg] = await TradeGrade.aggregate([
      { $match: { contractor_id: doc.contractor_id, grade_type: 'contractor' } },
      { $group: { _id: '$contractor_id', avg: { $avg: '$trade_grade' }, count: { $sum: 1 } } },
    ]);

    if (agg) {
      await Contractor.findByIdAndUpdate(doc.contractor_id, {
        avgGrade:   Math.round(agg.avg * 10) / 10,
        gradeCount: agg.count,
      });
    }

    res.status(201).json({ grade: doc, avgGrade: agg?.avg ?? grade, gradeCount: agg?.count ?? 1 });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: 'Already graded.' });
    next(err);
  }
}

// ── PATCH /trade/working-hours ────────────────────────────────────────────────
export async function updateWorkingHours(req, res, next) {
  try {
    // Only the days that were sent are changed. The whole week used to be
    // replaced by whatever arrived — an empty value wiped all seven days.
    const cleaned = cleanWorkingHours(req.body?.workingHours);
    if (cleaned.error) return res.status(400).json(cleaned.error);
    const trade = await TradePro.findByIdAndUpdate(
      req.userId,
      { $set: cleaned.set },
      { new: true, runValidators: true }
    );
    if (!trade) return res.status(404).json({ message: 'Trade pro not found' });
    res.json({ workingHours: trade.workingHours });
  } catch (err) {
    next(err);
  }
}

// ── POST /trade/portfolio-photos ──────────────────────────────────────────────
export async function addPortfolioPhoto(req, res, next) {
  try {
    if (!req.file) return res.status(400).json({ message: 'No file uploaded.' });
    const trade = await TradePro.findById(req.userId);
    if (!trade) return res.status(404).json({ message: 'Not found.' });
    if (trade.portfolioPhotos.length >= 5) {
      return res.status(400).json({ message: 'Maximum 5 portfolio photos allowed.' });
    }
    const result = await uploadPhoto(req.file.buffer, 'tradelink/portfolio');
    trade.portfolioPhotos.push(result.secure_url);
    await trade.save();
    res.json({ portfolioPhotos: trade.portfolioPhotos });
  } catch (err) {
    next(err);
  }
}

// ── DELETE /trade/portfolio-photos/:index ─────────────────────────────────────
export async function deletePortfolioPhoto(req, res, next) {
  try {
    const idx = Number(req.params.index);
    const trade = await TradePro.findById(req.userId);
    if (!trade) return res.status(404).json({ message: 'Not found.' });
    if (idx < 0 || idx >= trade.portfolioPhotos.length) {
      return res.status(400).json({ message: 'Invalid photo index.' });
    }
    trade.portfolioPhotos.splice(idx, 1);
    await trade.save();
    res.json({ portfolioPhotos: trade.portfolioPhotos });
  } catch (err) {
    next(err);
  }
}
