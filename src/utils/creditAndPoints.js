// What a customer can put towards an order: their store credit and points.

import { HttpError } from './helpers.js';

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
