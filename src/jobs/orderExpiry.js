// Releases Paystack orders left unpaid for 2 hours. Placing an order takes its
// stock, store credit, points and coupon use straight away, and a payment
// that's abandoned would otherwise hold them forever.
//
// Shoppers keep it going: middleware/releaseOverdue.js runs it before anything
// that shows or sells stock. Vercel also runs it once a day (routes/cron.js),
// for days when nobody visits.
//
// Before releasing an order it asks Paystack about the latest payment: one
// that succeeded is confirmed instead (a missed webhook), one still in
// progress is left for the next run, and if Paystack can't be reached the
// order is left alone rather than guessed at. A payment that arrives after
// the release is handled in utils/payments.js.
import { query, tx } from '../db/index.js';
import { verifyTransaction } from '../utils/paystackHelper.js';
import { confirmPayment } from '../utils/payments.js';
import { lockOrder, releaseUnpaidOrder, EXPIRED_NOTE } from '../utils/refunds.js';
import { logger } from '../utils/logger.js';

export const EXPIRY_MINUTES = 120;
const PAID_OR_REFUNDED = ['paid', 'refunded', 'refunding'];
const STILL_PAYING = new Set(['ongoing', 'pending', 'processing', 'queued']);
// A mobile money prompt lasts 3 minutes, so a payment still "ongoing" a day
// after the order isn't going to finish, and stops holding the stock. If it
// somehow does, it's handled like any other payment that arrives late.
const STILL_PAYING_HOURS = 24;
// Orders settled side by side: each takes a call to Paystack and one of the
// database pool's 20 connections.
export const AT_ONCE = 5;
const LOCK_NOT_AVAILABLE = '55P03';

// What Paystack says about a reference: its transaction, 'not-found' when the
// payment page was never used, or null when Paystack couldn't be asked.
async function paystackStatus(reference, timeoutMs) {
  try {
    return await verifyTransaction(reference, { timeoutMs });
  } catch (err) {
    return /not found/i.test(err.message) ? 'not-found' : null;
  }
}

// Cancels the order and gives back what it took, unless a payment or an admin
// got to it first. Checkouts come first too: if one is holding a row this
// needs, it gives up after half a second and the order waits for the next run.
async function release(orderId) {
  try {
    return await tx(async (c) => {
      await c.query("SET LOCAL lock_timeout = '500ms'");
      const order = await lockOrder(c, orderId);
      if (order?.status !== 'pending' || PAID_OR_REFUNDED.includes(order.payment_status)) return 'unchanged';
      await c.query(`UPDATE orders SET status = 'cancelled' WHERE id = $1`, [order.id]);
      await c.query(
        'INSERT INTO order_status_history (order_id, status, note) VALUES ($1, $2, $3)',
        [order.id, 'cancelled', EXPIRED_NOTE]
      );
      await releaseUnpaidOrder(c, order);
      return 'expired';
    });
  } catch (err) {
    if (err.code === LOCK_NOT_AVAILABLE) return 'busy';
    throw err;
  }
}

// Settles one overdue order and says what became of it. Paystack is asked
// first, with no database lock held.
async function settle({ id, paystack_reference: reference, given_up: givenUp }, paystackTimeoutMs) {
  if (reference) {
    const charge = await paystackStatus(reference, paystackTimeoutMs);
    if (charge === null) return 'unchecked';
    if (charge.status === 'success') {
      return (await confirmPayment(reference, charge)) ? 'confirmed' : 'unchanged';
    }
    if (STILL_PAYING.has(charge.status) && !givenUp) return 'stillPaying';
  }
  return release(id);
}

// Only orders still waiting for payment ('pending'): one the shop has moved on
// by hand, say because the customer paid another way, is the shop's to cancel.
// Taken at random, so the same few orders that can't be settled yet never keep
// the others waiting. Each order is its own transaction, so a run cut short
// leaves nothing half done.
export async function runOrderExpiryJob({ limit = 100, paystackTimeoutMs = 10_000 } = {}) {
  const { rows } = await query(
    `SELECT id, paystack_reference,
            created_at < LOCALTIMESTAMP - make_interval(hours => $1) AS given_up
       FROM orders
      WHERE status = 'pending' AND payment_method = 'paystack' AND payment_status <> ALL($2)
        AND created_at < LOCALTIMESTAMP - make_interval(mins => $3)
      ORDER BY random() LIMIT $4`,
    [STILL_PAYING_HOURS, PAID_OR_REFUNDED, EXPIRY_MINUTES, limit]
  );

  const result = { checked: rows.length, expired: 0, confirmed: 0, stillPaying: 0, unchecked: 0, busy: 0 };
  let failure = null;
  for (let i = 0; i < rows.length; i += AT_ONCE) {
    const outcomes = await Promise.allSettled(
      rows.slice(i, i + AT_ONCE).map((order) => settle(order, paystackTimeoutMs))
    );
    for (const { value, reason } of outcomes) {
      if (reason) failure ??= reason;
      else if (value in result) result[value] += 1;
    }
    // Not one of them could be checked: Paystack is down, so leave the rest.
    if (outcomes.every(({ value }) => value === 'unchecked')) {
      result.unchecked += rows.length - i - outcomes.length;
      break;
    }
  }
  if (rows.length) logger.info('Order expiry', result);
  // One order failing doesn't stop the others, but the run still fails.
  if (failure) throw failure;
  return result;
}
