// What a customer can put towards an order, their store credit and points, and
// what they did put towards it.

import { HttpError, toPesewa } from './helpers.js';
import { LEAST_PAYMENT_GHS } from './pricing.js';
import { getSettings } from './settingsCache.js';

/** Both at once. Nothing for a guest, and no points while the shop has them switched off. */
export async function creditAndPoints(client, user, settings) {
  if (!user) return { credit: 0, points: 0 };
  const { rows: [has] } = await client.query('SELECT store_credit_ghs, loyalty_points FROM users WHERE id = $1', [user.id]);
  const pointsOff = settings.feature_loyalty === false || settings.feature_loyalty === 'false';
  return { credit: Math.max(0, has.store_credit_ghs), points: pointsOff ? 0 : Math.max(0, has.loyalty_points) };
}

/**
 * For an order that counts on more than its customer has: some of it was spent
 * after the page opened, or their sign-in ended, and the total they were shown
 * is too low. `details` says what there is, for the page to count on instead.
 */
export const hasLess = (user, { credit, points }) => new HttpError(409, user
  ? "Your store credit or points have changed, and so has the total. Check it before you order. If it's still the same, reload the page."
  : "You're signed out, so your store credit and points can't be used. Sign in again, or check the total and order without them.",
{ credit, points });

// What the checkout gives for a point now. An order's points are written down, and
// not what they were worth.
const redeemRate = async (client) => Number((await getSettings(client)).loyalty_redeem_rate_ghs ?? 0.1);

/** What an order's customer put towards it, less what a cancellation gave back. */
export async function putTowards(client, order) {
  const { rows: [{ credit, points }] } = await client.query(
    `SELECT (SELECT COALESCE(-SUM(amount_ghs), 0)::float FROM store_credit_ledger
              WHERE related_id = $1 AND user_id = $2 AND reason IN ('spent_on_order', 'order_cancelled')) AS credit,
            (SELECT COALESCE(-SUM(delta), 0)::int FROM loyalty_ledger
              WHERE related_id = $1 AND user_id = $2 AND reason IN ('redeemed_credit', 'points_returned')) AS points`,
    [order.id, order.user_id]
  );
  const rate = await redeemRate(client);
  return { credit, points, pointsGhs: toPesewa(points * rate), rate };
}

/**
 * What came off an order's price when it was placed, for its email, its receipt
 * and the admin, as [what, cedis]. The order itself only has the prices and the
 * total. An order that expired and was paid after all has its rows twice.
 */
export async function whatCameOff(client, order) {
  const { rows: [{ coupon, credit, points }] } = await client.query(
    `SELECT COALESCE((SELECT discount_amount FROM order_coupons WHERE order_id = $1 LIMIT 1), 0)::float AS coupon,
            COALESCE((SELECT -amount_ghs FROM store_credit_ledger
                       WHERE related_id = $1 AND user_id = $2 AND reason = 'spent_on_order' ORDER BY id LIMIT 1), 0)::float AS credit,
            COALESCE((SELECT -delta FROM loyalty_ledger
                       WHERE related_id = $1 AND user_id = $2 AND reason = 'redeemed_credit' ORDER BY id LIMIT 1), 0)::int AS points`,
    [order.id, order.user_id]
  );
  const discount = toPesewa(coupon + Number(order.bundle_discount_ghs || 0));
  const pointsGhs = toPesewa(points * await redeemRate(client));
  const rest = toPesewa(Number(order.subtotal) + Number(order.shipping_cost) + Number(order.tax) - discount - credit - Number(order.total));
  // Besides the points, that's the few pesewas nobody can pay (pricing.js). Any
  // more, and points were worth something else then, or an admin changed the total.
  const rounding = toPesewa(rest - pointsGhs);
  const others = rounding >= 0 && rounding < LEAST_PAYMENT_GHS
    ? [['Points redeemed', pointsGhs], ['Rounding', rounding]]
    : [[points > 0 ? 'Points redeemed' : 'Adjustment', rest]];
  return [['Discount', discount], ['Store credit', credit], ...others].filter(([, amount]) => amount > 0);
}

/** How an order was paid that had nothing left to pay, for its history. */
export function paidWith({ credit, points }) {
  const used = [credit > 0 && 'store credit', points > 0 && 'points'].filter(Boolean);
  return used.length ? `Paid with ${used.join(' and ')}` : 'Nothing to pay';
}

/** What went back to a customer's account, in words, or null if nothing did. */
export function backInAccount({ credit, points }) {
  const parts = [
    credit > 0 && `GH₵ ${credit.toFixed(2)} of store credit`,
    points > 0 && `${points} ${points === 1 ? 'point' : 'points'}`,
  ].filter(Boolean);
  if (!parts.length) return null;
  return `${parts.join(' and ')} ${parts.length > 1 || points > 1 ? 'are' : 'is'} back in your account`;
}
