import { describe, it, expect } from 'vitest';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../app.js';
import Chat from '../../models/Chat.js';
import Message from '../../models/Message.js';
import { registerChatSocket } from '../../utils/chatSocket.js';
import { parseChatKey } from '../../utils/chatAccess.js';
import { createContractor, createTradePro, createSite, asContractor } from '../helpers/factories.js';

/**
 * Two chat bugs:
 *
 *  • Any signed-in user could stop the whole server with one hand-made socket
 *    packet: `join_chat` / `send_message` with an empty body or a number as an
 *    id threw inside an async handler — an unhandled rejection, which ends the
 *    Node process.
 *
 *  • A live chat message did not say which chat it belonged to. The browser
 *    keeps one socket for the whole session and stays in every chat room it
 *    opened, so a message for chat A was shown inside whichever chat was open.
 */

const fakeSocket = (user, overrides = {}) => {
  const handlers = {}; const emitted = []; const joined = []; const left = [];
  return {
    userId: String(user._id), userType: (user.trades?.length || user.professionality) ? 'trade' : 'contractor',
    on: (ev, fn) => { handlers[ev] = fn; },
    emit: (ev, data) => emitted.push({ ev, data }),
    join: (room) => joined.push(room),
    leave: (room) => left.push(room),
    handlers, emitted, joined, left,
    ...overrides,
  };
};
const fakeIO = () => {
  const out = [];
  const target = { to: () => target, emit: (ev, data) => out.push({ ev, data }) };
  return { io: { to: () => target }, out };
};
const directBooking = (contractor, pro) => Message.create({
  tradePro: pro._id, contractor: contractor._id, site: null, type: 'availability', status: 'approved',
  senderType: 'contractor', tradeName: 'Painter', requestedDate: '2099-12-04',
});

// Everything a hand-made packet could carry instead of a proper chat address
const BAD_PACKETS = [
  null, undefined, '', 'join me', 0, 42, true, [], [1, 2], {},
  { contractorId: 6, tradeProId: 7, siteId: 8 },
  { contractorId: {}, tradeProId: [], siteId: null },
  { contractorId: 'abc', tradeProId: 'def', siteId: 'direct' },
  { contractorId: '6'.repeat(24), tradeProId: 12345, siteId: 'direct' },
];

describe('chat socket — a malformed packet never throws', () => {
  it('parseChatKey answers null for anything that is not a chat address', () => {
    for (const bad of BAD_PACKETS) {
      expect(() => parseChatKey(bad), JSON.stringify(bad)).not.toThrow();
      expect(parseChatKey(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('parseChatKey still accepts real ids — as text or as ObjectIds — and "direct"', () => {
    const c = new mongoose.Types.ObjectId(); const t = new mongoose.Types.ObjectId(); const s = new mongoose.Types.ObjectId();
    expect(parseChatKey({ contractorId: String(c), tradeProId: String(t), siteId: 'direct' }))
      .toEqual({ contractorId: String(c), tradeProId: String(t), siteId: null, roomSite: 'direct' });
    expect(parseChatKey({ contractorId: c, tradeProId: t, siteId: s }))
      .toEqual({ contractorId: String(c), tradeProId: String(t), siteId: String(s), roomSite: String(s) });
  });

  it('join_chat, send_message and leave_chat survive every bad packet and join nothing', async () => {
    const pro = await createTradePro({ professionality: 'Painter' });
    const { io, out } = fakeIO();
    const s = fakeSocket(pro);
    registerChatSocket(io, s);

    for (const bad of BAD_PACKETS) {
      await expect(s.handlers.join_chat(bad), `join ${JSON.stringify(bad)}`).resolves.not.toThrow();
      await expect(s.handlers.leave_chat(bad), `leave ${JSON.stringify(bad)}`).resolves.not.toThrow();
      const withText = bad && typeof bad === 'object' && !Array.isArray(bad) ? { ...bad, text: 'hi' } : bad;
      await expect(s.handlers.send_message(withText), `send ${JSON.stringify(bad)}`).resolves.not.toThrow();
    }

    expect(s.joined).toEqual([]);
    expect(out).toEqual([]);                                     // nothing was broadcast
    expect(await Chat.countDocuments()).toBe(0);
    expect(s.emitted.length).toBeGreaterThan(0);
    expect(s.emitted.every((e) => e.ev === 'chat_error')).toBe(true);
  });

  it('a message whose text is not text is ignored', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ professionality: 'Painter' });
    await directBooking(contractor, pro);
    const { io, out } = fakeIO();
    const s = fakeSocket(pro);
    registerChatSocket(io, s);

    const key = { contractorId: String(contractor._id), tradeProId: String(pro._id), siteId: 'direct' };
    for (const text of [{ a: 1 }, ['x'], 5, null, '   ']) {
      await expect(s.handlers.send_message({ ...key, text })).resolves.not.toThrow();
    }
    expect(out).toEqual([]);
    expect(await Chat.countDocuments()).toBe(0);
  });

  it('an unexpected error inside a handler is answered with chat_error, not thrown', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ professionality: 'Painter' });
    await directBooking(contractor, pro);
    const { io } = fakeIO();
    const s = fakeSocket(pro, { join: () => { throw new Error('adapter down'); } });
    registerChatSocket(io, s);

    const key = { contractorId: String(contractor._id), tradeProId: String(pro._id), siteId: 'direct' };
    await expect(s.handlers.join_chat(key)).resolves.not.toThrow();
    expect(s.emitted).toEqual([{ ev: 'chat_error', data: { message: 'Something went wrong. Please try again.' } }]);
  });
});

