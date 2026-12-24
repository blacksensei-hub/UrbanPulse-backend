// test/sign-in.test.js
//
// What counts as being signed in: a finished sign-in, and nothing else the API
// signs. With two-step sign-in on, finishing takes the password or Google, and
// then a code. Also here: finding an account however its email address is
// written, how many wrong tries and reset emails there are, changing how an
// account signs in, deleting it, signing other devices out, and what else has a
// token of its own: renewing a sign-in, viewing the store as a customer, and
// unsubscribe links.

import { after, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';

import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import { generateSecret, generateSync } from 'otplib';

import { skipReason } from './support/testdb.js';
import { openStore } from './support/store.js';
import { authLimiter } from '../src/utils/rateLimiter.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

const PASSWORD = 'a-test-password';
const NEW_PASSWORD = 'another-test-password';
let store;
let customer; // both have two-step sign-in on
let admin;

// A code works once, so the clock stands still here and is moved on for each one.
// A sign-in lasts a day, to outlive all of that.
let now = Date.now();
mock.method(Date, 'now', () => now);
process.env.JWT_EXPIRES_IN = '1d';

before(async () => {
  if (skip) return;
  store = await openStore(`urbanpulse_test_signin_${process.pid}`);
  customer = await account('customer', { twoStep: true });
  admin = await account('admin', { role: 'admin', twoStep: true });
  // Both have used Google before, so it's enough for their first step.
  await store.db.query("UPDATE users SET google_id = 'google-' || id WHERE id = ANY($1)", [[customer.id, admin.id]]);
});
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => {
  if (skip) return;
  await store.fresh();
  await store.db.query('DELETE FROM login_events'); // it holds the wrong tries that count
  for (const ip of ['127.0.0.1', '::ffff:127.0.0.1']) await authLimiter.resetKey(ip);
});

// A browser on another internet connection than all the others.
let addresses = 0;
const elsewhere = () => store.browser({}, `198.51.100.${addresses += 1}`);

// The store hashes slowly on purpose. Here that would only make the tests slow.
const quickHash = (secret) => bcrypt.hashSync(secret, 4);

// An account, with its owner signed in on `browser`. Without a password, they use
// Google.
async function account(name, { role = 'customer', password = PASSWORD, twoStep = false } = {}) {
  const email = `${name}@example.test`;
  const { id } = await store.one('INSERT INTO users (email, name, role, password_hash) VALUES ($1, $2, $3, $4) RETURNING id', [email, name, role, password && quickHash(password)]);
  const owner = { id, email, browser: store.browser() };
  await (password ? signIn : signInWithGoogle)(owner.browser, owner);
  if (twoStep) {
    Object.assign(owner, { secret: generateSecret(), recoveryCodes: ['RECOVER2', 'RECOVER3', 'RECOVER4'] });
    await store.db.query('UPDATE users SET totp_enabled = true, totp_secret = $1, totp_recovery_codes = $2 WHERE id = $3', [owner.secret, JSON.stringify(owner.recoveryCodes.map(quickHash)), id]);
  }
  return owner;
}

// The next code on their phone, in the middle of its half minute.
function codeFor({ secret }) {
  now = (Math.floor(now / 30_000) + 1.5) * 30_000;
  return generateSync({ secret });
}

const signIn = (browser, { email }, password = PASSWORD) => browser.call('POST', '/api/auth/login', { body: { email, password } });
const enterCode = (browser, challenge_token, code) => browser.call('POST', '/api/auth/login/verify-totp', { body: { challenge_token, code } });

// Somebody picks their Google account, and the store asks Google whose it is.
async function pickGoogle(browser, path, { id, email }, proof) {
  const payload = { sub: `google-${id}`, email, email_verified: true, name: 'Name On Google' };
  const google = mock.method(OAuth2Client.prototype, 'verifyIdToken', async () => ({ getPayload: () => payload }));
  try {
    return await browser.call('POST', path, { body: { id_token: 'from-google', ...proof } });
  } finally {
    google.mock.restore();
  }
}
const signInWithGoogle = (browser, account) => pickGoogle(browser, '/api/auth/google', account);

// The first step of each way to sign in. Its answer goes back with the code.
const FIRST_STEPS = { 'the password': signIn, Google: signInWithGoogle };

async function firstStep(step, browser, account) {
  const { status, body } = await step(browser, account);
  assert.deepEqual([status, body.requires_totp, body.user], [200, true, undefined]);
  return body.challenge_token;
}

// Both steps. Answers with the status.
async function signInWithCode(owner, code, browser = store.browser()) {
  return (await enterCode(browser, await firstStep(signIn, browser, owner), code)).status;
}

