// test/order-expiry.test.js
//
// Orders left unpaid for 2 hours, and payments that arrive after that, through
// the real routes and a real (throwaway) database. Overdue orders are released
// by shoppers' own requests, and by the scheduled job: Vercel's timer calls it
// with GET, a run by hand with POST. Paystack is a stand-in that knows each
// payment's state (abandoned, in progress, paid), can be made unreachable, and
// records refunds.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';

import { createTestDatabase, dropTestDatabase, skipReason } from './support/testdb.js';
import { cookiesFrom } from './support/store.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;
const DB_NAME = `urbanpulse_test_expiry_${process.pid}`;
const SECRET = 'sk_test_local_only';
const CRON = 'cron-secret-for-tests';

// Set before the app loads: no .env file, no mail or SMS, test keys.
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: 'test/support/no-such.env',
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  JWT_SECRET: 'test-only-jwt-secret',
  PAYSTACK_SECRET_KEY: SECRET,
  CRON_SECRET: CRON,
  SMTP_HOST: '',
  SMS_API_KEY: '',
  SENTRY_DSN: '',
  FRONTEND_URL: 'http://localhost:5173',
});

// ── Paystack stand-in ────────────────────────────────────────────────
const paystack = { tx: new Map(), refunds: [], asked: 0, down: false, silent: false, refuseRefund: null };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const u = String(url);
  if (u.startsWith('https://api.paystack.co/transaction/initialize')) {
    const body = JSON.parse(options.body);
    paystack.tx.set(body.reference, { reference: body.reference, status: 'abandoned', currency: 'GHS', amount: body.amount, metadata: body.metadata });
    return Response.json({ status: true, data: { authorization_url: `https://checkout.paystack.test/${body.reference}`, access_code: 'ac', reference: body.reference } });
  }
  if (u.startsWith('https://api.paystack.co/transaction/verify/')) {
    paystack.asked += 1;
    if (paystack.down) return Response.json({ status: false, message: 'Service unavailable' }, { status: 503 });
    // Never answers: only the caller giving up ends it.
    if (paystack.silent) return new Promise((_resolve, reject) => { options.signal?.addEventListener('abort', () => reject(options.signal.reason)); });
    const data = paystack.tx.get(decodeURIComponent(u.split('/').pop()));
    return data
      ? Response.json({ status: true, data })
      : Response.json({ status: false, message: 'Transaction reference not found' }, { status: 404 });
  }
  if (u === 'https://api.paystack.co/refund') {
    const body = JSON.parse(options.body);
    await new Promise((resolve) => setTimeout(resolve, 60));
    if (paystack.refuseRefund) return Response.json({ status: false, message: paystack.refuseRefund }, { status: 400 });
    paystack.refunds.push({ transaction: body.transaction, amount: body.amount });
    return Response.json({ status: true, data: { amount: body.amount, status: 'pending' } });
  }
  const { hostname } = new URL(u);
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') throw new Error(`Unexpected outside call: ${u}`);
  return realFetch(url, options);
};

let server;
let base;
let db;
let signAccess;
let invalidateSettings;
let lookAgain;
let adminToken;

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = await createTestDatabase(DB_NAME);

  const express = (await import('express')).default;
  const cookieParser = (await import('cookie-parser')).default;
  ({ pool: db } = await import('../src/db/index.js'));
  ({ signAccess } = await import('../src/middleware/auth.js'));
  ({ invalidateSettings } = await import('../src/utils/settingsCache.js'));
  ({ lookAgain } = await import('../src/middleware/releaseOverdue.js'));
  const { errorHandler } = await import('../src/middleware/errorHandler.js');

  // Mounted as in server.js: the webhook gets the raw body it signs.
  const app = express();
  app.use(cookieParser());
  app.use('/api/webhooks', express.raw({ type: 'application/json' }), (await import('../src/routes/webhooks.js')).default);
  app.use(express.json());
  app.use('/api/products', (await import('../src/routes/products.js')).default);
  app.use('/api/cart', (await import('../src/routes/cart.js')).default);
  app.use('/api/wishlist', (await import('../src/routes/wishlist.js')).default);
  app.use('/api/orders', (await import('../src/routes/orders.js')).default);
  app.use('/api/checkout', (await import('../src/routes/checkout.js')).default);
  app.use('/api/admin', (await import('../src/routes/admin.js')).default);
  app.use('/api/cron', (await import('../src/routes/cron.js')).default);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  const { rows: [admin] } = await db.query(
    "INSERT INTO users (email, name, role) VALUES ('expiry-admin@example.test', 'Expiry Admin', 'admin') RETURNING id, role",
  );
  adminToken = signAccess(admin);
});

after(async () => {
  if (skip) return;
  server?.close();
  await db?.end();
  await dropTestDatabase(DB_NAME);
});

// ── Fixtures ─────────────────────────────────────────────────────────
let seq = 0;
const money = (v) => Number(v);
const address = { name: 'Ama Mensah', line1: '12 Oxford St', city: 'Accra', state: 'Greater Accra', phone: '0244000000' };

