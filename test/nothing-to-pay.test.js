// test/nothing-to-pay.test.js
//
// An order its customer's store credit or points pay for completely. There's
// nothing to open a payment page for and no cash to collect, so it's paid as
// soon as it's placed. What it was paid with can go back too: the whole order,
// or a return of something in it.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { skipReason } from './support/testdb.js';
import { address, openStore } from './support/store.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
before(async () => { if (!skip) store = await openStore(`urbanpulse_test_nothing_to_pay_${process.pid}`); });
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => {
  if (skip) return;
  await store.paused(); // the last test's messages are sent
  await store.fresh();
});

// Two at GH₵ 200, delivery GH₵ 30 and VAT of GH₵ 50: GH₵ 480.
const CREDIT = { apply_store_credit_ghs: 480 };
const place = (user, thing, body) => store.placeOrder({ user, variantId: thing.variantId, payment_method: 'paystack', ...body });
const left = async ({ id }) => {
  const u = await store.one('SELECT store_credit_ghs, loyalty_points FROM users WHERE id = $1', [id]);
  return { credit: Number(u.store_credit_ghs), points: u.loyalty_points };
};
const inBag = async (user) => (await store.one('SELECT count(*)::int AS n FROM cart_items WHERE cart_id IN (SELECT id FROM carts WHERE user_id = $1)', [user.id])).n;
const paidAs = async (order) => {
  const row = await store.orderRow(order.id);
  return [row.payment_status, row.status, row.payment_method, Number(row.total)];
};
const refund = (order) => store.admin('POST', `/orders/${order.id}/refund`);
const byHand = (order, amount_ghs, method = 'store_credit') =>
  store.admin('POST', `/orders/${order.id}/manual-refund`, { amount_ghs, method, reason: 'Test' });

// A return of one of the order's items that has arrived at the store.
let returns = 0;
async function returned(order, resolution = 'refund') {
  const [item] = await store.lines(order.id);
  const { id } = await store.one(
    `INSERT INTO returns (order_id, user_id, rma_number, status, resolution) VALUES ($1, $2, $3, 'received', $4) RETURNING id`,
    [order.id, order.user_id, `RMA-NTP-${returns += 1}`, resolution],
  );
  await store.db.query('INSERT INTO return_items (return_id, order_item_id, variant_id, quantity) VALUES ($1, $2, $3, 1)', [id, item.id, item.variant_id]);
  return id;
}
const refundReturn = (id, refund_amount_ghs) => store.admin('POST', `/returns/${id}/refund`, { refund_amount_ghs, restock: true });

