// test/abandoned-cart.test.js
//
// The "you left something behind" email, run as Vercel's daily timer runs it:
// who gets one, that nobody gets two, and what happens when it can't be sent.
// Real routes, a real (throwaway) database, and a mail server on this machine
// that only notes who was written to.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import readline from 'node:readline';

import { createTestDatabase, dropTestDatabase, skipReason } from './support/testdb.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;
const DB_NAME = `urbanpulse_test_carts_${process.pid}`;
const CRON = 'cron-secret-for-tests';

// Set before the app loads: no .env file, and mail goes to the stand-in below.
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: 'test/support/no-such.env',
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  CRON_SECRET: CRON,
  ENABLE_CART_RECOVERY: 'true',
  SMTP_HOST: '127.0.0.1',
  SMTP_FROM: 'UrbanPulse <shop@example.test>',
  SENTRY_DSN: '',
  FRONTEND_URL: 'http://localhost:5173',
});

// ── Mail server stand-in ─────────────────────────────────────────────
const mail = { sentTo: [], refuse: false };
const mailServer = net.createServer((socket) => {
  let to = null;
  let inMessage = false;
  const say = (line) => socket.write(`${line}\r\n`);
  say('220 stand-in');
  readline.createInterface({ input: socket }).on('line', (line) => {
    if (inMessage) {
      if (line !== '.') return;
      inMessage = false;
      mail.sentTo.push(to);
      setTimeout(say, 50, '250 accepted'); // slow enough for two runs to overlap
    } else if (/^RCPT TO:/i.test(line)) {
      to = line.match(/<(.+)>/)[1];
      say(mail.refuse ? '451 try again later' : '250 ok');
    } else if (/^DATA/i.test(line)) {
      inMessage = true;
      say('354 go ahead');
    } else if (/^QUIT/i.test(line)) {
      socket.end('221 bye\r\n');
    } else {
      say('250 ok');
    }
  });
});

let server;
let base;
let db;

before(async () => {
  if (skip) return;
  mailServer.listen(0, '127.0.0.1');
  await new Promise((resolve) => mailServer.once('listening', resolve));
  process.env.SMTP_PORT = String(mailServer.address().port);
  process.env.DATABASE_URL = await createTestDatabase(DB_NAME);

  const express = (await import('express')).default;
  ({ pool: db } = await import('../src/db/index.js'));
  const app = express();
  app.use('/api/cron', (await import('../src/routes/cron.js')).default);
  app.use((await import('../src/middleware/errorHandler.js')).errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  server?.close();
  mailServer.close();
  await db?.end();
  await dropTestDatabase(DB_NAME);
});

beforeEach(async () => {
  if (skip) return;
  Object.assign(mail, { sentTo: [], refuse: false });
  await db.query('DELETE FROM carts');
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
