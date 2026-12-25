import express from 'express';
import slugify from 'slugify';
import multer from 'multer';
import { parse as parseCsv, CsvError } from 'csv-parse/sync';
import { body, validationResult } from 'express-validator';
import { query, tx } from '../db/index.js';
import jwt from 'jsonwebtoken';
import { asyncHandler, badRequest, notFound, forbidden, HttpError } from '../utils/helpers.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { GENERIC_ERROR } from '../middleware/errorHandler.js';
import { adminLimiter } from '../utils/rateLimiter.js';
import { logAdminAction } from '../utils/adminLog.js';
import { sendEmail, emailInBackground, emailTemplates } from '../utils/email.js';
import { sendSMS } from '../utils/sms.js';
import { refundTransaction } from '../utils/paystackHelper.js';
import { checkAndQualifyReferral, generateReferralCode } from '../utils/referral.js';
import { accountOf, isEmail, storedAddress } from '../utils/emailAddress.js';
import { renderTemplate } from '../utils/templateRenderer.js';
import crypto from 'crypto';
import { getSettings, invalidateSettings } from '../utils/settingsCache.js';
import { runAbandonedCartJob } from '../jobs/abandonedCart.js';
import { runLoyaltyExpireJob } from '../jobs/loyaltyExpire.js';
import { awardPointsForOrder, clawbackPointsForOrder } from '../utils/loyalty.js';
import { lockOrder, refundedSoFar, rollbackPreorderCount, returnCreditSpent, returnPointsRedeemed } from '../utils/refunds.js';
import { refundPayment, startPayment } from '../utils/payments.js';
import { ORDER_STATUSES, statusLabel, setOrderStatus, notifyOrderStatus } from '../utils/orderStatus.js';
import { variantsById, wholeQuantity, addOrderItem, changeOrderItems, totalsForItems } from '../utils/orderItems.js';
import { byStockOrder } from '../utils/stockOrder.js';
import { logger } from '../utils/logger.js';
import { normalizeCategory } from '../utils/category.js';
import { notifyBackInStock, isMissingTable } from '../utils/stockAlerts.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

const router = express.Router();
router.use(adminLimiter, requireAuth, requireAdmin);

// Back-in-stock alerts go out after any successful admin change, instead of
// being wired into each of the ~10 places stock can change (edits,
// adjustments, CSV import, return restocks, pre-order release): no path can
// be missed. When nobody is waiting it's one indexed query. The response is
// sent once the check finishes.
router.use((req, res, next) => {
  if (req.method === 'GET') return next();
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 400) return json(body);
    notifyBackInStock()
      .catch((err) => logger.error('back-in-stock check failed', { err: err.message }))
      .finally(() => json(body));
    return res;
  };
  next();
});

// Size chart from the admin form, reduced to a small, predictable shape:
// { unit, columns: [..], rows: [[..]], note }. Anything unusable → null.
function cleanSizeChart(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cell = (v) => String(v ?? '').trim().slice(0, 24);
  const columns = (Array.isArray(raw.columns) ? raw.columns : []).map(cell).filter(Boolean).slice(0, 8);
  if (columns.length < 2) return null;
  const rows = (Array.isArray(raw.rows) ? raw.rows : [])
    .map((r) => columns.map((_, i) => cell(Array.isArray(r) ? r[i] : '')))
    .filter((r) => r[0])
    .slice(0, 30);
  if (!rows.length) return null;
  return {
    unit: raw.unit === 'in' ? 'in' : 'cm',
    columns,
    rows,
    note: String(raw.note ?? '').trim().slice(0, 280) || null,
  };
}

// Saved only when the form sends it, so products work unchanged until the
// October migration adds the columns.
async function saveSizeChart(productId, p, row) {
  if (!('size_chart' in p) && !('fit_note' in p)) return;
  const chart = cleanSizeChart(p.size_chart);
  const fit = String(p.fit_note ?? '').trim().slice(0, 200) || null;
  try {
    await query('UPDATE products SET size_chart = $1, fit_note = $2 WHERE id = $3', [chart, fit, productId]);
  } catch (err) {
    if (isMissingTable(err)) throw badRequest('Size charts need the database update in backend/sql/2026-10_features.sql. The rest of the product was saved.');
    throw err;
  }
  row.size_chart = chart;
  row.fit_note = fit;
}

// What still points at something an admin wants to delete, by the table Postgres
// names when it refuses. An order keeps what was bought and the code it used.
const USED_BY = {
  order_items: 'is in an order',
  return_items: 'is in an order',
  cart_items: "is in somebody's bag",
  order_coupons: 'was used on an order',
};

// Runs a delete. If something still points at the row, the admin is told what
// that is and what to do instead.
async function unlessUsed(run, explain) {
  try {
    await run();
  } catch (err) {
    if (err.code !== '23503') throw err; // foreign key violation
    throw new HttpError(409, explain(USED_BY[err.table] ?? 'is still used in the store'));
  }
}

const deleteProduct = (id) => unlessUsed(
  () => query('DELETE FROM products WHERE id = $1', [id]),
  (why) => `This product ${why}, so it can't be deleted. Deactivate it instead to take it out of the shop.`
);
const deleteCoupon = (id) => unlessUsed(
  () => query('DELETE FROM coupons WHERE id = $1', [id]),
  (why) => `This code ${why}, so it can't be deleted. Deactivate it instead and nobody can use it.`
);
const sizeName = ({ size, color, sku }) => [size, color].filter(Boolean).join(' / ') || sku || 'That size';
// A size taken off the product form.
const removeSize = (client, size) => unlessUsed(
  () => client.query('DELETE FROM product_variants WHERE id = $1', [size.id]),
  (why) => `${sizeName(size)} ${why}, so it can't be removed. Nothing was saved. Reload the page and set its stock to 0 instead.`
);

// The stock a product form or an imported file leaves a size with. The store goes
// on selling while an admin works on it, so they also say what the stock was when
// the admin got it (`stock_seen`). A number nobody touched stays what it is now.
// One typed over a number that has changed since isn't used: null. Except 0: no
// more to sell, however many there are. Without `stock_seen`, it's the number
// that's asked for.
function stockToSave(now, { stock, stock_seen: seen }) {
  const wanted = Number(stock) || 0;
  if (seen == null) return wanted;
  if (wanted === seen) return now;
  return now === seen || wanted === now || wanted === 0 ? wanted : null;
}

const jobLastRun = new Map();
function checkJobCooldown(jobId) {
  const last = jobLastRun.get(jobId) ?? 0;
  if (Date.now() - last < 60_000) throw badRequest('Job triggered too recently — wait 1 minute');
  jobLastRun.set(jobId, Date.now());
}

// ───────── Dashboard ─────────
router.get('/dashboard/stats', asyncHandler(async (_req, res) => {
  const [revenue30, prevRevenue30, orders30, prevOrders30, users, products, abandonedCartsResult] = await Promise.all([
    query(`SELECT COALESCE(SUM(total),0)::float AS v FROM orders
             WHERE payment_status='paid' AND created_at >= NOW() - INTERVAL '30 days'`),
    query(`SELECT COALESCE(SUM(total),0)::float AS v FROM orders
             WHERE payment_status='paid'
               AND created_at >= NOW() - INTERVAL '60 days'
               AND created_at <  NOW() - INTERVAL '30 days'`),
    query(`SELECT COUNT(*)::int AS v FROM orders WHERE created_at >= NOW() - INTERVAL '30 days'`),
    query(`SELECT COUNT(*)::int AS v FROM orders
             WHERE created_at >= NOW() - INTERVAL '60 days'
               AND created_at <  NOW() - INTERVAL '30 days'`),
    query(`SELECT COUNT(*)::int AS v FROM users WHERE role='customer'`),
    query(`SELECT COUNT(*)::int AS v FROM products`),
    query(`SELECT COUNT(*)::int AS v FROM carts c
             WHERE c.user_id IS NOT NULL
               AND c.updated_at BETWEEN NOW() - INTERVAL '72 hours' AND NOW() - INTERVAL '3 hours'
               AND (SELECT COUNT(*) FROM cart_items WHERE cart_id = c.id) > 0
               AND NOT EXISTS (
                 SELECT 1 FROM orders o
                 WHERE o.user_id = c.user_id
                   AND o.payment_status = 'paid'
                   AND o.created_at > c.updated_at
               )`),
  ]);
  const pct = (curr, prev) => {
    if (!prev) return curr ? 100 : 0;
    return Math.round(((curr - prev) / prev) * 100);
  };
  res.json({
    revenue: revenue30.rows[0].v,
    revenueDelta: pct(revenue30.rows[0].v, prevRevenue30.rows[0].v),
    orders: orders30.rows[0].v,
    ordersDelta: pct(orders30.rows[0].v, prevOrders30.rows[0].v),
    customers: users.rows[0].v,
    products: products.rows[0].v,
    abandonedCarts: abandonedCartsResult.rows[0].v,
  });
}));

router.get('/dashboard/recent-orders', asyncHandler(async (_req, res) => {
  const { rows } = await query(
    `SELECT o.id, o.order_number, o.total, o.status, o.payment_status, o.created_at,
            COALESCE(u.email, o.email) AS customer_email, u.name AS user_name
     FROM orders o LEFT JOIN users u ON u.id = o.user_id
     ORDER BY o.created_at DESC LIMIT 10`
  );
  res.json(rows);
}));

router.get('/dashboard/low-stock', asyncHandler(async (_req, res) => {
  const { rows } = await query(
    `SELECT pv.id, pv.sku, pv.size, pv.color, pv.stock, p.name AS product_name, p.slug
     FROM product_variants pv JOIN products p ON p.id = pv.product_id
     WHERE pv.stock <= 5 ORDER BY pv.stock ASC LIMIT 20`
  );
  res.json(rows);
}));

// ───────── Image Upload ─────────
router.post('/upload', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) throw badRequest('No file provided');
  const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;
  if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
    throw badRequest('Cloudinary not configured — use URL entry instead');
  }
  const { v2: cloudinary } = await import('cloudinary');
  cloudinary.config({
    cloud_name: CLOUDINARY_CLOUD_NAME,
    api_key: CLOUDINARY_API_KEY,
    api_secret: CLOUDINARY_API_SECRET,
  });
  const result = await new Promise((resolve, reject) => {
    cloudinary.uploader
      .upload_stream({ folder: 'urbanpulse', resource_type: 'image' }, (err, r) =>
        err ? reject(err) : resolve(r)
      )
      .end(req.file.buffer);
  });
  res.json({ secure_url: result.secure_url });
}));

// ───────── Products ─────────
router.get('/products', asyncHandler(async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Number(req.query.limit) || 20);
  const offset = (page - 1) * limit;
  const search = req.query.q || req.query.search;
  const params = [];
  let where = '';
  if (search) { params.push(`%${search}%`); where = `WHERE name ILIKE $1 OR slug ILIKE $1`; }
  const total = (await query(`SELECT COUNT(*)::int FROM products ${where}`, params)).rows[0].count;
  params.push(limit); params.push(offset);
  const { rows } = await query(
    `SELECT id, slug, name, price, compare_at_price, category, images, rating, is_active, is_featured, created_at,
            (SELECT COALESCE(SUM(stock),0) FROM product_variants WHERE product_id = products.id) AS total_stock
     FROM products ${where} ORDER BY created_at DESC LIMIT $${params.length-1} OFFSET $${params.length}`,
    params
  );
  res.json({ items: rows, data: rows, total, page, limit });
}));

router.get('/products/:id(\\d+)', asyncHandler(async (req, res) => {
  const { rows } = await query(`SELECT * FROM products WHERE id = $1`, [req.params.id]);
  if (!rows[0]) return res.status(404).json({ message: 'Not found' });
  const variants = (await query(
    `SELECT * FROM product_variants WHERE product_id = $1 ORDER BY id`, [req.params.id]
  )).rows;
  res.json({ ...rows[0], variants });
}));

router.post(
  '/products',
  body('name').isString().trim().isLength({ min: 1 }),
  body('price').isFloat({ min: 0 }),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation', errors.array());
    const p = req.body;
    const slug = p.slug || slugify(p.name, { lower: true, strict: true });
    if (p.is_preorder && p.preorder_ships_at && new Date(p.preorder_ships_at) <= new Date())
      throw badRequest('preorder_ships_at must be a future date');
    const { rows } = await query(
      `INSERT INTO products
         (slug,name,description,price,compare_at_price,images,category,tags,is_active,
          is_preorder,preorder_ships_at,preorder_limit,is_featured)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [slug, p.name, p.description ?? '', p.price, p.compare_at_price ?? null,
       p.images ?? [], normalizeCategory(p.category), p.tags ?? [], p.is_active ?? true,
       p.is_preorder ?? false, p.preorder_ships_at ?? null, p.preorder_limit ?? null,
       p.is_featured ?? false]
    );
    const product = rows[0];
    if (Array.isArray(p.variants) && p.variants.length) {
      for (const v of p.variants) {
        await query(
          `INSERT INTO product_variants (product_id,size,color,sku,stock,price_adjustment)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [product.id, v.size || null, v.color || null, v.sku || null, Number(v.stock) || 0, Number(v.price_adjustment) || 0]
        );
      }
    }
    await saveSizeChart(product.id, p, product);
    await logAdminAction(req.user.id, 'product.create', { id: product.id }, req.ip);
    res.status(201).json(product);
  })
);

