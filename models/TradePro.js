import mongoose from 'mongoose';
import bcrypt from 'bcrypt';
import { wholeDollars } from '../utils/hourlyRate.js';

const { Schema } = mongoose;

// The hourly rate is an Int32 (whole dollars). Accounts saved before that can
// still hold a rate with cents (45.5). Mongoose's own Int32 refuses such a
// value: the account would load with NO rate and every save of it would fail
// — approving a job, a booking, a profile edit. Read it as the nearest dollar
// instead (scripts/migrateHourlyRateInt32.js rewrites the stored values the
// same way). New rates are checked before they get here: acceptableHourlyRate.
const strictInt32 = Schema.Types.Int32.cast();
Schema.Types.Int32.cast((value) => strictInt32(wholeDollars(value)));

// Optional work type a trade pro picks at registration or in their profile
export const EMPLOYMENT_TYPES = ['self_employed', 'subcontractor'];

const tradeProSchema = new Schema(
  {
    fullName:        { type: String, required: true, trim: true },
    email:           { type: String, required: true, unique: true, lowercase: true, trim: true },
    password:        { type: String, required: true, select: false },
    phone:           { type: String, required: true },
    address:         { type: String, default: '' },   // street — optional; ZIP is required at registration
    // Optional structured address parts (the street line stays in `address`)
    city:            { type: String, trim: true, default: '' },
    state:           { type: String, trim: true, default: '' },
    zip:             { type: String, trim: true, default: '' },
    // The trades this pro offers, each with its own rate ($/hr, whole dollars).
    // The first is the main trade. Read it through utils/tradeList.js.
    trades: {
      type: [new Schema({
        name:       { type: String, required: true, trim: true },
        hourlyRate: { type: Schema.Types.Int32, required: true },
      }, { _id: false })],
      default: undefined,
    },
    // OLD single trade + rate — replaced by `trades`. Kept only so accounts not
    // migrated yet still load (scripts/migrateTradeList.js moves and removes them).
    professionality: { type: String },
    // How the pro works — optional, chosen at registration
    employmentType:  { type: String, enum: [...EMPLOYMENT_TYPES, null], default: null },

    // OLD — see `trades` above.
    hourlyRate:   { type: Schema.Types.Int32 },

    photo:        { type: String, default: null }, // Cloudinary URL
    licenseDoc:   { type: String, default: null }, // Cloudinary URL
    insuranceDoc: { type: String, default: null }, // Cloudinary URL
    cv:           { type: String, default: null }, // Cloudinary URL

    locationConsent: { type: Boolean, default: false },
    // Browser GPS, when sharing is on — informational only. Search uses `location`,
    // which is always the geocoded registered address.
    lastSeenLocation: {
      lat: { type: Number, default: null },
      lng: { type: Number, default: null },
      at:  { type: Date,   default: null },
    },
    location: {
      type:        { type: String, enum: ['Point'], default: 'Point' },
      // Use 0.0 literals so MongoDB stores Double (float64), not Int32
      coordinates: { type: [Number], default: [0.0, 0.0] },
    },

    // ── Availability schedule ─────────────────────────────────
    // Personal off days — "YYYY-MM-DD" strings (vacation, sickness, etc.)
    busyDays: [{ type: String }],

    // Job bookings — 'order' when applied, 'booked' after contractor approves
    bookings: [{
      siteId:       { type: Schema.Types.ObjectId, ref: 'Site',       default: null },
      contractorId: { type: Schema.Types.ObjectId, ref: 'Contractor', default: null }, // set for direct-search bookings (no site)
      siteName:     { type: String, default: '' },
      siteAddress:  { type: String, default: '' },
      // Which of the pro's trades this booking is for. A pro with several trades
      // can be booked for different trades on the same day / project.
      tradeName:    { type: String, default: null },
      booking_date: { type: String, default: null }, // primary date YYYY-MM-DD — used for availability search
      dates:        [{ type: String }],              // YYYY-MM-DD for every working day in range
      status:       { type: String, enum: ['order', 'booked'], default: 'booked' },
      totalHours:   { type: Number, default: null },
      workers_no:   { type: Number, default: null },
    }],

    // ── Portfolio photos (up to 5 Cloudinary URLs) ───────────────────────────────
    portfolioPhotos: [{ type: String }],

    // ── Weekly working hours ──────────────────────────────────────────────────────
    workingHours: {
      monday:    { active: { type: Boolean, default: false }, start: { type: String, default: '08:00' }, end: { type: String, default: '17:00' } },
      tuesday:   { active: { type: Boolean, default: false }, start: { type: String, default: '08:00' }, end: { type: String, default: '17:00' } },
      wednesday: { active: { type: Boolean, default: false }, start: { type: String, default: '08:00' }, end: { type: String, default: '17:00' } },
      thursday:  { active: { type: Boolean, default: false }, start: { type: String, default: '08:00' }, end: { type: String, default: '17:00' } },
      friday:    { active: { type: Boolean, default: false }, start: { type: String, default: '08:00' }, end: { type: String, default: '17:00' } },
      saturday:  { active: { type: Boolean, default: false }, start: { type: String, default: '08:00' }, end: { type: String, default: '17:00' } },
      sunday:    { active: { type: Boolean, default: false }, start: { type: String, default: '08:00' }, end: { type: String, default: '17:00' } },
    },

    // ── Trade grades — denormalized averages updated on every new grade ──────────
    avgGrade:   { type: Number, default: null },  // 1.0 – 5.0, null = no grades yet
    gradeCount: { type: Number, default: 0    },  // total number of grades received

    // ── Stripe Connect — store only Stripe IDs, never card data ─
    stripeAccountId: { type: String,  default: null  }, // Stripe wallet (Custom connected account)
    stripeOnboarded: { type: Boolean, default: false }, // true once a payout bank is attached
    // Wallet money (cents) the pro was last told is ready to pay out - see utils/walletReady.js
    walletNotifiedCents: { type: Number, default: 0 },

    // ── Session tracking ─────────────────────────────────────
    isLoggedIn:           { type: Boolean, default: false },
    lastLogin:            { type: Date,    default: null  },
    loginCount:           { type: Number,  default: 0     },
    availabilityMessages: { type: Number,  default: 0     },

    // ── Terms of Use acceptance (captured at registration) ──
    termsAcceptedAt: { type: Date,   default: null },
    termsVersion:    { type: String, default: null },

    // ── Password reset ────────────────────────────────────
    passwordResetTokenHash: { type: String, default: null, select: false },
    passwordResetExpiresAt: { type: Date,   default: null },

    // ── Refresh token ────────────────────────────────────────
    // Only the SHA-256 hash of the current refresh token is stored (never the
    // raw value). Nulling it revokes the session (logout). One hash = one active
    // session per account; a new login/refresh rotates it and invalidates the old.
    refreshTokenHash:      { type: String, default: null, select: false },
    refreshTokenExpiresAt: { type: Date,   default: null },
  },
  { timestamps: true }
);

