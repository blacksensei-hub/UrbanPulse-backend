// test/product-import.test.js
//
// The admin's product CSV import, through the real route and a real
// (throwaway) database: products and variants are created from the file, what
// can't be saved says why, an exported file can be imported again, what a file
// leaves out stays as it is, Excel's "CSV UTF-8" files keep their first column,
// and a __proto__ header is just a column. What an import does to the stock while
// customers go on buying is in admin-stock.test.js.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { createTestDatabase, dropTestDatabase, skipReason } from './support/testdb.js';

// false, not null: node:test treats `skip: null` as "skip".
const skip = skipReason() || false;
const DB_NAME = `urbanpulse_test_import_${process.pid}`;

// Set before the app loads: no .env file, no mail or SMS.
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: 'test/support/no-such.env',
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  JWT_SECRET: 'test-only-jwt-secret',
  SMTP_HOST: '',
  SMS_API_KEY: '',
  SENTRY_DSN: '',
});

let server;
let base;
let db;
let adminToken;

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = await createTestDatabase(DB_NAME);

  const express = (await import('express')).default;
  ({ pool: db } = await import('../src/db/index.js'));
  const { signAccess } = await import('../src/middleware/auth.js');
  const { errorHandler } = await import('../src/middleware/errorHandler.js');
  const adminRoutes = (await import('../src/routes/admin.js')).default;

  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRoutes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  const { rows: [admin] } = await db.query(
    "INSERT INTO users (email, name, role) VALUES ('import-admin@example.test', 'Import Admin', 'admin') RETURNING id, role",
  );
  adminToken = signAccess(admin);
});

after(async () => {
  if (skip) return;
  server?.close();
  await db?.end();
  await dropTestDatabase(DB_NAME);
});

async function importCsv(text) {
  const form = new FormData();
  form.append('file', new Blob([text], { type: 'text/csv' }), 'products.csv');
  const res = await fetch(`${base}/api/admin/products/import`, {
    method: 'POST', headers: { authorization: `Bearer ${adminToken}` }, body: form,
  });
  return { status: res.status, body: await res.json() };
}

const productBySlug = async (slug) =>
  (await db.query('SELECT id, name, price FROM products WHERE slug = $1', [slug])).rows[0];

test('a CSV creates the product and its variants', { skip }, async () => {
  const res = await importCsv(
    'slug,name,price,category,sku,size,color,stock\n'
    + 'import-tee,Import Tee,120,Tops,IT-S,S,Gold,4\n'
    + 'import-tee,Import Tee,120,Tops,IT-M,M,Gold,0\n',
  );
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { created: 1, updated: 0, skipped: [] });

  const product = await productBySlug('import-tee');
  assert.equal(product.name, 'Import Tee');
  assert.equal(Number(product.price), 120);
  const { rows } = await db.query(
    'SELECT sku, size, stock FROM product_variants WHERE product_id = $1 ORDER BY sku', [product.id],
  );
  assert.deepEqual(rows, [{ sku: 'IT-M', size: 'M', stock: 0 }, { sku: 'IT-S', size: 'S', stock: 4 }]);
});

test("Excel's CSV UTF-8 files keep their first column", { skip }, async () => {
  // Excel starts these files with a byte order mark. If it stays on the
  // first header, "slug" is never found and the slug is made from the name.
  const res = await importCsv('﻿slug,name,price,category\r\nexcel-2026,Excel Jacket,400,Outerwear\r\n');
  assert.equal(res.status, 200);
  assert.equal(res.body.created, 1);
  assert.ok(await productBySlug('excel-2026'), 'saved under its own slug');
  assert.equal(await productBySlug('excel-jacket'), undefined, 'not under a slug made from the name');
});

test('a __proto__ header is just a column', { skip }, async () => {
  const res = await importCsv('slug,__proto__,name,price\nproto-check,anything,Proto Check,10\n');
  assert.equal(res.status, 200);
  assert.equal(res.body.created, 1);
  assert.equal((await productBySlug('proto-check')).name, 'Proto Check');
  assert.equal({}.anything, undefined);
});

