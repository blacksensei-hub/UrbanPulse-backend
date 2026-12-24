// test/admin-new-order.test.js
//
// New order: an admin placing an order for a customer who phoned or walked in.
// Each test sends what the form sends, and follows the order on from there.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { skipReason } from './support/testdb.js';
import { openStore } from './support/store.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
before(async () => { if (!skip) store = await openStore(`urbanpulse_test_neworder_${process.pid}`); });
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => { if (!skip) await store.fresh(); });

// The form's own names for the street and the region.
const typedAddress = { name: 'Yaw Boateng', address_line1: '7 High St', city: 'Kumasi', region: 'Ashanti', phone: '0245550000' };
const newOrder = (body) => store.admin('POST', '/orders/manual', { shipping_address: typedAddress, payment_method: 'cod', ...body });

const count = async (table) => (await store.one(`SELECT COUNT(*)::int AS n FROM ${table}`)).n;
// What a refused order mustn't leave behind.
const leftBehind = async () => ({ orders: await count('orders'), items: await count('order_items'), users: await count('users') });

describe('New order', { skip }, () => {
  test('cash on delivery, for a customer the store knows', async () => {
    const [shirt, cap] = [await store.product({ stock: 5, price: 200 }), await store.product({ stock: 5, price: 80 })];
    const user = await store.customer();
    const { status, body } = await newOrder({
      customer: { email: user.email.toUpperCase() },
      items: [{ variant_id: cap.variantId, quantity: 1 }, { variant_id: shirt.variantId, quantity: 2 }],
      notes: 'Gift wrap',
    });
    assert.equal(status, 201, JSON.stringify(body));

    const row = await store.orderRow(body.order.id);
    assert.equal(row.user_id, user.id);
    assert.deepEqual([row.status, row.payment_status, row.payment_method, row.source], ['awaiting_confirmation', 'unpaid', 'cod', 'admin_manual']);
    assert.deepEqual([Number(row.subtotal), Number(row.total)], [480, 480]);
    // Kept the way checkout keeps an address, so receipts and tracking show it.
    assert.deepEqual(row.shipping_address, { name: 'Yaw Boateng', line1: '7 High St', city: 'Kumasi', state: 'Ashanti', phone: '0245550000' });
    assert.deepEqual((await store.lines(row.id)).map((l) => [l.product_name, l.quantity, Number(l.unit_price)]), [[shirt.name, 2, 200], [cap.name, 1, 80]]);
    assert.deepEqual([await store.stockOf(shirt.variantId), await store.stockOf(cap.variantId)], [3, 4]);

    // It's in the customer's own orders, without the store's note.
    const { body: mine } = await store.call('GET', '/api/orders/user/me', { token: user.token });
    assert.deepEqual(mine.map((o) => o.id), [row.id]);
    assert.doesNotMatch(JSON.stringify(mine), /Gift wrap/);

    // And it goes on like any other: here it's confirmed, then called off.
    assert.equal((await store.admin('POST', `/orders/${row.id}/confirm-cod`)).status, 200);
    assert.equal((await store.admin('POST', `/orders/${row.id}/cancel-cod`)).status, 200);
    assert.deepEqual([await store.stockOf(shirt.variantId), await store.stockOf(cap.variantId)], [5, 5]);
  });

  test('a new customer gets an account, once, that they can set a password for', async () => {
    const { variantId } = await store.product({ stock: 5 });
    const items = [{ variant_id: variantId, quantity: 1 }];
    const users = await count('users');
    const first = await newOrder({ customer: { email: 'Kofi.New@Example.test', name: 'Kofi New', phone: '0201112222' }, items, shipping_address: { ...typedAddress, name: '', phone: '' } });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const second = await newOrder({ customer: { email: 'kofi.new@example.test', name: 'Kofi', phone: '' }, items });
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(await count('users'), users + 1);

    const user = await store.one("SELECT * FROM users WHERE name = 'Kofi New'");
    assert.equal(user.role, 'customer');
    assert.ok(user.referral_code);
    assert.deepEqual([first.body.order.user_id, second.body.order.user_id], [user.id, user.id]);
    // The delivery name and phone they left blank come from the account.
    assert.deepEqual([first.body.order.shipping_address.name, first.body.order.shipping_address.phone], ['Kofi New', '0201112222']);

    const { status } = await store.call('POST', '/api/auth/forgot-password', { body: { email: 'Kofi.New@Example.test' } });
    assert.equal(status, 200);
    for (let i = 0; i < 100 && !store.mail.messages.length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.match(store.mail.messages[0]?.subject ?? '', /Reset your UrbanPulse password/);
  });

  test('a pre-order item takes a place, not stock', async () => {
    const { variantId, productId } = await store.product({ stock: 0, preorder: { limit: 2 } });
    const user = await store.customer();
    const order = (quantity) => newOrder({ customer: { email: user.email }, items: [{ variant_id: variantId, quantity }] });
    assert.equal((await order(2)).status, 201);
    assert.equal(await store.preorders(productId), 2);
    assert.match((await order(1)).body.error, /Pre-order limit reached/);
  });

  test('says what is missing or wrong, and leaves nothing behind', async () => {
    const [plenty, few] = [await store.product({ stock: 5 }), await store.product({ stock: 1 })];
    const user = await store.customer();
    const known = { email: user.email };
    const one = [{ variant_id: plenty.variantId, quantity: 1 }];
    const was = await leftBehind();
    const refused = [
      [{ customer: { email: 'nobody@example.test' }, items: one }, /No customer has that email yet.*choose "New customer"/],
      [{ customer: { email: '' }, items: one }, /Enter the customer's email address/],
      [{ items: one }, /Choose a customer/],
      [{ customer: known, items: [] }, /Add at least one item/],
      [{ customer: known, items: one, shipping_address: undefined }, /Enter the delivery address/],
      [{ customer: known, items: one, payment_method: 'cheque' }, /Choose how the order is paid/],
      [{ customer: known, items: [{ variant_id: plenty.variantId, quantity: 0 }] }, /Quantities must be whole numbers/],
      [{ customer: known, items: [{ variant_id: 99999999, quantity: 1 }] }, /isn't in the store any more/],
      // The first item can be had, the second can't.
      [{ customer: { email: 'half@example.test', name: 'Half Way' }, items: [...one, { variant_id: few.variantId, quantity: 2 }] }, new RegExp(`Out of stock: ${few.name}`)],
    ];
    for (const [body, reason] of refused) {
      const res = await newOrder(body);
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.match(res.body.error, reason);
    }
    assert.deepEqual(await leftBehind(), was);
    assert.deepEqual([await store.stockOf(plenty.variantId), await store.stockOf(few.variantId)], [5, 1]);
  });
});

describe('New order paid through Paystack', { skip }, () => {
  async function linked() {
    const { variantId } = await store.product({ stock: 5, price: 150 });
    const user = await store.customer();
    const res = await newOrder({ customer: { email: user.email }, items: [{ variant_id: variantId, quantity: 2 }], payment_method: 'paystack' });
    return { ...res, user, variantId };
  }

  test('emails the customer a link to pay with, and gives it to the admin too', async () => {
    const { status, body, user, variantId } = await linked();
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body.emailed, true);
    const [link] = store.paystack.links;
    assert.deepEqual([link.amount, link.email, link.reference], [30000, user.email, body.order.order_number]);
    assert.equal(body.payment_url, `https://checkout.paystack.test/${link.reference}`);
    const [email, ...more] = store.mail.to(user.email);
    assert.equal(more.length, 0);
    assert.match(email.subject, new RegExp(body.order.order_number));
    assert.ok(email.body.includes(body.payment_url));
    assert.match(email.body, /GH₵ 300\.00/);
    assert.deepEqual([body.order.status, body.order.payment_status], ['pending', 'unpaid']);

    await store.pay(body.order);
    const row = await store.orderRow(body.order.id);
    assert.deepEqual([row.status, row.payment_status], ['processing', 'paid']);
    assert.equal(await store.stockOf(variantId), 3);
  });

  test('gives its stock back after 2 hours unpaid, like any other', async () => {
    const { body, variantId } = await linked();
    assert.equal(await store.stockOf(variantId), 3);
    await store.makeOverdue(body.order.id);
    await store.runExpiry();
    assert.equal((await store.orderRow(body.order.id)).status, 'cancelled');
    assert.equal(await store.stockOf(variantId), 5);
  });

  test("when Paystack won't make a link, is cancelled, with the reason", async () => {
    store.paystack.refuseLink = 'Invalid Email Address Passed';
    const { status, body, user, variantId } = await linked();
    assert.equal(status, 502);
    assert.match(body.error, /order was cancelled and its stock put back.*Invalid Email Address Passed/);
    const { rows } = await store.db.query('SELECT status FROM orders WHERE user_id = $1', [user.id]);
    assert.deepEqual(rows, [{ status: 'cancelled' }]);
    assert.equal(await store.stockOf(variantId), 5);
    assert.deepEqual(store.mail.sentTo, []);
  });

  test("when the email can't go, still gives the admin the link", async () => {
    store.mail.refuse = true;
    const { status, body } = await linked();
    assert.equal(status, 201);
    assert.equal(body.emailed, false);
    assert.match(body.payment_url, /^https:\/\/checkout\.paystack\.test\//);
  });

  test('is refused while Paystack is switched off', async () => {
    await store.fresh({ feature_paystack: false });
    const { status, body, variantId } = await linked();
    assert.equal(status, 400);
    assert.match(body.error, /switched off in Settings/);
    assert.equal(await store.stockOf(variantId), 5);
  });
});

// Last, since the second test changes this file's database for good.
describe('New order paid in cash or by mobile money', { skip }, () => {
  async function paidBy(payment_method) {
    const { variantId } = await store.product({ stock: 5, price: 150 });
    const user = await store.customer();
    const res = await newOrder({ customer: { email: user.email }, items: [{ variant_id: variantId, quantity: 2 }], payment_method });
    return { ...res, user, variantId };
  }

  test('without the database update, says what to do instead', async () => {
    const was = await leftBehind();
    for (const method of ['manual_cash', 'manual_momo']) {
      const { status, body, variantId } = await paidBy(method);
      assert.equal(status, 400);
      assert.match(body.error, /2026-12_manual_payments\.sql.*choose Cash on delivery/);
      assert.equal(await store.stockOf(variantId), 5);
    }
    assert.deepEqual(await leftBehind(), { ...was, users: was.users + 2 }); // the two customers above
  });

  test('with it, is recorded as paid, earns points, and is refunded in person', async () => {
    const update = readFileSync(new URL('../sql/2026-12_manual_payments.sql', import.meta.url), 'utf8');
    for (let i = 0; i < 2; i++) await store.db.query(update); // safe to run again

    for (const method of ['manual_cash', 'manual_momo']) {
      const { status, body, user, variantId } = await paidBy(method);
      assert.equal(status, 201, JSON.stringify(body));
      assert.deepEqual([body.order.status, body.order.payment_status, body.order.payment_method], ['processing', 'paid', method]);
      assert.equal(await store.stockOf(variantId), 3);
      assert.ok((await store.one('SELECT loyalty_points FROM users WHERE id = $1', [user.id])).loyalty_points > 0);

      // One comes back: there's no Paystack payment to refund it through.
      const [line] = await store.lines(body.order.id);
      const ret = await store.one(
        "INSERT INTO returns (order_id, user_id, rma_number, status, resolution) VALUES ($1, $2, $3, 'received', 'refund') RETURNING id",
        [body.order.id, user.id, `RMA-${body.order.id}`],
      );
      await store.db.query('INSERT INTO return_items (return_id, order_item_id, quantity) VALUES ($1, $2, 1)', [ret.id, line.id]);
      const refund = await store.admin('POST', `/returns/${ret.id}/refund`, { refund_amount_ghs: 150 });
      assert.equal(refund.status, 200, JSON.stringify(refund.body));
      assert.equal((await store.one('SELECT status FROM returns WHERE id = $1', [ret.id])).status, 'refunded');
    }
    assert.deepEqual(store.paystack.links, []);

    // The two payment methods the site uses still work, and nothing else does.
    assert.equal((await paidBy('cod')).status, 201);
    await assert.rejects(store.db.query("INSERT INTO orders (order_number, subtotal, total, payment_method) VALUES ('ORD-X', 1, 1, 'barter')"), /payment_method/);
  });
});
