// The lines of an order. Adding one takes what it sells, stock or a place in a
// pre-order run; removing one, or lowering its quantity, gives that back.
// Checkout and the admin's New order and Edit order all use this, so they
// follow the same stock rules.

import { badRequest } from './helpers.js';
import { getSettings } from './settingsCache.js';
import { vatRatePercent } from './vat.js';

const money = (v) => +Number(v).toFixed(2);

/** A quantity from a form. The upper limit catches a barcode scanned into it. */
export function wholeQuantity(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 9999) throw badRequest('Quantities must be whole numbers from 1 to 9999');
  return n;
}

/** What an order line needs to know about each variant, by variant id. */
export async function variantsById(client, variantIds) {
  const { rows } = await client.query(
    `SELECT pv.id AS variant_id, pv.size, pv.color,
            p.id AS product_id, p.name, p.images,
            (p.price + COALESCE(pv.price_adjustment,0)) AS price,
            p.is_preorder, p.preorder_ships_at, p.preorder_limit
       FROM product_variants pv JOIN products p ON p.id = pv.product_id
      WHERE pv.id = ANY($1::int[])`,
    [variantIds.map(Number).filter(Number.isInteger)]
  );
  return new Map(rows.map((v) => [v.variant_id, v]));
}

async function take(client, item, quantity) {
  if (item.is_preorder) {
    // ── Pre-order: bypass stock; check preorder_limit with row-level lock ─
    if (item.preorder_limit !== null) {
      const { rows: [p] } = await client.query(
        'SELECT preorder_count, preorder_limit FROM products WHERE id = $1 FOR UPDATE',
        [item.product_id]
      );
      if (Number(p.preorder_count) + quantity > Number(p.preorder_limit)) {
        throw badRequest(`Pre-order limit reached for "${item.name}"`);
      }
    }
    await client.query(
      'UPDATE products SET preorder_count = preorder_count + $1 WHERE id = $2',
      [quantity, item.product_id]
    );
    return;
  }
  // ── Normal: stock check + decrement ─────────────────────────────────
  // Taken in one conditional update: two orders for the last unit can't both
  // pass a check made on a stock figure read earlier.
  const took = await client.query(
    'UPDATE product_variants SET stock = stock - $1 WHERE id = $2 AND stock >= $1 RETURNING stock',
    [quantity, item.variant_id]
  );
  if (!took.rows.length) throw badRequest(`Out of stock: ${item.name}`);
}

async function giveBack(client, item, quantity) {
  if (item.is_preorder) {
    await client.query(
      'UPDATE products SET preorder_count = GREATEST(0, preorder_count - $1) WHERE id = $2',
      [quantity, item.product_id]
    );
  } else {
    await client.query(
      'UPDATE product_variants SET stock = stock + $1 WHERE id = $2',
      [quantity, item.variant_id]
    );
  }
}

/** Adds a line to an order: `item` is a variant (see variantsById) with a quantity. */
export async function addOrderItem(client, orderId, item) {
  await take(client, item, item.quantity);
  await client.query(
    `INSERT INTO order_items
      (order_id, product_name, product_image, quantity, unit_price,
       variant_description, variant_id, is_preorder, preorder_ships_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [orderId, item.name, item.images?.[0] ?? null, item.quantity, item.price,
     `${item.size ?? ''} / ${item.color ?? ''}`.trim(), item.variant_id,
     Boolean(item.is_preorder), item.is_preorder ? item.preorder_ships_at : null]
  );
}

/**
 * Applies an admin's changes to the items of a locked order:
 *   { action: 'add', variant_id, quantity }
 *   { action: 'update_qty', order_item_id, quantity }
 *   { action: 'remove', order_item_id }
 * Returns the line before and after each change, for the edit log.
 */
export async function changeOrderItems(client, order, changes) {
  const { rows: current } = await client.query(
    `SELECT oi.id, oi.variant_id, oi.quantity, oi.is_preorder, pv.product_id, p.preorder_limit,
            COALESCE(oi.product_name, p.name) AS name,
            EXISTS (SELECT 1 FROM return_items ri WHERE ri.order_item_id = oi.id) AS in_return
       FROM order_items oi
       LEFT JOIN product_variants pv ON pv.id = oi.variant_id
       LEFT JOIN products p ON p.id = pv.product_id
      WHERE oi.order_id = $1`,
    [order.id]
  );
  const lines = new Map(current.map((line) => [line.id, line]));
  const variants = await variantsById(client, changes.map((c) => c.variant_id));

  const plan = changes.map(({ action, order_item_id, variant_id, quantity }) => {
    if (action === 'add') {
      const variant = variants.get(Number(variant_id));
      if (!variant) throw badRequest("One of those products isn't in the store any more");
      return { action, item: variant, from: 0, to: wholeQuantity(quantity) };
    }
    if (action !== 'remove' && action !== 'update_qty') throw badRequest(`Unknown item change: ${action}`);
    const line = lines.get(Number(order_item_id));
    if (!line) throw badRequest("One of those items isn't on this order any more. Reload the page and try again.");
    lines.delete(line.id); // one change per line
    if (line.in_return) throw badRequest(`${line.name} is part of a return, so it can't be changed here`);
    return { action, item: line, from: line.quantity, to: action === 'remove' ? 0 : wholeQuantity(quantity) };
  });
  const lineCount = current.length
    + plan.filter((p) => p.action === 'add').length
    - plan.filter((p) => p.action === 'remove').length;
  if (lineCount === 0) throw badRequest('That would leave the order with nothing in it — cancel it instead');

  // In one fixed order, as releaseUnpaidOrder does, so orders changed side by
  // side can't block each other.
  plan.sort((a, b) => a.item.variant_id - b.item.variant_id);
  for (const { action, item, from, to } of plan) {
    if (action === 'add') {
      await addOrderItem(client, order.id, { ...item, quantity: to });
      continue;
    }
    if (to > from) await take(client, item, to - from);
    if (to < from) await giveBack(client, item, from - to);
    if (action === 'remove') await client.query('DELETE FROM order_items WHERE id = $1', [item.id]);
    else await client.query('UPDATE order_items SET quantity = $1 WHERE id = $2', [to, item.id]);
  }
  const line = ({ item }, qty) => (qty ? { item: item.name, variant_id: item.variant_id, qty } : null);
  return plan.map((p) => ({ before: line(p, p.from), after: line(p, p.to) }));
}

/**
 * What a locked order comes to now that its items have changed. Delivery stays
 * as charged, VAT follows the items at the rate the order was charged, and what
 * came off the total (coupon, bundle, store credit, points) still comes off.
 */
export async function totalsForItems(client, order) {
  const { rows: [sum] } = await client.query(
    'SELECT SUM(unit_price * quantity) AS subtotal FROM order_items WHERE order_id = $1',
    [order.id]
  );
  const subtotal = money(sum.subtotal);
  const was = { subtotal: Number(order.subtotal), shipping: Number(order.shipping_cost), tax: Number(order.tax), total: Number(order.total) };
  let { tax } = was;
  if (subtotal !== was.subtotal) {
    const { tax_rate_percent: currentRate } = await getSettings();
    const rate = vatRatePercent(order, currentRate) ?? Number(currentRate ?? 12.5);
    tax = money(subtotal * rate / 100);
  }
  const cameOff = was.subtotal + was.shipping + was.tax - was.total;
  return { subtotal, tax, total: money(subtotal + was.shipping + tax - cameOff) };
}
