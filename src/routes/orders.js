import express from 'express';
import { query, tx } from '../db/index.js';
import { asyncHandler, badRequest, generateOrderNumber } from '../utils/helpers.js';
import { optionalAuth, requireAuth, viewAsMiddleware, rejectViewAsWrites } from '../middleware/auth.js';
import { releaseOverdueOrders } from '../middleware/releaseOverdue.js';
import { generateReceiptPDF } from '../utils/receipt.js';
import { getSettings } from '../utils/settingsCache.js';
import { redeemPoints } from '../utils/loyalty.js';
import { logger } from '../utils/logger.js';
import { shippingFor, bundleDiscount, orderTotals } from '../utils/pricing.js';
import { resolveCoupon } from '../utils/coupons.js';
import { creditAndPoints, hasLess, paidWith, whatCameOff } from '../utils/creditAndPoints.js';
import { deliveryDetails } from '../utils/deliveryDetails.js';
import { sameMailbox } from '../utils/emailAddress.js';
import { addOrderItem } from '../utils/orderItems.js';
import { openOrder, rememberOrder } from '../utils/orderAccess.js';
import { attemptId, newAttempt, placedBefore } from '../utils/orderAttempt.js';
import { markPaid, notifyPaidInBackground } from '../utils/payments.js';
import { attemptLimiter, lookupLimiter } from '../utils/rateLimiter.js';
import { orderToReplace, replaceOrder, unpaidOrder } from '../utils/replaceOrder.js';
import { byStockOrder } from '../utils/stockOrder.js';

const featureDisabled = () => Object.assign(new Error('This feature is currently disabled'), { status: 503 });

const router = express.Router();
router.use(releaseOverdueOrders);

// POST /api/orders/preview  — validate coupon without creating an order.
// `replaces` is as below.
router.post('/preview', optionalAuth, asyncHandler(async (req, res) => {
  const { coupon_code, subtotal: rawSubtotal, shipping_method, region } = req.body;
  if (!coupon_code || rawSubtotal == null) throw badRequest('coupon_code and subtotal required');
  const subtotal = Number(rawSubtotal);
  const shipping = shippingFor({ subtotal, method: shipping_method, region, settings: await getSettings() });
  const result = await resolveCoupon(
    { query: (sql, p) => query(sql, p) },
    coupon_code,
    { subtotal, shipping, userId: req.user?.id ?? null, email: req.user?.email ?? null, replaced: await unpaidOrder(req) }
  );
  res.json({
    valid: true,
    discount: result.discount,
    type: result.type,
    label: result.label,
    new_shipping: result.type === 'free_shipping' ? 0 : shipping,
  });
}));

// POST /api/orders/attempts  — for an order that's about to be placed, so that
// pressing the button twice can't make two (utils/orderAttempt.js).
router.post('/attempts', attemptLimiter, asyncHandler(async (_req, res) => {
  res.status(201).json({ attempt_token: await newAttempt() });
}));

// Answers with the order that was placed with this `attempt_token`, if there is one.
const answerWithPlaced = asyncHandler(async (req, res, next) => {
  const order = await placedBefore({ query }, attemptId(req.body.attempt_token), req.user);
  if (!order) return next();
  rememberOrder(req, res, order);
  res.json(order);
});

// POST /api/orders/attempts/result  — that order, or null, for a page that never
// had the answer and was loaded again.
router.post('/attempts/result', optionalAuth, answerWithPlaced, (_req, res) => res.json(null));

