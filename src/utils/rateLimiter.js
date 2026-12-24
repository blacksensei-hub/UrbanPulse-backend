import rateLimit from 'express-rate-limit';

export const generalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
});

// Signing in, opening an account and resetting a password, per address. Many
// customers can share one, on mobile data for example, so signing in right
// doesn't count and there's room for the rest. The limits for one account are in
// routes/auth.js.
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

// Order tracking by number + phone/email: slow enough that guessing order
// numbers is pointless.
export const lookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many lookups. Try again in a few minutes.' },
});

// "Notify me" sign-ups.
export const alertLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Try again shortly.' },
});

// Drop list sign-ups.
export const dropLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many sign-ups from here. Try again in a few minutes.' },
});

// Anonymous page-view counts: generous (every page), but capped per IP.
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
