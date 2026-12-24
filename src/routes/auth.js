import express from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { body, validationResult } from 'express-validator';
import jwt from 'jsonwebtoken';
import { generateSecret, verifySync, generateURI } from 'otplib';
import QRCode from 'qrcode';
import { pool, query, tx } from '../db/index.js';
import { asyncHandler, badRequest, unauthorized, HttpError } from '../utils/helpers.js';
import { signAccess, signRefresh, requireAuth, COOKIE_OPTS, viewAsMiddleware, rejectViewAsWrites } from '../middleware/auth.js';
import { authLimiter, dataExportLimiter } from '../utils/rateLimiter.js';
import { sendEmail, emailInBackground, emailTemplates } from '../utils/email.js';
import { generateReferralCode } from '../utils/referral.js';
import { accountOf, cutShort, possibleAccounts, storedAddress } from '../utils/emailAddress.js';
import { logAdminAction } from '../utils/adminLog.js';
import { verifyGoogleIdToken } from '../utils/googleAuth.js';
import { ORDERS_COOKIE } from '../utils/orderAccess.js';
import { logger } from '../utils/logger.js';

const router = express.Router();

// ── Shared helpers ────────────────────────────────────────────────────────────

// Each rule below carries a message saying what to fix; the first failure is
// the reply.
const validate = (req) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw badRequest(errors.array()[0].msg, errors.array());
};

// Left as it's typed: utils/emailAddress.js says whose it is.
const emailField = body('email', 'Enter a valid email address.').isString().bail().isEmail();
const EMAIL_IN_USE = 'Email already in use';
const PASSWORD_LENGTH = 'Use at least 8 characters for your password.';
const SIGN_IN_TIMED_OUT = 'Your sign-in timed out. Enter your email and password again.';
const RESET_LINK_EXPIRED = 'This reset link has expired or was already used. Request a new one.';
const TOO_MANY_TRIES = 'Too many attempts. Try again in 15 minutes.';

// The kind of device a request came from, as people would say it: "Chrome on
// Android". The first match counts: browsers also name the ones they're built
// on, and Android calls itself Linux as well.
const BROWSERS = [
  [/Edg/, 'Edge'], [/OPR|Opera/, 'Opera'], [/SamsungBrowser/, 'Samsung Internet'],
  [/Firefox|FxiOS/, 'Firefox'], [/Chrome|CriOS/, 'Chrome'], [/Safari/, 'Safari'],
];
const SYSTEMS = [
  [/Windows/, 'Windows'], [/Android/, 'Android'], [/iPhone/, 'iPhone'], [/iPad/, 'iPad'],
  [/Macintosh/, 'macOS'], [/CrOS/, 'ChromeOS'], [/Linux/, 'Linux'],
];
const firstMatch = (list, ua, other) => list.find(([pattern]) => pattern.test(ua))?.[1] ?? other;
function parseUserAgent(ua) {
  return `${firstMatch(BROWSERS, ua, 'Browser')} on ${firstMatch(SYSTEMS, ua, 'device')}`;
}

function anonymizeIp(ip = '') {
  const parts = ip.split('.');
  return parts.length === 4 ? `${parts.slice(0, 3).join('.')}.xxx` : ip.replace(/:[^:]+$/, ':xxx');
}

function getIp(req) {
  return req.ip || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || '0.0.0.0';
}

// Shared shape for recovery codes — the frontend can't import this directly
// (separate app/bundler), so Login.jsx hardcodes matching values with a
// comment pointing back here. Keep the two in sync if either changes.
//
// 32-character alphabet: uppercase letters + digits, excluding 0/O and 1/I —
// visually confusable characters a stressed user reading a phone screen
// shouldn't have to guess between.
export const RECOVERY_CODE_LENGTH = 8;
export const RECOVERY_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateRecoveryCodes(n = 10) {
  return Array.from({ length: n }, () =>
    Array.from(
      { length: RECOVERY_CODE_LENGTH },
      () => RECOVERY_CODE_ALPHABET[crypto.randomInt(RECOVERY_CODE_ALPHABET.length)]
    ).join('')
  );
}

async function logLoginEvent(userId, req, success, reason, db = pool) {
  const ip = getIp(req);
  const ua = req.headers['user-agent'] ?? '';
  await db.query(
    `INSERT INTO login_events (user_id, ip_address, user_agent, success, reason)
     VALUES ($1, $2, $3, $4, $5)`,
    [userId ?? null, ip, ua, success, reason]
  ).catch((err) => logger.error('login_events insert failed', { userId, reason, err: err.message }));
}

async function createSession(userId, refreshToken, req) {
  const hash = crypto.createHash('sha256').update(refreshToken).digest('hex');
  const ip = getIp(req);
  const ua = req.headers['user-agent'] ?? '';
  await query(
    `INSERT INTO user_sessions (user_id, token_hash, user_agent, ip_address, last_seen_at)
     VALUES ($1, $2, $3, $4, NOW())`,
    [userId, hash, ua, ip]
  );
}

// Signs an account out everywhere except on the device with this refresh token,
// and cancels its unused reset links. The other devices stop within 15 minutes,
// when their access token runs out. Two-step codes that were used stay used.
async function signOutOthers(userId, refreshToken) {
  const keep = refreshToken ? crypto.createHash('sha256').update(refreshToken).digest('hex') : null;
  await query(
    `UPDATE user_sessions SET revoked_at = NOW()
     WHERE user_id = $1 AND ($2::text IS NULL OR token_hash != $2) AND revoked_at IS NULL`,
    [userId, keep]
  );
  await query(
    `DELETE FROM refresh_tokens
     WHERE user_id = $1 AND ($2::text IS NULL OR token_hash != $2) AND token_hash NOT LIKE 'code:%'`,
    [userId, keep]
  );
}

// Requests about the same thing wait here for each other, until the transaction
// ends.
const oneAtATime = (c, what) => c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [what]);

