// test/bag.test.js
//
// Whose bag it is. A customer who pauses keeps theirs: after 15 minutes their
// access token runs out, and the refresh token says who they are. A sign-in that
// has ended counts as a guest. And what a guest put in their bag comes along when
// they sign in. Also how many of something can be in a bag.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { generateSecret, generateSync } from 'otplib';

import { skipReason } from './support/testdb.js';
import { address, openStore } from './support/store.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
let tee;
let hoodie;
let cap;
before(async () => {
  if (skip) return;
  store = await openStore(`urbanpulse_test_bag_${process.pid}`);
  [tee, hoodie, cap] = [await store.product({ stock: 500 }), await store.product({ stock: 500 }), await store.product({ stock: 500 })];
});
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => { if (!skip) await store.fresh(); });

// ── Fixtures ─────────────────────────────────────────────────────────
const PASSWORD = 'a-test-password';
const quickHash = bcrypt.hashSync(PASSWORD, 4);
let seq = 0;

// Somebody's browser on the shop, which names its guest bag on every request.
function shopper(cookies) {
  seq += 1;
  const session = `bag-${seq}-${process.pid}`;
  const browser = store.browser(cookies);
  const call = (method, path, body) => browser.call(method, `/api${path}`, { headers: { 'x-session-id': session }, body });
  return {
    jar: browser.jar, received: browser.received, call,
    add: async (item, quantity = 1) => {
      const res = await call('POST', '/cart/items', { variant_id: item.variantId, quantity });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return inBag(res);
    },
    bag: async () => {
      const res = await call('GET', '/cart');
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return inBag(res);
    },
    order: async (body = {}) => {
      const res = await call('POST', '/orders', { email: 'buyer@example.test', payment_method: 'cod', shipping_address: { name: 'Akosua Buyer', phone: '0244000111', line1: '1 High Street', city: 'Accra', state: 'Greater Accra' }, ...body });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body;
    },
    pause: () => { delete browser.jar.accessToken; }, // a browser drops it after 15 minutes
  };
}
// { 'Admin item 1': 2 }
const inBag = ({ body }) => Object.fromEntries(body.items.map((item) => [item.name, item.quantity]));
const having = (...items) => Object.fromEntries(items.map(([item, quantity]) => [item.name, quantity]));

async function account() {
  seq += 1;
  const email = `bag-owner-${seq}@example.test`;
  const { id } = await store.one("INSERT INTO users (email, name, role, password_hash) VALUES ($1, 'Akosua Owner', 'customer', $2) RETURNING id", [email, quickHash]);
  return { id, email };
}
const signIn = (browser, { email }) => browser.call('POST', '/auth/login', { email, password: PASSWORD });
async function customer() {
  const owner = await account();
  const browser = shopper();
  assert.equal((await signIn(browser, owner)).status, 200);
  return { ...owner, browser };
}

describe('a customer who pauses for longer than 15 minutes', { skip }, () => {
  test('still has their bag, and what they add goes in it', async () => {
    const { browser } = await customer();
    await browser.add(tee);
    browser.pause();
    assert.deepEqual(await browser.bag(), having([tee, 1]));
    browser.pause();
    assert.deepEqual(await browser.add(hoodie, 2), having([tee, 1], [hoodie, 2]));
  });

  test('has their order in their account, paid with their store credit, and their bag is empty after it', async () => {
    const { id, browser } = await customer();
    await store.db.query('UPDATE users SET store_credit_ghs = 50 WHERE id = $1', [id]);
    await browser.add(tee);
    browser.pause();
    const order = await browser.order({ apply_store_credit_ghs: 50 });
    assert.equal(order.user_id, id);
    assert.equal(Number((await store.one('SELECT store_credit_ghs FROM users WHERE id = $1', [id])).store_credit_ghs), 0);
    assert.deepEqual(await browser.bag(), {});
  });

  test('is signed in again for the next 15 minutes, on the same sign-in', async () => {
    const { browser } = await customer();
    const { refreshToken } = browser.jar;
    browser.pause();
    await browser.bag();
    assert.equal((await browser.call('GET', '/auth/me')).status, 200);
    assert.equal(browser.jar.refreshToken, refreshToken);
  });

  test('is recognised with the old token still there, too', async () => {
    const { id, browser } = await customer();
    await browser.add(tee);
    browser.jar.accessToken = jwt.sign({ sub: id, role: 'customer' }, process.env.JWT_SECRET, { expiresIn: -10 });
    assert.deepEqual(await browser.bag(), having([tee, 1]));
  });
});

