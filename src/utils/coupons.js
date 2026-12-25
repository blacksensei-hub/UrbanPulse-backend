// The rules a coupon has to pass, and what it takes off. Checkout uses this to
// price an order, and the abandoned-cart email (jobs/abandonedCart.js) to offer
// only codes that checkout will accept.

import { badRequest } from './helpers.js';
import { sameMailbox, startOf, startsLike } from './emailAddress.js';

/**
 * Looks a code up and works out its discount, or throws a badRequest saying why
 * it can't be used. `queryFn` is anything with a query method: a transaction's
 * client, or the pool. If the order would replace one that still has the code
 * (`replaced`), that use doesn't count.
 */
export async function resolveCoupon(queryFn, coupon_code, { subtotal, shipping, userId, email, replaced = null }) {
  const cp = await queryFn.query(
    `SELECT id, type, value, min_order_amount, usage_limit,
            used_count - (SELECT COUNT(*)::int FROM order_coupons WHERE coupon_id = coupons.id AND order_id = $2) AS used_count,
            valid_from, valid_until, is_active, first_order_only,
            starts_at, buy_x, get_y
     FROM coupons WHERE UPPER(code) = UPPER($1)`,
    [coupon_code, replaced?.id ?? null]
  );
  const cpRow = cp.rows[0];
  if (!cpRow)                throw badRequest('Invalid coupon code');
  if (!cpRow.is_active)      throw badRequest('Coupon is not active');
  if (cpRow.starts_at && new Date(cpRow.starts_at) > new Date())
                             throw badRequest('Coupon is not yet valid');
  if (cpRow.valid_from && new Date(cpRow.valid_from) > new Date())
                             throw badRequest('Coupon is not yet valid');
  if (cpRow.valid_until && new Date(cpRow.valid_until) < new Date())
                             throw badRequest('Coupon has expired');
  if (cpRow.usage_limit && cpRow.used_count >= cpRow.usage_limit)
                             throw badRequest('Coupon usage limit reached');
  if (subtotal < Number(cpRow.min_order_amount)) {
    const min = Number(cpRow.min_order_amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    throw badRequest(`This code needs an order of GH₵ ${min} or more.`);
  }
  // An earlier order is one that went through: paid (or since refunded), or
  // cash on delivery not cancelled. A payment abandoned at Paystack doesn't
  // count. Guests are matched by email, as are customers who once ordered
  // as a guest, so a first-order coupon can't be reused by staying signed out.
  if (cpRow.first_order_only && (userId || email)) {
    const { rows: earlier } = await queryFn.query(
      `SELECT DISTINCT user_id, email FROM orders
        WHERE (user_id = $1 OR ${startsLike('email', '$2')})
          AND (payment_status IN ('paid', 'refunded', 'refunding', 'refund_failed')
               OR (payment_method = 'cod' AND status <> 'cancelled'))`,
      [userId ?? null, email ? startOf(email) : null]
    );
    if (earlier.some((order) => (userId && order.user_id === userId) || sameMailbox(order.email, email))) {
      throw badRequest('Coupon is valid for first orders only');
    }
  }

  let discount = 0;
  let label = '';
  if (cpRow.type === 'percentage') {
    discount = +(subtotal * Number(cpRow.value) / 100).toFixed(2);
    label = `${cpRow.value}% off`;
  } else if (cpRow.type === 'fixed') {
    discount = Math.min(Number(cpRow.value), subtotal);
    label = `GH₵ ${Number(cpRow.value).toFixed(2)} off`;
  } else if (cpRow.type === 'free_shipping') {
    discount = shipping;
    label = 'Free shipping applied';
  }
  return { discount, couponId: cpRow.id, type: cpRow.type, value: cpRow.value, label };
}