const forgotPassword = ({ email }, browser = store) => browser.call('POST', '/api/auth/forgot-password', { body: { email } });
const resetLinks = ({ email }) => store.mail.to(email).flatMap(({ body }) => body.match(/(?<=reset-password\?token=)\w+/) ?? []);
const resetPassword = (token, browser = store) => browser.call('POST', '/api/auth/reset-password', { body: { token, password: NEW_PASSWORD } });

const mine = (browser) => browser.call('GET', '/api/auth/me');
const adminPage = (browser) => browser.call('GET', '/api/admin/orders');

for (const [name, step] of Object.entries(FIRST_STEPS)) {
  describe(`two-step sign-in with ${name}`, { skip }, () => {
    test(`${name} and then the code signs a customer in`, async () => {
      const browser = store.browser();
      const answer = await firstStep(step, browser, customer);
      assert.equal((await mine(browser)).status, 401, 'not before the code');
      const { status, body } = await enterCode(browser, answer, codeFor(customer));
      assert.deepEqual([status, body.user?.email], [200, customer.email]);
      assert.equal((await mine(browser)).status, 200);
      assert.equal((await adminPage(browser)).status, 403);
    });

    test(`${name} and then the code opens the admin to an admin`, async () => {
      const browser = store.browser();
      const answer = await firstStep(step, browser, admin);
      assert.equal((await adminPage(browser)).status, 401, 'not before the code');
      assert.equal((await enterCode(browser, answer, codeFor(admin))).status, 200);
      assert.equal((await adminPage(browser)).status, 200);
    });
  });
}

describe('the code', { skip }, () => {
  test("a wrong one doesn't sign anybody in", async () => {
    const browser = store.browser();
    const answer = await firstStep(signIn, browser, customer);
    const right = codeFor(customer);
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

  test('works once, and none before it works afterwards', async () => {
    const [before, code] = [codeFor(customer), codeFor(customer)];
    assert.equal(await signInWithCode(customer, code), 200);
    assert.equal(await signInWithCode(customer, code), 401);
    assert.equal(await signInWithCode(customer, before), 401);
    assert.equal(await signInWithCode(customer, codeFor(customer)), 200);
  });

  test('works half a minute early or late, and no more', async () => {
    const codes = [1, 2, 3, 4, 5].map(() => codeFor(customer));
    now -= 60_000; // back to the third
    const answers = [];
    for (const code of codes) answers.push(await signInWithCode(customer, code));
    now += 60_000;
    assert.deepEqual(answers, [401, 200, 200, 200, 401]);
  });

  for (const [kind, codeOf] of Object.entries({ 'from the app': codeFor, 'for recovery': (owner) => owner.recoveryCodes[1] })) {
    test(`one ${kind}, sent twice at the same moment, works once`, async () => {
      const code = codeOf(customer);
      const tries = [];
      for (const browser of [store.browser(), store.browser()]) tries.push([browser, await firstStep(signIn, browser, customer), code]);
      const answers = await Promise.all(tries.map((entered) => enterCode(...entered)));
      assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 401]);
    });
  }

  test('five wrong ones make the account wait, from whatever address', async () => {
    for (let wrong = 1; wrong <= 5; wrong += 1) assert.equal(await signInWithCode(customer, 'WRONGONE', elsewhere()), 401);
    const browser = elsewhere();
    assert.equal(await signInWithCode(customer, codeFor(customer), browser), 429);
    assert.deepEqual(browser.jar, {});
    assert.equal(await signInWithCode(admin, codeFor(admin)), 200, 'only that account');
    await store.db.query("UPDATE login_events SET created_at = created_at - INTERVAL '15 minutes'");
    assert.equal(await signInWithCode(customer, codeFor(customer)), 200);
  });

  test("wrong passwords at sign-in don't count as wrong codes", async () => {
    const browser = elsewhere();
    for (let wrong = 1; wrong <= 5; wrong += 1) assert.equal((await signIn(browser, customer, 'a-wrong-password')).status, 401);
    assert.equal(await signInWithCode(customer, codeFor(customer)), 200);
  });
});