describe('several requests at once', { skip }, () => {
  test('tabs that renew at the same moment all stay signed in, on one sign-in', async () => {
    const { browser } = await customer();
    browser.pause();
    browser.received.length = 0;
    const answers = await Promise.all(Array.from({ length: 4 }, () => browser.call('POST', '/auth/refresh')));
    assert.deepEqual(answers.map((res) => res.status), [200, 200, 200, 200]);
    assert.equal(browser.received.filter((line) => line.startsWith('refreshToken=')).length, 1);

    // The token the browser is left with is the one that counts.
    browser.pause();
    assert.equal((await browser.call('POST', '/auth/refresh')).status, 200);
    const { body: devices } = await browser.call('GET', '/auth/sessions');
    assert.deepEqual(devices.map((device) => device.is_current), [true]);
  });

  test('one that was on its way while the sign-in was renewed still finds the bag', async () => {
    const { browser } = await customer();
    await browser.add(tee);
    const onItsWay = shopper({ refreshToken: browser.jar.refreshToken });
    browser.pause();
    assert.equal((await browser.call('POST', '/auth/refresh')).status, 200);
    assert.deepEqual(await onItsWay.bag(), having([tee, 1]));

    // Half a minute later that token is worth nothing.
    await store.db.query("UPDATE refresh_tokens SET expires_at = NOW() - INTERVAL '1 second' WHERE token_hash LIKE 'replaced:%'");
    onItsWay.pause();
    assert.deepEqual(await onItsWay.bag(), {});
    assert.equal((await onItsWay.call('POST', '/auth/refresh')).status, 401);
  });
});

describe('a sign-in that has ended', { skip }, () => {
  const ENDINGS = {
    'signed out here': ({ browser }) => browser.call('POST', '/auth/logout'),
    'signed out from another device': async (owner) => {
      const { id } = await store.one('SELECT id FROM user_sessions WHERE user_id = $1', [owner.id]);
      const other = shopper();
      await signIn(other, owner);
      return other.call('DELETE', `/auth/sessions/${id}`);
    },
    'a new password on another device': async (owner) => {
      const other = shopper();
      await signIn(other, owner);
      return other.call('POST', '/auth/password/set', { password: 'another-test-password', current_password: PASSWORD });
    },
    'a week without a visit': ({ id }) => store.db.query("UPDATE refresh_tokens SET expires_at = NOW() - INTERVAL '1 minute' WHERE user_id = $1", [id]),
    'a blocked account': ({ id }) => store.db.query('UPDATE users SET is_blocked = true WHERE id = $1', [id]),
  };
  for (const [what, end] of Object.entries(ENDINGS)) {
    test(`(${what}) counts as a guest, who can still shop`, async () => {
      const owner = await customer();
      await owner.browser.add(tee);
      const before = owner.browser.jar.refreshToken;
      owner.browser.pause();
      await owner.browser.call('POST', '/auth/refresh');
      const cookies = { ...owner.browser.jar };
      const res = await end(owner);
      if (res.status) assert.equal(res.status, 200, JSON.stringify(res.body));

      // Its last token, and the one before that, from half a minute ago.
      for (const refreshToken of [cookies.refreshToken, before]) {
        const browser = shopper({ refreshToken });
        assert.deepEqual(await browser.bag(), {});
        assert.deepEqual(await browser.add(cap), having([cap, 1]));
        assert.equal((await browser.order()).user_id, null);
        assert.equal(browser.jar.accessToken, undefined);
      }
    });
  }

  test("isn't what a database that doesn't answer means", async () => {
    const { browser } = await customer();
    await browser.add(tee);
    await store.db.query('ALTER TABLE users RENAME TO users_away');
    try {
      assert.equal((await browser.call('GET', '/cart')).status, 500);
      browser.pause();
      assert.equal((await browser.call('GET', '/cart')).status, 500);
    } finally {
      await store.db.query('ALTER TABLE users_away RENAME TO users');
    }
    assert.deepEqual(await browser.bag(), having([tee, 1]));
  });
});