describe('an order with nothing left to pay', { skip }, () => {
  for (const [name, payment_method] of [['paying online', 'paystack'], ['cash on delivery', 'cod']]) {
    test(`(${name}) is paid as soon as it's placed`, async () => {
      const [tee, user] = [await store.product(), await store.customer({ credit: 500 })];
      const order = await place(user, tee, { ...CREDIT, payment_method });

      assert.deepEqual([order.payment_status, order.status], ['paid', 'processing'], 'and the page is told so');
      assert.equal(order.awaiting_confirmation, undefined);
      // Not cash on delivery: there's none to collect.
      assert.deepEqual(await paidAs(order), ['paid', 'processing', 'paystack', 0]);
      assert.deepEqual(await store.history(order.id), [
        { status: 'paid', note: 'Paid with store credit' }, { status: 'processing', note: null },
      ]);
      assert.deepEqual(store.paystack.links, [], 'no payment page');
      assert.deepEqual([await store.stockOf(tee.variantId), await inBag(user)], [8, 0]);
      // 1 point for every GH₵ 10 of goods, as for any order.
      assert.deepEqual(await left(user), { credit: 20, points: 40 });

      await store.paused();
      const [mail, ...more] = store.mail.to(user.email);
      assert.equal(more.length, 0);
      assert.match(mail.body, /Store credit: − GH₵ 480\.00\s+Total: GH₵ 0\.00/);
      assert.doesNotMatch(mail.body, /cash/i);
      assert.deepEqual(store.sms.sent.filter((s) => s.to.endsWith(order.phone.slice(1))).map((s) => s.message),
        [`UrbanPulse: Order ${order.order_number} is confirmed, with nothing left to pay. Thank you!`]);
    });
  }

  test('can be paid for with points, or with both', async () => {
    const tee = await store.product();
    const withPoints = await store.customer({ points: 5000 });
    const order = await place(withPoints, tee, { apply_loyalty_points: 4800 });
    assert.deepEqual(await paidAs(order), ['paid', 'processing', 'paystack', 0]);
    assert.equal((await store.history(order.id))[0].note, 'Paid with points');
    assert.deepEqual(await left(withPoints), { credit: 0, points: 240 });

    const withBoth = await store.customer({ credit: 100, points: 4000 });
    const second = await place(withBoth, tee, { apply_store_credit_ghs: 100, apply_loyalty_points: 3800 });
    assert.equal((await store.history(second.id))[0].note, 'Paid with store credit and points');
    await store.paused();
    assert.match(store.mail.to(withPoints.email)[0].body, /VAT[^\n]*\nPoints redeemed: − GH₵ 480\.00\nTotal: GH₵ 0\.00/);
    assert.match(store.mail.to(withBoth.email)[0].body, /Store credit: − GH₵ 100\.00\nPoints redeemed: − GH₵ 380\.00\nTotal: GH₵ 0\.00/);
  });

  test("less than 10 pesewas isn't charged: Paystack doesn't take that little", async () => {
    // VAT makes it GH₵ 168.75, and points come at 10 pesewas each.
    await store.fresh({ shipping_standard_ghs: 0 });
    const cap = await store.product({ price: 150 });
    const user = await store.customer({ points: 5000 });
    const order = await place(user, cap, { qty: 1, apply_loyalty_points: 1687 });
    assert.deepEqual([Number(order.total), order.payment_status], [0, 'paid']);
    await store.paused();
    assert.match(store.mail.to(user.email)[0].body, /Points redeemed: − GH₵ 168\.70\nRounding: − GH₵ 0\.05\nTotal: GH₵ 0\.00/);

    const short = await store.customer({ credit: 168.66 });
    assert.equal((await place(short, cap, { qty: 1, apply_store_credit_ghs: 168.66 })).payment_status, 'paid');
    // 10 pesewas is a payment.
    const shorter = await store.customer({ credit: 168.65 });
    const unpaid = await place(shorter, cap, { qty: 1, apply_store_credit_ghs: 168.65 });
    assert.deepEqual([Number(unpaid.total), unpaid.payment_status, unpaid.status], [0.1, 'unpaid', 'pending']);
  });

  test('placed again, at the same moment or because the answer got lost, is one order, and the customer is told once', async () => {
    const [tee, user] = [await store.product(), await store.customer({ credit: 960 })];
    const { attempt_token } = (await store.call('POST', '/api/orders/attempts')).body;
    const cart = await store.one('INSERT INTO carts (user_id) VALUES ($1) RETURNING id', [user.id]);
    await store.db.query('INSERT INTO cart_items (cart_id, variant_id, quantity) VALUES ($1, $2, 2)', [cart.id, tee.variantId]);
    const press = () => store.call('POST', '/api/orders', {
      token: user.token, body: { email: user.email, payment_method: 'paystack', shipping_address: address, ...CREDIT, attempt_token },
    });
    const answers = [...await Promise.all([press(), press(), press()]), await press()];
    assert.deepEqual(answers.map((res) => res.status).sort(), [200, 200, 200, 201]);
    assert.equal(new Set(answers.map(({ body }) => body.id)).size, 1);
    assert.deepEqual(answers.map(({ body }) => body.payment_status), ['paid', 'paid', 'paid', 'paid']);
    await store.paused();
    assert.deepEqual([(await left(user)).credit, store.mail.to(user.email).length], [480, 1]);
  });

  test("takes the place of the last one, whose credit it's paid with", async () => {
    const [tee, user] = [await store.product(), await store.customer({ credit: 480 })];
    const last = await place(user, tee, { apply_store_credit_ghs: 400 });
    assert.equal(last.payment_status, 'unpaid');
    const order = await place(user, tee, { ...CREDIT, replaces: last.id });
    assert.deepEqual([order.payment_status, (await store.orderRow(last.id)).status], ['paid', 'cancelled']);
    assert.deepEqual([(await left(user)).credit, await store.stockOf(tee.variantId)], [0, 8]);
  });

  test('changes nothing for an order with something left to pay', async () => {
    const [tee, user] = [await store.product(), await store.customer({ credit: 400 })];
    const cash = await place(user, tee, { apply_store_credit_ghs: 200, payment_method: 'cod' });
    assert.deepEqual(await paidAs(cash), ['unpaid', 'awaiting_confirmation', 'cod', 280]);
    const online = await place(user, tee, { apply_store_credit_ghs: 200 });
    assert.deepEqual(await paidAs(online), ['unpaid', 'pending', 'paystack', 280]);
    await store.paused();
    assert.deepEqual([store.mail.sentTo, store.sms.sent], [[], []]);
  });

  test('has a receipt', async () => {
    const user = await store.customer({ credit: 480 });
    const order = await place(user, await store.product(), CREDIT);
    const { status, body } = await store.call('GET', `/api/orders/${order.id}/receipt.pdf`, { token: user.token });
    assert.deepEqual([status, body.subarray(0, 5).toString()], [200, '%PDF-']);
  });
});