async function product({ price = 200, stock = 5 } = {}) {
  seq += 1;
  const { rows: [p] } = await db.query('INSERT INTO products (slug, name, price) VALUES ($1, $2, $3) RETURNING id', [`expiry-item-${seq}`, `Expiry item ${seq}`, price]);
  const { rows: [v] } = await db.query("INSERT INTO product_variants (product_id, size, color, stock) VALUES ($1, 'M', 'Black', $2) RETURNING id", [p.id, stock]);
  return v.id;
}

async function customer({ credit = 0, points = 0 } = {}) {
  seq += 1;
  const { rows: [u] } = await db.query(
    'INSERT INTO users (email, name, store_credit_ghs, loyalty_points) VALUES ($1, $2, $3, $4) RETURNING id, role, email',
    [`expiry${seq}@example.test`, `Customer ${seq}`, credit, points],
  );
  return { id: u.id, email: u.email, token: signAccess(u) };
}

async function coupon() {
  seq += 1;
  const code = `EXPIRY${seq}`;
  await db.query("INSERT INTO coupons (code, type, value, usage_limit) VALUES ($1, 'fixed', 20, 10)", [code]);
  return code;
}

// A shopper with the item already in their bag: the headers they shop with.
async function shopperWith({ variantId, qty = 2, user }) {
  seq += 1;
  const session = `expiry-session-${seq}-${process.pid}`;
  const { rows: [c] } = await db.query('INSERT INTO carts (session_id, user_id) VALUES ($1, $2) RETURNING id', [user ? null : session, user?.id ?? null]);
  await db.query('INSERT INTO cart_items (cart_id, variant_id, quantity) VALUES ($1, $2, $3)', [c.id, variantId, qty]);
  const headers = { 'content-type': 'application/json' };
  if (user) headers.authorization = `Bearer ${user.token}`;
  else headers['x-session-id'] = session;
  return headers;
}

async function call(method, path, headers = {}, body = undefined) {
  const res = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json(), cookie: cookiesFrom(res) };
}
const checkOut = (headers, body) => call('POST', '/api/orders', headers, { shipping_address: address, email: 'guest@example.test', ...body });

// Places an order from a fresh cart; with `pay`, also opens the payment page.
async function placeOrder({ variantId, qty = 2, user, body = {}, pay = true }) {
  const shopper = await shopperWith({ variantId, qty, user });
  const { status, body: order, cookie } = await checkOut(shopper, { ...(user ? { email: user.email } : {}), ...body });
  assert.equal(status, 201, JSON.stringify(order));
  const headers = { ...shopper, cookie };
  let reference = null;
  if (pay) {
    const start = await fetch(`${base}/api/checkout/session`, { method: 'POST', headers, body: JSON.stringify({ order_id: order.id }) });
    ({ reference } = await start.json());
  }
  return { order, reference, headers };
}

const backdate = (orderId, hours) => db.query(`UPDATE orders SET created_at = created_at - make_interval(hours => $1) WHERE id = $2`, [hours, orderId]);
// As if the hours had passed: the API's last look for overdue orders is as old.
async function hoursAgo(orderId, hours) {
  await backdate(orderId, hours);
  lookAgain();
}

async function runExpiry(auth = `Bearer ${CRON}`) {
  const res = await fetch(`${base}/api/cron/expire-orders`, { method: 'POST', headers: auth ? { authorization: auth } : {} });
  return { status: res.status, body: await res.json() };
}

// Paystack reports the payment as paid, and its webhook arrives.
async function paidOnPaystack(reference, orderId, total) {
  const charge = { reference, status: 'success', currency: 'GHS', amount: Math.round(money(total) * 100), metadata: { order_id: orderId } };
  paystack.tx.set(reference, charge);
  const raw = JSON.stringify({ event: 'charge.success', data: charge });
  const res = await fetch(`${base}/api/webhooks/paystack`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-paystack-signature': crypto.createHmac('sha512', SECRET).update(raw).digest('hex') },
    body: raw,
  });
  assert.equal(res.status, 200);
}

const orderRow = async (id) => (await db.query('SELECT * FROM orders WHERE id = $1', [id])).rows[0];
const stockOf = async (id) => (await db.query('SELECT stock FROM product_variants WHERE id = $1', [id])).rows[0].stock;
const slugOf = async (id) => (await db.query('SELECT p.slug FROM products p JOIN product_variants v ON v.product_id = p.id WHERE v.id = $1', [id])).rows[0].slug;
// The stock a shopper is shown on the product page.
async function stockShown(variantId) {
  const { status, body } = await call('GET', `/api/products/${await slugOf(variantId)}`);
  assert.equal(status, 200);
  return body.variants[0].stock;
}
const creditOf = async (id) => money((await db.query('SELECT store_credit_ghs FROM users WHERE id = $1', [id])).rows[0].store_credit_ghs);
const usedCount = async (code) => (await db.query('SELECT used_count FROM coupons WHERE code = $1', [code])).rows[0].used_count;
const pointsOf = async (id) => (await db.query('SELECT loyalty_points FROM users WHERE id = $1', [id])).rows[0].loyalty_points;
const earnedOn = async (orderId) => Number((await db.query(
  "SELECT COALESCE(SUM(delta), 0) AS n FROM loyalty_ledger WHERE related_id = $1 AND reason = 'earned_purchase'", [orderId],
)).rows[0].n);
const lastNote = async (id) => (await db.query('SELECT status, note FROM order_status_history WHERE order_id = $1 ORDER BY id DESC LIMIT 1', [id])).rows[0];

