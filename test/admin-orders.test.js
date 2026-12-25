// test/admin-orders.test.js
//
// Every way an admin can change an order: the status menu, the bulk buttons,
// Force status, Edit order and the cash-on-delivery buttons. They share one set
// of rules, so the same things are checked through each of them: what
// cancelling gives back, what's refused, and what the customer is told.
// (Refunds are in money-back.test.js.)

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { skipReason } from './support/testdb.js';
import { address, openStore } from './support/store.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
before(async () => { if (!skip) store = await openStore(`urbanpulse_test_admin_${process.pid}`); });
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => { if (!skip) await store.fresh(); });

const bulk = (ids, action, extra) => store.admin('POST', '/orders/bulk', { ids, action, ...extra });
const force = (id, status, reason = 'Customer asked') => store.admin('POST', `/orders/${id}/force-status`, { status, reason });
const edit = (id, changes, reason = 'Customer asked') => store.admin('PUT', `/orders/${id}/edit`, { reason, ...changes });
const setStatus = (id, status, extra) => store.admin('PUT', `/orders/${id}/status`, { status, ...extra });

// Each control that can move an order to a status. The answer is the reason it
// was refused, or null when it went through: a bulk answer is always 200, with
// each order's reason in `failed`.
async function answer(res) {
  const { status, body } = await res;
  if (status === 200) return body.failed?.[0]?.reason ?? null;
  assert.equal(status, 400, JSON.stringify(body));
  return body.error;
}
const BULK_ACTION = { shipped: 'mark_shipped', delivered: 'mark_delivered', cancelled: 'cancel' };
const CONTROLS = {
  'the status menu': (id, status) => answer(setStatus(id, status)),
  'the bulk buttons': (id, status) => answer(bulk([id], BULK_ACTION[status])),
  'Force status': (id, status) => answer(force(id, status)),
  'Edit order': (id, status) => answer(edit(id, { status })),
};

// ── Cancelling ───────────────────────────────────────────────────────
describe('cancelling an order that was never paid', { skip }, () => {
  const ways = {
    ...Object.fromEntries(Object.entries(CONTROLS).map(([name, move]) => [name, (id) => move(id, 'cancelled')])),
    'the Cancel button on a cash-on-delivery order': (id) => answer(store.admin('POST', `/orders/${id}/cancel-cod`)),
  };

  for (const [name, cancel] of Object.entries(ways)) {
    test(`${name} gives back the stock, store credit, points and coupon use, once`, async () => {
      const { variantId } = await store.product({ stock: 5 });
      const user = await store.customer({ credit: 50, points: 200 });
      const code = await store.coupon();
      const order = await store.placeOrder({ variantId, user, coupon_code: code, apply_store_credit_ghs: 50, apply_loyalty_points: 200 });
      assert.equal(await store.stockOf(variantId), 3);
      assert.deepEqual(await store.balances(user, code), { credit: 0, points: 0, couponUses: 1 });

      assert.equal(await cancel(order.id), null);
      assert.equal((await store.orderRow(order.id)).status, 'cancelled');
      const givenBack = { credit: 50, points: 200, couponUses: 0 };
      assert.equal(await store.stockOf(variantId), 5);
      assert.deepEqual(await store.balances(user, code), givenBack);

      // Again, by every way there is.
      for (const again of Object.values(ways)) await again(order.id);
      assert.equal(await store.stockOf(variantId), 5);
      assert.deepEqual(await store.balances(user, code), givenBack);
    });

    test(`${name} clicked twice at once gives the stock back once`, async () => {
      const { variantId } = await store.product({ stock: 5 });
      const order = await store.placeOrder({ variantId });
      await Promise.all([cancel(order.id), cancel(order.id)]);
      assert.equal((await store.orderRow(order.id)).status, 'cancelled');
      assert.equal(await store.stockOf(variantId), 5);
    });
  }

  for (const [name, move] of Object.entries(CONTROLS)) {
    test(`${name}, as the unpaid order is being released, gives the stock back once`, async () => {
      const { variantId } = await store.product({ stock: 5 });
      const order = await store.placeOrder({ variantId, payment_method: 'paystack' });
      await store.makeOverdue(order.id);
      await Promise.all([store.runExpiry(), move(order.id, 'cancelled')]);
      assert.equal((await store.orderRow(order.id)).status, 'cancelled');
      assert.equal(await store.stockOf(variantId), 5);
    });

    test(`${name} refuses to cancel a paid order, which keeps its stock and points`, async () => {
      const { variantId } = await store.product({ stock: 5 });
      const user = await store.customer();
      const order = await store.paidOrder({ variantId, user });
      const { loyalty_points: earned } = await store.one('SELECT loyalty_points FROM users WHERE id = $1', [user.id]);
      assert.ok(earned > 0);

      assert.match(await move(order.id, 'cancelled'), /Cannot cancel a paid order/);
      assert.equal((await store.orderRow(order.id)).status, 'processing');
      assert.equal(await store.stockOf(variantId), 3);
      assert.equal((await store.one('SELECT loyalty_points FROM users WHERE id = $1', [user.id])).loyalty_points, earned);
    });
  }

  test('a pre-order gives back its place, not stock', async () => {
    const { variantId, productId } = await store.product({ stock: 0, preorder: { limit: 5 } });
    const order = await store.placeOrder({ variantId });
    assert.equal(await store.preorders(productId), 2);
    assert.equal(await CONTROLS['the bulk buttons'](order.id, 'cancelled'), null);
    assert.equal(await store.preorders(productId), 0);
    assert.equal(await store.stockOf(variantId), 0);
  });
});