describe('refunding an order that was paid with store credit or points', { skip }, () => {
  test('gives them back at once, with the stock, and takes back what it earned', async () => {
    const [tee, user] = [await store.product(), await store.customer({ credit: 100, points: 4000 })];
    const order = await place(user, tee, { apply_store_credit_ghs: 100, apply_loyalty_points: 3800 });
    assert.deepEqual(await left(user), { credit: 0, points: 240 });
    await store.paused();
    store.mail.reset();

    const res = await refund(order);
    assert.deepEqual([res.status, res.body.payment_status, res.body.status], [200, 'refunded', 'refunded'], JSON.stringify(res.body));
    assert.deepEqual(await left(user), { credit: 100, points: 4000 });
    assert.equal(await store.stockOf(tee.variantId), 10);
    assert.deepEqual(store.paystack.refunds, [], 'nothing goes through Paystack');
    assert.deepEqual((await store.history(order.id)).at(-1),
      { status: 'refunded', note: 'GH₵ 100.00 of store credit and 3800 points are back in your account' });
    await store.paused();
    const [mail] = store.mail.to(user.email);
    assert.match(mail.body, /GH₵ 100\.00 of store credit and 3800 points are back in your account/);
    assert.doesNotMatch(mail.body, /business days/);
    const { body: points } = await store.call('GET', '/api/loyalty/ledger', { token: user.token });
    assert.ok(points.entries.some((e) => e.label === `Back from order #${order.order_number} · +3800 pts`), JSON.stringify(points.entries));

    // Once.
    assert.equal((await refund(order)).status, 400);
    assert.equal((await byHand(order, 1)).status, 400);
    assert.deepEqual([await left(user), await store.stockOf(tee.variantId)], [{ credit: 100, points: 4000 }, 10]);
  });

  test('clicked twice at once gives back once', async () => {
    const [tee, user] = [await store.product(), await store.customer({ credit: 480 })];
    const order = await place(user, tee, CREDIT);
    const answers = await Promise.all([refund(order), refund(order)]);
    assert.deepEqual(answers.map((res) => res.status).sort(), [200, 400]);
    assert.deepEqual([(await left(user)).credit, await store.stockOf(tee.variantId)], [480, 10]);
  });

  for (const resolution of ['refund', 'store_credit']) {
    test(`something returned from it (${resolution}) goes back as store credit, and the rest only once`, async () => {
      const [tee, user] = [await store.product(), await store.customer({ credit: 480 })];
      const order = await place(user, tee, CREDIT);
      const back = await returned(order, resolution);

      const tooMuch = await refundReturn(back, 480.01);
      assert.deepEqual([tooMuch.status, tooMuch.body.error], [400, 'Refund amount exceeds maximum of GH₵ 480.00 for this order']);
      const res = await refundReturn(back, 225);
      assert.deepEqual([res.status, res.body.status, res.body.resolution], [200, 'refunded', 'store_credit'], JSON.stringify(res.body));
      assert.deepEqual([(await left(user)).credit, await store.stockOf(tee.variantId)], [225, 9]);
      await store.paused();
      assert.match(store.mail.to(user.email).at(-1).body, /A store credit of GH₵ 225\.00 has been issued/);

      assert.equal((await byHand(order, 255.01)).status, 400);
      assert.equal((await refund(order)).status, 200);
      assert.deepEqual([(await left(user)).credit, await store.stockOf(tee.variantId)], [480, 10]);
    });
  }

  test('a return from an order paid with points gives store credit, and the rest comes back as points', async () => {
    const [tee, user] = [await store.product(), await store.customer({ credit: 100, points: 3800 })];
    const order = await place(user, tee, { apply_store_credit_ghs: 100, apply_loyalty_points: 3800 });
    assert.equal((await refundReturn(await returned(order), 225)).status, 200);
    assert.deepEqual(await left(user), { credit: 225, points: 0 });
    // GH₵ 225 of the 480 has gone back: all of the credit, and 1250 points' worth.
    assert.equal((await refund(order)).status, 200);
    assert.deepEqual(await left(user), { credit: 225, points: 2550 });
  });

  test('a manual refund goes to store credit, up to what was paid, and not to money', async () => {
    const [tee, user] = [await store.product(), await store.customer({ credit: 480 })];
    const order = await place(user, tee, CREDIT);
    for (const method of ['manual_cash', 'paystack']) {
      const { status, body } = await byHand(order, 100, method);
      assert.equal(status, 400);
      assert.match(body.error, /paid with store credit or points/);
    }
    assert.equal((await byHand(order, 480.01)).status, 400);
    assert.equal((await byHand(order, 480)).status, 200);
    assert.equal((await left(user)).credit, 480);
    const { body: credit } = await store.call('GET', '/api/referrals/ledger', { token: user.token });
    assert.deepEqual(credit.map((e) => [e.reason, e.amount_ghs]).sort(), [['Applied to order', -480], ['Refund', 480]]);
    const { status, body } = await refund(order);
    assert.deepEqual([status, body.error], [400, 'This order has already been refunded in full']);
  });

  test("one that a discount made free, a guest's say, has nothing to give back but its stock", async () => {
    await store.fresh({ tax_rate_percent: 0, shipping_standard_ghs: 0 });
    await store.db.query("INSERT INTO coupons (code, type, value) VALUES ('ALLFREE', 'percentage', 100)");
    const tee = await store.product();
    const order = await place(undefined, tee, { coupon_code: 'ALLFREE' });
    assert.deepEqual([order.payment_status, (await store.history(order.id))[0].note], ['paid', 'Nothing to pay']);
    await store.paused();
    assert.match(store.mail.to(order.email)[0].body, /Discount: − GH₵ 400\.00\nTotal: GH₵ 0\.00/);
    store.mail.reset();
    assert.equal((await refund(order)).status, 200);
    assert.deepEqual((await store.history(order.id)).at(-1), { status: 'refunded', note: null });
    await store.paused();
    assert.deepEqual([await store.stockOf(tee.variantId), store.mail.sentTo], [10, []]);
  });
});

