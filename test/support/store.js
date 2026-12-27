// test/support/store.js
//
// The store as an admin works on it, for a test file: the real routes on a
// throwaway database, with stand-ins for what's outside it. Paystack makes
// payment links (or refuses to), one for a reference, says how a payment stands
// (unless it's down) and takes refunds (paystackRefunds.js), and the mail server
// and the SMS service keep what they were asked to send.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { createTestDatabase, dropTestDatabase } from './testdb.js';
import { mailbox } from './mailbox.js';
import { answerAboutRefunds, givenBack, noRefunds } from './paystackRefunds.js';
import { onVercel } from './vercel.js';

const SECRET = 'sk_test_local_only';
const CRON = 'cron-secret-for-tests';
const SMS_URL = 'https://sms.example.test/send';

// The cookies a response sets, as the next request sends them back.
export const cookiesFrom = (res) => res.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ');

export const address = { name: 'Ama Mensah', line1: '12 Oxford St', city: 'Accra', state: 'Greater Accra', phone: '0244000000' };

export async function openStore(name) {
  const mail = mailbox();
  // Set before the app loads: no .env file, test keys, and mail and SMS going
  // to the stand-ins.
  Object.assign(process.env, {
    DOTENV_CONFIG_PATH: 'test/support/no-such.env',
    NODE_ENV: 'test',
    LOG_LEVEL: 'error',
    JWT_SECRET: 'test-only-jwt-secret',
    JWT_REFRESH_SECRET: 'test-only-refresh-secret',
    PAYSTACK_SECRET_KEY: SECRET,
    CRON_SECRET: CRON,
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(await mail.open()),
    SMTP_FROM: 'UrbanPulse <shop@example.test>',
    SMS_API_KEY: 'test-only-sms-key',
    SMS_BASE_URL: SMS_URL,
    SENTRY_DSN: '',
    FRONTEND_URL: 'http://localhost:5173',
  });

  const paystack = { links: [], refuseLink: null, charges: new Map(), down: false, ...noRefunds() };
  const sms = { sent: [] };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u === 'https://api.paystack.co/transaction/initialize') {
      if (paystack.refuseLink) return Response.json({ status: false, message: paystack.refuseLink }, { status: 400 });
      const body = JSON.parse(options.body);
      if (paystack.links.some((link) => link.reference === body.reference)) return Response.json({ status: false, message: 'Duplicate Transaction Reference' }, { status: 400 });
      paystack.links.push(body);
      return Response.json({ status: true, data: { authorization_url: `https://checkout.paystack.test/${body.reference}`, access_code: 'ac', reference: body.reference } });
    }
    // Pages nobody has paid on (see payOnPaystack) are "abandoned".
    if (u.startsWith('https://api.paystack.co/transaction/verify/')) {
      if (paystack.down) return Response.json({ status: false, message: 'Service unavailable' }, { status: 503 });
      const reference = decodeURIComponent(u.split('/').pop());
      const charge = paystack.charges.get(reference);
      const reversed = charge && givenBack(paystack, reference) >= charge.amount;
      return Response.json({ status: true, data: { status: 'abandoned', reference, ...charge, ...(reversed && { status: 'reversed' }) } });
    }
    if (u === SMS_URL) {
      const { recipients, message } = JSON.parse(options.body);
      sms.sent.push({ to: recipients[0], message });
      return Response.json({ status: 'success' });
    }
    const aboutRefunds = await answerAboutRefunds(paystack, u, options, (reference) => paystack.charges.get(reference)?.amount);
    if (aboutRefunds) return aboutRefunds;
    if (new URL(u).hostname !== '127.0.0.1') throw new Error(`Unexpected outside call: ${u}`);
    return realFetch(url, options);
  };

  process.env.DATABASE_URL = await createTestDatabase(name);
  const express = (await import('express')).default;
  const cookieParser = (await import('cookie-parser')).default;
  const { pool: db } = await import('../../src/db/index.js');
  const { signAccess } = await import('../../src/middleware/auth.js');
  const { invalidateSettings } = await import('../../src/utils/settingsCache.js');
  const { adminLimiter, authLimiter } = await import('../../src/utils/rateLimiter.js');
  const { errorHandler } = await import('../../src/middleware/errorHandler.js');

  // Mounted as in server.js: the webhook gets the raw body it signs.
  const app = express();
  app.set('trust proxy', 1);
  app.use(cookieParser());
  app.use('/api/webhooks', express.raw({ type: 'application/json' }), (await import('../../src/routes/webhooks.js')).default);
  app.use(express.json());
  app.use('/api/products', (await import('../../src/routes/products.js')).default);
  app.use('/api/cart', (await import('../../src/routes/cart.js')).default);
  app.use('/api/orders', (await import('../../src/routes/orders.js')).default);
  app.use('/api/checkout', (await import('../../src/routes/checkout.js')).default);
  app.use('/api/returns', (await import('../../src/routes/returns.js')).default);
  app.use('/api/referrals', (await import('../../src/routes/referrals.js')).default);
  app.use('/api/loyalty', (await import('../../src/routes/loyalty.js')).default);
  app.use('/api/auth', (await import('../../src/routes/auth.js')).default);
  app.use('/api/admin', (await import('../../src/routes/admin.js')).default);
  app.use('/api/cron', (await import('../../src/routes/cron.js')).default);
  app.use(errorHandler);
  const { server, paused } = onVercel(app);
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function call(method, path, { token, headers = {}, body } = {}) {
    const isForm = body instanceof FormData;
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(!isForm && { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: isForm ? body : body && JSON.stringify(body),
    });
    const json = res.headers.get('content-type')?.includes('json');
    return { status: res.status, body: json ? await res.json() : Buffer.from(await res.arrayBuffer()), setCookies: res.headers.getSetCookie() };
  }

  // Somebody's browser: it keeps the cookies the store sets and sends them
  // back. `accessToken` is the one that signs it in. `received` is every
  // Set-Cookie line it was sent. `ip` is the internet address it comes from.
  function browser(cookies = {}, ip) {
    const jar = { ...cookies };
    const received = [];
    return {
      jar, received,
      async call(method, path, { headers, ...options } = {}) {
        const cookie = Object.entries(jar).map(([name, value]) => `${name}=${value}`).join('; ');
        const res = await call(method, path, { ...options, headers: { ...headers, ...(cookie && { cookie }), ...(ip && { 'x-forwarded-for': ip }) } });
        received.push(...res.setCookies);
        for (const line of res.setCookies) {
          const [, name, value] = line.match(/^([^=]+)=([^;]*)/);
          if (value) jar[name] = value;
          else delete jar[name];
        }
        return res;
      },
    };
  }

  const one = async (sql, params) => (await db.query(sql, params)).rows[0];
  const { id: adminId } = await one("INSERT INTO users (email, name, role) VALUES ('orders-admin@example.test', 'Efua Admin', 'admin') RETURNING id");
  const adminToken = signAccess({ id: adminId, role: 'admin' });
  const admin = (method, path, body) => call(method, `/api/admin${path}`, { token: adminToken, body });
  const exportCsv = async () => (await admin('GET', '/products/export')).body.toString();
  const importCsv = (text) => {
    const form = new FormData();
    form.append('file', new Blob([text], { type: 'text/csv' }), 'products.csv');
    return admin('POST', '/products/import', form);
  };

  // ── Fixtures ──
  let seq = 0;
  async function product({ price = 200, stock = 10, preorder = null } = {}) {
    seq += 1;
    const p = await one(
      'INSERT INTO products (slug, name, price, is_preorder, preorder_limit) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [`admin-item-${seq}`, `Admin item ${seq}`, price, Boolean(preorder), preorder?.limit ?? null],
    );
    const v = await one("INSERT INTO product_variants (product_id, size, color, stock) VALUES ($1, 'M', 'Black', $2) RETURNING id", [p.id, stock]);
    return { variantId: v.id, productId: p.id, name: `Admin item ${seq}` };
  }

  async function customer({ credit = 0, points = 0 } = {}) {
    seq += 1;
    const u = await one(
      'INSERT INTO users (email, name, store_credit_ghs, loyalty_points) VALUES ($1, $2, $3, $4) RETURNING id, role, email, name',
      [`shopper${seq}@example.test`, `Shopper ${seq}`, credit, points],
    );
    return { ...u, token: signAccess(u) };
  }

  async function coupon() {
    seq += 1;
    await db.query("INSERT INTO coupons (code, type, value, usage_limit) VALUES ($1, 'fixed', 20, 10)", [`ADMIN${seq}`]);
    return `ADMIN${seq}`;
  }

  // An order placed on the site, by a customer or (without `user`) a guest.
  // `phone` is its own number, so texts can be told apart.
  async function placeOrder({ variantId, qty = 2, user, browser: shopper = browser(), ...body }) {
    seq += 1;
    const session = `admin-session-${seq}-${process.pid}`;
    const phone = `02440${String(seq).padStart(5, '0')}`;
    const cart = await one('INSERT INTO carts (session_id, user_id) VALUES ($1, $2) RETURNING id', [user ? null : session, user?.id ?? null]);
    await db.query('INSERT INTO cart_items (cart_id, variant_id, quantity) VALUES ($1, $2, $3)', [cart.id, variantId, qty]);
    const res = await shopper.call('POST', '/api/orders', {
      token: user?.token,
      headers: user ? {} : { 'x-session-id': session },
      body: { email: user?.email ?? `guest${seq}@example.test`, payment_method: 'cod', shipping_address: { ...address, phone }, ...body },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { ...res.body, phone };
  }

  // The customer pays in full on the order's latest payment page, unless
  // `charge` says otherwise. Paystack knows; the store hasn't heard yet.
  async function payOnPaystack(order, charge = {}) {
    const { paystack_reference: latest } = await orderRow(order.id);
    const reference = charge.reference ?? latest ?? order.order_number;
    const link = paystack.links.find((l) => l.reference === reference);
    const paid = {
      reference, status: 'success', currency: 'GHS', amount: Math.round(Number(order.total) * 100),
      paid_at: new Date().toISOString(), metadata: link?.metadata ?? { order_id: order.id }, ...charge,
    };
    paystack.charges.set(paid.reference, paid);
    return paid;
  }

  // Paystack's webhook tells the store about something.
  async function paystackSays(event, data) {
    const raw = JSON.stringify({ event, data });
    const res = await fetch(`${base}/api/webhooks/paystack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-paystack-signature': crypto.createHmac('sha512', SECRET).update(raw).digest('hex') },
      body: raw,
    });
    assert.equal(res.status, 200);
  }
  // The customer pays, and it does.
  const pay = async (order) => paystackSays('charge.success', await payOnPaystack(order));
  async function paidOrder(options) {
    const order = await placeOrder({ payment_method: 'paystack', ...options });
    await pay(order);
    assert.equal((await orderRow(order.id)).payment_status, 'paid');
    return order;
  }

  // The job that releases orders left unpaid for 2 hours.
  const makeOverdue = (id) => db.query("UPDATE orders SET created_at = created_at - INTERVAL '3 hours' WHERE id = $1", [id]);
  const runExpiry = () => call('POST', '/api/cron/expire-orders', { headers: { authorization: `Bearer ${CRON}` } });

  // ── What the database says ──
  const orderRow = (id) => one('SELECT * FROM orders WHERE id = $1', [id]);
  const lines = async (id) => (await db.query('SELECT id, variant_id, product_name, quantity, unit_price FROM order_items WHERE order_id = $1 ORDER BY id', [id])).rows;
  const history = async (id) => (await db.query('SELECT status, note FROM order_status_history WHERE order_id = $1 ORDER BY id', [id])).rows;
  const edits = async (id) => (await db.query('SELECT field, before_value, after_value, reason, admin_id FROM order_edits WHERE order_id = $1 ORDER BY id', [id])).rows;
  const stockOf = async (variantId) => (await one('SELECT stock FROM product_variants WHERE id = $1', [variantId])).stock;
  const preorders = async (productId) => (await one('SELECT preorder_count FROM products WHERE id = $1', [productId])).preorder_count;
  // What placing an order takes besides stock: store credit, points and the coupon's use.
  async function balances(user, code) {
    const u = await one('SELECT store_credit_ghs, loyalty_points FROM users WHERE id = $1', [user.id]);
    const c = await one('SELECT used_count FROM coupons WHERE code = $1', [code]);
    return { credit: Number(u.store_credit_ghs), points: u.loyalty_points, couponUses: c.used_count };
  }

  return {
    db, one, call, browser, admin, adminId, adminToken, exportCsv, importCsv, mail, sms, paystack,
    product, customer, coupon, placeOrder, payOnPaystack, paystackSays, pay, paidOrder, makeOverdue, runExpiry,
    orderRow, lines, history, edits, stockOf, preorders, balances,

    // Before each test: nothing sent yet, and the store's usual prices.
    async fresh(settings = {}) {
      mail.reset();
      sms.sent.length = 0;
      Object.assign(paystack, { links: [], refuseLink: null, charges: new Map(), down: false, ...noRefunds() });
      for (const ip of ['127.0.0.1', '::ffff:127.0.0.1']) await adminLimiter.resetKey(ip);
      await db.query('DELETE FROM site_settings');
      for (const [key, value] of Object.entries({ tax_rate_percent: 12.5, shipping_standard_ghs: 30, free_shipping_threshold_ghs: 1000, ...settings })) {
        await db.query('INSERT INTO site_settings (key, value) VALUES ($1, $2::jsonb)', [key, JSON.stringify(value)]);
      }
      invalidateSettings();
      for (const ip of ['127.0.0.1', '::ffff:127.0.0.1']) await authLimiter.resetKey(ip);
    },

    paused, // when Vercel would pause the app: see vercel.js

    async close() {
      server.close();
      mail.close();
      await db.end();
      await dropTestDatabase(name);
    },
  };
}
