// test/emails-after-answering.test.js
//
// Emails nobody is kept waiting for: the request is answered first, and the
// email goes out behind it. Vercel pauses the app once it has answered, unless
// the app asks it to wait (emailInBackground in src/utils/email.js). So here
// the mail server holds each email until the answer has come, and what counts
// is what it had accepted by the time Vercel would pause (support/vercel.js).

import { after, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import timers from 'node:timers/promises';
import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import { generateSecret, generateSync } from 'otplib';

import { skipReason } from './support/testdb.js';
import { openStore } from './support/store.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
let logger;
let lookAgain;
before(async () => {
  if (skip) return;
  store = await openStore(`urbanpulse_test_emails_${process.pid}`);
  ({ logger } = await import('../src/utils/logger.js'));
  ({ lookAgain } = await import('../src/middleware/releaseOverdue.js'));
  // Google vouches for whoever the token says, which here is plain JSON.
  mock.method(OAuth2Client.prototype, 'verifyIdToken', async ({ idToken }) => (
    { getPayload: () => ({ email_verified: true, name: 'Ama Mensah', ...JSON.parse(idToken) }) }
  ));
});
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => { if (!skip) await store.fresh(); });

// ── Fixtures ─────────────────────────────────────────────────────────
const PASSWORD = 'long enough to use';
const LAPTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0.0.0 Safari/537.36';
const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Version/26.0 Safari/604.1';

const auth = (path, body, device = LAPTOP) => store.call('POST', `/api/auth${path}`, { headers: { 'user-agent': device }, body });
const signIn = ({ email }, device) => auth('/login', { email, password: PASSWORD }, device);
const signInWithGoogle = (profile, device) => auth('/google', { id_token: JSON.stringify(profile) }, device);

// Lets them sign in with the password, hashed lightly so it's quick to check.
async function withPassword(user) {
  await store.db.query('UPDATE users SET password_hash = $1 WHERE id = $2', [bcrypt.hashSync(PASSWORD, 4), user.id]);
  return user;
}
const member = async () => withPassword(await store.customer());

// An order paid through Paystack that has arrived, so it can be sent back.
async function purchase() {
  const user = await store.customer();
  const { variantId } = await store.product();
  const order = await store.paidOrder({ variantId, user });
  await store.db.query("UPDATE orders SET status = 'delivered', paystack_reference = order_number WHERE id = $1", [order.id]);
  return { user, order };
}
async function askToReturn({ user, order }) {
  const [line] = await store.lines(order.id);
  return store.call('POST', '/api/returns', {
    token: user.token,
    body: { order_id: order.id, resolution: 'refund', items: [{ order_item_id: line.id, quantity: 1 }] },
  });
}
async function returnThatIs(status) {
  const bought = await purchase();
  const { body: { id } } = await askToReturn(bought);
  await store.db.query('UPDATE returns SET status = $1 WHERE id = $2', [status, id]);
  await store.paused();
  return { ...bought, id };
}

