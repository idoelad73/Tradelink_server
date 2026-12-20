import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Chat from '../../models/Chat.js';
import Message from '../../models/Message.js';
import { registerChatSocket } from '../../utils/chatSocket.js';
import { createContractor, createTradePro, createSite, asContractor, asTrade } from '../helpers/factories.js';

/**
 * Regression tests for the direct-chat QA findings D1–D10 (server side).
 *
 *  D1  Nobody could see that a new direct message had arrived: nothing counted
 *      unread messages, and a trade pro had no list of their direct chats.
 *  D3  A trade pro who had only applied to a PROJECT could open a direct chat.
 *  D6  Opening a chat sent the whole conversation; sending one message read it
 *      all back; the partners list read every whole conversation.
 *  D7  The caption of a file had no length limit (typed messages: 4000).
 *  D10 A chat opened and closed at once was left first and joined after, so
 *      the socket stayed in the room of a closed chat.
 */

const fakeSocket = (user) => {
  const handlers = {}; const emitted = []; const rooms = new Set();
  return {
    userId: String(user._id), userType: (user.trades?.length || user.professionality) ? 'trade' : 'contractor',
    on: (ev, fn) => { handlers[ev] = fn; },
    emit: (ev, data) => emitted.push({ ev, data }),
    join: (room) => rooms.add(room),
    leave: (room) => rooms.delete(room),
    handlers, emitted, rooms,
  };
};
// Records every broadcast with the rooms it was sent to
const fakeIO = () => {
  const out = [];
  const target = (rooms) => ({
    to: (room) => target([...rooms, room]),
    emit: (ev, data) => out.push({ ev, data, rooms }),
  });
  return { io: { to: (room) => target([room]) }, out };
};
const socketFor = (user) => {
  const { io, out } = fakeIO();
  const s = fakeSocket(user);
  registerChatSocket(io, s);
  return { s, out };
};

const directBooking = (contractor, pro, extra = {}) => Message.create({
  tradePro: pro._id, contractor: contractor._id, site: null, type: 'availability', status: 'approved',
  senderType: 'contractor', tradeName: 'Painter', requestedDate: '2099-12-04', ...extra,
});
const keyOf = (contractor, pro, siteId = 'direct') => ({ contractorId: String(contractor._id), tradeProId: String(pro._id), siteId });
const unreadOf = async (user, as) => (await request(app).get('/api/chat/direct/unread').set(as(user))).body;
const pair = async () => {
  const contractor = await createContractor({ companyName: 'Acme Builders' });
  const pro = await createTradePro({ fullName: 'Ann Painter', professionality: 'Painter' });
  await directBooking(contractor, pro);
  return { contractor, pro, key: keyOf(contractor, pro) };
};
// A chat with `n` stored messages, texts "m1" … "mN"
const longChat = (contractor, pro, n) => Chat.create({
  contractorId: contractor._id, tradeProId: pro._id, siteId: null,
  messages: Array.from({ length: n }, (_, i) => ({ sender: i % 2 ? 'trade' : 'contractor', text: `m${i + 1}`, timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)) })),
});