// POST /api/orders  — create a pending order from current cart. `replaces` is
// the id of the customer's last order if it wasn't paid: this one takes its
// place (utils/replaceOrder.js). If this order is there already, that's found
// out before anything that could refuse it: the bag may be empty by now.
router.post(
  '/',
  optionalAuth,
  ...rejectViewAsWrites,
  answerWithPlaced,
  asyncHandler(async (req, res) => {
    const { coupon_code, shipping_method, payment_method: rawPM, apply_store_credit_ghs, apply_loyalty_points } = req.body;
    const payment_method = rawPM ?? 'paystack';
    if (!['paystack', 'cod'].includes(payment_method)) throw badRequest('Invalid payment_method');
    const { email, address: shipping_address } = deliveryDetails(req.body, req.user);

    // Resolve cart — prefer authed user's cart, fall back to session header
    let cart;
    if (req.user) {
      const r = await query('SELECT * FROM carts WHERE user_id = $1 ORDER BY id DESC LIMIT 1', [req.user.id]);
      cart = r.rows[0];
    } else {
      const sid = req.get('X-Session-Id');
      if (sid) {
        const r = await query('SELECT * FROM carts WHERE session_id = $1 ORDER BY id DESC LIMIT 1', [sid]);
        cart = r.rows[0];
      }
    }
    if (!cart) throw badRequest('Cart is empty');
    const cart_id = cart.id;

    const replaced = await orderToReplace(req);
    const orderNumber = generateOrderNumber();
    const attempt = attemptId(req.body.attempt_token);

    const order = await tx(async (c) => {
      // Again, for two requests at the same moment. The second waits here.
      const placed = await placedBefore(c, attempt, req.user);
      if (placed) return placed;

      const items = await c.query(
        `SELECT ci.quantity, pv.id AS variant_id, pv.size, pv.color, pv.stock,
                p.id AS product_id, p.name, p.images,
                (p.price + COALESCE(pv.price_adjustment,0)) AS price,
                p.is_preorder, p.preorder_ships_at, p.preorder_limit, p.preorder_count
         FROM cart_items ci
         JOIN product_variants pv ON pv.id = ci.variant_id
         JOIN products p ON p.id = pv.product_id
         WHERE ci.cart_id = $1`,
        [cart_id]
      );
      if (!items.rows.length) throw badRequest('Cart is empty');

      // Auto-save this shipping address to the customer's address book, deduped on
      // line1+city+phone so re-using the same address across orders doesn't pile up
      // duplicate rows. A saved one without a phone number or region gets this
      // order's, or checkout would ask for them again every time. Guest checkouts
      // (no req.user) have no address book to write to.
      // This is a side effect of order creation, not part of it — wrapped in its own
      // SAVEPOINT so a failure here (e.g. the addresses table missing) can be rolled back
      // in isolation and logged without poisoning the surrounding order transaction. A
      // plain try/catch would NOT be enough: once a statement inside a Postgres transaction
      // errors, every later statement on that same connection fails too ("current
      // transaction is aborted") until a ROLLBACK — a SAVEPOINT is the only way to recover
      // and let order creation continue normally after this fails.
      // It comes before anything that takes stock, so one customer's orders from two tabs
      // can't end up waiting for each other.
      if (req.user) {
        await c.query('SAVEPOINT address_save');
        try {
          const { rowCount: known } = await c.query(
            `UPDATE addresses
                SET phone = $4::text, state = COALESCE(NULLIF(state, ''), $5), updated_at = NOW()
              WHERE id = (SELECT id FROM addresses
                           WHERE user_id = $1 AND lower(trim(line1)) = lower($2) AND lower(trim(city)) = lower($3)
                             AND COALESCE(phone, '') IN ($4::text, '')
                           ORDER BY COALESCE(phone, '') = '', id
                           LIMIT 1)`,
            [req.user.id, shipping_address.line1, shipping_address.city, shipping_address.phone, shipping_address.state]
          );
          if (!known) {
            const { rows: [{ count }] } = await c.query(
              'SELECT COUNT(*)::int AS count FROM addresses WHERE user_id = $1',
              [req.user.id]
            );
            await c.query(
              `INSERT INTO addresses (user_id, label, name, line1, line2, city, state, zip, country, phone, is_default)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
              [req.user.id, shipping_address.label ?? 'Home', shipping_address.name, shipping_address.line1,
               shipping_address.line2 ?? null, shipping_address.city,
               shipping_address.state, shipping_address.zip ?? null,
               shipping_address.country ?? 'Ghana', shipping_address.phone, count === 0]
            );
          }
        } catch (err) {
          await c.query('ROLLBACK TO SAVEPOINT address_save');
          logger.error('Address-book save failed (order still proceeds)', { userId: req.user.id, err: err.message });
        }
      }

      // Before the prices, so what the last order took can go to this one.
      if (replaced) await replaceOrder(c, replaced, { by: orderNumber, items: items.rows });

      const subtotal = items.rows.reduce((s, it) => s + Number(it.price) * it.quantity, 0);
      const cfg = await getSettings(c);
      // Delivery by region (utils/pricing.js); identical to the old flat
      // rule while region pricing is off.
      const shipping = shippingFor({ subtotal, method: shipping_method, region: shipping_address.state, settings: cfg });
      // Bundle saving, applied before coupon/credit/points and recorded on
      // the order so receipts and emails show it as a discount.
      const bundle = bundleDiscount(items.rows, cfg);

      // site_settings.value is jsonb — a stored false round-trips as a native
      // boolean, not the string 'false', so both forms must be checked (see
      // the feature_loyalty check below, and requireFeature() in settingsCache.js).
      if (payment_method === 'cod' && (cfg.feature_cod === 'false' || cfg.feature_cod === false)) {
        throw featureDisabled();
      }
      const hasPreorder = items.rows.some(it => it.is_preorder);
      if (hasPreorder && (cfg.feature_preorders === 'false' || cfg.feature_preorders === false)) {
        throw featureDisabled();
      }

      let discount = 0;
      let couponId = null;
      if (coupon_code) {
        const result = await resolveCoupon(c, coupon_code, {
          subtotal, shipping, userId: req.user?.id ?? null, email,
        });
        discount = result.discount;
        couponId = result.couponId;
      }

      // Store credit and loyalty points are only a signed-in customer's, read
      // fresh here, and an order that counts on more than there is isn't placed:
      // it would cost more than the page said. Tax, credit, points and the total
      // come from orderTotals in utils/pricing.js, the same function the checkout
      // page shows, applied coupon → store credit → points. Both balances change
      // below, once the order row exists.
      const has = await creditAndPoints(c, req.user, cfg);
      if (Number(apply_store_credit_ghs) > has.credit || Number(apply_loyalty_points) > has.points) throw hasLess(req.user, has);
      const totals = orderTotals({
        subtotal, shipping,
        bundleDiscount: bundle.discount,
        couponDiscount: discount,
        taxRatePercent: cfg.tax_rate_percent ?? 12.5,
        creditRequested: apply_store_credit_ghs,
        creditAvailable: has.credit,
        pointsRequested: apply_loyalty_points,
        pointsBalance: has.points,
        minRedeemPoints: cfg.loyalty_min_redeem_points ?? 100,
        redeemRateGhs: cfg.loyalty_redeem_rate_ghs ?? 0.1,
      });
      const { tax, credit: creditApplied, points: pointsRedeemed, total } = totals;

      // Store credit, points or a discount can cover all of it. That order has no
      // payment to wait for and no cash to collect, so it isn't cash on delivery
      // whatever was chosen, and it's paid as soon as it's placed, below.
      const nothingToPay = total === 0;
      const isCOD = payment_method === 'cod' && !nothingToPay;
      const orderStatus = isCOD ? 'awaiting_confirmation' : 'pending';
      const columns = {
        ...(attempt && { id: attempt }), // otherwise the table gives it one
        user_id: req.user?.id ?? null,
        email,
        order_number: orderNumber,
        subtotal,
        shipping_cost: shipping,
        tax,
        total,
        shipping_address,
        payment_method: isCOD ? 'cod' : 'paystack',
        status: orderStatus,
        // The bundle columns are only written when a bundle applied, so an
        // order never depends on them while bundles are unused.
        ...(bundle.discount > 0 && { bundle_discount_ghs: bundle.discount, bundle_note: bundle.note }),
      };
      const names = Object.keys(columns);
      const o = await c.query(
        `INSERT INTO orders (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
        Object.values(columns)
      );
      const orderId = o.rows[0].id;

      for (const it of items.rows.sort(byStockOrder)) await addOrderItem(c, orderId, it);

      if (isCOD) {
        await c.query(
          'INSERT INTO order_status_history (order_id, status, note) VALUES ($1,$2,$3)',
          [orderId, 'awaiting_confirmation', "Cash on delivery. We'll call or WhatsApp you to confirm."]
        );
      }

      if (couponId) {
        await c.query(
          'INSERT INTO order_coupons (order_id, coupon_id, discount_amount) VALUES ($1,$2,$3)',
          [orderId, couponId, discount]
        );
        // Counted in one conditional update, so two orders can't both take
        // a coupon's last use. (A limit of 0 means no limit, as above.)
        const counted = await c.query(
          `UPDATE coupons SET used_count = used_count + 1
            WHERE id = $1 AND (usage_limit IS NULL OR usage_limit = 0 OR used_count < usage_limit)
            RETURNING id`,
          [couponId]
        );
        if (!counted.rows.length) throw badRequest('Coupon usage limit reached');
      }

      // Deduct store credit atomically with the order, and only if it's still
      // there: another order of theirs can have spent it since we looked.
      if (creditApplied > 0) {
        const { rowCount: spent } = await c.query(
          'UPDATE users SET store_credit_ghs = store_credit_ghs - $1 WHERE id = $2 AND store_credit_ghs >= $1',
          [creditApplied, req.user.id]
        );
        if (!spent) throw hasLess(req.user, await creditAndPoints(c, req.user, cfg));
        await c.query(
          `INSERT INTO store_credit_ledger (user_id, amount_ghs, reason, related_id)
           VALUES ($1, $2, 'spent_on_order', $3)`,
          [req.user.id, -creditApplied, orderId]
        );
      }

      // Deduct loyalty points atomically with the order. Re-validates against the freshest
      // locked balance — if it changed since the calculation above (e.g. a race with a second
      // simultaneous checkout tab), this throws and the whole order transaction rolls back.
      if (pointsRedeemed > 0) {
        await redeemPoints(c, req.user.id, pointsRedeemed, orderId);
      }

      // Clear the cart so users don't reorder by accident — but only for COD,
      // where order creation IS the commitment, and with nothing to pay. A
      // Paystack order's things stay in the cart until it's paid (confirmPayment
      // in utils/payments.js), so a customer who comes back from the payment page
      // still has them.
      if (isCOD || nothingToPay) {
        await c.query('DELETE FROM cart_items WHERE cart_id = $1', [cart_id]);
      }

      if (!nothingToPay) return o.rows[0];
      return markPaid(c, o.rows[0], { note: paidWith({ credit: creditApplied, points: pointsRedeemed }) });
    });

    if (order.payment_status === 'paid' && !order.already_placed) notifyPaidInBackground(order);
    rememberOrder(req, res, order);
    const response = order.payment_method === 'cod'
      ? { ...order, awaiting_confirmation: true }
      : order;
    res.status(order.already_placed ? 200 : 201).json(response);
  })
);

// POST /api/orders/track: order status without an account.
// Needs the order number AND the email or phone used on the order, and is
// rate-limited, so knowing (or guessing) an order number alone reveals
// nothing. Returns status, timeline and items; never the address or payment.
const lastDigits = (v) => String(v || '').replace(/\D/g, '').slice(-9);
router.post('/track', lookupLimiter, asyncHandler(async (req, res) => {
  const number = String(req.body?.order_number ?? '').trim().toUpperCase();
  const contact = String(req.body?.contact ?? '').trim().toLowerCase();
  if (!number || !contact) throw badRequest('Enter your order number and the email or phone you ordered with.');
  const notFoundMsg = "We couldn't find an order with those details. Check the order number and the email or phone you used.";

  const { rows: [o] } = await query(
    `SELECT o.id, o.order_number, o.status, o.created_at, o.email, o.shipping_address,
            o.tracking_number, o.tracking_url, o.payment_method, u.email AS user_email
       FROM orders o LEFT JOIN users u ON u.id = o.user_id
      WHERE UPPER(o.order_number) = $1`,
    [number],
  );
  const addr = typeof o?.shipping_address === 'string' ? JSON.parse(o.shipping_address) : o?.shipping_address;
  const matches = o && (contact.includes('@')
    ? [o.email, o.user_email].some((e) => e && sameMailbox(e, contact))
    : lastDigits(contact).length === 9 && lastDigits(addr?.phone) === lastDigits(contact));
  if (!matches) return res.status(404).json({ error: notFoundMsg });

  const [{ rows: items }, { rows: history }] = await Promise.all([
    query(`SELECT product_name, product_image, quantity, variant_description FROM order_items WHERE order_id = $1 ORDER BY id`, [o.id]),
    query(`SELECT status, created_at FROM order_status_history WHERE order_id = $1 ORDER BY created_at, id`, [o.id]),
  ]);
  res.json({
    order_number: o.order_number,
    status: o.status,
    placed_at: o.created_at,
    city: addr?.city || null,
    region: addr?.state || null,
    payment_method: o.payment_method,
    tracking_number: o.tracking_number || null,
    tracking_url: o.tracking_url || null,
    items,
    history,
  });
}));

// GET /api/orders/user/me
router.get('/user/me', requireAuth, viewAsMiddleware, asyncHandler(async (req, res) => {
  const userId = req.viewAs?.user_id ?? req.user.id;
  const { rows } = await query(
    // eligible_for_return mirrors utils/returns.js's canReturnOrder — computed here so the
    // Orders list can show/hide the Return button without a nonexistent orders.updated_at
    // column (there is none; delivery time only exists in order_status_history).
    `SELECT o.*,
            (
              o.payment_status = 'paid' AND o.status = 'delivered' AND
              COALESCE(
                (SELECT osh.created_at FROM order_status_history osh
                  WHERE osh.order_id = o.id AND osh.status = 'delivered'
                  ORDER BY osh.created_at DESC LIMIT 1),
                o.created_at
              ) >= NOW() - INTERVAL '30 days'
            ) AS eligible_for_return
       FROM orders o
      WHERE o.user_id = $1
      ORDER BY o.created_at DESC`,
    [userId]
  );
  for (const order of rows) delete order.admin_notes; // the store's own notes
  res.json(rows);
}));

// GET /api/orders/:id/receipt.pdf — must appear before /:id to avoid route shadowing
router.get('/:id/receipt.pdf', optionalAuth, asyncHandler(async (req, res) => {
  const order = await openOrder(req, req.params.id);

  // Eligibility — only paid or COD-delivered orders
  const isCOD   = order.payment_method === 'cod';
  const isPaid  = order.payment_status === 'paid';
  const codDone = isCOD && (order.status === 'delivered' || isPaid);
  if (!isPaid && !codDone) {
    throw badRequest('Receipt is only available for paid orders');
  }

  const { rows: items } = await query(
    'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id',
    [order.id]
  );
  const cameOff = await whatCameOff({ query }, order);

  let user = null;
  if (order.user_id) {
    const { rows: [u] } = await query(
      'SELECT name, email FROM users WHERE id = $1',
      [order.user_id]
    );
    user = u ?? null;
  }

  const buffer = await generateReceiptPDF(order, items, user, { cameOff });

  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="urbanpulse-receipt-${order.order_number}.pdf"`,
    'Content-Length': buffer.length,
  });
  res.send(buffer);
}));

// GET /api/orders/:id/history
router.get('/:id/history', optionalAuth, asyncHandler(async (req, res) => {
  const order = await openOrder(req, req.params.id);
  const { rows } = await query(
    'SELECT id, status, note, created_at FROM order_status_history WHERE order_id = $1 ORDER BY created_at ASC',
    [order.id]
  );
  res.json(rows);
}));

// GET /api/orders/:id
router.get('/:id', optionalAuth, asyncHandler(async (req, res) => {
  const order = await openOrder(req, req.params.id);
  delete order.admin_notes; // the store's own notes, not the customer's
  // Joined through product_variants since order_items only stores variant_id — needed so the
  // customer-facing "write a review" action on a delivered order (Account.jsx) knows which
  // product/slug each line item is for and whether this user has already reviewed it.
  const items = await query(
    `SELECT oi.*, p.id AS product_id, p.slug AS product_slug,
            EXISTS(
              SELECT 1 FROM reviews r WHERE r.user_id = $2 AND r.product_id = p.id
            ) AS already_reviewed
       FROM order_items oi
       LEFT JOIN product_variants pv ON pv.id = oi.variant_id
       LEFT JOIN products p ON p.id = pv.product_id
      WHERE oi.order_id = $1`,
    [order.id, req.user?.id ?? null]
  );

  // No column on `orders` stores this — points are earned at payment confirmation (not order
  // creation), so both fields are 0 for an order that hasn't been paid yet, which is expected.
  const { rows: loyaltyRows } = await query(
    `SELECT delta, reason FROM loyalty_ledger
     WHERE related_id = $1 AND reason IN ('earned_purchase', 'redeemed_credit')`,
    [order.id]
  );
  const points_earned = loyaltyRows.find((r) => r.reason === 'earned_purchase')?.delta ?? 0;
  const points_redeemed = -(loyaltyRows.find((r) => r.reason === 'redeemed_credit')?.delta ?? 0);
  // Cedi-equivalent values are computed from the *current* redeem rate for display purposes only
  // (the ledger stores point deltas, not a frozen cedi value) — fine since this rate rarely changes.
  const cfg = await getSettings();
  const redeemRate = Number(cfg.loyalty_redeem_rate_ghs ?? 0.1);

  // Nor this. The checkout counts it as the customer's again while an order isn't paid.
  const { rows: [credit] } = await query(
    `SELECT COALESCE(-SUM(amount_ghs), 0)::float AS used FROM store_credit_ledger
      WHERE related_id = $1 AND reason IN ('spent_on_order', 'order_cancelled')`,
    [order.id]
  );

  res.json({
    ...order,
    items: items.rows,
    store_credit_used_ghs: credit.used,
    loyalty: {
      points_earned,
      points_redeemed,
      points_earned_ghs: +(points_earned * redeemRate).toFixed(2),
      points_redeemed_ghs: +(points_redeemed * redeemRate).toFixed(2),
    },
  });
}));

export default router;
