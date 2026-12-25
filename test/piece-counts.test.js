// test/piece-counts.test.js
//
// "5 items" in a list is how many things there are, not how many lines: who
// packs an order goes by it.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { skipReason } from './support/testdb.js';
import { openStore } from './support/store.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
before(async () => { if (!skip) store = await openStore(`urbanpulse_test_counts_${process.pid}`); });
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => { if (!skip) await store.fresh(); });

// Four of one thing and one of another.
async function fiveThings() {
  const user = await store.customer();
  const order = await store.paidOrder({ variantId: (await store.product()).variantId, qty: 4, user });
  const { variantId, name } = await store.product();
  await store.db.query(
    'INSERT INTO order_items (order_id, product_name, quantity, unit_price, variant_id) VALUES ($1, $2, 1, 200, $3)',
    [order.id, name, variantId],
  );
  const set = (columns) => store.db.query(`UPDATE orders SET ${columns} WHERE id = $1`, [order.id]);
  return { user, order, set };
}
const found = async (request, id) => {
  const { status, body } = await request;
  assert.equal(status, 200);
  return body.find((row) => row.id === id);
};
const today = async (queue, id) => {
  const { status, body } = await store.admin('GET', '/today');
  assert.equal(status, 200);
  return body.queues[queue].find((row) => row.id === id).items_count;
};

describe('how many items a list says there are', { skip }, () => {
  test('in an order: with the customer, to confirm, and to pack', async () => {
    const { user, order, set } = await fiveThings();
    assert.equal((await found(store.admin('GET', `/customers/${user.id}/orders`), order.id)).item_count, 5);

    await set("status = 'processing', payment_status = 'paid'");
    assert.equal(await today('orders_to_ship', order.id), 5);
    await set("status = 'awaiting_confirmation', payment_status = 'pending', payment_method = 'cod'");
    assert.equal(await today('cod_awaiting_confirmation', order.id), 5);
  });

  test('in a return: for the customer, in the list, and to approve', async () => {
    const { user, order, set } = await fiveThings();
    await set("status = 'delivered', payment_status = 'paid'");
    const [four, one] = await store.lines(order.id);
    const { status, body } = await store.call('POST', '/api/returns', {
      token: user.token,
      body: { order_id: order.id, resolution: 'refund', items: [{ order_item_id: four.id, quantity: 3 }, { order_item_id: one.id, quantity: 1 }] },
    });
    assert.equal(status, 201);
    assert.equal((await found(store.call('GET', '/api/returns/me', { token: user.token }), body.id)).item_count, 4);
    assert.equal((await found(store.admin('GET', '/returns'), body.id)).item_count, 4);
    assert.equal(await today('returns_awaiting_approval', body.id), 4);
  });
});