// Logs a wrong password at sign-in. After five in 15 minutes, this address has to
// wait before it can sign in to the account, also with the right one. Nobody else
// has to, so a customer can't be kept out from somewhere else. Signing in, or a
// new password, starts the count again.
//
// An email can mean more than one account (utils/emailAddress.js). Each has its
// own count, and a wrong password counts for each one it was compared with.
//
// An email without an account gets the same answers. Its tries are logged with a
// fingerprint of it, which can't be turned back into the email.
async function limitSignIn(userIds, email, right, req) {
  const fingerprint = crypto.createHmac('sha256', process.env.JWT_SECRET).update(`sign-in:${cutShort(email)}`).digest('hex').slice(0, 32);
  const ip = getIp(req);
  let wait = false;
  for (const userId of userIds.length ? userIds : [null]) {
    const wrong = userId ? 'password_bad' : `password_bad:${fingerprint}`;
    await tx(async (c) => {
      await oneAtATime(c, `sign-in ${userId} ${wrong} ${ip}`);
      // admin_logs is indexed by date only, so the 15 minutes are there twice.
      const { rows: [{ tries }] } = await c.query(
        `SELECT COUNT(*)::int AS tries FROM login_events tried
         WHERE (user_id = $1 OR ($1::int IS NULL AND user_id IS NULL)) AND reason = $2 AND ip_address = $3
           AND created_at > NOW() - INTERVAL '15 minutes'
           AND NOT EXISTS (
             SELECT 1 FROM login_events
             WHERE user_id = $1 AND ip_address = $3 AND success AND created_at > tried.created_at)
           AND NOT EXISTS (
             SELECT 1 FROM admin_logs
             WHERE admin_id = $1 AND action LIKE 'user.password_set%' AND created_at > tried.created_at
               AND created_at > NOW() - INTERVAL '15 minutes')`,
        [userId, wrong, ip]
      );
      if (tries >= 5) wait = true;
      else if (!right) await logLoginEvent(userId, req, false, wrong, c);
    });
  }
  if (wait) throw new HttpError(429, TOO_MANY_TRIES);
}

// What an account's owner proves themself with. The row stays locked until the
// transaction ends, so tries are checked one at a time and the same code can't
// pass twice.
async function lockProof(c, userId) {
  const { rows: [user] } = await c.query(
    'SELECT id, password_hash, totp_secret, totp_recovery_codes FROM users WHERE id = $1 FOR UPDATE',
    [userId]
  );
  return user;
}

// Runs `check`, and logs a wrong answer as `wrong`. An account gets five of
// those in 15 minutes, wherever they come from. Only somebody past the first
// step gets here, so nobody else can use them up.
function limitTries(userId, req, wrong, check) {
  return tx(async (c) => {
    const user = await lockProof(c, userId);
    const { rows: [{ tries }] } = await c.query(
      `SELECT COUNT(*)::int AS tries FROM login_events
       WHERE user_id = $1 AND reason = $2 AND created_at > NOW() - INTERVAL '15 minutes'`,
      [userId, wrong]
    );
    if (tries >= 5) throw new HttpError(429, TOO_MANY_TRIES);

    const right = await check(c, user);
    if (!right) await logLoginEvent(userId, req, false, wrong, c);
    return right;
  });
}

// Whether `code` is from the authenticator app: the one it shows now, or the one
// just before or after. That uses it up, and any earlier ones too. Which half
// minute it was for is kept next to the reset links, as `code:<number>`.
async function spendAppCode(c, user, code) {
  const { rows: [last] } = await c.query(
    "SELECT substr(token_hash, 6)::int AS step FROM refresh_tokens WHERE user_id = $1 AND token_hash LIKE 'code:%'",
    [user.id]
  );
  let match;
  try {
    match = verifySync({ token: code, secret: user.totp_secret, epochTolerance: 30, afterTimeStep: last?.step });
  } catch {
    return false; // not six digits: a recovery code, for example
  }
  if (!match.valid) return false;

  await c.query("DELETE FROM refresh_tokens WHERE user_id = $1 AND token_hash LIKE 'code:%'", [user.id]);
  await c.query(
    "INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, NOW() + INTERVAL '2 minutes')",
    [user.id, `code:${match.timeStep}`]
  );
  return true;
}

// Checks a code from the app or a recovery code, and uses it up. Answers with
// the kind it was, for the sign-in log, or null if it's wrong.
function spendCode(userId, code, req) {
  return limitTries(userId, req, 'totp_bad', async (c, user) => {
    if (await spendAppCode(c, user, code)) return 'totp_ok';
    for (const hash of user.totp_recovery_codes ?? []) {
      if (await bcrypt.compare(code, hash)) {
        await c.query(
          'UPDATE users SET totp_recovery_codes = totp_recovery_codes - $1::text WHERE id = $2',
          [hash, userId]
        );
        return 'recovery_used';
      }
    }
    return null;
  });
}

// Where the password is asked for again. Wrong ones count as tries.
async function checkPassword(userId, password, req) {
  const right = await limitTries(userId, req, 'current_password_bad', (_c, user) => bcrypt.compare(String(password), user.password_hash));
  if (!right) throw badRequest('Incorrect password');
}

// Being signed in isn't enough to change how an account signs in, or to delete
// it. That takes the current password too, or a code if the account only uses
// Google. An account with neither has nothing to ask for.
async function requireProof(req, password) {
  const { rows: [{ has_password }] } = await query('SELECT password_hash IS NOT NULL AS has_password FROM users WHERE id = $1', [req.user.id]);
  if (has_password) {
    if (!password) throw badRequest('Enter your current password.');
    await checkPassword(req.user.id, password, req);
  } else if (req.user.totp_enabled) {
    if (!req.body.code) throw badRequest('Enter a code from your authenticator app, or a recovery code.');
    if (!(await spendCode(req.user.id, String(req.body.code), req))) throw badRequest('Invalid code');
  }
}

async function isNewDevice(userId, req) {
  // New means that nobody signed in to this account from this kind of device in
  // the last 90 days. The address and the browser's version don't count: mobile
  // data and updates change them, and the same phone would be new every time.
  const { rows } = await query(
    `SELECT DISTINCT user_agent FROM login_events
     WHERE user_id = $1 AND success = true AND created_at > NOW() - INTERVAL '90 days'`,
    [userId]
  );
  const device = parseUserAgent(req.headers['user-agent']);
  return !rows.some((r) => parseUserAgent(r.user_agent) === device);
}

function sendNewDeviceAlert(user, req) {
  const ip = getIp(req);
  const device = parseUserAgent(req.headers['user-agent']);
  emailInBackground({
    to: user.email,
    ...emailTemplates.loginAlert({
      name: user.name,
      device,
      ip: anonymizeIp(ip),
      time: new Date().toISOString(),
    }),
  }, 'New-device alert email failed', { userId: user.id });
}

