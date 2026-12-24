// test/sign-in.test.js
//
// What counts as being signed in: a finished sign-in, and nothing else the API
// signs. With two-step sign-in on, finishing takes the password or Google, and
// then a code. Also here: renewing a sign-in, viewing the store as a customer,
// and unsubscribe links, which each have a token of their own.

import { after, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import { generateSync } from 'otplib';

import { skipReason } from './support/testdb.js';
import { openStore } from './support/store.js';
import { authLimiter } from '../src/utils/rateLimiter.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

const PASSWORD = 'a-test-password';
let store;
let customer; // both have two-step sign-in on
let admin;

before(async () => {
  if (skip) return;
  store = await openStore(`urbanpulse_test_signin_${process.pid}`);
  customer = await twoStepAccount('customer');
  admin = await twoStepAccount('admin');
});
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => {
  if (skip) return;
  await store.fresh();
  for (const ip of ['127.0.0.1', '::ffff:127.0.0.1']) await authLimiter.resetKey(ip);
});

// The store hashes slowly on purpose. Here that would only make the tests slow.
const quickHash = (secret) => bcrypt.hashSync(secret, 4);

async function account(name, role) {
  const email = `${name}@example.test`;
  const { id } = await store.one('INSERT INTO users (email, name, role, password_hash) VALUES ($1, $2, $3, $4) RETURNING id', [email, name, role, quickHash(PASSWORD)]);
  return { id, email };
}

// Two-step sign-in, switched on the way its owner does. They stay signed in on
// `browser`.
async function twoStepAccount(role) {
  const { id, email } = await account(`two-step-${role}`, role);
  const browser = store.browser();
  await signIn(browser, { email });
  const { body: { recovery_codes: recoveryCodes } } = await browser.call('POST', '/api/auth/totp/setup');
  const { totp_secret: secret } = await store.one('SELECT totp_secret FROM users WHERE id = $1', [id]);
  const { status } = await browser.call('POST', '/api/auth/totp/enable', { body: { code: await codeFor({ secret }) } });
  assert.equal(status, 200);
  await store.db.query('UPDATE users SET totp_recovery_codes = $1 WHERE id = $2', [JSON.stringify(recoveryCodes.map(quickHash)), id]);
  return { id, email, secret, recoveryCodes, browser };
}

// The code their phone shows. One that's about to change could be too old by
// the time it's checked, so this waits for the next.
async function codeFor({ secret }) {
  const left = 30 - ((Date.now() / 1000) % 30);
  if (left < 3) await sleep(left * 1000 + 50);
  return generateSync({ secret });
}

const signIn = (browser, { email }) => browser.call('POST', '/api/auth/login', { body: { email, password: PASSWORD } });
const enterCode = (browser, challenge_token, code) => browser.call('POST', '/api/auth/login/verify-totp', { body: { challenge_token, code } });

async function signInWithGoogle(browser, { id, email }) {
  const payload = { sub: `google-${id}`, email, email_verified: true, name: 'Name On Google' };
  const google = mock.method(OAuth2Client.prototype, 'verifyIdToken', async () => ({ getPayload: () => payload }));
  try {
    return await browser.call('POST', '/api/auth/google', { body: { id_token: 'from-google' } });
  } finally {
    google.mock.restore();
  }
}

// The first step of each way to sign in. Its answer goes back with the code.
const FIRST_STEPS = { 'the password': signIn, Google: signInWithGoogle };

async function firstStep(step, browser, account) {
  const { status, body } = await step(browser, account);
  assert.deepEqual([status, body.requires_totp, body.user], [200, true, undefined]);
  return body.challenge_token;
}

const mine = (browser) => browser.call('GET', '/api/auth/me');
const adminPage = (browser) => browser.call('GET', '/api/admin/orders');

for (const [name, step] of Object.entries(FIRST_STEPS)) {
  describe(`two-step sign-in with ${name}`, { skip }, () => {
    test(`${name} and then the code signs a customer in`, async () => {
      const browser = store.browser();
      const answer = await firstStep(step, browser, customer);
      assert.equal((await mine(browser)).status, 401, 'not before the code');
      const { status, body } = await enterCode(browser, answer, await codeFor(customer));
      assert.deepEqual([status, body.user?.email], [200, customer.email]);
      assert.equal((await mine(browser)).status, 200);
      assert.equal((await adminPage(browser)).status, 403);
    });

    test(`${name} and then the code opens the admin to an admin`, async () => {
      const browser = store.browser();
      const answer = await firstStep(step, browser, admin);
      assert.equal((await adminPage(browser)).status, 401, 'not before the code');
      assert.equal((await enterCode(browser, answer, await codeFor(admin))).status, 200);
      assert.equal((await adminPage(browser)).status, 200);
    });
  });
}