describe('D1 — unread direct messages are counted', () => {
  it('a message adds one for the OTHER person only', async () => {
    const { contractor, pro, key } = await pair();
    const { s } = socketFor(pro);
    await s.handlers.send_message({ ...key, text: 'Hello' });
    await s.handlers.send_message({ ...key, text: 'Are you there?' });

    expect(await unreadOf(contractor, asContractor)).toEqual({ count: 2, chats: 1 });
    expect(await unreadOf(pro, asTrade)).toEqual({ count: 0, chats: 0 });
  });

  it('a file counts like a typed message', async () => {
    const { contractor, pro, key } = await pair();
    await request(app).post('/api/chat/upload').set(asContractor(contractor))
      .field('contractorId', key.contractorId).field('tradeProId', key.tradeProId).field('siteId', 'direct')
      .attach('file', Buffer.from('%PDF-1.4 test'), { filename: 'plan.pdf', contentType: 'application/pdf' })
      .expect(200);

    expect((await unreadOf(pro, asTrade)).count).toBe(1);
    expect((await unreadOf(contractor, asContractor)).count).toBe(0);
  });

  it('opening the chat reads it — and tells only the reader\'s own screens to refresh', async () => {
    const { contractor, pro, key } = await pair();
    const { s } = socketFor(pro);
    await s.handlers.send_message({ ...key, text: 'Hello' });
    expect((await unreadOf(contractor, asContractor)).count).toBe(1);

    const { io, out } = fakeIO();
    app.set('io', io);
    try {
      await request(app).get(`/api/chat/${key.contractorId}/${key.tradeProId}/direct`).set(asContractor(contractor)).expect(200);
      // Opening it again changes nothing, so nothing more is announced
      await request(app).get(`/api/chat/${key.contractorId}/${key.tradeProId}/direct`).set(asContractor(contractor)).expect(200);
    } finally {
      app.set('io', undefined);
    }
    expect((await unreadOf(contractor, asContractor)).count).toBe(0);
    expect(out).toEqual([{ ev: 'chat:changed', data: { siteId: 'direct', read: true }, rooms: [`contractor:${contractor._id}`] }]);
  });

  it('the trade pro opening it from their side reads it too', async () => {
    const { contractor, pro, key } = await pair();
    const { s } = socketFor(contractor);
    await s.handlers.send_message({ ...key, text: 'Can you come at 8?' });
    expect((await unreadOf(pro, asTrade)).count).toBe(1);

    await request(app).get(`/api/chat/trade/direct/${contractor._id}`).set(asTrade(pro)).expect(200);
    expect((await unreadOf(pro, asTrade)).count).toBe(0);
  });

  it('answering reads what was received', async () => {
    const { contractor, pro, key } = await pair();
    await socketFor(pro).s.handlers.send_message({ ...key, text: 'Hello' });
    await socketFor(contractor).s.handlers.send_message({ ...key, text: 'Hi Ann' });

    expect((await unreadOf(contractor, asContractor)).count).toBe(0);
    expect((await unreadOf(pro, asTrade)).count).toBe(1);
  });

  it('mark_read (the chat is open and a message arrives) clears the caller\'s count only', async () => {
    const { contractor, pro, key } = await pair();
    await socketFor(pro).s.handlers.send_message({ ...key, text: 'Hello' });

    // Somebody else cannot clear it …
    const outsider = await createContractor();
    await socketFor(outsider).s.handlers.mark_read(key);
    // … nor the sender (their own count is what they would clear)
    await socketFor(pro).s.handlers.mark_read(key);
    expect((await unreadOf(contractor, asContractor)).count).toBe(1);

    const { s, out } = socketFor(contractor);
    await s.handlers.mark_read(key);
    expect((await unreadOf(contractor, asContractor)).count).toBe(0);
    expect(out).toEqual([{ ev: 'chat:changed', data: { siteId: 'direct', read: true }, rooms: [`contractor:${contractor._id}`] }]);

    for (const bad of [undefined, null, 5, 'x', {}, { contractorId: 1 }]) {
      await expect(s.handlers.mark_read(bad)).resolves.not.toThrow();
    }
  });

  it('the partners list says how many messages are unread per person, and never sends the counters out', async () => {
    const { contractor, pro, key } = await pair();
    const quiet = await createTradePro({ fullName: 'Bob Plumber', professionality: 'Plumber' });
    await directBooking(contractor, quiet);
    const { s } = socketFor(pro);
    await s.handlers.send_message({ ...key, text: 'one' });
    await s.handlers.send_message({ ...key, text: 'two' });

    const list = (await request(app).get('/api/chat/direct/partners').set(asContractor(contractor))).body.partners;
    expect(list.map((p) => [p.fullName, p.unread])).toEqual([['Ann Painter', 2], ['Bob Plumber', 0]]);

    const opened = await request(app).get(`/api/chat/${key.contractorId}/${key.tradeProId}/direct`).set(asContractor(contractor));
    expect(opened.body.chat).not.toHaveProperty('unreadContractor');
    expect(opened.body.chat).not.toHaveProperty('unreadTrade');
  });

  it('a trade pro gets their own list: the contractors, by company name, with the ids needed to open the chat', async () => {
    const { contractor, pro, key } = await pair();
    await socketFor(contractor).s.handlers.send_message({ ...key, text: 'Can you come at 8?' });

    const res = await request(app).get('/api/chat/direct/partners').set(asTrade(pro));
    expect(res.status).toBe(200);
    expect(res.body.partners).toHaveLength(1);
    expect(res.body.partners[0]).toMatchObject({
      partnerId: key.contractorId, contractorId: key.contractorId, tradeProId: key.tradeProId,
      fullName: 'Acme Builders', unread: 1,
      lastMessage: { text: 'Can you come at 8?', sender: 'contractor' },
    });
  });

  it('an old chat saved before the counters existed counts as read', async () => {
    const { contractor, pro } = await pair();
    await Chat.collection.insertOne({
      contractorId: contractor._id, tradeProId: pro._id, siteId: null, siteName: '', tradeName: '',
      messages: [{ sender: 'trade', text: 'old', timestamp: new Date() }], createdAt: new Date(), updatedAt: new Date(),
    });
    expect(await unreadOf(contractor, asContractor)).toEqual({ count: 0, chats: 0 });
    const list = (await request(app).get('/api/chat/direct/partners').set(asContractor(contractor))).body.partners;
    expect(list[0]).toMatchObject({ unread: 0, lastMessage: { text: 'old' } });
  });

  it('the unread count needs a login', async () => {
    expect((await request(app).get('/api/chat/direct/unread')).status).toBe(401);
  });
});

