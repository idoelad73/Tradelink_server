import mongoose from 'mongoose';
import Site from '../models/Site.js';
import Message from '../models/Message.js';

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
 *   • direct chat: the two must already be connected through a booking /
 *     request / application message — no cold messaging strangers.
 */
export const DIRECT = 'direct';

const isId = (v) => mongoose.isValidObjectId(v) && String(new mongoose.Types.ObjectId(String(v))) === String(v);

/** → { contractorId, tradeProId, siteId (null for direct), roomSite } or null if malformed */
export function parseChatKey({ contractorId, tradeProId, siteId } = {}) {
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
 * @returns {Promise<{ ok: true, site?: object } | { ok: false, status: number, message: string }>}
 */
export async function checkChatAccess(user, key) {
  if (!key) return { ok: false, status: 400, message: 'Invalid chat' };
  const isParty = user.userType === 'contractor'
    ? String(user.userId) === key.contractorId
    : user.userType === 'trade' && String(user.userId) === key.tradeProId;
  if (!isParty) return { ok: false, status: 403, message: 'Not authorised' };

  if (key.siteId) {
    const site = await Site.findById(key.siteId).select('name contractor').lean();
    if (!site) return { ok: false, status: 404, message: 'Project not found' };
    if (String(site.contractor) !== key.contractorId) return { ok: false, status: 403, message: 'Not authorised' };
    return { ok: true, site };
  }

  const connected = await Message.exists({ contractor: key.contractorId, tradePro: key.tradeProId });
  if (!connected) {
    return { ok: false, status: 403, message: 'You can chat once there is a booking or request between you.' };
  }
  return { ok: true };
}