// ── The emails ───────────────────────────────────────────────────────
// For each: the request it follows, who gets it, what has to be saved before
// it's sent, and what's logged if it can't be.
const EMAILS = {
  'an order is refunded': async () => {
    const { user, order } = await purchase();
    return {
      send: () => store.admin('POST', `/orders/${order.id}/refund`),
      to: [user.email],
      subject: /^Refund processed/,
      saved: async () => (await store.orderRow(order.id)).status === 'refunded',
      failure: ['Refund email failed'],
    };
  },
  'a return is requested, for the shop to know': async () => {
    const bought = await purchase();
    return {
      send: () => askToReturn(bought),
      to: ['shop@example.test'],
      subject: /New_return_request/,
      saved: () => store.one('SELECT id FROM returns WHERE order_id = $1', [bought.order.id]),
      failure: ['Return-requested admin notification email failed'],
    };
  },
  'a return is approved': async () => {
    const { user, id } = await returnThatIs('requested');
    return {
      send: () => store.admin('POST', `/returns/${id}/approve`),
      to: [user.email],
      subject: /approved/,
      saved: () => store.one("SELECT id FROM returns WHERE id = $1 AND status = 'approved'", [id]),
      failure: ['Return-approved email failed'],
    };
  },
  'a return is refunded': async () => {
    const { user, id } = await returnThatIs('received');
    return {
      send: () => store.admin('POST', `/returns/${id}/refund`, { refund_amount_ghs: 50, restock: true }),
      to: [user.email],
      subject: /Your_refund_of/,
      saved: () => store.one('SELECT id FROM return_items WHERE return_id = $1 AND restocked', [id]),
      failure: ['Return-refunded email failed'],
    };
  },
  'someone signs in from a new device': async () => {
    const user = await member();
    return {
      send: () => signIn(user),
      to: [user.email],
      subject: /^New sign-in/,
      saved: () => store.one('SELECT id FROM user_sessions WHERE user_id = $1', [user.id]),
      failure: ['New-device alert email failed'],
    };
  },
  'Google sign-in is added to an account': async () => {
    const user = await store.customer();
    return {
      send: () => signInWithGoogle({ sub: `google-${user.id}`, email: user.email }),
      to: [user.email], // once, though the device is new as well
      subject: /^New sign-in/,
      saved: () => store.one('SELECT id FROM users WHERE id = $1 AND google_id IS NOT NULL', [user.id]),
      failure: ['Google-link alert email failed'],
    };
  },
  'an account is deleted': async () => {
    const user = await member();
    return {
      send: () => store.call('POST', '/api/auth/me/delete-account', { token: user.token, body: { password: PASSWORD } }),
      to: [user.email],
      subject: /account has been deleted$/,
      saved: () => store.one("SELECT id FROM users WHERE id = $1 AND name = 'Deleted User'", [user.id]),
      failure: ['Account-deleted email failed'],
    };
  },
  "a friend's first order is paid, for both of them": async () => {
    const [referrer, friend] = [await store.customer(), await store.customer()];
    await store.db.query(
      "INSERT INTO referrals (referrer_user_id, referred_user_id, referred_email, status) VALUES ($1, $2, $3, 'pending')",
      [referrer.id, friend.id, friend.email],
    );
    const { variantId } = await store.product();
    const order = await store.placeOrder({ variantId, user: friend, payment_method: 'paystack' });
    return {
      send: async () => { await store.pay(order); return { status: 200 }; },
      to: [referrer.email, friend.email],
      subject: /You_both_earned/,
      saved: () => store.one("SELECT id FROM referrals WHERE referred_user_id = $1 AND status = 'rewarded'", [friend.id]),
      failure: ['Referral reward email to referrer failed', 'Referral reward email to referred failed'],
    };
  },
};

// Makes the request while the mail server holds every email with this subject.
// They're let through once it's answered, or after 3 seconds if it's waiting
// for them. Returns who had been sent one by the time Vercel would pause.
async function answeredFirst({ send, subject, saved }) {
  let letThrough;
  const answered = new Promise((resolve) => { letThrough = resolve; });
  let waited = false;
  const giveUp = setTimeout(() => { waited = true; letThrough(); }, 3000);
  store.mail.reset();
  store.mail.onMessage = async (message) => {
    if (!subject.test(message.subject)) return;
    message.saved = Boolean(await saved());
    await answered;
  };

  const { status, body } = await send();
  clearTimeout(giveUp);
  letThrough();
  await store.paused();
  const sent = store.mail.accepted.filter((m) => subject.test(m.subject));

  assert.ok(status < 300, JSON.stringify(body));
  assert.ok(!waited, 'the answer waited for the email');
  assert.ok(sent.every((m) => m.saved), 'an email went out before its change was saved');
  return sent.map((m) => m.to).sort();
}

