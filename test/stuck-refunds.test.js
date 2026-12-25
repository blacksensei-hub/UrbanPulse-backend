// test/stuck-refunds.test.js
//
// Refunds that don't go smoothly, of every kind that goes through Paystack
// (src/utils/paystackRefunds.js): Paystack doesn't answer, the server stops
// halfway, or Paystack gives up on a refund it had accepted. Each time the
// store has to hear about it and the customer has to get their money, once.
// Refunds Paystack refuses are in order-expiry.test.js and money-back.test.js.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

import { skipReason } from './support/testdb.js';
import { letGo } from './support/paystackRefunds.js';
import { openStore } from './support/store.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
let lookAgain;
before(async () => {
  if (skip) return;
  store = await openStore(`urbanpulse_test_stuck_refunds_${process.pid}`);
  ({ lookAgain } = await import('../src/middleware/releaseOverdue.js'));
});
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => { if (!skip) await store.fresh(); });

// ── What can happen to a refund ──────────────────────────────────────
const NEVER_ARRIVES = { refundArrives: false, refundAnswer: 'is lost' };
const ANSWER_IS_LOST = { refundAnswer: 'is lost' };
const ALL_IS_WELL = { refundArrives: true, refundAnswer: 'comes', refundListDown: false };
const paystack = (how) => Object.assign(store.paystack, how);

// The four kinds. Each has an order ready to be refunded, and `refund` gives
// what the admin who asked for it was told, if one did. `done` and `waits` are
// the order's status and its payment's, once refunded and until then.
const KINDS = {
  'a payment for a cancelled order': async () => {
    const [user, { variantId }] = [await store.customer(), await store.product()];
    const order = await store.placeOrder({ variantId, user, payment_method: 'paystack' });
    await store.admin('PUT', `/orders/${order.id}/status`, { status: 'cancelled' });
    return {
      order, user, amount: Number(order.total), reason: /^Paid after the order was cancelled/,
      refund: async () => { await store.pay(order); },
      done: ['cancelled', 'refunded'], waits: ['cancelled', 'refund_failed'], isTold: true,
    };
  },
  'a whole order': async () => {
    const [user, { variantId }] = [await store.customer(), await store.product()];
    const order = await store.paidOrder({ variantId, user });
    return {
      order, user, amount: Number(order.total), reason: /^Full refund/,
      refund: () => store.admin('POST', `/orders/${order.id}/refund`),
      done: ['refunded', 'refunded'], waits: ['refunded', 'refund_failed'], isTold: true,
    };
  },
  'part of an order': async () => {
    const [user, { variantId }] = [await store.customer(), await store.product()];
    const order = await store.paidOrder({ variantId, user });
    return {
      order, user, amount: 50, reason: /^Late delivery$/,
      refund: () => store.admin('POST', `/orders/${order.id}/manual-refund`, { amount_ghs: 50, method: 'paystack', reason: 'Late delivery' }),
      done: ['processing', 'paid'], waits: ['processing', 'paid'], isTold: false, // the admin tells them
    };
  },
  'a return': async () => {
    const [user, { variantId }] = [await store.customer(), await store.product()];
    const order = await store.paidOrder({ variantId, user });
    await store.db.query("UPDATE orders SET status = 'delivered' WHERE id = $1", [order.id]);
    const [line] = await store.lines(order.id);
    const { body: ret } = await store.call('POST', '/api/returns', {
      token: user.token, body: { order_id: order.id, resolution: 'refund', items: [{ order_item_id: line.id, quantity: 1 }] },
    });
    await store.db.query("UPDATE returns SET status = 'received' WHERE id = $1", [ret.id]);
    return {
      order, user, variantId, returnId: ret.id, amount: 60, reason: new RegExp(`^Return ${ret.rma_number}$`),
      refund: () => store.admin('POST', `/returns/${ret.id}/refund`, { refund_amount_ghs: 60, restock: true }),
      done: ['delivered', 'paid'], waits: ['delivered', 'paid'], isTold: true,
    };
  },
};
const { 'a payment for a cancelled order': latePayment, 'a whole order': wholeOrder, 'part of an order': partOfOrder, 'a return': aReturn } = KINDS;

