// test/order-access.test.js
//
// Who can open an order, follow it, get its receipt, pay for it or return it:
// the customer whose account it's in or, for a guest, the browser they ordered
// in. An admin can look at any. Everyone else gets the answer they'd get for an
// order that doesn't exist. Also here: guests coming back from Paystack,
// sign-ins that lapse, computers people share, and where an order's emails
// lead.

import { after, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';

import { skipReason } from './support/testdb.js';
import { openStore } from './support/store.js';
import { generateOrderNumber } from '../src/utils/helpers.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
before(async () => { if (!skip) store = await openStore(`urbanpulse_test_access_${process.pid}`); });
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => { if (!skip) await store.fresh(); });

const NOT_FOUND = { status: 404, body: { error: "We couldn't find that order." } };
const answer = ({ status, body }) => ({ status, body: Buffer.isBuffer(body) ? 'a PDF' : body });

const placeOrder = async (options) => store.placeOrder({ variantId: (await store.product()).variantId, ...options });
const signedIn = (user) => store.browser({ accessToken: user.token });
const open = (browser, order) => browser.call('GET', `/api/orders/${order.id}`);

// A new order, and its buyer: a customer signed in on another device, or a
// guest in the browser they ordered in.
const ORDERS = {
  "a customer's order": async (options) => {
    const user = await store.customer();
    return { order: await placeOrder({ user, ...options }), buyer: signedIn(user) };
  },
  "a guest's order": async (options) => {
    const buyer = store.browser();
    return { order: await placeOrder({ browser: buyer, ...options }), buyer };
  },
};

const admin = () => store.browser({ accessToken: store.adminToken });
const OTHERS = {
  'another customer': async () => signedIn(await store.customer()),
  'a guest with an order of their own': async () => (await ORDERS["a guest's order"]()).buyer,
  'someone signed out': async () => store.browser(),
};

const PASSWORD = 'a-test-password';
let signUps = 0;
// A customer who signs up on the site: their browser holds the real cookies.
async function signUp() {
  const browser = store.browser();
  const email = `signed-up-${++signUps}-${process.pid}@example.test`;
  const { status, body } = await browser.call('POST', '/api/auth/register', { body: { email, password: PASSWORD, name: 'Akosua Signed-Up' } });
  assert.equal(status, 201, JSON.stringify(body));
  return { browser, user: { id: body.user.id, email } };
}

// What there is to see of an order, once it's paid.
const PAGES = {
  'the order': { path: '', shows: (body, order) => assert.equal(body.order_number, order.order_number) },
  'its history': { path: '/history', shows: (body) => assert.ok(body.some((step) => step.status === 'paid')) },
  'its receipt': { path: '/receipt.pdf', shows: (body) => assert.equal(body.subarray(0, 5).toString(), '%PDF-') },
};

for (const [whose, place] of Object.entries(ORDERS)) {
  describe(`opening ${whose}`, { skip }, () => {
    // Placed once: looking at an order changes nothing.
    let placed;
    const paid = () => (placed ??= (async () => {
      const { order, buyer } = await place({ payment_method: 'paystack' });
      await store.pay(order);
      return { order, buyer };
    })());

    for (const [what, { path, shows }] of Object.entries(PAGES)) {
      for (const [who, whoever] of Object.entries({ 'the buyer': async () => (await paid()).buyer, 'an admin': admin })) {
        test(`${who} can see ${what}`, async () => {
          const { order } = await paid();
          const { status, body } = await (await whoever()).call('GET', `/api/orders/${order.id}${path}`);
          assert.equal(status, 200, JSON.stringify(body));
          shows(body, order);
        });
      }
      for (const [who, whoever] of Object.entries(OTHERS)) {
        test(`${who} is told ${what} wasn't found`, async () => {
          const { order } = await paid();
          assert.deepEqual(answer(await (await whoever()).call('GET', `/api/orders/${order.id}${path}`)), NOT_FOUND);
        });
      }
    }
  });

  describe(`paying for ${whose}`, { skip }, () => {
    const startPayment = (browser, order) => browser.call('POST', '/api/checkout/session', { body: { order_id: order.id } });

    test('the buyer is taken to its payment page', async () => {
      const { order, buyer } = await place({ payment_method: 'paystack' });
      const { status, body } = await startPayment(buyer, order);
      assert.equal(status, 200, JSON.stringify(body));
      assert.equal(body.reference, order.order_number);
    });

    // An admin sends the customer a payment link instead.
    for (const [who, whoever] of Object.entries({ ...OTHERS, 'an admin': admin })) {
      test(`${who} is told it wasn't found, and no payment is started`, async () => {
        const { order } = await place({ payment_method: 'paystack' });
        assert.deepEqual(answer(await startPayment(await whoever(), order)), NOT_FOUND);
        assert.deepEqual(store.paystack.links, []);
        assert.equal((await store.orderRow(order.id)).paystack_reference, null);
      });
    }
  });
}

