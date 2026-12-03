import Chat from '../models/Chat.js';
import TradePro from '../models/TradePro.js';
import { parseChatKey, checkChatAccess, chatRoom, chatFilter } from './chatAccess.js';
import { roomFor } from './realtime.js';

/**
 * Socket handlers for chat rooms (project chats and direct, no-project chats).
 * Every join and every message is checked with checkChatAccess — a signed-in
 * user can only reach chats they are a party to.
 */
export function registerChatSocket(io, socket) {
  const user = { userId: socket.userId, userType: socket.userType };

  socket.on('join_chat', async (payload) => {
    const key = parseChatKey(payload);
    const access = await checkChatAccess(user, key).catch(() => ({ ok: false }));
    if (!access.ok) return socket.emit('chat_error', { message: access.message ?? 'Not authorised' });
    const room = chatRoom(key);
    socket.join(room);
    socket.currentRoom = room;
  });

  socket.on('send_message', async (payload) => {
    const text = String(payload?.text ?? '').trim();
    if (!text) return;
    const key = parseChatKey(payload);
    const access = await checkChatAccess(user, key).catch(() => ({ ok: false }));
    if (!access.ok) return socket.emit('chat_error', { message: access.message ?? 'Not authorised' });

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
      });
      // Both people's chat lists / badges refresh even if the chat isn't open
      io.to(roomFor('contractor', key.contractorId)).to(roomFor('trade', key.tradeProId))
        .emit('chat:changed', { siteId: key.roomSite });
    } catch {
      socket.emit('chat_error', { message: 'Failed to save message' });
    }
  });
}
