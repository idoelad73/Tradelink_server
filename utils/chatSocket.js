import Chat from '../models/Chat.js';
import TradePro from '../models/TradePro.js';
import { parseChatKey, checkChatAccess, chatRoom, chatFilter } from './chatAccess.js';
import { roomFor } from './realtime.js';

/**
 * Which chat a broadcast message belongs to. The browser keeps ONE socket for
 * the whole session and can be in several chat rooms, so every 'new_message'
 * says which chat it is for — without it a message for chat A was shown inside
 * whichever chat happened to be open.
 */
export const chatRef = (key) => ({ contractorId: key.contractorId, tradeProId: key.tradeProId, siteId: key.roomSite });

/**
 * Socket handlers for chat rooms (project chats and direct, no-project chats).
 * Every join and every message is checked with checkChatAccess — a signed-in
 * user can only reach chats they are a party to.
 */
export function registerChatSocket(io, socket) {
  const user = { userId: socket.userId, userType: socket.userType };

  // A packet can hold anything the sender likes. An error thrown inside an
  // async socket handler is an unhandled rejection, which stops the whole
  // server — so every handler runs inside this guard and answers with a
  // 'chat_error' instead.
  const guarded = (handler) => async (payload) => {
    try {
      await handler(payload);
    } catch (err) {
      console.error('[chat socket] handler failed:', err?.message ?? err);
      try { socket.emit('chat_error', { message: 'Something went wrong. Please try again.' }); } catch { /* socket gone */ }
    }
  };

  socket.on('join_chat', guarded(async (payload) => {
    const key = parseChatKey(payload);
    const access = await checkChatAccess(user, key).catch(() => ({ ok: false }));
    if (!access.ok) return socket.emit('chat_error', { message: access.message ?? 'Not authorised', ...(key && chatRef(key)) });
    const room = chatRoom(key);
    socket.join(room);
    socket.currentRoom = room;
  }));

  // The chat was closed in the browser — stop sending its messages to this socket
  socket.on('leave_chat', guarded(async (payload) => {
    const key = parseChatKey(payload);
    if (!key) return;
    socket.leave?.(chatRoom(key));
    if (socket.currentRoom === chatRoom(key)) socket.currentRoom = null;
  }));

  socket.on('send_message', guarded(async (payload) => {
    const text = typeof payload?.text === 'string' ? payload.text.trim() : '';
    if (!text) return;
    const key = parseChatKey(payload);
    const access = await checkChatAccess(user, key).catch(() => ({ ok: false }));
    if (!access.ok) return socket.emit('chat_error', { message: access.message ?? 'Not authorised', ...(key && chatRef(key)) });

    const sender = socket.userType === 'trade' ? 'trade' : 'contractor';
    const msg    = { sender, text: text.slice(0, 4000), timestamp: new Date() };

    try {
      const existing = await Chat.exists(chatFilter(key));
      const extra = existing ? {} : {
        siteName:  access.site?.name ?? '',
        tradeName: (await TradePro.findById(key.tradeProId).select('fullName').lean())?.fullName ?? '',
      };
      const chat = await Chat.findOneAndUpdate(
        chatFilter(key),
        { $push: { messages: msg }, ...(Object.keys(extra).length && { $setOnInsert: extra }) },
        { new: true, upsert: true },
      );
      const saved = chat.messages[chat.messages.length - 1];

      io.to(chatRoom(key)).emit('new_message', {
        _id: saved._id, sender: saved.sender, text: saved.text, timestamp: saved.timestamp,
        ...chatRef(key),
      });
      // Both people's chat lists / badges refresh even if the chat isn't open
      io.to(roomFor('contractor', key.contractorId)).to(roomFor('trade', key.tradeProId))
        .emit('chat:changed', { siteId: key.roomSite });
    } catch {
      socket.emit('chat_error', { message: 'Failed to save message', ...chatRef(key) });
    }
  }));
}
