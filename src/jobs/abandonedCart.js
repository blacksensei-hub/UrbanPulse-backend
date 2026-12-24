import { query } from '../db/index.js';
import { logger } from '../utils/logger.js';
import { sendEmail, emailTemplates } from '../utils/email.js';
import { resolveCoupon } from '../utils/coupons.js';
import { HttpError } from '../utils/helpers.js';

const CART_URL = `${process.env.FRONTEND_URL ?? 'http://localhost:5173'}/cart`;

// Codes these emails could offer, newest first: active, for a bag of any size,
// and good for at least another day, so they still work when the email is read.
// A code that works only once was made for someone in particular, so it's never
// offered. `left` counts down as this run offers them, so a code with 3 uses
// left goes to 3 people, not everyone.
async function codesToOffer() {
  const { rows } = await query(
    `SELECT code, usage_limit, used_count FROM coupons
      WHERE is_active = TRUE AND COALESCE(min_order_amount, 0) = 0
        AND COALESCE(usage_limit, 0) <> 1
        AND (valid_until IS NULL OR valid_until > LOCALTIMESTAMP + INTERVAL '1 day')
      ORDER BY created_at DESC, id DESC LIMIT 20`
  );
  return rows.map(({ code, usage_limit: limit, used_count: used }) => ({ code, left: limit ? limit - used : Infinity }));
}

// The newest of them that checkout would accept from this customer. Checkout's
// own rules decide, so nobody is offered a code that hasn't started, has been
// used up, or is for first orders when they've ordered before.
async function codeFor(cart, items, codes) {
  const subtotal = items.reduce((sum, it) => sum + Number(it.price) * it.quantity, 0);
  for (const offer of codes.filter((c) => c.left > 0)) {
    try {
      await resolveCoupon({ query }, offer.code, { subtotal, shipping: 0, userId: cart.user_id, email: cart.email });
      return offer;
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
    }
  }
  return null;
}

// The email is worth sending without a code.
function withoutCode(err) {
  logger.error('abandonedCartJob: finding a coupon failed', { err: err.message });
  return null;
}

export async function runAbandonedCartJob() {
  const { rows: carts } = await query(
    `SELECT c.id, c.user_id, c.updated_at, u.email, u.name
     FROM carts c
     JOIN users u ON u.id = c.user_id
     WHERE c.user_id IS NOT NULL
       AND c.updated_at BETWEEN NOW() - INTERVAL '72 hours' AND NOW() - INTERVAL '3 hours'
       AND (SELECT COUNT(*) FROM cart_items WHERE cart_id = c.id) > 0
       AND c.reminder_count < 1
       AND NOT EXISTS (
         SELECT 1 FROM orders o
         WHERE o.user_id = c.user_id
           AND o.payment_status = 'paid'
           AND o.created_at > c.updated_at
       )`
  );

  if (carts.length === 0) {
    logger.info('abandonedCartJob: no qualifying carts');
    return { processed: 0, emails_sent: 0 };
  }

  const codes = (await codesToOffer().catch(withoutCode)) ?? [];
  let sent = 0;

  for (const cart of carts) {
    try {
      const { rows: items } = await query(
        `SELECT ci.quantity, pv.size, pv.color, p.name, p.price, p.images
         FROM cart_items ci
         JOIN product_variants pv ON pv.id = ci.variant_id
         JOIN products p ON p.id = pv.product_id
         WHERE ci.cart_id = $1`,
        [cart.id]
      );

      if (items.length === 0) continue;

      const offer = await codeFor(cart, items, codes).catch(withoutCode);
      const template = emailTemplates.abandonedCart({
        user: { name: cart.name, email: cart.email },
        items,
        coupon: offer?.code ?? null,
        cartUrl: CART_URL,
      });

      // Marked before the email goes, not after: two runs can overlap (Vercel
      // may deliver the same one twice), and a cart gets one email.
      const { rows: marked } = await query(
        `UPDATE carts SET reminder_sent_at = NOW(), reminder_count = reminder_count + 1
         WHERE id = $1 AND reminder_count < 1 RETURNING id`,
        [cart.id]
      );
      if (!marked.length) continue;

      try {
        await sendEmail({ to: cart.email, ...template });
      } catch (err) {
        // Not sent after all, so the next run tries again.
        await query('UPDATE carts SET reminder_sent_at = NULL, reminder_count = reminder_count - 1 WHERE id = $1', [cart.id]);
        throw err;
      }

      if (offer) offer.left--;
      sent++;
    } catch (err) {
      logger.error('abandonedCartJob: failed to process cart', { cartId: cart.id, err: err.message });
    }
  }

  logger.info('abandonedCartJob: complete', { sent, total: carts.length });
  return { processed: carts.length, emails_sent: sent };
}