beforeEach(async () => {
  if (skip) return;
  paystack.tx.clear();
  paystack.refunds.length = 0;
  Object.assign(paystack, { asked: 0, down: false, silent: false, refuseRefund: null });
  // Only this test's orders count: earlier tests' leftovers are closed off.
  await db.query(`UPDATE orders SET status = 'cancelled' WHERE status NOT IN ('cancelled', 'refunded') AND payment_status <> 'paid'`);
  await db.query('DELETE FROM site_settings');
  for (const [key, value] of Object.entries({ tax_rate_percent: 12.5, shipping_standard_ghs: 30, free_shipping_threshold_ghs: 1000 })) {
    await db.query('INSERT INTO site_settings (key, value) VALUES ($1, $2::jsonb)', [key, JSON.stringify(value)]);
  }
  invalidateSettings();
  lookAgain();
});

// ── Releasing unpaid orders ──────────────────────────────────────────
describe('releasing orders left unpaid for 2 hours', { skip }, () => {
  test('gives back the stock, the store credit and the coupon use', async () => {
    const user = await customer({ credit: 50 });
    const variantId = await product({ stock: 5 });
    const code = await coupon();
    const { order } = await placeOrder({ variantId, user, body: { coupon_code: code, apply_store_credit_ghs: 50 } });
    assert.deepEqual([await stockOf(variantId), await creditOf(user.id), await usedCount(code)], [3, 0, 1]);
    await hoursAgo(order.id, 3);

    const run = await runExpiry();
    assert.equal(run.status, 200);
    assert.equal(run.body.expired, 1);
    assert.equal((await orderRow(order.id)).status, 'cancelled');
    assert.match((await lastNote(order.id)).note, /Not paid within 2 hours/);
    assert.deepEqual([await stockOf(variantId), await creditOf(user.id), await usedCount(code)], [5, 50, 0]);
  });

  test('leaves alone a newer order, a paid one and a cash-on-delivery one', async () => {
    const variantId = await product({ stock: 10 });
    const recent = await placeOrder({ variantId });
    const paid = await placeOrder({ variantId });
    await paidOnPaystack(paid.reference, paid.order.id, paid.order.total);
    const cod = await placeOrder({ variantId, body: { payment_method: 'cod' }, pay: false });
    await hoursAgo(paid.order.id, 3);
    await hoursAgo(cod.order.id, 3);

    assert.equal((await runExpiry()).body.expired, 0);
    assert.equal((await orderRow(recent.order.id)).status, 'pending');
    assert.equal((await orderRow(paid.order.id)).payment_status, 'paid');
    assert.equal((await orderRow(cod.order.id)).status, 'awaiting_confirmation');
    assert.equal(await stockOf(variantId), 4);
  });

  test('releases an order whose payment page was never opened', async () => {
    const variantId = await product({ stock: 5 });
    const { order } = await placeOrder({ variantId, pay: false });
    await hoursAgo(order.id, 3);
    assert.equal((await runExpiry()).body.expired, 1);
    assert.equal(await stockOf(variantId), 5);
  });

  test('confirms instead an order that was paid but whose notification never came', async () => {
    const variantId = await product({ stock: 5 });
    const { order, reference } = await placeOrder({ variantId });
    paystack.tx.set(reference, { ...paystack.tx.get(reference), status: 'success', amount: Math.round(money(order.total) * 100) });
    await hoursAgo(order.id, 3);

    const run = await runExpiry();
    assert.deepEqual([run.body.confirmed, run.body.expired], [1, 0]);
    const row = await orderRow(order.id);
    assert.deepEqual([row.payment_status, row.status], ['paid', 'processing']);
    assert.equal(await stockOf(variantId), 3);
  });

  test('leaves an order that is still being paid for the next run', async () => {
    const variantId = await product({ stock: 5 });
    const { order, reference } = await placeOrder({ variantId });
    paystack.tx.get(reference).status = 'ongoing';
    await hoursAgo(order.id, 3);

    assert.deepEqual([(await runExpiry()).body.stillPaying, (await orderRow(order.id)).status], [1, 'pending']);
    assert.equal(await stockOf(variantId), 3);
  });

  test('stops waiting for a payment Paystack still calls "ongoing" a day later, and keeps it if it lands after all', async () => {
    const variantId = await product({ stock: 5 });
    const { order, reference } = await placeOrder({ variantId });
    paystack.tx.get(reference).status = 'ongoing';
    await hoursAgo(order.id, 25);
    assert.equal((await runExpiry()).body.expired, 1);
    assert.equal(await stockOf(variantId), 5);

    await paidOnPaystack(reference, order.id, order.total);
    assert.equal((await orderRow(order.id)).payment_status, 'paid');
    assert.equal(await stockOf(variantId), 3);
  });

  test('leaves alone an unpaid order the shop has moved on by hand', async () => {
    const variantId = await product({ stock: 5 });
    const { order } = await placeOrder({ variantId });
    assert.equal((await call('PUT', `/api/admin/orders/${order.id}/status`, { authorization: `Bearer ${adminToken}` }, { status: 'processing' })).status, 200);
    await hoursAgo(order.id, 3);

    assert.equal((await runExpiry()).body.expired, 0);
    assert.equal((await orderRow(order.id)).status, 'processing');
    assert.equal(await stockOf(variantId), 3);
  });

  test("releases nothing when Paystack can't be asked", async () => {
    const variantId = await product({ stock: 5 });
    const { order } = await placeOrder({ variantId });
    await hoursAgo(order.id, 3);
    paystack.down = true;

    assert.deepEqual([(await runExpiry()).body.unchecked, (await orderRow(order.id)).status], [1, 'pending']);
    assert.equal(await stockOf(variantId), 3);
  });

  test('running twice releases once', async () => {
    const variantId = await product({ stock: 5 });
    const { order } = await placeOrder({ variantId });
    await hoursAgo(order.id, 3);
    await Promise.all([runExpiry(), runExpiry()]);
    assert.equal(await stockOf(variantId), 5);
  });

  test("an expired order can't start a new payment", async () => {
    const variantId = await product({ stock: 5 });
    const { order, headers } = await placeOrder({ variantId });
    await hoursAgo(order.id, 3);
    await runExpiry();
    const res = await fetch(`${base}/api/checkout/session`, { method: 'POST', headers, body: JSON.stringify({ order_id: order.id }) });
    assert.equal(res.status, 400);
    assert.match(JSON.stringify(await res.json()), /expired/);
  });
});

