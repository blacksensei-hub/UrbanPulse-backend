// Money and goods going back on an order: refunds of every kind, and
// cancelling an order that was never paid.
//
// Each admin route claims its refund or cancellation in one short
// transaction that locks the order row (lockOrder), so a second click, or a
// refund of another kind at the same moment, waits and then sees the first.
// What goes back through Paystack is sent after that (paystackRefunds.js).
//
// Store credit and loyalty points spent on an order go back when the order
// is cancelled unpaid or refunded in full. What goes back is what's still
// outstanding (spent, less anything already returned), so an order that
// expired, was reinstated by a late payment and was then refunded returns its
// credit and points once. A partial refund can give them back too, as store
// credit, and that counts as well.

import { backInAccount, putTowards } from './creditAndPoints.js';
import { badRequest, toPesewa } from './helpers.js';
import { clawbackPointsForOrder } from './loyalty.js';
import { getSettings } from './settingsCache.js';
import { byStockOrder } from './stockOrder.js';

// The order row, locked until the caller's transaction ends.
export async function lockOrder(client, orderId) {
  const { rows: [order] } = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
  return order;
}

// A refund through Paystack that hasn't gone through and waits for the store
// (paystackRefunds.js), as a condition on its row in order_edits (e) and its
// order (o). Before December 2026 every try left a row, without the `kind`: of
// those it's the last one, for as long as the order's payment says so.
export const REFUND_WAITS = `e.field = 'refund_failed' AND (e.after_value ? 'kind' OR (
  o.payment_status = 'refund_failed' AND NOT EXISTS (
    SELECT 1 FROM order_edits newer
     WHERE newer.order_id = e.order_id AND newer.field = 'refund_failed' AND newer.id > e.id)))`;

// What an order was paid with and still holds, after every kind of refund so
// far (returns, manual refunds and a full refund): `money`, `credit` and
// `points`. Each goes back as what it was. A refund given as store credit comes
// out of the credit first, then out of the points, and only then the money.
async function stillHeld(client, order) {
  const { rows: [back] } = await client.query(
    `SELECT COALESCE(SUM(amount) FILTER (WHERE in_credit), 0)::float AS credit,
            COALESCE(SUM(amount) FILTER (WHERE NOT in_credit), 0)::float AS money
       FROM (SELECT refund_amount_ghs AS amount, resolution IS DISTINCT FROM 'refund' AS in_credit
               FROM returns WHERE order_id = $1 AND status = 'refunded'
             UNION ALL
             SELECT (after_value->>'amount')::numeric, (after_value->>'method') IS NOT DISTINCT FROM 'store_credit'
               FROM order_edits WHERE order_id = $1 AND field IN ('manual_refund', 'refund')) AS refunds`,
    [order.id]
  );
  const { credit, points, pointsGhs, rate } = await putTowards(client, order);
  const fromPoints = Math.max(0, toPesewa(back.credit - credit));
  const fromMoney = Math.max(0, toPesewa(fromPoints - pointsGhs));
  return {
    money: Math.max(0, toPesewa(Number(order.total) - back.money - fromMoney)),
    credit: Math.max(0, toPesewa(credit - back.credit)),
    points: fromPoints > 0 ? Math.max(0, points - Math.ceil(+(fromPoints / rate).toFixed(6))) : points,
    rate,
    alreadyBack: toPesewa(back.credit + back.money),
  };
}

/**
 * What can still go back on an order, so that refunds of every kind together
 * never come to more than was paid: `money`, and `all` with the store credit
 * and points it was paid with. A refund through Paystack that's still being
 * sent, or waits, has to be finished first. The caller has the order locked.
 */
