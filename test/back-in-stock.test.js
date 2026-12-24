// test/back-in-stock.test.js
//
// "Tell me when it's back" when an order nobody paid gives its stock back:
// whoever waits for that size is told, once, and no shopper waits for it.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';

import { skipReason } from './support/testdb.js';
import { openStore } from './support/store.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
let lookAgain;
let notifyBackInStock;
before(async () => {
  if (skip) return;
  store = await openStore(`urbanpulse_test_back_${process.pid}`);
  ({ lookAgain } = await import('../src/middleware/releaseOverdue.js'));
  ({ notifyBackInStock } = await import('../src/utils/stockAlerts.js'));
});
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => {
  if (skip) return;
  await store.paused();
  await store.db.query('DELETE FROM stock_alerts');
  await store.db.query("UPDATE orders SET status = 'cancelled' WHERE status = 'pending'");
  await store.fresh();
});

// ── Fixtures ─────────────────────────────────────────────────────────
// The last ones of a size, taken by an order that ran out of time to pay.
async function takenByUnpaidOrder({ stock = 1 } = {}) {
  const item = await store.product({ stock });
  const order = await store.placeOrder({ variantId: item.variantId, qty: stock, payment_method: 'paystack' });
  assert.equal(await store.stockOf(item.variantId), 0);
  await store.makeOverdue(order.id);
  return { ...item, order };
}
const waitFor = ({ variantId, productId }, { email = null, phone = null }) => store.db.query(
  'INSERT INTO stock_alerts (variant_id, product_id, email, phone) VALUES ($1, $2, $3, $4)', [variantId, productId, email, phone],
);
// A shopper's request that looks for orders that ran out of time, however
// recent the last look was.
const shop = () => {
  lookAgain();
  return store.call('POST', '/api/orders/track', { body: {} });
};
const stillWaiting = async () => (await store.db.query('SELECT email FROM stock_alerts WHERE notified_at IS NULL ORDER BY id')).rows.map((r) => r.email);
const told = () => store.mail.accepted.filter((m) => /Back_in_stock/.test(m.subject)).map((m) => m.to).sort();

describe('an unpaid order that gives its stock back', { skip }, () => {
  test('is news for whoever waits for that size, once', async () => {
    const item = await takenByUnpaidOrder();
    const soldOut = await store.product({ stock: 0 });
    await waitFor(item, { email: 'ama@example.test' });
    await waitFor(item, { phone: '233244000001' });
    await waitFor(soldOut, { email: 'kofi@example.test' });

    await shop();
    await store.paused();
    assert.equal(await store.stockOf(item.variantId), 1);
    assert.deepEqual(told(), ['ama@example.test']);
    assert.ok(store.mail.to('ama@example.test')[0].body.includes(item.name));
    assert.deepEqual(store.sms.sent.map((m) => m.to), ['233244000001']);
    assert.deepEqual(await stillWaiting(), ['kofi@example.test'], 'the other size is still sold out');

    await shop();
    await store.paused();
    assert.equal(told().length, 1);
  });

  test("doesn't make the shopper wait for the messages", async () => {
    await waitFor(await takenByUnpaidOrder(), { email: 'ama@example.test' });
    // The mail server answers only once the shopper has been answered.
    let letThrough;
    const answered = new Promise((resolve) => { letThrough = resolve; });
    let waited = false;
    const giveUp = setTimeout(() => { waited = true; letThrough(); }, 3000);
    store.mail.onMessage = () => answered;

    await shop();
    clearTimeout(giveUp);
    letThrough();
    await store.paused();
    assert.equal(waited, false);
    assert.deepEqual(told(), ['ama@example.test'], 'sent before Vercel would pause the app');
  });

  test('nobody is told anything when nothing came free', async () => {
    const item = await store.product({ stock: 0 });
    await waitFor(item, { email: 'ama@example.test' });
    // In stock again without an admin or a release: not this request's news.
    await store.db.query('UPDATE product_variants SET stock = 1 WHERE id = $1', [item.variantId]);
    await shop();
    await store.paused();
    assert.deepEqual(told(), []);
  });

  test('stays released when a message fails, and the daily job tries it again', async () => {
    const item = await takenByUnpaidOrder();
    await waitFor(item, { email: 'ama@example.test' });
    store.mail.refuse = true;
    await shop();
    await store.paused();
    assert.equal((await store.orderRow(item.order.id)).status, 'cancelled');
    assert.equal(await store.stockOf(item.variantId), 1);
    assert.deepEqual(await stillWaiting(), ['ama@example.test']);

    store.mail.refuse = false;
    assert.equal((await store.runExpiry()).status, 200);
    assert.deepEqual(told(), ['ama@example.test']);
    assert.deepEqual(await stillWaiting(), []);
  });

  test('is told about even if another order in the same run cannot be released', async () => {
    const [fine, broken] = [await takenByUnpaidOrder(), await takenByUnpaidOrder()];
    await waitFor(fine, { email: 'ama@example.test' });
    await store.db.query(`ALTER TABLE orders ADD CONSTRAINT broken_on_purpose CHECK (id <> ${broken.order.id} OR status = 'pending')`);
    try {
      await shop();
      await store.paused();
      assert.deepEqual(told(), ['ama@example.test']);

      await store.db.query('UPDATE stock_alerts SET notified_at = NULL');
      assert.equal((await store.runExpiry()).status, 500, 'the daily run still shows as failed');
      assert.equal(told().length, 2);
    } finally {
      await store.db.query('ALTER TABLE orders DROP CONSTRAINT broken_on_purpose');
    }
  });
});

describe('telling everyone who waits', { skip }, () => {
  test('two runs at once tell nobody twice', async () => {
    const item = await store.product({ stock: 3 });
    const people = Array.from({ length: 12 }, (_, i) => `shopper-${String(i).padStart(2, '0')}@example.test`);
    for (const email of people) await waitFor(item, { email });
    const counts = await Promise.all([notifyBackInStock(), notifyBackInStock(), notifyBackInStock({ limit: 5 })]);
    assert.equal(counts.reduce((a, b) => a + b), 12);
    assert.deepEqual(told(), people);
  });

  test('somebody who asked again while their message failed is still waiting once', async () => {
    const item = await store.product({ stock: 1 });
    await waitFor(item, { email: 'ama@example.test' });
    store.mail.refuse = true;
    store.mail.onMessage = null;
    const run = notifyBackInStock();
    // It's marked before it goes, so from then on she can ask again.
    for (let i = 0; i < 100 && (await stillWaiting()).length; i += 1) await wait(5);
    await waitFor(item, { email: 'ama@example.test' });
    assert.equal(await run, 0);
    assert.deepEqual(await stillWaiting(), ['ama@example.test']);
  });
});
