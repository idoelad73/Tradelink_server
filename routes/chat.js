import { Router } from 'express';
import { protect } from '../middleware/auth.js';
import { documentUpload, handleUploadError } from '../middleware/upload.js';
import {
  getOrCreateChat, getEarlierMessages, getTradeChat, getTradeDirectChat,
  getDirectChatPartners, getDirectChatUnread, uploadChatFile,
} from '../controllers/chatController.js';

const router = Router();

router.use(protect);

router.post('/upload',                           documentUpload.single('file'), handleUploadError, uploadChatFile);
router.get('/direct/partners',                   getDirectChatPartners);   // both sides: no-project chat list
router.get('/direct/unread',                     getDirectChatUnread);     // both sides: unread count for the 💬 badge
router.get('/trade/direct/:contractorId',        getTradeDirectChat);      // trade: no-project chat
router.get('/trade/:siteId',                     getTradeChat);
router.get('/:contractorId/:tradeProId/:siteId/earlier', getEarlierMessages);   // older messages, a page at a time
router.get('/:contractorId/:tradeProId/:siteId', getOrCreateChat);

export default router;
