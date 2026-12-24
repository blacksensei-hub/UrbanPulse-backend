import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { query } from '../db/index.js';
import { asyncHandler, unauthorized, forbidden } from '../utils/helpers.js';
import { findSignIn } from '../utils/signIns.js';

const verify = (token, secret) =>
  new Promise((resolve, reject) =>
    jwt.verify(token, secret, (err, payload) => (err ? reject(err) : resolve(payload)))
  );

async function account(id) {
  const { rows: [user] } = await query(
    'SELECT id, email, name, role, is_blocked, referral_code, store_credit_ghs, totp_enabled FROM users WHERE id = $1',
    [id]
  );
  return user && !user.is_blocked ? user : null;
}

// The account a request is signed in to, or null. JWT_SECRET signs other tokens
// too, such as unsubscribe links and the step before a two-step code. Only a
// finished sign-in's has a role, so only that one counts here.
async function loadUser(req) {
  const token = req.cookies?.accessToken || req.headers.authorization?.replace(/^Bearer\s+/i, '');
  const payload = token && await verify(token, process.env.JWT_SECRET).catch(() => null);
  return payload && 'role' in payload ? account(payload.sub) : null;
}

export const requireAuth = asyncHandler(async (req, _res, next) => {
  const user = await loadUser(req);
  if (!user) throw unauthorized('Please sign in');
  req.user = user;
  next();
});

// For pages that work with an account and without one. An access token lasts 15
// minutes. The refresh token beside it lasts 7 days and still says who this is,
// so they get a new access token along with the answer. Without that, a customer
// who paused for a while would count as a guest: their bag would look empty, and
// their order wouldn't be in their account.
//
// (requireAuth leaves this to the shop, which renews both on its 401.)
export const optionalAuth = asyncHandler(async (req, res, next) => {
  req.user = await loadUser(req);
  if (!req.user) {
    const signIn = await findSignIn(req.cookies?.refreshToken);
    req.user = signIn && await account(signIn.user_id);
    if (req.user) res.cookie('accessToken', signAccess(req.user), ACCESS_COOKIE);
  }
  next();
});

export const requireAdmin = (req, _res, next) => {
  if (!req.user) return next(unauthorized());
  if (req.user.role !== 'admin') return next(forbidden('Admin access required'));
  next();
};

// The role marks this token as a sign-in, for loadUser. What someone may do goes
// by the role in the database, which is read again on every request.
export function signAccess(user) {
  return jwt.sign({ sub: user.id, role: user.role }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '15m',
  });
}
// No two are the same, not even from the same second: they tell an account's
// devices apart.
export function signRefresh(user) {
  return jwt.sign({ sub: user.id }, process.env.JWT_REFRESH_SECRET, {
    expiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d',
    jwtid: crypto.randomUUID(),
  });
}

export const COOKIE_OPTS = {
  httpOnly: true,
  // 'none' is required in production because the frontend and backend are deployed as
  // separate sites (different subdomains under vercel.app, which is on the Public Suffix
  // List) — SameSite=Lax cookies are never attached to cross-site fetch/XHR requests, only
  // top-level navigations. Locally frontend/backend share an origin via the dev proxy, so
  // 'lax' still works there and doesn't require HTTPS.
  sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
  secure: process.env.NODE_ENV === 'production',
  path: '/',
};
export const ACCESS_COOKIE = { ...COOKIE_OPTS, maxAge: 15 * 60 * 1000 };
export const REFRESH_COOKIE = { ...COOKIE_OPTS, maxAge: 7 * 24 * 60 * 60 * 1000 };

export const viewAsMiddleware = async (req, _res, next) => {
  const token = req.headers['x-view-as-token'];
  if (!token) return next();
  try {
    const payload = await verify(token, process.env.JWT_SECRET);
    if (payload.mode === 'view-as') {
      req.viewAs = { user_id: payload.impersonating_user_id, admin_id: payload.admin_id };
    }
  } catch {
    // expired or invalid — silently ignore
  }
  next();
};

export const rejectViewAsWrites = [
  viewAsMiddleware,
  (req, _res, next) => {
    if (req.viewAs) return next(forbidden('Writes are not allowed in view-as mode'));
    next();
  },
];