router.put('/products/:id', asyncHandler(async (req, res) => {
  const p = req.body;
  if (p.is_preorder && p.preorder_ships_at && new Date(p.preorder_ships_at) <= new Date())
    throw badRequest('preorder_ships_at must be a future date');
  // One transaction: a form that's refused leaves the product as it was.
  const product = await tx(async (client) => {
    // The sizes before the product, as orders take them (utils/stockOrder.js).
    const { rows: existing } = Array.isArray(p.variants)
      ? await client.query('SELECT id, size, color, sku, stock FROM product_variants WHERE product_id = $1 ORDER BY id FOR NO KEY UPDATE', [req.params.id])
      : { rows: [] };
    const { rows: [saved] } = await client.query(
      `UPDATE products SET
        name = COALESCE($1,name),
        description = COALESCE($2,description),
        price = COALESCE($3,price),
        compare_at_price = $4,
        images = COALESCE($5,images),
        category = COALESCE($6,category),
        tags = COALESCE($7,tags),
        is_active = COALESCE($8,is_active),
        slug = COALESCE($9,slug),
        is_preorder = COALESCE($10,is_preorder),
        preorder_ships_at = $11,
        preorder_limit = $12,
        is_featured = COALESCE($13,is_featured),
        updated_at = NOW()
       WHERE id = $14 RETURNING *`,
      [p.name ?? null, p.description ?? null, p.price ?? null, p.compare_at_price ?? null,
       p.images ?? null, normalizeCategory(p.category), p.tags ?? null, p.is_active ?? null, p.slug ?? null,
       p.is_preorder ?? null, p.preorder_ships_at ?? null, p.preorder_limit ?? null,
       p.is_featured ?? null, req.params.id]
    );
    if (!saved) throw notFound();
    // Replace variants if provided
    if (Array.isArray(p.variants)) {
      const sent = new Map(p.variants.filter(v => v.id).map(v => [v.id, v]));
      const stock = new Map(existing.filter(e => sent.has(e.id)).map(e => [e.id, stockToSave(e.stock, sent.get(e.id))]));
      const changed = existing.filter(e => stock.get(e.id) === null);
      if (changed.length) {
        const list = changed.map(e => `${sizeName(e)} from ${sent.get(e.id).stock_seen} to ${e.stock}`).join(', ');
        throw new HttpError(409, `The stock changed while you were editing: ${list}. Nothing was saved.`, {
          stock: Object.fromEntries(existing.map(e => [e.id, e.stock])),
        });
      }
      for (const e of existing) {
        if (!sent.has(e.id)) await removeSize(client, e);
      }
      for (const v of p.variants) {
        if (v.id) {
          await client.query(
            `UPDATE product_variants
                SET size = $1, color = $2, sku = $3, stock = $4, price_adjustment = $5
              WHERE id = $6 AND product_id = $7`,
            [v.size || null, v.color || null, v.sku || null, stock.get(v.id), Number(v.price_adjustment) || 0, v.id, req.params.id]
          );
        } else if (v.size || v.color || v.sku) {
          await client.query(
            `INSERT INTO product_variants (product_id,size,color,sku,stock,price_adjustment)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [req.params.id, v.size || null, v.color || null, v.sku || null, Number(v.stock) || 0, Number(v.price_adjustment) || 0]
          );
        }
      }
    }
    return saved;
  });
  await saveSizeChart(product.id, p, product);
  await logAdminAction(req.user.id, 'product.update', { id: product.id }, req.ip);
  res.json(product);
}));

router.delete('/products/:id', asyncHandler(async (req, res) => {
  await deleteProduct(req.params.id);
  await logAdminAction(req.user.id, 'product.delete', { id: Number(req.params.id) }, req.ip);
  res.json({ ok: true });
}));

router.post('/products/:id/variants', asyncHandler(async (req, res) => {
  const { size, color, sku, stock } = req.body;
  const { rows } = await query(
    `INSERT INTO product_variants (product_id,size,color,sku,stock) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [req.params.id, size, color, sku, stock ?? 0]
  );
  res.status(201).json(rows[0]);
}));

router.put('/variants/:id', asyncHandler(async (req, res) => {
  const { size, color, sku, stock } = req.body;
  const { rows } = await query(
    `UPDATE product_variants SET
      size=COALESCE($1,size), color=COALESCE($2,color),
      sku=COALESCE($3,sku), stock=COALESCE($4,stock)
     WHERE id=$5 RETURNING *`,
    [size ?? null, color ?? null, sku ?? null, stock ?? null, req.params.id]
  );
  if (!rows[0]) throw notFound();
  res.json(rows[0]);
}));

router.delete('/variants/:id', asyncHandler(async (req, res) => {
  await unlessUsed(
    () => query('DELETE FROM product_variants WHERE id = $1', [req.params.id]),
    (why) => `This size ${why}, so it can't be deleted. Set its stock to 0 instead.`
  );
  res.json({ ok: true });
}));

// CSV import
// Every line of the file, with its number. A file that can't be read says why.
function readImport(file) {
  let lines;
  try {
    lines = parseCsv(file.buffer.toString('utf8'), {
      columns: true, skip_empty_lines: true, trim: true,
      on_record: (row, { lines: number }) => ({ row, number }),
    });
  } catch (err) {
    if (!(err instanceof CsvError)) throw err;
    throw badRequest(err.code === 'CSV_RECORD_INCONSISTENT_COLUMNS'
      ? `Line ${err.lines} has more or fewer columns than the first line. A value with a comma in it needs quotes around it.`
      : `Line ${err.lines} couldn't be read. Check the quotes on it, and that the file was saved as CSV.`);
  }
  if (lines.length && !('slug' in lines[0].row) && !('name' in lines[0].row)) {
    throw badRequest('The first line has to name the columns, with commas between them, and one has to be "slug" or "name". The template has them all.');
  }
  return lines;
}

// The longest text each column can hold, and the numbers.
const IMPORT_TEXT = { slug: 255, name: 255, category: 100, sku: 100, size: 20, color: 50 };
const PIECES = { pattern: /^\d+$/, max: 2147483647, like: '12' };
const IMPORT_NUMBERS = {
  price: { pattern: /^(\d+\.?\d*|\.\d+)$/, max: 99999999.99, like: '1200 or 1200.50' },
  stock: PIECES,
  stock_when_exported: PIECES,
};
// Refuses a line that can't be saved as it is, and says what's wrong with it.
function checkImportLine({ row, number }) {
  const shown = (value) => `"${value.length > 40 ? `${value.slice(0, 40)}…` : value}"`;
  for (const [column, max] of Object.entries(IMPORT_TEXT)) {
    if (row[column]?.length > max) {
      throw badRequest(`Line ${number}: the ${column} ${shown(row[column])} is too long. It can have ${max} characters at most.`);
    }
  }
  for (const [column, { pattern, max, like }] of Object.entries(IMPORT_NUMBERS)) {
    const value = row[column];
    if (value && !(pattern.test(value) && Number(value) <= max)) {
      throw badRequest(`Line ${number}: ${shown(value)} can't be used as the ${column}. Write it like ${like}.`);
    }
  }
}

// The size a line means. `lines` are the product's lines, `sizes` its sizes and
// any others with an SKU on them, and `skus` counts each SKU in the whole file.
function sizeOnLine(line, { lines, sizes, productId, skus }) {
  const sameSku = (list) => list.filter(({ sku }) => line.sku && sku === line.sku);
  const own = sizes.filter((s) => s.product_id === productId);
  // The one with its SKU, unless several share it.
  if (sameSku(own).length === 1 && sameSku(lines).length === 1) return sameSku(own)[0];
  // One that moves here from another product. Copied lines leave it there.
  if (!sameSku(own).length && sameSku(sizes).length === 1 && skus.get(line.sku) === 1) return sameSku(sizes)[0];
  // The one in that size and color, unless another line has its SKU.
  const same = (a, b) => (a ?? '').trim() === (b ?? '').trim();
  return own.find((s) => same(s.size, line.size) && same(s.color, line.color)
    && (!line.sku || !s.sku || s.sku === line.sku || !lines.some(({ sku }) => sku === s.sku)));
}

// Saves one product of the file with its sizes, or nothing of it. A column that
// isn't in the file, and an empty name, price, SKU or stock, leave what's there.
// Returns whether the product is new, and why a stock figure wasn't used.
const importProduct = (slug, meta, lines, skus) => tx(async (client) => {
  // The sizes before the product, as orders take them (utils/stockOrder.js).
  const { rows: sizes } = await client.query(
    `SELECT id, product_id, sku, size, color, stock FROM product_variants
      WHERE product_id = (SELECT id FROM products WHERE slug = $1) OR sku = ANY($2::text[])
      ORDER BY id FOR NO KEY UPDATE`,
    [slug, lines.map((v) => v.sku).filter(Boolean)]
  );
  const { rows: [product] } = await client.query(
    `INSERT INTO products (slug, name, description, price, category, images, tags, is_active)
     VALUES ($1::text, COALESCE($2::text, $1::text), '', COALESCE($3::numeric, 0), $4, '{}', '{}', true)
     ON CONFLICT (slug) DO UPDATE SET
       name       = COALESCE($2::text, products.name),
       price      = COALESCE($3::numeric, products.price),
       category   = CASE WHEN $5 THEN EXCLUDED.category ELSE products.category END,
       updated_at = NOW()
     RETURNING id, (xmax = 0) AS inserted`,
    [slug, meta.name || null, meta.price || null, normalizeCategory(meta.category), 'category' in meta]
  );
  if (product.inserted && !meta.price) {
    throw badRequest("There's no product with this slug yet, and a new one needs a price.");
  }

  const notUsed = [];
  for (const v of lines) {
    const known = sizeOnLine(v, { lines, sizes, productId: product.id, skus });
    const size = {
      product_id: product.id,
      sku: v.sku || known?.sku || null,
      size: ('size' in v ? v.size : known?.size) || null,
      color: ('color' in v ? v.color : known?.color) || null,
    };
    if (!known) {
      const { rows: [added] } = await client.query(
        `INSERT INTO product_variants (product_id, sku, size, color, stock) VALUES ($1,$2,$3,$4,$5)
         RETURNING id, product_id, sku, size, color, stock`,
        [...Object.values(size), Number(v.stock) || 0]
      );
      sizes.push(added);
      continue;
    }
    const seen = v.stock_when_exported ? Number(v.stock_when_exported) : null;
    const stock = v.stock ? stockToSave(known.stock, { stock: v.stock, stock_seen: seen }) : known.stock;
    if (stock === null) {
      notUsed.push(`${sizeName(known)}: the stock went from ${seen} to ${known.stock} after this file was exported, so your ${Number(v.stock)} wasn't used. Set it on the product's page. The rest of the product was saved.`);
    }
    await client.query(
      'UPDATE product_variants SET product_id = $1, sku = $2, size = $3, color = $4, stock = $5 WHERE id = $6',
      [...Object.values(size), stock ?? known.stock, known.id]
    );
    Object.assign(known, size); // for the next lines
  }
  return { isNew: product.inserted, notUsed };
});

router.post('/products/import', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) throw badRequest('No file provided');

  let created = 0, updated = 0;
  const skipped = [];

  const bySlug = new Map();
  const skus = new Map();
  for (const line of readImport(req.file)) {
    const { row } = line;
    if (row.sku) skus.set(row.sku, (skus.get(row.sku) ?? 0) + 1);
    const slug = row.slug || slugify(row.name ?? '', { lower: true, strict: true });
    if (!slug) {
      skipped.push({
        row: `Line ${line.number}`,
        reason: row.name ? `A slug can't be made from the name "${row.name}". Add one.` : 'It has no slug and no name',
      });
      continue;
    }
    if (!bySlug.has(slug)) bySlug.set(slug, { meta: row, variants: [], lines: [] });
    const product = bySlug.get(slug);
    product.lines.push(line);
    if (row.sku || row.size || row.color) product.variants.push(row);
  }

  for (const [slug, { meta, variants, lines }] of bySlug) {
    try {
      // All of the product's lines first, so none of it is saved if one can't be.
      lines.forEach(checkImportLine);
      const { isNew, notUsed } = await importProduct(slug, meta, variants, skus);
      isNew ? created++ : updated++;
      for (const reason of notUsed) skipped.push({ slug, reason });
    } catch (err) {
      skipped.push({ slug, reason: bulkFailure(slug, err).reason });
    }
  }

  await logAdminAction(req.user.id, 'product.import', { created, updated, skipped: skipped.length }, req.ip);
  res.json({ created, updated, skipped });
}));

// CSV export. It has the stock twice, so that importing the file can tell which
// numbers were changed in it, and what has sold since.
router.get('/products/export', asyncHandler(async (_req, res) => {
  const { rows } = await query(
    `SELECT p.id, p.slug, p.name, p.price, p.category,
            v.sku, v.size, v.color, v.stock, v.stock AS stock_when_exported
     FROM products p LEFT JOIN product_variants v ON v.product_id = p.id
     ORDER BY p.id, v.id`
  );
  const headers = ['id','slug','name','price','category','sku','size','color','stock','stock_when_exported'];
  const csv = [headers.join(',')];
  for (const r of rows) {
    csv.push(headers.map(h => `"${String(r[h] ?? '').replaceAll('"', '""')}"`).join(','));
  }
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="products.csv"');
  res.send(csv.join('\n'));
}));

// ───────── Orders ─────────
router.get('/orders', asyncHandler(async (req, res) => {
  const { status, payment_method, has_preorder } = req.query;
  const params = [];
  const conditions = [];
  if (status)         { params.push(status);         conditions.push(`o.status = $${params.length}`); }
  if (payment_method) { params.push(payment_method); conditions.push(`o.payment_method = $${params.length}`); }
  if (has_preorder === 'true') {
    conditions.push(`EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.is_preorder = true)`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows } = await query(
    `SELECT o.id, o.order_number, o.total, o.status, o.payment_status, o.payment_method, o.created_at,
            o.user_id, o.source,
            COALESCE(u.email, o.email) AS customer_email,
            u.name AS user_name
     FROM orders o LEFT JOIN users u ON u.id = o.user_id
     ${where} ORDER BY o.created_at DESC LIMIT 200`,
    params
  );
  res.json({ items: rows, data: rows });
}));

// ───────── Order detail ─────────
router.get('/orders/:id', asyncHandler(async (req, res) => {
  const { rows: [order] } = await query(
    `SELECT o.*, COALESCE(u.name, o.email) AS customer_name, u.email AS user_email
     FROM orders o LEFT JOIN users u ON o.user_id = u.id
     WHERE o.id = $1`,
    [req.params.id]
  );
  if (!order) throw notFound('Order not found');

  const [{ rows: items }, { rows: history }, { rows: edits }] = await Promise.all([
    query(
      `SELECT oi.*, pv.sku, pv.size, pv.color, p.name AS product_name, p.images
       FROM order_items oi
       JOIN product_variants pv ON oi.variant_id = pv.id
       JOIN products p ON pv.product_id = p.id
       WHERE oi.order_id = $1`,
      [req.params.id]
    ),
    query('SELECT * FROM order_status_history WHERE order_id=$1 ORDER BY created_at ASC', [req.params.id]),
    query(
      `SELECT oe.*, u.name AS admin_name FROM order_edits oe
       LEFT JOIN users u ON oe.admin_id = u.id
       WHERE oe.order_id=$1 ORDER BY oe.created_at DESC`,
      [req.params.id]
    ),
  ]);

  res.json({ ...order, items, status_history: history, edits });
}));

// What's wrong with a form, in the words of its first problem.
function checkForm(req) {
  const errors = validationResult(req).array();
  if (errors.length) throw badRequest(errors[0].msg, errors);
}

// Addresses the way checkout stores them. The admin forms used to send two of
// the fields as address_line1 and region, which receipts, emails and order
// tracking don't read. Where an address has both, the admin's is the newer.
function tidyAddress({ address_line1: line1, region: state, ...address }) {
  return { ...address, ...(line1 ? { line1 } : {}), ...(state ? { state } : {}) };
}

const cedis = (v) => `GH₵ ${Number(v).toFixed(2)}`;

// ───────── Manual order creation ─────────

// The account a New order goes on. A new email gets an account in the name the
// admin gives; the customer can set its password with "Forgot password".
async function customerForOrder(client, { user_id, email, name, phone }) {
  const typed = String(email ?? '').trim();
  if (!user_id && !isEmail(typed)) throw badRequest("Enter the customer's email address");
  const id = user_id || (await accountOf(client, typed))?.id;
  if (id) {
    const { rows: [u] } = await client.query('SELECT id, email, name, phone FROM users WHERE id=$1', [id]);
    if (!u) throw notFound('Customer not found');
    return u;
  }

  const fullName = String(name ?? '').trim().slice(0, 100);
  if (!fullName) throw badRequest('No customer has that email yet. To add them, choose "New customer" and enter their name.');
  let referralCode;
  for (let attempt = 0; attempt < 5; attempt++) {
    referralCode = generateReferralCode();
    const { rows: [clash] } = await client.query('SELECT 1 FROM users WHERE referral_code = $1', [referralCode]);
    if (!clash) break;
  }
  const { rows: [created] } = await client.query(
    `INSERT INTO users (email, name, phone, role, referral_code) VALUES ($1,$2,$3,'customer',$4)
     RETURNING id, email, name, phone`,
    [storedAddress(typed), fullName, String(phone ?? '').trim().slice(0, 50) || null, referralCode]
  );
  return created;
}

// Emails the customer the link to pay with, and returns it so the admin can
// also send it another way. If Paystack can't make one, nobody could pay the
// order, so it's cancelled and its stock goes back.
async function sendPaymentLink(order) {
  let url;
  try {
    ({ authorization_url: url } = await startPayment(order));
  } catch (err) {
    logger.error('Payment link for a manual order failed', { orderId: order.id, err: err.message });
    await tx(async (c) => setOrderStatus(c, await lockOrder(c, order.id), 'cancelled', { note: 'No payment link could be made' }));
    throw new HttpError(502, `Paystack couldn't make a payment link, so the order was cancelled and its stock put back. Its reason: ${err.message}`);
  }
  const { rows: items } = await query('SELECT product_name, quantity FROM order_items WHERE order_id = $1 ORDER BY id', [order.id]);
  const emailed = await sendEmail({ to: order.email, ...emailTemplates.paymentLink(order, items, url) })
    .catch((err) => {
      logger.error('Payment link email failed', { orderId: order.id, err: err.message });
      return false;
    });
  return { payment_url: url, emailed };
}

// Each way a New order can be paid, and where that leaves the order. Cash and
// mobile money are already collected; cash on delivery and Paystack orders
// then follow the same path as ones placed on the site.
const MANUAL_PAYMENTS = {
  cod:         { status: 'awaiting_confirmation', payment_status: 'unpaid', note: 'Order placed for you by our team' },
  paystack:    { status: 'pending',               payment_status: 'unpaid', note: 'Order placed for you by our team' },
  manual_cash: { status: 'processing',            payment_status: 'paid',   note: 'Order placed for you by our team, paid in cash' },
  manual_momo: { status: 'processing',            payment_status: 'paid',   note: 'Order placed for you by our team, paid by mobile money' },
};

// The database only takes the payment methods it's been told about.
function explainPaymentMethod(err) {
  if (err.code === '23514' && /payment_method/.test(err.constraint)) {
    throw badRequest('Recording cash or mobile money needs a small database update first: sql/2026-12_manual_payments.sql in the backend. Until it has been run, choose Cash on delivery and then mark the cash collected.');
  }
  throw err;
}

router.post(
  '/orders/manual',
  body('customer', 'Choose a customer').isObject(),
  body('items', 'Add at least one item').isArray({ min: 1 }),
  body('items.*', 'Add at least one item').isObject(),
  body('payment_method', 'Choose how the order is paid').isIn(Object.keys(MANUAL_PAYMENTS)),
  body('shipping_address', 'Enter the delivery address').isObject(),
  asyncHandler(async (req, res) => {
    checkForm(req);
    const { customer, items, payment_method, notes } = req.body;
    const { status, payment_status, note } = MANUAL_PAYMENTS[payment_method];
    if (payment_method === 'paystack') {
      const { feature_paystack: enabled } = await getSettings();
      if (enabled === false || enabled === 'false') throw badRequest('Paystack payments are switched off in Settings');
    }

    // One transaction: if anything can't be done, no order, no new account and
    // no stock taken.
    const order = await tx(async (client) => {
      const buyer = await customerForOrder(client, customer);
      const variants = await variantsById(client, items.map((item) => item.variant_id));
      const lines = items.map(({ variant_id, quantity }) => {
        const variant = variants.get(Number(variant_id));
        if (!variant) throw badRequest("One of those products isn't in the store any more");
        return { ...variant, quantity: wholeQuantity(quantity) };
      }).sort(byStockOrder);
      // The total the form shows: the items, with no delivery fee or VAT.
      const total = lines.reduce((sum, line) => sum + Number(line.price) * line.quantity, 0).toFixed(2);
      const address = tidyAddress(req.body.shipping_address);
      address.name ||= buyer.name;
      address.phone ||= buyer.phone;

      const { rows: [created] } = await client.query(
        `INSERT INTO orders (user_id, email, order_number, subtotal, total, status, payment_status, payment_method,
           shipping_address, source, created_by_admin_id, admin_notes)
         VALUES ($1,$2,$3,$4,$4,$5,$6,$7,$8,'admin_manual',$9,$10) RETURNING *`,
        [buyer.id, String(customer.email ?? '').trim() || buyer.email, `ORD-M-${Date.now().toString(36).toUpperCase()}`,
         total, status, payment_status, payment_method, address, req.user.id, notes || null]
      ).catch(explainPaymentMethod);
      for (const line of lines) await addOrderItem(client, created.id, line);
      await client.query(
        'INSERT INTO order_status_history (order_id, status, note) VALUES ($1,$2,$3)',
        [created.id, status, note]
      );
      if (payment_status === 'paid') await awardPointsForOrder(client, created);
      return created;
    });

    await logAdminAction(req.user.id, 'order.manual_create',
      { order_id: order.id, user_id: order.user_id, payment_method }, req.ip);
    if (payment_status === 'paid') {
      await checkAndQualifyReferral(order.id, order.user_id)
        .catch((err) => logger.error('Referral qualify check failed', { orderId: order.id, err: err.message }));
    }
    const link = payment_method === 'paystack' ? await sendPaymentLink(order) : {};
    res.status(201).json({ ok: true, order, ...link });
  })
);

// ───────── Edit order ─────────

// Adds to an order's edit log, which only admins see. The two values are jsonb,
// so they go in as JSON text: Postgres refuses a bare word like shipped.
async function logOrderEdits(client, orderId, edits, reason, adminId) {
  const json = (value) => (value == null ? null : JSON.stringify(value));
  for (const { field, before, after } of edits) {
    await client.query(
      'INSERT INTO order_edits (order_id, field, before_value, after_value, reason, admin_id) VALUES ($1,$2,$3,$4,$5,$6)',
      [orderId, field, json(before), json(after), reason, adminId]
    );
  }
}

// Stops a new total that would leave the order at odds with the money. `typed`
// is whether the admin gave it, rather than it following from the items.
function checkNewTotal(order, total, typed) {
  const was = Number(order.total);
  const change = `from ${cedis(was)} to ${cedis(total)}`;
  // Refunds are worked out from what a paid order cost.
  if (order.payment_status === 'paid' && !typed) {
    throw badRequest(`This order is paid, and this would change its total ${change}. `
      + `Type ${was.toFixed(2)} as the total to keep what was paid, then refund or collect the difference separately.`);
  }
  // The payment page the customer was given goes on asking for the old total.
  // Paying less than the new one isn't accepted (utils/payments.js), and paying
  // more would overcharge them.
  if (order.payment_status === 'unpaid' && order.paystack_reference) {
    throw badRequest(`The customer's payment page asks for ${cedis(was)}, so the total can't change ${change} now. `
      + `Type ${was.toFixed(2)} as the total to keep it, or cancel this order and place a new one.`);
  }
  if (total < 0) {
    throw badRequest('Those items come to less than the discount and store credit used on this order — cancel it and place a new one instead');
  }
}

router.put(
  '/orders/:id/edit',
  body('reason', 'Give a reason for the change').isString().trim().notEmpty(),
  body('status', 'Choose a status from the list').optional().isIn(ORDER_STATUSES),
  body('shipping_address', 'Enter the delivery address').optional().isObject(),
  body('items', 'Those item changes could not be read').optional().isArray(),
  body('items.*', 'Those item changes could not be read').isObject(),
  body('total_override', 'The total must be 0 or more').optional({ values: 'null' }).isFloat({ min: 0 }),
  asyncHandler(async (req, res) => {
    checkForm(req);
    const { shipping_address, status, admin_notes, items, total_override, reason } = req.body;

    const { order, edits, moved } = await tx(async (client) => {
      const before = await lockOrder(client, req.params.id);
      if (!before) throw notFound('Order not found');
      const edits = [];

      if (shipping_address) {
        const address = tidyAddress(shipping_address);
        edits.push({ field: 'shipping_address', before: before.shipping_address, after: address });
        await client.query('UPDATE orders SET shipping_address=$1 WHERE id=$2', [address, before.id]);
      }

      if (admin_notes) {
        const ts = new Date().toISOString();
        const appended = (before.admin_notes ?? '') + `\n[${ts}] ${req.user.name ?? 'Admin'}: ${admin_notes}`;
        edits.push({ field: 'admin_notes', before: before.admin_notes, after: appended });
        await client.query('UPDATE orders SET admin_notes=$1 WHERE id=$2', [appended, before.id]);
      }

      let total = Number(total_override ?? before.total);
      if (items?.length) {
        // Its stock has gone back, so taking items off again would give it back twice.
        if (before.status === 'cancelled' || before.payment_status === 'refunded') {
          throw badRequest(`This order was ${before.status === 'cancelled' ? 'cancelled' : 'refunded'} and its stock put back, so its items can't change — place a new order instead`);
        }
        const changed = await changeOrderItems(client, before, items);
        edits.push(...changed.map((line) => ({ field: 'items', ...line })));
        const sums = await totalsForItems(client, before);
        await client.query('UPDATE orders SET subtotal=$1, tax=$2 WHERE id=$3', [sums.subtotal, sums.tax, before.id]);
        total = Number(total_override ?? sums.total);
      }

      if (total !== Number(before.total)) {
        checkNewTotal(before, total, total_override != null);
        edits.push({ field: 'total', before: Number(before.total), after: total });
        await client.query('UPDATE orders SET total=$1 WHERE id=$2', [total, before.id]);
      }

      // Last, so cancelling gives back the items the order ends up with.
      const moved = status !== undefined && status !== before.status;
      if (moved) {
        edits.push({ field: 'status', before: before.status, after: status });
        await setOrderStatus(client, before, status);
      }

      await logOrderEdits(client, before.id, edits, reason, req.user.id);
      const { rows: [order] } = await client.query('SELECT * FROM orders WHERE id=$1', [before.id]);
      return { order, edits, moved };
    });

    await logAdminAction(req.user.id, 'order.edit',
      { id: order.id, fields: edits.map((e) => e.field), reason }, req.ip);
    if (moved) await notifyOrderStatus(order);
    res.json({ ok: true, order });
  })
);

// ───────── Force order status ─────────
// Follows the same rules as the status menu (utils/orderStatus.js): what those
// refuse would lose stock or money. What it adds is a reason, kept in the
// order's edit log. The reason is the store's own, so it isn't put in the
// status history, which the customer can read.
router.post(
  '/orders/:id/force-status',
  body('status', 'Choose a status from the list').isIn(ORDER_STATUSES),
  body('reason', 'Give a reason for the change').isString().trim().notEmpty(),
  asyncHandler(async (req, res) => {
    checkForm(req);
    const { status, reason } = req.body;

    const { from, order } = await tx(async (client) => {
      const before = await lockOrder(client, req.params.id);
      if (!before) throw notFound('Order not found');
      if (before.status === status) throw badRequest(`This order is already ${statusLabel(status)}`);
      const order = await setOrderStatus(client, before, status);
      await logOrderEdits(client, order.id, [{ field: 'status', before: before.status, after: status }], reason, req.user.id);
      return { from: before.status, order };
    });

    await logAdminAction(req.user.id, 'order.force_status', { id: order.id, from, to: status, reason }, req.ip);
    await notifyOrderStatus(order);
    res.json({ ok: true });
  })
);

// ───────── Manual refund ─────────
router.post(
  '/orders/:id/manual-refund',
  body('amount_ghs').isFloat({ min: 0.01 }),
  body('method').isIn(['paystack', 'store_credit', 'manual_cash']),
  body('reason').notEmpty(),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation', errors.array());
    const { amount_ghs, method, reason } = req.body;
    const orderId = Number(req.params.id);

    // Claimed first, with the order locked (utils/refunds.js): the cap counts
    // refunds of every kind, and a second click waits here and then sees this one.
    const { order, claimId } = await tx(async (client) => {
      const order = await lockOrder(client, orderId);
      if (!order) throw notFound('Order not found');
      const remaining = Number(order.total) - await refundedSoFar(client, orderId);
      if (Number(amount_ghs) > remaining + 0.001) {
        throw badRequest(`Cannot refund ${amount_ghs} — only ${remaining.toFixed(2)} remaining`);
      }
      if (method === 'paystack' && !order.paystack_reference) throw badRequest('No Paystack reference on this order');
      if (method === 'store_credit' && !order.user_id) throw badRequest('No user account on this order — cannot issue store credit');
      const { rows: [claim] } = await client.query(
        'INSERT INTO order_edits (order_id, field, before_value, after_value, reason, admin_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
        [orderId, 'manual_refund', { amount: 0 }, { amount: Number(amount_ghs), method }, reason, req.user.id]
      );
      return { order, claimId: claim.id };
    });

    if (method === 'paystack') {
      try {
        await refundTransaction(order.paystack_reference, Number(amount_ghs));
      } catch (err) {
        await query('DELETE FROM order_edits WHERE id = $1', [claimId]);
        throw err;
      }
    }

    await tx(async (client) => {
      if (method === 'store_credit') {
        await client.query(
          'UPDATE users SET store_credit_ghs=store_credit_ghs+$1 WHERE id=$2',
          [amount_ghs, order.user_id]
        );
        await client.query(
          'INSERT INTO store_credit_ledger (user_id, amount_ghs, reason, related_id) VALUES ($1,$2,$3,$4)',
          [order.user_id, amount_ghs, 'manual_refund', orderId]
        );
      }
      await clawbackPointsForOrder(client, orderId);
    });

    await logAdminAction(req.user.id, 'order.manual_refund',
      { id: orderId, amount_ghs, method, reason }, req.ip);
    res.json({ ok: true });
  })
);

router.put(
  '/orders/:id/status',
  body('status').isIn(ORDER_STATUSES),
  body('tracking_number').optional().isString(),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation', errors.array());
    const { status, note, tracking_number: trackingNumber } = req.body;
    const order = await tx(async (c) => {
      const existing = await lockOrder(c, req.params.id);
      if (!existing) throw notFound("We couldn't find that order.");
      return setOrderStatus(c, existing, status, { note, trackingNumber });
    });
    await logAdminAction(req.user.id, 'order.status', { id: order.id, status: order.status }, req.ip);
    await notifyOrderStatus(order);
    res.json(order);
  })
);