// ── What the store and the customer see ──────────────────────────────
const waitingFor = async (order) =>
  (await store.admin('GET', '/today')).body.queues.payments_to_refund.filter(({ id }) => id === order.id);
// A retry right after no answer is refused, so these come a minute later.
const retryNow = ({ id, refund_id }) => store.admin('POST', `/orders/${id}/retry-refund`, { refund_id });
const aMinutePasses = ({ refund_id }) =>
  store.db.query("UPDATE order_edits SET created_at = created_at - INTERVAL '1 minute' WHERE id = $1", [refund_id]);
async function retry(row) {
  await aMinutePasses(row);
  return retryNow(row);
}
const standing = async ({ id }) => {
  const { status, payment_status: payment } = await store.orderRow(id);
  return [status, payment];
};
// Once every email that goes out behind an answer has left. (While a request is
// held up, none is on its way: jobs send theirs before they finish.)
async function emailsTo(address, subject) {
  if (!store.paystack.held.length) await store.paused();
  return store.mail.to(address).filter((email) => subject.test(email.subject)).length;
}
const emailsToShop = ({ order_number: number }) => emailsTo('shop@example.test', new RegExp(`^Refund needed for order ${number}`));
const emailsToCustomer = ({ email }) => emailsTo(email, /^Refund processed|Your_refund_of/);
// The customer reads their order's history, and what goes wrong isn't for them.
async function nothingInHistory({ id }) {
  for (const { status, note } of await store.history(id)) {
    assert.doesNotMatch(`${status} ${note}`, /fail|answer|balance|account details/i);
  }
}
const pesewas = (amount) => Math.round(amount * 100);
const sentBack = (order, ...amounts) => amounts.map((amount) => ({ transaction: order.order_number, amount: pesewas(amount) }));

async function until(true_) {
  for (let tries = 0; !(await true_()); tries += 1) {
    if (tries > 250) throw new Error('It never happened');
    await sleep(20);
  }
}

