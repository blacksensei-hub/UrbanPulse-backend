// Changing an order's status, for every admin control that can: the status
// menu, the bulk buttons, Edit order, Force status and the cash-on-delivery
// buttons. They share one set of rules, so cancelling gives the stock back
// once whichever button is used, and an order whose stock has already gone
// back can't be shipped.

import { badRequest } from './helpers.js';
import { releaseUnpaidOrder } from './refunds.js';
import { clawbackPointsForOrder } from './loyalty.js';
import { getSettings } from './settingsCache.js';
import { sendEmail, emailTemplates } from './email.js';
import { sendSMS, smsTemplates } from './sms.js';
import { logger } from './logger.js';

export const ORDER_STATUSES = [
  'pending', 'awaiting_confirmation', 'paid', 'processing', 'shipped', 'delivered', 'cancelled', 'refunded',
];

// A status as people read it: "awaiting confirmation".
export const statusLabel = (status) => String(status).replace(/_/g, ' ');

// Whether the order's payment went back, or is on its way (paystackRefunds.js).
export const isRefunded = (order) => ['refunded', 'refunding', 'refund_failed'].includes(order.payment_status);

// Why an order can't move to `status`, or null when it can.
function refusal(order, status) {
  const paid = order.payment_status === 'paid';
  const refunded = isRefunded(order);
  if (status === 'cancelled' && paid) return 'Cannot cancel a paid order — use Refund instead';
  // Cancelling gave the order's stock, credit and coupon use back, and so did
  // refunding it, so reopening it would sell stock it no longer holds.
  if (order.status === 'cancelled' && status !== 'cancelled') {
    return 'A cancelled order cannot be reopened — place a new order instead';
  }
  if (refunded && !['refunded', 'cancelled'].includes(status)) {
    return 'A refunded order cannot be reopened — place a new order instead';
  }
  // Only cancelling gives an unpaid order's stock back: marked refunded, it
  // would hold that stock for good.
  if (status === 'refunded' && !paid && !refunded) {
    return "This order hasn't been paid, so there's nothing to refund — cancel it instead";
  }
  return null;
}

/**
 * Moves an order to `status` and returns its new row. The caller has the order
 * locked (lockOrder) in its transaction, so a second click, or the job that
 * releases unpaid orders, waits and then sees what this one did.
 *
 * `note` goes in the order's history, which the customer can read.
 */
export async function setOrderStatus(client, order, status, { note = null, trackingNumber = null } = {}) {
  const reason = refusal(order, status);
  if (reason) throw badRequest(reason);

  // Only touches tracking_number when a value is actually provided — never
  // clears a previously-persisted one on an unrelated status change.
  const { rows: [updated] } = await client.query(
    'UPDATE orders SET status = $1, tracking_number = COALESCE($2, tracking_number) WHERE id = $3 RETURNING *',
    [status, trackingNumber || null, order.id]
  );
  await client.query(
    'INSERT INTO order_status_history (order_id, status, note) VALUES ($1, $2, $3)',
    [order.id, status, note]
  );
  // An order cancelled before it was paid (an abandoned Paystack payment,
  // say) gives back what placing it took: stock, credit and coupon use.
  if (status === 'cancelled' && !['cancelled', 'refunded'].includes(order.status)
      && !['paid', 'refunded'].includes(order.payment_status)) {
    await releaseUnpaidOrder(client, order);
  }
  if (['cancelled', 'refunded'].includes(status) && order.payment_status === 'paid') {
    await clawbackPointsForOrder(client, order.id);
  }
  return updated;
}

const TELLS_CUSTOMER = new Set(['paid', 'processing', 'shipped', 'delivered']);

async function emailStatus(order) {
  const to = order.email || order.shipping_address?.email;
  if (!to) return;
  let template;
  if (order.status === 'shipped') {
    // Carries whatever tracking details are on the order, so it's complete
    // whichever control sent it.
    const cfg = await getSettings();
    template = emailTemplates.shipped(order, order.tracking_number, {
      carrier: order.tracking_carrier,
      trackingUrl: order.tracking_url,
      expressRateGhs: Number(cfg.shipping_express_ghs ?? 80),
    });
  } else {
    template = emailTemplates[order.status]?.(order);
  }
  if (template) await sendEmail({ to, ...template });
}

async function textStatus(order) {
  const to = order.phone || order.shipping_address?.phone;
  const message = smsTemplates[order.status]?.(order);
  if (to && message) await sendSMS({ to, message });
}

/**
 * Tells the customer their order's new status, by email and SMS. Call it once
 * the change is committed: inside the transaction it could announce a change
 * that is then undone. Awaited, not left running: on serverless the function
 * can stop as soon as it responds. A message that can't be sent is logged, and
 * the change stands.
 */
export async function notifyOrderStatus(order) {
  if (!TELLS_CUSTOMER.has(order.status)) return;
  const failed = (kind) => (err) => logger.error(`Order status ${kind} failed`, { orderId: order.id, status: order.status, err: err.message });
  await Promise.all([
    emailStatus(order).catch(failed('email')),
    textStatus(order).catch(failed('SMS')),
  ]);
}