describe('wrong passwords at sign-in', { skip }, () => {
  const guess = (browser, owner) => signIn(browser, owner, 'a-wrong-password');
  async function fiveWrong(browser, owner) {
    for (let wrong = 1; wrong <= 5; wrong += 1) assert.equal((await guess(browser, owner)).status, 401);
  }
  async function waits(browser, owner) {
    const { status, body } = await signIn(browser, owner);
    assert.deepEqual([status, body, browser.jar], [429, { error: 'Too many attempts. Try again in 15 minutes.' }, {}]);
  }

  test('after five, there is a wait of 15 minutes, for that account from that address', async () => {
    const [owner, neighbour] = [await account('guessed'), await account('neighbour')];
    const browser = elsewhere();
    await fiveWrong(browser, owner);
    await waits(browser, owner);
    assert.equal((await signIn(store.browser({}, `198.51.100.${addresses}`), neighbour)).status, 200, 'not for another account');
    assert.equal((await signIn(elsewhere(), owner)).status, 200, 'not from another address');
    await waits(browser, owner);
    await store.db.query("UPDATE login_events SET created_at = created_at - INTERVAL '15 minutes'");
    assert.equal((await signIn(browser, owner)).status, 200);
  });

  const NEW_PASSWORDS = {
    'reset by email': async (owner, browser) => {
      await forgotPassword(owner, browser);
      return resetPassword(resetLinks(owner)[0], browser);
    },
    'changed on the account page': (owner) => change(owner.browser, 'password/set', { password: NEW_PASSWORD, current_password: PASSWORD }),
  };
  for (const [how, renew] of Object.entries(NEW_PASSWORDS)) {
    test(`a password ${how} ends the wait`, async () => {
      const owner = await account(`guessed-${how.replaceAll(' ', '-')}`);
      const browser = elsewhere();
      await fiveWrong(browser, owner);
      await waits(browser, owner);
      assert.equal((await renew(owner, browser)).status, 200);
      assert.equal((await signIn(browser, owner, NEW_PASSWORD)).status, 200);
    });
  }

  test('signing in starts the count again', async () => {
    const owner = await account('mistyped');
    const browser = elsewhere();
    for (let round = 1; round <= 2; round += 1) {
      for (let wrong = 1; wrong <= 4; wrong += 1) assert.equal((await guess(browser, owner)).status, 401);
      assert.equal((await signIn(browser, owner)).status, 200);
    }
  });

  test('sent at the same moment, they all count', async () => {
    const owner = await account('at-once');
    const browser = elsewhere();
    const answers = await Promise.all(Array.from({ length: 8 }, () => guess(browser, owner)));
    assert.deepEqual(answers.map((answer) => answer.status).sort(), [401, 401, 401, 401, 401, 429, 429, 429]);
  });

  test('an email without an account gets the same answers', async () => {
    const owner = await account('has-an-account');
    const answersTo = async (who) => {
      const [one, other] = [elsewhere(), elsewhere()];
      const answers = [];
      for (let tries = 1; tries <= 7; tries += 1) answers.push(await guess(one, who));
      const atOnce = await Promise.all(Array.from({ length: 7 }, () => guess(other, who)));
      return [...answers, ...atOnce.sort((a, b) => a.status - b.status)].map(({ status, body }) => [status, body]);
    };
    const answers = await answersTo(owner);
    assert.deepEqual(answers.map(([status]) => status), [401, 401, 401, 401, 401, 429, 429, 401, 401, 401, 401, 401, 429, 429]);
    assert.deepEqual(await answersTo({ email: 'nobody@example.test' }), answers);
    assert.deepEqual(await answersTo({ email: 'nobody-else@example.test' }), answers);
  });

  test('they count together however the email is written, with an account or without', async () => {
    await account('two-spellings');
    for (const name of ['two-spellings', 'nobody-at-all']) {
      const browser = elsewhere();
      const answers = [];
      for (const written of [name, name.toUpperCase(), name, name.toUpperCase(), name, name.toUpperCase()]) {
        answers.push((await guess(browser, { email: `${written}@Example.test` })).status);
      }
      assert.deepEqual(answers, [401, 401, 401, 401, 401, 429], name);
    }
  });

  test('with two accounts from before, they count for each, and signing in starts its own count again', async () => {
    const [one, other] = [await account('Two-Counts'), await account('two-counts', { password: null })];
    await change(other.browser, 'password/set', { password: NEW_PASSWORD });
    const browser = elsewhere();
    for (let wrong = 1; wrong <= 4; wrong += 1) assert.equal((await guess(browser, one)).status, 401);
    assert.equal((await signIn(browser, other, NEW_PASSWORD)).body.user?.id, other.id);
    const answers = [];
    for (let wrong = 1; wrong <= 5; wrong += 1) answers.push((await guess(browser, one)).status);
    assert.deepEqual(answers, [401, 429, 429, 429, 429], "the first one's fifth, and then it waits");
    assert.equal((await signIn(browser, other, NEW_PASSWORD)).status, 429, 'five for the other one too');
  });

  test('next to an account with a password, one that is blocked or only uses Google has no part in it', async () => {
    const blocked = await account('Next-To-It');
    await store.db.query('UPDATE users SET is_blocked = true WHERE id = $1', [blocked.id]);
    await account('NEXT-TO-IT', { password: null });
    const owner = await account('next-to-it');
    const browser = elsewhere();
    for (let round = 1; round <= 2; round += 1) {
      for (let wrong = 1; wrong <= 4; wrong += 1) assert.equal((await guess(browser, owner)).status, 401);
      assert.equal((await signIn(browser, owner)).status, 200);
    }
  });
});