// ── What can't be saved ──────────────────────────────────────────────
const HEADER = 'slug,name,price,category,sku,size,color,stock\n';
const refused = {
  'a size that is too long': ['cap,Cap,50,Hats,,One size fits everybody,Red,3', 'Line 2: the size "One size fits everybody" is too long. It can have 20 characters at most.'],
  'a name that is too long': [`cap,${'Cap '.repeat(80)},50,Hats,,M,Red,3`, `Line 2: the name "${'Cap '.repeat(10)}…" is too long. It can have 255 characters at most.`],
  'a price with a comma in it': ['cap,Cap,"1,200",Hats,,M,Red,3', 'Line 2: "1,200" can\'t be used as the price. Write it like 1200 or 1200.50.'],
  'a price below zero': ['cap,Cap,-5,Hats,,M,Red,3', 'Line 2: "-5" can\'t be used as the price. Write it like 1200 or 1200.50.'],
  'a price that is too high': ['cap,Cap,1000000000,Hats,,M,Red,3', 'Line 2: "1000000000" can\'t be used as the price. Write it like 1200 or 1200.50.'],
  'a stock figure in words': ['cap,Cap,50,Hats,,M,Red,ten', 'Line 2: "ten" can\'t be used as the stock. Write it like 12.'],
  'a later line of the product': ['cap,Cap,50,Hats,,M,Red,3\ncap,Cap,50,Hats,,L,Red,2.5', 'Line 3: "2.5" can\'t be used as the stock. Write it like 12.'],
};
for (const [what, [lines, reason]] of Object.entries(refused)) {
  test(`${what} is refused with the reason, and nothing of that product is saved`, { skip }, async () => {
    await db.query("DELETE FROM products WHERE slug IN ('cap', 'scarf')");
    const { status, body } = await importCsv(`${HEADER}${lines}\nscarf,Scarf,30.5,Hats,,,,\n`);
    assert.equal(status, 200);
    assert.deepEqual(body, { created: 1, updated: 0, skipped: [{ slug: 'cap', reason }] });
    assert.equal(await productBySlug('cap'), undefined);
    assert.equal(Number((await productBySlug('scarf')).price), 30.5, 'the others are saved');
  });
}

test('a line without a slug and a name is pointed out by its number', { skip }, async () => {
  const { body } = await importCsv(`${HEADER}\n,,50,Hats,,M,Red,3\n,***,50,Hats,,M,Red,3\n`);
  assert.deepEqual(body.skipped, [
    { row: 'Line 3', reason: 'It has no slug and no name' },
    { row: 'Line 4', reason: 'A slug can\'t be made from the name "***". Add one.' },
  ]);
});

test('an error in the database is logged, not shown', { skip }, async () => {
  await db.query("ALTER TABLE products ADD CONSTRAINT not_this_one CHECK (slug <> 'unlucky')");
  const { status, body } = await importCsv(`${HEADER}unlucky,Unlucky,50,Hats,,M,Red,3\n`);
  await db.query('ALTER TABLE products DROP CONSTRAINT not_this_one');
  assert.equal(status, 200);
  assert.deepEqual(body.skipped, [{ slug: 'unlucky', reason: 'Something went wrong on our side. Please try again.' }]);
});

test("a file that can't be read says where it goes wrong", { skip }, async () => {
  const cases = {
    'slug,name,price\nhat,Hat,50\ncap,Cap,1,200\n': 'Line 3 has more or fewer columns than the first line. A value with a comma in it needs quotes around it.',
    'slug,name,price\nheel,6" heel,50\n': "Line 2 couldn't be read. Check the quotes on it, and that the file was saved as CSV.",
    'slug;name;price\ncap;Cap;50\n': 'The first line has to name the columns, with commas between them, and one has to be "slug" or "name". The template has them all.',
  };
  for (const [file, reason] of Object.entries(cases)) {
    const { status, body } = await importCsv(file);
    assert.deepEqual([status, body.error], [400, reason]);
  }
});

