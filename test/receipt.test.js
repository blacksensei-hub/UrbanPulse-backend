// test/receipt.test.js
//
// The receipt as a customer opens it, read back from the finished PDF: what's on
// which page, from one thing bought to dozens, and that no text runs into another.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { skipReason } from './support/testdb.js';
import { address, openStore } from './support/store.js';
import { readPdf } from './support/readPdf.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
let generateReceiptPDF;
before(async () => {
  if (skip) return;
  store = await openStore(`urbanpulse_test_receipt_${process.pid}`);
  ({ generateReceiptPDF } = await import('../src/utils/receipt.js'));
});
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => { if (!skip) await store.fresh(); });

const FOOTER = ['Thank you for shopping with UrbanPulse.', 'Returns accepted within 30 days — see localhost:5173/returns-policy', 'noreply.urbanpulse0@gmail.com'];
const HEADINGS = ['ITEM', 'QTY', 'UNIT', 'TOTAL'];
const said = (page) => page.texts.map((t) => t.text);

// Every text is at least half an inch from the edge of the paper, and none runs
// into another one or a line.
function assertTidy(pages, name = '') {
  pages.forEach(({ width, height, texts, lines }, i) => {
    const where = `${name} page ${i + 1}:`;
    for (const [n, t] of texts.entries()) {
      assert.ok(t.x >= 36 && t.right <= width - 36 && t.top >= 36 && t.bottom <= height - 36, `${where} "${t.text}" is at the edge`);
      for (const l of lines) assert.ok(l.y <= t.top || l.y >= t.bottom || l.right <= t.x || l.x >= t.right, `${where} a line runs through "${t.text}"`);
      for (const o of texts.slice(n + 1)) {
        assert.ok(o.x >= t.right || o.right <= t.x || o.top >= t.bottom || o.bottom <= t.top, `${where} "${t.text}" and "${o.text}" run into each other`);
      }
    }
  });
}

// A receipt for made-up items: `count` of them, or a list.
async function receiptFor(items, { order = {}, cameOff, user = { name: 'Ama Mensah', email: 'ama@example.test' } } = {}) {
  const lines = (Array.isArray(items) ? items : Array.from({ length: items }, () => ({})))
    .map((item, i) => ({ product_name: `Thing ${i + 1}`, variant_description: 'M / Black', quantity: 1, unit_price: 100, ...item }));
  const subtotal = lines.reduce((sum, l) => sum + l.quantity * l.unit_price, 0);
  return readPdf(await generateReceiptPDF({
    order_number: 'UP-1', email: 'ama@example.test', status: 'delivered', payment_method: 'cod', created_at: '2026-12-26T10:00:00Z',
    subtotal, shipping_cost: 30, tax: subtotal / 8, total: subtotal * 1.125 + 30, shipping_address: address, ...order,
  }, lines, user, { cameOff }));
}

