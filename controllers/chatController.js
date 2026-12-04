import Chat from '../models/Chat.js';
import TradePro from '../models/TradePro.js';
import Site from '../models/Site.js';
import Message from '../models/Message.js';
import { uploadChatFile as cloudinaryUploadChatFile } from '../utils/cloudinary.js';
import { parseChatKey, checkChatAccess, chatRoom, chatFilter, DIRECT } from '../utils/chatAccess.js';
import { roomFor } from '../utils/realtime.js';
import { chatRef } from '../utils/chatSocket.js';
import path from 'path';

const callerOf = (req) => ({ userId: req.userId, userType: req.userType });

// The chat as the caller may see it. The stored chat carries the project's real
// name (for the contractor); a trade pro the contractor has not confirmed yet
// gets "City · ZIP" instead — the same rule as everywhere else.
const chatFor = (chat, access) =>
  (chat && access.site ? { ...chat, siteName: access.siteLabel ?? '' } : chat);

/** Returns the chat for this key, creating it (empty) the first time. */
async function findOrCreateChat(key, siteName = '') {
  let chat = await Chat.findOne(chatFilter(key)).lean();
  if (!chat) {
    const pro = await TradePro.findById(key.tradeProId).select('fullName').lean();
    try {
      chat = (await Chat.create({ ...chatFilter(key), siteName, tradeName: pro?.fullName ?? '', messages: [] })).toObject();
    } catch (err) {
      if (err?.code !== 11000) throw err;            // created at the same moment by the other side
      chat = await Chat.findOne(chatFilter(key)).lean();
    }
  }
  return chat;
}

// GET /api/chat/:contractorId/:tradeProId/:siteId
// siteId = a project id, or 'direct' for a quick-search booking with no project.
// Returns (or creates) the chat thread between this contractor and trade pro.
export async function getOrCreateChat(req, res, next) {
  try {
    const key    = parseChatKey(req.params);
    const access = await checkChatAccess(callerOf(req), key);
    if (!access.ok) return res.status(access.status).json({ message: access.message });

    const chat = await findOrCreateChat(key, access.site?.name ?? '');
    res.json({ chat: chatFor(chat, access) });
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

    const msgData = {
      sender,
      text:          String(req.body.text ?? '').trim(),
      fileUrl:       result.secure_url,
      filePublicId:  result.public_id,
      fileName:      req.file.originalname,
      fileType,
      timestamp:     new Date(),
    };

    await findOrCreateChat(key, access.site?.name ?? '');
    const chat  = await Chat.findOneAndUpdate(chatFilter(key), { $push: { messages: msgData } }, { new: true });
    const saved = chat.messages[chat.messages.length - 1];

    // Broadcast via socket.io (attached to app)
    const io = req.app.get('io');
    if (io) {
      io.to(chatRoom(key)).emit('new_message', {
        _id:       saved._id,
        sender:    saved.sender,
        text:      saved.text,
        fileUrl:   saved.fileUrl,
        fileName:  saved.fileName,
        fileType:  saved.fileType,
        timestamp: saved.timestamp,
        ...chatRef(key),   // which chat this is for — see utils/chatSocket.js
      });
      io.to(roomFor('contractor', key.contractorId)).to(roomFor('trade', key.tradeProId))
        .emit('chat:changed', { siteId: key.roomSite });
    }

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

    const chat = await findOrCreateChat(key, access.site?.name ?? '');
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

    const chat = await findOrCreateChat(key);
    res.json({ chat, contractorId: key.contractorId });
  } catch (err) {
    next(err);
  }
}

// GET /api/chat/direct/partners — contractor side: trade pros they booked or
// asked through the quick search (no project), newest activity first, with the
// last chat message if there is one.
export async function getDirectChatPartners(req, res, next) {
  try {
    if (req.userType !== 'contractor') return res.status(403).json({ message: 'Contractors only' });

    const [msgs, chats] = await Promise.all([
      Message.find({ contractor: req.userId, site: null }).select('tradePro tradeName requestedDate createdAt').sort({ createdAt: -1 }).lean(),
      Chat.find({ contractorId: req.userId, siteId: null }).select('tradeProId messages updatedAt').lean(),
    ]);

    const byPro = new Map();
    for (const m of msgs) {
      const id = String(m.tradePro);
      if (!byPro.has(id)) byPro.set(id, { tradeProId: id, lastActivity: m.createdAt, lastDate: m.requestedDate ?? null });
    }
    const chatByPro = new Map(chats.map((c) => [String(c.tradeProId), c]));
    for (const [id, c] of chatByPro) if (!byPro.has(id)) byPro.set(id, { tradeProId: id, lastActivity: c.updatedAt, lastDate: null });

    const pros = await TradePro.find({ _id: { $in: [...byPro.keys()] } }).select('fullName photo professionality').lean();
    const proById = new Map(pros.map((p) => [String(p._id), p]));

    const partners = [...byPro.values()]
      .filter((p) => proById.has(p.tradeProId))
      .map((p) => {
        const pro  = proById.get(p.tradeProId);
        const chat = chatByPro.get(p.tradeProId);
        const last = chat?.messages?.[chat.messages.length - 1] ?? null;
        const lastAt = last?.timestamp && new Date(last.timestamp) > new Date(p.lastActivity) ? last.timestamp : p.lastActivity;
        return {
          tradeProId: p.tradeProId,
          fullName:   pro.fullName,
          photo:      pro.photo ?? null,
          trade:      pro.professionality ?? null,
          lastDate:   p.lastDate,
          lastMessage: last ? { text: last.text || (last.fileName ? `📎 ${last.fileName}` : ''), sender: last.sender, at: last.timestamp } : null,
          lastAt,
        };
      })
      .sort((a, b) => new Date(b.lastAt) - new Date(a.lastAt));

    res.json({ partners });
  } catch (err) {
    next(err);
  }
}
