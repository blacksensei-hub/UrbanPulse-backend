// Paystack payments: opening the payment page, and confirming what was paid.
//
// The webhook and the customer's return from Paystack (/api/checkout/verify)
// both confirm a payment here, and whichever arrives first does the whole
// job: marks the order paid, writes its history, awards loyalty points, and
// sends the confirmation and referral credit. The second finds the order
// already paid and does nothing.
//
// A payment can arrive after its order was cancelled: the expiry job
// (jobs/orderExpiry.js) releases orders left unpaid for 2 hours. Such an
// order is reinstated if its stock and store credit are still there, and
// otherwise the payment is refunded (paystackRefunds.js). It's also refunded if
// the customer ordered something else instead (replaceOrder.js).
//
// An order with nothing left to pay is paid once it's placed (routes/orders.js).

import { waitUntil } from '@vercel/functions';
import { tx, query } from '../db/index.js';
import { whatCameOff } from './creditAndPoints.js';
import { sendEmail, emailTemplates } from './email.js';
import { sendSMS, smsTemplates } from './sms.js';
import { logger } from './logger.js';
import { checkAndQualifyReferral } from './referral.js';
import { awardPointsForOrder } from './loyalty.js';
import { getSettings } from './settingsCache.js';
import { initializeTransaction, verifyTransaction } from './paystackHelper.js';
import { claimRefund, claimWaitingRefund, LATE_REASON, sendRefund } from './paystackRefunds.js';
import { badRequest } from './helpers.js';
import { reinstateExpiredOrder } from './refunds.js';

/**
 * Opens the Paystack payment page for an order and saves its reference on it.
 * Returns Paystack's data; `authorization_url` is where the customer pays.
 * For an order from the checkout, `cartId` is the bag it's from. "Cancel" on the
 * payment page leads back to the checkout, and the bag keeps what was ordered
 * until it's paid.
 *
 * An order has one payment page, so it can't be paid for twice: Paystack takes
 * one payment for a reference, and a page that's open can't be closed from here.
 * The checkout doesn't need a second one. Each time, it places a new order that
 * takes the last one's place (replaceOrder.js).
 */
export async function startPayment(order, channels = ['mobile_money', 'card', 'bank'], cartId = null) {
  if (order.paystack_reference) {
    throw badRequest("This order's payment page has already been opened. Please place it again.");
  }
  // Paystack refuses a reference it has seen before, so this holds even if two
  // requests get here at once.
  const reference = order.order_number;
  const email = order.email || order.shipping_address?.email;
  if (!email) throw badRequest('Add an email address so we can send your receipt.');

  const frontend = process.env.FRONTEND_URL || 'http://localhost:5173';
  const data = await initializeTransaction({
    email,
    amount: order.total, // helper converts GHS → pesewas
    reference,
    // No &reference= here — Paystack appends its own ?trxref=&reference= to
    // the callback, and doubling them up produced a messy success URL.
    callback_url: `${frontend}/order-success?id=${order.id}`,
    metadata: {
      order_id: order.id,
      order_number: order.order_number,
      ...(cartId && { cart_id: cartId, cancel_action: `${frontend}/checkout` }),
      custom_fields: [
        { display_name: 'Order Number', variable_name: 'order_number', value: order.order_number },
      ],
    },
    channels,
  });

  await query(
    'UPDATE orders SET paystack_reference = $1 WHERE id = $2',
    [reference, order.id]
  );
  return data;
}

const STILL_PAYING = new Set(['ongoing', 'pending', 'processing', 'queued']);

/**
 * Asks Paystack how the payment with this reference stands: 'paid' (with its
 * `charge`, for confirmPayment), 'paying', 'unpaid', or 'unknown' if Paystack
 * can't be asked.
 */
export async function askPaystack(reference, timeoutMs) {
  try {
    const charge = await verifyTransaction(reference, { timeoutMs });
    if (charge.status === 'success') return { state: 'paid', charge };
    return { state: STILL_PAYING.has(charge.status) ? 'paying' : 'unpaid' };
  } catch (err) {
    // Not found: its payment page was never used.
    return { state: /not found/i.test(err.message) ? 'unpaid' : 'unknown' };
  }
}

/** True when a charge pays the order in full, in cedis (amounts in pesewas). */
export function chargeCovers(order, charge) {
  return charge?.currency === 'GHS'
    && Number(charge?.amount) >= Math.round(Number(order.total) * 100);
}

// A reference this server issued for the order: its order number, or that with
// a suffix. Orders from before December 2026 got one of those each time their
// payment page was opened again.
const referenceIsFor = (order, reference) =>
  reference === order.order_number || reference.startsWith(`${order.order_number}-R`);

/**
 * The order a successful charge is for, locked for update. Matched by the
 * stored reference; if an older order was given a newer reference since, by
 * the order id in the charge's metadata, as long as the reference is still one
 * issued for that order.
 */
async function orderForCharge(c, reference, charge) {
  const byRef = await c.query('SELECT * FROM orders WHERE paystack_reference = $1 FOR UPDATE', [reference]);
  if (byRef.rows[0]) return byRef.rows[0];
  const orderId = Number(charge?.metadata?.order_id);
  if (!Number.isInteger(orderId)) return null;
  const byId = await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
  const order = byId.rows[0];
  return order && referenceIsFor(order, reference) ? order : null;
}

// A payment that was made, whatever has become of it since: one that's being
// sent back, or has been, is a kind of "reversed".
const wasMade = (charge) => charge?.status === 'success' || /^revers/i.test(charge?.status);