router.post('/orders/:id/refund', asyncHandler(async (req, res) => {
  // Claimed first, with the order locked (utils/refunds.js), so a second
  // click waits and then finds it refunded. The amount is what's left after
  // any earlier refunds: Paystack refuses a whole-transaction refund once
  // part of it has gone back.
  const { order, amount, claimId } = await tx(async (c) => {
    const order = await lockOrder(c, req.params.id);
    if (!order) throw notFound("We couldn't find that order.");
    if (order.payment_status !== 'paid') throw badRequest('Order is not in paid status');
    if (!order.paystack_reference) throw badRequest("This order wasn't paid through Paystack — use Manual refund on its page instead");
    const amount = +(Number(order.total) - await refundedSoFar(c, order.id)).toFixed(2);
    if (amount <= 0) throw badRequest('This order has already been refunded in full');
    await c.query(`UPDATE orders SET payment_status = 'refunded', status = 'refunded' WHERE id = $1`, [order.id]);
    // Audit trail for the refunded amount, matching manual-refund's ledger pattern
    // (orders has no dedicated refunded_at/amount column — order_status_history's
    // timestamp below and this order_edits row together cover it).
    const { rows: [claim] } = await c.query(
      'INSERT INTO order_edits (order_id, field, before_value, after_value, reason, admin_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [order.id, 'refund', { amount: 0 }, { amount }, 'Full refund via admin Refund action', req.user.id]
    );
    return { order, amount, claimId: claim.id };
  });

  try {
    await refundTransaction(order.paystack_reference, amount);
  } catch (err) {
    await tx(async (c) => {
      await c.query('UPDATE orders SET payment_status = $1, status = $2 WHERE id = $3', [order.payment_status, order.status, order.id]);
      await c.query('DELETE FROM order_edits WHERE id = $1', [claimId]);
    });
    throw err;
  }

  let updated;
  await tx(async (c) => {
    await c.query(
      'INSERT INTO order_status_history (order_id, status, note) VALUES ($1,$2,$3)',
      [order.id, 'refunded', 'Refunded through Paystack']
    );

    // Restock: only non-preorder items actually decremented stock at order
    // creation (preorder items incremented products.preorder_count instead,
    // which rollbackPreorderCount below already reverses) — refunding a
    // preorder item's variant stock here would inflate it incorrectly. Units
    // a refunded return already dealt with (restocked or not) are left out.
    const { rows: items } = await c.query(
      `SELECT oi.variant_id, oi.is_preorder,
              (oi.quantity - COALESCE((SELECT SUM(ri.quantity) FROM return_items ri
                                         JOIN returns r ON r.id = ri.return_id
                                        WHERE ri.order_item_id = oi.id AND r.status = 'refunded'), 0))::int AS quantity
         FROM order_items oi WHERE oi.order_id = $1
        ORDER BY oi.variant_id`,
      [order.id]
    );
    for (const item of items) {
      if (item.is_preorder || !item.variant_id || item.quantity <= 0) continue;
      const { rows: [v] } = await c.query(
        'SELECT stock FROM product_variants WHERE id = $1 FOR NO KEY UPDATE',
        [item.variant_id]
      );
      if (!v) continue;
      const stock_before = v.stock;
      const stock_after = stock_before + item.quantity;
      await c.query('UPDATE product_variants SET stock = $1 WHERE id = $2', [stock_after, item.variant_id]);
      await c.query(
        `INSERT INTO inventory_adjustments (variant_id, delta, reason, note, stock_before, stock_after, admin_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [item.variant_id, item.quantity, 'refund', `Refund on order ${order.order_number}`, stock_before, stock_after, req.user.id]
      );
    }

    // Roll back preorder_count for any preorder items in this order
    await rollbackPreorderCount(c, order.id);
    // The customer comes after the stock, as at checkout: they may be ordering
    // the same things again right now.
    await returnCreditSpent(c, order, 'refund');
    await returnPointsRedeemed(c, order);
    await clawbackPointsForOrder(c, order.id);

    ({ rows: [updated] } = await c.query('SELECT * FROM orders WHERE id = $1', [order.id]));
  });

  await logAdminAction(req.user.id, 'order.refund',
    { id: order.id, reference: order.paystack_reference, amount }, req.ip);

  const email = order.email || order.shipping_address?.email;
  if (email) {
    // What went back now: less than the order's total after a part refund.
    const message = emailTemplates.refunded({ ...updated, total: amount });
    emailInBackground({ to: email, ...message }, 'Refund email failed', { orderId: order.id });
  }

  res.json(updated);
}));

// ── Payments to refund ──
// A payment for a cancelled order whose automatic refund Paystack refused
// (utils/payments.js refundPayment) waits on the Today page until it's retried
// here or refunded by hand. Both claim it with the order locked, so it can't be
// retried twice at once or marked done while a retry is under way.
async function failedRefund(c, orderId) {
  const order = await lockOrder(c, orderId);
  if (!order) throw notFound("We couldn't find that order.");
  if (order.payment_status !== 'refund_failed') throw badRequest('This order has no failed refund');
  const { rows: [edit] } = await c.query(
    `SELECT after_value FROM order_edits WHERE order_id = $1 AND field = 'refund_failed' ORDER BY id DESC LIMIT 1`,
    [order.id]
  );
  return { order, amount: Number(edit.after_value.amount), reference: edit.after_value.reference };
}

router.post('/orders/:id/retry-refund', asyncHandler(async (req, res) => {
  const { order, amount, reference } = await tx(async (c) => {
    const failed = await failedRefund(c, req.params.id);
    await c.query(`UPDATE orders SET payment_status = 'refunding' WHERE id = $1`, [failed.order.id]);
    return failed;
  });
  const refunded = await refundPayment(order, reference, amount, { adminId: req.user.id });
  await logAdminAction(req.user.id, 'order.refund_retry', { id: order.id, amount, refunded }, req.ip);
  if (!refunded) return res.status(502).json({ error: 'Paystack refused the refund again. The reason is on the order.' });
  const { rows: [updated] } = await query('SELECT * FROM orders WHERE id = $1', [order.id]);
  res.json(updated);
}));

router.post('/orders/:id/refund-done', asyncHandler(async (req, res) => {
  const updated = await tx(async (c) => {
    const { order, amount } = await failedRefund(c, req.params.id);
    const { rows: [o] } = await c.query(`UPDATE orders SET payment_status = 'refunded' WHERE id = $1 RETURNING *`, [order.id]);
    await c.query(
      'INSERT INTO order_status_history (order_id, status, note) VALUES ($1, $2, $3)',
      [order.id, 'refunded', 'Refunded directly by the store']
    );
    await c.query(
      'INSERT INTO order_edits (order_id, field, before_value, after_value, reason, admin_id) VALUES ($1, $2, $3, $4, $5, $6)',
      [order.id, 'refund', { amount: 0 }, { amount, method: 'by_hand' }, 'Refunded by hand after the automatic refund failed', req.user.id]
    );
    return o;
  });
  await logAdminAction(req.user.id, 'order.refund_by_hand', { id: updated.id }, req.ip);
  res.json(updated);
}));

// ── COD: confirm order ──
router.post('/orders/:id/confirm-cod', asyncHandler(async (req, res) => {
  const order = await tx(async (c) => {
    const existing = await lockOrder(c, req.params.id);
    if (!existing) throw notFound("We couldn't find that order.");
    if (existing.payment_method !== 'cod') throw badRequest('Not a COD order');
    if (existing.status !== 'awaiting_confirmation') throw badRequest('Order is not awaiting confirmation');
    return setOrderStatus(c, existing, 'processing', { note: "Order confirmed. You'll pay in cash when it arrives." });
  });
  await logAdminAction(req.user.id, 'order.cod.confirm', { id: order.id }, req.ip);
  await notifyOrderStatus(order);
  res.json(order);
}));

// ── COD: mark cash collected ──
router.post('/orders/:id/mark-paid', asyncHandler(async (req, res) => {
  const { order, delivered } = await tx(async (c) => {
    const existing = await lockOrder(c, req.params.id);
    if (!existing) throw notFound("We couldn't find that order.");
    if (existing.payment_method !== 'cod') throw badRequest('Not a COD order');
    if (existing.payment_status === 'paid') throw badRequest('Already marked as paid');
    await setOrderStatus(c, existing, 'delivered', { note: 'Cash collected on delivery' });
    const { rows: [paid] } = await c.query(
      `UPDATE orders SET payment_status = 'paid' WHERE id = $1 RETURNING *`,
      [existing.id]
    );
    await awardPointsForOrder(c, paid);
    return { order: paid, delivered: existing.status !== 'delivered' };
  });
  await logAdminAction(req.user.id, 'order.cod.paid', { id: order.id }, req.ip);
  if (delivered) await notifyOrderStatus(order); // already told, if it was marked delivered first
  await checkAndQualifyReferral(order.id, order.user_id)
    .catch((err) => logger.error('Referral qualify check failed', { orderId: order.id, err: err.message }));
  res.json(order);
}));

// ── COD: cancel + restore stock ──
router.post('/orders/:id/cancel-cod', asyncHandler(async (req, res) => {
  // With the order locked, a second click waits and then finds it cancelled,
  // so stock, credit and the coupon use come back once.
  const order = await tx(async (c) => {
    const existing = await lockOrder(c, req.params.id);
    if (!existing) throw notFound("We couldn't find that order.");
    if (existing.payment_method !== 'cod') throw badRequest('Not a COD order');
    if (!['awaiting_confirmation', 'processing'].includes(existing.status)) {
      throw badRequest('Order cannot be cancelled in its current state');
    }
    return setOrderStatus(c, existing, 'cancelled', { note: 'Cancelled by the store' });
  });
  await logAdminAction(req.user.id, 'order.cod.cancel', { id: order.id }, req.ip);
  res.json(order);
}));

// ───────── Users ─────────
router.get('/users', asyncHandler(async (_req, res) => {
  const { rows } = await query(
    `SELECT id, email, name, role, is_blocked, last_login, created_at FROM users ORDER BY id DESC LIMIT 200`
  );
  res.json(rows);
}));

router.put('/users/:id/role',
  body('role').isIn(['customer','admin']),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation', errors.array());
    const { rows } = await query(
      'UPDATE users SET role = $1 WHERE id = $2 RETURNING id, email, role',
      [req.body.role, req.params.id]
    );
    if (!rows[0]) throw notFound();
    await logAdminAction(req.user.id, 'user.role', { target: rows[0].id, role: rows[0].role }, req.ip);
    res.json(rows[0]);
  })
);

router.put('/users/:id/block',
  body('is_blocked').isBoolean(),
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      'UPDATE users SET is_blocked = $1 WHERE id = $2 RETURNING id, email, is_blocked',
      [req.body.is_blocked, req.params.id]
    );
    if (!rows[0]) throw notFound();
    await logAdminAction(req.user.id, 'user.block', { target: rows[0].id, blocked: rows[0].is_blocked }, req.ip);
    res.json(rows[0]);
  })
);

// ───────── Coupons ─────────
router.get('/coupons', asyncHandler(async (_req, res) => {
  const { rows } = await query(
    `SELECT id, code, type, value,
            min_order_amount AS min_order,
            usage_limit,
            used_count AS usage_count,
            valid_from,
            valid_until AS expires_at,
            starts_at,
            first_order_only,
            buy_x,
            get_y,
            is_active, created_at
       FROM coupons ORDER BY created_at DESC`
  );
  res.json(rows);
}));

router.post(
  '/coupons',
  body('code').isString().trim().isLength({ min: 3 }),
  body('value').isFloat({ min: 0 }),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation', errors.array());
    const c = req.body;
    // Accept 'percent' as alias for 'percentage'
    const type = c.type === 'percent' ? 'percentage' : (c.type || 'percentage');
    if (!['percentage','fixed','free_shipping'].includes(type)) throw badRequest('Invalid coupon type');
    const { rows } = await query(
      `INSERT INTO coupons
         (code,type,value,min_order_amount,usage_limit,valid_from,valid_until,
          starts_at,first_order_only,buy_x,get_y,is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,COALESCE($12,true)) RETURNING *`,
      [c.code.toUpperCase(), type, type === 'free_shipping' ? 0 : c.value,
       c.min_order ?? c.min_order_amount ?? 0,
       c.usage_limit ?? null, c.valid_from ?? null,
       c.expires_at ?? c.valid_until ?? null,
       c.starts_at ?? null,
       c.first_order_only ?? false,
       c.buy_x ?? null,
       c.get_y ?? null,
       c.is_active]
    );
    await logAdminAction(req.user.id, 'coupon.create', { id: rows[0].id }, req.ip);
    res.status(201).json(rows[0]);
  })
);

router.put('/coupons/:id', asyncHandler(async (req, res) => {
  const c = req.body;
  const type = c.type === 'percent' ? 'percentage' : (c.type ?? null);
  const { rows } = await query(
    `UPDATE coupons SET
      code = COALESCE($1,code), type = COALESCE($2,type), value = COALESCE($3,value),
      min_order_amount = COALESCE($4,min_order_amount),
      usage_limit = COALESCE($5,usage_limit),
      valid_from = COALESCE($6,valid_from), valid_until = COALESCE($7,valid_until),
      starts_at = COALESCE($8,starts_at),
      first_order_only = COALESCE($9,first_order_only),
      buy_x = COALESCE($10,buy_x),
      get_y = COALESCE($11,get_y),
      is_active = COALESCE($12,is_active)
     WHERE id = $13 RETURNING *`,
    [c.code ?? null, type,
     c.value != null ? (type === 'free_shipping' ? 0 : c.value) : null,
     c.min_order ?? c.min_order_amount ?? null,
     c.usage_limit ?? null, c.valid_from ?? null,
     c.expires_at ?? c.valid_until ?? null,
     c.starts_at ?? null,
     c.first_order_only ?? null,
     c.buy_x ?? null,
     c.get_y ?? null,
     c.is_active ?? null, req.params.id]
  );
  if (!rows[0]) throw notFound();
  res.json(rows[0]);
}));

router.delete('/coupons/:id', asyncHandler(async (req, res) => {
  await deleteCoupon(req.params.id);
  await logAdminAction(req.user.id, 'coupon.delete', { id: Number(req.params.id) }, req.ip);
  res.json({ ok: true });
}));

// ───────── Analytics ─────────
router.get('/analytics/sales', asyncHandler(async (_req, res) => {
  const { rows } = await query(
    `SELECT to_char(date_trunc('day', created_at),'Mon DD') AS date,
            COUNT(*)::int AS orders,
            COALESCE(SUM(total),0)::float AS revenue
     FROM orders
     WHERE payment_status = 'paid' AND created_at >= NOW() - INTERVAL '30 days'
     GROUP BY date_trunc('day', created_at)
     ORDER BY date_trunc('day', created_at)`
  );
  res.json({ series: rows });
}));

router.get('/analytics/top-products', asyncHandler(async (_req, res) => {
  const { rows } = await query(
    `SELECT product_name AS name,
            SUM(quantity)::int AS units_sold,
            SUM(quantity * unit_price)::float AS revenue
     FROM order_items oi JOIN orders o ON o.id = oi.order_id
     WHERE o.payment_status = 'paid'
     GROUP BY product_name ORDER BY units_sold DESC LIMIT 10`
  );
  res.json(rows);
}));

router.get('/analytics/customer-ltv', asyncHandler(async (_req, res) => {
  const { rows } = await query(
    `SELECT u.id, u.name, u.email,
            COUNT(o.id)::int AS order_count,
            COALESCE(SUM(o.total),0)::float AS total_spent
     FROM users u LEFT JOIN orders o ON o.user_id = u.id AND o.payment_status='paid'
     WHERE u.role='customer'
     GROUP BY u.id ORDER BY total_spent DESC LIMIT 20`
  );
  res.json(rows);
}));

// ───────── Loyalty overview ─────────
router.get('/loyalty/overview', asyncHandler(async (_req, res) => {
  const cfg = await getSettings();
  const redeemRate = Number(cfg.loyalty_redeem_rate_ghs ?? 0.1);

  const { rows: [totals] } = await query(
    `SELECT
       COALESCE(SUM(delta) FILTER (WHERE delta > 0), 0)::int AS total_issued,
       COALESCE(SUM(-delta) FILTER (WHERE reason = 'redeemed_credit'), 0)::int AS total_redeemed
     FROM loyalty_ledger`
  );
  const { rows: [{ outstanding }] } = await query(
    `SELECT COALESCE(SUM(loyalty_points), 0)::int AS outstanding FROM users`
  );
  const { rows: tierDistribution } = await query(
    `SELECT loyalty_tier AS tier, COUNT(*)::int AS count FROM users GROUP BY loyalty_tier`
  );
  const { rows: topMembers } = await query(
    `SELECT id, name, email, loyalty_points, loyalty_tier
     FROM users ORDER BY loyalty_points DESC LIMIT 10`
  );

  res.json({
    total_issued: totals.total_issued,
    total_redeemed: totals.total_redeemed,
    outstanding_points: outstanding,
    outstanding_liability_ghs: +(outstanding * redeemRate).toFixed(2),
    tier_distribution: tierDistribution,
    top_members: topMembers,
  });
}));

// Searching by an email address, or part of one, leaves out the dots: Gmail
// addresses are stored without them.
const addressLike = (column, param) => `replace(${column}, '.', '') ILIKE replace(${param}, '.', '')`;

// ───────── Activity logs ─────────
router.get('/logs', asyncHandler(async (req, res) => {
  const { admin_id, action, from, to, q } = req.query;
  const params = [];
  const wh = [];
  if (admin_id) { params.push(admin_id); wh.push(`l.admin_id = $${params.length}`); }
  if (action) { params.push(action); wh.push(`l.action = $${params.length}`); }
  if (from) { params.push(from); wh.push(`l.created_at >= $${params.length}`); }
  if (to) { params.push(to); wh.push(`l.created_at <= $${params.length}`); }
  if (q) { params.push(`%${q}%`); wh.push(`(${addressLike('u.email', `$${params.length}`)} OR l.action ILIKE $${params.length})`); }
  const where = wh.length ? `WHERE ${wh.join(' AND ')}` : '';
  const { rows } = await query(
    `SELECT l.id, l.admin_id, l.action, l.details,
            l.ip_address AS ip,
            l.created_at,
            u.email AS admin_email,
            u.name  AS admin_name
     FROM admin_logs l LEFT JOIN users u ON u.id = l.admin_id
     ${where} ORDER BY l.created_at DESC LIMIT 200`,
    params
  );
  res.json(rows);
}));

// ───────── Returns ─────────

router.get('/returns', asyncHandler(async (req, res) => {
  const { status } = req.query;
  const params = [];
  const whereClause = status ? `WHERE r.status = $${params.push(status)}` : '';
  const { rows } = await query(
    `SELECT r.*,
            u.name  AS customer_name,
            u.email AS customer_email,
            o.order_number,
            COALESCE(SUM(ri.quantity), 0)::int AS item_count
     FROM returns r
     JOIN users u  ON u.id = r.user_id
     JOIN orders o ON o.id = r.order_id
     LEFT JOIN return_items ri ON ri.return_id = r.id
     ${whereClause}
     GROUP BY r.id, u.name, u.email, o.order_number
     ORDER BY r.created_at DESC LIMIT 200`,
    params
  );
  res.json(rows);
}));

router.get('/returns/:id', asyncHandler(async (req, res) => {
  const { rows: [ret] } = await query(
    `SELECT r.*,
            u.name  AS customer_name,
            u.email AS customer_email,
            o.order_number, o.total AS order_total, o.payment_method, o.paystack_reference
     FROM returns r
     JOIN users u  ON u.id = r.user_id
     JOIN orders o ON o.id = r.order_id
     WHERE r.id = $1`,
    [req.params.id]
  );
  if (!ret) throw notFound("We couldn't find that return.");

  const { rows: rawItems } = await query(
    `SELECT ri.*, oi.product_name, oi.unit_price, oi.variant_description, oi.product_image
     FROM return_items ri
     JOIN order_items oi ON oi.id = ri.order_item_id
     WHERE ri.return_id = $1`,
    [ret.id]
  );

  // reason_code lives on the parent return, not per item — attach it to each item here
  // so AdminReturns.jsx's existing per-item display keeps working unchanged.
  const items = rawItems.map((item) => ({ ...item, reason_code: ret.reason_code }));

  res.json({ ...ret, items });
}));

router.post('/returns/:id/approve', asyncHandler(async (req, res) => {
  const { rows: [ret] } = await query('SELECT * FROM returns WHERE id = $1', [req.params.id]);
  if (!ret) throw notFound("We couldn't find that return.");
  if (ret.status !== 'requested') throw badRequest(`Cannot approve a return with status '${ret.status}'`);

  const { rows: [updated] } = await query(
    `UPDATE returns SET status = 'approved', approved_at = NOW() WHERE id = $1 RETURNING *`,
    [req.params.id]
  );
  await logAdminAction(req.user.id, 'return.approve', { id: ret.id, rma: ret.rma_number }, req.ip);

  const { rows: [customer] } = await query('SELECT email, name FROM users WHERE id = $1', [ret.user_id]);
  if (customer?.email) {
    emailInBackground({ to: customer.email, ...emailTemplates.returnApproved(updated) },
      'Return-approved email failed', { returnId: ret.id, rma: ret.rma_number });
  }

  res.json(updated);
}));

router.post('/returns/:id/reject', asyncHandler(async (req, res) => {
  const { admin_note } = req.body;
  const { rows: [ret] } = await query('SELECT * FROM returns WHERE id = $1', [req.params.id]);
  if (!ret) throw notFound("We couldn't find that return.");
  if (ret.status !== 'requested') throw badRequest(`Cannot reject a return with status '${ret.status}'`);

  const { rows: [updated] } = await query(
    `UPDATE returns SET status = 'rejected', admin_note = $1 WHERE id = $2 RETURNING *`,
    [admin_note ?? null, req.params.id]
  );
  await logAdminAction(req.user.id, 'return.reject', { id: ret.id, rma: ret.rma_number }, req.ip);

  const { rows: [customer] } = await query('SELECT email, name FROM users WHERE id = $1', [ret.user_id]);
  if (customer?.email) {
    // Awaited: on serverless the function can stop as soon as it responds.
    await sendEmail({ to: customer.email, ...emailTemplates.returnRejected(updated) })
      .catch((err) => logger.error('Return-rejected email failed', { returnId: ret.id, rma: ret.rma_number, err: err.message }));
  }

  res.json(updated);
}));

router.post('/returns/:id/receive', asyncHandler(async (req, res) => {
  const { rows: [ret] } = await query('SELECT * FROM returns WHERE id = $1', [req.params.id]);
  if (!ret) throw notFound("We couldn't find that return.");
  if (ret.status !== 'approved') throw badRequest(`Cannot mark received — current status is '${ret.status}'`);

  const { rows: [updated] } = await query(
    `UPDATE returns SET status = 'received', received_at = NOW() WHERE id = $1 RETURNING *`,
    [req.params.id]
  );
  await logAdminAction(req.user.id, 'return.receive', { id: ret.id, rma: ret.rma_number }, req.ip);

  res.json(updated);
}));

// Money handed over in person goes back the same way, not through Paystack.
const PAID_IN_PERSON = ['cod', 'manual_cash', 'manual_momo'];

router.post('/returns/:id/refund', asyncHandler(async (req, res) => {
  const { refund_amount_ghs, restock } = req.body;
  if (!refund_amount_ghs || Number(refund_amount_ghs) <= 0)
    throw badRequest('refund_amount_ghs must be a positive number');

  const amount = Number(refund_amount_ghs);

  const { rows: [found] } = await query('SELECT order_id FROM returns WHERE id = $1', [req.params.id]);
  if (!found) throw notFound("We couldn't find that return.");

  // Claimed first, with the order locked (utils/refunds.js): a second click
  // waits here and then finds the return refunded, and the cap counts
  // refunds of every kind on the order, this one's included.
  const { ret, order } = await tx(async (c) => {
    const order = await lockOrder(c, found.order_id);
    const { rows: [ret] } = await c.query('SELECT * FROM returns WHERE id = $1', [req.params.id]);
    if (ret.status !== 'received')
      throw badRequest(`Cannot issue refund — current status is '${ret.status}'`);
    const maxRefund = Number(order.total) - await refundedSoFar(c, order.id);
    if (amount > maxRefund + 0.001) // float tolerance
      throw badRequest(`Refund amount exceeds maximum of GH₵ ${maxRefund.toFixed(2)} for this order`);
    if (ret.resolution === 'refund' && !PAID_IN_PERSON.includes(order.payment_method) && !order.paystack_reference)
      throw badRequest('No Paystack reference found on this order');
    const claimed = await c.query(
      `UPDATE returns SET status = 'refunded', refunded_at = NOW(), refund_amount_ghs = $1
        WHERE id = $2 AND status = 'received' RETURNING id`,
      [amount, ret.id]
    );
    if (!claimed.rows.length) throw badRequest('This return is already being refunded');
    return { ret, order };
  });

  // Paystack after the claim is committed — never hold a pg lock during an external HTTP call
  if (ret.resolution === 'refund' && !PAID_IN_PERSON.includes(order.payment_method)) {
    try {
      await refundTransaction(order.paystack_reference, amount);
    } catch (err) {
      await query(
        `UPDATE returns SET status = 'received', refunded_at = NULL, refund_amount_ghs = NULL WHERE id = $1`,
        [ret.id]
      );
      throw err;
    }
  }

  const { rows: returnItems } = await query(
    'SELECT * FROM return_items WHERE return_id = $1 ORDER BY variant_id',
    [ret.id]
  );

  let updatedReturn;
  await tx(async (c) => {
    if (restock) {
      for (const item of returnItems) {
        if (item.variant_id) {
          const { rows: [v] } = await c.query(
            'SELECT stock FROM product_variants WHERE id = $1 FOR NO KEY UPDATE',
            [item.variant_id]
          );
          if (v) {
            const stock_before = v.stock;
            const stock_after = stock_before + item.quantity;
            await c.query('UPDATE product_variants SET stock = $1 WHERE id = $2', [stock_after, item.variant_id]);
            await c.query(
              `INSERT INTO inventory_adjustments (variant_id, delta, reason, note, stock_before, stock_after, admin_id)
               VALUES ($1,$2,$3,$4,$5,$6,$7)`,
              [item.variant_id, item.quantity, 'refund', `Return refund — RMA ${ret.rma_number}`, stock_before, stock_after, req.user.id]
            );
          }
        }
        await c.query(
          'UPDATE return_items SET restocked = TRUE WHERE id = $1',
          [item.id]
        );
      }
    }

    // After the stock, as at checkout.
    if (ret.resolution === 'store_credit') {
      await c.query(
        'UPDATE users SET store_credit_ghs = store_credit_ghs + $1 WHERE id = $2',
        [amount, ret.user_id]
      );
      await c.query(
        `INSERT INTO store_credit_ledger (user_id, amount_ghs, reason, related_id)
         VALUES ($1, $2, 'refund', $3)`,
        [ret.user_id, amount, ret.id]
      );
    }
    await clawbackPointsForOrder(c, ret.order_id);

    ({ rows: [updatedReturn] } = await c.query('SELECT * FROM returns WHERE id = $1', [ret.id]));
  });

  await logAdminAction(
    req.user.id, 'return.refund',
    { id: ret.id, rma: ret.rma_number, amount, restock: !!restock },
    req.ip
  );

  const { rows: [customer] } = await query('SELECT email, name FROM users WHERE id = $1', [ret.user_id]);
  if (customer?.email) {
    emailInBackground({ to: customer.email, ...emailTemplates.returnRefunded(updatedReturn, amount) },
      'Return-refunded email failed', { returnId: ret.id, rma: ret.rma_number });
  }

  res.json(updatedReturn);
}));

// ───────── Pre-orders ─────────

// GET /api/admin/preorder-items — all unfulfilled preorder lines across orders
router.get('/preorder-items', asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT oi.id, oi.product_name, oi.preorder_ships_at, oi.quantity, oi.variant_description,
            o.id AS order_id, o.order_number, o.status, o.created_at,
            COALESCE(u.name, o.email) AS customer_name, u.email AS customer_email
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     LEFT JOIN users u ON u.id = o.user_id
     WHERE oi.is_preorder = true
       AND o.status NOT IN ('cancelled', 'refunded')
     ORDER BY oi.preorder_ships_at ASC NULLS LAST, oi.product_name`
  );
  res.json(rows);
}));

// POST /api/admin/products/:id/preorder/release — add stock, optionally clear preorder flag
router.post('/products/:id/preorder/release', asyncHandler(async (req, res) => {
  const { quantities = {}, clear_preorder = false } = req.body;

  for (const [variantId, stock] of Object.entries(quantities)) {
    if (Number(stock) > 0) {
      await query(
        'UPDATE product_variants SET stock = stock + $1 WHERE id = $2 AND product_id = $3',
        [Number(stock), Number(variantId), req.params.id]
      );
    }
  }

  if (clear_preorder) {
    await query(
      'UPDATE products SET is_preorder = false, preorder_count = 0 WHERE id = $1',
      [req.params.id]
    );
  }

  await logAdminAction(req.user.id, 'product.preorder.release',
    { id: req.params.id, quantities, clear_preorder }, req.ip);

  // Return pending order items for this product so admin knows what to ship
  const { rows: shippable } = await query(
    `SELECT oi.id, oi.product_name, oi.quantity, oi.variant_description,
            oi.preorder_ships_at, o.order_number, o.id AS order_id
     FROM order_items oi
     JOIN product_variants pv ON pv.id = oi.variant_id
     JOIN orders o ON o.id = oi.order_id
     WHERE pv.product_id = $1
       AND oi.is_preorder = true
       AND o.status NOT IN ('cancelled', 'refunded', 'delivered', 'shipped')
     ORDER BY o.created_at`,
    [req.params.id]
  );

  res.json({ shippable_count: shippable.length, items: shippable });
}));

// ───────── Customer Flags Bulk (must be before /customers/:id) ─────────

router.get('/customers/flags/bulk', asyncHandler(async (req, res) => {
  const ids = (req.query.ids ?? '').split(',').map(Number).filter(n => n > 0);
  if (!ids.length) return res.json({});
  if (ids.length > 500) throw badRequest('Too many IDs');
  const { rows } = await query(
    'SELECT * FROM customer_flags WHERE customer_id = ANY($1) ORDER BY created_at ASC',
    [ids]
  );
  const grouped = {};
  for (const id of ids) grouped[id] = [];
  for (const row of rows) {
    const uid = row.user_id ?? row.customer_id;
    if (grouped[uid]) grouped[uid].push(row);
  }
  res.json(grouped);
}));

// ───────── Customer Detail ─────────

router.get('/customers/:id', asyncHandler(async (req, res) => {
  const cid = req.params.id;

  const { rows: [user] } = await query(
    `SELECT id, name, email, phone, role, is_blocked, totp_enabled,
            store_credit_ghs, loyalty_points, loyalty_tier, loyalty_lifetime_points,
            created_at, last_login
     FROM users WHERE id = $1`,
    [cid]
  );
  if (!user) throw notFound('Customer');

  const { rows: [orderStats] } = await query(
    `SELECT
       COUNT(*)::int                                                     AS total_orders,
       COUNT(*) FILTER (WHERE payment_status = 'paid')::int             AS paid_orders,
       COALESCE(SUM(total) FILTER (WHERE payment_status = 'paid'), 0)   AS total_spent_ghs,
       COALESCE(AVG(total) FILTER (WHERE payment_status = 'paid'), 0)   AS average_order_ghs,
       MIN(created_at) FILTER (WHERE payment_status = 'paid')           AS first_order_at,
       MAX(created_at) FILTER (WHERE payment_status = 'paid')           AS last_order_at
     FROM orders WHERE user_id = $1`,
    [cid]
  );

  const { rows: [{ returns_count }] } = await query(
    `SELECT COUNT(*)::int AS returns_count FROM returns WHERE user_id = $1`, [cid]
  );
  const { rows: [{ reviews_count }] } = await query(
    `SELECT COUNT(*)::int AS reviews_count FROM reviews WHERE user_id = $1`, [cid]
  );
  const { rows: [{ wishlist_count }] } = await query(
    `SELECT COUNT(*)::int AS wishlist_count FROM wishlists WHERE user_id = $1`, [cid]
  );

  res.json({
    user,
    stats: {
      ...orderStats,
      store_credit_balance_ghs: user.store_credit_ghs,
      returns_count,
      reviews_count,
      wishlist_count,
    },
  });
}));

router.get('/customers/:id/orders', asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT o.id, o.order_number, o.total, o.status, o.payment_status,
            o.payment_method, o.created_at,
            COALESCE(SUM(oi.quantity), 0)::int AS item_count
     FROM orders o
     LEFT JOIN order_items oi ON oi.order_id = o.id
     WHERE o.user_id = $1
     GROUP BY o.id
     ORDER BY o.created_at DESC`,
    [req.params.id]
  );
  res.json(rows);
}));

router.get('/customers/:id/returns', asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT r.id, r.rma_number, r.status, r.resolution, r.created_at,
            o.order_number
     FROM returns r
     JOIN orders o ON r.order_id = o.id
     WHERE r.user_id = $1
     ORDER BY r.created_at DESC`,
    [req.params.id]
  );
  res.json(rows);
}));

