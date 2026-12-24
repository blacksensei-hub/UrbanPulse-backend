// A bag belongs to an account or, for a guest, to the browser it was filled in.

import { tx } from '../db/index.js';
import { logger } from './logger.js';

/**
 * Moves what a guest put in their bag to the account they sign in to. Left
 * behind, it would still be on the page, but the order is made from the account's
 * bag. Whatever is in both is kept once, with the larger number.
 *
 * Signing in goes on if this fails.
 */
export async function bringBag(userId, sessionId) {
  if (!sessionId) return;
  try {
    await tx(async (c) => {
      const { rows: [guest] } = await c.query('SELECT id FROM carts WHERE session_id = $1 ORDER BY id DESC LIMIT 1 FOR UPDATE', [sessionId]);
      if (!guest) return;
      const { rows: items } = await c.query('DELETE FROM cart_items WHERE cart_id = $1 RETURNING variant_id, quantity', [guest.id]);
      if (!items.length) return;

      const { rows: [own] } = await c.query('SELECT id FROM carts WHERE user_id = $1 ORDER BY id DESC LIMIT 1 FOR UPDATE', [userId]);
      const bag = own ?? (await c.query('INSERT INTO carts (user_id) VALUES ($1) RETURNING id', [userId])).rows[0];
      for (const { variant_id: variantId, quantity } of items) {
        const { rowCount } = await c.query(
          'UPDATE cart_items SET quantity = GREATEST(quantity, $3) WHERE cart_id = $1 AND variant_id = $2',
          [bag.id, variantId, quantity]
        );
        if (!rowCount) await c.query('INSERT INTO cart_items (cart_id, variant_id, quantity) VALUES ($1, $2, $3)', [bag.id, variantId, quantity]);
      }
      await c.query('UPDATE carts SET updated_at = NOW() WHERE id = $1', [bag.id]);
    });
  } catch (err) {
    logger.error("A guest's bag wasn't moved to their account", { userId, err: err.message });
  }
}
