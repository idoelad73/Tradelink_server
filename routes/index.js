import { findTradesPublic, publicName } from '../controllers/contractorController.js';
import { publicSearchLimiter } from '../middleware/rateLimit.js';
import { Router } from 'express';
import Site, { findDuplicateTradeName } from '../models/Site.js';
import TradePro     from '../models/TradePro.js';
import Contractor   from '../models/Contractor.js';
import WorkHoursOrder from '../models/WorkHoursOrder.js';
import Receipt       from '../models/Receipt.js';
import { protect, adminOnly } from '../middleware/auth.js';
import { getAllTradeRates } from '../utils/tradeRates.js';
import { siteLocationLabel, resolveSiteLocation } from '../utils/siteLocation.js';
import { commissionReport } from '../utils/commissionReport.js';
import { mergeAdminTrades } from '../utils/adminSiteTrades.js';
import { validHourlyRate, acceptableHourlyRate } from '../utils/hourlyRate.js';
import { proTrades, parseTradeList, withTrades, primaryTrade, tradesLabel } from '../utils/tradeList.js';
import { openWorkInTrades, tradesTakenOff, tradeInUseError } from '../utils/workLogJob.js';
import { cleanTradeName, TRADE_NAME_MESSAGE } from '../utils/tradeName.js';

import authRoutes       from './auth.js';
import contractorRoutes from './contractor.js';
import tradeRoutes      from './trade.js';
import chatRoutes       from './chat.js';
import stripeRoutes     from './stripe.js';

const router = Router();

router.use('/auth',       authRoutes);
router.use('/contractor', contractorRoutes);
router.use('/trade',      tradeRoutes);
router.use('/chat',       chatRoutes);
router.use('/stripe',     stripeRoutes);

router.get('/health', (_req, res) => res.json({ status: 'ok' }));

