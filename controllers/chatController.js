import { tradesLabel } from '../utils/tradeList.js';
import mongoose from 'mongoose';
import Chat from '../models/Chat.js';
import TradePro from '../models/TradePro.js';
import Contractor from '../models/Contractor.js';
import Site from '../models/Site.js';
import Message from '../models/Message.js';
import { uploadChatFile as cloudinaryUploadChatFile } from '../utils/cloudinary.js';
import { parseChatKey, checkChatAccess, chatFilter, DIRECT, storedSiteName, directLinkFilter, isId } from '../utils/chatAccess.js';
import {
  CHAT_PAGE, cleanChatText, unreadField, appendChatMessage, markChatRead, announceMessage, announceRead,
} from '../utils/chatMessages.js';
import path from 'path';

const callerOf = (req) => ({ userId: req.userId, userType: req.userType });
const oid = (v) => new mongoose.Types.ObjectId(String(v));

// The chat as the caller may see it. The stored chat carries the project's real
// name (for the contractor); a trade pro the contractor has not confirmed yet
// gets "City · ZIP" instead — the same rule as everywhere else.
const chatFor = (chat, access) =>
  (chat && access.site ? { ...chat, siteName: access.siteLabel ?? '' } : chat);

// Only the newest messages are read from the database (one more than a page,
// to know whether older ones exist). Opening a chat used to read and send the
// whole conversation every time.
const NEWEST = { messages: { $slice: -(CHAT_PAGE + 1) } };

// → the chat with its newest page of messages and `hasMore` (older ones exist).
// The unread counters are for the server's own use — they are not sent out.
const newestPage = (chat) => {
  const { unreadContractor, unreadTrade, ...rest } = chat;   // eslint-disable-line no-unused-vars
  const all     = rest.messages ?? [];
  const hasMore = all.length > CHAT_PAGE;
  return { ...rest, messages: hasMore ? all.slice(-CHAT_PAGE) : all, hasMore };
};

/** Returns the chat for this key (newest page of messages), creating it (empty) the first time. */
async function findOrCreateChat(key, siteName = '') {
  let chat = await Chat.findOne(chatFilter(key), NEWEST).lean();
  // Direct chats made before they stored the contractor's name
  if (chat && !key.siteId && siteName && chat.siteName !== siteName) {
    await Chat.updateOne({ _id: chat._id }, { siteName }, { timestamps: false });
    chat = { ...chat, siteName };
  }
  if (!chat) {
    const pro = await TradePro.findById(key.tradeProId).select('fullName').lean();
    try {
      chat = (await Chat.create({ ...chatFilter(key), siteName, tradeName: pro?.fullName ?? '', messages: [] })).toObject();
    } catch (err) {
      if (err?.code !== 11000) throw err;            // created at the same moment by the other side
      chat = await Chat.findOne(chatFilter(key), NEWEST).lean();
    }
  }
  return newestPage(chat);
}

// Opening a chat = reading it: the caller's unread count for it goes to 0 and
// their badges / lists are told to refresh.
async function openChat(req, key, access) {
  const chat = await findOrCreateChat(key, await storedSiteName(key, access));
  if (await markChatRead(key, req.userType)) announceRead(req.app.get('io'), key, callerOf(req));
  return chat;
}

// GET /api/chat/:contractorId/:tradeProId/:siteId
// siteId = a project id, or 'direct' for a quick-search booking with no project.
// Returns (or creates) the chat thread between this contractor and trade pro,
// with its newest messages; `hasMore` says older ones can be asked for (below).
export async function getOrCreateChat(req, res, next) {
  try {
    const key    = parseChatKey(req.params);
    const access = await checkChatAccess(callerOf(req), key);
    if (!access.ok) return res.status(access.status).json({ message: access.message });

    const chat = await openChat(req, key, access);
    res.json({ chat: chatFor(chat, access) });
  } catch (err) {
    next(err);
  }
}