tradeProSchema.index({ location: '2dsphere' });
tradeProSchema.index({ 'trades.name': 1 });

tradeProSchema.pre('save', async function (next) {
  if (!this.isModified('password')) return next();
  this.password = await bcrypt.hash(this.password, 12);
  next();
});

// ── Auto-fix coordinate BSON types to Double after every save ─────────────────
// Mongoose schema casting calls .valueOf() on BSON Double objects, stripping the
// type hint and letting the driver store whole numbers as Int32.
// This post-save hook writes coordinates back via the raw collection API so they
// are always stored as Float64 (Double) — required for 2dsphere geo-queries.
//
// [0, 0] special case: MongoDB's numeric-equality no-op check treats Int32(0)
// and Double(0.0) as the same value. We use a two-step sentinel write to force
// the BSON type change.
tradeProSchema.post('save', async function () {
  try {
    const { Double } = mongoose.mongo;
    const col = this.constructor.collection;
    const [lng, lat] = this.location?.coordinates ?? [0, 0];

    if (lng === 0 && lat === 0) {
      // Two-step: value must change for MongoDB to write → sentinel → back to 0.0 Double
      await col.updateOne({ _id: this._id }, {
        $set: { 'location.coordinates': [new Double(0.1), new Double(0.1)] },
      });
      await col.updateOne({ _id: this._id }, {
        $set: { 'location.coordinates': [new Double(0), new Double(0)] },
      });
    } else {
      // Non-zero: direct write — raw API bypasses Mongoose casting
      await col.updateOne({ _id: this._id }, {
        $set: { 'location.coordinates': [new Double(lng), new Double(lat)] },
      });
    }
  } catch {
    // Non-fatal — geo queries still work with Int32 for non-zero coords
  }
});

tradeProSchema.methods.comparePassword = function (plaintext) {
  return bcrypt.compare(plaintext, this.password);
};

const TradePro = mongoose.model('TradePro', tradeProSchema);
export default TradePro;
