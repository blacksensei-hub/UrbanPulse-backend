// test/lost-answer.test.js
//
// An order is placed, but the connection drops before the page hears of it, so
// the customer presses the button again, or loads the page again. They get the
// order that's there, and nothing is ordered twice.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import jwt from 'jsonwebtoken';
import pg from 'pg';

import { skipReason } from './support/testdb.js';
import { address, openStore } from './support/store.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
before(async () => { if (!skip) store = await openStore(`urbanpulse_test_lost_${process.pid}`); });
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => { if (!skip) await store.fresh(); });

// Somebody at the checkout, a guest or signed in as `user`, with these in their
// bag. `press` is the button, and gives the answer. With `lost`, the browser
// never gets that: no cookie from it is kept either.
let shoppers = 0;
async function shopper(things, user) {
  shoppers += 1;
  const session = `lost-${shoppers}-${process.pid}`;
  const browser = store.browser();
  const ask = (from, path, body, who = user) => from.call('POST', path, { token: who?.token, headers: { 'x-session-id': session }, body });
  const { id: cartId } = await store.one('INSERT INTO carts (session_id, user_id) VALUES ($1, $2) RETURNING id', [user ? null : session, user?.id ?? null]);
  await store.db.query('INSERT INTO cart_items (cart_id, variant_id) SELECT $1, unnest($2::int[])', [cartId, things.map((thing) => thing.variantId)]);
  return {
    start: async () => {
      const { status, body } = await ask(browser, '/api/orders/attempts');
      assert.equal(status, 201);
      return body.attempt_token;
    },
    press: async (token, { lost = false, ...body } = {}, who = user) => ask(lost ? store.browser() : browser, '/api/orders',
      { email: `lost${shoppers}@example.test`, payment_method: 'cod', shipping_address: address, attempt_token: token, ...body }, who),
    loadAgain: async (token, who = user) => ask(browser, '/api/orders/attempts/result', { attempt_token: token }, who),
    open: ({ id }, who = user) => browser.call('GET', `/api/orders/${id}`, { token: who?.token }),
  };
}
const ordersPlaced = async () => (await store.one('SELECT count(*)::int AS n FROM orders')).n;
const WHO = { 'a guest': async () => undefined, 'a customer': () => store.customer({ credit: 40 }) };

describe('pressing the button again after no answer came', { skip }, () => {
  for (const [who, someone] of Object.entries(WHO)) {
    test(`gives ${who} the order that was placed the first time`, async () => {
      const [tee, cap] = [await store.product(), await store.product()];
      const user = await someone();
      const buyer = await shopper([tee, cap], user);
      const token = await buyer.start();
      const orders = await ordersPlaced();
      const credit = user && { apply_store_credit_ghs: 40 };
      const first = await buyer.press(token, { ...credit, lost: true });
      assert.equal(first.status, 201, JSON.stringify(first.body));

      // As often as they like, also with something changed or missing by then.
      const placed = { ...first.body, already_placed: true };
      delete placed.admin_notes;
      delete placed.awaiting_confirmation;
      for (const change of [{}, { shipping_address: { ...address, city: 'Kumasi' } }, { email: '', shipping_address: {} }]) {
        const again = await buyer.press(token, { ...credit, ...change });
        assert.deepEqual([again.status, again.body], [200, placed]);
      }
      assert.deepEqual([await ordersPlaced(), await store.stockOf(tee.variantId), await store.stockOf(cap.variantId)], [orders + 1, 9, 9]);
      if (user) assert.equal(Number((await store.one('SELECT store_credit_ghs FROM users WHERE id = $1', [user.id])).store_credit_ghs), 0);
      assert.equal((await buyer.open(first.body)).status, 200); // for the thank-you page
    });
  }

  test('finds the order they placed as a guest when they have signed in since', async () => {
    const buyer = await shopper([await store.product()]);
    const token = await buyer.start();
    const { body: placed } = await buyer.press(token, { lost: true });
    const account = await store.customer();
    const { status, body } = await buyer.press(token, {}, account);
    assert.deepEqual([status, body.id], [200, placed.id]);
    assert.equal((await buyer.open(placed, account)).status, 200);
  });

  test('gives them the order that waits for payment, for the next one to take its place', async () => {
    const tee = await store.product({ stock: 1 });
    const buyer = await shopper([tee]);
    const token = await buyer.start();
    const { body: first } = await buyer.press(token, { payment_method: 'paystack', lost: true });
    const { status, body: found } = await buyer.press(token);
    assert.deepEqual([status, found.id, found.payment_method, found.status], [200, first.id, 'paystack', 'pending']);
    const { status: placed, body: next } = await buyer.press(await buyer.start(), { replaces: found.id });
    assert.deepEqual([placed, next.payment_method], [201, 'cod']);
    assert.deepEqual([(await store.orderRow(first.id)).status, await store.stockOf(tee.variantId)], ['cancelled', 0]);
  });

  test('while the first is still being placed waits for it', { timeout: 30_000 }, async () => {
    const buyer = await shopper([await store.product()]);
    const token = await buyer.start();
    const orders = await ordersPlaced();
    // Holds the first one up when it has nearly been placed.
    const gate = new pg.Client(process.env.DATABASE_URL);
    await gate.connect();
    await gate.query('BEGIN');
    await gate.query('LOCK TABLE order_items IN SHARE MODE');
    const waiting = async (n) => {
      const { rows } = await store.db.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
      if (rows.length < n) await wait(20).then(() => waiting(n));
    };
    const first = buyer.press(token, { lost: true });
    await waiting(1);
    const [again, loadedAgain] = [buyer.press(token), buyer.loadAgain(token)];
    await waiting(3);
    await gate.query('COMMIT');
    await gate.end();

    const { status, body } = await first;
    assert.equal(status, 201);
    assert.deepEqual([(await again).status, (await again).body.id, (await loadedAgain).body.id], [200, body.id, body.id]);
    assert.equal(await ordersPlaced(), orders + 1);
  });

  test('twice at the same moment places one order', async () => {
    const tee = await store.product();
    for (let round = 0; round < 5; round += 1) {
      const buyer = await shopper([tee]);
      const token = await buyer.start();
      const answers = await Promise.all([buyer.press(token), buyer.press(token), buyer.press(token)]);
      assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 200, 201], JSON.stringify(answers.map(({ body }) => body.error)));
      assert.equal(new Set(answers.map(({ body }) => body.id)).size, 1);
    }
    assert.equal(await store.stockOf(tee.variantId), 5);
  });

  test("places the order if it wasn't the first time", async () => {
    const tee = await store.product({ stock: 0 });
    const buyer = await shopper([tee]);
    const token = await buyer.start();
    assert.equal((await buyer.press(token, { lost: true })).status, 400);
    assert.equal((await buyer.loadAgain(token)).body, null);
    await store.db.query('UPDATE product_variants SET stock = 1 WHERE id = $1', [tee.variantId]);
    const { status, body } = await buyer.press(token);
    assert.deepEqual([status, body.already_placed, await store.stockOf(tee.variantId)], [201, undefined, 0]);
  });
});

