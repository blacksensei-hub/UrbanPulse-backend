// test/admin-stock.test.js
//
// The store goes on selling while an admin has a page open. What they save
// changes what they meant to change, and no sale is forgotten.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { skipReason } from './support/testdb.js';
import { openStore } from './support/store.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
before(async () => { if (!skip) store = await openStore(`urbanpulse_test_stock_${process.pid}`); });
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => { if (!skip) await store.fresh(); });

describe("saving a product's form", { skip }, () => {
  // The form as it opens on a product with 10 of M / Black. `save` presses its
  // button, with what was typed over that size.
  async function openForm() {
    const { productId, variantId, name } = await store.product({ stock: 10 });
    const { body: product } = await store.admin('GET', `/products/${productId}`);
    const [size] = product.variants;
    const save = (typed = {}) => store.admin('PUT', `/products/${productId}`, {
      ...product, name: 'Renamed', variants: [{ ...size, stock_seen: size.stock, ...typed }],
    });
    const saved = async () => ({
      name: (await store.one('SELECT name FROM products WHERE id = $1', [productId])).name,
      stock: await store.stockOf(variantId),
    });
    return { productId, variantId, name, save, saved };
  }

  test('keeps the sales made while it was open', async () => {
    const { variantId, save, saved } = await openForm();
    await store.placeOrder({ variantId, qty: 4 });
    assert.equal((await save()).status, 200);
    assert.deepEqual(await saved(), { name: 'Renamed', stock: 6 });
  });

  test('keeps the pre-order stock released while it was open', async () => {
    const { productId, variantId, save, saved } = await openForm();
    assert.equal((await store.admin('POST', `/products/${productId}/preorder/release`, { quantities: { [variantId]: 20 } })).status, 200);
    assert.equal((await save()).status, 200);
    assert.deepEqual(await saved(), { name: 'Renamed', stock: 30 });
  });

  test('sets the stock that was typed, once or twice', async () => {
    const { save, saved } = await openForm();
    // Twice: the first answer can get lost on the way.
    for (const time of ['once', 'twice']) assert.equal((await save({ stock: 15 })).status, 200, time);
    assert.deepEqual(await saved(), { name: 'Renamed', stock: 15 });
  });

  test("doesn't use a number typed over one that has changed, and says what it is now", async () => {
    const { variantId, name, save, saved } = await openForm();
    await store.placeOrder({ variantId, qty: 4 });
    const { status, body } = await save({ stock: 15 });
    assert.equal(status, 409);
    assert.deepEqual(body, {
      error: 'The stock changed while you were editing: M / Black from 10 to 6. Nothing was saved.',
      details: { stock: { [variantId]: 6 } },
    });
    assert.deepEqual(await saved(), { name, stock: 6 });

    // Now the form knows.
    assert.equal((await save({ stock: 11, stock_seen: 6 })).status, 200);
    assert.deepEqual(await saved(), { name: 'Renamed', stock: 11 });
  });

  test('takes a 0 whatever sold meanwhile: no more to sell', async () => {
    const { variantId, save, saved } = await openForm();
    await store.placeOrder({ variantId, qty: 4 });
    assert.equal((await save({ stock: 0 })).status, 200);
    assert.deepEqual(await saved(), { name: 'Renamed', stock: 0 });
  });

  test('gets what it asks for when it was opened before forms said what they showed', async () => {
    const { save, saved } = await openForm();
    assert.equal((await save({ stock: 12, stock_seen: undefined })).status, 200);
    assert.deepEqual(await saved(), { name: 'Renamed', stock: 12 });
  });
});