export async function leftToRefund(client, order) {
  const { rows: [unfinished] } = await client.query(
    `SELECT e.field FROM order_edits e JOIN orders o ON o.id = e.order_id
      WHERE o.id = $1 AND (e.field = 'refunding' OR ${REFUND_WAITS}) ORDER BY e.id DESC LIMIT 1`,
    [order.id]
  );
  if (unfinished?.field === 'refunding') throw badRequest('A refund on this order is still being sent. Give it a minute, then try again.');
  if (unfinished) throw badRequest("A refund on this order hasn't gone through yet. Finish that one on the Today page first.");

  const { money, credit, points, rate, alreadyBack } = await stillHeld(client, order);
  // Before it's paid, cancelling it gives the credit and points back, and once
  // it's refunded they have gone back.
  const paid = order.payment_status === 'paid';
  return { money, all: paid ? toPesewa(money + credit + points * rate) : money, alreadyBack };
}

// Puts `quantity` of a size back in stock, and in its stock history.
async function restock(client, variantId, quantity, note, adminId) {
  const { rows: [v] } = await client.query('SELECT stock FROM product_variants WHERE id = $1 FOR NO KEY UPDATE', [variantId]);
  if (!v) return;
  await client.query('UPDATE product_variants SET stock = $1 WHERE id = $2', [v.stock + quantity, variantId]);
  await client.query(
    `INSERT INTO inventory_adjustments (variant_id, delta, reason, note, stock_before, stock_after, admin_id)
     VALUES ($1, $2, 'refund', $3, $4, $5, $6)`,
    [variantId, quantity, note, v.stock, v.stock + quantity, adminId]
  );
}

// A return's items go back in stock.
export async function restockReturn(client, returnId, adminId) {
  const { rows: items } = await client.query(
    `SELECT ri.id, ri.variant_id, ri.quantity, r.rma_number FROM return_items ri JOIN returns r ON r.id = ri.return_id
      WHERE ri.return_id = $1 ORDER BY ri.variant_id`,
    [returnId]
  );
  for (const item of items) {
    if (item.variant_id) await restock(client, item.variant_id, item.quantity, `Return refund — RMA ${item.rma_number}`, adminId);
    await client.query('UPDATE return_items SET restocked = TRUE WHERE id = $1', [item.id]);
  }
}

// What a whole order held goes back when it's refunded: its stock, pre-order
// places, store credit and points. The customer comes after the stock, as at
// checkout: they may be ordering the same things again right now. Returns the
// credit and points.
export async function giveOrderBack(client, order, adminId) {
  // Pre-order items took a place, not stock. Units a refunded return already
  // dealt with (restocked or not) are left out.
  const { rows: items } = await client.query(
    `SELECT oi.variant_id,
            (oi.quantity - COALESCE((SELECT SUM(ri.quantity) FROM return_items ri
                                       JOIN returns r ON r.id = ri.return_id
                                      WHERE ri.order_item_id = oi.id AND r.status = 'refunded'), 0))::int AS quantity
       FROM order_items oi WHERE oi.order_id = $1 AND NOT COALESCE(oi.is_preorder, FALSE)
      ORDER BY oi.variant_id`,
    [order.id]
  );
  for (const item of items) {
    if (item.variant_id && item.quantity > 0) await restock(client, item.variant_id, item.quantity, `Refund on order ${order.order_number}`, adminId);
  }
  await rollbackPreorderCount(client, order.id);
  const { credit, points } = await stillHeld(client, order);
  await returnCredit(client, order, credit, 'refund');
  await returnPoints(client, order, points);
  return { credit, points };
}

/**
 * Refunds a whole order that holds no money: store credit or points paid for
 * all of it, or the money went back before. Returns what goes back to the
 * customer's account, in words. The caller has the order locked.
 */
export async function refundWithoutMoney(client, order, { reason, adminId }) {
  const given = await giveOrderBack(client, order, adminId);
  await clawbackPointsForOrder(client, order.id);
  await client.query("UPDATE orders SET status = 'refunded', payment_status = 'refunded' WHERE id = $1", [order.id]);
  const back = backInAccount(given);
  await client.query("INSERT INTO order_status_history (order_id, status, note) VALUES ($1, 'refunded', $2)", [order.id, back]);
  await client.query(
    `INSERT INTO order_edits (order_id, field, before_value, after_value, reason, admin_id)
     VALUES ($1, 'refund', $2, $3, $4, $5)`,
    [order.id, { amount: 0 }, { amount: 0, ...given }, reason, adminId]
  );
  return back;
}

