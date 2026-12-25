// test/delivery-details.test.js
//
// What checkout has to know before it takes an order: who it's for, where it
// goes and how to reach them. Without it nothing is ordered, and the customer
// is told what to fill in. Also the address book: a saved address that lacked
// something is completed by the next order.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { skipReason } from './support/testdb.js';
import { address, openStore } from './support/store.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
before(async () => { if (!skip) store = await openStore(`urbanpulse_test_delivery_${process.pid}`); });
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => { if (!skip) await store.fresh(); });

const WORDS = {
  email: 'Enter your email address.',
  name: 'Enter your name.',
  line1: 'Enter your address. A landmark nearby helps too.',
  city: 'Enter your town or city.',
  state: 'Choose your region.',
  phone: 'Enter a phone number, so we can reach you about the delivery.',
};
const everything = Object.entries(WORDS).map(([path, msg]) => ({ path, msg }));

// Somebody with one item in their bag. `order` sends exactly what it's given.
let seq = 0;
async function shopper(user) {
  seq += 1;
  const session = `delivery-${seq}-${process.pid}`;
  const { variantId } = await store.product({ stock: 5 });
  const cart = await store.one('INSERT INTO carts (session_id, user_id) VALUES ($1, $2) RETURNING id', [user ? null : session, user?.id ?? null]);
  const fill = () => store.db.query('INSERT INTO cart_items (cart_id, variant_id, quantity) VALUES ($1, $2, 1)', [cart.id, variantId]);
  await fill();
  return {
    fill,
    order: (body) => store.call('POST', '/api/orders', { token: user?.token, headers: user ? {} : { 'x-session-id': session }, body }),
    stock: () => store.stockOf(variantId),
    inBag: async () => (await store.one('SELECT count(*)::int AS n FROM cart_items WHERE cart_id = $1', [cart.id])).n,
  };
}
const ordersPlaced = async () => (await store.one('SELECT count(*)::int AS n FROM orders')).n;

describe('an order', { skip }, () => {
  for (const payment_method of ['cod', 'paystack']) {
    test(`paid by ${payment_method} needs every part, and spaces don't count`, async () => {
      const guest = await shopper();
      const before = await ordersPlaced();
      for (const [path, msg] of Object.entries(WORDS)) {
        for (const nothing of [undefined, null, '', '   ']) {
          const body = { payment_method, email: 'yaa@example.test', shipping_address: { ...address } };
          if (path === 'email') body.email = nothing;
          else body.shipping_address[path] = nothing;
          const res = await guest.order(body);
          assert.deepEqual([res.status, res.body], [400, { error: msg, details: [{ path, msg }] }], `${path}: ${JSON.stringify(nothing)}`);
        }
      }
      // Nothing was ordered, and the bag is still there for the next try.
      assert.deepEqual([await ordersPlaced() - before, await guest.stock(), await guest.inBag()], [0, 5, 1]);
      const res = await guest.order({ payment_method, email: 'yaa@example.test', shipping_address: address });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal(await guest.stock(), 4);
    });
  }

  test('without anything is told about all of it at once', async () => {
    const guest = await shopper();
    for (const shipping_address of [undefined, null, {}, [], 'Ring Road, Accra', 12]) {
      const res = await guest.order({ payment_method: 'cod', shipping_address });
      assert.deepEqual([res.status, res.body], [400, { error: WORDS.email, details: everything }], JSON.stringify(shipping_address));
    }
  });

  test('needs an email and a phone number that can work', async () => {
    const guest = await shopper();
    const refused = async (email, phone) => (await guest.order({ payment_method: 'cod', email, shipping_address: { ...address, phone } })).body.details;
    for (const email of ['yaa', 'yaa@example', '@example.test', 'yaa asare@example.test', 'yaa@example.test, kofi@example.test']) {
      assert.deepEqual(await refused(email, address.phone), [{ path: 'email', msg: "That email address doesn't look right." }], email);
    }
    for (const phone of ['024', '0244 1234', 'call me', '+233']) {
      assert.deepEqual(await refused('yaa@example.test', phone), [{ path: 'phone', msg: 'That phone number looks too short.' }], phone);
    }
    // Ghana numbers however they're written, two at once, and one from abroad.
    for (const phone of ['024 412 3456', '+233 24 412 3456', '244123456', '0244123456 / 0201112222', '+44 7700 900123']) {
      const res = await guest.order({ payment_method: 'cod', email: 'yaa@example.test', shipping_address: { ...address, phone } });
      assert.deepEqual([res.status, res.body.shipping_address?.phone], [201, phone]);
      await guest.fill();
    }
  });

  test('is kept without the spaces around what was typed', async () => {
    const guest = await shopper();
    const spaced = Object.fromEntries(Object.entries(address).map(([part, value]) => [part, `  ${value} `]));
    const { status, body } = await guest.order({ payment_method: 'cod', email: ' yaa@example.test ', shipping_address: { ...spaced, line2: 'Flat 2' } });
    assert.equal(status, 201, JSON.stringify(body));
    const { email, shipping_address } = await store.orderRow(body.id);
    assert.deepEqual([email, shipping_address], ['yaa@example.test', { ...address, line2: 'Flat 2' }]);
  });

  test("without an email goes to the account's address, for somebody signed in", async () => {
    const user = await store.customer();
    const customer = await shopper(user);
    for (const email of [undefined, '', ' ']) {
      const { status, body } = await customer.order({ payment_method: 'cod', email, shipping_address: address });
      assert.deepEqual([status, body.email], [201, user.email]);
      await customer.fill();
    }
    // Another one they typed is used as it is.
    const { body } = await customer.order({ payment_method: 'cod', email: 'office@example.test', shipping_address: address });
    assert.equal(body.email, 'office@example.test');
  });
});

