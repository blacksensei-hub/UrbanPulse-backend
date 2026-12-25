// Scheduled jobs, run by calling these endpoints. On Vercel the API isn't a
// long-running process, so node-cron (jobs/index.js) never fires there.
// Instead Vercel's Cron Jobs call these with GET, once a day each, at the
// times in vercel.json (UTC, which is Ghana time). The free plan allows no
// more than once a day, and starts a job at any minute within its hour. The
// scheduled-jobs GitHub workflow calls them with POST, for a run by hand.
//
// Every call must carry `Authorization: Bearer <CRON_SECRET>`, which Vercel
// adds by itself; without CRON_SECRET set on the server, they all refuse.
// Vercel can miss a run or deliver one twice, so every job picks up whatever
// is waiting, and doing it again changes nothing.
import crypto from 'crypto';
import express from 'express';
import { asyncHandler } from '../utils/helpers.js';
import { runOrderExpiryJob } from '../jobs/orderExpiry.js';
import { runStuckRefundsJob } from '../jobs/stuckRefunds.js';
import { runAbandonedCartJob } from '../jobs/abandonedCart.js';
import { runLoyaltyExpireJob } from '../jobs/loyaltyExpire.js';
import { notifyBackInStock } from '../utils/stockAlerts.js';

const router = express.Router();

router.use((req, res, next) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ error: 'Scheduled jobs are not set up on this server' });
  const given = Buffer.from((req.get('authorization') ?? '').replace(/^Bearer\s+/i, ''));
  const expected = Buffer.from(secret);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return res.status(401).json({ error: 'Not allowed' });
  }
  next();
});

function job(path, run) {
  const handler = asyncHandler(async (_req, res) => { res.json(await run()); });
  router.route(path).get(handler).post(handler);
}

// For days when nobody visits: while people shop, overdue orders are released
// as they do (middleware/releaseOverdue.js). Then it tells everyone who is
// still waiting for a size that's in stock, also when an order couldn't be
// released, and also about earlier ones whose message couldn't be sent. Last,
// it finishes the refunds that were left halfway. Each runs whatever happens to
// the others, and the run fails if one of them did.
job('/expire-orders', async () => {
  try {
    return await runOrderExpiryJob();
  } finally {
    try {
      await notifyBackInStock();
    } finally {
      await runStuckRefundsJob();
    }
  }
});

// These two keep the switches they had under node-cron.
job('/abandoned-cart', () => (process.env.ENABLE_CART_RECOVERY === 'true'
  ? runAbandonedCartJob() : { skipped: 'ENABLE_CART_RECOVERY is off' }));
job('/loyalty-expire', () => (process.env.ENABLE_LOYALTY_EXPIRY === 'true'
  ? runLoyaltyExpireJob() : { skipped: 'ENABLE_LOYALTY_EXPIRY is off' }));

export default router;