describe('the code', { skip }, () => {
  test("a wrong one doesn't sign anybody in", async () => {
    const browser = store.browser();
    const answer = await firstStep(signIn, browser, customer);
    const right = await codeFor(customer);
    const { status, body } = await enterCode(browser, answer, String((Number(right) + 1) % 1e6).padStart(6, '0'));
    assert.deepEqual([status, body], [401, { error: 'Invalid code' }]);
    assert.deepEqual(browser.jar, {});
  });

  test('a recovery code works instead, once', async () => {
    const [code] = customer.recoveryCodes;
    const first = store.browser();
    assert.equal((await enterCode(first, await firstStep(signIn, first, customer), code)).status, 200);
    assert.equal((await mine(first)).status, 200);
    const second = store.browser();
    assert.equal((await enterCode(second, await firstStep(signIn, second, customer), code)).status, 401);
    assert.deepEqual(second.jar, {});
  });

  test('after five tries in all, there is a wait', async () => {
    const browser = store.browser();
    const answer = await firstStep(signIn, browser, admin);
    for (let tries = 2; tries <= 5; tries += 1) assert.equal((await enterCode(browser, answer, 'WRONGONE')).status, 401);
    assert.equal((await enterCode(browser, answer, await codeFor(admin))).status, 429);
    assert.deepEqual(browser.jar, {});
  });
});

// Everything else the API signs, as its owner comes by it.
const OTHER_TOKENS = {
  'the answer to the password, before the code': (account) => firstStep(signIn, store.browser(), account),
  'the answer to Google, before the code': (account) => firstStep(signInWithGoogle, store.browser(), account),
  'an unsubscribe link': async ({ browser }) => (await browser.call('GET', '/api/auth/me/unsubscribe-link')).body.url.split('/').pop(),
  'the cookie that renews a sign-in': ({ browser }) => browser.jar.refreshToken,
  'the list of orders placed in a browser': ({ browser }) => browser.jar.orderTokens,
  'viewing the store as a customer': async () => (await store.admin('POST', `/view-as/${customer.id}`)).body.token,
};

describe('only a finished sign-in counts', { skip }, () => {
  let order; // in the admin's own account
  const placed = async () => (order ??= await store.placeOrder({ variantId: (await store.product()).variantId, user: admin, browser: admin.browser }));

  for (const [what, get] of Object.entries(OTHER_TOKENS)) {
    test(`${what}: not signed in`, async () => {
      const { id } = await placed();
      const token = await get(admin);
      assert.equal(typeof token, 'string');
      for (const visitor of [store.browser({ accessToken: token }), { call: (method, path) => store.call(method, path, { token }) }]) {
        assert.equal((await mine(visitor)).status, 401);
        assert.equal((await adminPage(visitor)).status, 401);
        assert.equal((await visitor.call('GET', `/api/orders/${id}`)).status, 404);
      }
    });
  }

  test("a finished one doesn't stand in for any of the others", async () => {
    const { token } = await store.customer();
    const code = await enterCode(store.browser(), token, await codeFor(customer));
    assert.deepEqual([code.status, code.body.error], [401, 'Your sign-in timed out. Enter your email and password again.']);
    assert.equal((await store.call('GET', `/api/auth/unsubscribe/${token}`)).status, 400);
    const seen = await store.call('GET', '/api/auth/me', { token: store.adminToken, headers: { 'x-view-as-token': token } });
    assert.equal(seen.body.user.id, store.adminId);
  });
});

describe('what each of the others is for still works', { skip }, () => {
  test('a sign-in that has run out is renewed', async () => {
    const browser = store.browser();
    await enterCode(browser, await firstStep(signIn, browser, customer), await codeFor(customer));
    delete browser.jar.accessToken;
    assert.equal((await mine(browser)).status, 401);
    assert.equal((await browser.call('POST', '/api/auth/refresh')).status, 200);
    assert.equal((await mine(browser)).body.user.id, customer.id);
  });

  test('an admin sees the store as a customer, while signed in themselves', async () => {
    const headers = { 'x-view-as-token': await OTHER_TOKENS['viewing the store as a customer']() };
    const seen = await store.call('GET', '/api/auth/me', { token: store.adminToken, headers });
    assert.equal(seen.body.user.id, customer.id);
    assert.equal((await store.call('GET', '/api/auth/me', { headers })).status, 401);
  });

  test('an unsubscribe link unsubscribes, without signing in', async () => {
    const { status, body } = await store.call('GET', `/api/auth/unsubscribe/${await OTHER_TOKENS['an unsubscribe link'](customer)}`);
    assert.equal(status, 200);
    assert.match(body.toString(), /unsubscribed/);
  });
});

describe('without two-step sign-in', { skip }, () => {
  for (const [name, step] of Object.entries(FIRST_STEPS)) {
    test(`${name} is enough`, async () => {
      const browser = store.browser();
      const { id, email } = await account(`one-step-${name.replace('the ', '')}`, 'customer');
      assert.equal((await step(browser, { id, email })).status, 200);
      assert.equal((await mine(browser)).body.user?.id, id);
    });
  }

  test('an account with no role on record can sign in too', async () => {
    const browser = store.browser();
    const { id, email } = await account('no-role', null);
    assert.equal((await signIn(browser, { email })).status, 200);
    assert.equal((await mine(browser)).body.user?.id, id);
  });
});