describe('adding to the stock or taking off it', { skip }, () => {
  const adjust = (variantId, delta) => store.admin('POST', `/variants/${variantId}/adjust`, { delta, reason: 'manual_correction' });

  test("counts from what's there, not from what the page shows", async () => {
    const { variantId } = await store.product({ stock: 3 });
    await store.placeOrder({ variantId, qty: 2 });
    const { status, body } = await adjust(variantId, 1);
    assert.deepEqual([status, body.stock_before, body.stock_after], [200, 1, 2]);
    assert.equal(await store.stockOf(variantId), 2);
  });

  test("can't take off more than there are", async () => {
    for (const [stock, reason] of [[2, "Only 2 in stock, so 3 can't be taken off."], [0, "It's sold out, so there's nothing to take off."]]) {
      const { variantId } = await store.product({ stock });
      const { status, body } = await adjust(variantId, -3);
      assert.deepEqual([status, body.error], [400, reason]);
      assert.equal(await store.stockOf(variantId), stock);
    }
  });

  test('adds up when several are sent at once', async () => {
    const { variantId } = await store.product({ stock: 3 });
    const restock = (id, delta) => store.admin('POST', '/variants/bulk-restock', { adjustments: [{ variant_id: id, delta }] });
    await Promise.all(Array.from({ length: 8 }, () => restock(variantId, 1)));
    assert.equal(await store.stockOf(variantId), 11);

    assert.deepEqual((await restock(variantId, -50)).body.succeeded, [variantId]);
    assert.equal(await store.stockOf(variantId), 0);
    assert.deepEqual((await restock(99999999, 1)).body.failed, [{ id: 99999999, reason: 'Variant not found' }]);
  });
});

describe('importing a file that was exported earlier', { skip }, () => {
  // A product with 10 of M / Black, and the file as it's exported now. `put`
  // imports it with something typed in: { stock: 15 }.
  async function exported() {
    const { productId, variantId } = await store.product({ stock: 10 });
    const [columns, ...lines] = (await store.exportCsv()).split('\n').filter((line, i) => i === 0 || line.startsWith(`"${productId}",`));
    const put = (typed = {}) => store.importCsv([columns, ...lines.map((line) => {
      const cells = line.split(',');
      for (const [column, value] of Object.entries(typed)) cells[columns.split(',').indexOf(column)] = value;
      return cells.join(',');
    })].join('\n'));
    const saved = async () => ({
      price: Number((await store.one('SELECT price FROM products WHERE id = $1', [productId])).price),
      stock: await store.stockOf(variantId),
    });
    const { slug } = await store.one('SELECT slug FROM products WHERE id = $1', [productId]);
    return { slug, variantId, put, saved };
  }
  const updated = { created: 0, updated: 1, skipped: [] };

  test('keeps the sales made since', async () => {
    const { variantId, put, saved } = await exported();
    await store.placeOrder({ variantId, qty: 4 });
    assert.deepEqual((await put({ price: 250 })).body, updated);
    assert.deepEqual(await saved(), { price: 250, stock: 6 });
  });

  test('sets the stock that was typed, once or twice', async () => {
    const { put, saved } = await exported();
    // Twice: a line that couldn't be saved is put right, and the file imported again.
    for (const time of ['once', 'twice']) assert.deepEqual((await put({ stock: 15 })).body, updated, time);
    assert.deepEqual(await saved(), { price: 200, stock: 15 });
  });

  test("doesn't use a number typed over one that has changed, says so, and saves the rest", async () => {
    const { slug, variantId, put, saved } = await exported();
    await store.placeOrder({ variantId, qty: 4 });
    assert.deepEqual((await put({ price: 250, stock: 15 })).body, { ...updated, skipped: [{
      slug,
      reason: "M / Black: the stock went from 10 to 6 after this file was exported, so your 15 wasn't used. Set it on the product's page. The rest of the product was saved.",
    }] });
    assert.deepEqual(await saved(), { price: 250, stock: 6 });
  });

  test("doesn't add the same pieces again after a sale", async () => {
    const { variantId, put, saved } = await exported();
    await put({ stock: 15 });
    await store.placeOrder({ variantId, qty: 2 });
    assert.equal((await put({ stock: 15 })).body.skipped.length, 1);
    assert.equal((await saved()).stock, 13);
  });

  test('takes a 0 whatever sold meanwhile: no more to sell', async () => {
    const { variantId, put, saved } = await exported();
    await store.placeOrder({ variantId, qty: 4 });
    assert.deepEqual((await put({ stock: 0 })).body, updated);
    assert.equal((await saved()).stock, 0);
  });

  test("sets the numbers of a file that doesn't say what the stock was", async () => {
    const { variantId, put, saved } = await exported();
    await store.placeOrder({ variantId, qty: 4 });
    assert.deepEqual((await put({ stock: 15, stock_when_exported: '' })).body, updated);
    assert.equal((await saved()).stock, 15);
  });
});