describe('the request is answered first, and the email still goes out, when', { skip }, () => {
  for (const [name, prepare] of Object.entries(EMAILS)) {
    test(name, async () => {
      const email = await prepare();
      assert.deepEqual(await answeredFirst(email), email.to.sort());
    });
  }

  // Someone else's request finds the payment, and waits 10 seconds at most for
  // the confirmation to go. Here that limit comes at once.
  test('an order turns out to have been paid hours ago', async (t) => {
    const user = await store.customer();
    const { variantId } = await store.product();
    const order = await store.placeOrder({ variantId, user, payment_method: 'paystack' });
    await store.db.query('UPDATE orders SET paystack_reference = order_number WHERE id = $1', [order.id]);
    await store.makeOverdue(order.id);
    const charge = { reference: order.order_number, status: 'success', currency: 'GHS', amount: Math.round(Number(order.total) * 100), metadata: { order_id: order.id } };
    const { fetch } = globalThis;
    t.mock.method(globalThis, 'fetch', async (url, options) => (
      String(url).includes('/transaction/verify/') ? Response.json({ status: true, data: charge }) : fetch(url, options)
    ));
    const { setTimeout: sleep } = timers;
    timers.setTimeout = (ms, ...rest) => sleep(ms === 10_000 ? 0 : ms, ...rest);
    syncBuiltinESMExports(); // so releaseOverdue.js, which imported it already, gets this one
    t.after(() => { timers.setTimeout = sleep; syncBuiltinESMExports(); });

    const shopper = await store.customer();
    lookAgain();
    assert.deepEqual(await answeredFirst({
      send: () => store.call('GET', '/api/orders/user/me', { token: shopper.token }),
      subject: /^Your UrbanPulse order/,
      saved: async () => (await store.orderRow(order.id)).payment_status === 'paid',
    }), [user.email]);
  });
});

describe('an email the mail server turns away is logged, and the answer is the same, when', { skip }, () => {
  for (const [name, prepare] of Object.entries(EMAILS)) {
    test(name, async (t) => {
      const { send, failure } = await prepare();
      const logged = t.mock.method(logger, 'error', () => {});
      store.mail.refuse = true;
      const { status, body } = await send();
      await store.paused();
      assert.ok(status < 300, JSON.stringify(body));
      const messages = logged.mock.calls.map((c) => c.arguments[0]);
      assert.deepEqual(messages.filter((m) => failure.includes(m)).sort(), failure.sort());
    });
  }
});

// ── Which sign-ins get an email ──────────────────────────────────────
test('the refund email says how much was sent back now, not the whole total', { skip }, async () => {
  const { user, order } = await purchase();
  const part = await store.admin('POST', `/orders/${order.id}/manual-refund`, { amount_ghs: 50, method: 'paystack', reason: 'A seam came loose' });
  assert.equal(part.status, 200, JSON.stringify(part.body));
  await store.admin('POST', `/orders/${order.id}/refund`);
  await store.paused();
  const [message] = store.mail.to(user.email).filter((m) => /^Refund processed/.test(m.subject));
  const amounts = message.body.match(/GH₵ ?[\d,.]*\d/g).map((text) => Number(text.replace(/[^\d.]/g, '')));
  assert.ok(amounts.length > 0);
  assert.deepEqual([...new Set(amounts)], [Number(order.total) - 50]);
});