describe('D3 — a direct chat needs a Quick Search request or booking, not a project application', () => {
  const projectOnly = async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ professionality: 'Painter' });
    const site = await createSite(contractor);
    await Message.create({ site: site._id, contractor: contractor._id, tradePro: pro._id, type: 'application', status: 'pending', senderType: 'trade', tradeName: 'Painter' });
    return { contractor, pro, site, key: keyOf(contractor, pro) };
  };

  it('is refused for both people, on every way in', async () => {
    const { contractor, pro, key } = await projectOnly();

    expect((await request(app).get(`/api/chat/trade/direct/${contractor._id}`).set(asTrade(pro))).status).toBe(403);
    expect((await request(app).get(`/api/chat/${key.contractorId}/${key.tradeProId}/direct`).set(asContractor(contractor))).status).toBe(403);
    const upload = await request(app).post('/api/chat/upload').set(asTrade(pro))
      .field('contractorId', key.contractorId).field('tradeProId', key.tradeProId).field('siteId', 'direct')
      .attach('file', Buffer.from('%PDF-1.4 test'), { filename: 'plan.pdf', contentType: 'application/pdf' });
    expect(upload.status).toBe(403);

    const { s } = socketFor(pro);
    await s.handlers.join_chat(key);
    await s.handlers.send_message({ ...key, text: 'Hello directly' });
    expect([...s.rooms]).toEqual([]);
    expect(s.emitted.map((e) => e.ev)).toEqual(['chat_error', 'chat_error']);
    expect(await Chat.countDocuments()).toBe(0);
  });

  it('they are not in each other\'s Direct chats list, and their PROJECT chat still works', async () => {
    const { contractor, pro, site } = await projectOnly();

    expect((await request(app).get('/api/chat/direct/partners').set(asContractor(contractor))).body.partners).toEqual([]);
    expect((await request(app).get('/api/chat/direct/partners').set(asTrade(pro))).body.partners).toEqual([]);
    expect((await request(app).get(`/api/chat/trade/${site._id}`).set(asTrade(pro))).status).toBe(200);
  });

  it('a direct chat started before (without a request) is no longer listed or counted', async () => {
    const { contractor, pro } = await projectOnly();
    await Chat.create({ contractorId: contractor._id, tradeProId: pro._id, siteId: null, unreadContractor: 3, messages: [{ sender: 'trade', text: 'Hello directly' }] });

    expect((await request(app).get('/api/chat/direct/partners').set(asContractor(contractor))).body.partners).toEqual([]);
    expect(await unreadOf(contractor, asContractor)).toEqual({ count: 0, chats: 0 });
  });

  it('a Quick Search request (still waiting for an answer) is enough', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ professionality: 'Painter' });
    await directBooking(contractor, pro, { status: 'pending' });
    expect((await request(app).get(`/api/chat/trade/direct/${contractor._id}`).set(asTrade(pro))).status).toBe(200);
  });
});