test('an exported file can be changed and imported again', { skip }, async () => {
  await db.query('TRUNCATE products, product_variants CASCADE');
  await importCsv(`${HEADER}heel,"6"" heel, red",50,Shoes,,38,Red,3\nheel,"6"" heel, red",50,Shoes,H-39,39,Red,2\n`);
  const res = await fetch(`${base}/api/admin/products/export`, { headers: { authorization: `Bearer ${adminToken}` } });
  const changed = (await res.text()).replace('"Red","3"', '"Red","7"').replaceAll('"50.00"', '"60.00"');

  assert.deepEqual((await importCsv(changed)).body, { created: 0, updated: 1, skipped: [] });
  const { name, price } = await productBySlug('heel');
  assert.deepEqual([name, Number(price)], ['6" heel, red', 60]);
  const { rows } = await db.query('SELECT sku, size, stock FROM product_variants ORDER BY size');
  assert.deepEqual(rows, [{ sku: null, size: '38', stock: 7 }, { sku: 'H-39', size: '39', stock: 2 }]);
});

test('a SKU added in the file goes to the size it belongs to', { skip }, async () => {
  await db.query('TRUNCATE products, product_variants CASCADE');
  await importCsv(`${HEADER}cap,Cap,50,Hats,,M,Red,3\ncap,Cap,50,Hats,,L,Red,3\n`);
  await importCsv(`${HEADER}cap,Cap,50,Hats,CAP-M,M,Red,4\n`);
  await importCsv(`${HEADER}cap,Cap,50,Hats,CAP-M,M,Blue,5\n`); // then it's the SKU that counts
  const { rows } = await db.query('SELECT sku, size, color, stock FROM product_variants ORDER BY size');
  assert.deepEqual(rows, [{ sku: null, size: 'L', color: 'Red', stock: 3 }, { sku: 'CAP-M', size: 'M', color: 'Blue', stock: 5 }]);
});

// ── What a file leaves out, and which size a line means ──────────────
// Every size there is, as "slug: size color sku stock".
const sizes = async () => (await db.query(
  `SELECT p.slug, v.size, v.color, v.sku, v.stock FROM products p JOIN product_variants v ON v.product_id = p.id ORDER BY p.slug, v.id`,
)).rows.map(({ slug, ...v }) => `${slug}: ${Object.values(v).map((value) => value ?? '-').join(' ')}`);
const product = (slug) => db.query('SELECT name, price, category FROM products WHERE slug = $1', [slug]).then(({ rows }) => rows[0]);

test('what the file leaves out stays as it is', { skip }, async () => {
  await db.query('TRUNCATE products, product_variants CASCADE');
  await importCsv(`${HEADER}cap,Nice Cap,50,Hats,CAP-M,M,Red,3\n`);
  // Columns that aren't there, and cells that are empty.
  for (const file of ['slug,sku,stock\ncap,CAP-M,7\n', 'slug,name,price,sku,size,color,stock\ncap,,,,M,Red,\n', 'slug,price\ncap,\n']) {
    assert.deepEqual((await importCsv(file)).body, { created: 0, updated: 1, skipped: [] }, file);
    assert.deepEqual(await product('cap'), { name: 'Nice Cap', price: '50.00', category: 'Hats' }, file);
    assert.deepEqual(await sizes(), ['cap: M Red CAP-M 7'], file);
  }
  // An empty category means none.
  await importCsv('slug,category\ncap,\n');
  assert.deepEqual(await product('cap'), { name: 'Nice Cap', price: '50.00', category: null });
});

test("a slug that isn't in the store makes a new product only with a price", { skip }, async () => {
  await db.query('TRUNCATE products, product_variants CASCADE');
  await importCsv(`${HEADER}cap,Cap,50,Hats,CAP-M,M,Red,3\n`);
  assert.deepEqual((await importCsv('slug,sku,stock\ncapp,CAP-M,7\n')).body, {
    created: 0, updated: 0, skipped: [{ slug: 'capp', reason: "There's no product with this slug yet, and a new one needs a price." }],
  });
  assert.equal(await product('capp'), undefined);
  assert.deepEqual(await sizes(), ['cap: M Red CAP-M 3']);
});

test('an SKU that several sizes share leaves each of them as it is', { skip }, async () => {
  await db.query('TRUNCATE products, product_variants CASCADE');
  const file = `${HEADER}tee,Tee,50,Tops,TEE,S,Red,1\ntee,Tee,50,Tops,TEE,M,Red,2\n`;
  for (const time of ['new', 'again']) {
    await importCsv(file);
    assert.deepEqual(await sizes(), ['tee: S Red TEE 1', 'tee: M Red TEE 2'], time);
  }
  // Also when only one had it until now.
  await importCsv(`${HEADER}cap,Cap,50,Hats,CAP,S,Red,1\n`);
  await importCsv(`${HEADER}cap,Cap,50,Hats,CAP,S,Red,1\ncap,Cap,50,Hats,CAP,M,Red,2\n`);
  assert.deepEqual((await sizes()).slice(0, 2), ['cap: S Red CAP 1', 'cap: M Red CAP 2']);
});

