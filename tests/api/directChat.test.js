import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Chat from '../../models/Chat.js';
import Message from '../../models/Message.js';
import { registerChatSocket } from '../../utils/chatSocket.js';
import { createContractor, createTradePro, createSite, asContractor, asTrade } from '../helpers/factories.js';

// Direct (no-project) chats for quick-search bookings, and access rules for all chats.

const directBooking = (contractor, pro) => Message.create({
  tradePro: pro._id, contractor: contractor._id, site: null, type: 'availability', status: 'approved',
  senderType: 'contractor', tradeName: 'Painter', requestedDate: '2099-12-04',
});

describe('Direct chat — REST', () => {
  it('contractor and trade pro reach the SAME direct chat once they have a booking', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro();
    await directBooking(contractor, pro);

    const c = await request(app).get(`/api/chat/${contractor._id}/${pro._id}/direct`).set(asContractor(contractor));
    const t = await request(app).get(`/api/chat/trade/direct/${contractor._id}`).set(asTrade(pro));
    expect(c.status).toBe(200);
    expect(t.status).toBe(200);
    expect(String(c.body.chat._id)).toBe(String(t.body.chat._id));
    expect(c.body.chat.siteId).toBeNull();
    expect(await Chat.countDocuments()).toBe(1);
  });

  it('is refused between people with no booking or request', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro();
    const res = await request(app).get(`/api/chat/${contractor._id}/${pro._id}/direct`).set(asContractor(contractor));
    expect(res.status).toBe(403);
    expect(await Chat.countDocuments()).toBe(0);
  });

  it('nobody can open someone else\'s chat', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro();
    await directBooking(contractor, pro);
    const intruder = await createContractor();
    const res = await request(app).get(`/api/chat/${contractor._id}/${pro._id}/direct`).set(asContractor(intruder));
    expect(res.status).toBe(403);
  });

  it('project chats still work, and only on the contractor\'s own project', async () => {
    const contractor = await createContractor();
    const other = await createContractor();
    const pro = await createTradePro();
    const site = await createSite(contractor);
    const otherSite = await createSite(other);

    // The trade pro has something to do with the project (they applied) —
    // without that the chat is refused, see chatProjectLink.test.js
    await Message.create({ site: site._id, contractor: contractor._id, tradePro: pro._id, type: 'application', status: 'pending', senderType: 'trade', tradeName: 'Painter' });
    expect((await request(app).get(`/api/chat/trade/${site._id}`).set(asTrade(pro))).status).toBe(200);
    expect((await request(app).get(`/api/chat/${contractor._id}/${pro._id}/${otherSite._id}`).set(asContractor(contractor))).status).toBe(403);
  });

  it('lists the contractor\'s direct-chat partners, newest first, with the last message', async () => {
    const contractor = await createContractor();
    const a = await createTradePro({ fullName: 'Ann Painter', professionality: 'Painter' });
    const b = await createTradePro({ fullName: 'Bob Plumber', professionality: 'Plumber' });
    await directBooking(contractor, a);
    await directBooking(contractor, b);
    await Chat.create({ contractorId: contractor._id, tradeProId: a._id, siteId: null, messages: [{ sender: 'trade', text: 'On my way', timestamp: new Date(Date.now() + 60_000) }] });

    const res = await request(app).get('/api/chat/direct/partners').set(asContractor(contractor));
    expect(res.status).toBe(200);
    expect(res.body.partners.map((p) => p.fullName)).toEqual(['Ann Painter', 'Bob Plumber']);
    expect(res.body.partners[0]).toMatchObject({ trade: 'Painter', lastMessage: { text: 'On my way', sender: 'trade' } });
  });

  // It used to be for contractors only (403 for a trade pro), so a trade pro
  // had no list of their direct chats at all — see directChatFixesD1toD10.test.js
  it('a trade pro has a partners list too — the contractors who asked or booked them', async () => {
    const contractor = await createContractor({ companyName: 'Acme Builders' });
    const pro = await createTradePro();
    await directBooking(contractor, pro);
    const res = await request(app).get('/api/chat/direct/partners').set(asTrade(pro));
    expect(res.status).toBe(200);
    expect(res.body.partners.map((p) => p.fullName)).toEqual(['Acme Builders']);
  });
});