router.get('/customers/:id/reviews', asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT rv.id, rv.rating, rv.comment, rv.created_at, rv.verified_purchase,
            p.id AS product_id, p.name AS product_name, p.slug AS product_slug
     FROM reviews rv
     JOIN products p ON rv.product_id = p.id
     WHERE rv.user_id = $1
     ORDER BY rv.created_at DESC`,
    [req.params.id]
  );
  res.json(rows);
}));

router.get('/customers/:id/wishlist', asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT w.id, w.created_at,
            p.id AS product_id, p.name, p.slug, p.price, p.images
     FROM wishlists w
     JOIN products p ON w.product_id = p.id
     WHERE w.user_id = $1
     ORDER BY w.created_at DESC`,
    [req.params.id]
  );
  res.json(rows);
}));

router.get('/customers/:id/credit-ledger', asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT id, amount_ghs, reason, related_id, created_at
     FROM store_credit_ledger
     WHERE user_id = $1
     ORDER BY created_at DESC`,
    [req.params.id]
  );
  res.json(rows);
}));

// Not feature-gated — admins can see/manage loyalty data even while feature_loyalty is off.
router.get('/customers/:id/loyalty-ledger', asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT id, delta, reason, related_id, note, expires_at, created_at
     FROM loyalty_ledger
     WHERE user_id = $1
     ORDER BY created_at DESC`,
    [req.params.id]
  );
  res.json(rows);
}));

