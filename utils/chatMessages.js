import Chat from '../models/Chat.js';
import TradePro from '../models/TradePro.js';
import { chatFilter, chatRoom, storedSiteName } from './chatAccess.js';
import { roomFor } from './realtime.js';

/**
 * Saving, counting and announcing chat messages — shared by the socket
 * handlers (typed messages) and the REST upload (files), so both follow the
 * same rules.
 */

/** Longest text kept for one message — typed, or the caption of a file. */
export const CHAT_TEXT_MAX = 4000;

/** How many messages are sent to the browser at a time (newest first). */
export const CHAT_PAGE = 100;

/** Text from the browser → trimmed, cut to CHAT_TEXT_MAX. Anything that is not text → ''. */
export const cleanChatText = (v) => (typeof v === 'string' ? v.trim().slice(0, CHAT_TEXT_MAX) : '');

/**
 * Which chat a broadcast belongs to. The browser keeps ONE socket for the
 * whole session and can be in several chat rooms, so every 'new_message' says
 * which chat it is for — without it a message for chat A was shown inside
 * whichever chat happened to be open.
 */
export const chatRef = (key) => ({ contractorId: key.contractorId, tradeProId: key.tradeProId, siteId: key.roomSite });

/**
 * Each chat counts, per side, the messages that side has not seen yet:
 *   unreadContractor — sent by the trade pro, not yet seen by the contractor
 *   unreadTrade      — sent by the contractor, not yet seen by the trade pro
 */
export const unreadField = (userType) => (userType === 'trade' ? 'unreadTrade' : 'unreadContractor');
const otherSide = (userType) => (userType === 'trade' ? 'contractor' : 'trade');

/**
 * Adds one message to the chat (creating the chat on the first message), adds
 * one to the OTHER side's unread count and clears the sender's own.
 * Returns the saved message only — never the whole conversation.
 */
export async function appendChatMessage(key, access, msg) {
  const existing = await Chat.exists(chatFilter(key));
  const onCreate = existing ? null : {
    siteName:  await storedSiteName(key, access),
    tradeName: (await TradePro.findById(key.tradeProId).select('fullName').lean())?.fullName ?? '',
  };
  const chat = await Chat.findOneAndUpdate(
    chatFilter(key),
    {
      $push: { messages: msg },
      $inc:  { [unreadField(otherSide(msg.sender))]: 1 },
      $set:  { [unreadField(msg.sender)]: 0 },
      ...(onCreate && { $setOnInsert: onCreate }),
    },
    { new: true, upsert: true, projection: { messages: { $slice: -1 } } },
  ).lean();
  return chat.messages[chat.messages.length - 1];
}

/** The caller has seen this chat → their unread count goes to 0. true when it changed. */
export async function markChatRead(key, userType) {
  const field = unreadField(userType);
  const res = await Chat.updateOne(
    { ...chatFilter(key), [field]: { $gt: 0 } },
    { $set: { [field]: 0 } },
    { timestamps: false },          // reading is not chat activity
  );
  return res.modifiedCount > 0;
}

/** A message was saved → the open chat shows it, and both people's lists / badges refresh. */
export function announceMessage(io, key, saved) {
  if (!io) return;
  io.to(chatRoom(key)).emit('new_message', {
    _id: saved._id, sender: saved.sender, text: saved.text,
    ...((saved.fileUrl || saved.fileName) && { fileUrl: saved.fileUrl, fileName: saved.fileName, fileType: saved.fileType }),
    timestamp: saved.timestamp,
    ...chatRef(key),
  });
  io.to(roomFor('contractor', key.contractorId)).to(roomFor('trade', key.tradeProId))
    .emit('chat:changed', { siteId: key.roomSite });
}

/** One person read a chat → only THEIR lists / badges refresh. */
export function announceRead(io, key, user) {
  if (!io) return;
  io.to(roomFor(user.userType, user.userId)).emit('chat:changed', { siteId: key.roomSite, read: true });
}