// ── Reopening ────────────────────────────────────────────────────────
describe('an order whose stock has gone back', { skip }, () => {
  for (const [name, move] of Object.entries(CONTROLS)) {
    test(`${name} can't reopen a cancelled one`, async () => {
      const { variantId } = await store.product({ stock: 5 });
      const order = await store.placeOrder({ variantId });
      assert.equal(await CONTROLS['the status menu'](order.id, 'cancelled'), null);
      for (const status of ['shipped', 'delivered']) {
        assert.match(await move(order.id, status), /cancelled order cannot be reopened/);
      }
      assert.equal((await store.orderRow(order.id)).status, 'cancelled');
      assert.equal(await store.stockOf(variantId), 5);
      assert.deepEqual(store.mail.to(order.email), []);
    });

    test(`${name} can't reopen a refunded one`, async () => {
      const { variantId } = await store.product({ stock: 5 });
      const order = await store.paidOrder({ variantId });
      await store.db.query("UPDATE orders SET status = 'refunded', payment_status = 'refunded' WHERE id = $1", [order.id]);
      assert.match(await move(order.id, 'shipped'), /refunded order cannot be reopened/);
      assert.equal((await store.orderRow(order.id)).status, 'refunded');
    });
  }

  test("a cancelled cash-on-delivery order can't be marked paid", async () => {
    const { variantId } = await store.product();
    const order = await store.placeOrder({ variantId });
    await setStatus(order.id, 'cancelled');
    const { status, body } = await store.admin('POST', `/orders/${order.id}/mark-paid`);
    assert.equal(status, 400);
    assert.match(body.error, /cancelled order cannot be reopened/);
    const row = await store.orderRow(order.id);
    assert.deepEqual([row.status, row.payment_status], ['cancelled', 'unpaid']);
  });
});

