// test/order-again.test.js
//
// A customer who hasn't paid yet and orders again: the payment page didn't
// open, or they came back from it to change something. The new order takes the
// place of the last one, and what that one held goes to it. Also what happens
// to a second payment, and their bag, which stays as it is until they've paid.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import pg from 'pg';

import { skipReason } from './support/testdb.js';
import { address, openStore } from './support/store.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
before(async () => { if (!skip) store = await openStore(`urbanpulse_test_again_${process.pid}`); });
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => { if (!skip) await store.fresh(); });

// Somebody in a browser of their own, a guest or signed in as `user`, with one
// of each of these in their bag.
let shoppers = 0;
async function shopper(things, user) {
  shoppers += 1;
  const session = `again-${shoppers}-${process.pid}`;
  const browser = store.browser();
  const call = (method, path, body) => browser.call(method, path, { token: user?.token, headers: user ? {} : { 'x-session-id': session }, body });
  const { id: cartId } = await store.one('INSERT INTO carts (session_id, user_id) VALUES ($1, $2) RETURNING id', [user ? null : session, user?.id ?? null]);
  const add = (...more) => store.db.query('INSERT INTO cart_items (cart_id, variant_id) SELECT $1, unnest($2::int[])', [cartId, more.map((thing) => thing.variantId)]);
  await add(...things);
  const tryToOrder = (body) => call('POST', '/api/orders', { email: `again${shoppers}@example.test`, payment_method: 'paystack', shipping_address: address, ...body });
  return {
    call, add, tryToOrder,
    async order(body) {
      const res = await tryToOrder(body);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body;
    },
    async openPaymentPage(order) {
      const res = await call('POST', '/api/checkout/session', { order_id: order.id });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.reference;
    },
    bag: async () => (await call('GET', '/api/cart')).body.items.map((item) => item.variant_id),
    remove: ({ variantId }) => store.db.query('DELETE FROM cart_items WHERE cart_id = $1 AND variant_id = $2', [cartId, variantId]),
  };
}
const standing = async ({ id }) => {
  const { status, payment_status: payment } = await store.orderRow(id);
  return [status, payment];
};
const ordersPlaced = async () => (await store.one('SELECT count(*)::int AS n FROM orders')).n;

const WHO = { 'a guest': async () => undefined, 'a customer': () => store.customer() };