describe('chat socket — every live message says which chat it belongs to', () => {
  it('a direct-chat message is addressed with contractor, trade pro and "direct"', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ professionality: 'Painter' });
    await directBooking(contractor, pro);
    const { io, out } = fakeIO();
    const s = fakeSocket(pro);
    registerChatSocket(io, s);

    const key = { contractorId: String(contractor._id), tradeProId: String(pro._id), siteId: 'direct' };
    await s.handlers.send_message({ ...key, text: 'Hello' });

    const live = out.find((o) => o.ev === 'new_message');
    expect(live.data).toMatchObject({ ...key, sender: 'trade', text: 'Hello' });
  });

  it('a project-chat message is addressed with the project id', async () => {
    const contractor = await createContractor();
    const pro  = await createTradePro({ professionality: 'Painter' });
    const site = await createSite(contractor);
    const { io, out } = fakeIO();
    const s = fakeSocket(contractor);
    registerChatSocket(io, s);

    const key = { contractorId: String(contractor._id), tradeProId: String(pro._id), siteId: String(site._id) };
    await s.handlers.send_message({ ...key, text: 'On site at 8' });

    expect(out.find((o) => o.ev === 'new_message').data).toMatchObject({ ...key, sender: 'contractor', text: 'On site at 8' });
  });

  it('a refusal says which chat it is about, so only that chat shows it', async () => {
    const contractor = await createContractor();
    const pro      = await createTradePro({ professionality: 'Painter' });
    const outsider = await createTradePro({ professionality: 'Roofer' });
    await directBooking(contractor, pro);
    const { io } = fakeIO();
    const s = fakeSocket(outsider);
    registerChatSocket(io, s);

    const key = { contractorId: String(contractor._id), tradeProId: String(pro._id), siteId: 'direct' };
    await s.handlers.send_message({ ...key, text: 'spam' });
    expect(s.emitted).toHaveLength(1);
    expect(s.emitted[0]).toMatchObject({ ev: 'chat_error', data: key });
  });

  it('a file sent through the upload route is addressed the same way', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ professionality: 'Painter' });
    await directBooking(contractor, pro);
    const { io, out } = fakeIO();
    app.set('io', io);
    try {
      const res = await request(app).post('/api/chat/upload').set(asContractor(contractor))
        .field('contractorId', String(contractor._id)).field('tradeProId', String(pro._id)).field('siteId', 'direct')
        .attach('file', Buffer.from('%PDF-1.4 test'), { filename: 'plan.pdf', contentType: 'application/pdf' });
      expect(res.status).toBe(200);
    } finally {
      app.set('io', undefined);
    }
    expect(out.find((o) => o.ev === 'new_message').data).toMatchObject({
      contractorId: String(contractor._id), tradeProId: String(pro._id), siteId: 'direct', fileName: 'plan.pdf',
    });
  });
});

describe('chat socket — leaving a chat', () => {
  it('leave_chat takes the socket out of that chat room', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ professionality: 'Painter' });
    await directBooking(contractor, pro);
    const { io } = fakeIO();
    const s = fakeSocket(pro);
    registerChatSocket(io, s);

    const key  = { contractorId: String(contractor._id), tradeProId: String(pro._id), siteId: 'direct' };
    const room = `chat:${contractor._id}:${pro._id}:direct`;
    await s.handlers.join_chat(key);
    await s.handlers.leave_chat(key);
    expect(s.joined).toEqual([room]);
    expect(s.left).toEqual([room]);
  });
});
