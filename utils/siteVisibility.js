import Message from '../models/Message.js';
import Site from '../models/Site.js';
import WorkHoursOrder from '../models/WorkHoursOrder.js';
import { siteLocationLabel } from './siteLocation.js';

/**
 * What a trade pro may see of a project.
 *
 * A project's real name and street address are private until the CONTRACTOR has
 * confirmed the trade pro on it. Before that — while browsing, after merely
 * applying, or when a contractor has only asked "are you available?" — the
 * trade pro sees "City · ZIP" and nothing else. Applying is free and
 * unilateral, so anything shown at that stage is effectively public to every
 * trade pro.
 *
 * "Confirmed by the contractor" means one of:
 *   • their application was accepted
 *   • their worker offer was approved
 *   • the contractor sent them an approval notice
 *   • the contractor recorded a deposit / payment decision for them
 *   • a work order exists for them on the project
 *
 * Deliberately NOT enough: a pending application, an availability request (even
 * one the trade pro approved — the contractor has not confirmed yet), or hours
 * the trade pro submitted themselves (anyone can submit those for any project).
 */
const CONFIRMED = ['accepted', 'approved'];

export async function getBookedSiteIds(tradeProId, siteIds) {
  const ids = [...new Set((siteIds ?? []).filter(Boolean).map(String))];
  if (!ids.length) return new Set();

  const [viaMessages, viaOrders] = await Promise.all([
    Message.distinct('site', {
      tradePro: tradeProId,
      site:     { $in: ids },
      $or: [
        { type: 'application',  status: { $in: CONFIRMED } },
        { type: 'worker_offer', status: { $in: CONFIRMED } },
        { type: 'approval' },
        { type: 'payment', senderType: 'contractor' },
      ],
    }),
    WorkHoursOrder.distinct('site_id', { trade_id: tradeProId, site_id: { $in: ids } }),
  ]);

  return new Set([...viaMessages, ...viaOrders].filter(Boolean).map(String));
}

/**
 * A populated site as a trade pro may see it.
 *
 * Other trades' slots are reduced to name + filled/open whether or not the
 * trade pro is booked — another trade's budget and rate note are never their
 * business. Their own slot keeps its details (hours, budget, the contractor's
 * rate note), minus who else is assigned to it.
 */
export function siteForTrade(site, { booked, ownTradeName = '' }) {
  if (!site) return site;
  const own = String(ownTradeName ?? '').trim().toLowerCase();

  const tradesNeeded = (site.tradesNeeded ?? []).map((t) => {
    if (own && String(t.name ?? '').trim().toLowerCase() === own) {
      const { tradeProId, ...ownSlot } = t;
      return ownSlot;
    }
    return { name: t.name, assigned: !!t.assigned };
  });

  if (booked) return { ...site, tradesNeeded };

  return {
    ...site,
    name:    siteLocationLabel(site),
    address: '',
    tradesNeeded,
  };
}

/**
 * The trade pro's own bookings list (TradePro.bookings) as they may see it.
 * The stored snapshot holds the project's real name and address from the moment
 * they applied, so it is masked on the way out for projects they are not yet
 * confirmed on. Direct bookings (no project) are left as they are.
 */
export async function maskBookingsForTrade(tradeProId, bookings) {
  const list = bookings ?? [];
  const siteIds = [...new Set(list.filter((b) => b.siteId).map((b) => String(b.siteId)))];
  if (!siteIds.length) return list;

  const [booked, sites] = await Promise.all([
    getBookedSiteIds(tradeProId, siteIds),
    Site.find({ _id: { $in: siteIds } }).select('address zip city type').lean(),
  ]);
  const siteById = new Map(sites.map((s) => [String(s._id), s]));

  return list.map((b) => {
    if (!b.siteId || booked.has(String(b.siteId))) return b;
    // Project gone → fall back to what the stored address reveals (city/ZIP only)
    const site = siteById.get(String(b.siteId)) ?? { address: b.siteAddress };
    return { ...b, siteName: siteLocationLabel(site), siteAddress: '' };
  });
}
