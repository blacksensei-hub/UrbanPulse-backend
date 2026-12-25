import { query } from '../db/index.js';
import { badRequest } from './helpers.js';

export async function canReturnOrder(order, client = { query }) {
  if (order.payment_status !== 'paid')
    return { eligible: false, reason: 'Order has not been paid' };
  if (order.status !== 'delivered')
    return { eligible: false, reason: 'Order has not been delivered yet' };

  // Use order_status_history for accurate delivery timestamp
  const { rows } = await client.query(
    `SELECT created_at FROM order_status_history
     WHERE order_id = $1 AND status = 'delivered'
     ORDER BY created_at DESC LIMIT 1`,
    [order.id]
  );
  const deliveredAt = new Date(rows[0]?.created_at ?? order.created_at);
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  if (deliveredAt < cutoff)
    return { eligible: false, reason: 'Return window has expired (30 days from delivery)' };

  return { eligible: true };
}

/** An order's items, each with how many of it are left to return. Rejected returns don't count. */
export async function itemsLeft(client, orderId) {
  const { rows } = await client.query(
    `SELECT oi.id, oi.product_name, oi.variant_id, oi.quantity,
            (oi.quantity - COALESCE((SELECT SUM(ri.quantity) FROM return_items ri
                                       JOIN returns r ON r.id = ri.return_id
                                      WHERE ri.order_item_id = oi.id AND r.status NOT IN ('rejected')), 0))::int AS left
       FROM order_items oi WHERE oi.order_id = $1`,
    [orderId]
  );
  return rows;
}

/**
 * What a return request asks for, as a map from an order's item to how many of
 * it. The same item can be in the request twice, and counts as both together.
 */
export function itemsToReturn(asked, items) {
  const byId = new Map(items.map((item) => [item.id, item]));
  const returning = new Map();
  for (const line of asked) {
    const item = byId.get(Number(line?.order_item_id));
    if (!item) throw badRequest("One of those items isn't part of this order.");
    if (!Number.isInteger(line.quantity) || line.quantity <= 0)
      throw badRequest(`Quantity for item ${item.id} must be a positive integer`);
    const inAll = (returning.get(item) ?? 0) + line.quantity;
    if (inAll > item.left) {
      const more = item.left < item.quantity ? ' more' : '';
      throw badRequest(item.left > 0
        ? `You can return ${item.left}${more} of "${item.product_name}"`
        : `You've already asked to return "${item.product_name}"`);
    }
    returning.set(item, inAll);
  }
  return returning;
}