// ── No answer ────────────────────────────────────────────────────────
describe("a refund Paystack doesn't answer", { skip, timeout: 60_000 }, () => {
  for (const [what, ready] of Object.entries(KINDS)) {
    test(`${what}: it waits on the Today page, the store is emailed, and a retry sends it`, async () => {
      const { order, user, amount, reason, refund, done, waits, isTold } = await ready();
      paystack(NEVER_ARRIVES);
      const answer = await refund();
      if (answer) {
        assert.equal(answer.status, 502);
        assert.match(answer.body.error, /^Paystack: No answer, so this refund may or may not have gone through\..* Today page\.$/);
      }
      const [row, ...more] = await waitingFor(order);
      assert.deepEqual([Number(row.amount_ghs), row.customer_email, more], [amount, user.email, []]);
      assert.match(row.reason, reason);
      assert.match(row.error, /^No answer, so this refund may or may not have gone through\./);
      assert.deepEqual([await standing(order), await emailsToShop(order), await emailsToCustomer(user)], [waits, 1, 0]);
      await nothingInHistory(order);

      paystack(ALL_IS_WELL);
      const { status, body } = await retry(row);
      assert.equal(status, 200, JSON.stringify(body));
      assert.deepEqual(store.paystack.refunds, sentBack(order, amount));
      assert.deepEqual([await waitingFor(order), await standing(order)], [[], done]);
      assert.deepEqual([await emailsToShop(order), await emailsToCustomer(user)], [1, isTold ? 1 : 0]);
      await nothingInHistory(order);
    });

    test(`${what}: if Paystack has it all the same, that's found out straight away`, async () => {
      const { order, user, amount, refund, done, isTold } = await ready();
      paystack(ANSWER_IS_LOST);
      const answer = await refund();
      if (answer) assert.equal(answer.status, 200, JSON.stringify(answer.body));
      assert.deepEqual(store.paystack.refunds, sentBack(order, amount));
      assert.deepEqual([await waitingFor(order), await standing(order)], [[], done]);
      assert.deepEqual([await emailsToShop(order), await emailsToCustomer(user)], [0, isTold ? 1 : 0]);
    });

    test(`${what}: a retry sends nothing until it's known whether Paystack has it`, async () => {
      const { order, user, amount, refund, done, waits, isTold } = await ready();
      paystack({ ...ANSWER_IS_LOST, refundListDown: true });
      await refund();
      const [row] = await waitingFor(order);
      paystack({ refundAnswer: 'comes' });
      const early = await retry(row);
      assert.deepEqual([early.status, /^Paystack: No answer/.test(early.body.error)], [502, true]);
      assert.deepEqual([(await waitingFor(order)).length, await standing(order)], [1, waits]);

      paystack(ALL_IS_WELL);
      assert.equal((await retry(row)).status, 200);
      assert.deepEqual(store.paystack.refunds, sentBack(order, amount), 'once');
      assert.deepEqual([await waitingFor(order), await standing(order)], [[], done]);
      assert.deepEqual([await emailsToShop(order), await emailsToCustomer(user)], [1, isTold ? 1 : 0]);
    });
  }

  test('a retry waits a minute, as Paystack may still be working on it', async () => {
    const { order, refund, amount } = await partOfOrder();
    paystack(NEVER_ARRIVES);
    await refund();
    paystack(ALL_IS_WELL);
    const [row] = await waitingFor(order);
    const early = await retryNow(row);
    assert.deepEqual([early.status, early.body.error], [400, 'Paystack may still be working on this refund. Give it a minute, then try again.']);
    assert.deepEqual([store.paystack.refunds, await waitingFor(order)], [[], [row]]);
    assert.equal((await retry(row)).status, 200);
    assert.deepEqual(store.paystack.refunds, sentBack(order, amount));

    // Once it has said no, there's nothing to wait for.
    paystack({ refuseRefund: 'Refund declined: insufficient balance' });
    const late = await latePayment();
    await late.refund();
    paystack({ refuseRefund: null });
    const [refused] = await waitingFor(late.order);
    assert.equal((await retryNow(refused)).status, 200);
  });

  test('what a whole order held goes back once: stock, store credit and points', async () => {
    const [user, { variantId }] = [await store.customer({ credit: 40, points: 300 }), await store.product()];
    const order = await store.paidOrder({ variantId, user, apply_store_credit_ghs: 40, apply_loyalty_points: 200 });
    const holds = async () => {
      const { store_credit_ghs: credit, loyalty_points: points } = await store.one('SELECT * FROM users WHERE id = $1', [user.id]);
      return [await store.stockOf(variantId), Number(credit), points];
    };
    paystack(NEVER_ARRIVES);
    await store.admin('POST', `/orders/${order.id}/refund`);
    assert.deepEqual(await holds(), [10, 40, 300]);
    paystack(ALL_IS_WELL);
    const [row] = await waitingFor(order);
    assert.equal((await retry(row)).status, 200);
    assert.deepEqual(await holds(), [10, 40, 300]);
  });

  test('a returned item is restocked once', async () => {
    const { order, variantId, refund } = await aReturn();
    const before = await store.stockOf(variantId);
    paystack(NEVER_ARRIVES);
    await refund();
    paystack(ALL_IS_WELL);
    const [row] = await waitingFor(order);
    await retry(row);
    assert.equal(await store.stockOf(variantId), before + 1);
  });

  test('Paystack reporting the payment again tries again too, and looks first', async () => {
    const { order, refund, amount, done } = await latePayment();
    paystack({ ...ANSWER_IS_LOST, refundListDown: true });
    await refund();
    paystack(ALL_IS_WELL);
    const paidAgain = () => store.paystackSays('charge.success', store.paystack.charges.get(order.order_number));
    await paidAgain();
    const [row] = await waitingFor(order);
    assert.ok(row, 'too soon');
    await aMinutePasses(row);
    await paidAgain();
    assert.deepEqual(store.paystack.refunds, sentBack(order, amount));
    assert.deepEqual([await waitingFor(order), await standing(order)], [[], done]);
  });

  test("a payment that already went back, say from Paystack's own pages, counts as refunded", async () => {
    const { order, amount, refund, done } = await latePayment();
    paystack({ refuseRefund: 'Refund declined: insufficient balance' });
    await refund();
    const [row] = await waitingFor(order);
    paystack({ refuseRefund: null });
    store.paystack.refundList.push({ transaction_reference: order.order_number, amount: pesewas(amount), status: 'processed', merchant_note: 'By the owner', createdAt: new Date().toISOString() });
    assert.equal((await retry(row)).status, 200);
    assert.deepEqual([store.paystack.refunds, await waitingFor(order), await standing(order)], [[], [], done]);
  });
});