// ── Releasing them as people shop ────────────────────────────────────
describe('an order left unpaid for 2 hours, once someone shops', { skip }, () => {
  // 3 hours old, unpaid, and holding all there is of an item.
  async function overdueOrder({ stock = 2 } = {}) {
    const variantId = await product({ stock });
    const placed = await placeOrder({ variantId, qty: stock });
    assert.equal(await stockOf(variantId), 0);
    await hoursAgo(placed.order.id, 3);
    return { ...placed, variantId };
  }

  test('frees its stock for the next shopper, who sees it, puts it in the bag and buys it', async () => {
    const { order, variantId } = await overdueOrder();
    assert.equal(await stockShown(variantId), 2);
    assert.equal((await orderRow(order.id)).status, 'cancelled');

    const next = { 'x-session-id': `next-shopper-${process.pid}` };
    assert.equal((await call('POST', '/api/cart/items', next, { variant_id: variantId, quantity: 2 })).status, 200);
    assert.equal((await checkOut(next)).status, 201);
    assert.equal(await stockOf(variantId), 0);
  });

  // Whichever of these a shopper reaches first has the stock back already.
  const reachedFirst = {
    'the shop page, showing only what is in stock': async (variantId) => {
      const slug = await slugOf(variantId);
      const { body } = await call('GET', '/api/products?inStock=true&limit=48');
      return body.items.some((p) => p.slug === slug);
    },
    'putting it in the bag': async (variantId) =>
      (await call('POST', '/api/cart/items', { 'x-session-id': `bag-first-${process.pid}` }, { variant_id: variantId, quantity: 2 })).status === 200,
    'the bag, with the item left in it from before': async (variantId) =>
      (await call('GET', '/api/cart', await shopperWith({ variantId }))).body.items[0].stock === 2,
    'checkout, with the item left in the bag from before': async (variantId) =>
      (await checkOut(await shopperWith({ variantId }))).status === 201,
    'the wishlist': async (variantId) => {
      const user = await customer();
      await db.query('INSERT INTO wishlists (user_id, product_id) SELECT $1, product_id FROM product_variants WHERE id = $2', [user.id, variantId]);
      const { body } = await call('GET', '/api/wishlist', { authorization: `Bearer ${user.token}` });
      return body[0].variants[0].stock === 2;
    },
  };
  for (const [place, stockIsBack] of Object.entries(reachedFirst)) {
    test(`is released by ${place}`, async () => {
      const { order, variantId } = await overdueOrder();
      assert.ok(await stockIsBack(variantId));
      assert.equal((await orderRow(order.id)).status, 'cancelled');
    });
  }

  test('is confirmed, not released, when Paystack says it was paid', async () => {
    const { order, reference, variantId } = await overdueOrder();
    paystack.tx.get(reference).status = 'success';
    assert.equal(await stockShown(variantId), 0);
    const row = await orderRow(order.id);
    assert.deepEqual([row.payment_status, row.status], ['paid', 'processing']);
  });

  test('two shoppers racing for its last item: one gets it, the other is told it has sold out', async () => {
    const { variantId } = await overdueOrder({ stock: 1 });
    const [ama, kofi] = [await shopperWith({ variantId, qty: 1 }), await shopperWith({ variantId, qty: 1 })];
    const answers = await Promise.all([checkOut(ama), checkOut(kofi)]);
    assert.deepEqual(answers.map((a) => a.status).sort(), [201, 400]);
    assert.match(answers.find((a) => a.status === 400).body.error, /Out of stock/);
    assert.equal(await stockOf(variantId), 0);
    assert.equal(paystack.asked, 1, 'both waited for the same look');
  });

  test('is released once when a shopper and two runs of the job find it together', async () => {
    const { order, variantId } = await overdueOrder();
    const [shown] = await Promise.all([stockShown(variantId), runExpiry(), runExpiry()]);
    assert.deepEqual([shown, await stockOf(variantId)], [2, 2]);
    const { rows } = await db.query(`SELECT id FROM order_status_history WHERE order_id = $1 AND status = 'cancelled'`, [order.id]);
    assert.equal(rows.length, 1);
  });

  for (const [how, trouble] of Object.entries({ 'answers with an error': { down: true }, 'never answers': { silent: true } })) {
    test(`keeps its stock while Paystack ${how}, and shopping carries on`, async () => {
      const { order, variantId } = await overdueOrder();
      const other = await product({ stock: 3 });
      Object.assign(paystack, trouble);
      const start = Date.now();
      assert.equal(await stockShown(variantId), 0);
      assert.ok(Date.now() - start < 6000, 'the page waits a few seconds at most');
      assert.equal((await orderRow(order.id)).status, 'pending');
      assert.equal((await checkOut(await shopperWith({ variantId: other }), { payment_method: 'cod' })).status, 201);
      assert.equal(paystack.asked, 1, 'and Paystack is not asked again straight away');

      Object.assign(paystack, { down: false, silent: false });
      lookAgain();
      assert.equal(await stockShown(variantId), 2, 'released once Paystack answers');
    });
  }

  test('costs one query every 2 minutes when nothing is overdue, and no call to Paystack', async (t) => {
    const variantId = await product();
    await placeOrder({ variantId }); // unpaid, with time left
    const looks = [];
    const realQuery = db.query;
    t.mock.method(db, 'query', function query(text, ...rest) {
      if (/FROM orders/.test(text)) looks.push(text);
      return realQuery.call(this, text, ...rest);
    });
    lookAgain();
    for (let i = 0; i < 5; i += 1) await stockShown(variantId);
    assert.equal(looks.length, 1);
    assert.equal(paystack.asked, 0);
  });

  test('is found by the next look, 2 minutes after the last one', async (t) => {
    const variantId = await product({ stock: 2 });
    const { order } = await placeOrder({ variantId });
    lookAgain();
    await stockShown(variantId); // looks while the order still has time left
    await backdate(order.id, 3);
    assert.equal(await stockShown(variantId), 0);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * 60_000 });
    assert.equal(await stockShown(variantId), 2);
  });

  test('is one of many after a busy drop: they clear 5 at a time, request by request', async () => {
    const variantId = await product({ stock: 7 });
    for (let i = 0; i < 7; i += 1) await backdate((await placeOrder({ variantId, qty: 1 })).order.id, 3);
    lookAgain();
    assert.equal(await stockShown(variantId), 5);
    assert.equal(await stockShown(variantId), 7);
  });

  // Two overdue orders for the same two items, listed in opposite order.
  async function crossedOrders() {
    const [a, b] = [await product({ stock: 2 }), await product({ stock: 2 })];
    const orders = [];
    for (const [first, second] of [[a, b], [b, a]]) {
      const { order } = await placeOrder({ variantId: first, qty: 1 });
      await db.query("INSERT INTO order_items (order_id, variant_id, product_name, unit_price, quantity) VALUES ($1, $2, 'Second item', 200, 1)", [order.id, second]);
      await db.query('UPDATE product_variants SET stock = stock - 1 WHERE id = $1', [second]);
      orders.push(order);
    }
    for (const order of orders) await hoursAgo(order.id, 3);
    return { a, b, orders };
  }

  test('is not kept waiting by orders Paystack still calls "ongoing", older or newer', async () => {
    const [oldest, newest] = [await product({ stock: 2 }), await product({ stock: 2 })];
    const inOrder = [oldest, ...await Promise.all(Array.from({ length: 6 }, () => product())), newest];
    for (const [i, variantId] of inOrder.entries()) {
      const { order, reference } = await placeOrder({ variantId });
      if (variantId !== oldest && variantId !== newest) paystack.tx.get(reference).status = 'ongoing';
      await backdate(order.id, 20 - i);
    }
    // A look takes 5 of the 8 at random, so it can need a few; 40 is far more than enough.
    let shown = [];
    for (let look = 0; look < 40 && shown.join() !== '2,2'; look += 1) {
      lookAgain();
      shown = [await stockShown(oldest), await stockShown(newest)];
    }
    assert.deepEqual(shown, [2, 2]);
  });

  // Runs `during` with something added to every update of a table.
  async function onEveryUpdate(table, sql, during) {
    await db.query(`CREATE FUNCTION on_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${sql} RETURN NEW; END $$`);
    await db.query(`CREATE TRIGGER on_update BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION on_update()`);
    try {
      await during();
    } finally {
      await db.query('DROP FUNCTION on_update CASCADE');
    }
  }

  test('does not get in the way of another released beside it, with the same items in another order', async () => {
    const { a, b } = await crossedOrders();
    // Slow enough that both are giving their stock back at once.
    await onEveryUpdate('product_variants', 'PERFORM pg_sleep(0.1);', async () => {
      assert.equal(await stockShown(a), 2);
      assert.equal(await stockOf(b), 2);
    });
  });

  test('gives way to a checkout that is holding one of its items', async () => {
    const { a, b, orders } = await crossedOrders();
    const checkout = await db.connect();
    try {
      await checkout.query('BEGIN');
      await checkout.query('UPDATE product_variants SET stock = stock WHERE id = $1', [b]);
      const start = Date.now();
      assert.equal(await stockShown(a), 0);
      assert.ok(Date.now() - start < 6000, "the page doesn't wait for the checkout");
      await checkout.query('UPDATE product_variants SET stock = stock WHERE id = $1', [a]); // and nothing is left holding a
    } finally {
      await checkout.query('ROLLBACK');
      checkout.release();
    }
    assert.equal((await orderRow(orders[0].id)).status, 'pending');
    lookAgain();
    assert.equal(await stockShown(a), 2);
  });

  test("doesn't hold up the others, or shopping, when it can't be released", async () => {
    const broken = await overdueOrder();
    await onEveryUpdate('orders', `IF OLD.id = ${broken.order.id} THEN RAISE EXCEPTION 'broken on purpose'; END IF;`, async () => {
      const fine = await overdueOrder();
      assert.equal(await stockShown(fine.variantId), 2);
      assert.equal(await stockShown(broken.variantId), 0);
      assert.equal((await runExpiry()).status, 500, 'and the scheduled run still shows as failed');
    });
  });
});

