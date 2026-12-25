// test/checkout-rush.test.js
//
// Many people buying at once. Orders for the same things take turns, also with
// refunds, returns and payments that arrive late, so nobody's order fails
// because of somebody else's.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import pg from 'pg';

import { skipReason } from './support/testdb.js';
import { address, openStore } from './support/store.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
let invalidateSettings;
before(async () => {
  if (skip) return;
  // Which item of a bag the database reads first can depend on how many products
  // there are. This way it reads them in the order they were added.
  process.env.PGOPTIONS = '-c enable_hashjoin=off -c enable_mergejoin=off -c enable_seqscan=off';
  store = await openStore(`urbanpulse_test_rush_${process.pid}`);
  ({ invalidateSettings } = await import('../src/utils/settingsCache.js'));
});
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => { if (!skip) await store.fresh(); });

// ── Fixtures ─────────────────────────────────────────────────────────
let bags = 0;
// Puts one of each in a bag, in this order. Returns what places the order.
async function fillBag(things, { user, ...body } = {}) {
  bags += 1;
  const session = user ? null : `rush-session-${bags}`;
  const { id } = await store.one('INSERT INTO carts (session_id, user_id) VALUES ($1, $2) RETURNING id', [session, user?.id ?? null]);
  for (const { variantId } of things) {
    await store.db.query('INSERT INTO cart_items (cart_id, variant_id, quantity) VALUES ($1, $2, 1)', [id, variantId]);
  }
  return () => store.call('POST', '/api/orders', {
    token: user?.token,
    headers: user ? {} : { 'x-session-id': session },
    body: { email: user?.email ?? `rush${bags}@example.test`, payment_method: 'cod', shipping_address: address, ...body },
  });
}

// Starts these together, with every change to stock taking a moment, so that
// they meet halfway. Returns their answers.
async function allAtOnce(...requests) {
  await store.db.query('CREATE FUNCTION take_a_moment() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.05); RETURN NEW; END $$');
  for (const table of ['product_variants', 'products']) {
    await store.db.query(`CREATE TRIGGER take_a_moment BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION take_a_moment()`);
  }
  try {
    return await Promise.all(requests.map((request) => request()));
  } finally {
    await store.db.query('DROP FUNCTION take_a_moment CASCADE');
  }
}

// Makes a request halfway through an order, which has taken the first of its
// things and is about to write that down. Returns both answers.
async function halfway(placeOrder, request) {
  const gate = new pg.Client(process.env.DATABASE_URL);
  await gate.connect();
  await gate.query('BEGIN');
  await gate.query('LOCK TABLE order_items IN SHARE MODE');
  const waiting = async (n) => {
    const { rows } = await store.db.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    if (rows.length < n) await wait(20).then(() => waiting(n));
  };
  try {
    const order = placeOrder();
    await waiting(1);
    const other = request();
    await waiting(2);
    await gate.query('COMMIT');
    return await Promise.all([other, order]);
  } finally {
    await gate.end();
  }
}