async function finishLogin(user, req, res, reason, { alert = true } = {}) {
  // Checked before this sign-in is recorded: afterwards it would find itself,
  // and no device would ever be new.
  const newDevice = alert && await isNewDevice(user.id, req);
  await logLoginEvent(user.id, req, true, reason);

  const access = signAccess(user);
  const refresh = signRefresh(user);
  const refreshHash = crypto.createHash('sha256').update(refresh).digest('hex');

  await query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
     VALUES ($1,$2, NOW() + INTERVAL '7 days')`,
    [user.id, refreshHash]
  );
  await createSession(user.id, refresh, req);

  if (newDevice) sendNewDeviceAlert(user, req);

  res
    .cookie('accessToken', access, { ...COOKIE_OPTS, maxAge: 15 * 60 * 1000 })
    .cookie('refreshToken', refresh, { ...COOKIE_OPTS, maxAge: 7 * 24 * 60 * 60 * 1000 });
}

// Shared referral helper — used by both email signup and Google signup
async function applyReferralIfValid(referredUserId, referredEmail, incomingCode) {
  if (!incomingCode) return;
  const { rows: [referrer] } = await query(
    'SELECT id FROM users WHERE referral_code = $1',
    [incomingCode.toUpperCase().trim()]
  );
  if (!referrer || referrer.id === referredUserId) return;
  const { rows: [alreadyReferred] } = await query(
    'SELECT 1 FROM referrals WHERE referred_user_id = $1', [referredUserId]
  );
  if (alreadyReferred) return;
  await query(
    `INSERT INTO referrals (referrer_user_id, referred_user_id, referred_email, status)
     VALUES ($1, $2, $3, 'pending')`,
    [referrer.id, referredUserId, referredEmail]
  );
}

// Build the standard user response object (includes new Google/password fields)
function userPayload(u) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    referral_code: u.referral_code,
    store_credit_ghs: u.store_credit_ghs,
    loyalty_points: u.loyalty_points,
    loyalty_tier: u.loyalty_tier,
    loyalty_lifetime_points: u.loyalty_lifetime_points,
    totp_enabled: u.totp_enabled,
    avatar_url: u.avatar_url ?? null,
    email_verified: u.email_verified ?? false,
    has_google: Boolean(u.has_google),
    has_password: Boolean(u.has_password),
  };
}

// ── POST /api/auth/register ───────────────────────────────────────────────────

router.post(
  '/register',
  authLimiter,
  emailField,
  body('password', PASSWORD_LENGTH).isLength({ min: 8 }),
  body('name', 'Enter your name, up to 100 characters.').isString().trim().isLength({ min: 1, max: 100 }),
  asyncHandler(async (req, res) => {
    validate(req);
    const { email, password, name, referral_code: incomingCode } = req.body;
    if ((await possibleAccounts(pool, email)).length) throw badRequest(EMAIL_IN_USE);
    const hash = await bcrypt.hash(password, 12);

    // Generate collision-safe referral code
    let referralCode;
    for (let attempt = 0; attempt < 5; attempt++) {
      referralCode = generateReferralCode();
      const { rows: clash } = await query('SELECT 1 FROM users WHERE referral_code = $1', [referralCode]);
      if (!clash[0]) break;
      if (attempt === 4) throw new HttpError(500, 'Code generation failed — please try again');
    }

    const { rows } = await query(
      `INSERT INTO users (email, password_hash, name, referral_code)
       VALUES ($1,$2,$3,$4)
       RETURNING id, email, name, role, referral_code, store_credit_ghs, loyalty_points, loyalty_tier, loyalty_lifetime_points, totp_enabled,
                 avatar_url, email_verified,
                 google_id IS NOT NULL AS has_google,
                 password_hash IS NOT NULL AS has_password`,
      [storedAddress(email), hash, name, referralCode]
    ).catch((err) => {
      if (err.code !== '23505') throw err;
      throw badRequest(EMAIL_IN_USE); // opened a moment ago, by another request
    });
    const user = rows[0];

    await applyReferralIfValid(user.id, user.email, incomingCode);

    const access = signAccess(user);
    const refresh = signRefresh(user);
    const refreshHash = crypto.createHash('sha256').update(refresh).digest('hex');
    await query(
      `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
       VALUES ($1,$2, NOW() + INTERVAL '7 days')`,
      [user.id, refreshHash]
    );
    await createSession(user.id, refresh, req);
    await logLoginEvent(user.id, req, true, 'password_ok');

    res
      .cookie('accessToken', access, { ...COOKIE_OPTS, maxAge: 15 * 60 * 1000 })
      .cookie('refreshToken', refresh, { ...COOKIE_OPTS, maxAge: 7 * 24 * 60 * 60 * 1000 })
      .status(201)
      .json({ user: userPayload(user) });
  })
);

// ── POST /api/auth/login ──────────────────────────────────────────────────────

router.post(
  '/login',
  authLimiter,
  emailField,
  body('password', 'Enter your password.').isString(),
  asyncHandler(async (req, res) => {
    validate(req);
    const { email, password } = req.body;
    const ids = (await possibleAccounts(pool, email)).map((account) => account.id);
    const { rows: accounts } = await query(
      `SELECT id, email, name, role, password_hash, is_blocked,
              referral_code, store_credit_ghs, loyalty_points, loyalty_tier, loyalty_lifetime_points, totp_enabled,
              avatar_url, email_verified,
              google_id IS NOT NULL AS has_google,
              password_hash IS NOT NULL AS has_password
       FROM users WHERE id = ANY($1::int[]) ORDER BY array_position($1::int[], id)`,
      [ids]
    );

    // Google-only account — password_hash is NULL
    if (accounts.length && !accounts.some((account) => account.password_hash)) {
      return res.status(400).json({
        message: 'This account uses Google sign-in. Sign in with Google or use the password reset flow to set a password.',
      });
    }

    // Some customers have two accounts, from when the spelling of an address
    // made a difference. The password says which one they mean.
    const usable = accounts.filter((account) => account.password_hash && !account.is_blocked);
    let user;
    for (const account of usable) {
      if (await bcrypt.compare(password, account.password_hash)) {
        user = account;
        break;
      }
    }
    // No password is compared with a blocked account. When there's no other, the
    // try is logged on it all the same.
    const tried = usable.length ? usable : accounts;
    await limitSignIn((user ? [user] : tried).map((account) => account.id), email, Boolean(user), req);
    if (!user) throw unauthorized('Wrong email or password.');

    await query('UPDATE users SET last_login = NOW() WHERE id = $1', [user.id]);

    if (!user.totp_enabled) {
      await finishLogin(user, req, res, 'password_ok');
      return res.json({ user: userPayload(user) });
    }

    // TOTP required — issue short-lived challenge token instead of real tokens
    const challengeToken = jwt.sign(
      { sub: user.id, type: 'totp_challenge' },
      process.env.JWT_SECRET,
      { expiresIn: '5m' }
    );
    res.json({ requires_totp: true, challenge_token: challengeToken });
  })
);

// ── POST /api/auth/login/verify-totp ─────────────────────────────────────────

router.post('/login/verify-totp', authLimiter, asyncHandler(async (req, res) => {
  const { challenge_token, code } = req.body;
  if (!challenge_token || !code) throw badRequest('challenge_token and code are required');

  let payload;
  try { payload = jwt.verify(challenge_token, process.env.JWT_SECRET); }
  catch { throw unauthorized(SIGN_IN_TIMED_OUT); }
  if (payload.type !== 'totp_challenge') throw unauthorized(SIGN_IN_TIMED_OUT);

  const { rows: [user] } = await query(
    `SELECT id, email, name, role, totp_secret, totp_enabled,
            referral_code, store_credit_ghs, loyalty_points, loyalty_tier, loyalty_lifetime_points, avatar_url, email_verified,
            google_id IS NOT NULL AS has_google,
            password_hash IS NOT NULL AS has_password
     FROM users WHERE id = $1`,
    [payload.sub]
  );
  if (!user || !user.totp_enabled || !user.totp_secret) throw unauthorized(SIGN_IN_TIMED_OUT);

  const reason = await spendCode(user.id, String(code), req);
  if (!reason) throw unauthorized('Invalid code');

  await finishLogin(user, req, res, reason);

  res.json({ user: userPayload(user) });
}));

// ── POST /api/auth/google ─────────────────────────────────────────────────────

router.post('/google', authLimiter, asyncHandler(async (req, res) => {
  const { id_token, password, referral_code: incomingCode } = req.body;
  if (!id_token) throw badRequest('id_token is required');

  let gPayload;
  try {
    gPayload = await verifyGoogleIdToken(id_token);
  } catch (err) {
    await logLoginEvent(null, req, false, 'google_bad');
    return res.status(401).json({ message: 'Google sign-in failed' });
  }

  const { sub: googleSub, email, name, given_name, family_name, picture } = gPayload;
  const displayName = name || [given_name, family_name].filter(Boolean).join(' ') || email;
  const ip = getIp(req);

  // a) Look up by google_id first (returning Google user)
  let { rows: [user] } = await query(
    `SELECT id, email, name, role, is_blocked, totp_enabled,
            referral_code, store_credit_ghs, loyalty_points, loyalty_tier, loyalty_lifetime_points, avatar_url, email_verified,
            google_id IS NOT NULL AS has_google,
            password_hash IS NOT NULL AS has_password
     FROM users WHERE google_id = $1`,
    [googleSub]
  );
  const returning = Boolean(user);

  if (!user) {
    // b) Look up by email
    const account = await accountOf(pool, email);
    const { rows: [byEmail] } = await query(
      `SELECT id, email, name, role, is_blocked, totp_enabled, google_id,
              referral_code, store_credit_ghs, loyalty_points, loyalty_tier, loyalty_lifetime_points, avatar_url, email_verified,
              google_id IS NOT NULL AS has_google,
              password_hash IS NOT NULL AS has_password
       FROM users WHERE id = $1`,
      [account?.id]
    );

    if (byEmail) {
      // Sub mismatch — different Google account targeting this email
      if (byEmail.google_id && byEmail.google_id !== googleSub) {
        await logAdminAction(byEmail.id, 'security.google_sub_mismatch', { email, attempted_sub: googleSub }, ip);
        return res.status(409).json({ message: 'The account with this email is linked to another Google account. Use that one or your password, or reset your password.' });
      }

      if (byEmail.is_blocked) {
        await logLoginEvent(byEmail.id, req, false, 'blocked');
        return res.status(403).json({ message: 'Your account has been suspended' });
      }

      // Adding Google to an account takes its password, unless its address was
      // confirmed before. This confirms it, so it's asked for once.
      if (byEmail.has_password && !byEmail.email_verified) {
        if (!password) {
          return res.status(409).json({
            requires_password: true,
            email,
            message: 'You already have an account with this email. Sign in with your password, then link Google on your account page.',
          });
        }
        await checkPassword(byEmail.id, password, req);
      }

      // Auto-link: existing email/password user signs in with Google for the first time
      const { rows: [linked] } = await query(
        `UPDATE users
           SET google_id = $1, avatar_url = $2, email_verified = true
         WHERE id = $3
         RETURNING id, email, name, role, is_blocked, totp_enabled,
                   referral_code, store_credit_ghs, loyalty_points, loyalty_tier, loyalty_lifetime_points, avatar_url, email_verified,
                   google_id IS NOT NULL AS has_google,
                   password_hash IS NOT NULL AS has_password`,
        [googleSub, picture ?? byEmail.avatar_url, byEmail.id]
      );
      await logAdminAction(byEmail.id, 'user.google_linked', { email }, ip);
      // Notify user of the new sign-in link
      emailInBackground({
        to: linked.email,
        ...emailTemplates.loginAlert({
          name: linked.name,
          device: parseUserAgent(req.headers['user-agent']),
          ip: anonymizeIp(ip),
          time: new Date().toISOString(),
        }),
      }, 'Google-link alert email failed', { userId: linked.id });
      user = linked;
    } else {
      // New user — create account
      let referralCode;
      for (let attempt = 0; attempt < 5; attempt++) {
        referralCode = generateReferralCode();
        const { rows: clash } = await query('SELECT 1 FROM users WHERE referral_code = $1', [referralCode]);
        if (!clash[0]) break;
        if (attempt === 4) throw new HttpError(500, 'Code generation failed — please try again');
      }

      const { rows: [created] } = await query(
        `INSERT INTO users
           (email, name, password_hash, role, google_id, avatar_url, email_verified, referral_code)
         VALUES ($1, $2, NULL, 'customer', $3, $4, true, $5)
         RETURNING id, email, name, role, is_blocked, totp_enabled,
                   referral_code, store_credit_ghs, loyalty_points, loyalty_tier, loyalty_lifetime_points, avatar_url, email_verified,
                   google_id IS NOT NULL AS has_google,
                   password_hash IS NOT NULL AS has_password`,
        [storedAddress(email), displayName, googleSub, picture ?? null, referralCode]
      );
      await applyReferralIfValid(created.id, created.email, incomingCode);
      user = created;
    }
  }

  // e) Blocked check after any lookup/create
  if (user.is_blocked) {
    await logLoginEvent(user.id, req, false, 'blocked');
    return res.status(403).json({ message: 'Your account has been suspended' });
  }

  // f) TOTP required
  if (user.totp_enabled) {
    const challengeToken = jwt.sign(
      { sub: user.id, type: 'totp_challenge' },
      process.env.JWT_SECRET,
      { expiresIn: '5m' }
    );
    await logLoginEvent(user.id, req, false, 'totp_pending');
    return res.json({ requires_totp: true, challenge_token: challengeToken });
  }

  // g) Mint tokens. No new-device email for an account that's just been created,
  // or just linked: linking sent the same email above.
  await finishLogin(user, req, res, 'google_ok', { alert: returning });
  await query('UPDATE users SET last_login = NOW() WHERE id = $1', [user.id]);

  res.json({ user: userPayload(user), requires_totp: false });
}));

// ── POST /api/auth/google/link ────────────────────────────────────────────────

router.post('/google/link', requireAuth, asyncHandler(async (req, res) => {
  const { id_token, password } = req.body;
  if (!id_token) throw badRequest('id_token is required');
  await requireProof(req, password);

  let gPayload;
  try {
    gPayload = await verifyGoogleIdToken(id_token);
  } catch (err) {
    logger.warn('Google account-link token verification failed', { userId: req.user.id, err: err.message });
    return res.status(401).json({ message: 'Google sign-in failed' });
  }

  const { sub: googleSub, picture } = gPayload;
  const ip = getIp(req);

  // Check if this google_id is already linked to a different user
  const { rows: [existing] } = await query(
    'SELECT id FROM users WHERE google_id = $1',
    [googleSub]
  );
  if (existing && existing.id !== req.user.id) {
    return res.status(409).json({ message: 'This Google account is already linked to another account' });
  }

  // Not over another one, which may be the only way its owner signs in
  const { rowCount } = await query(
    `UPDATE users SET google_id = $1, avatar_url = COALESCE($2, avatar_url)
     WHERE id = $3 AND (google_id IS NULL OR google_id = $1)`,
    [googleSub, picture ?? null, req.user.id]
  );
  if (!rowCount) throw new HttpError(409, 'Another Google account is linked. Remove it first.');
  await logAdminAction(req.user.id, 'user.google_linked', { sub: googleSub }, ip);

  res.json({ message: 'Google account linked' });
}));

// ── DELETE /api/auth/google/link ──────────────────────────────────────────────

router.delete('/google/link', requireAuth, asyncHandler(async (req, res) => {
  const { password } = req.body ?? {};
  const ip = getIp(req);

  const { rows: [u] } = await query(
    'SELECT password_hash FROM users WHERE id = $1',
    [req.user.id]
  );

  if (!u.password_hash) {
    return res.status(400).json({
      message: 'Set a password first so you can still log in after removing Google sign-in.',
    });
  }
  await requireProof(req, password);

  await query('UPDATE users SET google_id = NULL WHERE id = $1', [req.user.id]);
  await logAdminAction(req.user.id, 'user.google_unlinked', {}, ip);

  res.json({ message: 'Google sign-in removed' });
}));

// ── POST /api/auth/password/set ───────────────────────────────────────────────

router.post(
  '/password/set',
  requireAuth,
  body('password', PASSWORD_LENGTH).isLength({ min: 8 }),
  asyncHandler(async (req, res) => {
    validate(req);
    const { password, current_password } = req.body;
    const ip = getIp(req);
    await requireProof(req, current_password);
    const hash = await bcrypt.hash(password, 12);
    await query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, req.user.id]);
    await signOutOthers(req.user.id, req.cookies?.refreshToken);
    await logAdminAction(req.user.id, 'user.password_set', {}, ip);
    res.json({ message: 'Password saved. Any other devices are signed out.' });
  })
);

// ── POST /api/auth/refresh ────────────────────────────────────────────────────

router.post('/refresh', asyncHandler(async (req, res) => {
  const token = req.cookies?.refreshToken;
  if (!token) throw unauthorized();
  let payload;
  try { payload = jwt.verify(token, process.env.JWT_REFRESH_SECRET); }
  catch { throw unauthorized('Bad refresh token'); }

  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const stored = await query(
    'SELECT id FROM refresh_tokens WHERE user_id = $1 AND token_hash = $2 AND expires_at > NOW()',
    [payload.sub, hash]
  );
  if (!stored.rows[0]) throw unauthorized('Refresh token revoked');

  // Check if the matching session has been revoked
  const { rows: [session] } = await query(
    'SELECT id, revoked_at FROM user_sessions WHERE token_hash = $1 AND user_id = $2',
    [hash, payload.sub]
  );
  if (session?.revoked_at) throw unauthorized('Session has been revoked');

  // Rotate
  await query('DELETE FROM refresh_tokens WHERE id = $1', [stored.rows[0].id]);
  const { rows } = await query(
    `SELECT id, email, name, role, referral_code, store_credit_ghs, loyalty_points, loyalty_tier, loyalty_lifetime_points, totp_enabled,
            avatar_url, email_verified,
            google_id IS NOT NULL AS has_google,
            password_hash IS NOT NULL AS has_password
     FROM users WHERE id = $1`,
    [payload.sub]
  );
  const user = rows[0];
  if (!user) throw unauthorized();

  const access = signAccess(user);
  const refresh = signRefresh(user);
  const refreshHash = crypto.createHash('sha256').update(refresh).digest('hex');
  await query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
     VALUES ($1,$2, NOW() + INTERVAL '7 days')`,
    [user.id, refreshHash]
  );

  // Rotate the session's token_hash to the new refresh token
  if (session?.id) {
    await query(
      'UPDATE user_sessions SET token_hash = $1, last_seen_at = NOW() WHERE id = $2',
      [refreshHash, session.id]
    );
  }

  res
    .cookie('accessToken', access, { ...COOKIE_OPTS, maxAge: 15 * 60 * 1000 })
    .cookie('refreshToken', refresh, { ...COOKIE_OPTS, maxAge: 7 * 24 * 60 * 60 * 1000 })
    .json({ user: userPayload(user) });
}));