// Public — US address autocomplete proxy (Photon/OpenStreetMap)
// Avoids browser CSP issues by fetching server-side.
router.get('/address/autocomplete', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q || q.length < 2) return res.json({ features: [] });
  try {
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&countrycode=us&limit=6&lang=en`;
    const response = await fetch(url);
    const data     = await response.json();
    res.json(data);
  } catch {
    res.json({ features: [] });
  }
});

// Public — the trade search of the Contractors Area page, for a visitor who has
// not signed up yet: around their position (or all areas), a preview of each pro only
router.post('/public/find-trades', publicSearchLimiter, findTradesPublic);

// Public — returns all distinct trade types (professionality values) from trade_pros
router.get('/trade-types', async (_req, res, next) => {
  try {
    // Every trade any pro offers (a pro may offer several)
    const rows = await TradePro.aggregate([
      { $project: { names: { $cond: [
          { $gt: [{ $size: { $ifNull: ['$trades', []] } }, 0] }, '$trades.name', ['$professionality'],
        ] } } },
        { $unwind: '$names' },
      { $group: { _id: '$names' } },
    ]);
    res.json({ types: rows.map((r) => r._id).filter(Boolean).sort() });
  } catch (err) {
    next(err);
  }
});

// Public — typical market hourly rate per trade (trade_rates, JSON fallback)
router.get('/trade-rates', async (_req, res, next) => {
  try {
    res.json({ rates: await getAllTradeRates() });
  } catch (err) {
    next(err);
  }
});

// Optional ?limit=N on public lists (1–50); absent/invalid = no limit
const publicLimit = (q) => {
  const n = parseInt(q, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 50) : 0;
};

// Public — returns trade professionals for the contractor showcase (?limit=N)
// Anyone can call this, so it gives a PREVIEW only: "Marcus R.", photo, trades,
// rates and rating. It used to give the full name, the street address and the
// database id of every trade pro — and the photo tied each row to the masked
// card of the public search. At most 50 rows (it used to be all of them).
// ?featured=1 → only complete profiles (photo set), most-reviewed / best-rated first,
// so bare test accounts don't end up on the public registration pages.
router.get('/tradepros', async (req, res, next) => {
  try {
    const featured = req.query.featured === '1';
    const tradePros = await TradePro.find(featured ? { photo: { $nin: [null, ''] } } : {})
      .select('fullName professionality photo hourlyRate avgGrade gradeCount trades')
      .sort(featured ? { gradeCount: -1, avgGrade: -1, createdAt: -1 } : { createdAt: -1 })
      .limit(publicLimit(req.query.limit) || 50)
      .lean();
    res.json({
      tradePros: tradePros.map(withTrades).map(({ _id, fullName, ...rest }) => ({ ...rest, fullName: publicName(fullName) })),
    });
  } catch (err) {
    next(err);
  }
});

// Public — returns projects for the trade professional showcase
// (?limit=N, ?active=1 → active only, ?withPhoto=1 → only projects that have a photo)
router.get('/sites', async (req, res, next) => {
  try {
    // Unauthenticated endpoint: project only the slot fields the showcase pages
    // render (name, assigned, requiredDate, workers_no — the last two shown on
    // the public Trade Area cards by the owner's decision). The rest of the
    // tradesNeeded subdocument — the contractor's private rateComment, budget
    // (maxAmount/totalHours) and the assigned tradeProId — must not reach an
    // anonymous caller (pinned by tests/api/rateCommentHardening.test.js).
    const filter = {};
    if (req.query.active === '1')    filter.status = 'active';
    if (req.query.withPhoto === '1') filter.photo  = { $nin: [null, ''] };
    const raw = await Site.find(filter)
      .select('name address zip city type photo status createdAt tradesNeeded.name tradesNeeded.assigned tradesNeeded.requiredDate tradesNeeded.workers_no')
      .sort({ createdAt: -1 })
      .limit(publicLimit(req.query.limit))
      .lean();
    // Anonymous callers never see a project's name or street address — only "City · ZIP"
    const sites = raw.map(({ name, address, zip, city, ...rest }) => ({
      ...rest,
      name: siteLocationLabel({ name, address, zip, city, type: rest.type }),
    }));
    res.json({ sites });
  } catch (err) {
    next(err);
  }
});

// Admin dashboard stats — admin contractors only
router.get('/admin/stats', protect, adminOnly, async (_req, res, next) => {
  try {
    const [
      tradeCount,
      contractorCount,
      siteCount,
      orderAgg,
      tradeDistRaw,
      ordersByMonthRaw,
    ] = await Promise.all([
      TradePro.countDocuments(),
      Contractor.countDocuments(),
      Site.countDocuments(),
      WorkHoursOrder.aggregate([{ $group: { _id: null, total: { $sum: '$order_sum' } } }]),
      // Trade pros per trade — a pro who offers two trades counts in both
      TradePro.aggregate([
        { $project: { names: { $cond: [
          { $gt: [{ $size: { $ifNull: ['$trades', []] } }, 0] }, '$trades.name', ['$professionality'],
        ] } } },
        { $unwind: '$names' },
        { $group: { _id: '$names', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      WorkHoursOrder.aggregate([
        { $match: { status: 'approved' } },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
            total: { $sum: '$order_sum' },
          },
        },
        { $sort: { _id: 1 } },
        { $limit: 12 },
      ]),
    ]);

    res.json({
      stats: {
        tradeUsers:      tradeCount,
        contractorUsers: contractorCount,
        totalSites:      siteCount,
        totalOrderSum:   orderAgg[0]?.total ?? 0,
      },
      tradeDist:     tradeDistRaw.map(r => ({ name: r._id || 'Other', value: r.count })),
      ordersByMonth: ordersByMonthRaw.map(r => ({ month: r._id, total: r.total })),
    });
  } catch (err) {
    next(err);
  }
});

// Admin — TradeLink commission collected (sum of fee_sum on approved orders).
// ?from=YYYY-MM-DD&to=YYYY-MM-DD (New York approval days, both optional).
router.get('/admin/commission', protect, adminOnly, async (req, res, next) => {
  try {
    const from = req.query.from ? String(req.query.from) : undefined;
    const to   = req.query.to   ? String(req.query.to)   : undefined;
    res.json(await commissionReport({ from, to }));
  } catch (err) {
    if (err.statusCode === 400) return res.status(400).json({ message: err.message });
    next(err);
  }
});

// Admin — list all contractors
router.get('/admin/contractors', protect, adminOnly, async (_req, res, next) => {
  try {
    const contractors = await Contractor.find({})
      .select('companyName address email expertise user_type')
      .sort({ createdAt: -1 })
      .lean();
    res.json({ contractors });
  } catch (err) {
    next(err);
  }
});

// Admin — update a contractor
router.patch('/admin/contractors/:id', protect, adminOnly, async (req, res, next) => {
  try {
    const { companyName, address, email, expertise, user_type } = req.body;
    const update = {};
    if (companyName !== undefined) update.companyName = companyName;
    if (address     !== undefined) update.address     = address;
    if (email       !== undefined) update.email       = email;
    if (expertise   !== undefined) update.expertise   = expertise;
    if (user_type   !== undefined) update.user_type   = user_type;

    const updated = await Contractor.findByIdAndUpdate(req.params.id, update, { new: true, runValidators: true })
      .select('companyName address email expertise user_type')
      .lean();
    if (!updated) return res.status(404).json({ message: 'Contractor not found' });
    res.json({ contractor: updated });
  } catch (err) {
    next(err);
  }
});

// Admin — delete a contractor
router.delete('/admin/contractors/:id', protect, adminOnly, async (req, res, next) => {
  try {
    const deleted = await Contractor.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ message: 'Contractor not found' });
    res.json({ ok: true, _id: req.params.id });
  } catch (err) {
    next(err);
  }
});

// Admin — list all trade professionals
router.get('/admin/tradepros', protect, adminOnly, async (_req, res, next) => {
  try {
    const tradePros = await TradePro.find({})
      .select('fullName photo professionality email hourlyRate avgGrade gradeCount trades')
      .sort({ createdAt: -1 })
      .lean();
    res.json({ tradePros: tradePros.map(withTrades) });
  } catch (err) {
    next(err);
  }
});

// Admin — update a trade professional
router.patch('/admin/tradepros/:id', protect, adminOnly, async (req, res, next) => {
  try {
    const { fullName, professionality, email, hourlyRate, trades: tradesInput } = req.body;
    const update = {};
    if (fullName        !== undefined) update.fullName        = fullName;
    if (email           !== undefined) update.email           = email;

    // Trades and their rates (utils/tradeList.js): the whole list, or — from an
    // older dashboard — the main trade's name and/or rate
    let newTrades;
    if (tradesInput !== undefined) {
      // (a stored trade sent back unchanged is kept — see parseTradeList)
      const storedPro = await TradePro.findById(req.params.id).select('professionality trades hourlyRate').lean();
      const parsed = parseTradeList(tradesInput, { stored: proTrades(storedPro) });
      if (parsed.error) return res.status(400).json(parsed.error);
      newTrades = parsed.trades;
    } else if (professionality !== undefined || hourlyRate !== undefined) {
      const current = await TradePro.findById(req.params.id).select('professionality trades hourlyRate').lean();
      if (!current) return res.status(404).json({ message: 'Trade professional not found' });
      newTrades = proTrades(current).map((t) => ({ ...t }));
      if (!newTrades.length) newTrades = [{ name: '', hourlyRate: 0 }];
      // "Painter, Plumber" is the pro's trade LINE, not a trade name — sent
      // back unchanged it must not replace the main trade
      const unchangedLine = professionality !== undefined && String(professionality).trim() === tradesLabel(current);
      if (professionality !== undefined && !unchangedLine) {
        const tradeName = cleanTradeName(professionality);
        if (tradeName && newTrades.slice(1).some((t) => String(t.name).toLowerCase() === tradeName.toLowerCase())) {
          return res.status(400).json({ code: 'trade_duplicate', tradeName, message: `${tradeName} is already in this pro's trades.` });
        }
        if (tradeName) newTrades[0].name = tradeName;
        // Unchanged old value: the other fields can still be edited
        else if (newTrades[0].name !== professionality) {
          return res.status(400).json({ code: 'trade_required', message: TRADE_NAME_MESSAGE });
        }
      }
      // The hourly rate can be changed, never removed — the booking deposit and
      // the job's pay are calculated from it. An empty field used to be saved
      // as "no rate" (and 0 was accepted).
      if (hourlyRate !== undefined) {
        const empty = hourlyRate === '' || hourlyRate === null;
        if (empty) {
          // A pro who already has no rate (old account): the other fields can still be edited
          if (validHourlyRate(newTrades[0].hourlyRate)) {
            return res.status(400).json({ code: 'hourly_rate_required', message: 'The hourly rate can\'t be removed. Enter a number above $0.' });
          }
        } else if (!acceptableHourlyRate(hourlyRate)) {
          return res.status(400).json({ code: 'hourly_rate_required', message: 'The hourly rate must be between $1 and $1,000, in whole dollars (no cents).' });
        } else {
          newTrades[0].hourlyRate = Number(hourlyRate);
        }
      }
    }
    if (newTrades) {
      // A trade with open work stays on the list (see utils/workLogJob.js)
      const current = await TradePro.findById(req.params.id).select('professionality trades hourlyRate').lean();
      if (!current) return res.status(404).json({ message: 'Trade professional not found' });
      const takenOff = tradesTakenOff(proTrades(current), newTrades);
      if (takenOff.length) {
        const open = await openWorkInTrades(req.params.id, takenOff);
        if (open.length) return res.status(409).json(tradeInUseError(open));
      }
      update.trades = newTrades;
      update.$unset = { professionality: '', hourlyRate: '' };   // replaced by the list
    }

    const updated = await TradePro.findByIdAndUpdate(req.params.id, update, { new: true, runValidators: true })
      .select('fullName photo professionality email hourlyRate avgGrade gradeCount trades')
      .lean();
    if (!updated) return res.status(404).json({ message: 'Trade professional not found' });
    res.json({ tradePro: withTrades(updated) });
  } catch (err) {
    next(err);
  }
});