router.get('/customers/:id/notes', asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT cn.id, cn.note, cn.pinned, cn.created_at, cn.updated_at,
            u.name AS author_name
     FROM customer_notes cn
     JOIN users u ON cn.author_id = u.id
     WHERE cn.customer_id = $1
     ORDER BY cn.pinned DESC, cn.created_at DESC`,
    [req.params.id]
  );
  res.json(rows);
}));

router.post('/customers/:id/notes',
  body('note').isString().notEmpty(),
  body('pinned').optional().isBoolean(),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation', errors.array());
    const { note, pinned = false } = req.body;
    const { rows: [created] } = await query(
      `INSERT INTO customer_notes (customer_id, author_id, note, pinned)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [req.params.id, req.user.id, note, pinned]
    );
    res.status(201).json(created);
  })
);

router.put('/customers/:id/notes/:nid',
  body('note').optional().isString(),
  body('pinned').optional().isBoolean(),
  asyncHandler(async (req, res) => {
    const { note, pinned } = req.body;
    const { rows: [updated] } = await query(
      `UPDATE customer_notes
       SET note       = COALESCE($1, note),
           pinned     = COALESCE($2, pinned),
           updated_at = now()
       WHERE id = $3 AND customer_id = $4
       RETURNING *`,
      [note ?? null, pinned ?? null, req.params.nid, req.params.id]
    );
    if (!updated) throw notFound('Note');
    res.json(updated);
  })
);