describe('the receipt', { skip }, () => {
  test('of an ordinary order is one page, with the whole footer at the bottom', async () => {
    const [tee, user] = [await store.product(), await store.customer()];
    const order = await store.paidOrder({ user, variantId: tee.variantId });
    const { status, body } = await store.call('GET', `/api/orders/${order.id}/receipt.pdf`, { token: user.token });
    assert.equal(status, 200);
    const pages = readPdf(body);
    assert.equal(pages.length, 1);
    assert.deepEqual(said(pages[0]), [
      'urban', 'pulse', 'RECEIPT', order.order_number,
      'FROM', 'UrbanPulse', 'Accra, Ghana', 'noreply.urbanpulse0@gmail.com',
      'BILL TO', 'Ama Mensah', user.email, '12 Oxford St', 'Accra, Greater Accra',
      ...said(pages[0]).filter((t) => t.startsWith('Order date: ')),
      ...HEADINGS, tee.name, 'M / Black', '2', 'GH₵ 200.00', 'GH₵ 400.00',
      'Subtotal', 'GH₵ 400.00', 'Shipping', 'GH₵ 30.00', 'VAT (12.5%)', 'GH₵ 50.00', 'Total', 'GH₵ 480.00',
      ...FOOTER,
    ]);
    assertTidy(pages);
  });

  test('of a long order goes on, page after page, and ends with the totals', async () => {
    const user = await store.customer();
    const { id: bag } = await store.one('INSERT INTO carts (user_id) VALUES ($1) RETURNING id', [user.id]);
    const names = [];
    for (let i = 0; i < 40; i += 1) {
      const { variantId, name } = await store.product({ price: 100 + i });
      await store.db.query('INSERT INTO cart_items (cart_id, variant_id, quantity) VALUES ($1, $2, 1)', [bag, variantId]);
      names.push(name);
    }
    const { body: order } = await store.call('POST', '/api/orders', { token: user.token, body: { email: user.email, payment_method: 'paystack', shipping_address: address } });
    await store.pay(order);
    const { body } = await store.call('GET', `/api/orders/${order.id}/receipt.pdf`, { token: user.token });
    const pages = readPdf(body);

    assert.equal(pages.length, 3);
    for (const [i, page] of pages.entries()) {
      const texts = said(page);
      assert.deepEqual(texts.slice(0, 4), ['urban', 'pulse', 'RECEIPT', order.order_number]);
      assert.deepEqual(texts.slice(-4), [...FOOTER, `Page ${i + 1} of 3`]);
      assert.deepEqual(texts.filter((t) => HEADINGS.includes(t)), HEADINGS);
    }
    // Everything once, in the bag's order, each with its size and its price.
    const all = pages.flatMap(said);
    assert.deepEqual(all.filter((t) => names.includes(t)), names);
    assert.equal(all.filter((t) => t === 'M / Black').length, 40);
    for (let i = 0; i < 40; i += 1) assert.equal(all.filter((t) => t === `GH₵ ${100 + i}.00`).length, 2);
    assert.deepEqual(pages.map((page) => said(page).includes('Total')), [false, false, true]);
    assertTidy(pages);
  });

  test('has as few pages as it needs, and never the totals by themselves', async () => {
    for (const [count, most] of [[1, 1], [14, 1], [15, 2], [16, 2], [17, 2], [18, 2], [35, 2], [36, 3], [37, 3], [38, 3], [56, 3], [57, 4]]) {
      const pages = await receiptFor(count);
      assert.equal(pages.length, most, `${count} things`);
      assertTidy(pages, `${count} things,`);
      const last = said(pages.at(-1));
      assert.ok(last.includes(`Thing ${count}`) && last.includes('Total'), `${count} things: the last page`);
      assert.equal(last.includes(`Page ${most} of ${most}`), most > 1);
    }
  });

  test('makes room for everything that can come off the price', async () => {
    const cameOff = [['Discount', 20], ['Store credit', 1250.5], ['Points redeemed', 100], ['Rounding', 0.05]];
    for (const count of [1, 11, 12, 13, 14]) {
      const pages = await receiptFor(count, { cameOff, order: { total: 0 } });
      assertTidy(pages, `${count} things,`);
      const last = said(pages.at(-1));
      assert.ok(last.includes('− GH₵ 1,250.50') && last.includes(`Thing ${count}`), `${count} things: the last page`);
    }
  });

  test('keeps an amount of any size on one line', async () => {
    for (const unit_price of [999.99, 1000, 10000, 100000, 999999.99]) {
      const pages = await receiptFor([{ unit_price }], { cameOff: [['Points redeemed', unit_price]] });
      assertTidy(pages);
      const broken = said(pages[0]).filter((t) => t.includes('GH₵') !== /\d\.\d\d$/.test(t));
      assert.deepEqual(broken, []);
    }
  });

  test('gives long names and addresses the rows they need', async () => {
    const product_name = 'Heavyweight garment-dyed boxy tee with embroidered Adinkra symbols on the chest and sleeves';
    const long = [
      await receiptFor(Array.from({ length: 12 }, () => ({ product_name, variant_description: `XXL / Washed oxblood ${'with contrast stitching '.repeat(8)}` }))),
      await receiptFor([{ product_name: 'W'.repeat(255), variant_description: null }, {}]),
      await receiptFor(2, { order: { shipping_address: { ...address, name: 'Nana Akosua Frimpomaa Boateng-Asantewaa Mensah-Bonsu', line1: 'House 14, second floor, opposite the filling station on the Spintex Road extension', line2: 'Behind the Community 18 basic school, near the blue container shop' } } }),
    ];
    await store.fresh({ business_address: 'Shop 14, Oxford Street Mall\nOxford Street, next to the bank, on the first floor above the pharmacy\nOsu, Accra\nGreater Accra Region' });
    long.push(await receiptFor(2));
    for (const pages of long) assertTidy(pages);
    assert.deepEqual(long.map((pages) => pages.length), [2, 1, 1, 1]);
    const words = (pages) => pages.flatMap(said).join(' ');
    assert.equal(words(long[0]).split(product_name).length - 1, 12);
    assert.match(words(long[2]), /opposite the filling station on the Spintex Road extension Behind the Community 18 basic school, near the blue container shop Accra, Greater Accra/);
    assert.match(words(long[3]), /UrbanPulse Shop 14, Oxford Street Mall Oxford Street, next to the bank, on the first floor above the pharmacy Osu, Accra Greater Accra Region noreply/);
  });
});
