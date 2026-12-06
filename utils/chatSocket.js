import { parseChatKey, checkChatAccess, chatRoom, isChatParty } from './chatAccess.js';
import { chatRef, cleanChatText, appendChatMessage, markChatRead, announceMessage, announceRead } from './chatMessages.js';

// Which chat a broadcast message belongs to — see utils/chatMessages.js
export { chatRef };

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

  // Joining takes a moment (the access check reads the database), leaving does
  // not. So a chat opened and closed at once was LEFT first and JOINED after —
  // the socket stayed in the room of a closed chat. Each join therefore takes a
  // ticket for its room; leaving (or a newer join) cancels the ticket, and a
  // join whose ticket is no longer the room's does nothing.
  const joinTickets = new Map();   // room → ticket of the join still wanted

  socket.on('join_chat', guarded(async (payload) => {
    const key    = parseChatKey(payload);
    const room   = key ? chatRoom(key) : null;
    const ticket = {};
    if (room) joinTickets.set(room, ticket);

    const access = await checkChatAccess(user, key).catch(() => ({ ok: false }));
    const wanted = room && joinTickets.get(room) === ticket;
    if (wanted) joinTickets.delete(room);
    if (!access.ok) return socket.emit('chat_error', { message: access.message ?? 'Not authorised', ...(key && chatRef(key)) });
    if (!wanted) return;                               // closed (or opened again) meanwhile
    socket.join(room);
    socket.currentRoom = room;
  }));

  // The chat was closed in the browser — stop sending its messages to this socket
  socket.on('leave_chat', guarded(async (payload) => {
    const key = parseChatKey(payload);
    if (!key) return;
    const room = chatRoom(key);
    joinTickets.delete(room);                          // a join still being checked must not go through
    socket.leave(room);
    if (socket.currentRoom === room) socket.currentRoom = null;
  }));

  socket.on('send_message', guarded(async (payload) => {
    const text = cleanChatText(payload?.text);
    if (!text) return;
    const key = parseChatKey(payload);
    const access = await checkChatAccess(user, key).catch(() => ({ ok: false }));
    if (!access.ok) return socket.emit('chat_error', { message: access.message ?? 'Not authorised', ...(key && chatRef(key)) });

    const sender = socket.userType === 'trade' ? 'trade' : 'contractor';

    try {
      const saved = await appendChatMessage(key, access, { sender, text, timestamp: new Date() });
      // The open chat shows it; both people's chat lists / badges refresh even
      // if the chat isn't open
      announceMessage(io, key, saved);
    } catch {
      socket.emit('chat_error', { message: 'Failed to save message', ...chatRef(key) });
    }
  }));

  // The chat is open on this person's screen and a message just arrived in it
  // → it is read. Only the caller's own count is touched, so being one of the
  // two people is all that has to be checked.
  socket.on('mark_read', guarded(async (payload) => {
    const key = parseChatKey(payload);
    if (!isChatParty(user, key)) return;
    if (await markChatRead(key, socket.userType)) announceRead(io, key, user);
  }));
}