describe('how much one address can ask', { skip }, () => {
  const refusedRequests = async (browser, times) => {
    for (let time = 1; time <= times; time += 1) assert.equal((await browser.call('POST', '/api/auth/login', { body: {} })).status, 400);
  };

  test('signing in right never counts', async () => {
    const owner = await account('many-devices');
    const browser = elsewhere();
    for (let time = 1; time <= 8; time += 1) assert.equal((await signIn(browser, owner)).status, 200);
  });

  test('after fifty refused requests, there is a wait', async () => {
    const owner = await account('busy-address');
    const browser = elsewhere();
    await refusedRequests(browser, 50);
    const { status, body } = await signIn(browser, owner);
    assert.deepEqual([status, body], [429, { error: 'Too many attempts. Try again in 15 minutes.' }]);
    assert.equal((await signIn(elsewhere(), owner)).status, 200, 'only from there');
  });

  test('a new account and a reset email count towards them', async () => {
    const owner = await account('busier-address');
    const browser = elsewhere();
    await refusedRequests(browser, 48);
    const { status } = await browser.call('POST', '/api/auth/register', { body: { email: 'new-there@example.test', password: PASSWORD, name: 'Name' } });
    assert.equal(status, 201);
    assert.equal((await forgotPassword(owner, browser)).status, 200);
    assert.equal((await signIn(browser, owner)).status, 429);
  });
});

describe('the reset email', { skip }, () => {
  const ANSWER = [200, { ok: true }]; // whether or not one goes out
  async function ask(who, browser = elsewhere()) {
    const { status, body } = await forgotPassword(who, browser);
    assert.deepEqual([status, body], ANSWER);
  }

  test('goes out three times an hour at most, and the answer stays the same', async () => {
    const owner = await account('many-resets');
    for (let time = 1; time <= 4; time += 1) await ask(owner);
    await ask({ email: 'nobody@example.test' });
    assert.equal(resetLinks(owner).length, 3);
    assert.deepEqual(store.mail.to('nobody@example.test'), []);
    await store.db.query("UPDATE refresh_tokens SET expires_at = expires_at - INTERVAL '1 hour' WHERE user_id = $1 AND token_hash LIKE 'reset:%'", [owner.id]);
    await ask(owner);
    assert.equal(resetLinks(owner).length, 4, 'an hour later');
  });

  test('after the third, each link in them still works', async () => {
    const owner = await account('still-works');
    for (let time = 1; time <= 4; time += 1) await ask(owner);
    assert.equal((await resetPassword(resetLinks(owner)[0])).status, 200);
  });

  test('asked for at the same moment, goes out three times', async () => {
    const owner = await account('resets-at-once');
    await Promise.all(Array.from({ length: 6 }, () => ask(owner)));
    assert.equal(resetLinks(owner).length, 3);
  });

  test("doesn't count when it couldn't be sent, and the answer stays the same", async () => {
    const owner = await account('mail-trouble');
    store.mail.refuse = true;
    for (let time = 1; time <= 3; time += 1) await ask(owner);
    store.mail.refuse = false;
    await ask(owner);
    assert.equal(resetLinks(owner).length, 1);
  });
});

const change = (browser, what, body) => browser.call('POST', `/api/auth/${what}`, { body });
const refused = ({ status, body }, reason) => assert.deepEqual([status, body.error], [400, reason]);