describe('an order partly paid with store credit', { skip }, () => {
  // GH₵ 400 of it with credit, GH₵ 80 through Paystack.
  async function partlyPaid() {
    const [tee, user] = [await store.product(), await store.customer({ credit: 400 })];
    const order = await store.paidOrder({ user, variantId: tee.variantId, apply_store_credit_ghs: 400 });
    return { tee, user, order };
  }

  test('no more goes back as money than was paid in money, and the admin is told where the rest can go', async () => {
    const { user, order } = await partlyPaid();
    const back = await returned(order);
    const { status, body } = await refundReturn(back, 225);
    assert.equal(status, 400);
    assert.equal(body.error, "Refund amount exceeds maximum of GH₵ 80.00 for this order. GH₵ 400.00 was paid with store credit or points: "
      + "give that back as store credit, with Manual refund on the order's page");
    assert.equal((await refundReturn(back, 80)).status, 200);
    assert.equal((await byHand(order, 145)).status, 200);
    assert.deepEqual([store.paystack.refunds.map((r) => r.amount), (await left(user)).credit], [[8000], 145]);
  });

  test('a return for store credit comes out of the credit, and the rest goes back as it was paid, once', async () => {
    const { tee, user, order } = await partlyPaid();
    assert.equal((await refundReturn(await returned(order, 'store_credit'), 225)).status, 200);
    assert.equal((await left(user)).credit, 225);
    assert.equal((await refund(order)).status, 200);
    assert.deepEqual([store.paystack.refunds.map((r) => r.amount), (await left(user)).credit, await store.stockOf(tee.variantId)], [[8000], 400, 10]);
    // Nothing is left, as money or as credit.
    for (const method of ['store_credit', 'manual_cash']) assert.equal((await byHand(order, 1, method)).status, 400);
  });

  test('store credit given back for more than was paid with it comes out of the money', async () => {
    const { user, order } = await partlyPaid();
    assert.equal((await byHand(order, 430)).status, 200);
    assert.equal((await byHand(order, 51, 'manual_cash')).status, 400);
    assert.equal((await refund(order)).status, 200);
    assert.deepEqual([store.paystack.refunds.map((r) => r.amount), (await left(user)).credit], [[5000], 430]);
  });

  test('and partly with cash: the cash goes back by hand, and then the rest', async () => {
    const [tee, user] = [await store.product(), await store.customer({ credit: 200 })];
    const order = await place(user, tee, { payment_method: 'cod', apply_store_credit_ghs: 200 });
    // Nothing but the cash counts until it's collected: cancelling gives the credit back.
    assert.equal((await byHand(order, 281)).status, 400);
    for (const step of ['confirm-cod', 'mark-paid']) assert.equal((await store.admin('POST', `/orders/${order.id}/${step}`)).status, 200);
    const { status, body } = await refund(order);
    assert.deepEqual([status, body.error], [400, "This order wasn't paid through Paystack — use Manual refund on its page instead"]);
    assert.equal((await byHand(order, 280, 'manual_cash')).status, 200);
    assert.equal((await refund(order)).status, 200);
    assert.deepEqual([(await left(user)).credit, await store.stockOf(tee.variantId)], [200, 10]);
  });

  test('the admin sees what came off its price, also once that has gone back', async () => {
    const [tee, user] = [await store.product(), await store.customer({ credit: 100, points: 1000 })];
    const cameOff = [['Store credit', 100], ['Points redeemed', 100]];
    const seen = async (order) => (await store.admin('GET', `/orders/${order.id}`)).body.came_off;
    const using = { apply_store_credit_ghs: 100, apply_loyalty_points: 1000 };

    const cancelled = await place(user, tee, { ...using, payment_method: 'cod' });
    assert.deepEqual(await seen(cancelled), cameOff);
    assert.equal((await store.admin('POST', `/orders/${cancelled.id}/cancel-cod`)).status, 200);
    assert.deepEqual([await seen(cancelled), await left(user)], [cameOff, { credit: 100, points: 1000 }]);

    const refunded = await store.paidOrder({ user, variantId: tee.variantId, ...using });
    assert.equal((await refund(refunded)).status, 200);
    assert.deepEqual(await seen(refunded), cameOff);
    assert.deepEqual(await seen(await place(await store.customer(), tee)), []);

    // Points count for what they were worth at the time, and what isn't any of
    // these is a total the admin changed.
    assert.equal((await store.admin('PUT', '/settings', { key: 'loyalty_redeem_rate_ghs', value: 0.05 })).status, 200);
    assert.deepEqual(await seen(refunded), cameOff);
    const changed = await store.paidOrder({ variantId: tee.variantId });
    assert.equal((await store.admin('PUT', `/orders/${changed.id}/edit`, { reason: 'Agreed on the phone', total_override: 450 })).status, 200);
    assert.deepEqual(await seen(changed), [['Adjustment', 30]]);
  });

  test('its confirmation, sent again, says what paid for it', async () => {
    const [tee, user] = [await store.product(), await store.customer({ credit: 100, points: 1000 })];
    await store.paidOrder({ user, variantId: tee.variantId, apply_store_credit_ghs: 100, apply_loyalty_points: 1000 });
    store.mail.reset();
    assert.equal((await store.admin('POST', `/customers/${user.id}/resend-confirmation`)).status, 200);
    assert.match(store.mail.to(user.email)[0].body, /Store credit: − GH₵ 100\.00\nPoints redeemed: − GH₵ 100\.00\nTotal: GH₵ 280\.00/);
  });

  test('once its money has gone back, the rest can too', async () => {
    const { tee, user, order } = await partlyPaid();
    assert.equal((await byHand(order, 80, 'paystack')).status, 200);
    assert.equal((await refund(order)).status, 200);
    assert.deepEqual([store.paystack.refunds.map((r) => r.amount), (await left(user)).credit, await store.stockOf(tee.variantId)], [[8000], 400, 10]);
    assert.equal((await store.orderRow(order.id)).payment_status, 'refunded');
  });
});