describe('returning an order', { skip }, () => {
  async function delivered(whose) {
    const { order, buyer } = await ORDERS[whose]({ payment_method: 'paystack' });
    await store.pay(order);
    assert.equal((await store.admin('PUT', `/orders/${order.id}/status`, { status: 'delivered' })).status, 200);
    const [line] = await store.lines(order.id);
    const ask = (browser) => browser.call('POST', '/api/returns', {
      body: { order_id: order.id, resolution: 'refund', items: [{ order_item_id: line.id, quantity: 1, reason_code: 'damaged' }] },
    });
    return { order, buyer, ask };
  }
  const returns = async (order) => (await store.one('SELECT COUNT(*)::int AS n FROM returns WHERE order_id = $1', [order.id])).n;

  test('is for the customer whose account it is in, who can then follow it', async () => {
    const { order, buyer, ask } = await delivered("a customer's order");
    const expected = { 'another customer': 404, 'an admin': 404, 'a guest with an order of their own': 401, 'someone signed out': 401 };
    for (const [who, status] of Object.entries(expected)) {
      assert.equal((await ask(await (OTHERS[who] ?? admin)())).status, status, who);
    }
    assert.equal(await returns(order), 0);

    const { status, body } = await ask(buyer);
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal((await buyer.call('GET', `/api/returns/${body.id}`)).status, 200);
    for (const [who, refused] of Object.entries(expected)) {
      assert.equal((await (await (OTHERS[who] ?? admin)()).call('GET', `/api/returns/${body.id}`)).status, refused, who);
    }
  });

  test('needs an account, so a guest is asked to sign in', async () => {
    const { order, buyer, ask } = await delivered("a guest's order");
    assert.equal((await ask(buyer)).status, 401);
    assert.equal((await ask(await OTHERS['another customer']())).status, 404);
    assert.equal(await returns(order), 0);
  });
});

// Moves the clock on by `minutes` while `fn` runs.
async function later(minutes, fn) {
  mock.timers.enable({ apis: ['Date'], now: Date.now() + minutes * 60_000 });
  try {
    return await fn();
  } finally {
    mock.timers.reset();
  }
}
const DAY = 24 * 60;

describe('coming back from Paystack', { skip }, () => {
  // What the thank-you page asks for when it opens.
  async function thankYouPage(browser, order, reference) {
    await browser.call('GET', `/api/checkout/verify/${reference}`);
    const { status, body } = await open(browser, order);
    assert.equal((await browser.call('GET', `/api/orders/${order.id}/history`)).status, status);
    return status === 200 ? body.payment_status : status;
  }
  // A guest with the payment page open.
  async function payingGuest() {
    const browser = store.browser();
    const order = await placeOrder({ browser, payment_method: 'paystack' });
    const { body: { reference } } = await browser.call('POST', '/api/checkout/session', { body: { order_id: order.id } });
    return { browser, order, reference };
  }

  test('a guest sees their order, however long paying took', async () => {
    const { browser, order, reference } = await payingGuest();
    assert.equal(await thankYouPage(browser, order, reference), 'unpaid');
    await later(100, async () => {
      await store.payOnPaystack(order);
      assert.equal(await thankYouPage(browser, order, reference), 'paid');
    });
  });

  test('in another browser, they see it if they come back within half an hour of paying', async () => {
    const { order, reference } = await payingGuest();
    await store.payOnPaystack(order);
    const another = store.browser();
    await later(29, async () => assert.equal(await thankYouPage(another, order, reference), 'paid'));
    // Reloading the page later is fine, and so is getting the receipt.
    await later(DAY, async () => {
      assert.equal(await thankYouPage(another, order, reference), 'paid');
      assert.equal((await another.call('GET', `/api/orders/${order.id}/receipt.pdf`)).status, 200);
    });
    await later(31, async () => assert.equal(await thankYouPage(store.browser(), order, reference), 404));
  });

  test("in another browser, a payment that wasn't made, or not in full, doesn't show the order", async () => {
    const { order, reference } = await payingGuest();
    assert.equal(await thankYouPage(store.browser(), order, reference), 404);
    await store.payOnPaystack(order, { status: 'failed' });
    assert.equal(await thankYouPage(store.browser(), order, reference), 404);
    await store.payOnPaystack(order, { amount: 100 });
    assert.equal(await thankYouPage(store.browser(), order, reference), 404);
    await store.payOnPaystack(order, { paid_at: null });
    assert.equal(await thankYouPage(store.browser(), order, reference), 404);
  });

  // Paystack tells the store first, and the money is on its way back by then.
  for (const status of ['reversed', 'reversal pending']) {
    test(`in another browser, they see it too when their payment is ${status}`, async () => {
      const { order, reference } = await payingGuest();
      await store.admin('PUT', `/orders/${order.id}/status`, { status: 'cancelled' });
      await store.pay(order);
      store.paystack.charges.get(reference).status = status;
      assert.equal(await thankYouPage(store.browser(), order, reference), 'refunded');
    });
  }

  test('paying on the first of two payment pages, which older orders could have, still shows the order', async () => {
    const { order, reference } = await payingGuest();
    await store.db.query('UPDATE orders SET paystack_reference = $1 WHERE id = $2', [`${reference}-Rlz3k9q`, order.id]);
    await store.payOnPaystack(order, { reference });
    assert.equal(await thankYouPage(store.browser(), order, reference), 'paid');
  });

  test('a customer who paid from the link the store emailed sees the order without signing in', async () => {
    const user = await store.customer();
    const { variantId } = await store.product();
    const { body: { order } } = await store.admin('POST', '/orders/manual', {
      customer: { email: user.email }, items: [{ variant_id: variantId, quantity: 1 }], payment_method: 'paystack',
      shipping_address: { name: 'Yaw Boateng', line1: '7 High St', city: 'Kumasi', state: 'Ashanti', phone: '0245550000' },
    });
    const { reference } = await store.payOnPaystack(order);
    assert.equal(await thankYouPage(store.browser(), order, reference), 'paid');
  });
});

