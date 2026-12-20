import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import TradePro, { EMPLOYMENT_TYPES } from '../models/TradePro.js';
import Contractor from '../models/Contractor.js';
import { uploadPhoto, uploadDocument } from '../utils/cloudinary.js';
import { ensureTradeStripeAccount } from '../utils/tradeStripeAccount.js';
import { locateByAddress, usesLiveGps, hasNoPosition, retryMissingPosition } from '../utils/tradeProLocation.js';
import { parseTradeList } from '../utils/tradeList.js';
import { validHourlyRate, acceptableHourlyRate, isRateOutOfRange, RATE_RANGE_MESSAGE } from '../utils/hourlyRate.js';
import { sendMail } from '../utils/mailer.js';
import { validatePassword } from '../utils/passwordPolicy.js';
import { cleanTradeName, TRADE_NAME_MESSAGE } from '../utils/tradeName.js';
import { cleanText, requireText, validZip, ZIP_MESSAGE, acceptedTerms, TERMS_MESSAGE } from '../utils/requiredText.js';
import { cleanExpertise, EXPERTISE_MESSAGE } from '../utils/expertise.js';

// Force BSON Double so MongoDB stores as Float64, not Int32
const toDouble = (v) => new mongoose.mongo.Double(parseFloat(v));

// Short-lived ACCESS token (Bearer). Default 2h so a stolen/leaked token has a
// small window (finding #3); the client silently renews it via /auth/refresh.
const ACCESS_TTL        = process.env.JWT_EXPIRES_IN   || '2h';
const REFRESH_TTL_DAYS  = parseInt(process.env.REFRESH_TOKEN_DAYS || '14', 10);
const REFRESH_COOKIE    = 'refreshToken';

const signToken = (id, type) =>
  jwt.sign({ id, type }, process.env.JWT_SECRET, { expiresIn: ACCESS_TTL });

// The long-lived refresh token lives ONLY in an httpOnly cookie, so page JS
// (and therefore XSS) can never read it — unlike the access token, which must be
// readable to be sent as a Bearer header (finding #5). Scoped to /api/auth so it
// is sent only to the refresh/logout endpoints, not every API call.
function refreshCookieOptions() {
  const isProd = process.env.NODE_ENV === 'production';
  return {
    httpOnly: true,
    secure:   isProd,                 // required with sameSite:'none'
    sameSite: isProd ? 'none' : 'lax', // client and API are different sites in prod
    path:     '/api/auth',
    maxAge:   REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000,
  };
}

// Mint a refresh token: persist only its hash + expiry on the user, return the
// raw value for the cookie. Rotating (calling this again) invalidates the prior
// one, since the stored hash no longer matches it.
async function issueRefreshToken(user, Model) {
  const raw  = crypto.randomBytes(48).toString('hex');
  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  await Model.findByIdAndUpdate(user._id, {
    refreshTokenHash:      hash,
    refreshTokenExpiresAt: new Date(Date.now() + REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000),
  });
  return raw;
}

const userPayload = (user, type) => ({
  id:   user._id,
  type,
  email: user.email,
  ...(user.fullName    && { fullName: user.fullName }),
  ...(user.companyName && { companyName: user.companyName }),
  ...(user.user_type   && { user_type: user.user_type }),
  photo: user.photo || null,
});

// An email identifies at most ONE account across BOTH roles. Checking only the
// current collection let the same address own a trade AND a contractor account,
// which then broke password reset: forgot-password resolves an email to a single
// collection (trade first), so the other account could never be recovered.
// (QA finding A2.) Normalised to match the schema's lowercase+trim setters.
async function emailInUse(email) {
  const norm = String(email || '').toLowerCase().trim();
  if (!norm) return false;
  const [trade, contractor] = await Promise.all([
    TradePro.exists({ email: norm }),
    Contractor.exists({ email: norm }),
  ]);
  return Boolean(trade || contractor);
}