// Admin — delete a trade professional
router.delete('/admin/tradepros/:id', protect, adminOnly, async (req, res, next) => {
  try {
    const deleted = await TradePro.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ message: 'Trade professional not found' });
    res.json({ ok: true, _id: req.params.id });
  } catch (err) {
    next(err);
  }
});

// Admin — list all sites
router.get('/admin/sites', protect, adminOnly, async (_req, res, next) => {
  try {
    const sites = await Site.find({})
      .select('name type address zip city tradesNeeded photo status contractor')
      .populate('contractor', 'companyName')
      .sort({ createdAt: -1 })
      .lean();
    // The contractor each project belongs to (its company name), for the admin list
    res.json({ sites: sites.map(({ contractor, ...s }) => ({
      ...s, contractorId: contractor?._id ?? null, contractor_name: contractor?.companyName ?? null,
    })) });
  } catch (err) {
    next(err);
  }
});

// Admin — update a site
router.patch('/admin/sites/:id', protect, adminOnly, async (req, res, next) => {
  try {
    const current = await Site.findById(req.params.id).select('address zip city tradesNeeded').lean();
    if (!current) return res.status(404).json({ message: 'Site not found' });

    const { name, type, status, tradesNeeded, address, zip, city } = req.body;
    const update = {};
    if (name         !== undefined) update.name         = name;
    if (type         !== undefined) update.type         = type;
    if (status       !== undefined) update.status       = status;

    // Trades: the dashboard form only edits a trade's name and "assigned" flag.
    // Saving the list as sent used to wipe everything else on every trade — its
    // date, workers, budget, job hours, rate note and the booked trade pro.
    // Each incoming trade is merged onto the stored one instead.
    if (tradesNeeded !== undefined) {
      const merged = mergeAdminTrades(tradesNeeded, current.tradesNeeded);
      if (merged.error) return res.status(400).json({ message: merged.error });
      const dup = findDuplicateTradeName(merged.trades);
      if (dup) return res.status(400).json({ message: `"${dup}" is listed more than once — each trade can only appear once per project` });
      update.tradesNeeded = merged.trades;
    }

    // A location field that is sent back unchanged is not a location edit. The
    // dashboard form always sends the address, so saving any other field used
    // to count as "a new address with no ZIP" and cleared the ZIP and city of
    // every project whose address text doesn't contain the ZIP.
    // When the location really is edited, the values are used exactly as sent
    // (a ZIP/city sent along with a new address is the admin's explicit choice).
    const differs = (sent, stored) => sent !== undefined && String(sent ?? '').trim() !== String(stored ?? '').trim();
    const locationChanged = differs(address, current.address) || differs(zip, current.zip) || differs(city, current.city);

    if (locationChanged && address !== undefined && !String(address ?? '').trim()) {
      return res.status(400).json({ message: 'Project address is required.' });
    }
    if (locationChanged && address !== undefined) update.address = address;

    // Address / ZIP / city changed — same rules as the contractor's own edit
    // (utils/siteLocation.js): re-geocode, and keep zip + city in step with the
    // address. They drive the "City · ZIP" label trade pros see, so re-geocoding
    // alone left a project moved to Boston still showing "New York · 10028".
    if (locationChanged) {
      let locInput = { address, zip, city };
      // ZIP/city-only edit keeps the stored street address (and its exact map point)
      if (!address && current.address) locInput = { ...locInput, address: current.address };
      // City-only edit keeps the stored ZIP (without it the new city was dropped
      // whenever the address text has no ZIP in it)
      if (zip === undefined && city !== undefined && current.zip) locInput.zip = current.zip;
      const loc = await resolveSiteLocation(locInput, { required: false });
      if (loc.error) return res.status(400).json({ message: loc.error });
      if (loc.fields) {
        Object.assign(update, loc.fields);
        // New address with no ZIP in it and none supplied: clear the old ZIP/city
        // rather than keep showing the previous location. Trade pros then see a
        // neutral "Residential/Commercial project" until a ZIP is entered.
        if (loc.fields.zip === undefined) {
          if (differs(address, current.address)) { update.zip = ''; update.city = ''; }
          // Project with no ZIP at all: a city typed by the admin is still saved
          else if (differs(city, current.city))  { update.city = String(city ?? '').trim(); }
        }
      }
    }

    const updated = await Site.findByIdAndUpdate(req.params.id, update, { new: true, runValidators: true })
      .select('name type address zip city tradesNeeded photo status')
      .lean();
    if (!updated) return res.status(404).json({ message: 'Site not found' });
    res.json({ site: updated });
  } catch (err) {
    next(err);
  }
});

