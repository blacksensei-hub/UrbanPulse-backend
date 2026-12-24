import { query } from '../db/index.js';
import { sendEmail, emailTemplates } from './email.js';
import { sendSMS, smsTemplates } from './sms.js';
import { logger } from './logger.js';

import { siteUrl as frontendUrl } from './site.js';

// Postgres "relation does not exist": the migration hasn't been run yet.
export const isMissingTable = (err) => err?.code === '42P01' || err?.code === '42703';

/**
 * Tell everyone waiting on a size that has come back into stock, once.
 *
 * Runs after any successful admin write (see the hook in routes/admin.js)
 * rather than inside each of the ~10 places stock can change (edits,
 * adjustments, CSV import, return restocks, pre-order release), so no path
 * can be missed. Also after unpaid orders gave their stock back
 * (middleware/releaseOverdue.js), and once a day (routes/cron.js). It's one
 * indexed query when nobody is waiting.
 *
 * An alert is marked before it's sent, not after: two runs can overlap, and
 * nobody should be told twice. If it can't be sent, the mark comes off again
 * and the next run tries it.
 */
export async function notifyBackInStock({ limit = 100 } = {}) {
  let rows;
  try {
    ({ rows } = await query(
      `WITH marked AS (
         UPDATE stock_alerts SET notified_at = NOW()
          WHERE id IN (
            SELECT a.id FROM stock_alerts a
              JOIN product_variants pv ON pv.id = a.variant_id
              JOIN products p ON p.id = a.product_id
             WHERE a.notified_at IS NULL AND pv.stock > 0 AND p.is_active = true
             ORDER BY a.created_at
             LIMIT $1
             FOR UPDATE OF a SKIP LOCKED)
         RETURNING id, email, phone, variant_id, product_id)
       SELECT marked.id, marked.email, marked.phone, p.name, p.slug, p.images, pv.size, pv.color
         FROM marked
         JOIN product_variants pv ON pv.id = marked.variant_id
         JOIN products p ON p.id = marked.product_id`,
      [limit],
    ));
  } catch (err) {
    if (isMissingTable(err)) return 0;
    throw err;
  }
  if (!rows.length) return 0;

  let sent = 0;
  await Promise.allSettled(rows.map(async (a) => {
    const payload = { productName: a.name, slug: a.slug, size: a.size, color: a.color, image: a.images?.[0] };
    let ok = false;
    if (a.email) {
      try { await sendEmail({ to: a.email, ...emailTemplates.backInStock(payload) }); ok = true; }
      catch (err) { logger.error('back-in-stock email failed', { alertId: a.id, err: err.message }); }
    }
    if (a.phone) {
      try {
        await sendSMS({ to: a.phone, message: smsTemplates.backInStock({ productName: a.name, size: a.size, url: `${frontendUrl()}/products/${a.slug}` }) });
        ok = true;
      } catch (err) { logger.error('back-in-stock SMS failed', { alertId: a.id, err: err.message }); }
    }
    if (ok) sent += 1;
    else await waitAgain(a.id);
  }));
  logger.info('back-in-stock notifications sent', { count: sent });
  return sent;
}

async function waitAgain(alertId) {
  try {
    await query('UPDATE stock_alerts SET notified_at = NULL WHERE id = $1', [alertId]);
  } catch (err) {
    // They asked again in the meantime, so that alert is waiting instead.
    if (err.code !== '23505') logger.error('back-in-stock alert not put back', { alertId, err: err.message });
  }
}