describe('ordering again before paying', { skip }, () => {
  for (const [who, user] of Object.entries(WHO)) {
    for (const [when, before] of Object.entries({
      "the payment page didn't open": async () => {},
      'they came back from the payment page': (buyer, order) => buyer.openPaymentPage(order),
    })) {
      test(`${who} gets the order as it is now, when ${when}`, async () => {
        const [tee, hoodie, cap] = [await store.product(), await store.product(), await store.product()];
        const buyer = await shopper([tee, hoodie], await user());
        const first = await buyer.order();
        await before(buyer, first);

        await buyer.remove(hoodie);
        await buyer.add(cap);
        const there = { ...address, line1: '3 Palm Street', phone: '0201112222' };
        const second = await buyer.order({ payment_method: 'cod', shipping_address: there, replaces: first.id });

        assert.deepEqual([second.payment_method, second.status, second.shipping_address], ['cod', 'awaiting_confirmation', there]);
        assert.deepEqual(await standing(first), ['cancelled', 'unpaid']);
        assert.deepEqual(await store.history(first.id), [{ status: 'cancelled', note: `Replaced by order ${second.order_number}` }]);
        const left = await Promise.all([tee, hoodie, cap].map((thing) => store.stockOf(thing.variantId)));
        assert.deepEqual(left, [9, 10, 9]);
      });
    }
  }

  test('as often as they like, with one order at a time', async () => {
    const tee = await store.product({ stock: 1 });
    const buyer = await shopper([tee]);
    let last;
    for (let i = 0; i < 4; i += 1) {
      const next = await buyer.order({ replaces: last?.id });
      await buyer.openPaymentPage(next);
      if (last) assert.deepEqual(await standing(last), ['cancelled', 'unpaid']);
      last = next;
    }
    assert.deepEqual([await standing(last), await store.stockOf(tee.variantId)], [['pending', 'unpaid'], 0]);
    await store.pay(last);
    assert.deepEqual(await standing(last), ['processing', 'paid']);
  });

  test('gives the new order the last one left, the credit, the points and the code that works once', async () => {
    const user = await store.customer({ credit: 40, points: 300 });
    const code = await store.coupon();
    await store.db.query('UPDATE coupons SET usage_limit = 1 WHERE code = $1', [code]);
    const [tee, drop] = [await store.product({ stock: 1 }), await store.product({ preorder: { limit: 1 } })];
    const buyer = await shopper([tee, drop], user);
    const everything = { coupon_code: code, apply_store_credit_ghs: 40, apply_loyalty_points: 300 };
    const first = await buyer.order(everything);
    const taken = { credit: 0, points: 0, couponUses: 1 };
    assert.deepEqual(await store.balances(user, code), taken);

    const second = await buyer.order({ ...everything, replaces: first.id });
    assert.equal(second.total, first.total);
    assert.deepEqual(await store.balances(user, code), taken);
    assert.deepEqual([await store.stockOf(tee.variantId), await store.preorders(drop.productId)], [0, 1]);

    // Without them this time, so they're the customer's again.
    await buyer.order({ payment_method: 'cod', replaces: second.id });
    assert.deepEqual(await store.balances(user, code), { credit: 40, points: 300, couponUses: 0 });
  });

  test("keeps the last one if the new one can't be placed", async () => {
    const [tee, gone] = [await store.product({ stock: 1 }), await store.product({ stock: 0 })];
    const buyer = await shopper([tee]);
    const first = await buyer.order();
    await buyer.add(gone);
    const { status, body } = await buyer.tryToOrder({ replaces: first.id });
    assert.deepEqual([status, body.error], [400, `Out of stock: ${gone.name}`]);
    assert.deepEqual([await standing(first), await store.stockOf(tee.variantId)], [['pending', 'unpaid'], 0]);
    assert.deepEqual(await store.history(first.id), []);
  });

  test("a code that's in the last order can still be used, by them only", async () => {
    const code = await store.coupon();
    await store.db.query('UPDATE coupons SET usage_limit = 1 WHERE code = $1', [code]);
    const buyer = await shopper([await store.product()]);
    const first = await buyer.order({ coupon_code: code });
    const check = async (who, replaces) => {
      const { status, body } = await who.call('POST', '/api/orders/preview', { coupon_code: code, subtotal: 200, replaces });
      return status === 200 ? body.discount : body.error;
    };
    assert.equal(await check(buyer, first.id), 20);
    assert.equal(await check(buyer), 'Coupon usage limit reached');
    assert.equal(await check(await shopper([]), first.id), 'Coupon usage limit reached');
    // Nor once that order is paid: the code has been used then.
    await store.pay(first);
    assert.equal(await check(buyer, first.id), 'Coupon usage limit reached');
  });

  test("an order that isn't theirs is left alone", async () => {
    const tee = await store.product({ stock: 100 });
    const theirs = await Promise.all(Object.values(WHO).map(async (user) => (await shopper([tee], await user())).order()));
    const others = [await shopper([tee]), await shopper([tee], await store.customer()), await shopper([tee], { id: store.adminId, token: store.adminToken })];
    for (const { id } of theirs) {
      for (const other of others) {
        await other.order({ replaces: id });
        assert.deepEqual(await standing({ id }), ['pending', 'unpaid']);
      }
    }
    for (const replaces of [0, -1, 999_999_999, 'x', {}, [theirs[0].id], true]) await others[0].order({ replaces });
    assert.equal(await store.stockOf(tee.variantId), 100 - 2 - 6 - 7);
  });

  for (const [what, change] of Object.entries({
    'ran out of time': async (order) => { await store.makeOverdue(order.id); await store.runExpiry(); },
    'was paid': (order) => store.pay(order),
    'was taken on by the shop': (order) => store.admin('PUT', `/orders/${order.id}/status`, { status: 'processing' }),
  })) {
    test(`an order that ${what} is left as it is`, async () => {
      const [tee, cap] = [await store.product(), await store.product()];
      const buyer = await shopper([tee]);
      const first = await buyer.order();
      await buyer.openPaymentPage(first);
      await change(first);
      const [before, history] = [await standing(first), await store.history(first.id)];
      await buyer.remove(tee);
      await buyer.add(cap);
      await buyer.order({ replaces: first.id });
      assert.deepEqual([await standing(first), await store.history(first.id)], [before, history]);
      assert.equal(await store.stockOf(cap.variantId), 9);
    });
  }
});

