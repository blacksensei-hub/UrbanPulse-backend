/**
 * The order in which lines take or give back what they sell: items in stock
 * first, then pre-orders. Everything that changes stock follows it. If two
 * orders took the same things in different orders, each could end up waiting
 * for the other, and the database would stop one of them.
 */
export const byStockOrder = (a, b) => Boolean(a.is_preorder) - Boolean(b.is_preorder)
  || (a.is_preorder ? a.product_id - b.product_id : a.variant_id - b.variant_id);