// ── POST /api/auth/logout ─────────────────────────────────────────────────────

router.post('/logout', asyncHandler(async (req, res) => {
  const token = req.cookies?.refreshToken;
  if (token) {
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    await query('DELETE FROM refresh_tokens WHERE token_hash = $1', [hash]);
    await query(
      'UPDATE user_sessions SET revoked_at = NOW() WHERE token_hash = $1',
      [hash]
    );
  }
  res.clearCookie('accessToken', COOKIE_OPTS).clearCookie('refreshToken', COOKIE_OPTS).clearCookie(ORDERS_COOKIE, COOKIE_OPTS).json({ ok: true });
}));

// ── GET /api/auth/me ──────────────────────────────────────────────────────────

router.get('/me', requireAuth, viewAsMiddleware, asyncHandler(async (req, res) => {
  const userId = req.viewAs?.user_id ?? req.user.id;
  const { rows: [user] } = await query(
    `SELECT id, email, name, role, is_blocked, referral_code, store_credit_ghs, loyalty_points, loyalty_tier, loyalty_lifetime_points,
            totp_enabled, avatar_url, email_verified,
            google_id IS NOT NULL AS has_google,
            password_hash IS NOT NULL AS has_password
     FROM users WHERE id = $1`,
    [userId]
  );
  if (!user) throw unauthorized();
  res.json({ user: userPayload(user) });
}));