// ── While one waits ──────────────────────────────────────────────────
describe('while a refund waits', { skip, timeout: 60_000 }, () => {
  test('no other refund of that order starts, and it counts once towards what was given back', async () => {
    const { order, refund } = await partOfOrder();
    paystack(NEVER_ARRIVES);
    await refund();
    const more = (amount, method = 'paystack') => store.admin('POST', `/orders/${order.id}/manual-refund`, { amount_ghs: amount, method, reason: 'More' });
    for (const answer of [await more(10), await more(10, 'store_credit'), await store.admin('POST', `/orders/${order.id}/refund`)]) {
      assert.equal(answer.status, 400);
      assert.match(answer.body.error, /A refund on this order hasn't gone through yet\. Finish that one on the Today page first\./);
    }
    paystack(ALL_IS_WELL);
    const [row] = await waitingFor(order);
    await retry(row);
    const left = Number(order.total) - 50;
    assert.equal((await more(left + 1)).status, 400);
    assert.equal((await more(left)).status, 200);
    assert.deepEqual(store.paystack.refunds, sentBack(order, 50, left));
  });

  test('nor while one is still being sent', async () => {
    const { order, refund } = await partOfOrder();
    paystack({ refundAnswer: 'is held' });
    const first = refund();
    await until(() => store.paystack.held.length);
    const second = await refund();
    assert.deepEqual([second.status, second.body.error], [400, 'A refund on this order is still being sent. Give it a minute, then try again.']);
    letGo(store.paystack);
    assert.equal((await first).status, 200);
    assert.deepEqual(store.paystack.refunds, sentBack(order, 50));
  });

  test("a refunded order stays closed: it can't be reopened or changed, and an old payment notice changes nothing", async () => {
    const { order, refund, waits } = await wholeOrder();
    paystack(NEVER_ARRIVES);
    await refund();
    const reopened = await store.admin('PUT', `/orders/${order.id}/status`, { status: 'processing' });
    assert.deepEqual([reopened.status, reopened.body.error], [400, 'A refunded order cannot be reopened — place a new order instead']);
    const [line] = await store.lines(order.id);
    const changed = await store.admin('PUT', `/orders/${order.id}/edit`, { reason: 'x', items: [{ id: line.id, quantity: 1 }] });
    assert.match(changed.body.error, /^This order was refunded and its stock put back/);
    await store.paystackSays('charge.success', store.paystack.charges.get(order.order_number));
    assert.deepEqual([await standing(order), (await waitingFor(order)).length], [waits, 1]);
  });

  for (const [what, ready] of Object.entries(KINDS)) {
    test(`${what} can be marked as refunded by hand, without asking Paystack`, async () => {
      const { order, refund, done } = await ready();
      paystack(NEVER_ARRIVES);
      await refund();
      paystack(ALL_IS_WELL);
      const [{ refund_id }] = await waitingFor(order);
      const { status, body } = await store.admin('POST', `/orders/${order.id}/refund-done`, { refund_id });
      assert.equal(status, 200, JSON.stringify(body));
      assert.deepEqual([store.paystack.refunds, await waitingFor(order), await standing(order)], [[], [], done]);
      const { after_value: { method }, admin_id: by, reason } = (await store.edits(order.id)).at(-1);
      assert.deepEqual([method, by, / \(refunded by hand\)$/.test(reason)], ['by_hand', store.adminId, true]);
      assert.equal((await store.admin('POST', `/orders/${order.id}/refund-done`, { refund_id })).status, 400, 'once');
    });
  }

  test('two of them on one order are finished one by one', async () => {
    const { order } = await partOfOrder();
    const refund = (amount) => store.admin('POST', `/orders/${order.id}/manual-refund`, { amount_ghs: amount, method: 'paystack', reason: `${amount} back` });
    await refund(30);
    await refund(20);
    for (const sent of store.paystack.refundList) await giveUpOn(sent);
    const rows = await waitingFor(order);
    assert.deepEqual(rows.map(({ reason }) => reason).sort(), ['20 back', '30 back']);
    await retry(rows.find(({ reason }) => reason === '20 back'));
    assert.deepEqual((await waitingFor(order)).map(({ reason }) => reason), ['30 back']);
    assert.deepEqual(store.paystack.refunds, sentBack(order, 30, 20, 20));
  });
});

// ── The server stops ─────────────────────────────────────────────────
// Paystack's answer is held back: as far as the store goes, the server that
// asked for it is gone. Afterwards it comes back to life, and mustn't do
// anything twice.
describe('a refund the server stopped in the middle of', { skip, timeout: 60_000 }, () => {
  async function stopped({ order, refund }, how = {}) {
    paystack({ refundArrives: false, ...how, refundAnswer: 'is held' });
    const answer = refund();
    await until(() => store.paystack.held.length);
    paystack({ refundArrives: true, refundAnswer: 'comes' });
    assert.equal((await store.edits(order.id)).at(-1).field, 'refunding');
    return { comesBack: async () => { letGo(store.paystack); return answer; } };
  }
  const minutesPass = (order, minutes) => store.db.query(
    "UPDATE order_edits SET created_at = created_at - make_interval(mins => $1) WHERE order_id = $2 AND field = 'refunding'", [minutes, order.id],
  );
  const dailyJob = async () => assert.equal((await store.runExpiry()).status, 200);

  for (const [what, ready] of Object.entries(KINDS)) {
    test(`${what}: after ten minutes it's sent after all, once`, async () => {
      const kind = await ready();
      const { order, user, amount, done, isTold } = kind;
      const { comesBack } = await stopped(kind);
      await minutesPass(order, 9);
      await dailyJob();
      assert.deepEqual(store.paystack.refunds, [], 'the server may still be at it');

      await minutesPass(order, 2);
      await dailyJob();
      const sent = async () => {
        assert.deepEqual(store.paystack.refunds, sentBack(order, amount));
        assert.deepEqual([await waitingFor(order), await standing(order)], [[], done]);
        assert.deepEqual([await emailsToShop(order), await emailsToCustomer(user)], [0, isTold ? 1 : 0]);
      };
      await sent();
      const answer = await comesBack();
      if (answer) assert.equal(answer.status, 200, JSON.stringify(answer.body));
      await sent();
    });
  }

  test('if Paystack had it already, nothing is sent again', async () => {
    const kind = await latePayment();
    const { comesBack } = await stopped(kind, { refundArrives: true });
    await minutesPass(kind.order, 11);
    await dailyJob();
    assert.deepEqual(store.paystack.refunds, sentBack(kind.order, kind.amount));
    assert.deepEqual([await standing(kind.order), await emailsToCustomer(kind.user)], [kind.done, 1]);
    await comesBack();
  });

  test("if it can't be sent then either, it waits on the Today page and the store is emailed", async () => {
    const kind = await wholeOrder();
    const { comesBack } = await stopped(kind);
    await minutesPass(kind.order, 11);
    paystack({ refuseRefund: 'Refund declined: insufficient balance' });
    await dailyJob();
    const [row] = await waitingFor(kind.order);
    assert.equal(row.error, 'Refund declined: insufficient balance');
    assert.deepEqual([await standing(kind.order), await emailsToShop(kind.order), await emailsToCustomer(kind.user)], [kind.waits, 1, 0]);
    const { status, body } = await comesBack();
    assert.deepEqual([status, body.error], [502, "Paystack: Refund declined: insufficient balance. You'll find it on the Today page."]);
    assert.equal(await emailsToShop(kind.order), 1);
  });

  test("a shopper's visit is enough: it doesn't wait for the daily job", async () => {
    const kind = await latePayment();
    const { comesBack } = await stopped(kind);
    await minutesPass(kind.order, 11);
    lookAgain();
    assert.equal((await store.call('GET', '/api/cart')).status, 200);
    await until(async () => (await standing(kind.order))[1] === 'refunded');
    assert.deepEqual([store.paystack.refunds, await standing(kind.order)], [sentBack(kind.order, kind.amount), kind.done]);
    await comesBack();
  });

  test('two runs at the same moment send it once', async () => {
    const kind = await partOfOrder();
    const { comesBack } = await stopped(kind);
    await minutesPass(kind.order, 11);
    await Promise.all([dailyJob(), dailyJob()]);
    assert.deepEqual(store.paystack.refunds, sentBack(kind.order, kind.amount));
    await comesBack();
  });

  test('one left behind before refunds were written down first is found too', async () => {
    const { order, refund, amount, user, done } = await latePayment();
    await refund();
    await store.db.query("UPDATE orders SET payment_status = 'refunding', paystack_reference = order_number WHERE id = $1", [order.id]);
    await store.db.query('DELETE FROM order_edits WHERE order_id = $1', [order.id]);
    paystack({ refunds: [], refundList: [] });
    store.mail.reset();
    await dailyJob();
    assert.deepEqual(store.paystack.refunds, sentBack(order, amount));
    assert.deepEqual([await standing(order), await emailsToCustomer(user)], [done, 1]);
  });
});

// ── Given up on later ────────────────────────────────────────────────
// What Paystack's notice about a refund holds. The amount can be text.
const notice = ({ transaction_reference, amount, status }) => ({
  status, transaction_reference, refund_reference: null, amount: String(amount), currency: 'GHS', processor: 'mobile_money', domain: 'test',
});
async function giveUpOn(sent) {
  sent.status = 'failed';
  await store.paystackSays('refund.failed', notice(sent));
}

describe('a refund that fails after Paystack accepted it', { skip, timeout: 60_000 }, () => {
  for (const [what, ready] of Object.entries(KINDS)) {
    test(`${what}: it waits on the Today page, and a retry sends it again`, async () => {
      const { order, user, amount, refund, done, waits, isTold } = await ready();
      await refund();
      const told = isTold ? 1 : 0;
      assert.deepEqual([await waitingFor(order), await standing(order), await emailsToCustomer(user)], [[], done, told]);

      const [sent] = store.paystack.refundList;
      await giveUpOn(sent);
      await store.paystackSays('refund.failed', notice(sent)); // Paystack can say so twice
      const [row, ...more] = await waitingFor(order);
      assert.deepEqual([Number(row.amount_ghs), row.error, more],
        [amount, "The refund didn't go through, and the money is back in your Paystack balance.", []]);
      assert.deepEqual([await standing(order), await emailsToShop(order)], [waits, 1]);
      await nothingInHistory(order);

      assert.equal((await retry(row)).status, 200);
      await store.paystackSays('refund.failed', notice(sent)); // or late
      assert.deepEqual(store.paystack.refunds, sentBack(order, amount, amount));
      assert.deepEqual([await waitingFor(order), await standing(order)], [[], done]);
      assert.deepEqual([await emailsToShop(order), await emailsToCustomer(user)], [1, told], 'they know already');
      const edits = (await store.edits(order.id)).filter(({ field }) => /refund/.test(field));
      assert.equal(edits.length, 1, 'one refund, however often it was tried');
    });
  }

  test("even before the store heard it was accepted", async () => {
    const { order, user, refund } = await wholeOrder();
    paystack({ onRefund: giveUpOn });
    const answer = await refund();
    assert.deepEqual([answer.status, /^Paystack: The refund didn't go through/.test(answer.body.error)], [502, true]);
    assert.deepEqual([(await waitingFor(order)).length, await standing(order)], [1, ['refunded', 'refund_failed']]);
    assert.deepEqual([await emailsToShop(order), await emailsToCustomer(user)], [1, 0]);
  });

  test('even while the store is hearing it was accepted', async () => {
    const { order, refund, waits } = await wholeOrder();
    const [looked, answered] = [Promise.withResolvers(), Promise.withResolvers()];
    let said;
    paystack({
      async onRefund(sent) {
        said = giveUpOn(sent);
        await looked.promise;
      },
      async onLook() {
        looked.resolve();
        await answered.promise;
      },
    });
    assert.equal((await refund()).status, 200);
    answered.resolve();
    await said;
    paystack({ onLook: null });
    assert.deepEqual([(await waitingFor(order)).length, await standing(order), await emailsToShop(order)], [1, waits, 1]);
  });

  test("the customer's account details are needed: the store is told where to give them, and that finishes it", async () => {
    const { order, user, refund, amount, done } = await wholeOrder();
    await refund();
    const [sent] = store.paystack.refundList;
    sent.status = 'needs-attention';
    await store.paystackSays('refund.needs-attention', { ...notice(sent), id: sent.id, merchant_note: sent.merchant_note });
    const details = "The customer's account details are needed to finish this refund. Add them in your Paystack dashboard, under Refunds.";
    const [row] = await waitingFor(order);
    assert.deepEqual([row.error, await emailsToShop(order)], [details, 1]);
    const early = await retry(row);
    assert.deepEqual([early.status, early.body.error, (await waitingFor(order)).length], [502, `Paystack: ${details}`, 1]);

    sent.status = 'processed';
    await store.paystackSays('refund.processed', notice(sent));
    assert.deepEqual([await waitingFor(order), await standing(order)], [[], done]);
    assert.deepEqual([store.paystack.refunds, await emailsToCustomer(user)], [sentBack(order, amount), 1]);
  });

  test("a refund it never answered about clears by itself once Paystack says it's on its way", async () => {
    const { order, user, refund, done } = await aReturn();
    paystack({ ...ANSWER_IS_LOST, refundListDown: true });
    await refund();
    assert.deepEqual([(await waitingFor(order)).length, await emailsToCustomer(user)], [1, 0]);
    paystack(ALL_IS_WELL);
    await store.paystackSays('refund.processing', notice({ ...store.paystack.refundList[0], status: 'processing' }));
    assert.deepEqual([await waitingFor(order), await standing(order), await emailsToCustomer(user)], [[], done, 1]);
  });

  test("a refund this store didn't make changes nothing", async () => {
    const { order, refund, done } = await partOfOrder();
    await refund();
    const [sent] = store.paystack.refundList;
    for (const other of [{ ...sent, amount: sent.amount + 1 }, { ...sent, transaction_reference: 'someone-elses' }, {}]) {
      for (const event of ['refund.failed', 'refund.needs-attention', 'refund.processed']) await store.paystackSays(event, notice(other));
    }
    assert.deepEqual([await waitingFor(order), await standing(order), await emailsToShop(order)], [[], done, 0]);
  });

  test('one from before refunds were written down first is caught, and nothing goes back into stock twice', async () => {
    const { order, refund, amount, done } = await wholeOrder();
    const [{ variant_id: variantId }] = await store.lines(order.id);
    await refund();
    await store.db.query("UPDATE order_edits SET after_value = $1 WHERE order_id = $2 AND field = 'refund'", [{ amount }, order.id]);
    const [sent] = store.paystack.refundList;
    sent.merchant_note = `Refund for transaction ${order.order_number} by shop@example.test`;
    await giveUpOn(sent);
    const [row] = await waitingFor(order);
    assert.equal(Number(row.amount_ghs), amount);
    assert.equal((await retry(row)).status, 200);
    assert.deepEqual([store.paystack.refunds, await standing(order)], [sentBack(order, amount, amount), done]);
    assert.equal(await store.stockOf(variantId), 10);
  });
});