describe('things many people want', { skip }, () => {
  test('everyone gets their order, whatever order their bags are in', async () => {
    const things = [
      await store.product({ preorder: { limit: 50 } }), await store.product(),
      await store.product({ preorder: { limit: null } }), await store.product(),
    ];
    const bagsFilled = [];
    for (let i = 0; i < 6; i += 1) bagsFilled.push(await fillBag(i % 2 ? things : things.toReversed()));

    const answers = await allAtOnce(...bagsFilled);
    assert.deepEqual(answers.map((a) => a.status), Array(6).fill(201), JSON.stringify(answers.map((a) => a.body.error)));
    assert.deepEqual([await store.stockOf(things[1].variantId), await store.stockOf(things[3].variantId)], [4, 4]);
    assert.deepEqual([await store.preorders(things[0].productId), await store.preorders(things[2].productId)], [6, 6]);
  });

  // An order for these, to be paid through Paystack. Its lines are the other way
  // round, as they can be once an order was edited.
  async function orderFor(things, user) {
    const { body: order } = await (await fillBag(things, { user, payment_method: 'paystack' }))();
    await store.db.query('UPDATE orders SET paystack_reference = order_number WHERE id = $1', [order.id]);
    await store.db.query(
      'WITH line AS (DELETE FROM order_items WHERE order_id = $1 RETURNING *) INSERT INTO order_items SELECT * FROM line ORDER BY id DESC',
      [order.id],
    );
    return order;
  }
  const typed = (things) => ({
    payment_method: 'cod',
    customer: { name: 'Yaw Boateng', email: `yaw${bags}@example.test`, phone: '0245550000' },
    items: things.map(({ variantId }) => ({ variant_id: variantId, quantity: 1 })),
    shipping_address: { name: 'Yaw Boateng', address_line1: '7 High St', city: 'Kumasi', region: 'Ashanti', phone: '0245550000' },
  });

  // What else can change their stock while somebody checks out. Each is given
  // the things, one of them a pre-order, and a customer. It returns the request
  // to make, and how many of each that takes in the end.
  const MEANWHILE = {
    'a payment arrives for an order that had run out of time': async (things, user) => {
      const order = await orderFor(things, user);
      await store.makeOverdue(order.id);
      await store.runExpiry();
      assert.equal((await store.orderRow(order.id)).status, 'cancelled');
      const arrive = async () => {
        await store.pay(order);
        return { status: (await store.orderRow(order.id)).status === 'processing' ? 200 : 500 };
      };
      return { request: arrive, takes: 1 };
    },
    'an order is refunded': async (things, user) => {
      const order = await orderFor(things, user);
      await store.pay(order);
      return { request: () => store.admin('POST', `/orders/${order.id}/refund`), takes: 0 };
    },
    'a return is refunded': async (things, user) => {
      const order = await orderFor(things.slice(1), user);
      await store.pay(order);
      const { id } = await store.one(
        "INSERT INTO returns (order_id, user_id, rma_number, status, resolution, reason_code) VALUES ($1, $2, $3, 'received', 'store_credit', 'damaged') RETURNING id",
        [order.id, user.id, `RMA-RUSH-${order.id}`],
      );
      await store.db.query(
        'INSERT INTO return_items (return_id, order_item_id, quantity, variant_id) SELECT $1, id, quantity, variant_id FROM order_items WHERE order_id = $2 ORDER BY variant_id DESC',
        [id, order.id],
      );
      return { request: () => store.admin('POST', `/returns/${id}/refund`, { refund_amount_ghs: 50, restock: true }), takes: 0 };
    },
    'they had not paid for an order yet, and order again': async (things, user) => {
      const { body: order } = await (await fillBag(things, { user, payment_method: 'paystack' }))();
      return { request: await fillBag(things.toReversed(), { user, payment_method: 'paystack', replaces: order.id }), takes: 1 };
    },
    'an admin places an order': async (things) => ({ request: () => store.admin('POST', '/orders/manual', typed(things)), takes: 1 }),
    'an admin adds them to an order': async (things) => {
      const order = await store.placeOrder({ variantId: (await store.product()).variantId });
      const items = things.map(({ variantId }) => ({ action: 'add', variant_id: variantId, quantity: 1 }));
      return { request: () => store.admin('PUT', `/orders/${order.id}/edit`, { reason: 'Customer asked', items }), takes: 1 };
    },
  };
  for (const [what, getReady] of Object.entries(MEANWHILE)) {
    // The customer whose order it is may also be the one checking out.
    for (const who of getReady.length > 1 ? ['somebody else', 'the same customer'] : ['somebody']) {
      test(`${what} while ${who} checks out`, async () => {
        const owner = await store.customer({ credit: 40 });
        const shopper = who === 'the same customer' ? owner : await store.customer({ credit: 40 });
        const [preorder, a, b] = [await store.product({ preorder: { limit: 50 } }), await store.product(), await store.product()];
        const { request, takes } = await getReady([preorder, a, b], owner);
        const checkOut = await fillBag([a, b, preorder], { user: shopper, apply_store_credit_ghs: 40 });

        const [other, order] = await allAtOnce(request, checkOut);
        assert.equal(other.status < 300, true, JSON.stringify(other));
        assert.equal(order.status, 201, JSON.stringify(order.body));
        assert.deepEqual([await store.stockOf(a.variantId), await store.stockOf(b.variantId)], [9 - takes, 9 - takes]);
      });
    }
  }

  test('two customers who hadn\'t paid yet each order what the other one had', async () => {
    const [a, b, drop] = [await store.product(), await store.product(), await store.product({ preorder: { limit: 50 } })];
    for (const [one, other] of [[a, b], [a, drop]]) {
      const again = await Promise.all([[one, other], [other, one]].map(async ([had, wants]) => {
        const user = await store.customer();
        const { body: { id } } = await (await fillBag([had], { user, payment_method: 'paystack' }))();
        return fillBag([wants], { user, replaces: id });
      }));
      const answers = await allAtOnce(...again);
      assert.deepEqual(answers.map((answer) => answer.status), [201, 201], JSON.stringify(answers.map((answer) => answer.body.error)));
    }
    assert.deepEqual([await store.stockOf(a.variantId), await store.stockOf(b.variantId), await store.preorders(drop.productId)], [8, 9, 1]);
  });

  // These get what a return or a refund gives back from stock, and an order gets
  // to them last, because they've gone on pre-order since.
  for (const what of ['an order is refunded', 'a return is refunded']) {
    test(`${what} halfway through an order, with one of its things on pre-order by now`, { timeout: 30_000 }, async () => {
      const [preorder, a, b] = [await store.product({ preorder: { limit: 50 } }), await store.product(), await store.product()];
      const { request, takes } = await MEANWHILE[what]([preorder, a, b], await store.customer());
      await store.db.query('UPDATE products SET is_preorder = true WHERE id = $1', [a.productId]);

      const [other, order] = await halfway(await fillBag([a, b]), request);
      assert.deepEqual([other.status < 300, order.status], [true, 201], JSON.stringify([other.body, order.body]));
      assert.deepEqual([await store.stockOf(a.variantId), await store.stockOf(b.variantId)], [10 - takes, 9 - takes]);
    });
  }

  // An admin changes a product with these sizes, listed the other way round.
  // Each returns the request to make.
  const CHANGES = {
    'saves a product': async (productId, sizes) => {
      const variants = sizes.toReversed().map((id) => ({ id, size: `Size ${id}`, stock: 10, stock_seen: 10 }));
      return () => store.admin('PUT', `/products/${productId}`, { name: 'Renamed', variants });
    },
    'imports a file': async (productId) => {
      const [columns, ...lines] = (await store.exportCsv()).split('\n');
      const its = lines.filter((line) => line.startsWith(`"${productId}",`)).toReversed();
      return () => store.importCsv([columns, ...its].join('\n'));
    },
  };
  for (const [what, getReady] of Object.entries(CHANGES)) {
    for (const preorder of [null, { limit: 50 }]) {
      test(`an admin ${what} halfway through ${preorder ? 'a pre-order' : 'an order'} for all its sizes`, { timeout: 30_000 }, async () => {
        const { productId, variantId } = await store.product({ preorder });
        const { rows } = await store.db.query(
          'INSERT INTO product_variants (product_id, size, stock) SELECT $1, n, 10 FROM generate_series(36, 43) n RETURNING id', [productId],
        );
        const sizes = [variantId, ...rows.map((v) => v.id)];
        const change = await getReady(productId, sizes);

        const [changed, order] = await halfway(await fillBag(sizes.map((id) => ({ variantId: id }))), change);
        assert.deepEqual([changed.status, order.status], [200, 201], JSON.stringify([changed.body, order.body]));
        const { rows: stock } = await store.db.query('SELECT DISTINCT stock FROM product_variants WHERE product_id = $1', [productId]);
        // One of every size sold, and none forgotten. A pre-order doesn't take from the stock.
        assert.deepEqual([stock, await store.preorders(productId)], preorder ? [[{ stock: 10 }], 9] : [[{ stock: 9 }], 0]);
      });
    }
  }
});

test('twenty orders placed as the app starts do not wait for each other for good', { skip, timeout: 30_000 }, async () => {
  const bagsFilled = [];
  for (let i = 0; i < 20; i += 1) bagsFilled.push(await fillBag([await store.product()]));
  // They meet with all twenty connections in use, before the app has read its settings.
  const gate = new pg.Client(process.env.DATABASE_URL);
  await gate.connect();
  await gate.query('BEGIN');
  await gate.query('LOCK TABLE cart_items');
  invalidateSettings();
  const answers = Promise.all(bagsFilled.map((checkOut) => checkOut()));
  const waiting = async () => (await gate.query("SELECT count(*)::int AS n FROM pg_locks WHERE relation = 'cart_items'::regclass AND NOT granted")).rows[0].n;
  while (await waiting() < 20) await wait(20);
  await gate.query('COMMIT');
  await gate.end();
  assert.deepEqual((await answers).map((a) => a.status), Array(20).fill(201));
});