describe('loading the checkout again after no answer came', { skip }, () => {
  for (const [who, someone] of Object.entries(WHO)) {
    test(`finds the order ${who} placed, and they can open it`, async () => {
      const buyer = await shopper([await store.product()], await someone());
      const token = await buyer.start();
      assert.deepEqual(await buyer.loadAgain(token).then(({ status, body }) => [status, body]), [200, null]);
      const { body: placed } = await buyer.press(token, { lost: true });
      await store.db.query("UPDATE orders SET admin_notes = 'Regular customer' WHERE id = $1", [placed.id]);

      const { status, body: order } = await buyer.loadAgain(token);
      assert.deepEqual([status, order.id, order.status, 'admin_notes' in order], [200, placed.id, 'awaiting_confirmation', false]);
      assert.equal((await buyer.open(placed)).status, 200);
    });
  }
});

describe('the id an order is placed with', { skip }, () => {
  test("is given once, and orders placed without one don't take it", async () => {
    const tee = await store.product({ stock: 100 });
    const people = await Promise.all(Array.from({ length: 6 }, () => shopper([tee])));
    const tokens = await Promise.all(people.map((buyer) => buyer.start()));
    const without = await (await shopper([tee])).press();
    const answers = await Promise.all(people.map((buyer, i) => buyer.press(tokens[i])));
    assert.deepEqual(answers.map(({ body }) => body.id), tokens.map((token) => jwt.decode(token).id));
    assert.equal(new Set([without, ...answers].map(({ status, body }) => status === 201 && body.id)).size, 7);
  });

  test("doesn't show a customer's order to whoever uses the browser next", async () => {
    const buyer = await shopper([await store.product()], await store.customer());
    const token = await buyer.start();
    await buyer.press(token);
    const orders = await ordersPlaced();
    for (const next of [{}, await store.customer()]) {
      const { status, body } = await buyer.loadAgain(token, next);
      assert.deepEqual([status, Object.keys(body)], [409, ['error']]);
    }
    const other = await shopper([await store.product()], await store.customer());
    assert.equal((await other.press(token)).status, 409);
    assert.equal(await ordersPlaced(), orders);
  });

  test('has to be one of ours, from the last day. Otherwise the order gets its own', async () => {
    const tee = await store.product({ stock: 100 });
    const { body: theirs } = await (await shopper([tee])).press();
    const sign = (what, options, secret = process.env.JWT_SECRET) => jwt.sign({ type: 'order_attempt', id: theirs.id, ...what }, secret, options);
    const wrong = [undefined, null, '', 'x', 7, {}, [], theirs.id, sign({}, { expiresIn: -10 }), sign({ type: 'placed_orders' }), sign({}, {}, 'another-secret')];
    for (const token of wrong) {
      const buyer = await shopper([tee]);
      assert.equal((await buyer.loadAgain(token)).body, null);
      const { status, body } = await buyer.press(token);
      assert.equal(status, 201, JSON.stringify(body));
      assert.notEqual(body.id, theirs.id);
    }
    assert.equal(await store.stockOf(tee.variantId), 100 - 1 - wrong.length);
  });
});