// ── Telling the customer ─────────────────────────────────────────────
describe('what the customer is told', { skip }, () => {
  for (const [name, move] of Object.entries(CONTROLS)) {
    test(`${name}: one email and one text for each change, once it's saved`, async () => {
      const { variantId } = await store.product();
      const order = await store.placeOrder({ variantId });
      // What anyone else reading the order sees as each email arrives.
      const seen = [];
      store.mail.onMessage = async () => { seen.push((await store.orderRow(order.id)).status); };

      assert.equal(await move(order.id, 'shipped'), null);
      assert.equal(await move(order.id, 'delivered'), null);
      assert.deepEqual(store.mail.to(order.email).map((m) => m.subject), [
        `Order ${order.order_number} has shipped`,
        `Order ${order.order_number} delivered`,
      ]);
      assert.deepEqual(seen, ['shipped', 'delivered']);
      assert.deepEqual(store.sms.sent.map((s) => s.to), [order.phone, order.phone]);
      assert.match(store.sms.sent[0].message, new RegExp(`${order.order_number} has shipped`));
      assert.match(store.sms.sent[1].message, new RegExp(`${order.order_number} has been delivered`));
    });
  }

  test('a change stands when its messages cannot be sent', async () => {
    const { variantId } = await store.product();
    const order = await store.placeOrder({ variantId });
    store.mail.refuse = true;
    assert.equal(await CONTROLS['the bulk buttons'](order.id, 'shipped'), null);
    assert.equal((await store.orderRow(order.id)).status, 'shipped');
    assert.equal(store.sms.sent.length, 1);
  });

  test('nothing is sent for a change that was refused, or for a cancellation', async () => {
    const { variantId } = await store.product();
    const paid = await store.paidOrder({ variantId });
    const unpaid = await store.placeOrder({ variantId });
    store.mail.reset();
    store.sms.sent.length = 0;
    await bulk([paid.id, unpaid.id], 'cancel');
    assert.equal((await store.orderRow(unpaid.id)).status, 'cancelled');
    assert.deepEqual([store.mail.sentTo, store.sms.sent], [[], []]);
  });
});

// ── The bulk buttons ─────────────────────────────────────────────────
describe('the bulk buttons', { skip }, () => {
  test('change every ticked order, with the tracking number in the email', async () => {
    const { variantId } = await store.product({ stock: 20 });
    const orders = [];
    for (let i = 0; i < 7; i++) orders.push(await store.placeOrder({ variantId, qty: 1 }));
    const ids = orders.map((o) => o.id);

    const { status, body } = await bulk([...ids, ids[0]], 'mark_shipped', { tracking_number: 'GH-1234' });
    assert.equal(status, 200);
    assert.deepEqual(body, { succeeded: ids, failed: [] });
    for (const order of orders) {
      const row = await store.orderRow(order.id);
      assert.deepEqual([row.status, row.tracking_number], ['shipped', 'GH-1234']);
      assert.equal((await store.history(order.id)).filter((h) => h.status === 'shipped').length, 1);
      const [email, ...more] = store.mail.to(order.email);
      assert.match(email.body, /GH-1234/);
      assert.equal(more.length, 0);
    }
  });

  test('say in words why an order was left as it was, and still change the others', async () => {
    const { variantId } = await store.product({ stock: 20 });
    const [paid, shipped, delivered, fine] = [
      await store.paidOrder({ variantId, qty: 1 }), await store.placeOrder({ variantId, qty: 1 }),
      await store.placeOrder({ variantId, qty: 1 }), await store.placeOrder({ variantId, qty: 1 }),
    ];
    await setStatus(shipped.id, 'shipped');
    await setStatus(delivered.id, 'delivered');
    // Not a number at all: the database's own complaint about it isn't shown.
    const { body: cancelled } = await bulk([paid.id, delivered.id, 99999999, 'abc', fine.id], 'cancel');
    assert.deepEqual(cancelled, {
      succeeded: [fine.id],
      failed: [
        { id: paid.id, reason: 'Cannot cancel a paid order — use Refund instead' },
        { id: delivered.id, reason: "Cannot cancel order with status 'delivered'" },
        { id: 99999999, reason: 'Order not found' },
        { id: 'abc', reason: 'Something went wrong on our side. Please try again.' },
      ],
    });
    const { body: again } = await bulk([shipped.id, fine.id], 'mark_shipped');
    assert.deepEqual(again.failed, [
      { id: shipped.id, reason: 'This order is already shipped' },
      { id: fine.id, reason: 'A cancelled order cannot be reopened — place a new order instead' },
    ]);
  });
});

