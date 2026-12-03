import { Router } from 'express';
import { protect } from '../middleware/auth.js';
import { documentUpload, handleUploadError } from '../middleware/upload.js';
import { getOrCreateChat, getTradeChat, getTradeDirectChat, getDirectChatPartners, uploadChatFile } from '../controllers/chatController.js';

const router = Router();

router.use(protect);

router.post('/upload',                           documentUpload.single('file'), handleUploadError, uploadChatFile);
router.get('/direct/partners',                   getDirectChatPartners);   // contractor: no-project chat list
router.get('/trade/direct/:contractorId',        getTradeDirectChat);      // trade: no-project chat
router.get('/trade/:siteId',                     getTradeChat);
router.get('/:contractorId/:tradeProId/:siteId', getOrCreateChat);

export default router;