const sendToken = async (user, type, statusCode, res, extra = {}) => {
  const Model       = type === 'trade' ? TradePro : Contractor;
  const accessToken = signToken(user._id, type);
  const refreshRaw  = await issueRefreshToken(user, Model);

  // Refresh token → httpOnly cookie only. Access token → body (Bearer).
  res.cookie(REFRESH_COOKIE, refreshRaw, refreshCookieOptions());

  res.status(statusCode).json({
    token: accessToken,
    user:  userPayload(user, type),
    ...extra,
  });
};

async function maybeUploadPhoto(file) {
  if (!file) return undefined;
  const result = await uploadPhoto(file.buffer);
  return result.secure_url;
}

async function maybeUploadDoc(file, folder) {
  if (!file) return undefined;
  const result = await uploadDocument(file.buffer, folder, file.originalname);
  return result.secure_url;
}

// ── POST /api/auth/register/trade ─────────────────────────────────────────────
export async function registerTrade(req, res, next) {
  try {
    const {
      fullName, email, password, phone, address,
      city, state, zip,
      professionality, locationConsent, latitude, longitude,
      hourlyRate, termsVersion, employmentType,
      dob, stripeTosAccepted, trades: tradesInput,
    } = req.body;

    const pw = validatePassword(password);
    if (!pw.ok) return res.status(400).json({ message: pw.message });

    // The app requires the Terms checkbox — so does the API
    const terms = acceptedTerms(termsVersion);
    if (!terms) return res.status(400).json({ code: 'terms_required', message: TERMS_MESSAGE });

    // Name and phone: spaces-only is not a value
    const text = requireText({ fullName: [fullName, 'Full name'], phone: [phone, 'Phone'] });
    if (text.error) return res.status(400).json(text.error);

    // The trades the pro offers, each with its own hourly rate — bookings,
    // deposits and pay are all calculated from it (utils/tradeList.js).
    // The app sends the list; an older client may still send one trade + rate.
    let trades;
    if (tradesInput !== undefined) {
      const parsed = parseTradeList(tradesInput);
      if (parsed.error) return res.status(400).json(parsed.error);
      trades = parsed.trades;
    }

    // Hourly rate is required — bookings, deposits and pay are all calculated from it
    if (!trades && !validHourlyRate(hourlyRate) && !isRateOutOfRange(hourlyRate)) {
      return res.status(400).json({ code: 'hourly_rate_required', message: 'Please enter your hourly rate (a number above $0).' });
    }
    // …and a real one: $1 to $1,000, whole cents (0.001 used to be accepted)
    if (!trades && !acceptableHourlyRate(hourlyRate)) {
      return res.status(400).json({ code: 'hourly_rate_required', message: RATE_RANGE_MESSAGE });
    }

    // The trade is matched against the trades projects need — a plain name only
    if (!trades) {
      const tradeName = cleanTradeName(professionality);
      if (!tradeName) {
        return res.status(400).json({ code: 'trade_required', message: TRADE_NAME_MESSAGE });
      }
      trades = [{ name: tradeName, hourlyRate: Number(hourlyRate) }];
    }

    // Work type is required: 'self_employed' | 'subcontractor'
    if (!EMPLOYMENT_TYPES.includes(employmentType)) {
      return res.status(400).json({ code: 'work_type_required', message: 'Please choose your work type: "self_employed" or "subcontractor".' });
    }

    // ZIP is required (it places the pro on the map); street, city and state are optional
    if (!validZip(zip)) {
      return res.status(400).json({ code: 'zip_required', message: ZIP_MESSAGE });
    }

    if (await emailInUse(email)) {
      return res.status(409).json({ message: 'Email already registered' });
    }

    const files = req.files || {};
    const [photo, licenseDoc, insuranceDoc, cv] = await Promise.all([
      maybeUploadPhoto(files.photo?.[0]),
      maybeUploadDoc(files.licenseDoc?.[0],   'tradelink/licenses'),
      maybeUploadDoc(files.insuranceDoc?.[0], 'tradelink/insurance'),
      maybeUploadDoc(files.cv?.[0],           'tradelink/cvs'),
    ]);

    const consent = locationConsent === 'true' || locationConsent === true;

    // Map position (see utils/tradeProLocation.js): in 'live' mode the GPS
    // shared at sign-up wins; otherwise — and as the fallback — the geocoded
    // registered address. In 'address' mode (testing) GPS is used only if the
    // address can't be found at all.
    const gpsLat = parseFloat(latitude), gpsLng = parseFloat(longitude);
    const hasGps = consent && Number.isFinite(gpsLat) && Number.isFinite(gpsLng);
    let lat, lng, hasCoords = false;
    if (hasGps && usesLiveGps()) {
      lat = gpsLat; lng = gpsLng; hasCoords = true;
    } else {
      const geocoded = await locateByAddress({ address, city, state, zip });
      if (geocoded) {
        ({ lat, lng } = geocoded);
        hasCoords = true;
      } else if (hasGps) {
        lat = gpsLat; lng = gpsLng; hasCoords = true;
      }
    }

    const user = await TradePro.create({
      fullName: text.values.fullName, email, password, phone: text.values.phone, address: cleanText(address),
      city: cleanText(city), state: cleanText(state).toUpperCase(), zip: String(zip).trim(),
      trades,
      employmentType,
      photo, licenseDoc, insuranceDoc, cv,
      locationConsent: consent,
      location: {
        type: 'Point',
        // Mongoose schema casting will strip the BSON Double wrapper via .valueOf(),
        // so coordinates are stored as Int32 here. We fix them below with a raw update.
        coordinates: hasCoords ? [parseFloat(lng), parseFloat(lat)] : [0, 0],
      },
      // Stamped server-side: the client sends which version it displayed, but
      // the timestamp must not be client-supplied.
      termsVersion:    terms,
      termsAcceptedAt: new Date(),
    });

    // Post-create: force coordinate BSON type to Double using raw collection API.
    // Bypass Mongoose schema casting which strips the Double wrapper.
    // Note: MongoDB numeric equality means [0,0] Int32 → [0.0,0.0] Double is a no-op —
    // those are placeholder coords anyway and don't affect 2dsphere queries.
    if (hasCoords) {
      const { Double } = mongoose.mongo;
      await TradePro.collection.updateOne(
        { _id: user._id },
        { $set: {
          'location.coordinates': [new Double(parseFloat(lng)), new Double(parseFloat(lat))],
        }}
      );
    }

    // Create the trade pro's Stripe wallet account right away — no bank, no SSN.
    // Job payments collect there; the bank account is only asked for when they
    // press "Payout" in their wallet. Only created when they accepted Stripe's
    // Connected Account Agreement on the form (otherwise the wallet creates it
    // later, once they accept there). A Stripe outage must not block sign-up.
    if (stripeTosAccepted === true || stripeTosAccepted === 'true') {
      try {
        user.stripeAccountId = await ensureTradeStripeAccount(user, {
          ip:        req.ip,
          userAgent: req.get('user-agent'),
          dob,
        });
        console.log(`[Register] Stripe wallet account ${user.stripeAccountId} created for ${email}`);
      } catch (stripeErr) {
        console.error(`[Register] Stripe wallet account creation failed for ${email}: ${stripeErr.message}`);
      }
    }

    // No map position (the address could not be found): the pro is told now,
    // instead of silently being invisible to contractors. Retried at login.
    await sendToken(user, 'trade', 201, res, hasCoords ? {} : { locationMissing: true });
  } catch (err) {
    next(err);
  }
}

