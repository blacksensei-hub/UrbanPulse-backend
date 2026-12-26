// Takes up refunds the server stopped in the middle of (utils/paystackRefunds.js),
// so that none is forgotten: each is sent after all, unless Paystack has it
// already, or else waits on the admin's Today page.
//
// Shoppers keep this going, as they do the release of unpaid orders
// (middleware/releaseOverdue.js), and Vercel runs it once a day for days when
// nobody visits (routes/cron.js).
import { query } from '../db/index.js';
import { resumeRefund, STUCK_AFTER_MINUTES } from '../utils/paystackRefunds.js';
import { logger } from '../utils/logger.js';

export async function runStuckRefundsJob({ limit = 10 } = {}) {
  // The second kind is from before December 2026, when an automatic refund
  // wasn't written down until it was done.
  const { rows } = await query(
    `SELECT order_id, id AS refund_id FROM order_edits
      WHERE field = 'refunding' AND created_at < LOCALTIMESTAMP - make_interval(mins => $1)
      UNION ALL
     SELECT o.id, NULL FROM orders o
      WHERE o.payment_status = 'refunding'
        AND NOT EXISTS (SELECT 1 FROM order_edits e WHERE e.order_id = o.id AND e.field = 'refunding')
      LIMIT $2`,
    [STUCK_AFTER_MINUTES, limit]
  );
  let failure = null;
  for (const { order_id: orderId, refund_id: refundId } of rows) {
    try {
      await resumeRefund(orderId, refundId);
    } catch (err) {
      failure ??= err;
    }
  }
  if (rows.length) logger.info('Stuck refunds', { taken_up: rows.length });
  // One of them failing doesn't stop the others, but the run still fails.
  if (failure) throw failure;
}