describe('D6 — a long chat is sent a page at a time', () => {
  const open = (contractor, pro) => request(app).get(`/api/chat/${contractor._id}/${pro._id}/direct`).set(asContractor(contractor));
  const earlier = (contractor, pro, before, as = asContractor(contractor)) =>
    request(app).get(`/api/chat/${contractor._id}/${pro._id}/direct/earlier`).query({ before }).set(as);

  it('opening sends the newest 100 messages and says there are older ones', async () => {
    const { contractor, pro } = await pair();
    await longChat(contractor, pro, 250);

    const res = await open(contractor, pro);
    expect(res.status).toBe(200);
    expect(res.body.chat.messages).toHaveLength(100);
    expect(res.body.chat.messages[0].text).toBe('m151');
    expect(res.body.chat.messages[99].text).toBe('m250');
    expect(res.body.chat.hasMore).toBe(true);
  });

  it('a short chat is sent whole, with nothing more to load', async () => {
    const { contractor, pro } = await pair();
    await longChat(contractor, pro, 100);

    const res = await open(contractor, pro);
    expect(res.body.chat.messages.map((m) => m.text)).toEqual(Array.from({ length: 100 }, (_, i) => `m${i + 1}`));
    expect(res.body.chat.hasMore).toBe(false);
  });

  it('older messages come a page at a time, in order, down to the first', async () => {
    const { contractor, pro } = await pair();
    await longChat(contractor, pro, 250);
    const first = (await open(contractor, pro)).body.chat.messages;

    const page2 = await earlier(contractor, pro, first[0]._id);
    expect(page2.status).toBe(200);
    expect(page2.body.messages).toHaveLength(100);
    expect([page2.body.messages[0].text, page2.body.messages[99].text]).toEqual(['m51', 'm150']);
    expect(page2.body.hasMore).toBe(true);

    const page3 = await earlier(contractor, pro, page2.body.messages[0]._id);
    expect(page3.body.messages.map((m) => m.text)).toEqual(Array.from({ length: 50 }, (_, i) => `m${i + 1}`));
    expect(page3.body.hasMore).toBe(false);

    const none = await earlier(contractor, pro, page3.body.messages[0]._id);
    expect(none.body).toEqual({ messages: [], hasMore: false });
  });

  it('the trade pro can load older messages too; an outsider, a bad id and an unknown id cannot', async () => {
    const { contractor, pro } = await pair();
    await longChat(contractor, pro, 150);
    const first = (await open(contractor, pro)).body.chat.messages;

    const asPro = await earlier(contractor, pro, first[0]._id, asTrade(pro));
    expect(asPro.body.messages.map((m) => m.text)).toEqual(Array.from({ length: 50 }, (_, i) => `m${i + 1}`));

    const outsider = await createContractor();
    expect((await earlier(contractor, pro, first[0]._id, asContractor(outsider))).status).toBe(403);
    expect((await earlier(contractor, pro, 'not-an-id')).status).toBe(400);
    expect((await earlier(contractor, pro, undefined)).status).toBe(400);
    expect((await earlier(contractor, pro, '0123456789abcdef01234567')).body).toEqual({ messages: [], hasMore: false });
  });

  it('a message sent into a long chat is saved last and announced as itself', async () => {
    const { contractor, pro, key } = await pair();
    await longChat(contractor, pro, 120);
    const { s, out } = socketFor(pro);
    await s.handlers.send_message({ ...key, text: 'the newest one' });

    const sent = out.find((o) => o.ev === 'new_message');
    expect(sent.data).toMatchObject({ text: 'the newest one', sender: 'trade', ...key });
    expect(sent.rooms).toEqual([`chat:${key.contractorId}:${key.tradeProId}:direct`]);

    const chat = await Chat.findOne({ contractorId: contractor._id, siteId: null }).lean();
    expect(chat.messages).toHaveLength(121);
    expect(chat.messages[120].text).toBe('the newest one');
    expect(String(chat.messages[120]._id)).toBe(String(sent.data._id));
  });

  it('the partners list shows the last message of a long chat', async () => {
    const { contractor, pro } = await pair();
    await longChat(contractor, pro, 250);
    const list = (await request(app).get('/api/chat/direct/partners').set(asContractor(contractor))).body.partners;
    expect(list[0].lastMessage).toMatchObject({ text: 'm250', sender: 'trade' });
  });

  it('the first message of a brand-new chat still creates it, with both names', async () => {
    const { contractor, pro, key } = await pair();
    await socketFor(contractor).s.handlers.send_message({ ...key, text: 'First!' });
    const chat = await Chat.findOne({ contractorId: contractor._id, siteId: null }).lean();
    expect(chat).toMatchObject({ siteName: 'Acme Builders', tradeName: 'Ann Painter', unreadTrade: 1, unreadContractor: 0 });
    expect(chat.messages.map((m) => m.text)).toEqual(['First!']);
  });
});

