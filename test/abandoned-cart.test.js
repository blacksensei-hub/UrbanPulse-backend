// test/abandoned-cart.test.js
//
// The "you left something behind" email, run as Vercel's daily timer runs it:
// who gets one, that nobody gets two, what happens when it can't be sent, and
// that a discount code in it is one checkout accepts. Real routes, a real
// (throwaway) database, and a mail server on this machine that only notes who
// was written to and what was said.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { createTestDatabase, dropTestDatabase, skipReason } from './support/testdb.js';
import { mailbox } from './support/mailbox.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;
const DB_NAME = `urbanpulse_test_carts_${process.pid}`;
const CRON = 'cron-secret-for-tests';

// Set before the app loads: no .env file, and mail goes to the stand-in below.
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: 'test/support/no-such.env',
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  JWT_SECRET: 'test-only-jwt-secret',
  CRON_SECRET: CRON,
  ENABLE_CART_RECOVERY: 'true',
  SMTP_HOST: '127.0.0.1',
  SMTP_FROM: 'UrbanPulse <shop@example.test>',
  SENTRY_DSN: '',
  FRONTEND_URL: 'http://localhost:5173',
});

const mail = mailbox();
let server;
let base;
let db;
let signAccess;

before(async () => {
  if (skip) return;
  process.env.SMTP_PORT = String(await mail.open());
  process.env.DATABASE_URL = await createTestDatabase(DB_NAME);

  const express = (await import('express')).default;
  ({ pool: db } = await import('../src/db/index.js'));
  ({ signAccess } = await import('../src/middleware/auth.js'));
  const app = express();
  app.use(express.json());
  app.use('/api/cron', (await import('../src/routes/cron.js')).default);
  app.use('/api/orders', (await import('../src/routes/orders.js')).default);
  app.use((await import('../src/middleware/errorHandler.js')).errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  server?.close();
  mail.close();
  await db?.end();
  await dropTestDatabase(DB_NAME);
});

beforeEach(async () => {
  if (skip) return;
  mail.reset();
  await db.query('DELETE FROM carts');
  await db.query('DELETE FROM order_coupons');
  await db.query('DELETE FROM coupons');
});

let seq = 0;
// A customer's bag with one item in it, last touched `hours` ago.
async function bagLeft(hours) {
  seq += 1;
  const email = `bag${seq}@example.test`;
  const { rows: [u] } = await db.query('INSERT INTO users (email, name) VALUES ($1, $2) RETURNING id', [email, `Customer ${seq}`]);
  const { rows: [p] } = await db.query('INSERT INTO products (slug, name, price) VALUES ($1, $2, 200) RETURNING id', [`bag-item-${seq}`, `Bag item ${seq}`]);
  const { rows: [v] } = await db.query("INSERT INTO product_variants (product_id, size, color, stock) VALUES ($1, 'M', 'Black', 5) RETURNING id", [p.id]);
  const { rows: [c] } = await db.query('INSERT INTO carts (user_id, updated_at) VALUES ($1, NOW() - make_interval(hours => $2)) RETURNING id', [u.id, hours]);
  await db.query('INSERT INTO cart_items (cart_id, variant_id, quantity) VALUES ($1, $2, 1)', [c.id, v.id]);
  return email;
}

async function run() {
  const res = await fetch(`${base}/api/cron/abandoned-cart`, { headers: { authorization: `Bearer ${CRON}` } });
  assert.equal(res.status, 200);
  return res.json();
}

describe('the email about a bag left behind', { skip }, () => {
  test('goes to bags left 3 to 72 hours ago, once each, so a run once a day misses none', async () => {
    const [tooNew, recent, lastChance, tooOld] = [await bagLeft(2), await bagLeft(4), await bagLeft(71), await bagLeft(73)];
    await run();
    assert.deepEqual(mail.sentTo.sort(), [recent, lastChance].sort());

    await db.query("UPDATE carts SET updated_at = updated_at - INTERVAL '24 hours'"); // the next day's run
    await run();
    assert.deepEqual(mail.sentTo.sort(), [recent, lastChance, tooNew].sort());
    assert.ok(!mail.sentTo.includes(tooOld));
  });

  test('goes out once when the same run is delivered twice', async () => {
    const emails = [await bagLeft(5), await bagLeft(6)];
    await Promise.all([run(), run()]);
    assert.deepEqual(mail.sentTo.sort(), emails.sort());
  });

  test("goes out on the next run when it couldn't be sent", async () => {
    const email = await bagLeft(5);
    mail.refuse = true;
    assert.equal((await run()).emails_sent, 0);
    mail.refuse = false;
    assert.equal((await run()).emails_sent, 1);
    assert.deepEqual(mail.sentTo, [email]);
  });
});

describe('the discount code in it', { skip }, () => {
  // Newer than the ones made before it. Good for anyone unless `rules` say otherwise.
  async function coupon(code, rules = {}) {
    seq += 1;
    const columns = { code, type: 'percentage', value: 10, created_at: new Date(2026, 0, 1, 0, seq), ...rules };
    const names = Object.keys(columns);
    await db.query(`INSERT INTO coupons (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(columns));
  }
  const inHours = (hours) => new Date(Date.now() + hours * 3_600_000);
  const offered = (email) => mail.to(email)[0].body.match(/Use code (\w+) at checkout/)?.[1] ?? null;

  // What the customer does next: checks out with the bag they left.
  async function checkOut(email, code) {
    const { rows: [user] } = await db.query('SELECT id, role FROM users WHERE email = $1', [email]);
    const res = await fetch(`${base}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${signAccess(user)}` },
      body: JSON.stringify({ email, coupon_code: code, shipping_address: { name: 'Ama', line1: '12 Oxford St', city: 'Accra', state: 'Greater Accra', phone: '0244000000' } }),
    });
    return { status: res.status, body: await res.json() };
  }

  test('is the newest one that checkout takes from them', async () => {
    await coupon('OLDER');
    await coupon('GOOD');
    await coupon('SWITCHEDOFF', { is_active: false });
    await coupon('ENDED', { valid_until: inHours(-1) });
    await coupon('ENDSTONIGHT', { valid_until: inHours(3) });
    await coupon('NOTYET', { starts_at: inHours(48) });
    await coupon('NOTVALIDYET', { valid_from: inHours(48) });
    await coupon('USEDUP', { usage_limit: 5, used_count: 5 });
    await coupon('BIGBAGS', { min_order_amount: 5000 });
    await coupon('FORONEPERSON', { usage_limit: 1 });
    const email = await bagLeft(5);
    await run();
    assert.equal(offered(email), 'GOOD');

    const { status, body } = await checkOut(email, offered(email));
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(Number(body.subtotal), 200);
    assert.equal(Number(body.total), 180 + Number(body.shipping_cost) + Number(body.tax));
  });

  test("isn't a first-order code for someone who has ordered before", async () => {
    await coupon('ANYONE');
    await coupon('FIRSTORDER', { first_order_only: true });
    const [firstTimer, regular] = [await bagLeft(5), await bagLeft(5)];
    await db.query(
      `INSERT INTO orders (user_id, order_number, subtotal, total, status, payment_status, created_at)
       SELECT id, 'ORD-EARLIER', 100, 100, 'delivered', 'paid', NOW() - INTERVAL '30 days' FROM users WHERE email = $1`,
      [regular],
    );
    await run();
    assert.deepEqual([offered(firstTimer), offered(regular)], ['FIRSTORDER', 'ANYONE']);
    assert.equal((await checkOut(firstTimer, 'FIRSTORDER')).status, 201);
  });

  test("isn't promised to more people than it has uses left", async () => {
    await coupon('ANYONE');
    await coupon('TWOLEFT', { usage_limit: 5, used_count: 3 });
    const emails = [await bagLeft(5), await bagLeft(5), await bagLeft(5)];
    await run();
    assert.deepEqual(emails.map(offered).sort(), ['ANYONE', 'TWOLEFT', 'TWOLEFT']);
  });

  test('is left out when there is none to offer', async () => {
    await coupon('ENDED', { valid_until: inHours(-1) });
    const email = await bagLeft(5);
    await run();
    assert.equal(mail.to(email).length, 1);
    assert.equal(offered(email), null);
    assert.doesNotMatch(mail.to(email)[0].body, /Use code/);
  });
});