describe('ordering again when the last payment', { skip }, () => {
  async function leftThePaymentPage() {
    const tee = await store.product();
    const buyer = await shopper([tee]);
    const first = await buyer.order();
    await buyer.openPaymentPage(first);
    return { buyer, first, tee, inStock: () => store.stockOf(tee.variantId) };
  }

  test("went through: they're told, and nothing else is ordered", async () => {
    const { buyer, first, inStock } = await leftThePaymentPage();
    await store.payOnPaystack(first);
    const orders = await ordersPlaced();
    const { status, body } = await buyer.tryToOrder({ payment_method: 'cod', replaces: first.id });
    assert.deepEqual([status, body.details], [409, { paid: first.id }]);
    assert.match(body.error, new RegExp(`went through.*${first.order_number}`));
    assert.deepEqual([await standing(first), await ordersPlaced(), await inStock(), await buyer.bag()], [['processing', 'paid'], orders, 9, []]);
  });

  test('goes through while they order: the same', { timeout: 30_000 }, async () => {
    const { buyer, first, inStock } = await leftThePaymentPage();
    // The payment is being confirmed: that holds the order when they press.
    const payment = new pg.Client(process.env.DATABASE_URL);
    await payment.connect();
    await payment.query('BEGIN');
    await payment.query("UPDATE orders SET payment_status = 'paid', status = 'processing' WHERE id = $1", [first.id]);
    const again = buyer.tryToOrder({ replaces: first.id });
    const waiting = () => store.one("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    while (!await waiting()) await wait(20);
    await payment.query('COMMIT');
    await payment.end();
    const { status, body } = await again;
    assert.deepEqual([status, body.details, await inStock()], [409, { paid: first.id }, 9]);
  });

  for (const state of ['ongoing', 'pending', 'processing', 'queued']) {
    test(`is ${state}: they're told, and can go on`, async () => {
      const { buyer, first, tee, inStock } = await leftThePaymentPage();
      await store.payOnPaystack(first, { status: state });
      const orders = await ordersPlaced();
      const { status, body } = await buyer.tryToOrder({ payment_method: 'cod', replaces: first.id });
      assert.deepEqual([status, body.details], [409, { paying: first.id }]);
      assert.match(body.error, /may still be going through/);
      assert.deepEqual([await standing(first), await ordersPlaced(), await buyer.bag()], [['pending', 'unpaid'], orders, [tee.variantId]]);

      await buyer.order({ payment_method: 'cod', replaces: first.id, anyway: true });
      assert.deepEqual([await standing(first), await inStock()], [['cancelled', 'unpaid'], 9]);
    });
  }

  test("can't be looked up, or arrives after all: it's refunded, once", async () => {
    const { buyer, first, inStock } = await leftThePaymentPage();
    store.paystack.down = true;
    const second = await buyer.order({ payment_method: 'cod', replaces: first.id });
    store.paystack.down = false;

    // Paystack tells the store, and the customer comes back at the same time.
    await Promise.all([store.pay(first), buyer.call('GET', `/api/checkout/verify/${first.order_number}`)]);
    await store.pay(first);
    assert.deepEqual(store.paystack.refunds, [{ transaction: first.order_number, amount: Math.round(Number(first.total) * 100) }]);
    assert.deepEqual([await standing(first), await standing(second)], [['cancelled', 'refunded'], ['awaiting_confirmation', 'unpaid']]);
    assert.deepEqual((await store.history(first.id)).at(-1), { status: 'refunded', note: 'Paid after the order was cancelled; refunded through Paystack' });
    assert.equal(await inStock(), 9);
  });
});

describe('paying twice', { skip }, () => {
  const refundEmails = async ({ id, order_number: number }) => store.mail.to((await store.orderRow(id)).email)
    .filter(({ subject }) => subject === `Refund processed for order ${number}`).map(({ body }) => body);

  for (const [which, inOrder] of Object.entries({ 'the first one last': (a, b) => [b, a], 'the first one first': (a, b) => [a, b] })) {
    test(`in two tabs, ${which}: the last order is paid, and the other payment goes back`, async () => {
      const tee = await store.product();
      const buyer = await shopper([tee]);
      const first = await buyer.order();
      await buyer.openPaymentPage(first);
      const last = await buyer.order({ replaces: first.id });
      await buyer.openPaymentPage(last);
      for (const order of inOrder(first, last)) await store.pay(order);

      assert.deepEqual([await standing(first), await standing(last)], [['cancelled', 'refunded'], ['processing', 'paid']]);
      assert.deepEqual(store.paystack.refunds, [{ transaction: first.order_number, amount: Math.round(Number(first.total) * 100) }]);
      assert.equal(await store.stockOf(tee.variantId), 9);
      const [email, ...more] = await refundEmails(first);
      assert.match(email, /You placed a newer order instead of this one, so we've sent this payment back\. The newer order is paid for separately\./);
      assert.deepEqual([more, await refundEmails(last)], [[], []]);
    });
  }

  test("for one order isn't possible: it has one payment page", async () => {
    const buyer = await shopper([await store.product()]);
    const order = await buyer.order();
    const reference = await buyer.openPaymentPage(order);
    const { status, body } = await buyer.call('POST', '/api/checkout/session', { order_id: order.id });
    assert.deepEqual([status, body.error], [400, "This order's payment page has already been opened. Please place it again."]);
    assert.deepEqual(store.paystack.links.map((link) => link.reference), [reference]);
    assert.equal((await store.orderRow(order.id)).paystack_reference, reference);
  });

  test('nor when two tabs open that page at the same moment', async () => {
    const buyer = await shopper([await store.product()]);
    const order = await buyer.order();
    const answers = await Promise.all([1, 2].map(() => buyer.call('POST', '/api/checkout/session', { order_id: order.id })));
    assert.equal(answers.filter(({ status }) => status === 200).length, 1);
    assert.deepEqual(store.paystack.links.map((link) => link.reference), [order.order_number]);
    assert.equal((await store.orderRow(order.id)).paystack_reference, order.order_number);
  });

  test('for an order the shop had cancelled: it goes back, and the email says why', async () => {
    const buyer = await shopper([await store.product()]);
    const order = await buyer.order();
    await buyer.openPaymentPage(order);
    await store.admin('PUT', `/orders/${order.id}/status`, { status: 'cancelled' });
    await store.pay(order);
    assert.deepEqual(await standing(order), ['cancelled', 'refunded']);
    const [email] = await refundEmails(order);
    assert.match(email, /This payment arrived after the order was cancelled, so we've sent it back\./);
  });
});

describe('coming back to the checkout', { skip }, () => {
  test('is where "Cancel" on the payment page leads', async () => {
    const buyer = await shopper([await store.product()]);
    await buyer.openPaymentPage(await buyer.order());
    assert.equal(store.paystack.links[0].metadata.cancel_action, 'http://localhost:5173/checkout');
  });

  test("the last order says what it's holding: the credit and the points", async () => {
    const user = await store.customer({ credit: 40, points: 300 });
    const buyer = await shopper([await store.product()], user);
    const held = async ({ id }) => {
      const { body } = await buyer.call('GET', `/api/orders/${id}`);
      return [body.status, body.store_credit_used_ghs, body.loyalty.points_redeemed];
    };
    const first = await buyer.order({ apply_store_credit_ghs: 15.5, apply_loyalty_points: 200 });
    assert.deepEqual(await held(first), ['pending', 15.5, 200]);
    const second = await buyer.order({ replaces: first.id });
    assert.deepEqual([(await held(first)).slice(0, 2), await held(second)], [['cancelled', 0], ['pending', 0, 0]]);
  });

  test('they can lower a quantity, whatever their last order left of the stock', async () => {
    const tee = await store.product({ stock: 3 });
    const buyer = await shopper([]);
    await buyer.call('POST', '/api/cart/items', { variant_id: tee.variantId, quantity: 3 });
    const first = await buyer.order();
    assert.equal(await store.stockOf(tee.variantId), 0);
    const [{ id }] = (await buyer.call('GET', '/api/cart')).body.items;
    const change = async (quantity) => {
      const { status, body } = await buyer.call('PUT', `/api/cart/items/${id}`, { quantity });
      return status === 200 ? body.items[0].quantity : body.error;
    };
    assert.deepEqual([await change(4), await change(2), await change(3)], ['Only 0 in stock', 2, 'Only 0 in stock']);
    await buyer.order({ replaces: first.id });
    assert.equal(await store.stockOf(tee.variantId), 1);
  });
});

describe('the bag', { skip }, () => {
  for (const [who, user] of Object.entries(WHO)) {
    for (const [how, arrive] of Object.entries({
      'Paystack tells the store': (order) => store.pay(order),
      'they come back from paying': async (order, buyer) => {
        const { reference } = await store.payOnPaystack(order);
        await buyer.call('GET', `/api/checkout/verify/${reference}`);
      },
    })) {
      test(`of ${who} is kept until ${how}, and then keeps what they didn't order`, async () => {
        const [tee, hoodie, cap] = [await store.product(), await store.product(), await store.product()];
        const buyer = await shopper([tee, hoodie], await user());
        const order = await buyer.order();
        await buyer.openPaymentPage(order);
        assert.deepEqual(await buyer.bag(), [tee.variantId, hoodie.variantId]);
        await buyer.add(cap);
        await arrive(order, buyer);
        assert.deepEqual([await standing(order), await buyer.bag()], [['processing', 'paid'], [cap.variantId]]);
      });
    }
  }

  test("isn't touched by an order the shop made for them", async () => {
    const user = await store.customer();
    const tee = await store.product();
    const buyer = await shopper([tee], user);
    const { body: { order } } = await store.admin('POST', '/orders/manual', {
      customer: { email: user.email }, items: [{ variant_id: tee.variantId, quantity: 1 }], payment_method: 'paystack', shipping_address: address,
    });
    await store.pay(order);
    assert.deepEqual([await standing(order), await buyer.bag()], [['processing', 'paid'], [tee.variantId]]);
  });
});