// ── Payments that arrive after the release ───────────────────────────
describe('a payment that arrives after the order was released', { skip }, () => {
  async function expiredOrder({ credit = 0, stock = 5 } = {}) {
    const user = await customer({ credit });
    const variantId = await product({ stock });
    const code = await coupon();
    const placed = await placeOrder({ variantId, user, body: { coupon_code: code, ...(credit ? { apply_store_credit_ghs: credit } : {}) } });
    await hoursAgo(placed.order.id, 3);
    assert.equal((await runExpiry()).body.expired, 1);
    return { ...placed, user, variantId, code };
  }

  test('is kept when the stock is still there: the order takes its stock, credit and coupon again', async () => {
    const { order, reference, user, variantId, code } = await expiredOrder({ credit: 50 });
    assert.deepEqual([await stockOf(variantId), await creditOf(user.id), await usedCount(code)], [5, 50, 0]);

    await paidOnPaystack(reference, order.id, order.total);
    const row = await orderRow(order.id);
    assert.deepEqual([row.payment_status, row.status], ['paid', 'processing']);
    assert.deepEqual([await stockOf(variantId), await creditOf(user.id), await usedCount(code)], [3, 0, 1]);
    assert.equal(paystack.refunds.length, 0);
  });

  test('is refunded in full when the stock has gone, and nothing is taken', async () => {
    const { order, reference, variantId } = await expiredOrder();
    await db.query('UPDATE product_variants SET stock = 1 WHERE id = $1', [variantId]); // sold to someone else

    await paidOnPaystack(reference, order.id, order.total);
    assert.deepEqual(paystack.refunds, [{ transaction: reference, amount: Math.round(money(order.total) * 100) }]);
    const row = await orderRow(order.id);
    assert.deepEqual([row.payment_status, row.status], ['refunded', 'cancelled']);
    assert.equal(await stockOf(variantId), 1);
  });

  test('is refunded when the store credit it used has been spent since', async () => {
    const { order, reference, user, variantId } = await expiredOrder({ credit: 50 });
    await db.query('UPDATE users SET store_credit_ghs = 0 WHERE id = $1', [user.id]);

    await paidOnPaystack(reference, order.id, order.total);
    assert.equal(paystack.refunds.length, 1);
    assert.equal(await stockOf(variantId), 5, 'stock is not taken again');
  });

  test('arriving twice (webhook and return from Paystack) refunds once', async () => {
    const { order, reference, variantId } = await expiredOrder();
    await db.query('UPDATE product_variants SET stock = 0 WHERE id = $1', [variantId]);
    const charge = { reference, status: 'success', currency: 'GHS', amount: Math.round(money(order.total) * 100), metadata: { order_id: order.id } };
    paystack.tx.set(reference, charge);
    const raw = JSON.stringify({ event: 'charge.success', data: charge });

    await Promise.all([
      fetch(`${base}/api/webhooks/paystack`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-paystack-signature': crypto.createHmac('sha512', SECRET).update(raw).digest('hex') },
        body: raw,
      }),
      fetch(`${base}/api/checkout/verify/${encodeURIComponent(reference)}`),
    ]);
    assert.equal(paystack.refunds.length, 1);
  });

  test('gives back the points the order used on expiry, and takes them again if it is reinstated', async () => {
    const user = await customer({ points: 300 });
    const variantId = await product({ stock: 5 });
    const { order, reference } = await placeOrder({ variantId, user, body: { apply_loyalty_points: 200 } });
    assert.equal(await pointsOf(user.id), 100);
    await hoursAgo(order.id, 3);
    assert.equal((await runExpiry()).body.expired, 1);
    assert.equal(await pointsOf(user.id), 300);

    await paidOnPaystack(reference, order.id, order.total);
    assert.equal((await orderRow(order.id)).payment_status, 'paid');
    assert.equal(await pointsOf(user.id), 100 + await earnedOn(order.id));
  });

  test('is refunded when the points it used have been spent since', async () => {
    const user = await customer({ points: 300 });
    const variantId = await product({ stock: 5 });
    const { order, reference } = await placeOrder({ variantId, user, body: { apply_loyalty_points: 200 } });
    await hoursAgo(order.id, 3);
    await runExpiry();
    await db.query('UPDATE users SET loyalty_points = 50 WHERE id = $1', [user.id]);

    await paidOnPaystack(reference, order.id, order.total);
    assert.equal(paystack.refunds.length, 1);
    assert.equal(await pointsOf(user.id), 50);
    assert.equal(await stockOf(variantId), 5);
  });

  test('expired, reinstated, then refunded in full: credit and points come back once', async () => {
    const user = await customer({ credit: 50, points: 300 });
    const variantId = await product({ stock: 5 });
    const { order, reference } = await placeOrder({ variantId, user, body: { apply_store_credit_ghs: 50, apply_loyalty_points: 200 } });
    await hoursAgo(order.id, 3);
    await runExpiry();
    await paidOnPaystack(reference, order.id, order.total);
    assert.deepEqual([await creditOf(user.id), await pointsOf(user.id) - await earnedOn(order.id)], [0, 100]);

    const refund = await fetch(`${base}/api/admin/orders/${order.id}/refund`, { method: 'POST', headers: { authorization: `Bearer ${adminToken}` } });
    assert.equal(refund.status, 200, JSON.stringify(await refund.json()));
    assert.equal(await creditOf(user.id), 50, 'the 50 spent comes back once, not twice');
    assert.equal(await pointsOf(user.id), 300, 'the 200 redeemed come back once, and the points earned are taken back');
  });

  test("is refunded, not reinstated, when an admin cancelled the order, even with stock", async () => {
    const variantId = await product({ stock: 5 });
    const { order, reference } = await placeOrder({ variantId });
    const cancel = await fetch(`${base}/api/admin/orders/${order.id}/status`, {
      method: 'PUT', headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'cancelled' }),
    });
    assert.equal(cancel.status, 200);

    await paidOnPaystack(reference, order.id, order.total);
    assert.equal(paystack.refunds.length, 1);
    assert.equal((await orderRow(order.id)).status, 'cancelled');
    assert.equal(await stockOf(variantId), 5);
  });
});