// Pre-order places the order took go back to the product.
export async function rollbackPreorderCount(client, orderId) {
  const { rows } = await client.query(
    `SELECT oi.quantity, pv.product_id
     FROM order_items oi
     JOIN product_variants pv ON pv.id = oi.variant_id
     WHERE oi.order_id = $1 AND oi.is_preorder = true
     ORDER BY pv.product_id`,
    [orderId]
  );
  for (const r of rows) {
    await client.query(
      'UPDATE products SET preorder_count = GREATEST(0, preorder_count - $1) WHERE id = $2',
      [r.quantity, r.product_id]
    );
  }
}

// Store credit the customer spent on the order goes back to their balance.
async function returnCredit(client, order, amount, reason) {
  if (amount <= 0) return;
  await client.query(
    'UPDATE users SET store_credit_ghs = store_credit_ghs + $1 WHERE id = $2',
    [amount, order.user_id]
  );
  await client.query(
    `INSERT INTO store_credit_ledger (user_id, amount_ghs, reason, related_id)
     VALUES ($1, $2, $3, $4)`,
    [order.user_id, amount, reason, order.id]
  );
}

// Loyalty points redeemed on the order go back to the customer as a fresh
// batch that expires like newly earned points (old ones may have lapsed in the
// meantime). Lifetime points and tier are untouched: redeeming never lowered
// them.
async function returnPoints(client, order, points) {
  if (points <= 0) return;
  const cfg = await getSettings(client);
  const expireDays = Number(cfg.loyalty_points_expire_days ?? 365);
  await client.query('UPDATE users SET loyalty_points = loyalty_points + $1 WHERE id = $2', [points, order.user_id]);
  await client.query(
    `INSERT INTO loyalty_ledger (user_id, delta, reason, related_id, expires_at)
     VALUES ($1, $2, 'points_returned', $3, NOW() + ($4 || ' days')::interval)`,
    [order.user_id, points, order.id, expireDays]
  );
}

// The history note an order gets when the expiry job (jobs/orderExpiry.js)
// releases it; a payment that arrives afterwards looks for it.
export const EXPIRED_NOTE = 'Not paid within 2 hours: stock, store credit and coupon released';

// How the note starts when the customer ordered again instead (replaceOrder.js).
// The newer order's number follows.
export const REPLACED_NOTE = 'Replaced by order';

// Why an order was last cancelled, as its history says.
export async function lastCancelNote(client, orderId) {
  const { rows: [last] } = await client.query(
    `SELECT note FROM order_status_history WHERE order_id = $1 AND status = 'cancelled' ORDER BY id DESC LIMIT 1`,
    [orderId]
  );
  return last?.note;
}

// Gives back what placing an unpaid order took: its stock, any pre-order
// places, the store credit and loyalty points spent, and the coupon use. The
// caller has the order locked and has just moved it to cancelled, so this
// runs once per order however many times cancel is clicked. Items go back in
// one fixed order, so orders released side by side can't block each other.
export async function releaseUnpaidOrder(client, order) {
  const { rows: items } = await client.query(
    'SELECT variant_id, quantity, is_preorder FROM order_items WHERE order_id = $1 ORDER BY variant_id',
    [order.id]
  );
  for (const item of items) {
    if (item.is_preorder || !item.variant_id) continue;
    await client.query(
      'UPDATE product_variants SET stock = stock + $1 WHERE id = $2',
      [item.quantity, item.variant_id]
    );
  }
  await rollbackPreorderCount(client, order.id);
  const { credit, points } = await putTowards(client, order);
  await returnCredit(client, order, credit, 'order_cancelled');
  await returnPoints(client, order, points);
  await client.query(
    `UPDATE coupons SET used_count = GREATEST(used_count - 1, 0)
      WHERE id IN (SELECT coupon_id FROM order_coupons WHERE order_id = $1)`,
    [order.id]
  );
}