describe('the email about a new sign-in', { skip }, () => {
  // How many this customer has been sent by the time Vercel would pause.
  async function alerts({ email }) {
    await store.paused();
    return store.mail.accepted.filter((m) => m.to === email && /^New sign-in/.test(m.subject)).length;
  }
  // Every sign-in is on record once, with how it was made.
  const recorded = async ({ id }) => (await store.db.query('SELECT reason FROM login_events WHERE user_id = $1 AND success ORDER BY id', [id])).rows.map((r) => r.reason);

  test('is for a kind of device the account was not used on before', async () => {
    const { body } = await auth('/register', { email: 'ama@example.test', name: 'Ama Mensah', password: PASSWORD });
    const user = await withPassword(body.user);
    await signIn(user);
    assert.equal(await alerts(user), 0, 'signed up on this one');
    await signIn(user, PHONE);
    assert.equal(await alerts(user), 1);
    await signIn(user, PHONE);
    assert.equal(await alerts(user), 1, 'not new any more');
    assert.deepEqual(await recorded(user), ['password_ok', 'password_ok', 'password_ok', 'password_ok']);
  });

  test('is not for the same device with an updated browser, or on another address', async () => {
    const user = await member();
    await signIn(user);
    assert.equal(await alerts(user), 1);
    await store.db.query("UPDATE login_events SET ip_address = '192.0.2.44' WHERE user_id = $1", [user.id]);
    await signIn(user, LAPTOP.replace('Chrome/140', 'Chrome/141'));
    assert.equal(await alerts(user), 1);
  });

  test('is for a device that has not been used for 90 days', async () => {
    const user = await member();
    await signIn(user);
    await store.db.query("UPDATE login_events SET created_at = NOW() - INTERVAL '91 days' WHERE user_id = $1", [user.id]);
    await signIn(user);
    assert.equal(await alerts(user), 2);
  });

  const ANDROID = 'Mozilla/5.0 (Linux; Android 14; SM-A155F) AppleWebKit/537.36 (KHTML, like Gecko)';
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
  for (const [device, ua] of Object.entries({
    'Chrome on Android': `${ANDROID} Chrome/140.0.0.0 Mobile Safari/537.36`,
    'Samsung Internet on Android': `${ANDROID} SamsungBrowser/28.0 Chrome/130.0.0.0 Mobile Safari/537.36`,
    'Opera on Android': 'Opera/9.80 (Android; Opera Mini/36.2.2254/119.132; U; en) Presto/2.12.423 Version/12.16',
    'Safari on iPhone': `${IPHONE} Version/26.0 Mobile/15E148 Safari/604.1`,
    'Chrome on iPhone': `${IPHONE} CriOS/140.0.0.0 Mobile/15E148 Safari/604.1`,
    'Edge on Windows': `${LAPTOP} Edg/140.0.0.0`,
    'Firefox on Linux': 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
    'Browser on device': 'something else',
  })) {
    test(`names the device: ${device}`, async () => {
      const user = await member();
      await signIn(user, ua);
      await store.paused();
      const [message] = store.mail.to(user.email);
      assert.match(message.body, new RegExp(`^Device: ${device}$`, 'm'));
    });
  }

  test('waits for the code when two-step sign-in is on', async () => {
    const user = await member();
    const secret = generateSecret();
    await store.db.query('UPDATE users SET totp_enabled = true, totp_secret = $1 WHERE id = $2', [secret, user.id]);
    const { body } = await signIn(user);
    assert.equal(body.requires_totp, true);
    assert.equal(await alerts(user), 0);
    const { status } = await auth('/login/verify-totp', { challenge_token: body.challenge_token, code: generateSync({ secret }) });
    assert.equal(status, 200);
    assert.equal(await alerts(user), 1);
    assert.deepEqual(await recorded(user), ['totp_ok']);
  });

  test('is not for opening an account with Google, only for the next device', async () => {
    const profile = { sub: 'google-ama', email: 'ama.google@example.test' };
    const { body: { user } } = await signInWithGoogle(profile);
    await signInWithGoogle(profile);
    assert.equal(await alerts(user), 0);
    await signInWithGoogle(profile, PHONE);
    assert.equal(await alerts(user), 1);
    assert.deepEqual(await recorded(user), ['google_ok', 'google_ok', 'google_ok']);
  });

  test('goes out just the same where nothing pauses the app', { timeout: 5000 }, async (t) => {
    const vercel = Symbol.for('@vercel/request-context');
    const context = globalThis[vercel];
    delete globalThis[vercel];
    t.after(() => { globalThis[vercel] = context; });
    const user = await member();
    const arrived = new Promise((resolve) => { store.mail.onMessage = resolve; });
    assert.equal((await signIn(user)).status, 200);
    assert.equal((await arrived).to, user.email);
  });
});
