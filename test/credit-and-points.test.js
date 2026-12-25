// test/credit-and-points.test.js
//
// Store credit and points at the checkout. The page can have been open since
// they were last spent. Its total is too low then, so the order isn't placed,
// and the answer says what's left.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import pg from 'pg';

import { skipReason } from './support/testdb.js';
import { address, openStore } from './support/store.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
before(async () => { if (!skip) store = await openStore(`urbanpulse_test_credit_${process.pid}`); });
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => { if (!skip) await store.fresh(); });

// A customer with these balances, and a checkout page that's open.
let sessions = 0;
async function atTheCheckout(balances) {
  const user = await store.customer(balances);
  const session = `credit-${sessions += 1}-${process.pid}`;
  const fill = async (thing) => {
    const cart = await store.one('SELECT id FROM carts WHERE user_id = $1', [user.id])
      ?? await store.one('INSERT INTO carts (user_id) VALUES ($1) RETURNING id', [user.id]);
    await store.db.query('INSERT INTO cart_items (cart_id, variant_id) VALUES ($1, $2)', [cart.id, thing.variantId]);
  };
  const order = async (body, { token } = user) => {
    const res = await store.call('POST', '/api/orders', {
      token, headers: { 'x-session-id': session },
      body: { email: user.email, payment_method: 'cod', shipping_address: address, ...body },
    });
    return { status: res.status, body: res.body };
  };
  const left = async () => {
    const u = await store.one('SELECT store_credit_ghs, loyalty_points FROM users WHERE id = $1', [user.id]);
    return { credit: Number(u.store_credit_ghs), points: u.loyalty_points };
  };
  const orders = async () => (await store.one('SELECT count(*)::int AS n FROM orders WHERE user_id = $1', [user.id])).n;
  return { user, session, fill, order, left, orders };
}

describe('an order that counts on more store credit or points than there are', { skip }, () => {
  for (const [what, balances, asked] of [
    ['store credit', { credit: 40 }, { apply_store_credit_ghs: 40 }],
    ['points', { points: 300 }, { apply_loyalty_points: 300 }],
    ['either of both', { credit: 40, points: 300 }, { apply_store_credit_ghs: 40, apply_loyalty_points: 300 }],
  ]) {
    test(`(${what}) isn't placed, and the answer says what's left`, async () => {
      const tee = await store.product();
      const buyer = await atTheCheckout(balances);
      await buyer.fill(tee);
      assert.equal((await buyer.order(asked)).status, 201);
      assert.deepEqual(await buyer.left(), { credit: 0, points: 0 });

      // Something else, from the same page.
      await buyer.fill(tee);
      const { status, body } = await buyer.order(asked);
      assert.deepEqual([status, body.details], [409, { credit: 0, points: 0 }]);
      assert.match(body.error, /have changed, and so has the total/);
      assert.deepEqual([await buyer.orders(), await store.stockOf(tee.variantId), await buyer.left()], [1, 9, { credit: 0, points: 0 }]);

      assert.equal((await buyer.order()).status, 201);
      assert.equal(await store.stockOf(tee.variantId), 8);
    });
  }

  test('even by a pesewa', async () => {
    const buyer = await atTheCheckout({ credit: 24.99 });
    await buyer.fill(await store.product());
    assert.deepEqual((await buyer.order({ apply_store_credit_ghs: 25 })).body.details, { credit: 24.99, points: 0 });
    assert.equal((await buyer.order({ apply_store_credit_ghs: 24.99 })).status, 201);
    assert.equal((await buyer.left()).credit, 0);
  });

  test('is told what the last order holds too, while it waits for payment', async () => {
    const buyer = await atTheCheckout({ credit: 40, points: 300 });
    await buyer.fill(await store.product());
    const { body: last } = await buyer.order({ payment_method: 'paystack', apply_store_credit_ghs: 40, apply_loyalty_points: 300 });
    const again = { payment_method: 'paystack', replaces: last.id };
    const { status, body } = await buyer.order({ ...again, apply_store_credit_ghs: 45 });
    assert.deepEqual([status, body.details], [409, { credit: 40, points: 300 }]);
    // That one stays as it was, and goes once the next is right.
    assert.deepEqual([(await store.orderRow(last.id)).status, await buyer.left()], ['pending', { credit: 0, points: 0 }]);
    assert.equal((await buyer.order({ ...again, apply_store_credit_ghs: 40, apply_loyalty_points: 300 })).status, 201);
    assert.equal((await store.orderRow(last.id)).status, 'cancelled');
  });

  test("counts on points while they're switched off", async () => {
    const buyer = await atTheCheckout({ points: 300 });
    await buyer.fill(await store.product());
    await store.fresh({ feature_loyalty: false });
    assert.deepEqual((await buyer.order({ apply_loyalty_points: 300 })).body.details, { credit: 0, points: 0 });
    assert.deepEqual([await buyer.orders(), (await buyer.left()).points], [0, 300]);
  });

  test("comes from a customer who isn't signed in any more: they're told that", async () => {
    const tee = await store.product();
    const buyer = await atTheCheckout({ credit: 40 });
    const cart = await store.one('INSERT INTO carts (session_id) VALUES ($1) RETURNING id', [buyer.session]);
    await store.db.query('INSERT INTO cart_items (cart_id, variant_id) VALUES ($1, $2)', [cart.id, tee.variantId]);
    const { status, body } = await buyer.order({ apply_store_credit_ghs: 40 }, {});
    assert.deepEqual([status, body.details, await store.stockOf(tee.variantId)], [409, { credit: 0, points: 0 }, 10]);
    assert.match(body.error, /^You're signed out/);
  });

  test("can't slip through with another one at the same moment", { timeout: 30_000 }, async () => {
    const buyer = await atTheCheckout({ credit: 40 });
    await buyer.fill(await store.product());
    // Both have looked at the credit, and wait to write down what they take.
    const gate = new pg.Client(process.env.DATABASE_URL);
    await gate.connect();
    await gate.query('BEGIN');
    await gate.query('LOCK TABLE order_items IN SHARE MODE');
    const both = [buyer.order({ apply_store_credit_ghs: 40 }), buyer.order({ apply_store_credit_ghs: 40 })];
    const waiting = () => store.one("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    while ((await waiting()).n < 2) await wait(20);
    await gate.query('COMMIT');
    await gate.end();

    const answers = (await Promise.all(both)).sort((a, b) => a.status - b.status);
    assert.deepEqual(answers.map((res) => res.status), [201, 409]);
    assert.deepEqual([answers[1].body.details, await buyer.left()], [{ credit: 0, points: 0 }, { credit: 0, points: 0 }]);
  });
});
