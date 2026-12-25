/**
 * The order in which lines take or give back what they sell: items in stock
 * first, then pre-orders. Everything that changes stock follows it. If two
 * orders took the same things in different orders, each could end up waiting
 * for the other, and the database would stop one of them.
 *
 * Reading a size's stock to change it locks the size FOR NO KEY UPDATE. The line
 * of a pre-order only refers to its size, but it would wait for a FOR UPDATE, and
 * by then its order holds the product that the other one may be waiting for.
 */
export const byStockOrder = (a, b) => Boolean(a.is_preorder) - Boolean(b.is_preorder)
  || (a.is_preorder ? a.product_id - b.product_id : a.variant_id - b.variant_id);

/**
 * Locks the stock of all these lines, in that order. For a transaction that
 * goes through it more than once, giving some back and then taking some.
 */
export async function lockStock(client, items) {
  const lock = (table, ids) => client.query(`SELECT 1 FROM ${table} WHERE id = ANY($1::int[]) ORDER BY id FOR NO KEY UPDATE`, [ids]);
  await lock('product_variants', items.filter((item) => !item.is_preorder).map((item) => item.variant_id));
  await lock('products', items.filter((item) => item.is_preorder).map((item) => item.product_id));
}
