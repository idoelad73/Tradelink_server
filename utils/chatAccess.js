import mongoose from 'mongoose';
import Site from '../models/Site.js';
import Message from '../models/Message.js';
import TradePro from '../models/TradePro.js';
import Contractor from '../models/Contractor.js';
import WorkHoursOrder from '../models/WorkHoursOrder.js';
import Chat from '../models/Chat.js';
import { getBookedSiteIds } from './siteVisibility.js';
import { siteLocationLabel } from './siteLocation.js';

/**
 * Who may use which chat room.
 *
 * A chat is between one contractor and one trade pro, either
 *   • about a project  → siteId = the project's id, or
 *   • DIRECT           → siteId = 'direct' (stored as null): for quick-search
 *                         bookings that have no project.
 *
 * Rules (used by the REST endpoints AND the socket handlers):
 *   • the caller must be one of the two people;
 *   • project chat: the project must belong to that contractor;
 *   • project chat, trade pro side: the trade pro must have something to do
 *     with THAT project — they applied, were asked, are booked, worked there,
 *     or the contractor already wrote to them in this chat. A project id is
 *     easy to come by (the job search lists them), so "the project exists" is
 *     not enough: it let any trade pro write into any project's chat;
 *   • direct chat: the two must already be connected through a Quick Search
 *     request or booking — one that has NO project (see directLinkFilter).
 *     No cold messaging strangers. Something about a PROJECT (an application,
 *     a project booking) does not count: that conversation belongs in the
 *     project's own chat. It used to count, so a trade pro who had only
 *     applied to a project could open a direct chat with the contractor.
 *
 * A project's real name is private until the contractor has confirmed the
 * trade pro on it (utils/siteVisibility.js). checkChatAccess therefore also
 * returns `siteLabel`: the name THIS caller may see.
 */
export const DIRECT = 'direct';

// A 24-character hex id, given as text or as an ObjectId. Anything else (a
// number, an object, an array…) is simply "not an id" — this never throws.
// It used to: mongoose accepts a number as "valid", and building an ObjectId
// from it then threw.
export const isId = (v) => {
  const s = typeof v === 'string' ? v : (v instanceof mongoose.Types.ObjectId ? String(v) : null);
  return s !== null && /^[a-f0-9]{24}$/i.test(s);
};

/**
 * What connects a contractor and a trade pro for a DIRECT chat: a request or
 * booking between them that has no project. Give one id to list everyone a
 * person is connected to, or both ids to check one pair. Used for the access
 * check AND for the "Direct chats" list, so the two always agree.
 */
export const directLinkFilter = ({ contractorId, tradeProId }) => ({
  ...(contractorId && { contractor: contractorId }),
  ...(tradeProId   && { tradePro:   tradeProId }),
  site: null,
});

/** Is the signed-in user one of the two people of this chat? */
export const isChatParty = (user, key) => !!key && (
  user.userType === 'contractor'
    ? String(user.userId) === key.contractorId
    : user.userType === 'trade' && String(user.userId) === key.tradeProId
);

/**
 * → { contractorId, tradeProId, siteId (null for direct), roomSite } or null if malformed.
 * The input comes straight from the browser (REST params/body or a socket
 * packet), so it can be anything — null, a string, a number. Never throws.
 */
export function parseChatKey(input) {
  if (!input || typeof input !== 'object') return null;
  const { contractorId, tradeProId, siteId } = input;
  if (!isId(contractorId) || !isId(tradeProId)) return null;
  const direct = siteId === DIRECT;
  if (!direct && !isId(siteId)) return null;
  return {
    contractorId: String(contractorId),
    tradeProId:   String(tradeProId),
    siteId:       direct ? null : String(siteId),
    roomSite:     direct ? DIRECT : String(siteId),
  };
}

export const chatRoom = (key) => `chat:${key.contractorId}:${key.tradeProId}:${key.roomSite}`;

/** DB filter for the chat document */
export const chatFilter = (key) => ({ contractorId: key.contractorId, tradeProId: key.tradeProId, siteId: key.siteId });

/**
 * @param user  { userId, userType: 'contractor' | 'trade' }
 * @returns {Promise<{ ok: true, site?: object, siteLabel?: string } | { ok: false, status: number, message: string }>}
 *   site       the project (real name — for the stored chat and the contractor)
 *   siteLabel  the project name the CALLER may see ("City · ZIP" for a trade
 *              pro the contractor has not confirmed yet)
 */
export async function checkChatAccess(user, key) {
  if (!key) return { ok: false, status: 400, message: 'Invalid chat' };
  if (!isChatParty(user, key)) return { ok: false, status: 403, message: 'Not authorised' };

  if (key.siteId) {
    const site = await Site.findById(key.siteId).select('name contractor address zip city type').lean();
    if (!site) return { ok: false, status: 404, message: 'Project not found' };
    if (String(site.contractor) !== key.contractorId) return { ok: false, status: 403, message: 'Not authorised' };
    if (user.userType !== 'trade') return { ok: true, site, siteLabel: site.name };

    const [message, booking, order, invited] = await Promise.all([
      Message.exists({ tradePro: key.tradeProId, site: key.siteId }),
      TradePro.exists({ _id: key.tradeProId, 'bookings.siteId': key.siteId }),
      WorkHoursOrder.exists({ trade_id: key.tradeProId, site_id: key.siteId }),
      Chat.exists({ ...chatFilter(key), 'messages.sender': 'contractor' }),
    ]);
    if (!message && !booking && !order && !invited) {
      return { ok: false, status: 403, message: 'You can chat about a project once you have applied to it or the contractor has contacted you.' };
    }
    const confirmed = (await getBookedSiteIds(key.tradeProId, [key.siteId])).has(key.siteId);
    return { ok: true, site, siteLabel: confirmed ? site.name : siteLocationLabel(site) };
  }

  const connected = await Message.exists(directLinkFilter(key));
  if (!connected) {
    return { ok: false, status: 403, message: 'You can chat directly once there is a Quick Search request or booking between you.' };
  }
  return { ok: true };
}

/**
 * The name stored on a chat (chats.siteName). A project chat stores the
 * project's name; a DIRECT chat has no project, so it stores the contractor's
 * name instead.
 */
export async function storedSiteName(key, access) {
  if (key.siteId) return access?.site?.name ?? '';
  const c = await Contractor.findById(key.contractorId).select('companyName').lean();
  return c?.companyName ?? '';
}