describe('changing the password or two-step sign-in', { skip }, () => {
  test('a new password takes the current one', async () => {
    const owner = await account('new-password');
    refused(await change(owner.browser, 'password/set', { password: NEW_PASSWORD }), 'Enter your current password.');
    refused(await change(owner.browser, 'password/set', { password: NEW_PASSWORD, current_password: NEW_PASSWORD }), 'Incorrect password');
    assert.equal((await signIn(store.browser(), owner)).status, 200, 'nothing changed');
    assert.equal((await change(owner.browser, 'password/set', { password: NEW_PASSWORD, current_password: PASSWORD })).status, 200);
    assert.equal((await signIn(store.browser(), owner)).status, 401);
    assert.equal((await signIn(store.browser(), owner, NEW_PASSWORD)).status, 200);
  });

  test('switching it on takes the password, and a code to confirm', async () => {
    const owner = await account('switching-on');
    refused(await change(owner.browser, 'totp/setup'), 'Enter your current password.');
    const { status, body } = await change(owner.browser, 'totp/setup', { password: PASSWORD });
    assert.deepEqual([status, body.recovery_codes?.length], [200, 10]);
    assert.ok((await signIn(store.browser(), owner)).body.user, "it isn't on yet");
    Object.assign(owner, { secret: (await store.one('SELECT totp_secret FROM users WHERE id = $1', [owner.id])).totp_secret });
    refused(await change(owner.browser, 'totp/enable', { code: '12345' }), 'Invalid verification code');
    const code = codeFor(owner);
    assert.equal((await change(owner.browser, 'totp/enable', { code })).status, 200);
    assert.equal(await signInWithCode(owner, code), 401, 'used already');
    assert.equal(await signInWithCode(owner, codeFor(owner)), 200);
    assert.equal(await signInWithCode(owner, body.recovery_codes[0]), 200);
  });

  test("while it's on, the authenticator in use stays", async () => {
    const owner = await account('in-use', { twoStep: true });
    refused(await change(owner.browser, 'totp/setup', { password: PASSWORD }), 'Two-factor authentication is already on. Disable it first to set it up again.');
    assert.equal(await signInWithCode(owner, codeFor(owner)), 200);
    assert.equal(await signInWithCode(owner, owner.recoveryCodes[0]), 200);
  });

  test('switching it off takes the password', async () => {
    const owner = await account('switching-off', { twoStep: true });
    refused(await change(owner.browser, 'totp/disable', { code: codeFor(owner) }), 'Enter your current password.');
    refused(await change(owner.browser, 'totp/disable', { password: NEW_PASSWORD }), 'Incorrect password');
    assert.equal((await change(owner.browser, 'totp/disable', { password: PASSWORD })).status, 200);
    assert.ok((await signIn(store.browser(), owner)).body.user);
  });

  test('without a password, both take a code', async () => {
    const owner = await account('only-google', { password: null, twoStep: true });
    for (const [what, body] of [['totp/disable', {}], ['password/set', { password: NEW_PASSWORD }]]) {
      refused(await change(owner.browser, what, body), 'Enter a code from your authenticator app, or a recovery code.');
      refused(await change(owner.browser, what, { ...body, code: 'WRONGONE' }), 'Invalid code');
    }
    assert.equal((await change(owner.browser, 'totp/disable', { code: owner.recoveryCodes[0] })).status, 200);
    assert.ok((await signInWithGoogle(store.browser(), owner)).body.user);
  });

  test('a first password takes a code if two-step sign-in is on, and nothing if not', async () => {
    const codes = await account('first-password-code', { password: null, twoStep: true });
    assert.equal((await change(codes.browser, 'password/set', { password: NEW_PASSWORD, code: codeFor(codes) })).status, 200);
    const none = await account('first-password', { password: null });
    assert.equal((await change(none.browser, 'password/set', { password: NEW_PASSWORD })).status, 200);
    assert.ok((await signIn(store.browser(), none, NEW_PASSWORD)).body.user);
  });

  test('five wrong passwords make it wait, and signing in still works', async () => {
    const owner = await account('guesses');
    for (let wrong = 1; wrong <= 5; wrong += 1) refused(await change(owner.browser, 'totp/setup', { password: NEW_PASSWORD }), 'Incorrect password');
    assert.equal((await change(owner.browser, 'password/set', { password: NEW_PASSWORD, current_password: PASSWORD })).status, 429);
    assert.equal((await signIn(store.browser(), owner)).status, 200);
  });

  test('wrong codes count towards the same five as at sign-in', async () => {
    const owner = await account('counted', { password: null, twoStep: true });
    for (let wrong = 1; wrong <= 5; wrong += 1) refused(await change(owner.browser, 'totp/disable', { code: 'WRONGONE' }), 'Invalid code');
    assert.equal((await change(owner.browser, 'totp/disable', { code: codeFor(owner) })).status, 429);
    const browser = store.browser();
    assert.equal((await enterCode(browser, await firstStep(signInWithGoogle, browser, owner), codeFor(owner))).status, 429);
  });
});