router.delete('/customers/:id/notes/:nid', asyncHandler(async (req, res) => {
  const { rowCount } = await query(
    `DELETE FROM customer_notes WHERE id = $1 AND customer_id = $2`,
    [req.params.nid, req.params.id]
  );
  if (!rowCount) throw notFound('Note');
  res.status(204).end();
}));

router.post('/customers/:id/adjust-credit',
  body('amount_ghs').isFloat(),
  body('reason').isString().notEmpty(),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation', errors.array());
    const { amount_ghs, reason, note } = req.body;
    const customerId = req.params.id;

    const result = await tx(async (client) => {
      const { rows: [user] } = await client.query(
        'SELECT store_credit_ghs FROM users WHERE id = $1 FOR UPDATE',
        [customerId]
      );
      if (!user) throw notFound('Customer');

      const current = parseFloat(user.store_credit_ghs) || 0;
      const newBalance = Math.max(0, current + parseFloat(amount_ghs));
      const actualDelta = newBalance - current;

      await client.query(
        'UPDATE users SET store_credit_ghs = $1 WHERE id = $2',
        [newBalance, customerId]
      );

      await client.query(
        `INSERT INTO store_credit_ledger (user_id, amount_ghs, reason)
         VALUES ($1, $2, $3)`,
        [customerId, actualDelta, 'manual_adjustment']
      );

      return { balance: newBalance, delta: actualDelta };
    });

    await logAdminAction(
      req.user.id,
      'credit.adjust',
      { customer_id: customerId, delta: result.delta, reason, note: note || null },
      req.ip
    );

    res.json(result);
  })
);

// Manual loyalty-points adjustment — never touches lifetime_points/loyalty_tier (symmetric
// with clawback: goodwill adjustments and refunds can grant/revoke spendable balance without
// inflating or demoting tier).
router.post('/customers/:id/loyalty/adjust',
  body('delta').isInt(),
  body('reason').isString().notEmpty(),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation', errors.array());
    const { delta, reason, note } = req.body;
    const customerId = req.params.id;

    const result = await tx(async (client) => {
      const { rows: [user] } = await client.query(
        'SELECT loyalty_points FROM users WHERE id = $1 FOR UPDATE',
        [customerId]
      );
      if (!user) throw notFound('Customer');

      const current = user.loyalty_points;
      const newBalance = Math.max(0, current + Number(delta));
      const actualDelta = newBalance - current;

      await client.query(
        'UPDATE users SET loyalty_points = $1 WHERE id = $2',
        [newBalance, customerId]
      );

      await client.query(
        `INSERT INTO loyalty_ledger (user_id, delta, reason, note)
         VALUES ($1, $2, 'manual_adjustment', $3)`,
        [customerId, actualDelta, note || null]
      );

      return { balance: newBalance, delta: actualDelta };
    });

    await logAdminAction(
      req.user.id,
      'loyalty.adjust',
      { customer_id: customerId, delta: result.delta, reason, note: note || null },
      req.ip
    );

    res.json(result);
  })
);

// ───────── Today operational dashboard ─────────

router.get('/today', asyncHandler(async (req, res) => {
  const [
    todayStats, newCustomers, weekRevenue,
    codQueue, codTotal,
    toShip, toShipTotal,
    toApprove, toApproveTotal,
    toRefund, toRefundTotal,
    stockItems, outOfStockCount, lowStockCount,
    preorders, abandoned,
    refundsFailed, refundsFailedTotal,
  ] = await Promise.all([

    // 1. Today revenue + order count
    query(`SELECT COUNT(*)::int AS today_orders,
             COALESCE(SUM(total) FILTER (WHERE payment_status='paid'),0) AS today_revenue_ghs
           FROM orders WHERE created_at::date = CURRENT_DATE`),

    // 2. New customers today
    query(`SELECT COUNT(*)::int AS today_new_customers FROM users WHERE created_at::date = CURRENT_DATE`),

    // 3. Week revenue (rolling 7 days, paid only)
    query(`SELECT COALESCE(SUM(total),0) AS week_revenue_ghs FROM orders
           WHERE payment_status='paid' AND created_at >= NOW() - INTERVAL '7 days'`),

    // 4a. COD awaiting confirmation (oldest first)
    query(`SELECT o.id, o.order_number, o.created_at, o.total AS total_ghs,
                  COALESCE(u.name, o.email) AS customer_name,
                  COALESCE(u.phone, o.shipping_address->>'phone') AS customer_phone,
                  COALESCE(u.email, o.email) AS customer_email,
                  COALESCE(SUM(oi.quantity), 0)::int AS items_count
           FROM orders o
           LEFT JOIN users u ON u.id = o.user_id
           LEFT JOIN order_items oi ON oi.order_id = o.id
           WHERE o.payment_method='cod' AND o.status='awaiting_confirmation'
           GROUP BY o.id, u.name, u.email, u.phone
           ORDER BY o.created_at ASC LIMIT 10`),

    // 4b. COD count
    query(`SELECT COUNT(*)::int AS v FROM orders WHERE payment_method='cod' AND status='awaiting_confirmation'`),

    // 5a. Orders to ship (paid + processing)
    query(`SELECT o.id, o.order_number, o.created_at, o.total AS total_ghs,
                  COALESCE(u.name, o.email) AS customer_name,
                  COALESCE(SUM(oi.quantity), 0)::int AS items_count,
                  bool_or(oi.is_preorder) AS has_preorder
           FROM orders o
           LEFT JOIN users u ON u.id = o.user_id
           LEFT JOIN order_items oi ON oi.order_id = o.id
           WHERE o.payment_status='paid' AND o.status='processing'
           GROUP BY o.id, u.name, u.email
           ORDER BY o.created_at ASC LIMIT 10`),

    // 5b. To-ship count
    query(`SELECT COUNT(*)::int AS v FROM orders WHERE payment_status='paid' AND status='processing'`),

    // 6a. Returns awaiting approval
    query(`SELECT r.id, r.rma_number, r.created_at,
                  u.name AS customer_name, o.order_number,
                  COALESCE(SUM(ri.quantity), 0)::int AS items_count,
                  STRING_AGG(DISTINCT r.reason_code, ', ') AS reason_summary
           FROM returns r
           JOIN users u ON u.id = r.user_id
           JOIN orders o ON o.id = r.order_id
           LEFT JOIN return_items ri ON ri.return_id = r.id
           WHERE r.status='requested'
           GROUP BY r.id, u.name, o.order_number
           ORDER BY r.created_at ASC LIMIT 10`),

    // 6b. Approval count
    query(`SELECT COUNT(*)::int AS v FROM returns WHERE status='requested'`),

    // 7a. Returns awaiting refund
    query(`SELECT r.id, r.rma_number, r.received_at, r.resolution, r.refund_amount_ghs,
                  u.name AS customer_name
           FROM returns r
           JOIN users u ON u.id = r.user_id
           WHERE r.status='received'
           ORDER BY r.received_at ASC LIMIT 10`),

    // 7b. To-refund count
    query(`SELECT COUNT(*)::int AS v FROM returns WHERE status='received'`),

    // 8a. Low / out-of-stock (stock <= 5, active products only)
    query(`SELECT pv.id AS variant_id, pv.size, pv.color, pv.sku, pv.stock,
                  p.id AS product_id, p.name AS product_name, p.slug AS product_slug
           FROM product_variants pv
           JOIN products p ON p.id = pv.product_id
           WHERE pv.stock <= 5 AND p.is_active = true
           ORDER BY pv.stock ASC LIMIT 10`),

    // 8b. Out-of-stock count
    query(`SELECT COUNT(*)::int AS v FROM product_variants pv
           JOIN products p ON p.id = pv.product_id
           WHERE pv.stock = 0 AND p.is_active = true`),

    // 8c. Low-stock count (1-5)
    query(`SELECT COUNT(*)::int AS v FROM product_variants pv
           JOIN products p ON p.id = pv.product_id
           WHERE pv.stock BETWEEN 1 AND 5 AND p.is_active = true`),

    // 9. Pre-orders whose ship date is within 7 days
    query(`SELECT id AS product_id, name, slug AS product_slug, preorder_count, preorder_ships_at
           FROM products
           WHERE is_preorder = true AND preorder_ships_at <= NOW() + INTERVAL '7 days'
           ORDER BY preorder_ships_at ASC LIMIT 10`),

    // 10. Abandoned carts (72h window, same logic as dashboard/stats)
    query(`SELECT COUNT(*)::int AS v FROM carts c
           WHERE c.user_id IS NOT NULL
             AND c.updated_at BETWEEN NOW() - INTERVAL '72 hours' AND NOW() - INTERVAL '3 hours'
             AND (SELECT COUNT(*) FROM cart_items WHERE cart_id = c.id) > 0
             AND NOT EXISTS (
               SELECT 1 FROM orders o
               WHERE o.user_id = c.user_id
                 AND o.payment_status = 'paid'
                 AND o.created_at > c.updated_at
             )`),

    // 11a. Payments to refund: Paystack refused the automatic refund of a
    // payment for a cancelled order (oldest first, with the latest reason).
    query(`SELECT o.id, o.order_number, COALESCE(u.name, o.email) AS customer_name,
                  COALESCE(u.email, o.email) AS customer_email,
                  (e.after_value->>'amount')::numeric AS amount_ghs,
                  e.after_value->>'error' AS error, e.created_at AS failed_at
           FROM orders o
           LEFT JOIN users u ON u.id = o.user_id
           JOIN LATERAL (SELECT after_value, created_at FROM order_edits
                          WHERE order_id = o.id AND field = 'refund_failed'
                          ORDER BY id DESC LIMIT 1) e ON true
           WHERE o.payment_status = 'refund_failed'
           ORDER BY e.created_at ASC LIMIT 10`),

    // 11b. Payments-to-refund count
    query(`SELECT COUNT(*)::int AS v FROM orders WHERE payment_status = 'refund_failed'`),
  ]);

  res.json({
    date: new Date().toISOString().slice(0, 10),
    greeting_name: req.user.name,
    totals: {
      today_revenue_ghs:   parseFloat(todayStats.rows[0].today_revenue_ghs) || 0,
      today_orders:        todayStats.rows[0].today_orders,
      today_new_customers: newCustomers.rows[0].today_new_customers,
      week_revenue_ghs:    parseFloat(weekRevenue.rows[0].week_revenue_ghs) || 0,
    },
    queues: {
      cod_awaiting_confirmation:          codQueue.rows,
      cod_count:                          codTotal.rows[0].v,
      orders_to_ship:                     toShip.rows,
      orders_to_ship_count:               toShipTotal.rows[0].v,
      returns_awaiting_approval:          toApprove.rows,
      returns_awaiting_approval_count:    toApproveTotal.rows[0].v,
      returns_awaiting_refund:            toRefund.rows,
      returns_awaiting_refund_count:      toRefundTotal.rows[0].v,
      low_stock_variants:                 stockItems.rows,
      out_of_stock_count:                 outOfStockCount.rows[0].v,
      low_stock_count:                    lowStockCount.rows[0].v,
      pending_preorders_ready_to_release: preorders.rows,
      abandoned_carts_72h:                abandoned.rows[0].v,
      payments_to_refund:                 refundsFailed.rows,
      payments_to_refund_count:           refundsFailedTotal.rows[0].v,
    },
  });
}));

// ───────── Command Palette Search ─────────
router.get('/search', asyncHandler(async (req, res) => {
  const { q = '' } = req.query;
  const term = q.trim();
  if (term.length < 2) return res.json({ results: [] });
  const like = `%${term}%`;

  const [customers, orders, products, returns_] = await Promise.all([
    query(
      `SELECT id, name, email FROM users
       WHERE role='customer' AND (name ILIKE $1 OR ${addressLike('email', '$1')} OR phone ILIKE $1)
       LIMIT 4`,
      [like]
    ),
    query(
      `SELECT o.id, o.order_number, o.status, COALESCE(u.name, o.email) AS customer
       FROM orders o LEFT JOIN users u ON o.user_id = u.id
       WHERE o.order_number ILIKE $1 OR u.name ILIKE $1 OR ${addressLike('o.email', '$1')}
       LIMIT 4`,
      [like]
    ),
    query(
      `SELECT id, name, slug, category FROM products
       WHERE name ILIKE $1 OR slug ILIKE $1 OR category ILIKE $1
       LIMIT 4`,
      [like]
    ),
    query(
      `SELECT r.id, r.rma_number, r.status, COALESCE(u.name,'Customer') AS customer
       FROM returns r LEFT JOIN users u ON r.user_id = u.id
       WHERE r.rma_number ILIKE $1
       LIMIT 4`,
      [like]
    ),
  ]);

  const results = [
    ...customers.rows.map(r => ({
      type: 'customer', id: r.id,
      label: r.name, sublabel: r.email,
      href: `/admin/customers/${r.id}`,
    })),
    ...orders.rows.map(r => ({
      type: 'order', id: r.id,
      label: r.order_number, sublabel: `${r.customer} · ${r.status}`,
      href: `/admin/orders?highlight=${r.id}`,
    })),
    ...products.rows.map(r => ({
      type: 'product', id: r.id,
      label: r.name, sublabel: r.category,
      href: `/admin/products/${r.id}/edit`,
    })),
    ...returns_.rows.map(r => ({
      type: 'return', id: r.id,
      label: r.rma_number, sublabel: `${r.customer} · ${r.status}`,
      href: `/admin/returns/${r.id}`,
    })),
  ];

  res.json({ results });
}));

// ───────── View as Customer ─────────
router.post('/view-as/:customerId', asyncHandler(async (req, res) => {
  const customerId = Number(req.params.customerId);
  if (!Number.isInteger(customerId) || customerId < 1) throw badRequest('Invalid customer id');

  const { rows } = await query(
    'SELECT id, name, email, role FROM users WHERE id = $1',
    [customerId]
  );
  const customer = rows[0];
  if (!customer) throw notFound('Customer not found');
  if (customer.role === 'admin') throw forbidden('Cannot impersonate admin accounts');

  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  const token = jwt.sign(
    { impersonating_user_id: customerId, admin_id: req.user.id, mode: 'view-as' },
    process.env.JWT_SECRET,
    { expiresIn: '15m' }
  );

  await logAdminAction(req.user.id, 'admin.view_as_started',
    { customer_id: customerId, expires_at: expiresAt }, req.ip);

  res.json({ token, customer: { id: customer.id, name: customer.name, email: customer.email }, expires_at: expiresAt });
}));

