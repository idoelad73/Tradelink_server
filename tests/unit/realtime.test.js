import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import mongoose from 'mongoose';
import Message from '../../models/Message.js';
import { setIO, roomFor } from '../../utils/realtime.js';

// A change to a booking/deposit/payment Message pings both people it belongs to
// ('messages:changed' to trade:<id> and contractor:<id>), so their open pages
// refresh — not only on the next login.

let sent;
const fakeIO = { to: (room) => ({ emit: (event, payload) => sent.push({ room, event, payload }) }) };
const settle = () => new Promise((r) => setTimeout(r, 350));   // notices are coalesced for 250 ms
const rooms = () => [...new Set(sent.map((s) => s.room))].sort();

const trade      = new mongoose.Types.ObjectId();
const contractor = new mongoose.Types.ObjectId();
const other      = new mongoose.Types.ObjectId();
const base = { tradePro: trade, contractor, type: 'availability', status: 'pending', senderType: 'contractor', requestedDate: '2099-01-01' };

beforeEach(() => { sent = []; setIO(fakeIO); });
afterEach(() => setIO(null));

describe('live message notices', () => {
  it('a NEW message notifies the trade pro and the contractor', async () => {
    await Message.create(base);
    await settle();
    expect(rooms()).toEqual([roomFor('contractor', contractor), roomFor('trade', trade)].sort());
    expect(sent.every((s) => s.event === 'messages:changed')).toBe(true);
  });

  it('a status change (findByIdAndUpdate) notifies both', async () => {
    const m = await Message.create(base);
    await settle(); sent = [];
    await Message.findByIdAndUpdate(m._id, { status: 'approved' });
    await settle();
    expect(rooms()).toEqual([roomFor('contractor', contractor), roomFor('trade', trade)].sort());
  });

  it('bulk updates notify everyone they touched — and nobody else', async () => {
    await Message.create(base);
    await Message.create({ ...base, tradePro: other, contractor });
    await settle(); sent = [];
    await Message.updateMany({ tradePro: trade }, { status: 'approved' });
    await settle();
    expect(rooms()).toEqual([roomFor('contractor', contractor), roomFor('trade', trade)].sort());
  });

  it('a burst of changes for one person arrives as ONE notice', async () => {
    const m = await Message.create(base);
    await Message.findByIdAndUpdate(m._id, { status: 'approved' });
    await Message.findByIdAndUpdate(m._id, { min_deposit: 50 });
    await settle();
    expect(sent.filter((s) => s.room === roomFor('trade', trade))).toHaveLength(1);
  });

  it('does nothing when no socket server is running', async () => {
    setIO(null);
    await Message.create(base);
    await settle();
    expect(sent).toEqual([]);
  });
});