describe('Google sign-in, and deleting an account', { skip }, () => {
  const link = (browser, google, proof) => pickGoogle(browser, '/api/auth/google/link', google, proof);
  const unlink = (browser, body) => browser.call('DELETE', '/api/auth/google/link', { body });
  const remove = (browser, body) => browser.call('POST', '/api/auth/me/delete-account', { body });
  const linked = async ({ id }) => (await store.one('SELECT google_id FROM users WHERE id = $1', [id])).google_id;

  test('linking Google takes the password', async () => {
    const owner = await account('linking');
    const google = { id: 'other-address', email: 'other-address@example.test' };
    refused(await link(owner.browser, google), 'Enter your current password.');
    refused(await link(owner.browser, google, { password: NEW_PASSWORD }), 'Incorrect password');
    assert.equal(await linked(owner), null);
    assert.equal((await link(owner.browser, google, { password: PASSWORD })).status, 200);
    assert.equal((await signInWithGoogle(store.browser(), google)).body.user.id, owner.id);
  });

  test('the linked one stays until it is removed', async () => {
    const owner = await account('linked', { password: null });
    const { status, body } = await link(owner.browser, { id: 'second', email: 'second@example.test' });
    assert.deepEqual([status, body.error], [409, 'Another Google account is linked. Remove it first.']);
    assert.equal((await signInWithGoogle(store.browser(), owner)).body.user.id, owner.id);
    assert.equal((await link(owner.browser, owner)).status, 200, 'the same one again');
  });

  test('removing Google takes the password, so there has to be one', async () => {
    const owner = await account('unlinking', { password: null });
    assert.match((await unlink(owner.browser)).body.message, /^Set a password first/);
    assert.equal((await change(owner.browser, 'password/set', { password: PASSWORD })).status, 200);
    refused(await unlink(owner.browser), 'Enter your current password.');
    refused(await unlink(owner.browser, { password: NEW_PASSWORD }), 'Incorrect password');
    assert.equal(await linked(owner), `google-${owner.id}`);
    assert.equal((await unlink(owner.browser, { password: PASSWORD })).status, 200);
    assert.equal(await linked(owner), null);
  });

  test('deleting an account takes the password too', async () => {
    const owner = await account('deleting', { password: null });
    assert.match((await remove(owner.browser)).body.message, /^Set a password first/);
    assert.equal((await change(owner.browser, 'password/set', { password: PASSWORD })).status, 200);
    refused(await remove(owner.browser), 'Enter your current password.');
    refused(await remove(owner.browser, { password: NEW_PASSWORD }), 'Incorrect password');
    assert.equal((await signIn(store.browser(), owner)).status, 200, 'still there');
    assert.equal((await remove(owner.browser, { password: PASSWORD })).status, 200);
    assert.equal((await signIn(store.browser(), owner)).status, 401);
  });

  test('wrong passwords count towards the same five everywhere', async () => {
    const owner = await account('everywhere');
    const tries = [(body) => link(owner.browser, owner, body), (body) => unlink(owner.browser, body), (body) => remove(owner.browser, body)];
    for (const wrong of [...tries, ...tries].slice(0, 5)) refused(await wrong({ password: NEW_PASSWORD }), 'Incorrect password');
    for (const right of tries) assert.equal((await right({ password: PASSWORD })).status, 429);
  });
});