// ───────── Global Activity Feed ─────────
router.get('/activity', asyncHandler(async (req, res) => {
  const { type, since, limit = 50 } = req.query;
  const types    = type ? type.split(',').map(s => s.trim()).filter(Boolean) : null;
  const sinceTs  = since ? new Date(since) : null;
  const rowLimit = Math.min(Number(limit) || 50, 200);

  const { rows } = await query(`
    WITH activity AS (
      SELECT al.id::text || '_log' AS id, 'log' AS type,
        u.name AS actor,
        al.action,
        al.details AS meta,
        al.created_at
      FROM admin_logs al
      LEFT JOIN users u ON al.admin_id = u.id
      WHERE ($1::text[] IS NULL OR 'log' = ANY($1::text[]))
        AND ($2::timestamptz IS NULL OR al.created_at > $2)

      UNION ALL

      SELECT osh.id::text || '_order' AS id, 'order' AS type,
        COALESCE(u.name, o.email) AS actor,
        'order.' || osh.status AS action,
        jsonb_build_object('order_id', o.id, 'order_number', o.order_number,
                           'status', osh.status, 'note', osh.note) AS meta,
        osh.created_at
      FROM order_status_history osh
      JOIN orders o ON osh.order_id = o.id
      LEFT JOIN users u ON o.user_id = u.id
      WHERE ($1::text[] IS NULL OR 'order' = ANY($1::text[]))
        AND ($2::timestamptz IS NULL OR osh.created_at > $2)

      UNION ALL

      SELECT r.id::text || '_return' AS id, 'return' AS type,
        COALESCE(u.name, 'Customer') AS actor,
        'return.requested' AS action,
        jsonb_build_object('return_id', r.id, 'rma_number', r.rma_number,
                           'status', r.status) AS meta,
        r.created_at
      FROM returns r
      LEFT JOIN users u ON r.user_id = u.id
      WHERE ($1::text[] IS NULL OR 'return' = ANY($1::text[]))
        AND ($2::timestamptz IS NULL OR r.created_at > $2)

      UNION ALL

      SELECT le.id::text || '_login' AS id, 'login' AS type,
        u.name AS actor,
        CASE WHEN le.success THEN 'login.success' ELSE 'login.failed' END AS action,
        jsonb_build_object('reason', le.reason) AS meta,
        le.created_at
      FROM login_events le
      JOIN users u ON le.user_id = u.id
      WHERE u.role = 'admin'
        AND ($1::text[] IS NULL OR 'login' = ANY($1::text[]))
        AND ($2::timestamptz IS NULL OR le.created_at > $2)
    )
    SELECT * FROM activity
    ORDER BY created_at DESC
    LIMIT $3
  `, [types, sinceTs, rowLimit]);

  const activity = rows.map(r => {
    const m = r.meta || {};
    let summary = r.action;
    let link = null;

    if (r.type === 'order') {
      summary = `Order ${m.order_number} → ${m.status}`;
      link = `/admin/orders?highlight=${m.order_id}`;
    } else if (r.type === 'return') {
      summary = `Return ${m.rma_number} requested`;
      link = `/admin/returns/${m.return_id}`;
    } else if (r.type === 'login') {
      summary = r.action === 'login.success'
        ? `${r.actor} signed in`
        : `Failed login for ${r.actor}`;
    } else if (r.type === 'log') {
      summary = `${r.actor ?? 'Admin'}: ${r.action}`;
      if (r.action?.startsWith('return.'))  link = `/admin/returns`;
      else if (r.action?.startsWith('order.'))   link = `/admin/orders`;
      else if (r.action?.startsWith('product.')) link = `/admin/products`;
      else if (r.action?.startsWith('user.'))    link = `/admin/users`;
    }

    return { id: r.id, type: r.type, actor: r.actor, action: r.action, summary, link, created_at: r.created_at };
  });

  res.json({ activity });
}));

// ── Bulk Actions ──────────────────────────────────────────────────────────────

// Why one row of a bulk action failed, for the admin to read. A refusal
// explains itself; anything else is logged, never shown as a database error.
function bulkFailure(id, err) {
  if (err instanceof HttpError) return { id, reason: err.message };
  logger.error('Bulk action failed for one row', { id, err: err.message, code: err.code });
  return { id, reason: GENERIC_ERROR };
}

const BULK_ORDER_STATUS = { mark_shipped: 'shipped', mark_delivered: 'delivered', cancel: 'cancelled' };
// Orders changed side by side: each may wait on an email and an SMS.
const ORDERS_AT_ONCE = 5;

router.post(
  '/orders/bulk',
  body('ids').isArray({ min: 1, max: 200 }),
  body('action').isIn(Object.keys(BULK_ORDER_STATUS)),
  body('tracking_number').optional({ values: 'null' }).isString(),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation error', errors.array());
    const { action, tracking_number } = req.body;
    const ids = [...new Set(req.body.ids)];
    const status = BULK_ORDER_STATUS[action];
    const trackingNumber = status === 'shipped' ? tracking_number : null;

    // Each order is its own transaction, and its customer is told before the
    // next few start: a run cut short leaves nobody uninformed, and running it
    // again tells nobody twice.
    const change = async (id) => {
      const order = await tx(async (c) => {
        const existing = await lockOrder(c, id);
        if (!existing) throw notFound('Order not found');
        if (existing.status === status && !trackingNumber) throw badRequest(`This order is already ${status}`);
        if (status === 'cancelled' && ['delivered', 'refunded'].includes(existing.status)) {
          throw badRequest(`Cannot cancel order with status '${existing.status}'`);
        }
        return setOrderStatus(c, existing, status, { trackingNumber });
      });
      await notifyOrderStatus(order);
    };
    const succeeded = [], failed = [];
    for (let i = 0; i < ids.length; i += ORDERS_AT_ONCE) {
      const group = ids.slice(i, i + ORDERS_AT_ONCE);
      const outcomes = await Promise.allSettled(group.map(change));
      outcomes.forEach(({ reason }, n) => {
        if (reason) failed.push(bulkFailure(group[n], reason));
        else succeeded.push(group[n]);
      });
    }
    await logAdminAction(req.user.id, 'order.bulk', { action, count: ids.length, succeeded_count: succeeded.length, failed_count: failed.length }, req.ip);
    res.json({ succeeded, failed });
  })
);

router.post(
  '/returns/bulk',
  body('ids').isArray({ min: 1, max: 200 }),
  body('action').isIn(['approve', 'reject']),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation error', errors.array());
    const { ids, action, admin_note } = req.body;
    const succeeded = [], failed = [], emails = [];
    for (const id of ids) {
      try {
        const { rows: [ret] } = await query('SELECT id, status, rma_number, user_id FROM returns WHERE id = $1', [id]);
        if (!ret) { failed.push({ id, reason: 'Return not found' }); continue; }
        if (ret.status !== 'requested') {
          failed.push({ id, reason: `Cannot ${action} return with status '${ret.status}'` }); continue;
        }
        // The emails are written from the updated row: it has the reason for a
        // rejection, and how an approved return will be settled.
        if (action === 'approve') {
          const { rows: [updated] } = await query(`UPDATE returns SET status = 'approved', approved_at = NOW() WHERE id = $1 RETURNING *`, [id]);
          const { rows: [u] } = await query('SELECT email FROM users WHERE id = $1', [ret.user_id]);
          const tpl = emailTemplates.returnApproved?.(updated);
          if (u?.email && tpl) emails.push(sendEmail({ to: u.email, ...tpl })
            .catch((err) => logger.error('Bulk return-approved email failed', { returnId: id, rma: ret.rma_number, err: err.message })));
        } else {
          const { rows: [updated] } = await query(`UPDATE returns SET status = 'rejected', admin_note = $1 WHERE id = $2 RETURNING *`, [admin_note ?? null, id]);
          const { rows: [u] } = await query('SELECT email FROM users WHERE id = $1', [ret.user_id]);
          const tpl = emailTemplates.returnRejected?.(updated);
          if (u?.email && tpl) emails.push(sendEmail({ to: u.email, ...tpl })
            .catch((err) => logger.error('Bulk return-rejected email failed', { returnId: id, rma: ret.rma_number, err: err.message })));
        }
        succeeded.push(id);
      } catch (err) { failed.push(bulkFailure(id, err)); }
    }
    await Promise.all(emails); // on serverless the function can stop as soon as it responds
    await logAdminAction(req.user.id, 'return.bulk', { action, count: ids.length, succeeded_count: succeeded.length, failed_count: failed.length }, req.ip);
    res.json({ succeeded, failed });
  })
);

router.post(
  '/products/bulk',
  body('ids').isArray({ min: 1, max: 200 }),
  body('action').isIn(['activate', 'deactivate', 'set_category', 'delete']),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation error', errors.array());
    const { ids, action, category } = req.body;
    if (action === 'set_category' && !category) throw badRequest('category is required for set_category');
    const succeeded = [], failed = [], warnings = [];
    for (const id of ids) {
      try {
        if (action === 'delete') {
          const { rows: refs } = await query(
            `SELECT 1 FROM order_items oi
             JOIN product_variants pv ON pv.id = oi.variant_id
             WHERE pv.product_id = $1 LIMIT 1`,
            [id]
          );
          if (refs.length > 0) {
            await query('UPDATE products SET is_active = false WHERE id = $1', [id]);
            warnings.push({ id, message: 'Deactivated instead of deleted (has order history)' });
          } else {
            await deleteProduct(id);
            await logAdminAction(req.user.id, 'product.delete', { id }, req.ip);
          }
        } else if (action === 'activate') {
          await query('UPDATE products SET is_active = true WHERE id = $1', [id]);
        } else if (action === 'deactivate') {
          await query('UPDATE products SET is_active = false WHERE id = $1', [id]);
        } else if (action === 'set_category') {
          await query('UPDATE products SET category = $1 WHERE id = $2', [normalizeCategory(category), id]);
        }
        succeeded.push(id);
      } catch (err) { failed.push(bulkFailure(id, err)); }
    }
    await logAdminAction(req.user.id, 'product.bulk', { action, count: ids.length, succeeded_count: succeeded.length, failed_count: failed.length }, req.ip);
    res.json({ succeeded, failed, warnings });
  })
);

router.post(
  '/users/bulk',
  body('ids').isArray({ min: 1, max: 200 }),
  body('action').isIn(['block', 'unblock']),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation error', errors.array());
    const { ids, action } = req.body;
    const succeeded = [], failed = [];
    for (const id of ids) {
      try {
        const { rows: [u] } = await query('SELECT id, role FROM users WHERE id = $1', [id]);
        if (!u) { failed.push({ id, reason: 'User not found' }); continue; }
        if (u.role === 'admin') { failed.push({ id, reason: 'Cannot block admin accounts' }); continue; }
        await query('UPDATE users SET is_blocked = $1 WHERE id = $2', [action === 'block', id]);
        await logAdminAction(req.user.id, 'user.block', { target: id, blocked: action === 'block' }, req.ip);
        succeeded.push(id);
      } catch (err) { failed.push(bulkFailure(id, err)); }
    }
    await logAdminAction(req.user.id, 'user.bulk', { action, count: ids.length, succeeded_count: succeeded.length, failed_count: failed.length }, req.ip);
    res.json({ succeeded, failed });
  })
);

router.post(
  '/variants/bulk-restock',
  body('adjustments').isArray({ min: 1, max: 200 }),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation error', errors.array());
    const { adjustments } = req.body;
    const succeeded = [], failed = [];
    for (const { variant_id, delta } of adjustments) {
      try {
        if (!Number.isInteger(Number(delta))) throw badRequest('delta must be an integer');
        const { rows: [v] } = await query(
          'UPDATE product_variants SET stock = GREATEST(0, stock + $1) WHERE id = $2 RETURNING id', [Number(delta), variant_id]
        );
        if (!v) { failed.push({ id: variant_id, reason: 'Variant not found' }); continue; }
        succeeded.push(variant_id);
      } catch (err) { failed.push(bulkFailure(variant_id, err)); }
    }
    await logAdminAction(req.user.id, 'variant.bulk_restock', { count: adjustments.length, succeeded_count: succeeded.length, failed_count: failed.length }, req.ip);
    res.json({ succeeded, failed });
  })
);

router.post(
  '/coupons/bulk',
  body('ids').isArray({ min: 1, max: 200 }),
  body('action').isIn(['activate', 'deactivate', 'delete']),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation error', errors.array());
    const { ids, action } = req.body;
    const succeeded = [], failed = [];
    for (const id of ids) {
      try {
        if (action === 'delete') {
          await deleteCoupon(id);
          await logAdminAction(req.user.id, 'coupon.delete', { id }, req.ip);
        } else {
          await query('UPDATE coupons SET is_active = $1 WHERE id = $2', [action === 'activate', id]);
        }
        succeeded.push(id);
      } catch (err) { failed.push(bulkFailure(id, err)); }
    }
    await logAdminAction(req.user.id, 'coupon.bulk', { action, count: ids.length, succeeded_count: succeeded.length, failed_count: failed.length }, req.ip);
    res.json({ succeeded, failed });
  })
);

// ───────── Inventory adjustment ─────────
router.post(
  '/variants/:id/adjust',
  body('delta').isInt(),
  body('reason').isIn(['damaged', 'found', 'audit', 'theft', 'restock', 'manual_correction', 'other']),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation', errors.array());
    const { delta, reason, note } = req.body;
    const variantId = Number(req.params.id);

    const result = await tx(async (client) => {
      const { rows: [v] } = await client.query(
        'SELECT id, stock FROM product_variants WHERE id=$1 FOR NO KEY UPDATE',
        [variantId]
      );
      if (!v) throw notFound('Variant not found');
      const stock_before = v.stock;
      const stock_after = stock_before + Number(delta);
      if (stock_after < 0) {
        throw badRequest(stock_before
          ? `Only ${stock_before} in stock, so ${-delta} can't be taken off.`
          : "It's sold out, so there's nothing to take off.");
      }
      await client.query('UPDATE product_variants SET stock=$1 WHERE id=$2', [stock_after, variantId]);
      const { rows: [adj] } = await client.query(
        `INSERT INTO inventory_adjustments (variant_id, delta, reason, note, stock_before, stock_after, admin_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [variantId, delta, reason, note ?? null, stock_before, stock_after, req.user.id]
      );
      return { stock_before, stock_after, adjustment: adj };
    });

    await logAdminAction(req.user.id, 'variant.adjust', {
      variant_id: variantId, delta, reason,
      stock_before: result.stock_before, stock_after: result.stock_after,
    }, req.ip);
    res.json(result);
  })
);

router.get('/variants/:id/adjustment-history', asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT ia.*, u.name AS admin_name
     FROM inventory_adjustments ia
     LEFT JOIN users u ON ia.admin_id = u.id
     WHERE ia.variant_id = $1
     ORDER BY ia.created_at DESC`,
    [Number(req.params.id)]
  );
  res.json({ adjustments: rows });
}));

// ───────── Message Templates ─────────

router.get('/message-templates', asyncHandler(async (req, res) => {
  const { channel, all } = req.query;
  const params = [];
  const conditions = [];
  if (!all) conditions.push('is_active = true');
  if (channel) { params.push(channel); conditions.push(`channel = $${params.length}`); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows } = await query(
    `SELECT * FROM message_templates ${where} ORDER BY channel, name`,
    params
  );
  res.json({ templates: rows });
}));