class CannotReinstate extends Error {}

// The reverse of releaseUnpaidOrder, for a payment that arrives after the
// expiry job released the order: takes its stock, pre-order places and store
// credit again and counts the coupon use. All or nothing: returns false, with
// nothing changed, if any of it is no longer there, or if the order was
// cancelled for another reason (an admin's cancellation is never undone by a
// payment). The caller has the order locked.
export async function reinstateExpiredOrder(client, order) {
  if (await lastCancelNote(client, order.id) !== EXPIRED_NOTE) return false;

  await client.query('SAVEPOINT reinstate');
  try {
    const { rows: items } = await client.query(
      `SELECT oi.variant_id, oi.quantity, oi.is_preorder, pv.product_id
         FROM order_items oi LEFT JOIN product_variants pv ON pv.id = oi.variant_id
        WHERE oi.order_id = $1`,
      [order.id]
    );
    for (const item of items.sort(byStockOrder)) {
      if (!item.variant_id) continue;
      if (item.is_preorder) {
        const took = await client.query(
          `UPDATE products SET preorder_count = preorder_count + $1
            WHERE id = $2 AND (preorder_limit IS NULL OR preorder_count + $1 <= preorder_limit) RETURNING id`,
          [item.quantity, item.product_id]
        );
        if (!took.rows.length) throw new CannotReinstate('pre-order limit reached');
      } else {
        const took = await client.query(
          'UPDATE product_variants SET stock = stock - $1 WHERE id = $2 AND stock >= $1 RETURNING id',
          [item.quantity, item.variant_id]
        );
        if (!took.rows.length) throw new CannotReinstate('out of stock');
      }
    }

    // The credit the expiry gave back is spent on the order again.
    if (order.user_id) {
      const { rows: [given] } = await client.query(
        `SELECT COALESCE(SUM(amount_ghs), 0) AS amount FROM store_credit_ledger
          WHERE related_id = $1 AND user_id = $2 AND reason = 'order_cancelled'`,
        [order.id, order.user_id]
      );
      const amount = Number(given.amount);
      if (amount > 0) {
        const took = await client.query(
          'UPDATE users SET store_credit_ghs = store_credit_ghs - $1 WHERE id = $2 AND store_credit_ghs >= $1 RETURNING id',
          [amount, order.user_id]
        );
        if (!took.rows.length) throw new CannotReinstate('store credit already spent');
        await client.query(
          `INSERT INTO store_credit_ledger (user_id, amount_ghs, reason, related_id) VALUES ($1, $2, 'spent_on_order', $3)`,
          [order.user_id, -amount, order.id]
        );
      }

      // And so are the points it gave back.
      const { rows: [back] } = await client.query(
        `SELECT COALESCE(SUM(delta), 0)::int AS points FROM loyalty_ledger
          WHERE related_id = $1 AND user_id = $2 AND reason = 'points_returned'`,
        [order.id, order.user_id]
      );
      if (back.points > 0) {
        const took = await client.query(
          'UPDATE users SET loyalty_points = loyalty_points - $1 WHERE id = $2 AND loyalty_points >= $1 RETURNING id',
          [back.points, order.user_id]
        );
        if (!took.rows.length) throw new CannotReinstate('loyalty points already spent');
        await client.query(
          `INSERT INTO loyalty_ledger (user_id, delta, reason, related_id) VALUES ($1, $2, 'redeemed_credit', $3)`,
          [order.user_id, -back.points, order.id]
        );
      }
    }

    // The coupon was valid when the order was placed, so its use counts
    // again even if the coupon has since run out.
    await client.query(
      'UPDATE coupons SET used_count = used_count + 1 WHERE id IN (SELECT coupon_id FROM order_coupons WHERE order_id = $1)',
      [order.id]
    );
    await client.query('RELEASE SAVEPOINT reinstate');
    return true;
  } catch (err) {
    if (!(err instanceof CannotReinstate)) throw err;
    await client.query('ROLLBACK TO SAVEPOINT reinstate');
    return false;
  }
}
