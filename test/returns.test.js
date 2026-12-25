// test/returns.test.js
//
// Asking to send things back: never more of them than were bought, however
// it's asked.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';

import { skipReason } from './support/testdb.js';
import { openStore } from './support/store.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
before(async () => { if (!skip) store = await openStore(`urbanpulse_test_returns_${process.pid}`); });
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => { if (!skip) await store.fresh(); });

// An order that has arrived: `quantities` says how many of each thing.
async function delivered(...quantities) {
  const user = await store.customer();
  const order = await store.paidOrder({ variantId: (await store.product()).variantId, qty: quantities[0], user });
  for (const quantity of quantities.slice(1)) {
    const { variantId, name } = await store.product();
    await store.db.query(
      'INSERT INTO order_items (order_id, product_name, quantity, unit_price, variant_id) VALUES ($1, $2, $3, 200, $4)',
      [order.id, name, quantity, variantId],
    );
  }
  await store.db.query("UPDATE orders SET status = 'delivered' WHERE id = $1", [order.id]);
  await store.db.query("INSERT INTO order_status_history (order_id, status) VALUES ($1, 'delivered')", [order.id]);
  const lines = await store.lines(order.id);

  // Each of `asked` is [which thing, how many].
  const ask = async (...asked) => {
    const { status, body } = await store.call('POST', '/api/returns', {
      token: user.token,
      body: {
        order_id: order.id, resolution: 'refund',
        items: asked.map(([n, quantity]) => ({ order_item_id: lines[n].id, quantity, reason_code: 'damaged' })),
      },
    });
    return { status, body };
  };
  // What's in the returns of this order: for each return, [which thing, how many].
  const returns = async () => {
    const { rows } = await store.db.query(
      `SELECT ri.return_id, ri.order_item_id, ri.quantity, ri.variant_id
         FROM return_items ri JOIN returns r ON r.id = ri.return_id
        WHERE r.order_id = $1 ORDER BY ri.return_id, ri.id`,
      [order.id],
    );
    for (const row of rows) assert.equal(row.variant_id, lines.find((l) => l.id === row.order_item_id).variant_id);
    const ids = [...new Set(rows.map((r) => r.return_id))];
    return ids.map((id) => rows.filter((r) => r.return_id === id)
      .map((r) => [lines.findIndex((l) => l.id === r.order_item_id), r.quantity]));
  };
  return { user, order, lines, ask, returns };
}

describe('asking for a return', { skip }, () => {
  test('the same thing listed twice counts as both together', async () => {
    const bought = await delivered(1);
    const { status, body } = await bought.ask([0, 1], [0, 1]);
    assert.deepEqual([status, body.error], [400, `You can return 1 of "${bought.lines[0].product_name}"`]);
    assert.deepEqual(await bought.returns(), []);
    assert.equal((await store.one('SELECT count(*)::int AS n FROM returns WHERE order_id = $1', [bought.order.id])).n, 0);
  });

  test('if there are that many, it becomes one line of the return', async () => {
    const bought = await delivered(3, 1);
    assert.equal((await bought.ask([0, 1], [1, 1], [0, 2])).status, 201);
    assert.deepEqual(await bought.returns(), [[[0, 3], [1, 1]]]);
  });

  test('of several requests at the same moment, one is saved', async () => {
    const bought = await delivered(1);
    // None can be saved until all of them have got that far.
    const hold = await store.db.connect();
    let asking;
    try {
      await hold.query('BEGIN');
      await hold.query('LOCK TABLE returns IN SHARE MODE');
      asking = Array.from({ length: 4 }, () => bought.ask([0, 1]));
      await wait(500);
      await hold.query('COMMIT');
    } finally {
      hold.release();
    }
    const answers = await Promise.all(asking);
    assert.deepEqual(answers.map((a) => a.status).sort(), [201, 400, 400, 400]);
    const refused = `You've already asked to return "${bought.lines[0].product_name}"`;
    for (const { status, body } of answers) if (status === 400) assert.equal(body.error, refused);
    assert.deepEqual(await bought.returns(), [[[0, 1]]]);
  });

  test('what was asked for before counts too, unless it was rejected', async () => {
    const bought = await delivered(3);
    const name = bought.lines[0].product_name;
    const first = await bought.ask([0, 2]);
    assert.equal(first.status, 201);
    const more = await bought.ask([0, 2]);
    assert.deepEqual([more.status, more.body.error], [400, `You can return 1 more of "${name}"`]);

    assert.equal((await store.admin('POST', `/returns/${first.body.id}/reject`, { admin_note: 'Worn.' })).status, 200);
    assert.equal((await bought.ask([0, 3])).status, 201);
    const none = await bought.ask([0, 1]);
    assert.deepEqual([none.status, none.body.error], [400, `You've already asked to return "${name}"`]);
  });

  test('an admin changing the order at the same moment goes first or second, never in between', async () => {
    const bought = await delivered(2);
    // The admin is lowering the quantity to 1.
    const admin = await store.db.connect();
    try {
      await admin.query('BEGIN');
      await admin.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [bought.order.id]);
      const asking = bought.ask([0, 2]);
      await wait(300);
      await admin.query('UPDATE order_items SET quantity = 1 WHERE id = $1', [bought.lines[0].id]);
      await admin.query('COMMIT');
      const { status, body } = await asking;
      assert.deepEqual([status, body.error], [400, `You can return 1 of "${bought.lines[0].product_name}"`]);
    } finally {
      admin.release();
    }
    assert.deepEqual(await bought.returns(), []);
  });

  test('only for what is in the order, and in whole numbers', async () => {
    const [mine, other] = [await delivered(2), await delivered(2)];
    const body = (items) => ({ order_id: mine.order.id, resolution: 'refund', items });
    const ask = async (items) => {
      const res = await store.call('POST', '/api/returns', { token: mine.user.token, body: body(items) });
      return [res.status, res.body.error];
    };
    const [{ id }] = mine.lines;
    const notInIt = [400, "One of those items isn't part of this order."];
    assert.deepEqual(await ask([{ order_item_id: other.lines[0].id, quantity: 1 }]), notInIt);
    assert.deepEqual(await ask([{ order_item_id: id, quantity: 1 }, null]), notInIt);
    for (const quantity of [0, -1, 1.5, '1', null]) {
      assert.equal((await ask([{ order_item_id: id, quantity }]))[0], 400, `quantity ${quantity}`);
    }
    assert.deepEqual(await ask([]), [400, 'At least one item is required']);
    assert.deepEqual(await mine.returns(), []);
  });

  test("only for the customer's own order, and only once it has arrived, for 30 days", async () => {
    const bought = await delivered(1);
    const stranger = await store.customer();
    const theirs = await store.call('POST', '/api/returns', {
      token: stranger.token,
      body: { order_id: bought.order.id, resolution: 'refund', items: [{ order_item_id: bought.lines[0].id, quantity: 1 }] },
    });
    assert.deepEqual([theirs.status, theirs.body.error], [404, "We couldn't find that order."]);

    await store.db.query("UPDATE order_status_history SET created_at = NOW() - INTERVAL '31 days' WHERE order_id = $1 AND status = 'delivered'", [bought.order.id]);
    const late = await bought.ask([0, 1]);
    assert.deepEqual([late.status, late.body.error], [400, 'Return window has expired (30 days from delivery)']);

    await store.db.query("UPDATE orders SET status = 'shipped' WHERE id = $1", [bought.order.id]);
    const early = await bought.ask([0, 1]);
    assert.deepEqual([early.status, early.body.error], [400, 'Order has not been delivered yet']);
    assert.deepEqual(await bought.returns(), []);
  });
});