describe('Chat — socket handlers are access-checked', () => {
  const fakeSocket = (user) => {
    const handlers = {}; const emitted = []; const joined = [];
    return {
      userId: String(user._id), userType: (user.trades?.length || user.professionality) ? 'trade' : 'contractor',
      on: (ev, fn) => { handlers[ev] = fn; },
      emit: (ev, data) => emitted.push({ ev, data }),
      join: (room) => joined.push(room),
      handlers, emitted, joined,
    };
  };
  const fakeIO = () => { const out = []; const target = { to: () => target, emit: (ev, data) => out.push({ ev, data }) }; return { io: { to: () => target }, out }; };

  it('a party joins and sends; the message is saved in the direct chat', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ professionality: 'Painter' });
    await directBooking(contractor, pro);
    const { io, out } = fakeIO();
    const s = fakeSocket(pro);
    registerChatSocket(io, s);

    const key = { contractorId: String(contractor._id), tradeProId: String(pro._id), siteId: 'direct' };
    await s.handlers.join_chat(key);
    expect(s.joined).toEqual([`chat:${contractor._id}:${pro._id}:direct`]);

    await s.handlers.send_message({ ...key, text: 'Hello from the trade pro' });
    const chat = await Chat.findOne({ contractorId: contractor._id, tradeProId: pro._id, siteId: null }).lean();
    expect(chat.messages.map((m) => m.text)).toEqual(['Hello from the trade pro']);
    expect(out.map((o) => o.ev)).toEqual(expect.arrayContaining(['new_message', 'chat:changed']));
  });

  it('an outsider can neither join nor post into someone else\'s chat', async () => {
    const contractor = await createContractor();
    const pro = await createTradePro({ professionality: 'Painter' });
    await directBooking(contractor, pro);
    const outsider = await createTradePro({ professionality: 'Roofer' });
    const { io } = fakeIO();
    const s = fakeSocket(outsider);
    registerChatSocket(io, s);

    const key = { contractorId: String(contractor._id), tradeProId: String(pro._id), siteId: 'direct' };
    await s.handlers.join_chat(key);
    await s.handlers.send_message({ ...key, text: 'spam' });
    expect(s.joined).toEqual([]);
    expect(s.emitted.every((e) => e.ev === 'chat_error')).toBe(true);
    expect(await Chat.countDocuments()).toBe(0);
  });
});

describe('Direct chat — stored name', () => {
  it('stores the contractor\'s name as siteName (a direct chat has no project)', async () => {
    const contractor = await createContractor({ companyName: 'Ido solutions' });
    const pro = await createTradePro();
    await directBooking(contractor, pro);

    await request(app).get(`/api/chat/trade/direct/${contractor._id}`).set(asTrade(pro)).expect(200);
    expect((await Chat.findOne({ siteId: null }).lean()).siteName).toBe('Ido solutions');
  });

  it('fills in the name on a direct chat saved before, without one', async () => {
    const contractor = await createContractor({ companyName: 'Ido solutions' });
    const pro = await createTradePro();
    await directBooking(contractor, pro);
    await Chat.create({ contractorId: contractor._id, tradeProId: pro._id, siteId: null, siteName: '', messages: [] });

    const res = await request(app).get(`/api/chat/${contractor._id}/${pro._id}/direct`).set(asContractor(contractor));
    expect(res.body.chat.siteName).toBe('Ido solutions');
    expect((await Chat.findOne({ siteId: null }).lean()).siteName).toBe('Ido solutions');
  });

  it('a project chat still stores the project name', async () => {
    const contractor = await createContractor({ companyName: 'Ido solutions' });
    const pro = await createTradePro();
    const site = await createSite(contractor, { name: 'Church' });
    await Message.create({ tradePro: pro._id, contractor: contractor._id, site: site._id, type: 'approval', status: 'approved', senderType: 'contractor', tradeName: 'Painter' });
    await request(app).get(`/api/chat/${contractor._id}/${pro._id}/${site._id}`).set(asContractor(contractor)).expect(200);
    expect((await Chat.findOne({ siteId: site._id }).lean()).siteName).toBe('Church');
  });
});