describe('Google, for an address that already has an account', { skip }, () => {
  const withGoogle = (google, password, browser = store.browser()) => pickGoogle(browser, '/api/auth/google', google, { password });
  const asksForPassword = ({ status, body }, email) => assert.deepEqual([status, body.requires_password, body.email, body.user], [409, true, email, undefined]);
  // An email with a link, and a new password through that.
  async function resetByEmail(owner) {
    await forgotPassword(owner);
    const { status, body } = await resetPassword(resetLinks(owner).at(-1));
    assert.equal(status, 200);
    return body;
  }

  test('takes the password, once', async () => {
    const owner = await account('first-google');
    const browser = store.browser();
    asksForPassword(await withGoogle(owner, undefined, browser), owner.email);
    refused(await withGoogle(owner, NEW_PASSWORD, browser), 'Incorrect password');
    assert.equal((await mine(browser)).status, 401, 'not signed in yet');
    assert.equal((await withGoogle(owner, PASSWORD, browser)).body.user?.id, owner.id);
    assert.equal((await mine(browser)).body.user?.id, owner.id);
    assert.equal((await withGoogle(owner)).body.user?.id, owner.id, 'Google is enough now');
  });

  test('and then the code, if two-step sign-in is on', async () => {
    const owner = await account('first-google-code', { twoStep: true });
    const browser = store.browser();
    const { body } = await withGoogle(owner, PASSWORD, browser);
    assert.deepEqual([body.requires_totp, body.user], [true, undefined]);
    assert.equal((await enterCode(browser, body.challenge_token, codeFor(owner))).body.user?.id, owner.id);
  });

  test('five wrong passwords make it wait', async () => {
    const owner = await account('first-google-guesses');
    for (let wrong = 1; wrong <= 5; wrong += 1) refused(await withGoogle(owner, NEW_PASSWORD), 'Incorrect password');
    assert.equal((await withGoogle(owner, PASSWORD, elsewhere())).status, 429, 'from whatever address');
  });

  test('finds the account however the address is written', async () => {
    const email = 'Written-Differently@Example.test';
    asksForPassword(await withGoogle({ ...(await account('written-differently')), email }), email);
  });

  test("doesn't take one from an account that has none yet", async () => { // the shop opened it for an order
    const email = 'opened-by-the-shop@example.test';
    const { id } = await store.one("INSERT INTO users (email, name) VALUES ($1, 'Name') RETURNING id", [email]);
    assert.equal((await withGoogle({ id, email })).body.user?.id, id);
  });

  test("doesn't take it after a reset email, which confirms the address too", async () => {
    const owner = await account('confirmed-by-reset');
    assert.equal((await resetByEmail(owner)).google_removed, false);
    assert.equal((await withGoogle(owner)).body.user?.id, owner.id);
  });

  test('linked to another Google account: that one stays, and the answer says what to do', async () => {
    const owner = await account('other-google');
    const other = { id: 'someone-else', email: 'someone-else@example.test' };
    assert.equal((await pickGoogle(owner.browser, '/api/auth/google/link', other, { password: PASSWORD })).status, 200);
    const { status, body } = await withGoogle(owner);
    assert.equal(status, 409);
    assert.match(body.message, /Use that one or your password, or reset your password\.$/);
    assert.equal((await withGoogle(other)).body.user?.id, owner.id);
  });

  test('a reset email removes what was linked before the address was confirmed, and only that', async () => {
    const owner = await account('reset-google');
    const other = { id: 'before-the-reset', email: 'before-the-reset@example.test' };
    const linkOther = async (password) => assert.equal((await pickGoogle(owner.browser, '/api/auth/google/link', other, { password })).status, 200);
    const linked = async () => (await store.one('SELECT google_id FROM users WHERE id = $1', [owner.id])).google_id;
    await linkOther(PASSWORD);
    assert.equal((await resetByEmail(owner)).google_removed, true);
    assert.equal(await linked(), null);
    await signIn(owner.browser, owner, NEW_PASSWORD);
    await linkOther(NEW_PASSWORD);
    assert.equal((await resetByEmail(owner)).google_removed, false);
    assert.equal(await linked(), 'google-before-the-reset');
  });
});

describe('an email address, however it is written', { skip }, () => {
  const signUp = (email) => store.call('POST', '/api/auth/register', { body: { email, password: PASSWORD, name: 'Name' } });
  const signedIn = async (owner, password) => (await signIn(store.browser(), owner, password)).body.user?.id;

  test('leads to an account opened with Google: with its password, by reset email and at sign-up', async () => {
    const owner = await account('Opened.With-Google', { password: null });
    const typed = { email: 'opened.with-google@Example.test' };
    assert.equal((await change(owner.browser, 'password/set', { password: PASSWORD })).status, 200);
    assert.equal(await signedIn(typed), owner.id);
    refused(await signUp(typed.email), 'Email already in use');
    await forgotPassword(typed);
    assert.equal((await resetPassword(resetLinks(owner)[0])).status, 200, 'sent to the address on the account');
    assert.equal(await signedIn(typed, NEW_PASSWORD), owner.id);
  });

  test('is kept in small letters, and otherwise as it was given', async () => {
    const opened = [await signUp('Signed.Up+Shop@Example.test'), await signInWithGoogle(store.browser(), { id: 'new-one', email: 'With.Google+Shop@Example.test' })];
    assert.deepEqual(opened.map(({ body }) => body.user?.email), ['signed.up+shop@example.test', 'with.google+shop@example.test']);
  });

  test('opens one account, also when it signs up twice at the same moment', async () => {
    const answers = await Promise.all(['Twice-At-Once@example.test', 'twice-at-once@example.test'].map(signUp));
    assert.deepEqual(answers.map(({ status, body }) => [status, body.error]).sort(), [[201, undefined], [400, 'Email already in use']]);
  });

  test('with two accounts from before: the exact spelling comes first, and a password opens its own', async () => {
    const one = await account('Two-Accounts');
    const other = await account('two-accounts', { password: null });
    assert.equal((await change(other.browser, 'password/set', { password: NEW_PASSWORD })).status, 200);
    assert.equal(await signedIn(one), one.id);
    assert.equal(await signedIn(one, NEW_PASSWORD), other.id);
    for (const owner of [one, other]) {
      await forgotPassword(owner);
      assert.equal(resetLinks(owner).length, 1);
    }
  });

  test('finds a customer in the admin search, with its dots or without', async () => {
    const { id } = await account('admin.search');
    for (const q of ['admin.search@example.test', 'AdminSearch@', 'a.dminsearch']) {
      const { body } = await store.admin('GET', `/search?q=${q}`);
      assert.deepEqual(body.results.map((found) => [found.type, found.id]), [['customer', id]], q);
    }
  });
});