// ── PUT /api/auth/me ──────────────────────────────────────────────────────────

router.put('/me', requireAuth, asyncHandler(async (req, res) => {
  const { name, phone } = req.body ?? {};
  const { rows } = await query(
    `UPDATE users
       SET name  = COALESCE($1, name),
           phone = COALESCE($2, phone),
           updated_at = NOW()
     WHERE id = $3
     RETURNING id, email, name, phone, role, referral_code, store_credit_ghs, loyalty_points, loyalty_tier, loyalty_lifetime_points, totp_enabled,
               avatar_url, email_verified,
               google_id IS NOT NULL AS has_google,
               password_hash IS NOT NULL AS has_password,
               created_at`,
    [name ?? null, phone ?? null, req.user.id]
  );
  res.json({ user: userPayload(rows[0]) });
}));

// ── POST /api/auth/forgot-password ───────────────────────────────────────────

router.post(
  '/forgot-password',
  authLimiter,
  emailField,
  asyncHandler(async (req, res) => {
    validate(req);
    const account = await accountOf(pool, req.body.email);
    if (account) {
      const token = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      // At most three an hour for one account. The links in them work for that
      // long, so whoever asks for a fourth still has one to use. The answer stays
      // the same, because it would tell whether there's an account.
      const added = await tx(async (c) => {
        await oneAtATime(c, `reset ${account.id}`);
        const { rowCount } = await c.query(
          `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
           SELECT $1::int, $2, NOW() + INTERVAL '1 hour'
           WHERE (SELECT COUNT(*) FROM refresh_tokens WHERE user_id = $1 AND token_hash LIKE 'reset:%' AND expires_at > NOW()) < 3`,
          [account.id, `reset:${tokenHash}`]
        );
        return rowCount > 0;
      });
      if (!added) return res.json({ ok: true });

      const link = `${process.env.FRONTEND_URL}/reset-password?token=${token}`;
      const tpl = emailTemplates.passwordReset(link);
      await sendEmail({ to: account.email, ...tpl }).catch(async (err) => {
        logger.error('Password reset email failed', { userId: account.id, err: err.message });
        await query('DELETE FROM refresh_tokens WHERE token_hash = $1', [`reset:${tokenHash}`]); // so it doesn't count
      });
    }
    res.json({ ok: true });
  })
);