// ── Refunds Paystack refuses ─────────────────────────────────────────
describe('a refund Paystack refuses', { skip }, () => {
  const asAdmin = (method, path) => fetch(`${base}/api/admin${path}`, { method, headers: { authorization: `Bearer ${adminToken}` } });
  const today = async () => (await (await asAdmin('GET', '/today')).json()).queues;
  // The order's row in the queue, if it is waiting there. Orders from the
  // other tests stay in the database, so look for this one by number.
  const waiting = async (order) => (await today()).payments_to_refund.find((r) => r.order_number === order.order_number);

  // A late payment for an expired order whose stock has gone, refused by Paystack.
  async function refundRefused(reason = 'Refund declined: insufficient balance') {
    const variantId = await product({ stock: 5 });
    const { order, reference, headers } = await placeOrder({ variantId });
    await hoursAgo(order.id, 3);
    await runExpiry();
    await db.query('UPDATE product_variants SET stock = 0 WHERE id = $1', [variantId]);
    paystack.refuseRefund = reason;
    await paidOnPaystack(reference, order.id, order.total);
    return { order, reference, headers };
  }

  test('waits in Payments to refund on the Today page, with its amount and reason', async () => {
    const countBefore = (await today()).payments_to_refund_count;
    const { order } = await refundRefused();
    assert.equal((await orderRow(order.id)).payment_status, 'refund_failed');
    assert.equal((await today()).payments_to_refund_count, countBefore + 1);
    const row = await waiting(order);
    assert.deepEqual([money(row.amount_ghs), row.error], [money(order.total), 'Refund declined: insufficient balance']);
  });

  test("the customer's order history doesn't show Paystack's reason", async () => {
    const { order, headers } = await refundRefused();
    const history = await (await fetch(`${base}/api/orders/${order.id}/history`, { headers })).json();
    assert.ok(history.length > 0);
    assert.ok(history.every((h) => h.status !== 'refund_failed' && !/declined|balance/i.test(h.note ?? '')));
  });

  test('a retry from the Today page refunds it and clears it', async () => {
    const { order, reference } = await refundRefused();
    paystack.refuseRefund = null;
    const res = await asAdmin('POST', `/orders/${order.id}/retry-refund`);
    assert.equal(res.status, 200);
    assert.deepEqual(paystack.refunds, [{ transaction: reference, amount: Math.round(money(order.total) * 100) }]);
    assert.equal((await orderRow(order.id)).payment_status, 'refunded');
    assert.equal(await waiting(order), undefined);
  });

  test('a retry Paystack refuses again keeps it waiting, with the new reason', async () => {
    const { order } = await refundRefused();
    paystack.refuseRefund = 'Transaction has been disputed';
    assert.equal((await asAdmin('POST', `/orders/${order.id}/retry-refund`)).status, 502);
    assert.equal((await orderRow(order.id)).payment_status, 'refund_failed');
    assert.equal((await waiting(order)).error, 'Transaction has been disputed');
  });

  test('marked refunded by hand, it clears without calling Paystack', async () => {
    const { order } = await refundRefused();
    assert.equal((await asAdmin('POST', `/orders/${order.id}/refund-done`)).status, 200);
    assert.equal(paystack.refunds.length, 0);
    assert.equal((await orderRow(order.id)).payment_status, 'refunded');
    assert.equal(await waiting(order), undefined);
  });

  test('Paystack sending the payment again retries the refund by itself', async () => {
    const { order, reference } = await refundRefused();
    paystack.refuseRefund = null;
    await paidOnPaystack(reference, order.id, order.total);
    assert.equal(paystack.refunds.length, 1);
    assert.equal((await orderRow(order.id)).payment_status, 'refunded');
  });

  test('only an order with a failed refund can be retried or marked done', async () => {
    const { order, reference } = await placeOrder({ variantId: await product() });
    await paidOnPaystack(reference, order.id, order.total);
    assert.equal((await asAdmin('POST', `/orders/${order.id}/retry-refund`)).status, 400);
    assert.equal((await asAdmin('POST', `/orders/${order.id}/refund-done`)).status, 400);
    assert.equal(paystack.refunds.length, 0);
  });
});