describe('the address book', { skip }, () => {
  const book = async (user) => (await store.db.query('SELECT name, line1, city, state, phone, is_default FROM addresses WHERE user_id = $1 ORDER BY id', [user.id])).rows;
  const save = (user, { name, line1, city, state = null, phone = null, is_default = false }) => store.db.query(
    'INSERT INTO addresses (user_id, label, name, line1, city, state, phone, is_default) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [user.id, 'Home', name, line1, city, state, phone, is_default],
  );
  async function orderTo(user, to) {
    const { status, body } = await (await shopper(user)).order({ payment_method: 'cod', shipping_address: to });
    assert.equal(status, 201, JSON.stringify(body));
  }

  test('gets the first address, and not the same one twice', async () => {
    const user = await store.customer();
    await orderTo(user, address);
    await orderTo(user, { ...address, line1: address.line1.toUpperCase() });
    assert.deepEqual(await book(user), [{ ...address, is_default: true }]);
  });

  test('completes a saved address that lacked its region or phone number', async () => {
    const { name, line1, city, state, phone } = address;
    for (const saved of [{}, { state: '', phone: '' }, { phone }, { state }]) {
      const user = await store.customer();
      await save(user, { name, line1: `${line1} `, city, ...saved, is_default: true });
      await orderTo(user, address);
      assert.deepEqual(await book(user), [{ ...address, line1: `${line1} `, is_default: true }], JSON.stringify(saved));
    }
  });

  test('leaves what was saved alone, and adds a new place or number', async () => {
    const user = await store.customer();
    await save(user, { ...address, state: 'Accra Region', is_default: true });
    await save(user, { ...address, phone: null, line1: '3 Palm Street' });
    await orderTo(user, address);
    await orderTo(user, { ...address, phone: '0201112222' });
    await orderTo(user, { ...address, line1: '9 Beach Road' });
    assert.deepEqual((await book(user)).map((a) => [a.line1, a.state, a.phone, a.is_default]), [
      [address.line1, 'Accra Region', address.phone, true],
      ['3 Palm Street', address.state, null, false],
      [address.line1, address.state, '0201112222', false],
      ['9 Beach Road', address.state, address.phone, false],
    ]);
  });

  test('with the same place twice, once without a number, fills in neither', async () => {
    const user = await store.customer();
    await save(user, { ...address, phone: null });
    await save(user, address);
    await orderTo(user, address);
    assert.deepEqual((await book(user)).map((a) => a.phone), [null, address.phone]);
  });
});