// ── POST /api/auth/login/trade ────────────────────────────────────────────────
export async function loginTrade(req, res, next) {
  try {
    // Coerce to strings so a JSON body like {"email":{"$ne":null}} can't inject a
    // Mongo query operator into the lookup (finding #7).
    const email    = String(req.body.email ?? '');
    const password = String(req.body.password ?? '');
    if (!email || !password)
      return res.status(400).json({ message: 'Email and password are required' });

    const user = await TradePro.findOne({ email }).select('+password');
    if (!user || !(await user.comparePassword(password)))
      return res.status(401).json({ message: 'Invalid email or password' });

    await TradePro.findByIdAndUpdate(user._id, {
      isLoggedIn: true,
      lastLogin:  new Date(),
      $inc: { loginCount: 1 },
    });

    // Still no map position from sign-up → look the address up again
    let locationMissing = false;
    if (hasNoPosition(user)) locationMissing = !(await retryMissingPosition(user._id));

    await sendToken(user, 'trade', 200, res, locationMissing ? { locationMissing: true } : {});
  } catch (err) {
    next(err);
  }
}

// ── POST /api/auth/login/contractor ───────────────────────────────────────────
export async function loginContractor(req, res, next) {
  try {
    const email    = String(req.body.email ?? '');
    const password = String(req.body.password ?? '');
    if (!email || !password)
      return res.status(400).json({ message: 'Email and password are required' });

    const user = await Contractor.findOne({ email }).select('+password');
    if (!user || !(await user.comparePassword(password)))
      return res.status(401).json({ message: 'Invalid email or password' });

    await Contractor.findByIdAndUpdate(user._id, {
      isLoggedIn: true,
      lastLogin:  new Date(),
      $inc: { loginCount: 1 },
    });

    await sendToken(user, 'contractor', 200, res);
  } catch (err) {
    next(err);
  }
}