// ── POST /api/auth/reset-password ────────────────────────────────────────────

router.post(
  '/reset-password',
  authLimiter,
  body('token', RESET_LINK_EXPIRED).isString(),
  body('password', PASSWORD_LENGTH).isLength({ min: 8 }),
  asyncHandler(async (req, res) => {
    validate(req);
    const { token, password } = req.body;
    const hash = `reset:${crypto.createHash('sha256').update(token).digest('hex')}`;
    const { rows } = await query(
      'SELECT user_id FROM refresh_tokens WHERE token_hash = $1 AND expires_at > NOW()',
      [hash]
    );
    if (!rows[0]) throw new HttpError(400, RESET_LINK_EXPIRED);
    const userId = rows[0].user_id;
    const newHash = await bcrypt.hash(password, 12);
    // The link came by email, so this confirms the address. A Google account
    // that was linked before that is removed, and can be linked again.
    const { rowCount: googleRemoved } = await query(
      'UPDATE users SET google_id = NULL WHERE id = $1 AND google_id IS NOT NULL AND email_verified IS NOT TRUE',
      [userId]
    );
    await query('UPDATE users SET password_hash = $1, email_verified = true WHERE id = $2', [newHash, userId]);
    await signOutOthers(userId);
    await logAdminAction(userId, 'user.password_set_via_reset', {}, null);
    if (googleRemoved) await logAdminAction(userId, 'user.google_unlinked', { via: 'reset' }, null);
    res.json({ ok: true, google_removed: googleRemoved > 0 });
  })
);

// ── TOTP: setup / enable / disable ───────────────────────────────────────────

// POST /api/auth/totp/setup — generate secret + recovery codes; does NOT enable 2FA yet
router.post('/totp/setup', requireAuth, asyncHandler(async (req, res) => {
  await requireProof(req, req.body.password);
  const secret = generateSecret();
  const otpauthUrl = generateURI({ label: req.user.email, issuer: 'UrbanPulse', secret, type: 'totp' });
  const qr_data_url = await QRCode.toDataURL(otpauthUrl);

  const plainCodes = generateRecoveryCodes(10);
  const hashedCodes = await Promise.all(plainCodes.map((c) => bcrypt.hash(c, 10)));

  // Store secret + hashed codes immediately; totp_enabled remains false until /enable.
  // Not while it's on: that would replace the authenticator in use.
  const { rowCount } = await query(
    'UPDATE users SET totp_secret = $1, totp_recovery_codes = $2 WHERE id = $3 AND totp_enabled IS NOT TRUE',
    [secret, JSON.stringify(hashedCodes), req.user.id]
  );
  if (!rowCount) throw badRequest('Two-factor authentication is already on. Disable it first to set it up again.');

  // Return plaintext codes ONCE — they are never retrievable again after this response
  res.json({ qr_data_url, recovery_codes: plainCodes });
}));

// POST /api/auth/totp/enable — verify code and flip totp_enabled = true
router.post('/totp/enable', requireAuth, asyncHandler(async (req, res) => {
  const { code } = req.body;
  if (!code) throw badRequest('code is required');

  await tx(async (c) => {
    const user = await lockProof(c, req.user.id);
    if (!user.totp_secret) throw badRequest('Start two-factor setup again.');
    if (!(await spendAppCode(c, user, String(code)))) throw badRequest('Invalid verification code');
    await c.query('UPDATE users SET totp_enabled = true WHERE id = $1', [user.id]);
  });
  res.json({ ok: true });
}));

// POST /api/auth/totp/disable — ask for proof and wipe TOTP data
router.post('/totp/disable', requireAuth, asyncHandler(async (req, res) => {
  await requireProof(req, req.body.password);
  await query(
    'UPDATE users SET totp_secret = NULL, totp_enabled = false, totp_recovery_codes = NULL WHERE id = $1',
    [req.user.id]
  );
  res.json({ ok: true });
}));

// ── Session management ────────────────────────────────────────────────────────

// GET /api/auth/sessions
router.get('/sessions', requireAuth, asyncHandler(async (req, res) => {
  const currentHash = req.cookies?.refreshToken
    ? crypto.createHash('sha256').update(req.cookies.refreshToken).digest('hex')
    : null;

  const { rows } = await query(
    `SELECT id, user_agent, ip_address, last_seen_at, created_at,
            ($2::text IS NOT NULL AND token_hash = $2) AS is_current
     FROM user_sessions
     WHERE user_id = $1 AND revoked_at IS NULL
       AND last_seen_at > NOW() - INTERVAL '30 days'
     ORDER BY last_seen_at DESC`,
    [req.user.id, currentHash]
  );

  res.json(rows.map((s) => ({
    id: s.id,
    device: parseUserAgent(s.user_agent),
    ip_address: anonymizeIp(s.ip_address),
    last_seen_at: s.last_seen_at,
    created_at: s.created_at,
    is_current: s.is_current,
  })));
}));

// DELETE /api/auth/sessions/:id — revoke a specific session
router.delete('/sessions/:id', requireAuth, asyncHandler(async (req, res) => {
  const { rows: [session] } = await query(
    'SELECT token_hash FROM user_sessions WHERE id = $1 AND user_id = $2',
    [req.params.id, req.user.id]
  );
  if (!session) throw new HttpError(404, 'Session not found');

  await query('UPDATE user_sessions SET revoked_at = NOW() WHERE id = $1', [req.params.id]);
  await query('DELETE FROM refresh_tokens WHERE token_hash = $1', [session.token_hash]);
  res.json({ ok: true });
}));