router.post(
  '/message-templates',
  body('name').notEmpty(),
  body('channel').isIn(['email', 'sms', 'whatsapp']),
  body('body').notEmpty(),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation', errors.array());
    const { name, channel, subject, body: tmplBody, is_active = true } = req.body;
    const { rows: [row] } = await query(
      `INSERT INTO message_templates (name, channel, subject, body, is_active)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [name, channel, subject ?? null, tmplBody, is_active]
    );
    await logAdminAction(req.user.id, 'template.create', { id: row.id, name, channel }, req.ip);
    res.status(201).json({ template: row });
  })
);

router.put(
  '/message-templates/:id',
  asyncHandler(async (req, res) => {
    const tid = Number(req.params.id);
    const { name, channel, subject, body: tmplBody, is_active } = req.body;
    const sets = [];
    const params = [];
    if (name !== undefined)      { params.push(name);      sets.push(`name=$${params.length}`); }
    if (channel !== undefined)   { params.push(channel);   sets.push(`channel=$${params.length}`); }
    if (subject !== undefined)   { params.push(subject);   sets.push(`subject=$${params.length}`); }
    if (tmplBody !== undefined)  { params.push(tmplBody);  sets.push(`body=$${params.length}`); }
    if (is_active !== undefined) { params.push(is_active); sets.push(`is_active=$${params.length}`); }
    if (!sets.length) throw badRequest('Nothing to update');
    params.push(tid);
    const { rows: [row] } = await query(
      `UPDATE message_templates SET ${sets.join(',')} WHERE id=$${params.length} RETURNING *`,
      params
    );
    if (!row) throw notFound('Template not found');
    await logAdminAction(req.user.id, 'template.update', { id: tid }, req.ip);
    res.json({ template: row });
  })
);

router.delete('/message-templates/:id', asyncHandler(async (req, res) => {
  const tid = Number(req.params.id);
  const { rows: [row] } = await query(
    'UPDATE message_templates SET is_active=false WHERE id=$1 RETURNING id',
    [tid]
  );
  if (!row) throw notFound('Template not found');
  await logAdminAction(req.user.id, 'template.delete', { id: tid }, req.ip);
  res.json({ ok: true });
}));

// ───────── Content Pages ─────────

router.get('/content', asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT cp.*, u.name AS updated_by_name
     FROM content_pages cp
     LEFT JOIN users u ON u.id = cp.updated_by
     ORDER BY cp.title`
  );
  res.json({ pages: rows });
}));

router.put('/content/:slug', asyncHandler(async (req, res) => {
  const { slug } = req.params;
  const { title, body: pageBody, meta_description, is_published } = req.body;
  const sets = [];
  const params = [];
  if (title !== undefined)            { params.push(title);            sets.push(`title=$${params.length}`); }
  if (pageBody !== undefined)         { params.push(pageBody);         sets.push(`body=$${params.length}`); }
  if (meta_description !== undefined) { params.push(meta_description); sets.push(`meta_description=$${params.length}`); }
  if (is_published !== undefined)     { params.push(is_published);     sets.push(`is_published=$${params.length}`); }
  if (!sets.length) throw badRequest('Nothing to update');
  params.push(req.user.id); sets.push(`updated_by=$${params.length}`);
  sets.push('updated_at = NOW()');
  params.push(slug);
  const { rows: [row] } = await query(
    `UPDATE content_pages SET ${sets.join(',')} WHERE slug=$${params.length} RETURNING *`,
    params
  );
  if (!row) throw notFound('Page not found');
  await logAdminAction(req.user.id, 'content.update', { id: row.id, slug }, req.ip);
  res.json({ page: row });
}));

// ───────── Send Message ─────────

router.post(
  '/messages/send',
  body('customer_id').isInt(),
  body('channel').isIn(['email', 'sms', 'whatsapp']),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation', errors.array());
    const { customer_id, order_id, channel, template_id, subject: subjectIn, body: bodyIn, recipient_override } = req.body;

    const { rows: [customer] } = await query(
      'SELECT id, name, email, phone, store_credit_ghs FROM users WHERE id=$1',
      [customer_id]
    );
    if (!customer) throw notFound('Customer not found');

    let order = null;
    if (order_id) {
      const { rows: [o] } = await query(
        'SELECT id, order_number, total, status FROM orders WHERE id=$1 AND user_id=$2',
        [order_id, customer_id]
      );
      order = o ?? null;
    }

    let template = null;
    if (template_id) {
      const { rows: [t] } = await query(
        'SELECT * FROM message_templates WHERE id=$1 AND is_active=true',
        [template_id]
      );
      template = t ?? null;
    }

    const context = {
      customer_name:     customer.name ?? '',
      customer_email:    customer.email ?? '',
      customer_phone:    customer.phone ?? '',
      order_number:      order?.order_number ?? '',
      order_total_ghs:   order ? `GH₵ ${Number(order.total).toFixed(2)}` : '',
      order_status:      order?.status ?? '',
      store_credit_ghs:  `GH₵ ${Number(customer.store_credit_ghs ?? 0).toFixed(2)}`,
      tracking_number:   '',
    };

    const rawBody    = bodyIn    ?? template?.body    ?? '';
    const rawSubject = subjectIn ?? template?.subject ?? '';
    const renderedBody    = renderTemplate(rawBody, context);
    const renderedSubject = renderTemplate(rawSubject, context);

    let recipient = recipient_override;
    if (!recipient) {
      recipient = channel === 'email' ? customer.email : customer.phone;
    }

    let status = 'sent';
    let wa_url = null;
    let errorMsg = null;

    try {
      if (channel === 'email') {
        const { html, text } = emailTemplates.customMessage(renderedBody);
        await sendEmail({ to: recipient, subject: renderedSubject, html, text });
      } else if (channel === 'sms') {
        await sendSMS({ to: recipient, message: renderedBody });
      } else {
        const e164 = (recipient ?? '').replace(/\D/g, '').replace(/^0/, '233');
        wa_url = `https://wa.me/${e164}?text=${encodeURIComponent(renderedBody)}`;
        status = 'pending_manual';
      }
    } catch (err) {
      status = 'failed';
      errorMsg = err.message;
      logger.error('Customer message send failed', { customerId: customer_id, channel, err: err.message });
    }

    await query(
      `INSERT INTO outbound_messages
         (customer_id, admin_id, channel, template_id, subject, body, recipient, order_id, status, error)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [customer_id, req.user.id, channel, template_id ?? null, renderedSubject || null,
       renderedBody, recipient, order_id ?? null, status, errorMsg]
    );

    await logAdminAction(req.user.id, 'message.send', { customer_id, channel, status }, req.ip);
    // `status` reflects the true outcome even though this request itself succeeded
    // (the attempt was made and recorded) — the frontend must check `status`/`error`
    // rather than assume ok:true means delivered, so a failed send is never silent.
    res.json({ ok: status !== 'failed', status, ...(errorMsg ? { error: errorMsg } : {}), ...(wa_url ? { wa_url } : {}) });
  })
);

// ───────── Customer Flags ─────────

router.get('/customers/:id/flags', asyncHandler(async (req, res) => {
  const { rows } = await query(
    'SELECT * FROM customer_flags WHERE customer_id=$1 ORDER BY created_at ASC',
    [Number(req.params.id)]
  );
  res.json({ flags: rows });
}));

router.post(
  '/customers/:id/flags',
  body('flag').notEmpty(),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation', errors.array());
    const { flag, label, color } = req.body;
    const cid = Number(req.params.id);
    const { rows: [row] } = await query(
      `INSERT INTO customer_flags (customer_id, flag, label, color, created_by)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [cid, flag, label ?? flag, color ?? '#6366f1', req.user.id]
    );
    await logAdminAction(req.user.id, 'customer.flag.add', { customer_id: cid, flag }, req.ip);
    res.status(201).json({ flag: row });
  })
);

router.delete('/customers/:id/flags/:flagId', asyncHandler(async (req, res) => {
  const cid = Number(req.params.id);
  const fid = Number(req.params.flagId);
  const { rows: [row] } = await query(
    'DELETE FROM customer_flags WHERE id=$1 AND customer_id=$2 RETURNING id',
    [fid, cid]
  );
  if (!row) throw notFound('Flag not found');
  await logAdminAction(req.user.id, 'customer.flag.remove', { customer_id: cid, flag_id: fid }, req.ip);
  res.json({ ok: true });
}));

// ───────── Customer outbound messages ─────────

router.get('/customers/:id/messages', asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT om.*, u.name AS admin_name
     FROM outbound_messages om
     LEFT JOIN users u ON om.admin_id = u.id
     WHERE om.customer_id=$1
     ORDER BY om.created_at DESC
     LIMIT 100`,
    [Number(req.params.id)]
  );
  res.json({ messages: rows });
}));

// ───────── Quick Actions ─────────

router.post('/customers/:id/resend-confirmation', asyncHandler(async (req, res) => {
  const cid = Number(req.params.id);
  const { rows: [customer] } = await query('SELECT id, email, name FROM users WHERE id=$1', [cid]);
  if (!customer) throw notFound('Customer not found');

  const { rows: [order] } = await query(
    `SELECT * FROM orders WHERE user_id=$1 AND payment_status='paid'
     ORDER BY created_at DESC LIMIT 1`,
    [cid]
  );
  if (!order) throw badRequest('No paid order found for this customer');

  const { rows: items } = await query(
    'SELECT product_name, unit_price, variant_description, product_image, quantity FROM order_items WHERE order_id = $1',
    [order.id]
  );
  const { rows: couponRows } = await query(
    'SELECT discount_amount FROM order_coupons WHERE order_id = $1 LIMIT 1',
    [order.id]
  );
  const couponDiscount = (couponRows[0] ? Number(couponRows[0].discount_amount) : 0)
    + Number(order.bundle_discount_ghs || 0);
  const cfg = await getSettings();
  const expressRateGhs = Number(cfg.shipping_express_ghs ?? 80);
  const tpl = emailTemplates.orderConfirmation(order, items, { couponDiscount, expressRateGhs, taxRatePercent: cfg.tax_rate_percent });
  await sendEmail({ to: customer.email, ...tpl });

  await query(
    `INSERT INTO outbound_messages
       (customer_id, admin_id, channel, subject, body, recipient, order_id, status)
     VALUES ($1,$2,'email',$3,$4,$5,$6,'sent')`,
    [cid, req.user.id, tpl.subject, tpl.text, customer.email, order.id]
  );

  await logAdminAction(req.user.id, 'customer.resend_confirmation', { customer_id: cid, order_id: order.id }, req.ip);
  res.json({ ok: true, order_number: order.order_number });
}));

router.post('/customers/:id/reset-password', asyncHandler(async (req, res) => {
  const cid = Number(req.params.id);
  const { rows: [user] } = await query('SELECT id, email FROM users WHERE id=$1', [cid]);
  if (!user) throw notFound('Customer not found');

  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  await query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
     VALUES ($1,$2, NOW() + INTERVAL '1 hour')`,
    [user.id, `reset:${tokenHash}`]
  );

  const link = `${process.env.FRONTEND_URL}/reset-password?token=${token}`;
  const tpl = emailTemplates.passwordReset(link);
  await sendEmail({ to: user.email, ...tpl });

  await query(
    `INSERT INTO outbound_messages
       (customer_id, admin_id, channel, subject, body, recipient, status)
     VALUES ($1,$2,'email',$3,$4,$5,'sent')`,
    [cid, req.user.id, tpl.subject, tpl.text, user.email]
  );

  await logAdminAction(req.user.id, 'customer.reset_password', { customer_id: cid }, req.ip);
  res.json({ ok: true });
}));

// ───────── Back-in-stock: who's waiting ─────────
// { variant_id: count } of people waiting per size, for the product form.
router.get('/products/:id(\\d+)/stock-alerts', asyncHandler(async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT variant_id, COUNT(*)::int AS waiting FROM stock_alerts
        WHERE product_id = $1 AND notified_at IS NULL GROUP BY variant_id`,
      [req.params.id],
    );
    res.json(Object.fromEntries(rows.map((r) => [r.variant_id, r.waiting])));
  } catch (err) {
    if (isMissingTable(err)) return res.json({});
    throw err;
  }
}));

// ───────── Visitors (anonymous daily counts) ─────────
router.get('/visitors', asyncHandler(async (req, res) => {
  const days = Math.min(90, Math.max(1, Number(req.query.days) || 30));
  const since = `NOW()::date - ($1::int - 1)`;
  try {
    const [daily, pages, sources, devices, totals] = await Promise.all([
      query(`SELECT day, SUM(views)::int AS views, SUM(landings)::int AS visits
               FROM visit_stats WHERE day >= ${since} GROUP BY day ORDER BY day`, [days]),
      query(`SELECT path, SUM(views)::int AS views FROM visit_stats
              WHERE day >= ${since} GROUP BY path ORDER BY views DESC LIMIT 10`, [days]),
      query(`SELECT CASE WHEN source = '' THEN 'direct' ELSE source END AS source,
                    NULLIF(medium, '') AS medium, NULLIF(campaign, '') AS campaign,
                    SUM(landings)::int AS visits
               FROM visit_stats WHERE day >= ${since} AND landings > 0
              GROUP BY 1, 2, 3 ORDER BY visits DESC LIMIT 12`, [days]),
      query(`SELECT device, SUM(landings)::int AS visits FROM visit_stats
              WHERE day >= ${since} GROUP BY device ORDER BY visits DESC`, [days]),
      query(`SELECT COALESCE(SUM(views),0)::int AS views, COALESCE(SUM(landings),0)::int AS visits
               FROM visit_stats WHERE day >= ${since}`, [days]),
    ]);
    res.json({ days, enabled: true, totals: totals.rows[0], daily: daily.rows, pages: pages.rows, sources: sources.rows, devices: devices.rows });
  } catch (err) {
    if (isMissingTable(err)) return res.json({ days, enabled: false });
    throw err;
  }
}));

// ───────── Settings ─────────
router.get('/settings', asyncHandler(async (_req, res) => {
  const settings = await getSettings();
  // sms_configured is a runtime capability check (env var presence), not a stored
  // setting — computed fresh into a new object so it never pollutes the shared cache.
  res.json({ ...settings, sms_configured: !!process.env.SMS_API_KEY });
}));

router.put('/settings', asyncHandler(async (req, res) => {
  const { key, value, description } = req.body;
  if (!key || value === undefined || value === null) throw badRequest('key and value are required');
  // value is a jsonb column. Strings that are already JSON ('30', 'true',
  // '{"a":1}') keep their meaning; plain text ('UrbanPulse', an email
  // address, '024 123 4567') is stored as a JSON string. Plain text used to
  // go in raw and fail with "invalid input syntax for type json", so no text
  // setting (store name, support email, WhatsApp, address, maintenance
  // message) could be saved from admin.
  let val;
  if (typeof value === 'string') {
    try { JSON.parse(value); val = value; } catch { val = JSON.stringify(value); }
  } else {
    val = JSON.stringify(value);
  }
  await query(
    `INSERT INTO site_settings (key, value, description, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value,
           description = COALESCE(EXCLUDED.description, site_settings.description),
           updated_at = NOW()`,
    [key, val, description ?? null]
  );
  invalidateSettings();
  await logAdminAction(req.user.id, 'settings.update', { key, value: val }, req.ip);
  res.json({ ok: true, key, value: val });
}));

// ───────── Job Triggers ─────────
router.post('/jobs/loyalty-expiry/run', asyncHandler(async (req, res) => {
  checkJobCooldown('loyalty-expiry');
  const result = await runLoyaltyExpireJob();
  await logAdminAction(req.user.id, 'job.run', { job: 'loyalty-expiry', result }, req.ip);
  res.json({ ok: true, ...result });
}));

router.post('/jobs/abandoned-cart/run', asyncHandler(async (req, res) => {
  checkJobCooldown('abandoned-cart');
  const result = await runAbandonedCartJob();
  await logAdminAction(req.user.id, 'job.run', { job: 'abandoned-cart', result }, req.ip);
  res.json({ ok: true, ...result });
}));

router.post('/jobs/preorder-stock-check/run', asyncHandler(async (req, res) => {
  checkJobCooldown('preorder-stock-check');
  const { rows } = await query(
    `SELECT oi.id, oi.order_id, p.name, p.preorder_ships_at
     FROM order_items oi
     JOIN product_variants pv ON oi.variant_id = pv.id
     JOIN products p ON pv.product_id = p.id
     WHERE oi.is_preorder = true
       AND p.preorder_ships_at IS NOT NULL
       AND p.preorder_ships_at <= NOW()
     ORDER BY p.preorder_ships_at ASC`
  );
  await logAdminAction(req.user.id, 'job.run', { job: 'preorder-stock-check', found: rows.length }, req.ip);
  res.json({ ok: true, found: rows.length, items: rows.slice(0, 20) });
}));

router.post('/jobs/backups/run', asyncHandler(async (_req, res) => {
  res.status(501).json({ error: 'Backup job not implemented' });
}));

export default router;