describe('a sign-in that lapses', { skip }, () => {
  test('still opens the customer\'s own orders, however long they were away', async () => {
    const { browser, user } = await signUp();
    const order = await placeOrder({ user, browser });
    assert.equal(order.user_id, user.id);

    // A browser drops the access cookie after 15 minutes.
    delete browser.jar.accessToken;
    await later(100, async () => assert.equal((await open(browser, order)).status, 200));

    // Also once the thank-you page is long past.
    const elsewhere = await placeOrder();
    delete browser.jar.accessToken;
    await later(DAY, async () => {
      assert.equal((await open(browser, order)).status, 200);
      assert.deepEqual(answer(await open(browser, elsewhere)), NOT_FOUND);
    });
  });

  test('and has ended is asked for again, whichever order they want to see', async () => {
    const { browser, user } = await signUp();
    const order = await placeOrder({ user, browser });
    const elsewhere = await placeOrder();
    delete browser.jar.accessToken;
    await store.db.query('DELETE FROM refresh_tokens WHERE user_id = $1', [user.id]);
    await later(DAY, async () => {
      for (const asked of [order, elsewhere, { id: 99999999 }]) {
        assert.deepEqual(answer(await open(browser, asked)), { status: 401, body: { error: 'Please sign in' } });
      }
    });
  });
});

describe('a computer people share', { skip }, () => {
  const leaving = {
    'signs out': (browser) => browser.call('POST', '/api/auth/logout'),
    'deletes their account': (browser) => browser.call('POST', '/api/auth/me/delete-account', { body: { password: PASSWORD } }),
  };
  for (const [how, leave] of Object.entries(leaving)) {
    test(`forgets the orders placed on it when someone ${how}`, async () => {
      const { browser, user } = await signUp();
      const orders = [await placeOrder({ user, browser })];
      // One placed as a guest, on the same computer.
      const { accessToken, refreshToken } = browser.jar;
      delete browser.jar.accessToken;
      delete browser.jar.refreshToken;
      orders.push(await placeOrder({ browser }));
      Object.assign(browser.jar, { accessToken, refreshToken });
      for (const order of orders) assert.equal((await open(browser, order)).status, 200);

      const { status, body } = await leave(browser);
      assert.equal(status, 200, JSON.stringify(body));
      assert.deepEqual(browser.jar, {});
      for (const order of orders) assert.deepEqual(answer(await open(browser, order)), NOT_FOUND);
    });
  }

  test("doesn't show an order from one account to another", async () => {
    const user = await store.customer();
    const browser = signedIn(user);
    const order = await placeOrder({ user, browser });
    browser.jar.accessToken = (await store.customer()).token;
    assert.deepEqual(answer(await open(browser, order)), NOT_FOUND);
  });
});