// GET /api/chat/:contractorId/:tradeProId/:siteId/earlier?before=<message id>
// The page of messages just before the given one → { messages, hasMore }
export async function getEarlierMessages(req, res, next) {
  try {
    const key    = parseChatKey(req.params);
    const access = await checkChatAccess(callerOf(req), key);
    if (!access.ok) return res.status(access.status).json({ message: access.message });
    if (!isId(req.query.before)) return res.status(400).json({ message: 'Invalid message id' });

    const [row] = await Chat.aggregate([
      { $match: {
        contractorId: oid(key.contractorId),
        tradeProId:   oid(key.tradeProId),
        siteId:       key.siteId ? oid(key.siteId) : null,
      } },
      { $project: { messages: 1, idx: { $indexOfArray: ['$messages._id', oid(req.query.before)] } } },
      { $project: {
        hasMore:  { $gt: ['$idx', CHAT_PAGE] },
        messages: { $cond: [
          { $lte: ['$idx', 0] },
          [],                                        // not found, or already the first message
          { $slice: ['$messages', { $max: [0, { $subtract: ['$idx', CHAT_PAGE] }] }, { $min: [CHAT_PAGE, '$idx'] }] },
        ] },
      } },
    ]);

    res.json({ messages: row?.messages ?? [], hasMore: !!row?.hasMore });
  } catch (err) {
    next(err);
  }
}

// POST /api/chat/upload  — upload a file to Cloudinary, save message, broadcast via socket
// Expects multipart form: file + { contractorId, tradeProId, siteId ('direct' allowed), text? }
export async function uploadChatFile(req, res, next) {
  try {
    if (!req.file) return res.status(400).json({ message: 'No file provided' });

    const key    = parseChatKey(req.body);
    const access = await checkChatAccess(callerOf(req), key);
    if (!access.ok) return res.status(access.status).json({ message: access.message });

    const sender = req.userType === 'trade' ? 'trade' : 'contractor';

    // Determine file type label
    const ext = path.extname(req.file.originalname).toLowerCase();
    let fileType = 'image';
    if (ext === '.pdf') fileType = 'pdf';
    else if (['.doc', '.docx'].includes(ext)) fileType = 'word';

    // Upload to Cloudinary — extension is embedded in public_id for raw files
    // so the resulting URL ends in .docx / .pdf and browsers download correctly
    const result = await cloudinaryUploadChatFile(req.file.buffer, req.file.originalname);

    const saved = await appendChatMessage(key, access, {
      sender,
      // The caption follows the same length limit as a typed message — it had none
      text:          cleanChatText(req.body.text),
      fileUrl:       result.secure_url,
      filePublicId:  result.public_id,
      fileName:      req.file.originalname,
      fileType,
      timestamp:     new Date(),
    });

    // Broadcast via socket.io (attached to app)
    announceMessage(req.app.get('io'), key, saved);

    res.json({ ok: true, message: saved });
  } catch (err) {
    next(err);
  }
}

// GET /api/chat/trade/:siteId  — trade pro side: looks up contractorId from the project
export async function getTradeChat(req, res, next) {
  try {
    const site = await Site.findById(req.params.siteId).select('contractor').lean();
    if (!site) return res.status(404).json({ message: 'Site not found' });

    const key    = parseChatKey({ contractorId: String(site.contractor), tradeProId: req.userId, siteId: req.params.siteId });
    const access = await checkChatAccess(callerOf(req), key);
    if (!access.ok) return res.status(access.status).json({ message: access.message });

    const chat = await openChat(req, key, access);
    res.json({ chat: chatFor(chat, access), contractorId: key.contractorId });
  } catch (err) {
    next(err);
  }
}

// GET /api/chat/trade/direct/:contractorId — trade pro side: the DIRECT chat
// (quick-search booking, no project) with this contractor
export async function getTradeDirectChat(req, res, next) {
  try {
    const key    = parseChatKey({ contractorId: req.params.contractorId, tradeProId: req.userId, siteId: DIRECT });
    const access = await checkChatAccess(callerOf(req), key);
    if (!access.ok) return res.status(access.status).json({ message: access.message });

    const chat = await openChat(req, key, access);
    res.json({ chat, contractorId: key.contractorId });
  } catch (err) {
    next(err);
  }
}