// ── POST /api/auth/login/admin ────────────────────────────────────────────────
// Admin dashboard login. Same credentials as a contractor, but only contractors
// whose user_type === 'admin' are allowed through.
export async function loginAdmin(req, res, next) {
  try {
    const email    = String(req.body.email ?? '');
    const password = String(req.body.password ?? '');
    if (!email || !password)
      return res.status(400).json({ message: 'Email and password are required' });

    // A4: do NOT distinguish "wrong credentials" from "valid but not an admin".
    // The old 403-vs-401 split let an attacker confirm a working contractor
    // login by trying it here. All failure modes now return the same 401, so a
    // correct non-admin credential leaks nothing it didn't already at the normal
    // contractor login.
    const user = await Contractor.findOne({ email }).select('+password');
    const authed = user && (await user.comparePassword(password)) && user.user_type === 'admin';
    if (!authed)
      return res.status(401).json({ message: 'Invalid email or password' });

    await Contractor.findByIdAndUpdate(user._id, {
      isLoggedIn: true,
      lastLogin:  new Date(),
      $inc: { loginCount: 1 },
    });

    await sendToken(user, 'contractor', 200, res);
  } catch (err) {
    next(err);
  }
}

// ── POST /api/auth/register/contractor ────────────────────────────────────────
export async function registerContractor(req, res, next) {
  try {
    const { companyName, email, password, phone, address, expertise, termsVersion } = req.body;

    const pw = validatePassword(password);
    if (!pw.ok) return res.status(400).json({ message: pw.message });

    // The app requires the Terms checkbox — so does the API
    const terms = acceptedTerms(termsVersion);
    if (!terms) return res.status(400).json({ code: 'terms_required', message: TERMS_MESSAGE });

    // Company, phone and address: spaces-only is not a value
    const text = requireText({
      companyName: [companyName, 'Company name'],
      phone:       [phone, 'Phone'],
      address:     [address, 'Address'],
    });
    if (text.error) return res.status(400).json(text.error);

    if (await emailInUse(email)) {
      return res.status(409).json({ message: 'Email already registered' });
    }

    // `expertise` may arrive as an array (JSON body) or a JSON string (multipart).
    // A non-JSON string must be a clean 400, not an uncaught SyntaxError → 500.
    let expertiseArr = [];
    if (Array.isArray(expertise)) {
      expertiseArr = expertise;
    } else if (typeof expertise === 'string' && expertise.trim()) {
      try {
        const parsed = JSON.parse(expertise);
        expertiseArr = Array.isArray(parsed) ? parsed : [];
      } catch {
        return res.status(400).json({ message: 'expertise must be a JSON array' });
      }
    }

    // At least one area of expertise, as on the sign-up screen
    expertiseArr = cleanExpertise(expertiseArr);
    if (!expertiseArr.length) {
      return res.status(400).json({ code: 'expertise_required', message: EXPERTISE_MESSAGE });
    }

    const user = await Contractor.create({
      ...text.values, email, password,
      expertise: expertiseArr,
      // Stamped server-side: the client sends which version it displayed, but
      // the timestamp must not be client-supplied.
      termsVersion:    terms,
      termsAcceptedAt: new Date(),
    });

    await sendToken(user, 'contractor', 201, res);
  } catch (err) {
    next(err);
  }
}