test("a changed SKU doesn't add the size again", { skip }, async () => {
  await db.query('TRUNCATE products, product_variants CASCADE');
  await importCsv(`${HEADER}cap,Cap,50,Hats,CPA-M,M,Red,3\ncap,Cap,50,Hats,CAP-L,L,Red,4\n`);
  await importCsv(`${HEADER}cap,Cap,50,Hats,CAP-M,M,Red,3\ncap,Cap,50,Hats,CAP-L,L,Red,4\n`);
  assert.deepEqual(await sizes(), ['cap: M Red CAP-M 3', 'cap: L Red CAP-L 4']);
  // Two SKUs in one size and color are two things, if the file has both.
  await importCsv(`${HEADER}cap,Cap,50,Hats,CAP-M,M,Red,3\ncap,Cap,50,Hats,CAP-M2,M,Red,5\n`);
  assert.deepEqual(await sizes(), ['cap: M Red CAP-M 3', 'cap: L Red CAP-L 4', 'cap: M Red CAP-M2 5']);
});

test('lines copied for a new product leave the first one its sizes', { skip }, async () => {
  await db.query('TRUNCATE products, product_variants CASCADE');
  await importCsv(`${HEADER}cap,Cap,50,Hats,CAP-M,M,Red,3\n`);
  await importCsv(`${HEADER}cap,Cap,50,Hats,CAP-M,M,Red,3\nhat,Hat,60,Hats,CAP-M,M,Red,8\n`);
  assert.deepEqual(await sizes(), ['cap: M Red CAP-M 3', 'hat: M Red CAP-M 8']);
  // The new one can still be put right: its color, and then its SKU.
  await importCsv(`${HEADER}cap,Cap,50,Hats,CAP-M,M,Red,3\nhat,Hat,60,Hats,CAP-M,M,Blue,8\n`);
  await importCsv(`${HEADER}cap,Cap,50,Hats,CAP-M,M,Red,3\nhat,Hat,60,Hats,HAT-M,M,Blue,8\n`);
  assert.deepEqual(await sizes(), ['cap: M Red CAP-M 3', 'hat: M Blue HAT-M 8']);
});

test('a product whose last line fails is left as it was', { skip }, async () => {
  await db.query('TRUNCATE products, product_variants CASCADE');
  await importCsv(`${HEADER}cap,Cap,50,Hats,CAP-M,M,Red,3\n`);
  await db.query("ALTER TABLE product_variants ADD CONSTRAINT not_this_one CHECK (size <> 'XXL')");
  const { body } = await importCsv(`${HEADER}cap,Cap,80,Hats,CAP-M,M,Red,9\ncap,Cap,80,Hats,CAP-XXL,XXL,Red,9\n`);
  await db.query('ALTER TABLE product_variants DROP CONSTRAINT not_this_one');
  assert.deepEqual(body, { created: 0, updated: 0, skipped: [{ slug: 'cap', reason: 'Something went wrong on our side. Please try again.' }] });
  assert.deepEqual([(await product('cap')).price, ...await sizes()], ['50.00', 'cap: M Red CAP-M 3']);
});

// The upload limits, through the real route and the real multer.
test('a file over the 10 MB limit is refused, with the reason', { skip }, async () => {
  const res = await importCsv('x'.repeat(10 * 1024 * 1024 + 1));
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'File too large');
});

test("an upload cut off halfway is an error, and the next one still works", { skip }, async () => {
  const cut = await fetch(`${base}/api/admin/products/import`, {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'multipart/form-data; boundary=x' },
    body: '--x\r\nContent-Disposition: form-data; name="file"; filename="products.csv"\r\n\r\nslug,name',
  });
  assert.ok(cut.status >= 400, `answered ${cut.status}`);
  assert.equal((await importCsv('slug,name,price\nafter-cut,After Cut,10\n')).status, 200);
});
