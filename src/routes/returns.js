import express from 'express';
import { query, tx } from '../db/index.js';
import { asyncHandler, badRequest, notFound, buildRMANumber } from '../utils/helpers.js';
import { requireAuth } from '../middleware/auth.js';
import { canReturnOrder, itemsLeft, itemsToReturn } from '../utils/returns.js';
import { emailInBackground, emailTemplates } from '../utils/email.js';

const router = express.Router();

const VALID_RESOLUTIONS = ['refund', 'store_credit', 'exchange'];

// POST /api/returns
router.post('/', requireAuth, asyncHandler(async (req, res) => {
  const { order_id, items, customer_note, resolution } = req.body;

  if (!VALID_RESOLUTIONS.includes(resolution))
    throw badRequest('resolution must be one of: refund, store_credit, exchange');
  if (!Array.isArray(items) || items.length === 0)
    throw badRequest('At least one item is required');

  const returnRecord = await tx(async (c) => {
    // The customer's own order, locked until the return is saved: a second
    // request at the same moment waits here, and then counts this one's items.
    const { rows: [order] } = await c.query(
      'SELECT * FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [order_id, req.user.id]
    );
    if (!order) throw notFound("We couldn't find that order.");

    // Check 30-day eligibility
    const eligibility = await canReturnOrder(order, c);
    if (!eligibility.eligible) throw badRequest(eligibility.reason);

    const returning = itemsToReturn(items, await itemsLeft(c, order.id));

    // Create return + items atomically. The RMA number needs the row's own auto-increment
    // id (race-safe — see buildRMANumber), so the id is reserved from its sequence up front
    // rather than inserting without it and updating afterward; sequence values are never
    // rolled back or reused, so this is just as race-safe as the original insert-then-update
    // shape, but lets rma_number be supplied on the initial INSERT.
    const { rows: [{ id: returnId }] } = await c.query(
      `SELECT nextval(pg_get_serial_sequence('returns', 'id')) AS id`
    );
    const rma = buildRMANumber(returnId);
    // reason_code lives on `returns` (one reason per request), not `return_items` — the
    // request UI captures a reason per selected item, but the schema only holds one value
    // per return, so the first item's reason is what's actually persisted.
    const reasonCode = items[0]?.reason_code ?? null;
    const { rows: [ret] } = await c.query(
      `INSERT INTO returns (id, order_id, user_id, status, resolution, customer_note, rma_number, reason_code)
       VALUES ($1, $2, $3, 'requested', $4, $5, $6, $7)
       RETURNING *`,
      [returnId, order_id, req.user.id, resolution, customer_note ?? null, rma, reasonCode]
    );

    for (const [item, quantity] of returning) {
      await c.query(
        `INSERT INTO return_items (return_id, order_item_id, variant_id, quantity)
         VALUES ($1, $2, $3, $4)`,
        [ret.id, item.id, item.variant_id, quantity]
      );
    }

    return ret;
  });

  // Notify admin (non-blocking)
  const adminEmail = process.env.ADMIN_EMAIL || process.env.SMTP_FROM;
  if (adminEmail) {
    emailInBackground({ to: adminEmail, ...emailTemplates.returnRequested(returnRecord, req.user.name) },
      'Return-requested admin notification email failed', { returnId: returnRecord.id });
  }

  res.status(201).json(returnRecord);
}));

// GET /api/returns/me
router.get('/me', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await query(
    `SELECT r.*, COALESCE(SUM(ri.quantity), 0)::int AS item_count
     FROM returns r
     LEFT JOIN return_items ri ON ri.return_id = r.id
     WHERE r.user_id = $1
     GROUP BY r.id
     ORDER BY r.created_at DESC`,
    [req.user.id]
  );
  res.json(rows);
}));

// GET /api/returns/:id
router.get('/:id', requireAuth, asyncHandler(async (req, res) => {
  const { rows: [ret] } = await query(
    'SELECT * FROM returns WHERE id = $1 AND user_id = $2',
    [req.params.id, req.user.id]
  );
  if (!ret) throw notFound("We couldn't find that return.");

  const { rows: returnItems } = await query(
    `SELECT ri.*, oi.product_name, oi.unit_price, oi.variant_description, oi.product_image
     FROM return_items ri
     JOIN order_items oi ON oi.id = ri.order_item_id
     WHERE ri.return_id = $1`,
    [ret.id]
  );

  // reason_code lives on the parent return, not per item — attach it to each item here
  // so the existing per-item display in Account.jsx keeps working unchanged.
  const items = returnItems.map((item) => ({ ...item, reason_code: ret.reason_code }));

  res.json({ ...ret, items });
}));

export default router;
