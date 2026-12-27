// test/shop-filters.test.js
//
// The shop's size and color filters. Sizes and colors are typed by hand, so the
// same one comes in several spellings ("xl ", "XL"): the filters offer each of
// them once and find it however it was saved, and saving or importing a product
// gives it one spelling, without making one size out of two.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { skipReason } from './support/testdb.js';
import { openStore } from './support/store.js';
import { listColors, listSizes, sameName, tidyColor, tidySize } from '../src/utils/sizeNames.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;

let store;
before(async () => { if (!skip) store = await openStore(`urbanpulse_test_filters_${process.pid}`); });
after(async () => { if (!skip) await store.close(); });
beforeEach(async () => {
  if (skip) return;
  await store.fresh();
  await store.db.query('TRUNCATE products, product_variants CASCADE');
});

// A product with these variants, as [size, color, stock], saved as they are.
async function product(slug, variants, { category = 'Tops', active = true } = {}) {
  const { id } = await store.one('INSERT INTO products (slug, name, price, category, is_active) VALUES ($1, $1, 50, $2, $3) RETURNING id', [slug, category, active]);
  for (const [size, color, stock = 5] of variants) {
    await store.db.query('INSERT INTO product_variants (product_id, size, color, stock) VALUES ($1, $2, $3, $4)', [id, size, color, stock]);
  }
  return id;
}
const shop = async (path) => (await store.call('GET', `/api/products${path}`)).body;
// The products a filter finds, by their names.
const found = async (filter) => {
  const { items, total } = await shop(`?${new URLSearchParams(filter)}`);
  assert.equal(total, items.length);
  return items.map(({ slug }) => slug).sort();
};
// A product's variants, as "size/color/stock".
const variants = async (id) => (await store.db.query('SELECT size, color, stock FROM product_variants WHERE product_id = $1 ORDER BY id', [id]))
  .rows.map((v) => [v.size, v.color, v.stock].join('/'));

describe('a filter', { skip }, () => {
  test('finds a size and a color however they were typed', async () => {
    await product('jersey', [['xl ', 'yellow ']]);
    await product('tee', [['XL', 'Yellow'], ['M', 'Jet  Black']]);
    await product('jeans', [['13', 'blue']], { category: 'Bottoms' });
    for (const size of ['XL', 'xl', ' Xl ']) assert.deepEqual(await found({ size }), ['jersey', 'tee'], size);
    for (const color of ['Yellow', 'yellow']) assert.deepEqual(await found({ color }), ['jersey', 'tee'], color);
    assert.deepEqual(await found({ color: 'Blue', category: 'Bottoms' }), ['jeans']);
    assert.deepEqual(await found({ color: 'jet black' }), ['tee']);
    // Only that one: "L" isn't in "XL".
    for (const other of [{ size: 'L' }, { color: 'Yell' }, { size: '%' }, { size: ' ' }, { size: 'XL', category: 'Bottoms' }]) {
      assert.deepEqual(await found(other), [], JSON.stringify(other));
    }
  });

  test('finds what one variant has all of', async () => {
    await product('tee', [['XL', 'Red', 0], ['M', 'Blue', 4]]);
    await product('cap', [['XL', 'Blue', 2]]);
    assert.deepEqual(await found({ size: 'XL', color: 'Blue' }), ['cap']);
    assert.deepEqual(await found({ size: 'XL' }), ['cap', 'tee']);
    // The tee is in stock, but not in XL.
    assert.deepEqual(await found({ size: 'XL', inStock: 'true' }), ['cap']);
    assert.deepEqual(await found({ color: 'Blue', inStock: 'true' }), ['cap', 'tee']);
    assert.deepEqual(await found({ inStock: 'true' }), ['cap', 'tee']);
  });

  test('offers what the shop has, each size and color once', async () => {
    await product('jersey', [['xl ', 'yellow '], ['XL', 'Yellow'], ['s', 'yellow']]);
    await product('jeans', [['30', 'blue'], ['9', 'Blue'], [null, null]], { category: 'Bottoms' });
    await product('gone', [['XXL', 'Pink']], { active: false });
    assert.deepEqual(await shop('/filters'), { sizes: ['S', 'XL', '9', '30'], colors: ['Blue', 'Yellow'] });
    assert.deepEqual(await shop('/filters?category=bottoms'), { sizes: ['9', '30'], colors: ['Blue'] });
    assert.deepEqual(await shop('/filters?category=Footwear'), { sizes: [], colors: [] });
    // Whatever it offers finds something.
    for (const size of ['S', 'XL', '9', '30']) assert.equal((await found({ size })).length, 1, size);
  });
});