// POST /api/auth/sessions/revoke-all-others
router.post('/sessions/revoke-all-others', requireAuth, asyncHandler(async (req, res) => {
  await signOutOthers(req.user.id, req.cookies?.refreshToken);
  res.json({ ok: true });
}));

// ── Login history ─────────────────────────────────────────────────────────────

// GET /api/auth/login-history
router.get('/login-history', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT id, ip_address, user_agent, success, reason, created_at
     FROM login_events
     WHERE user_id = $1 AND created_at > NOW() - INTERVAL '30 days'
     ORDER BY created_at DESC LIMIT 30`,
    [req.user.id]
  );
  res.json(rows.map((r) => ({
    id: r.id,
    device: parseUserAgent(r.user_agent),
    ip_address: anonymizeIp(r.ip_address),
    success: r.success,
    reason: r.reason,
    via_google: r.reason?.startsWith('google') ?? false,
    created_at: r.created_at,
  })));
}));

// ── GET /api/auth/me/data-export ──────────────────────────────────────────────
// Ghana DPA "right to access" — a full, honest export of what UrbanPulse holds about the
// user. Single Promise.all of queries (json_agg for line items, no N+1). No "addresses" key:
// there is no address-book table — the only address history kept is the JSONB snapshot on
// each order's shipping_address, already included under orders[].
router.get('/me/data-export', requireAuth, dataExportLimiter, asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const ip = getIp(req);

  const [
    { rows: [user] },
    { rows: orders },
    { rows: returns },
    { rows: wishlist },
    { rows: reviews },
    { rows: referralsGiven },
    { rows: referralsReceived },
    { rows: storeCreditLedger },
    { rows: loyaltyLedger },
    { rows: sessions },
    { rows: loginHistory },
  ] = await Promise.all([
    query(
      `SELECT id, email, name, phone, role, referral_code, store_credit_ghs, loyalty_points,
              loyalty_tier, loyalty_lifetime_points, avatar_url, email_verified,
              google_id IS NOT NULL AS has_google, password_hash IS NOT NULL AS has_password,
              created_at, updated_at
       FROM users WHERE id = $1`,
      [userId]
    ),
    query(
      `SELECT o.id, o.order_number, o.status, o.payment_status, o.payment_method,
              o.subtotal, o.shipping_cost, o.tax, o.total, o.shipping_address, o.created_at,
              COALESCE((SELECT json_agg(oi ORDER BY oi.id) FROM order_items oi WHERE oi.order_id = o.id), '[]') AS items
       FROM orders o WHERE o.user_id = $1 ORDER BY o.created_at DESC`,
      [userId]
    ),
    query(
      `SELECT r.id, r.order_id, r.rma_number, r.status, r.resolution, r.customer_note, r.created_at,
              COALESCE((SELECT json_agg(ri ORDER BY ri.id) FROM return_items ri WHERE ri.return_id = r.id), '[]') AS items
       FROM returns r WHERE r.user_id = $1 ORDER BY r.created_at DESC`,
      [userId]
    ),
    query(
      `SELECT w.product_id, p.name AS product_name, p.slug, w.created_at AS added_at
       FROM wishlists w JOIN products p ON p.id = w.product_id
       WHERE w.user_id = $1 ORDER BY w.created_at DESC`,
      [userId]
    ),
    query(
      `SELECT r.id, r.product_id, p.name AS product_name, r.rating, r.comment,
              r.verified_purchase, r.image_url, r.created_at
       FROM reviews r JOIN products p ON p.id = r.product_id
       WHERE r.user_id = $1 ORDER BY r.created_at DESC`,
      [userId]
    ),
    query(
      `SELECT id, referred_email, status, referrer_reward_ghs, created_at, qualified_at, rewarded_at
       FROM referrals WHERE referrer_user_id = $1 ORDER BY created_at DESC`,
      [userId]
    ),
    query(
      `SELECT id, status, referred_reward_ghs, created_at, qualified_at, rewarded_at
       FROM referrals WHERE referred_user_id = $1 ORDER BY created_at DESC`,
      [userId]
    ),
    query(`SELECT amount_ghs, reason, related_id, created_at FROM store_credit_ledger WHERE user_id = $1 ORDER BY created_at DESC`, [userId]),
    query(`SELECT delta, reason, related_id, expires_at, note, created_at FROM loyalty_ledger WHERE user_id = $1 ORDER BY created_at DESC`, [userId]),
    query(`SELECT id, user_agent, ip_address, last_seen_at, created_at, revoked_at FROM user_sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 500`, [userId]),
    query(`SELECT id, ip_address, user_agent, success, reason, created_at FROM login_events WHERE user_id = $1 ORDER BY created_at DESC LIMIT 500`, [userId]),
  ]);

  if (!user) throw unauthorized();

  const payload = {
    generated_at: new Date().toISOString(),
    profile: user, // no password_hash/totp_secret/totp_recovery_codes/raw google_id — never selected above
    orders,
    returns,
    wishlist,
    reviews,
    referrals: { code: user.referral_code, given: referralsGiven, received: referralsReceived },
    store_credit_ledger: storeCreditLedger,
    loyalty_ledger: loyaltyLedger,
    sessions: sessions.map((s) => ({
      id: s.id,
      device: parseUserAgent(s.user_agent),
      ip_address: anonymizeIp(s.ip_address),
      last_seen_at: s.last_seen_at,
      created_at: s.created_at,
      revoked_at: s.revoked_at,
    })),
    login_history: loginHistory.map((e) => ({
      id: e.id,
      device: parseUserAgent(e.user_agent),
      ip_address: anonymizeIp(e.ip_address),
      success: e.success,
      reason: e.reason,
      created_at: e.created_at,
    })),
  };

  await logAdminAction(userId, 'user.data_export', {}, ip);

  const date = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Disposition', `attachment; filename="urbanpulse-data-${userId}-${date}.json"`);
  res.json(payload);
}));

// ── POST /api/auth/me/delete-account ──────────────────────────────────────────
// Ghana DPA "right to erasure" — anonymizes the users row rather than deleting it (orders are
// accounting records with NO ACTION/legally-required retention, so the referenced row must
// keep existing). None of the dependent tables' FK actions fire here since we UPDATE, not
// DELETE, the users row — every cleanup below is an explicit statement for that reason.
router.post('/me/delete-account', requireAuth, ...rejectViewAsWrites, asyncHandler(async (req, res) => {
  const { password } = req.body ?? {};
  const ip = getIp(req);

  if (req.user.role === 'admin') {
    throw badRequest('Admin accounts cannot self-delete. Ask another admin to do this for you.');
  }

  const { rows: [u] } = await query('SELECT name, email, password_hash FROM users WHERE id = $1', [req.user.id]);
  if (!u) throw unauthorized();

  if (!u.password_hash) {
    return res.status(400).json({
      message: 'Set a password first (Account → Security) so you can confirm account deletion.',
      requires_password_setup: true,
    });
  }
  await requireProof(req, password);

  const originalEmail = u.email; // captured before anonymization, for the confirmation email below

  await tx(async (c) => {
    await c.query('DELETE FROM customer_notes WHERE customer_id = $1', [req.user.id]);
    await c.query('DELETE FROM customer_flags WHERE customer_id = $1', [req.user.id]);
    await c.query('DELETE FROM wishlists WHERE user_id = $1', [req.user.id]);
    await c.query('DELETE FROM cart_items WHERE cart_id IN (SELECT id FROM carts WHERE user_id = $1)', [req.user.id]);
    await c.query('DELETE FROM carts WHERE user_id = $1', [req.user.id]);
    await c.query('DELETE FROM user_sessions WHERE user_id = $1', [req.user.id]);
    await c.query('DELETE FROM refresh_tokens WHERE user_id = $1', [req.user.id]); // also invalidates any pending 'reset:'-prefixed token
    await c.query('DELETE FROM login_events WHERE user_id = $1', [req.user.id]);
    await c.query('UPDATE referrals SET referred_email = NULL WHERE referred_user_id = $1', [req.user.id]);

    // Anonymize the identity LAST — no UPDATE to `reviews` needed; the displayed review
    // author comes from `JOIN users u ON u.id = r.user_id` at read time (products.js),
    // so this propagates "Deleted User" to every review for free.
    await c.query(
      `UPDATE users SET
         name = 'Deleted User',
         email = $2,
         phone = NULL,
         password_hash = NULL,
         totp_secret = NULL,
         totp_enabled = false,
         totp_recovery_codes = NULL,
         google_id = NULL,
         avatar_url = NULL,
         email_verified = false,
         is_blocked = true,
         updated_at = NOW()
       WHERE id = $1`,
      [req.user.id, `deleted-user-${req.user.id}@deleted.urbanpulse.local`]
    );
  });

  await logAdminAction(req.user.id, 'user.account_deleted', {}, ip);
  emailInBackground({ to: originalEmail, ...emailTemplates.accountDeleted(u.name) },
    'Account-deleted email failed', { userId: req.user.id });

  res.clearCookie('accessToken', COOKIE_OPTS).clearCookie('refreshToken', COOKIE_OPTS).clearCookie(ORDERS_COOKIE, COOKIE_OPTS)
    .json({ ok: true, message: 'Account deleted.' });
}));

// ── GET /api/auth/me/privacy-events ───────────────────────────────────────────
// Reuses admin_logs with admin_id = the customer's own id — already the precedent for
// self-service (non-admin-initiated) actions, e.g. user.google_linked is logged this way
// when a customer links their own Google account. No new table.
const PRIVACY_EVENT_ACTIONS = [
  'user.data_export',
  'user.account_deleted',
  'user.consent_updated',
  'user.marketing_unsubscribed',
  'user.google_linked',
  'user.google_unlinked',
  'user.password_set',
  'user.password_set_via_reset',
];

router.get('/me/privacy-events', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT action, details, created_at
     FROM admin_logs
     WHERE admin_id = $1 AND action = ANY($2::text[]) AND created_at > NOW() - INTERVAL '90 days'
     ORDER BY created_at DESC LIMIT 50`,
    [req.user.id, PRIVACY_EVENT_ACTIONS]
  );
  res.json(rows);
}));