// ── Force status ─────────────────────────────────────────────────────
describe('Force status', { skip }, () => {
  test('moves the order and keeps the reason in the edit log, not where the customer reads', async () => {
    const { variantId } = await store.product();
    const user = await store.customer();
    const order = await store.placeOrder({ variantId, user });
    const { status, body } = await force(order.id, 'delivered', 'Courier lost the paperwork');
    assert.deepEqual([status, body], [200, { ok: true }]);
    assert.equal((await store.orderRow(order.id)).status, 'delivered');
    assert.deepEqual(await store.edits(order.id), [{
      field: 'status', before_value: 'awaiting_confirmation', after_value: 'delivered',
      reason: 'Courier lost the paperwork', admin_id: store.adminId,
    }]);
    const seen = await store.call('GET', `/api/orders/${order.id}`, { token: user.token });
    assert.equal(seen.body.status, 'delivered');
    assert.doesNotMatch(JSON.stringify(seen.body), /paperwork/);
  });

  test('can move an order back a step', async () => {
    const { variantId } = await store.product({ stock: 5 });
    const order = await store.placeOrder({ variantId });
    await force(order.id, 'shipped');
    assert.equal(await CONTROLS['Force status'](order.id, 'processing'), null);
    assert.equal((await store.orderRow(order.id)).status, 'processing');
    assert.equal(await store.stockOf(variantId), 3);
  });

  test('says why when it refuses', async () => {
    const { variantId } = await store.product({ stock: 5 });
    const order = await store.placeOrder({ variantId });
    const refused = async (status, reason) => (await force(order.id, status, reason)).body.error;
    assert.equal(await refused('awaiting_confirmation'), 'This order is already awaiting confirmation');
    assert.match(await refused('refunded'), /hasn't been paid.*cancel it instead/);
    assert.equal(await refused('shipped', '  '), 'Give a reason for the change');
    assert.equal(await refused('lost'), 'Choose a status from the list');
    assert.equal((await force(99999999, 'shipped')).status, 404);
    assert.equal((await store.orderRow(order.id)).status, 'awaiting_confirmation');
    assert.equal(await store.stockOf(variantId), 3);
    assert.deepEqual(await store.edits(order.id), []);
  });
});

// ── Edit order ───────────────────────────────────────────────────────
describe('Edit order', { skip }, () => {
  const totals = (o) => ({ subtotal: Number(o.subtotal), delivery: Number(o.shipping_cost), tax: Number(o.tax), total: Number(o.total) });

  test('changes the address, the status and the notes together, and logs each', async () => {
    const { variantId } = await store.product();
    const user = await store.customer();
    const order = await store.placeOrder({ variantId, user });
    // The form's own names for two of the fields, as it sent them until now.
    const typed = { ...address, phone: order.phone, address_line1: '5 Ring Road', region: 'Ashanti' };
    const { status, body } = await edit(order.id, { status: 'processing', shipping_address: typed, admin_notes: 'Call before noon' }, 'Moved house');
    assert.equal(status, 200, JSON.stringify(body));

    const row = await store.orderRow(order.id);
    assert.equal(row.status, 'processing');
    assert.deepEqual(row.shipping_address, { ...address, phone: order.phone, line1: '5 Ring Road', state: 'Ashanti' });
    assert.match(row.admin_notes, /Efua Admin: Call before noon$/);
    const log = await store.edits(order.id);
    assert.deepEqual(log.map((e) => [e.field, e.reason]), [['shipping_address', 'Moved house'], ['admin_notes', 'Moved house'], ['status', 'Moved house']]);
    assert.deepEqual([log[2].before_value, log[2].after_value], ['awaiting_confirmation', 'processing']);
    assert.match(log[1].after_value, /Call before noon/);

    // The customer sees the change, not what the store wrote about it.
    for (const path of [`/api/orders/${order.id}`, '/api/orders/user/me']) {
      const seen = await store.call('GET', path, { token: user.token });
      assert.equal(seen.status, 200);
      assert.doesNotMatch(JSON.stringify(seen.body), /noon|Moved house/);
    }
    assert.deepEqual(store.mail.to(order.email).map((m) => m.subject), [`Your UrbanPulse order ${order.order_number} is confirmed`]);
  });

  test('without a new status, tells the customer nothing', async () => {
    const { variantId } = await store.product();
    const order = await store.placeOrder({ variantId });
    assert.equal((await edit(order.id, { admin_notes: 'Regular customer', status: 'awaiting_confirmation' })).status, 200);
    assert.deepEqual([store.mail.sentTo, store.sms.sent], [[], []]);
    assert.equal((await store.history(order.id)).length, 1);
  });

  test('adds, changes and removes items, moving stock with them', async () => {
    const [shirt, cap, bag] = [await store.product({ stock: 5 }), await store.product({ stock: 5, price: 80 }), await store.product({ stock: 5, price: 50 })];
    const order = await store.placeOrder({ variantId: shirt.variantId, qty: 2 });
    const [shirtLine] = await store.lines(order.id);
    let res = await edit(order.id, { items: [
      { action: 'update_qty', order_item_id: shirtLine.id, quantity: 3 },
      { action: 'add', variant_id: cap.variantId, quantity: 2 },
      { action: 'add', variant_id: bag.variantId, quantity: 1 },
    ] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual([await store.stockOf(shirt.variantId), await store.stockOf(cap.variantId), await store.stockOf(bag.variantId)], [2, 3, 4]);
    const lines = await store.lines(order.id);
    assert.deepEqual(lines.map((l) => [l.product_name, l.quantity, Number(l.unit_price)]), [[shirt.name, 3, 200], [cap.name, 2, 80], [bag.name, 1, 50]]);

    res = await edit(order.id, { items: [
      { action: 'remove', order_item_id: lines[1].id },
      { action: 'update_qty', order_item_id: lines[0].id, quantity: 1 },
    ] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual([await store.stockOf(shirt.variantId), await store.stockOf(cap.variantId), await store.stockOf(bag.variantId)], [4, 5, 4]);

    // Cancelled now, it gives back what it holds after the edits.
    await setStatus(order.id, 'cancelled');
    assert.deepEqual([await store.stockOf(shirt.variantId), await store.stockOf(cap.variantId), await store.stockOf(bag.variantId)], [5, 5, 5]);
  });

  test('works the total out again with the delivery fee, VAT and discount still in it', async () => {
    const { variantId } = await store.product({ price: 200 });
    const user = await store.customer({ credit: 50 });
    const order = await store.placeOrder({ variantId, user, coupon_code: await store.coupon(), apply_store_credit_ghs: 50 });
    const [line] = await store.lines(order.id);
    // 400 + 30 delivery + 12.5% VAT, less a 20 coupon and 50 store credit.
    assert.deepEqual(totals(await store.orderRow(order.id)), { subtotal: 400, delivery: 30, tax: 50, total: 410 });

    await edit(order.id, { items: [{ action: 'update_qty', order_item_id: line.id, quantity: 3 }] });
    assert.deepEqual(totals(await store.orderRow(order.id)), { subtotal: 600, delivery: 30, tax: 75, total: 635 });
    const total = (await store.edits(order.id)).find((e) => e.field === 'total');
    assert.deepEqual([total.before_value, total.after_value], [410, 635]);

    await edit(order.id, { items: [{ action: 'update_qty', order_item_id: line.id, quantity: 2 }] });
    assert.deepEqual(totals(await store.orderRow(order.id)), { subtotal: 400, delivery: 30, tax: 50, total: 410 });

    // A total typed in wins.
    await edit(order.id, { total_override: 399.5 });
    assert.equal(Number((await store.orderRow(order.id)).total), 399.5);
  });

  test('moves pre-order places, up to the limit', async () => {
    const { variantId, productId } = await store.product({ stock: 0, preorder: { limit: 4 } });
    const order = await store.placeOrder({ variantId, qty: 2 });
    const [line] = await store.lines(order.id);
    const qty = (quantity) => edit(order.id, { items: [{ action: 'update_qty', order_item_id: line.id, quantity }] });
    assert.equal((await qty(4)).status, 200);
    assert.equal(await store.preorders(productId), 4);
    assert.match((await qty(5)).body.error, /Pre-order limit reached/);
    assert.equal((await qty(1)).status, 200);
    assert.equal(await store.preorders(productId), 1);
    assert.equal(await store.stockOf(variantId), 0);
  });

  test('is all or nothing: one part refused leaves the whole order as it was', async () => {
    const { variantId } = await store.product({ stock: 5 });
    const order = await store.placeOrder({ variantId, qty: 2 });
    const [line] = await store.lines(order.id);
    const was = await store.orderRow(order.id);
    const more = { action: 'update_qty', order_item_id: line.id, quantity: 4 };
    const refused = {
      'Out of stock': { admin_notes: 'x', items: [{ ...more, quantity: 40 }] },
      "hasn't been paid": { admin_notes: 'x', items: [more], status: 'refunded' },
      'nothing in it': { admin_notes: 'x', items: [{ action: 'remove', order_item_id: line.id }] },
      'whole numbers': { admin_notes: 'x', items: [{ ...more, quantity: 1.5 }] },
      "isn't on this order": { admin_notes: 'x', items: [{ action: 'remove', order_item_id: 99999999 }] },
      "isn't in the store": { admin_notes: 'x', items: [{ action: 'add', variant_id: 99999999, quantity: 1 }] },
      'total must be 0 or more': { admin_notes: 'x', total_override: -1 },
    };
    for (const [reason, changes] of Object.entries(refused)) {
      const { status, body } = await edit(order.id, changes);
      assert.equal(status, 400, reason);
      assert.match(body.error, new RegExp(reason));
    }
    assert.deepEqual(await store.orderRow(order.id), was);
    assert.equal(await store.stockOf(variantId), 3);
    assert.deepEqual(await store.edits(order.id), []);
  });

  test("won't change the items of a cancelled order, whose stock went back", async () => {
    const { variantId } = await store.product({ stock: 5 });
    const order = await store.placeOrder({ variantId });
    const [line] = await store.lines(order.id);
    await setStatus(order.id, 'cancelled');
    const { status, body } = await edit(order.id, { items: [{ action: 'update_qty', order_item_id: line.id, quantity: 1 }] });
    assert.equal(status, 400);
    assert.match(body.error, /was cancelled and its stock put back/);
    assert.equal(await store.stockOf(variantId), 5);
  });

  test("won't change what a paid order cost, unless the admin says what the total should be", async () => {
    const { variantId } = await store.product({ stock: 5 });
    const order = await store.paidOrder({ variantId, qty: 2 });
    const [line] = await store.lines(order.id);
    const items = [{ action: 'update_qty', order_item_id: line.id, quantity: 1 }];
    const { status, body } = await edit(order.id, { items });
    assert.equal(status, 400);
    assert.match(body.error, /This order is paid.*from GH₵ 480\.00 to GH₵ 255\.00.*Type 480\.00 as the total/);
    assert.equal(await store.stockOf(variantId), 3);

    assert.equal((await edit(order.id, { items, total_override: 480 })).status, 200);
    assert.equal(Number((await store.orderRow(order.id)).total), 480);
    assert.equal(await store.stockOf(variantId), 4);
  });

  test("won't change the total while the customer has a payment page for the old one", async () => {
    const [shirt, other] = [await store.product({ stock: 5 }), await store.product({ stock: 5 })];
    const order = await store.placeOrder({ variantId: shirt.variantId, payment_method: 'paystack' });
    const [line] = await store.lines(order.id);
    const total = async () => Number((await store.orderRow(order.id)).total);
    await store.db.query('UPDATE orders SET paystack_reference = order_number WHERE id = $1', [order.id]);
    for (const changes of [
      { items: [{ action: 'add', variant_id: other.variantId, quantity: 1 }] },
      { items: [{ action: 'update_qty', order_item_id: line.id, quantity: 1 }] },
      { total_override: 400 },
    ]) {
      const { status, body } = await edit(order.id, changes);
      assert.equal(status, 400);
      assert.match(body.error, /payment page asks for GH₵ 480\.00/);
    }
    assert.equal(await total(), 480);

    // One item swapped for another at the same price is fine.
    assert.equal((await edit(order.id, { items: [{ action: 'remove', order_item_id: line.id }, { action: 'add', variant_id: other.variantId, quantity: 2 }] })).status, 200);
    assert.deepEqual([await total(), await store.stockOf(shirt.variantId), await store.stockOf(other.variantId)], [480, 5, 3]);
  });

  test("won't change an item that's being returned", async () => {
    const { variantId } = await store.product({ stock: 5 });
    const user = await store.customer();
    const order = await store.paidOrder({ variantId, user });
    const [line] = await store.lines(order.id);
    await requestedReturn(order, user);
    const { status, body } = await edit(order.id, { total_override: 480, items: [{ action: 'remove', order_item_id: line.id }, { action: 'add', variant_id: variantId, quantity: 1 }] });
    assert.equal(status, 400);
    assert.match(body.error, /part of a return/);
  });
});

// ── Cash on delivery ─────────────────────────────────────────────────
describe('the cash-on-delivery buttons', { skip }, () => {
  const press = (id, button) => store.admin('POST', `/orders/${id}/${button}`);

  test('Confirm, then Mark cash collected: each works once and tells the customer once', async () => {
    const { variantId } = await store.product();
    const user = await store.customer();
    const order = await store.placeOrder({ variantId, user });

    const confirmed = await Promise.all([press(order.id, 'confirm-cod'), press(order.id, 'confirm-cod')]);
    assert.deepEqual(confirmed.map((r) => r.status).sort(), [200, 400]);
    const paid = await Promise.all([press(order.id, 'mark-paid'), press(order.id, 'mark-paid')]);
    assert.deepEqual(paid.map((r) => r.status).sort(), [200, 400]);

    const row = await store.orderRow(order.id);
    assert.deepEqual([row.status, row.payment_status], ['delivered', 'paid']);
    assert.deepEqual((await store.history(order.id)).map((h) => h.status), ['awaiting_confirmation', 'processing', 'delivered']);
    const { rows: earned } = await store.db.query("SELECT 1 FROM loyalty_ledger WHERE related_id = $1 AND reason = 'earned_purchase'", [order.id]);
    assert.equal(earned.length, 1);
    assert.deepEqual(store.mail.to(order.email).map((m) => m.subject), [
      `Your UrbanPulse order ${order.order_number} is confirmed`,
      `Order ${order.order_number} delivered`,
    ]);
    assert.match(store.mail.to(order.email)[0].body, /Cash will be collected on delivery/);
    assert.equal(store.sms.sent.length, 2);
  });

  test("Mark cash collected on an order already marked delivered doesn't tell them twice", async () => {
    const { variantId } = await store.product();
    const order = await store.placeOrder({ variantId });
    await bulk([order.id], 'mark_delivered');
    assert.equal((await press(order.id, 'mark-paid')).status, 200);
    assert.equal((await store.orderRow(order.id)).payment_status, 'paid');
    assert.equal(store.mail.to(order.email).length, 1);
    assert.equal(store.sms.sent.length, 1);
  });

  test('a paid order being prepared is not said to be paid on delivery', async () => {
    const { variantId } = await store.product();
    const order = await store.paidOrder({ variantId });
    await setStatus(order.id, 'shipped');
    store.mail.reset();
    await setStatus(order.id, 'processing');
    const [email] = store.mail.to(order.email);
    assert.match(email.body, /We are preparing your order now/);
    assert.doesNotMatch(email.body, /Cash will be collected/);
  });
});

test("an order's history is written for the customer, who can read it", { skip }, async () => {
  const { variantId } = await store.product();
  const [cancelled, collected] = [await store.placeOrder({ variantId }), await store.placeOrder({ variantId })];
  const refunded = await store.paidOrder({ variantId });
  await store.db.query('UPDATE orders SET paystack_reference = order_number WHERE id = $1', [refunded.id]);
  for (const [order, button] of [[cancelled, 'confirm-cod'], [cancelled, 'cancel-cod'], [collected, 'mark-paid'], [refunded, 'refund']]) {
    assert.equal((await store.admin('POST', `/orders/${order.id}/${button}`)).status, 200);
  }
  const notes = [];
  for (const order of [cancelled, collected, refunded]) notes.push(...(await store.history(order.id)).map((h) => h.note).filter(Boolean));
  assert.deepEqual(notes, [
    "Cash on delivery. We'll call or WhatsApp you to confirm.",
    "Order confirmed. You'll pay in cash when it arrives.",
    'Cancelled by the store',
    "Cash on delivery. We'll call or WhatsApp you to confirm.",
    'Cash collected on delivery',
    'Payment confirmed via Paystack',
    'Refunded through Paystack',
  ]);
});

// ── Rejecting returns ────────────────────────────────────────────────
async function requestedReturn(order, user) {
  const ret = await store.one(
    "INSERT INTO returns (order_id, user_id, rma_number, status, resolution) VALUES ($1, $2, $3, 'requested', 'store_credit') RETURNING *",
    [order.id, user.id, `RMA-${order.id}`],
  );
  const [line] = await store.lines(order.id);
  await store.db.query('INSERT INTO return_items (return_id, order_item_id, quantity) VALUES ($1, $2, 1)', [ret.id, line.id]);
  return ret;
}

describe('answering a return request', { skip }, () => {
  const ways = {
    'on its own': (id, admin_note) => store.admin('POST', `/returns/${id}/reject`, { admin_note }),
    'in bulk': (id, admin_note) => store.admin('POST', '/returns/bulk', { ids: [id], action: 'reject', admin_note }),
  };
  for (const [name, reject] of Object.entries(ways)) {
    test(`rejecting one ${name} works, and tells the customer why`, async () => {
      const { variantId } = await store.product();
      const user = await store.customer();
      const ret = await requestedReturn(await store.paidOrder({ variantId, user }), user);
      store.mail.reset();
      const { status, body } = await reject(ret.id, 'Worn outside');
      assert.equal(status, 200, JSON.stringify(body));
      assert.deepEqual(body.failed ?? [], []);
      const row = await store.one('SELECT status, admin_note FROM returns WHERE id = $1', [ret.id]);
      assert.deepEqual(row, { status: 'rejected', admin_note: 'Worn outside' });
      const [email] = store.mail.to(user.email);
      assert.match(email.subject, new RegExp(ret.rma_number));
      assert.match(email.body, /Reason: Worn outside/);
    });
  }

  test('approving in bulk says how it will be settled', async () => {
    const { variantId } = await store.product();
    const user = await store.customer();
    const ret = await requestedReturn(await store.paidOrder({ variantId, user }), user);
    store.mail.reset();
    const { body } = await store.admin('POST', '/returns/bulk', { ids: [ret.id], action: 'approve' });
    assert.deepEqual(body, { succeeded: [ret.id], failed: [] });
    const [email] = store.mail.to(user.email);
    assert.match(email.body, /we will process your store credit/);
    assert.doesNotMatch(email.body, /undefined/);
  });
});
