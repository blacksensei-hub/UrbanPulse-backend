// Who may open an order: the customer whose account it's in, an admin, or the
// browser it was placed in.
//
// A guest has no account to check, so the browser they order in keeps a signed
// list of its orders, in a cookie page scripts can't read. An order in an
// account goes on the list too, but only for 2 hours: that covers a sign-in
// that ends while its customer is away paying on Paystack, and customers who
// pay in a browser they aren't signed in on.
//
// "Token" in the cookie's name keeps it out of error reports (sentryScrub.js).

import jwt from 'jsonwebtoken';
import { query } from '../db/index.js';
import { COOKIE_OPTS } from '../middleware/auth.js';
import { notFound, unauthorized } from './helpers.js';

export const ORDERS_COOKIE = 'orderTokens';
const TYPE = 'placed_orders';
const HOUR = 60 * 60 * 1000;
const KEPT_FOR = { guest: 30 * 24 * HOUR, account: 2 * HOUR };
const MOST_KEPT = 20; // a shop's own computer can place hundreds

// [order number, when it drops off] for each order on this browser's list.
function ordersHere(req) {
  try {
    const { type, orders } = jwt.verify(req.cookies?.[ORDERS_COOKIE], process.env.JWT_SECRET);
    return type === TYPE ? orders.filter(([, until]) => until > Date.now()) : [];
  } catch {
    return []; // no list, or not one this server signed
  }
}

/** Lets this browser open `order`, which was placed in it or just paid for in it. */
export function rememberOrder(req, res, { order_number, user_id }) {
  const until = Date.now() + (user_id ? KEPT_FOR.account : KEPT_FOR.guest);
  const others = ordersHere(req).filter(([number]) => number !== order_number);
  const orders = [...others, [order_number, until]].slice(-MOST_KEPT);
  const token = jwt.sign({ type: TYPE, orders }, process.env.JWT_SECRET);
  res.cookie(ORDERS_COOKIE, token, { ...COOKIE_OPTS, maxAge: KEPT_FOR.guest });
}

// An order in an account is that customer's, whoever else signs in on the same
// computer. A guest's order belongs to the browser it's on the list of.
function isBuyer(req, order) {
  if (req.user && order.user_id) return order.user_id === req.user.id;
  return ordersHere(req).some(([number]) => number === order.order_number);
}

/**
 * The order with this id, for someone who may open it (run optionalAuth
 * first). Everyone else is told it wasn't found, whether or not it exists.
 * `buyerOnly` leaves out admins, for what only the customer does.
 */
export async function openOrder(req, id, { buyerOnly = false } = {}) {
  const { rows: [order] } = await query('SELECT * FROM orders WHERE id = $1', [/^\d{1,9}$/.test(id) ? id : null]);
  if (order && (isBuyer(req, order) || (req.user?.role === 'admin' && !buyerOnly))) return order;
  // Somebody whose sign-in has ended. The order may be theirs, so they're told
  // that, whichever one they ask for.
  if (!req.user && req.cookies?.refreshToken) throw unauthorized('Please sign in');
  throw notFound("We couldn't find that order.");
}
