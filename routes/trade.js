import { Router } from 'express';
import { protect, restrictTo } from '../middleware/auth.js';
import { photoUpload, handleUploadError } from '../middleware/upload.js';
import { getMe, updateMe, updateSchedule, updateLocation, approveBooking, getMessages, getScheduleBookings, approveMessage, findJobs, applyToJob, requestReschedule, removeBooking, getMyOrders, getMyReceipts, getReceiptFilters, getApprovedOrderDates, checkWorkLog, getDepositStatus, getDepositedRequests, submitWorkLog, getPaymentApprovedCount, getPaymentApproved, getPayoutBlocked, getGradableContractors, uploadContractorGradePhoto, submitContractorGrade, getContractorReviews, updateWorkingHours, addPortfolioPhoto, deletePortfolioPhoto } from '../controllers/tradeController.js';
import { getWallet, requestPayout, createVerificationLink } from '../controllers/tradeWalletController.js';
import { walletLimiter } from '../middleware/rateLimit.js';

const router = Router();

// Public — no auth (clicked from email link)
router.get('/approve-booking', approveBooking);

// All routes below require a valid JWT for a trade account
router.use(protect, restrictTo('trade'));

router.get('/me',          getMe);
router.get('/find-jobs',              findJobs);
router.post('/jobs/:siteId/apply',    applyToJob);
router.get('/messages',               getMessages);
router.get('/schedule-bookings',      getScheduleBookings);
router.patch('/messages/:id/approve', approveMessage);
router.patch('/me',        photoUpload.single('photo'), handleUploadError, updateMe);
router.patch('/schedule',   updateSchedule);
router.patch('/location',   updateLocation);
router.post('/reschedule',  requestReschedule);
router.delete('/bookings',  removeBooking);
// '/receipts/filters' is declared before '/receipts' so it isn't shadowed.
router.get('/receipts/filters', getReceiptFilters);
router.get('/receipts',         getMyReceipts);
router.get('/orders',           getMyOrders);
router.get('/approved-orders',  getApprovedOrderDates);
router.get('/work-log/check',   checkWorkLog);
router.get('/deposit-status',   getDepositStatus);
router.get('/deposited-requests', getDepositedRequests);
router.post('/work-log',      submitWorkLog);
router.get('/payment-approved/count', getPaymentApprovedCount);
router.get('/payout-blocked',         getPayoutBlocked);
router.get('/payment-approved',       getPaymentApproved);

// ── Working hours & portfolio photos ────────────────────────────────────────
router.patch('/working-hours',              updateWorkingHours);
router.post('/portfolio-photos',            photoUpload.single('photo'), handleUploadError, addPortfolioPhoto);
router.delete('/portfolio-photos/:index',   deletePortfolioPhoto);

// ── Contractor grading (by trade pros) ──────────────────────────────────────
import multer from 'multer';
const gradeUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: (_r, f, cb) => cb(null, f.mimetype.startsWith('image/')) });
router.get ('/contractor-grades/eligible',              getGradableContractors);
router.post('/contractor-grades/photo',                gradeUpload.single('photo'), uploadContractorGradePhoto);
router.post('/contractor-grades',                      submitContractorGrade);
router.get ('/contractor-grades/:contractorId/reviews', getContractorReviews);

// ── Wallet: earnings collect in the pro's Stripe account; manual payout to bank ─
router.get ('/wallet',         getWallet);
router.post('/wallet/payout',  walletLimiter, requestPayout);
// Identity details Stripe asks for — opens Stripe's own hosted page (password required)
router.post('/wallet/verify-link', walletLimiter, createVerificationLink);

export default router;