describe('signing other devices out', { skip }, () => {
  // What a device gets when its sign-in runs out and it asks for a new one.
  const renewed = async (...browsers) => {
    const answers = [];
    for (const browser of browsers) answers.push((await browser.call('POST', '/api/auth/refresh')).status);
    return answers;
  };

  test('a new password does it, except where it was changed', async () => {
    const owner = await account('new-password-devices');
    const phone = store.browser(); // signed in at the same moment
    await signIn(phone, owner);
    assert.equal((await change(owner.browser, 'password/set', { password: NEW_PASSWORD, current_password: PASSWORD })).status, 200);
    assert.deepEqual(await renewed(owner.browser, phone), [200, 401]);
  });

  test('a password reset does it everywhere, and ends the other reset links', async () => {
    const owner = await account('reset-devices');
    for (let link = 1; link <= 2; link += 1) await forgotPassword(owner);
    const [token, other] = resetLinks(owner);
    assert.equal((await resetPassword(token)).status, 200);
    assert.deepEqual(await renewed(owner.browser), [401]);
    assert.equal((await resetPassword(other)).status, 400);
    assert.ok((await signIn(store.browser(), owner, NEW_PASSWORD)).body.user);
  });

  test('"Sign out everywhere else" does it, and codes that were used stay used', async () => {
    const owner = await account('everywhere-else', { twoStep: true });
    const phone = store.browser();
    const code = codeFor(owner);
    assert.equal(await signInWithCode(owner, code, phone), 200);
    assert.equal((await change(owner.browser, 'sessions/revoke-all-others')).status, 200);
    assert.deepEqual(await renewed(owner.browser, phone), [200, 401]);
    assert.equal(await signInWithCode(owner, code), 401);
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
    const code = await enterCode(store.browser(), token, codeFor(customer));
    assert.deepEqual([code.status, code.body.error], [401, 'Your sign-in timed out. Enter your email and password again.']);
    assert.equal((await store.call('GET', `/api/auth/unsubscribe/${token}`)).status, 400);
    const seen = await store.call('GET', '/api/auth/me', { token: store.adminToken, headers: { 'x-view-as-token': token } });
    assert.equal(seen.body.user.id, store.adminId);
  });
});

describe('what each of the others is for still works', { skip }, () => {
  test('a sign-in that has run out is renewed', async () => {
    const browser = store.browser();
    await enterCode(browser, await firstStep(signIn, browser, customer), codeFor(customer));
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
      const owner = await account(`one-step-${name.replace('the ', '')}`, { password: step === signIn ? PASSWORD : null });
      assert.equal((await step(browser, owner)).status, 200);
      assert.equal((await mine(browser)).body.user?.id, owner.id);
    });
  }

  test("a blocked account doesn't open, and one without a password says to use Google", async () => {
    const [blocked, onlyGoogle] = [await account('blocked'), await account('no-password', { password: null })];
    await store.db.query('UPDATE users SET is_blocked = true WHERE id = $1', [blocked.id]);
    assert.equal((await signIn(store.browser(), blocked)).status, 401);
    const { rows: logged } = await store.db.query('SELECT reason FROM login_events WHERE user_id = $1 AND NOT success', [blocked.id]);
    assert.deepEqual(logged, [{ reason: 'password_bad' }]);
    const { status, body } = await signIn(store.browser(), onlyGoogle);
    assert.equal(status, 400);
    assert.match(body.message, /^This account uses Google sign-in/);
  });

  test('an account with no role on record can sign in too', async () => {
    const { id, browser } = await account('no-role', { role: null });
    assert.equal((await mine(browser)).body.user?.id, id);
  });
});
