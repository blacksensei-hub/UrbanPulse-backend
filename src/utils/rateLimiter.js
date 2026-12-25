// How much one internet address can ask for. Phones on the same mobile network
// share a few addresses, and so do the people in one office or hostel, so these
// leave room for a crowd: they're there to stop a script.

import rateLimit from 'express-rate-limit';

// Everything together. A page takes about five requests, so this is some 240
// pages a minute.
export const generalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 1200,
  message: { error: 'Too many requests from your connection. Try again in a minute.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Signing in, opening an account and resetting a password. Signing in right
// doesn't count. The limits for one account are in routes/auth.js.
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 50,
  skipSuccessfulRequests: true,
  // A new account and a reset email always count.
  requestWasSuccessful: (req, res) => res.statusCode < 400 && !['/register', '/forgot-password'].includes(req.route?.path),
  message: { error: 'Too many attempts. Try again in 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

export const adminLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
});

// Order tracking by number + phone/email. Only look-ups that find nothing count:
// customers who find their order leave the others' tries alone, and guessing one
// stays pointless.
export const lookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 50,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many tries from your connection. Try again in 15 minutes.' },
});

// "Notify me" sign-ups. Each can cost a text message later on.
export const alertLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests from your connection. Try again in a few minutes.' },
});

// Drop list sign-ups.
export const dropLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many sign-ups from your connection. Try again in a few minutes.' },
});

// Order ids for orders about to be placed: each is used up, whether or not the
// order follows. Above this, orders are placed without one (utils/orderAttempt.js).
export const attemptLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests from your connection. Try again in a few minutes.' },
});

// Anonymous page-view counts. Above this they aren't counted, and nobody notices.
export const statsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 90,
  standardHeaders: true,
  legacyHeaders: false,
});

// Keyed by authenticated user id, not IP — must be mounted AFTER requireAuth so
// req.user.id is populated when keyGenerator runs.
export const dataExportLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 1,
  keyGenerator: (req) => String(req.user.id),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'You can request a data export once per hour.' },
});