// Direct chats seen from each side: which field is "me" and which is the other
// person, on a request/booking (Message) and on a chat (Chat).
const SIDES = {
  contractor: { mine: 'contractorId', other: 'tradeProId',   otherOnMessage: 'tradePro' },
  trade:      { mine: 'tradeProId',   other: 'contractorId', otherOnMessage: 'contractor' },
};

// GET /api/chat/direct/partners — the people the caller has a direct
// (no-project) chat with: for a contractor the trade pros they asked or booked
// through the quick search, for a trade pro the contractors who asked or booked
// them. Newest activity first, with the last chat message and how many
// messages the caller has not read yet.
export async function getDirectChatPartners(req, res, next) {
  try {
    const side = SIDES[req.userType];
    if (!side) return res.status(403).json({ message: 'Not authorised' });

    const links = await Message.find(directLinkFilter({ [side.mine]: req.userId }))
      .select('tradePro contractor requestedDate createdAt').sort({ createdAt: -1 }).lean();

    const byPartner = new Map();                      // newest request / booking per person
    for (const m of links) {
      const id = m[side.otherOnMessage] ? String(m[side.otherOnMessage]) : null;
      if (id && !byPartner.has(id)) byPartner.set(id, { partnerId: id, lastActivity: m.createdAt, lastDate: m.requestedDate || null });
    }
    const ids = [...byPartner.keys()];

    const [chats, people] = await Promise.all([
      // Only the LAST message of each chat is read — this used to read every
      // whole conversation just to show one line
      Chat.find({ [side.mine]: req.userId, siteId: null, [side.other]: { $in: ids } })
        .select({ contractorId: 1, tradeProId: 1, unreadContractor: 1, unreadTrade: 1, messages: { $slice: -1 } }).lean(),
      req.userType === 'contractor'
        ? TradePro.find({ _id: { $in: ids } }).select('fullName photo professionality trades hourlyRate').lean()
        : Contractor.find({ _id: { $in: ids } }).select('companyName').lean(),
    ]);
    const chatByPartner = new Map(chats.map((c) => [String(c[side.other]), c]));
    const personById    = new Map(people.map((p) => [String(p._id), p]));
    const mineUnread    = unreadField(req.userType);

    const partners = [...byPartner.values()]
      .filter((p) => personById.has(p.partnerId))
      .map((p) => {
        const person = personById.get(p.partnerId);
        const chat   = chatByPartner.get(p.partnerId);
        const last   = chat?.messages?.[chat.messages.length - 1] ?? null;
        const lastAt = last?.timestamp && new Date(last.timestamp) > new Date(p.lastActivity) ? last.timestamp : p.lastActivity;
        return {
          partnerId:    p.partnerId,
          contractorId: req.userType === 'contractor' ? String(req.userId) : p.partnerId,
          tradeProId:   req.userType === 'contractor' ? p.partnerId : String(req.userId),
          fullName:     req.userType === 'contractor' ? person.fullName : person.companyName,
          photo:        person.photo ?? null,
          trade:        tradesLabel(person) || null,
          lastDate:     p.lastDate,
          lastMessage:  last ? { text: last.text || (last.fileName ? `📎 ${last.fileName}` : ''), sender: last.sender, at: last.timestamp } : null,
          lastAt,
          unread:       chat?.[mineUnread] ?? 0,
        };
      })
      .sort((a, b) => new Date(b.lastAt) - new Date(a.lastAt));

    res.json({ partners });
  } catch (err) {
    next(err);
  }
}

// GET /api/chat/direct/unread — how many direct-chat messages the caller has
// not read yet (for the 💬 badge) → { count, chats }
export async function getDirectChatUnread(req, res, next) {
  try {
    const side = SIDES[req.userType];
    if (!side) return res.status(403).json({ message: 'Not authorised' });

    const ids   = await Message.distinct(side.otherOnMessage, directLinkFilter({ [side.mine]: req.userId }));
    const field = unreadField(req.userType);
    const chats = await Chat.find({ [side.mine]: req.userId, siteId: null, [side.other]: { $in: ids }, [field]: { $gt: 0 } })
      .select(field).lean();

    res.json({ count: chats.reduce((sum, c) => sum + (c[field] ?? 0), 0), chats: chats.length });
  } catch (err) {
    next(err);
  }
}