// How long after paying a customer can take to get back from Paystack.
const BACK_WITHIN_MS = 30 * 60 * 1000;

/**
 * The order `charge` paid for in full within the last half hour, or null.
 * Whoever brings its reference back that soon is the customer who paid. Later,
 * the reference isn't enough: it's the order number, which is also in the
 * order's emails and on its receipt.
 */
export async function orderJustPaid(reference, charge) {
  if (!wasMade(charge)) return null;
  const paidAt = Date.parse(charge.paid_at);
  if (!(Date.now() - paidAt < BACK_WITHIN_MS)) return null; // or Paystack gave no time
  const order = await tx((c) => orderForCharge(c, reference, charge));
  return order && chargeCovers(order, charge) ? order : null;
}

/**
 * Marks an order paid, with its history and the points it earns. Returns its
 * new row, or undefined if it was paid already. The caller has it locked.
 */
export async function markPaid(client, order, { note, reference = null }) {
  const { rows: [paid] } = await client.query(
    `UPDATE orders SET payment_status = 'paid', status = 'processing', paystack_reference = COALESCE($2, paystack_reference)
      WHERE id = $1 AND payment_status <> 'paid' RETURNING *`,
    [order.id, reference]
  );
  if (!paid) return undefined;
  await client.query(
    'INSERT INTO order_status_history (order_id, status, note) VALUES ($1, $2, $3)',
    [paid.id, 'paid', note]
  );
  await client.query(
    'INSERT INTO order_status_history (order_id, status, note) VALUES ($1, $2, $3)',
    [paid.id, 'processing', null]
  );
  await awardPointsForOrder(client, paid);
  return paid;
}

/**
 * Marks the order paid if `charge` (Paystack's transaction data) is a
 * successful payment of its full total. Returns the order when this call
 * marked it paid, otherwise null.
 */
export async function confirmPayment(reference, charge) {
  let refund = null;
  let again = false;
  const order = await tx(async (c) => {
    const found = await orderForCharge(c, reference, charge);
    if (!found || ['paid', 'refunded', 'refunding'].includes(found.payment_status)) return null;
    if (found.payment_status === 'refund_failed') {
      // Paystack reports the payment again: a chance to send it back after all.
      // The refund an admin asked for is the admin's to retry.
      if (found.status === 'cancelled') {
        refund = await claimWaitingRefund(c, found.id);
        again = true;
      }
      return null;
    }
    if (!chargeCovers(found, charge)) {
      logger.warn('Paystack charge does not cover the order; not marking it paid', {
        orderId: found.id, reference, amount: charge?.amount, currency: charge?.currency, total: found.total,
      });
      return null;
    }
    let note = 'Payment confirmed via Paystack';
    if (found.status === 'cancelled') {
      if (!(await reinstateExpiredOrder(c, found))) {
        // Claimed for a refund while the order is locked, so the webhook and
        // the customer's return can't both refund it.
        refund = await claimRefund(c, found, { kind: 'late', amount: Number(charge.amount) / 100, reference, reason: LATE_REASON });
        return null;
      }
      note = 'Paid after the order expired; its stock was still there, so it was reinstated';
    }
    // With the reference that was paid, which a refund needs: an older order may
    // have been given a newer one since.
    const ord = await markPaid(c, found, { note, reference });
    if (!ord) return null;
    // What was paid for leaves the bag. Anything added to it since stays.
    const cartId = Number(charge.metadata?.cart_id);
    if (Number.isInteger(cartId)) {
      await c.query(
        'DELETE FROM cart_items WHERE cart_id = $1 AND variant_id IN (SELECT variant_id FROM order_items WHERE order_id = $2)',
        [cartId, ord.id]
      );
    }
    return ord;
  });
  if (refund) await sendRefund(refund, { again });
  if (order) await notifyPaid(order);
  return order;
}

// Confirmation email and SMS, and referral credit. Awaited, not left
// running: on serverless the function can stop as soon as it responds.
async function notifyPaid(order) {
  const email = order.email || order.shipping_address?.email;
  const phone = order.phone || order.shipping_address?.phone;
  if (email) {
    const { rows: items } = await query(
      'SELECT product_name, unit_price, variant_description, product_image, quantity FROM order_items WHERE order_id = $1',
      [order.id]
    );
    const cameOff = await whatCameOff({ query }, order);
    const cfg = await getSettings();
    const expressRateGhs = Number(cfg.shipping_express_ghs ?? 80);
    await sendEmail({ to: email, ...emailTemplates.orderConfirmation(order, items, { cameOff, expressRateGhs, taxRatePercent: cfg.tax_rate_percent }) })
      .catch((err) => logger.error('Order confirmation email failed', { orderId: order.id, err: err.message }));
  }
  if (phone) {
    await sendSMS({ to: phone, message: smsTemplates.paid(order) })
      .catch((err) => logger.error('Order confirmation SMS failed', { orderId: order.id, err: err.message }));
  }
  await checkAndQualifyReferral(order.id, order.user_id).catch((err) =>
    logger.error(`Referral qualify error (order ${order.id}): ${err.message}`)
  );
}

/** The same for an order that was paid as it was placed. Its customer doesn't wait for it: see emailInBackground. */
export function notifyPaidInBackground(order) {
  waitUntil(notifyPaid(order).catch((err) => logger.error('Order confirmation failed', { orderId: order.id, err: err.message })));
}