describe('D7 — the caption of a file follows the 4000-character limit', () => {
  it('a 50,000-character caption is cut to 4000, like a typed message', async () => {
    const { contractor, key } = await pair();
    const res = await request(app).post('/api/chat/upload').set(asContractor(contractor))
      .field('contractorId', key.contractorId).field('tradeProId', key.tradeProId).field('siteId', 'direct')
      .field('text', `  ${'x'.repeat(50_000)}  `)
      .attach('file', Buffer.from('%PDF-1.4 test'), { filename: 'plan.pdf', contentType: 'application/pdf' });

    expect(res.status).toBe(200);
    expect(res.body.message.text).toHaveLength(4000);
    const chat = await Chat.findOne({ contractorId: contractor._id, siteId: null }).lean();
    expect(chat.messages[0].text).toHaveLength(4000);
    expect(chat.messages[0].fileName).toBe('plan.pdf');
  });

  it('a normal caption is kept as typed (trimmed), and no caption is an empty text', async () => {
    const { contractor, key } = await pair();
    const send = (text) => {
      const r = request(app).post('/api/chat/upload').set(asContractor(contractor))
        .field('contractorId', key.contractorId).field('tradeProId', key.tradeProId).field('siteId', 'direct');
      if (text !== undefined) r.field('text', text);
      return r.attach('file', Buffer.from('%PDF-1.4 test'), { filename: 'plan.pdf', contentType: 'application/pdf' });
    };
    expect((await send('  The plan for Friday  ')).body.message.text).toBe('The plan for Friday');
    expect((await send(undefined)).body.message.text).toBe('');
  });
});

describe('D10 — a chat closed while it is still being joined is not joined', () => {
  it('open and close at once → the socket is NOT left in the room', async () => {
    const { pro, key } = await pair();
    const { s } = socketFor(pro);

    const joining = s.handlers.join_chat(key);     // the access check is still running …
    const leaving = s.handlers.leave_chat(key);    // … when the chat is closed
    await Promise.all([joining, leaving]);

    expect([...s.rooms]).toEqual([]);
    expect(s.emitted).toEqual([]);
  });

  it('open, close, open again at once → joined once, and still in the room', async () => {
    const { contractor, pro, key } = await pair();
    const { s } = socketFor(pro);

    await Promise.all([s.handlers.join_chat(key), s.handlers.leave_chat(key), s.handlers.join_chat(key)]);
    expect([...s.rooms]).toEqual([`chat:${contractor._id}:${pro._id}:direct`]);
  });

  it('closing one chat does not cancel the join of another', async () => {
    const { contractor, pro, key } = await pair();
    const other = await createContractor();
    await directBooking(other, pro);
    const { s } = socketFor(pro);

    await Promise.all([s.handlers.join_chat(key), s.handlers.leave_chat(keyOf(other, pro))]);
    expect([...s.rooms]).toEqual([`chat:${contractor._id}:${pro._id}:direct`]);
  });

  it('a normal open, then a normal close, still work', async () => {
    const { contractor, pro, key } = await pair();
    const { s } = socketFor(pro);

    await s.handlers.join_chat(key);
    expect([...s.rooms]).toEqual([`chat:${contractor._id}:${pro._id}:direct`]);
    await s.handlers.leave_chat(key);
    expect([...s.rooms]).toEqual([]);
    await s.handlers.join_chat(key);                // and it can be opened again afterwards
    expect([...s.rooms]).toEqual([`chat:${contractor._id}:${pro._id}:direct`]);
  });
});