describe('saving a product', { skip }, () => {
  const form = async (id) => (await store.admin('GET', `/products/${id}`)).body;

  test('gives its sizes and colors one spelling', async () => {
    const { body: added } = await store.admin('POST', '/products', {
      name: 'Tee', price: 50, variants: [{ size: 'xl ', color: 'jet  black', stock: 3 }, { size: 'one size', color: '', stock: 1 }],
      size_chart: { columns: ['Size', 'Chest'], rows: [['xl ', '110'], [' ', '1']] },
    });
    assert.deepEqual(await variants(added.id), ['XL/Jet Black/3', 'One size//1']);
    assert.deepEqual(added.size_chart.rows, [['XL', '110']]);

    // One from before, saved again with a new size.
    const id = await product('jersey', [['xl ', 'yellow ', 137]]);
    const opened = await form(id);
    const saved = await store.admin('PUT', `/products/${id}`, { ...opened, variants: [...opened.variants, { size: 'm', color: 'yellow', stock: 2 }] });
    assert.equal(saved.status, 200);
    assert.deepEqual(await variants(id), ['XL/Yellow/137', 'M/Yellow/2']);
  });

  test("doesn't make one of two sizes that were only spelled differently", async () => {
    const id = await product('tee', [['XL', 'Red', 1], ['xl ', 'red', 2], ['m', 'red', 3]]);
    assert.equal((await store.admin('PUT', `/products/${id}`, await form(id))).status, 200);
    assert.deepEqual(await variants(id), ['XL/Red/1', 'xl /red/2', 'M/Red/3']);
  });
});

describe('importing products', { skip }, () => {
  const HEADER = 'slug,name,price,size,color,stock\n';

  test('finds a size in another spelling instead of adding it again', async () => {
    const id = await product('jersey', [['xl ', 'yellow ', 137]]);
    // The first file has the names it was saved with, the next ones don't.
    for (const line of ['xl,yellow,100', 'xl,yellow,90', 'Xl,Yellow,80']) {
      assert.deepEqual((await store.importCsv(`${HEADER}jersey,Jersey,50,${line}\n`)).body, { created: 0, updated: 1, skipped: [] });
      assert.deepEqual(await variants(id), [`XL/Yellow/${line.split(',')[2]}`], line);
    }
  });

  test('leaves two sizes two, in the store and in the file', async () => {
    const id = await product('tee', [['XL', 'Red', 1], ['xl', 'Red', 2]]);
    const file = (await store.exportCsv()).replace('"1","1"', '"4","1"').replace('"2","2"', '"5","2"');
    assert.deepEqual((await store.importCsv(file)).body, { created: 0, updated: 1, skipped: [] });
    assert.deepEqual(await variants(id), ['XL/Red/4', 'xl/Red/5']);
    await store.importCsv(`${HEADER}cap,Cap,50,m,Red,1\ncap,Cap,50,M,Red,2\n`);
    const cap = await store.one("SELECT id FROM products WHERE slug = 'cap'");
    assert.deepEqual(await variants(cap.id), ['m/Red/1', 'M/Red/2']);
  });
});

test('the names as they are saved', () => {
  const sizes = { 'xl ': 'XL', '2xl': '2XL', 's/m': 'S/M', 'xl tall': 'XL tall', 'one  size': 'One size', "men's l": "Men's L", 'uk 8': 'uk 8', '45 cm': '45 cm', 13: '13', ' ': null };
  for (const [typed, saved] of Object.entries(sizes)) assert.equal(tidySize(typed), saved, typed);
  const colors = { 'yellow ': 'Yellow', 'jet  black': 'Jet Black', 'off-white': 'Off-White', 'black/gold': 'Black/Gold', 'UCLA blue': 'UCLA Blue', '': null };
  for (const [typed, saved] of Object.entries(colors)) assert.equal(tidyColor(typed), saved, typed);
  // Saving one doesn't make it another one.
  for (const typed of Object.keys(sizes)) assert.ok(sameName(typed, tidySize(typed)), typed);
  for (const typed of Object.keys(colors)) assert.ok(sameName(typed, tidyColor(typed)), typed);
  for (const empty of [null, undefined]) assert.deepEqual([tidySize(empty), tidyColor(empty)], [null, null]);
});

test('sizes are offered from small to large, colors by name', () => {
  assert.deepEqual(
    listSizes(['One size', '30', 'l', 'XXL', 'M', '9', 'S/M', 'XS', '3XL', 'UK 10', 'S', null, 'XL', 'UK 8', 'xxs', 'ONE SIZE', '42.5', '42']),
    ['XXS', 'XS', 'S', 'S/M', 'M', 'L', 'XL', 'XXL', '3XL', '9', '30', '42', '42.5', 'One size', 'UK 8', 'UK 10'],
  );
  assert.deepEqual(listColors(['white', 'Black', null, 'jet black', 'BLACK']), ['Black', 'Jet Black', 'White']);
});