// ── POST /api/auth/forgot-password ────────────────────────────────────────────
export async function forgotPassword(req, res, next) {
  const GENERIC = { message: "If an account with that email exists, we've sent a password reset link." };
  try {
    const email = String(req.body.email || '').toLowerCase().trim();
    if (!email) return res.status(400).json({ message: 'Email is required.' });

    // Search both collections — never reveal which (or whether) an account exists
    let user  = await TradePro.findOne({ email });
    let Model = TradePro;
    if (!user) {
      user  = await Contractor.findOne({ email });
      Model = Contractor;
    }

    if (!user) return res.status(200).json(GENERIC);

    const rawToken  = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

    await Model.findByIdAndUpdate(user._id, {
      passwordResetTokenHash: tokenHash,
      passwordResetExpiresAt: new Date(Date.now() + 30 * 60 * 1000), // 30 min
    });

    const clientUrl = process.env.CLIENT_URL || 'http://localhost:5173';
    const resetLink = `${clientUrl}/reset-password?token=${rawToken}`;
    const name      = user.fullName || user.companyName || 'User';

    const subject = 'TradeLink — Reset Your Password';
    const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${subject}</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:Arial,sans-serif;background:#f8fafc;padding:24px}</style>
</head><body>
<div style="max-width:520px;margin:0 auto;background:#fff;border-radius:20px;overflow:hidden;box-shadow:0 4px 32px rgba(0,0,0,.08)">
  <div style="background:linear-gradient(135deg,#22c55e,#0ea5e9);padding:28px;text-align:center">
    <h1 style="color:#fff;font-size:22px;font-weight:800;letter-spacing:-.5px">TradeLink</h1>
    <p style="color:rgba(255,255,255,.85);font-size:13px;margin-top:4px">Password Reset Request</p>
  </div>
  <div style="padding:32px">
    <p style="color:#0f172a;font-size:15px;margin-bottom:6px">Hi <strong>${name}</strong>,</p>
    <p style="color:#475569;font-size:14px;line-height:1.6;margin-bottom:28px">
      We received a request to reset your TradeLink password. Click the button below to choose a new password.
      This link expires in <strong>30 minutes</strong>.
    </p>

    <div style="text-align:center;margin-bottom:28px">
      <a href="${resetLink}"
         style="display:inline-block;background:linear-gradient(135deg,#22c55e,#0ea5e9);color:#fff;font-weight:700;font-size:15px;padding:14px 32px;border-radius:12px;text-decoration:none;letter-spacing:-.2px">
        Reset My Password
      </a>
    </div>

    <p style="color:#64748b;font-size:12px;line-height:1.6;margin-bottom:8px">
      If the button doesn't work, copy and paste this link into your browser:
    </p>
    <p style="word-break:break-all;color:#0ea5e9;font-size:12px;margin-bottom:24px">${resetLink}</p>

    <p style="color:#94a3b8;font-size:12px;line-height:1.6">
      If you didn't request a password reset, you can safely ignore this email — your password will not change.
    </p>
  </div>
  <div style="background:#f8fafc;padding:16px;text-align:center;border-top:1px solid #e2e8f0">
    <p style="color:#94a3b8;font-size:11px">TradeLink · Connecting trade professionals with projects</p>
  </div>
</div>
</body></html>`;

    await sendMail({ to: user.email, subject, html });

    return res.status(200).json(GENERIC);
  } catch (err) {
    next(err);
  }
}

// ── POST /api/auth/reset-password ─────────────────────────────────────────────
export async function resetPassword(req, res, next) {
  try {
    const { token, password } = req.body;
    if (!token || !password) {
      return res.status(400).json({ message: 'Token and new password are required.' });
    }
    const pw = validatePassword(password);
    if (!pw.ok) return res.status(400).json({ message: pw.message });

    const tokenHash = crypto.createHash('sha256').update(String(token)).digest('hex');
    const now       = new Date();

    // Search both collections for a valid (non-expired) matching hash
    let user  = await TradePro.findOne({ passwordResetTokenHash: tokenHash, passwordResetExpiresAt: { $gt: now } });
    let Model = TradePro;
    if (!user) {
      user  = await Contractor.findOne({ passwordResetTokenHash: tokenHash, passwordResetExpiresAt: { $gt: now } });
      Model = Contractor;
    }

    if (!user) {
      return res.status(400).json({ message: 'Reset link is invalid or has expired.' });
    }

    const hashedPassword = await bcrypt.hash(password, 12);
    await Model.findByIdAndUpdate(user._id, {
      password:               hashedPassword,
      passwordResetTokenHash: null,
      passwordResetExpiresAt: null,
      // Changing the password revokes any existing session (refresh token), so a
      // compromised-then-reset account can't keep a live session open.
      refreshTokenHash:       null,
      refreshTokenExpiresAt:  null,
    });

    return res.status(200).json({ message: 'Password reset successfully. You can now log in.' });
  } catch (err) {
    next(err);
  }
}

// ── POST /api/auth/refresh ────────────────────────────────────────────────────
// Exchanges the httpOnly refresh cookie for a fresh short-lived access token.
// Rotates the refresh token on every call (the old one stops matching), so a
// stolen-then-used refresh token is invalidated by the legitimate user's next
// refresh. No access token / Bearer header is required or trusted here.
export async function refreshToken(req, res, next) {
  try {
    const raw = req.cookies?.[REFRESH_COOKIE];
    if (!raw) return res.status(401).json({ message: 'No active session' });

    const hash = crypto.createHash('sha256').update(String(raw)).digest('hex');
    const now  = new Date();

    let user  = await TradePro.findOne({ refreshTokenHash: hash, refreshTokenExpiresAt: { $gt: now } });
    let type  = 'trade';
    let Model = TradePro;
    if (!user) {
      user  = await Contractor.findOne({ refreshTokenHash: hash, refreshTokenExpiresAt: { $gt: now } });
      type  = 'contractor';
      Model = Contractor;
    }

    if (!user) {
      res.clearCookie(REFRESH_COOKIE, refreshCookieOptions());
      return res.status(401).json({ message: 'Session expired — please log in again.' });
    }

    const newRaw = await issueRefreshToken(user, Model); // rotate
    res.cookie(REFRESH_COOKIE, newRaw, refreshCookieOptions());

    return res.status(200).json({ token: signToken(user._id, type), user: userPayload(user, type) });
  } catch (err) {
    next(err);
  }
}

// ── POST /api/auth/logout ─────────────────────────────────────────────────────
// Revokes the session server-side (nulls the stored hash) and clears the cookie.
// Idempotent and safe to call without a valid session.
export async function logout(req, res, next) {
  try {
    const raw = req.cookies?.[REFRESH_COOKIE];
    if (raw) {
      const hash = crypto.createHash('sha256').update(String(raw)).digest('hex');
      await Promise.all([
        TradePro.updateOne({ refreshTokenHash: hash },   { refreshTokenHash: null, refreshTokenExpiresAt: null }),
        Contractor.updateOne({ refreshTokenHash: hash }, { refreshTokenHash: null, refreshTokenExpiresAt: null }),
      ]);
    }
    res.clearCookie(REFRESH_COOKIE, refreshCookieOptions());
    return res.status(200).json({ message: 'Logged out' });
  } catch (err) {
    next(err);
  }
}
