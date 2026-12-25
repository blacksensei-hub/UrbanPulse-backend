// test/admin-delete.test.js
//
// Deleting products, sizes and discount codes. An order keeps what was bought
// and the code it used, and a bag keeps what's in it, so those can't go: the
// admin is told why, and what to do instead.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { skipReason } from './support/testdb.js';
import { openStore } from './support/store.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
before(async () => { if (!skip) store = await openStore(`urbanpulse_test_delete_${process.pid}`); });
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => { if (!skip) await store.fresh(); });

const exists = async (table, id) => Boolean(await store.one(`SELECT 1 FROM ${table} WHERE id = $1`, [id]));
const logged = async (action, id) => (await store.one("SELECT count(*)::int AS n FROM admin_logs WHERE action = $1 AND details->>'id' = $2", [action, String(id)])).n;

// Somebody puts one in their bag and leaves it there.
async function leaveInBag(variantId) {
  const { id } = await store.one('INSERT INTO carts (session_id) VALUES ($1) RETURNING id', [`left-behind-${variantId}`]);
  await store.db.query('INSERT INTO cart_items (cart_id, variant_id, quantity) VALUES ($1, $2, 1)', [id, variantId]);
}

describe('a product', { skip }, () => {
  test('that was ordered stays, and the admin is told why', async () => {
    const { productId, variantId } = await store.product();
    await store.placeOrder({ variantId });
    const { status, body } = await store.admin('DELETE', `/products/${productId}`);
    assert.equal(status, 409);
    assert.equal(body.error, "This product is in an order, so it can't be deleted. Deactivate it instead to take it out of the shop.");
    assert.equal(await exists('products', productId), true);
    assert.equal(await logged('product.delete', productId), 0);
  });

  test("that's in somebody's bag stays, on its own or in bulk", async () => {
    const { productId, variantId } = await store.product();
    await leaveInBag(variantId);
    const reason = "This product is in somebody's bag, so it can't be deleted. Deactivate it instead to take it out of the shop.";
    assert.equal((await store.admin('DELETE', `/products/${productId}`)).body.error, reason);
    const { body } = await store.admin('POST', '/products/bulk', { ids: [productId], action: 'delete' });
    assert.deepEqual(body, { succeeded: [], failed: [{ id: productId, reason }], warnings: [] });
    assert.equal(await exists('products', productId), true);
  });

  test('that nobody has ordered goes, with its sizes', async () => {
    const { productId, variantId } = await store.product();
    assert.equal((await store.admin('DELETE', `/products/${productId}`)).status, 200);
    assert.deepEqual([await exists('products', productId), await exists('product_variants', variantId)], [false, false]);
    assert.equal(await logged('product.delete', productId), 1);
  });
});

describe('a discount code', { skip }, () => {
  const idOf = async (code) => (await store.one('SELECT id FROM coupons WHERE code = $1', [code])).id;

  test('used on an order stays, on its own or in bulk; an unused one goes', async () => {
    const [used, unused] = [await store.coupon(), await store.coupon()];
    const [usedId, unusedId] = [await idOf(used), await idOf(unused)];
    await store.placeOrder({ variantId: (await store.product()).variantId, coupon_code: used });

    const reason = "This code was used on an order, so it can't be deleted. Deactivate it instead and nobody can use it.";
    const { status, body } = await store.admin('DELETE', `/coupons/${usedId}`);
    assert.deepEqual([status, body.error], [409, reason]);
    assert.equal(await logged('coupon.delete', usedId), 0);

    const { body: bulk } = await store.admin('POST', '/coupons/bulk', { ids: [usedId, unusedId], action: 'delete' });
    assert.deepEqual(bulk, { succeeded: [unusedId], failed: [{ id: usedId, reason }] });
    assert.deepEqual([await exists('coupons', usedId), await exists('coupons', unusedId)], [true, false]);
  });
});

describe('a size', { skip }, () => {
  // A product with sizes M (Black), L and XL, as its form sends it back.
  async function threeSizes() {
    const { productId, variantId: m } = await store.product();
    const add = async (size) => (await store.one('INSERT INTO product_variants (product_id, size, stock) VALUES ($1, $2, 10) RETURNING id', [productId, size])).id;
    const sizes = [{ id: m, size: 'M', color: 'Black', stock: 10 }, { id: await add('L'), size: 'L', stock: 10 }, { id: await add('XL'), size: 'XL', stock: 10 }];
    const saved = async () => {
      const { rows } = await store.db.query('SELECT size, stock FROM product_variants WHERE product_id = $1 ORDER BY id', [productId]);
      return { name: (await store.one('SELECT name FROM products WHERE id = $1', [productId])).name, sizes: rows.map((v) => `${v.size}: ${v.stock}`) };
    };
    return { productId, sizes, saved, save: (body) => store.admin('PUT', `/products/${productId}`, body) };
  }

  test("that was ordered can't be taken off a product, and nothing else in the form is saved", async () => {
    const { sizes: [m, l, xl], saved, save } = await threeSizes();
    await store.placeOrder({ variantId: m.id, qty: 1 });
    const before = await saved();

    const { status, body } = await save({ name: 'Renamed', price: 1, variants: [{ ...xl, stock: 3 }, { size: 'S', stock: 5 }] });
    assert.equal(status, 409);
    assert.equal(body.error, "M / Black is in an order, so it can't be removed. Nothing was saved. Reload the page and set its stock to 0 instead.");
    assert.deepEqual(await saved(), before);
    assert.deepEqual(before.sizes, ['M: 9', 'L: 10', 'XL: 10']);
    assert.equal(await exists('product_variants', l.id), true); // taken off too, and nobody has it
  });

  test('nobody has goes, and the rest of the form is saved', async () => {
    const { productId, sizes: [m, , xl], saved, save } = await threeSizes();
    const { status, body } = await save({ name: 'Renamed', price: 150, variants: [m, { ...xl, stock: 3 }, { size: 'S', stock: 5 }], fit_note: 'Runs small' });
    assert.equal(status, 200);
    assert.deepEqual([body.id, body.name, body.price, body.fit_note], [productId, 'Renamed', '150.00', 'Runs small']);
    assert.deepEqual(await saved(), { name: 'Renamed', sizes: ['M: 10', 'XL: 3', 'S: 5'] });
    assert.equal(await logged('product.update', productId), 1);
  });

  test("that's in somebody's bag can't be deleted by itself either", async () => {
    const { sizes: [m, l] } = await threeSizes();
    await leaveInBag(m.id);
    const { status, body } = await store.admin('DELETE', `/variants/${m.id}`);
    assert.deepEqual([status, body.error], [409, "This size is in somebody's bag, so it can't be deleted. Set its stock to 0 instead."]);
    assert.equal((await store.admin('DELETE', `/variants/${l.id}`)).status, 200);
    assert.deepEqual([await exists('product_variants', m.id), await exists('product_variants', l.id)], [true, false]);
  });

  test("saving a product that doesn't exist says so", async () => {
    assert.equal((await store.admin('PUT', '/products/99999999', { name: 'Nothing', variants: [{ size: 'M' }] })).status, 404);
  });
});