// ── The cron endpoints ───────────────────────────────────────────────
describe('the scheduled-job endpoints', { skip }, () => {
  test('refuse a missing or wrong secret, and refuse everything when no secret is set', async () => {
    assert.equal((await runExpiry(null)).status, 401);
    assert.equal((await runExpiry('Bearer not-it')).status, 401);
    delete process.env.CRON_SECRET;
    try {
      assert.equal((await runExpiry()).status, 503);
    } finally {
      process.env.CRON_SECRET = CRON;
    }
  });

  test("answer Vercel's timer, which calls with GET, and refuse it without the right secret", async () => {
    const variantId = await product({ stock: 5 });
    const { order } = await placeOrder({ variantId });
    await hoursAgo(order.id, 3);
    const { crons } = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
    assert.deepEqual(crons.map((c) => c.path).sort(), ['/api/cron/abandoned-cart', '/api/cron/expire-orders', '/api/cron/loyalty-expire']);

    for (const { path } of crons) {
      assert.equal((await call('GET', path)).status, 401, path);
      assert.equal((await call('GET', path, { authorization: 'Bearer not-it' })).status, 401, path);
    }
    assert.equal(await stockOf(variantId), 3, 'a refused call runs nothing');

    for (const { path, schedule } of crons) {
      assert.equal((await call('GET', path, { authorization: `Bearer ${CRON}` })).status, 200, path);
      assert.match(schedule, /^\d+ \d+ \* \* \*$/, "Vercel's free plan refuses to deploy a job that runs more than once a day");
    }
    assert.equal(await stockOf(variantId), 5);
  });

  test('abandoned-cart emails and points expiry keep their on/off switches', async () => {
    for (const job of ['abandoned-cart', 'loyalty-expire']) {
      const res = await fetch(`${base}/api/cron/${job}`, { method: 'POST', headers: { authorization: `Bearer ${CRON}` } });
      assert.equal(res.status, 200);
      assert.match(JSON.stringify(await res.json()), /skipped/, job);
    }
  });
});
