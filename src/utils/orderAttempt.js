// The connection can drop after an order was placed and before the page hears of
// it. The page can't tell that from an order that never arrived, so the customer
// presses the button again.
//
// That's why the page asks for an order id first, and then places the order with
// it. If there's an order with that id already, that one is the answer. The page
// keeps an id until an order has come back for it, or the API has refused one.
//
// The id comes from the table's own sequence, so no two orders are given the
// same. It's signed, so nobody gets an order by guessing one.

import jwt from 'jsonwebtoken';
import { query } from '../db/index.js';
import { HttpError } from './helpers.js';

const TYPE = 'order_attempt';

/** For an order that's about to be placed. It works for a day. */
export async function newAttempt() {
  const { rows: [{ id }] } = await query(`SELECT nextval(pg_get_serial_sequence('orders', 'id'))::int AS id`);
  return jwt.sign({ type: TYPE, id }, process.env.JWT_SECRET, { expiresIn: '1d' });
}

/** The order id in it, or undefined if it isn't one of ours, or an old one. */
export function attemptId(token) {
  try {
    const { type, id } = jwt.verify(token, process.env.JWT_SECRET);
    return type === TYPE ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The order that was placed with this id, or undefined. If it's being placed at
 * this moment, this waits for that. In a transaction, whoever comes next waits
 * for this one.
 */
export async function placedBefore(client, id, user) {
  if (!id) return undefined;
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`place order ${id}`]);
  const { rows: [order] } = await client.query('SELECT * FROM orders WHERE id = $1', [id]);
  if (!order) return undefined;
  // An order in an account is that customer's, whoever uses the browser now.
  if (order.user_id && order.user_id !== user?.id) {
    throw new HttpError(409, "The last order from this browser went through. It's in the account it was placed with, so sign in there to see it.");
  }
  delete order.admin_notes; // the store's own notes, not the customer's
  return { ...order, already_placed: true };
}