// Admin — delete a site
router.delete('/admin/sites/:id', protect, adminOnly, async (req, res, next) => {
  try {
    const deleted = await Site.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ message: 'Site not found' });
    res.json({ ok: true, _id: req.params.id });
  } catch (err) {
    next(err);
  }
});

// Admin — list all work-hours orders
router.get('/admin/orders', protect, adminOnly, async (_req, res, next) => {
  try {
    const orders = await WorkHoursOrder.find({})
      .populate('contractor_id', 'companyName')
      .populate('trade_id',      'fullName professionality trades hourlyRate')
      .sort({ createdAt: -1 })
      .lean();

    // Where the trade pro's money for each job is: 'paid' (in their wallet)
    // or 'payout' (sent to their bank) — from the job's trade receipt
    const receipts = await Receipt.find({ order_id: { $in: orders.map((o) => o._id) }, receipt_type: 'trade' })
      .select('order_id money_transfer_status payout_id payout_at').lean();
    const transferOf = new Map(receipts.map((r) => [String(r.order_id), r]));

    res.json({
      orders: orders.map(o => ({
        _id:             o._id,
        contractor_name: o.contractor_id?.companyName ?? '—',
        trade_name:      o.trade_id?.fullName ?? '—',
        professionality: o.trade_professionality ?? (o.trade_id ? (proTrades(o.trade_id).map((t) => t.name).join(', ') || '—') : '—'),
        date:            o.date,
        actual_hours:    o.actual_hours,
        hourly_rate:     o.hourly_rate,
        workers_no:      o.workers_no,
        order_sum:       o.order_sum,
        status:          o.status,
        paymentStatus:   o.paymentStatus,
        payment_sum:     o.payment_sum,
        fee_sum:         o.fee_sum,
        receiptSent:     o.receiptSent,
        money_transfer_status: transferOf.get(String(o._id))?.money_transfer_status ?? null,   // null = no receipt yet
        payout_id:       transferOf.get(String(o._id))?.payout_id ?? null,
        payout_at:       transferOf.get(String(o._id))?.payout_at ?? null,
      })),
    });
  } catch (err) {
    next(err);
  }
});

// Admin — delete an order
router.delete('/admin/orders/:id', protect, adminOnly, async (req, res, next) => {
  try {
    const deleted = await WorkHoursOrder.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ message: 'Order not found' });
    res.json({ ok: true, _id: req.params.id });
  } catch (err) {
    next(err);
  }
});

// Admin — fetch the contractor or trade receipt tied to an order
router.get('/admin/orders/:id/receipt', protect, adminOnly, async (req, res, next) => {
  try {
    const { type } = req.query; // 'contractor' | 'trade'
    if (!['contractor', 'trade'].includes(type)) {
      return res.status(400).json({ message: 'type must be "contractor" or "trade"' });
    }

    const receipt = await Receipt.findOne({ order_id: req.params.id, receipt_type: type }).lean();
    if (!receipt) return res.status(404).json({ message: 'Receipt not found' });

    res.json({ receipt });
  } catch (err) {
    next(err);
  }
});

export default router;
