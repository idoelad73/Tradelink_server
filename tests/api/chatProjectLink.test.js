import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../../app.js';
import Chat from '../../models/Chat.js';
import Message from '../../models/Message.js';
import TradePro from '../../models/TradePro.js';
import { registerChatSocket } from '../../utils/chatSocket.js';
import {
  createContractor, createTradePro, createSite, createWorkHoursOrder, asContractor, asTrade,
} from '../helpers/factories.js';

/**
 * N16 — a project chat is for trade pros who have something to do with the project.
 *
 * The server only checked that the project belonged to the contractor. Project
 * ids are listed by the job search, so ANY trade pro could open a chat about any
 * project — the answer carried the project's real name (private until the
 * contractor confirms the pro) — and write into it.
 */

const SECRET = 'Riverside Penthouse — Unit 12B';
const setup = async () => {
  const contractor = await createContractor();
  const pro  = await createTradePro({ professionality: 'Painter' });
  const site = await createSite(contractor, { name: SECRET, address: '3 Main St', city: 'Brooklyn', zip: '11201' });
  return { contractor, pro, site };
};
const tradeChat = (pro, site) => request(app).get(`/api/chat/trade/${site._id}`).set(asTrade(pro));
const message = (contractor, pro, site, extra) => Message.create({
  site: site._id, contractor: contractor._id, tradePro: pro._id, tradeName: 'Painter',
  type: 'application', status: 'pending', senderType: 'trade', ...extra,
});

const fakeSocket = (user) => {
  const handlers = {}, emitted = [], joined = [];
  return {
    userId: String(user._id), userType: 'trade',
    on: (ev, fn) => { handlers[ev] = fn; },
    emit: (ev, data) => emitted.push({ ev, data }),
    join: (room) => joined.push(room),
    handlers, emitted, joined,
  };
};
const fakeIO = () => { const target = { to: () => target, emit: () => {} }; return { to: () => target }; };

describe('N16 — project chat needs a link between the trade pro and the project', () => {
  it('a trade pro with no connection to the project is refused, and learns nothing about it', async () => {
    const { pro, site } = await setup();

    const res = await tradeChat(pro, site);

    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain('Riverside');
    expect(await Chat.countDocuments()).toBe(0);
  });

  it('…and cannot join or write through the socket either', async () => {
    const { contractor, pro, site } = await setup();
    const s = fakeSocket(pro);
    registerChatSocket(fakeIO(), s);
    const key = { contractorId: String(contractor._id), tradeProId: String(pro._id), siteId: String(site._id) };

    await s.handlers.join_chat(key);
    await s.handlers.send_message({ ...key, text: 'hello, is this job still open?' });

    expect(s.joined).toEqual([]);
    expect(s.emitted.map((e) => e.ev)).toEqual(['chat_error', 'chat_error']);
    expect(await Chat.countDocuments()).toBe(0);
  });

  it('…nor upload a file into it', async () => {
    const { contractor, pro, site } = await setup();
    const res = await request(app).post('/api/chat/upload').set(asTrade(pro))
      .field('contractorId', String(contractor._id)).field('tradeProId', String(pro._id)).field('siteId', String(site._id))
      .attach('file', Buffer.from('%PDF-1.4'), 'note.pdf');
    expect(res.status).toBe(403);
    expect(await Chat.countDocuments()).toBe(0);
  });

  it('a pro who applied may chat — but sees "City · ZIP", not the project name, until confirmed', async () => {
    const { contractor, pro, site } = await setup();
    await message(contractor, pro, site);

    const res = await tradeChat(pro, site);

    expect(res.status).toBe(200);
    expect(res.body.chat.siteName).toBe('Brooklyn · 11201');
    expect(JSON.stringify(res.body)).not.toContain('Riverside');
  });

  it('once the contractor accepted the application the real name is shown', async () => {
    const { contractor, pro, site } = await setup();
    await message(contractor, pro, site, { status: 'accepted' });

    const res = await tradeChat(pro, site);

    expect(res.status).toBe(200);
    expect(res.body.chat.siteName).toBe(SECRET);
  });

  it('a pro the contractor asked about availability may chat (name still hidden)', async () => {
    const { contractor, pro, site } = await setup();
    await message(contractor, pro, site, { type: 'availability', senderType: 'contractor' });

    const res = await tradeChat(pro, site);
    expect(res.status).toBe(200);
    expect(res.body.chat.siteName).toBe('Brooklyn · 11201');
  });

  it('a pro with a booking on the project, or a work order there, may chat', async () => {
    const { contractor, pro, site } = await setup();
    await TradePro.updateOne({ _id: pro._id }, { $push: { bookings: { siteId: site._id, dates: ['2099-01-05'], status: 'booked' } } });
    expect((await tradeChat(pro, site)).status).toBe(200);

    const other = await createTradePro({ professionality: 'Painter' });
    await createWorkHoursOrder({ contractor, tradePro: other, site });
    const res = await tradeChat(other, site);
    expect(res.status).toBe(200);
    expect(res.body.chat.siteName).toBe(SECRET);   // a work order = confirmed on the project
  });

  it('a pro the contractor wrote to first may answer', async () => {
    const { contractor, pro, site } = await setup();
    // the contractor opens the chat and writes
    expect((await request(app).get(`/api/chat/${contractor._id}/${pro._id}/${site._id}`).set(asContractor(contractor))).status).toBe(200);
    expect((await tradeChat(pro, site)).status).toBe(403);   // an empty chat is not an invitation
    await Chat.updateOne({ contractorId: contractor._id, tradeProId: pro._id, siteId: site._id },
      { $push: { messages: { sender: 'contractor', text: 'Are you free next week?', timestamp: new Date() } } });

    const res = await tradeChat(pro, site);
    expect(res.status).toBe(200);
    expect(res.body.chat.siteName).toBe('Brooklyn · 11201');
  });

  it('the contractor always sees the real name of their own project', async () => {
    const { contractor, pro, site } = await setup();
    const res = await request(app).get(`/api/chat/${contractor._id}/${pro._id}/${site._id}`).set(asContractor(contractor));
    expect(res.status).toBe(200);
    expect(res.body.chat.siteName).toBe(SECRET);
  });
});