describe('how many of something is in the bag', { skip }, () => {
  async function change(browser, item, quantity) {
    const { body } = await browser.call('GET', '/cart');
    const line = body.items.find((it) => it.variant_id === item.variantId);
    return browser.call('PUT', `/cart/items/${line.id}`, { quantity });
  }

  test('a pre-order can go up while none are in stock, and is ordered like that', async () => {
    const boots = await store.product({ stock: 0, preorder: {} });
    const browser = shopper();
    await browser.add(boots);
    assert.deepEqual(inBag(await change(browser, boots, 3)), having([boots, 3]));
    const order = await browser.order();
    assert.deepEqual((await store.lines(order.id)).map((line) => line.quantity), [3]);
    assert.deepEqual([await store.preorders(boots.productId), await store.stockOf(boots.variantId)], [3, 0]);
  });

  test('anything else goes as far as the stock does, and fewer is always possible', async () => {
    const scarf = await store.product({ stock: 3 });
    const browser = shopper();
    await browser.add(scarf);
    assert.deepEqual(inBag(await change(browser, scarf, 3)), having([scarf, 3]));
    const { status, body } = await change(browser, scarf, 4);
    assert.deepEqual([status, body.error], [400, 'Only 3 in stock']);
    await store.db.query('UPDATE product_variants SET stock = 1 WHERE id = $1', [scarf.variantId]);
    assert.deepEqual(inBag(await change(browser, scarf, 2)), having([scarf, 2]));
  });

  test('99 of one size fit in it', async () => {
    const boots = await store.product({ stock: 0, preorder: {} });
    const browser = shopper();
    for (const item of [boots, tee]) {
      await browser.add(item);
      assert.equal((await change(browser, item, 99)).status, 200);
      const { status, body } = await change(browser, item, 100);
      assert.deepEqual([status, body.error], [400, 'You can have up to 99 of one size in your bag']);
    }
    // More than that can come from adding twice. It goes down one at a time.
    assert.deepEqual(await browser.add(tee, 2), having([boots, 99], [tee, 101]));
    assert.deepEqual(inBag(await change(browser, tee, 100)), having([boots, 99], [tee, 100]));
  });

  test('it takes a whole number, and 0 takes the thing out', async () => {
    const browser = shopper();
    await browser.add(tee, 2);
    await browser.add(cap);
    for (const quantity of [-1, 1.5, '3', null, undefined]) assert.equal((await change(browser, tee, quantity)).status, 400);
    assert.deepEqual(await browser.bag(), having([tee, 2], [cap, 1]));
    assert.deepEqual(inBag(await change(browser, tee, 0)), having([cap, 1]));
  });

  test('an order has at least one of everything in it', async () => {
    const scarf = await store.product({ stock: 3 });
    for (const quantity of [0, -1]) {
      const browser = shopper();
      await browser.add(scarf);
      await browser.add(tee);
      await store.db.query('UPDATE cart_items SET quantity = $2 WHERE variant_id = $1', [scarf.variantId, quantity]);
      const stock = await store.stockOf(tee.variantId);
      const res = await browser.call('POST', '/orders', { email: 'buyer@example.test', payment_method: 'cod', shipping_address: address });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.deepEqual([await store.stockOf(scarf.variantId), await store.stockOf(tee.variantId)], [3, stock]);
      await store.db.query('DELETE FROM cart_items WHERE variant_id = $1', [scarf.variantId]);
    }
  });
});

describe('a bag filled before signing in', { skip }, () => {
  test('comes along, and the order is made from it', async () => {
    const owner = await account();
    const browser = shopper();
    await browser.add(tee, 2);
    assert.equal((await signIn(browser, owner)).status, 200);
    assert.deepEqual(await browser.bag(), having([tee, 2]));
    const order = await browser.order();
    assert.equal(order.user_id, owner.id);
    assert.deepEqual((await store.lines(order.id)).map((line) => [line.product_name, line.quantity]), [[tee.name, 2]]);
  });

  test('comes along to a new account', async () => {
    const browser = shopper();
    await browser.add(tee);
    const res = await browser.call('POST', '/auth/register', { email: `bag-new-${process.pid}@example.test`, password: PASSWORD, name: 'Akosua New' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(await browser.bag(), having([tee, 1]));
  });

  test('comes along once the two-step code is right, not before', async () => {
    const owner = await account();
    const secret = generateSecret();
    await store.db.query('UPDATE users SET totp_enabled = true, totp_secret = $1 WHERE id = $2', [secret, owner.id]);
    const browser = shopper();
    await browser.add(tee);
    const { body } = await signIn(browser, owner);
    assert.equal(body.requires_totp, true);
    assert.deepEqual(await browser.bag(), having([tee, 1]), "still the guest's");
    const res = await browser.call('POST', '/auth/login/verify-totp', { challenge_token: body.challenge_token, code: generateSync({ secret }) });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(await browser.bag(), having([tee, 1]));
    assert.equal((await browser.order()).user_id, owner.id);
  });

  test("joins what the account's bag had, and nothing is doubled", async () => {
    const { browser, ...owner } = await customer();
    await browser.add(tee, 1);
    await browser.add(hoodie, 3);
    await browser.call('POST', '/auth/logout');
    await browser.add(tee, 2);
    await browser.add(hoodie, 1);
    await browser.add(cap, 1);
    // Twice at the same moment, as an impatient click does.
    const answers = await Promise.all([signIn(browser, owner), signIn(browser, owner)]);
    assert.deepEqual(answers.map((res) => res.status), [200, 200]);
    assert.deepEqual(await browser.bag(), having([tee, 2], [hoodie, 3], [cap, 1]));
  });

  test("isn't left for the next person on the same computer", async () => {
    const { browser, ...owner } = await customer();
    await browser.call('POST', '/auth/logout');
    await browser.add(tee);
    await signIn(browser, owner);
    await browser.call('POST', '/auth/logout');
    assert.deepEqual(await browser.bag(), {});
  });

  test("doesn't stop anybody signing in when it can't be moved", async () => {
    const owner = await account();
    const browser = shopper();
    await browser.add(tee, 77);
    await store.db.query('ALTER TABLE cart_items ADD CONSTRAINT broken_on_purpose CHECK (quantity <> 77) NOT VALID');
    try {
      assert.equal((await signIn(browser, owner)).status, 200);
      assert.equal((await browser.call('GET', '/auth/me')).body.user.id, owner.id);
    } finally {
      await store.db.query('ALTER TABLE cart_items DROP CONSTRAINT broken_on_purpose');
    }
  });
});