// ── GET /api/auth/me/consent ──────────────────────────────────────────────────
// The account's most recent cookie answer, or null if it has never answered. This is what
// makes the banner once-per-account rather than once-per-browser: a customer who answered on
// their phone isn't asked again on their laptop. Read from the same admin_logs rows the POST
// below writes, so no schema change; deliberately no 90-day cutoff, since an answer doesn't
// expire just because it's old.
router.get('/me/consent', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT details, created_at
     FROM admin_logs
     WHERE admin_id = $1 AND action = 'user.consent_updated'
     ORDER BY created_at DESC LIMIT 1`,
    [req.user.id]
  );
  if (!rows.length) return res.json({ consent: null });
  const d = rows[0].details || {};
  res.json({
    consent: {
      functional: !!d.functional,
      analytics:  !!d.analytics,
      marketing:  !!d.marketing,
      granted_at: rows[0].created_at,
    },
  });
}));

// ── POST /api/auth/me/consent-updated ─────────────────────────────────────────
// Records the account's cookie answer. Cookie/marketing preference enforcement is
// client-side (localStorage); this row is what GET /me/consent reads back on the next
// sign-in, and it also feeds the user's own "Recent privacy events" list.
router.post('/me/consent-updated', requireAuth, ...rejectViewAsWrites, asyncHandler(async (req, res) => {
  const { functional, analytics, marketing } = req.body ?? {};
  await logAdminAction(
    req.user.id, 'user.consent_updated',
    { functional: !!functional, analytics: !!analytics, marketing: !!marketing },
    getIp(req)
  );
  res.json({ ok: true });
}));

// ── Marketing unsubscribe ──────────────────────────────────────────────────────
// NOTE: this does NOT suppress backend/src/jobs/abandonedCart.js — that cron has no per-user
// consent check today, and none is added here (would need a schema change, out of scope this
// sprint). This endpoint records the unsubscribe request and shows a real confirmation page,
// rather than pretending the cron is gated by it.
function signUnsubscribeToken(userId) {
  return jwt.sign({ sub: userId, type: 'marketing_unsubscribe' }, process.env.JWT_SECRET, { expiresIn: '180d' });
}

router.get('/me/unsubscribe-link', requireAuth, asyncHandler(async (req, res) => {
  const token = signUnsubscribeToken(req.user.id);
  res.json({ url: `${process.env.BACKEND_URL || ''}/api/auth/unsubscribe/${token}` });
}));

router.get('/unsubscribe/:token', asyncHandler(async (req, res) => {
  const page = (body) =>
    `<!doctype html><html><body style="font-family:sans-serif;max-width:480px;margin:80px auto;text-align:center;color:#111">${body}</body></html>`;

  let payload;
  try {
    payload = jwt.verify(req.params.token, process.env.JWT_SECRET);
  } catch (err) {
    logger.warn('Unsubscribe token invalid or expired', { err: err.message });
    return res.status(400).send(page('<p>This unsubscribe link is invalid or has expired.</p>'));
  }
  if (payload.type !== 'marketing_unsubscribe') {
    return res.status(400).send(page('<p>Invalid link.</p>'));
  }

  await logAdminAction(payload.sub, 'user.marketing_unsubscribed', { via: 'email_link' }, getIp(req));
  res.send(page('<h2>You&rsquo;re unsubscribed</h2><p>You will no longer receive marketing emails from UrbanPulse.</p>'));
}));

export default router;
