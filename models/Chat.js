import mongoose from 'mongoose';
const { Schema } = mongoose;

const messageSchema = new Schema({
  sender:    { type: String, enum: ['contractor', 'trade'], required: true },
  text:      { type: String, default: '' },
  // Optional attachment uploaded to Cloudinary
  fileUrl:       { type: String, default: null },   // secure_url
  filePublicId:  { type: String, default: null },   // public_id for deletion
  fileName:      { type: String, default: null },   // original filename
  fileType:      { type: String, default: null },   // 'image' | 'pdf' | 'word'
  timestamp: { type: Date, default: Date.now },
});

const chatSchema = new Schema(
  {
    contractorId: { type: Schema.Types.ObjectId, ref: 'Contractor', required: true, index: true },
    tradeProId:   { type: Schema.Types.ObjectId, ref: 'TradePro',   required: true, index: true },
    // null = DIRECT chat (quick-search booking, no project) — one per contractor + trade pro
    siteId:       { type: Schema.Types.ObjectId, ref: 'Site',       default: null, index: true },
    siteName:     { type: String, default: '' },
    tradeName:    { type: String, default: '' },  // trade pro's full name
    messages:     [messageSchema],
    // Messages each side has not seen yet (see utils/chatMessages.js):
    // sent by the trade pro and not yet seen by the contractor, and the reverse.
    unreadContractor: { type: Number, default: 0 },
    unreadTrade:      { type: Number, default: 0 },
  },
  { timestamps: true }
);

// Unique chat per contractor+tradePro+site
chatSchema.index({ contractorId: 1, tradeProId: 1, siteId: 1 }, { unique: true });

const Chat = mongoose.model('Chat', chatSchema);
export default Chat;
