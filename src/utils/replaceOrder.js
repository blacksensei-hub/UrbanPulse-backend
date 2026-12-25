// Until an order is paid, its customer can still change their mind: the payment
// page didn't open, or they came back from it to correct the address or to pay
// cash instead. The next order they place names that one (`replaces`) and takes
// its place. What the first one took (stock, store credit, points, the coupon's
// use) goes to the second, so nobody pays for or waits behind their own order.

import { HttpError } from './helpers.js';
import { openOrder } from './orderAccess.js';
import { setOrderStatus } from './orderStatus.js';
import { askPaystack, confirmPayment } from './payments.js';
import { lockOrder, REPLACED_NOTE } from './refunds.js';
import { lockStock } from './stockOrder.js';

const PAYSTACK_TIMEOUT_MS = 5000; // the customer is waiting

const waitsForPayment = (order) =>
  order.status === 'pending' && order.payment_method === 'paystack' && order.payment_status === 'unpaid';

const alreadyPaid = (order) => new HttpError(
  409, `Your last payment went through, so we didn't place another order. Your order number is ${order.order_number}.`, { paid: order.id }
);

/** The unpaid order this request's `replaces` names, or null if it isn't the customer's. */
export async function unpaidOrder(req) {
  if (req.body.replaces == null) return null;
  try {
    const order = await openOrder(req, Number(req.body.replaces), { buyerOnly: true });
    return waitsForPayment(order) ? order : null;
  } catch (err) {
    if (err instanceof HttpError) return null;
    throw err;
  }
}

/**
 * The same, for a request that places an order. Paystack is asked first, and a
 * payment it knows about stops the new order with a 409: `details.paid` is the
 * id of an order that has been paid, `details.paying` of one whose payment may
 * still go through. The customer can go on `anyway` with the second, since a
 * payment that arrives for a replaced order is refunded. If Paystack can't be
 * asked, that's also what happens.
 */
export async function orderToReplace(req) {
  const order = await unpaidOrder(req);
  if (!order?.paystack_reference) return order; // its payment page never opened
  const { state, charge } = await askPaystack(order.paystack_reference, PAYSTACK_TIMEOUT_MS);
  if (state === 'paid') {
    await confirmPayment(order.paystack_reference, charge);
    throw alreadyPaid(order);
  }
  if (state === 'paying' && !req.body.anyway) {
    throw new HttpError(409, "Your last payment may still be going through. If you've approved it, wait a minute, then press the button again.", { paying: order.id });
  }
  return order;
}

/**
 * Cancels an unpaid order for the one numbered `by`, in the transaction that
 * places it. `items` are what the new one is about to take.
 */
export async function replaceOrder(client, { id }, { by, items }) {
  const order = await lockOrder(client, id);
  if (order.payment_status === 'paid') throw alreadyPaid(order); // since we asked
  if (!waitsForPayment(order)) return; // released, or taken on by the shop

  const { rows: held } = await client.query(
    `SELECT oi.variant_id, oi.is_preorder, pv.product_id
       FROM order_items oi JOIN product_variants pv ON pv.id = oi.variant_id WHERE oi.order_id = $1`,
    [id]
  );
  await lockStock(client, [...held, ...items]);
  await setOrderStatus(client, order, 'cancelled', { note: `${REPLACED_NOTE} ${by}` });
}