describe('what a browser remembers', { skip }, () => {
  test("a guest's order for 30 days, whatever else is ordered meanwhile", async () => {
    const browser = store.browser();
    const first = await placeOrder({ browser });
    const second = await later(20 * DAY, () => placeOrder({ browser }));
    await later(29 * DAY, async () => {
      for (const order of [first, second]) assert.equal((await open(browser, order)).status, 200);
    });
    await later(31 * DAY, async () => {
      assert.deepEqual(answer(await open(browser, first)), NOT_FOUND);
      assert.equal((await open(browser, second)).status, 200);
    });
  });

  test('an order in an account for 2 hours: after that, its customer signs in', async () => {
    const user = await store.customer();
    const browser = store.browser();
    const order = await placeOrder({ user, browser });
    await later(119, async () => assert.equal((await open(browser, order)).status, 200));
    await later(121, async () => assert.deepEqual(answer(await open(browser, order)), NOT_FOUND));
  });

  test('the last 20 orders, so the list never outgrows a cookie', async () => {
    const browser = store.browser();
    const { variantId } = await store.product({ stock: 21 });
    const orders = [];
    for (let i = 0; i < 21; i++) orders.push(await store.placeOrder({ variantId, qty: 1, browser }));
    assert.deepEqual(answer(await open(browser, orders[0])), NOT_FOUND);
    for (const order of [orders[1], orders[20]]) assert.equal((await open(browser, order)).status, 200);
    assert.ok(Object.values(browser.jar).join('').length < 2000);
  });

  test("in a cookie the page's scripts can't read, which opens orders and nothing else", async () => {
    const browser = store.browser();
    const order = await placeOrder({ browser });
    const [[name, value], ...others] = Object.entries(browser.jar);
    assert.deepEqual(others, []);
    assert.match(browser.received[0], /; HttpOnly/);
    assert.equal((await store.browser({ accessToken: value }).call('GET', '/api/orders/user/me')).status, 401);
    assert.deepEqual(answer(await open(store.browser({ [name]: store.adminToken }), order)), NOT_FOUND);
  });
});

describe('an order that does not exist', { skip }, () => {
  test('gets the same answer whatever is asked for', async () => {
    const customer = signedIn(await store.customer());
    for (const browser of [customer, store.browser(), admin()]) {
      for (const id of ['99999999', '99999999999', '0', '-1', '1.5', 'latest']) {
        for (const { path } of Object.values(PAGES)) {
          assert.deepEqual(answer(await browser.call('GET', `/api/orders/${id}${path}`)), NOT_FOUND, `${id}${path}`);
        }
      }
    }
  });
});

test('an order number is the date and five characters from the secure random source', (t) => {
  t.mock.method(Math, 'random', () => 0);
  const numbers = Array.from({ length: 50 }, generateOrderNumber);
  for (const number of numbers) assert.match(number, /^UP-\d{8}-[0-9A-Z]{5}$/);
  assert.equal(new Set(numbers).size, 50);
});

describe("the link in an order's emails", { skip }, () => {
  // Paid, being prepared, shipped, delivered: each email has the link twice,
  // on its button and in its plain text.
  async function links(order) {
    await store.pay(order);
    for (const status of ['processing', 'shipped', 'delivered']) {
      assert.equal((await store.admin('PUT', `/orders/${order.id}/status`, { status })).status, 200);
    }
    const found = store.mail.to(order.email).map(({ subject, body }) => ({
      subject, urls: body.match(/https?:[^\s"<>]*\/(?:account\/orders|track)[^\s"<>]*/g) ?? [],
    }));
    assert.equal(found.length, 4);
    for (const { subject, urls } of found) assert.equal(urls.length, 2, subject);
    return [...new Set(found.flatMap((mail) => mail.urls))];
  }

  test("opens it in its customer's account", async () => {
    const { order } = await ORDERS["a customer's order"]({ payment_method: 'paystack' });
    assert.deepEqual(await links(order), [`${process.env.FRONTEND_URL}/account/orders/${order.id}`]);
  });

  test('takes a guest, who has no account, to tracking with its number filled in', async () => {
    const { order } = await ORDERS["a guest's order"]({ payment_method: 'paystack' });
    // Its number and nothing else: an address or phone number in a link ends
    // up in browser histories and logs.
    assert.deepEqual(await links(order), [`${process.env.FRONTEND_URL}/track?order=${order.order_number}`]);
  });
});

describe('order tracking', { skip }, () => {
  test('still needs only the order number and the email or phone it was placed with', async () => {
    const { order } = await ORDERS["a guest's order"]();
    const track = (contact) => store.browser().call('POST', '/api/orders/track', { body: { order_number: order.order_number, contact } });
    for (const contact of [order.email, order.phone]) {
      const { status, body } = await track(contact);
      assert.equal(status, 200, JSON.stringify(body));
      assert.equal(body.status, 'awaiting_confirmation');
    }
    assert.equal((await track('someone-else@example.test')).status, 404);
  });
});
