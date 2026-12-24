import express from 'express';
import { body, validationResult } from 'express-validator';
import { query } from '../db/index.js';
import { asyncHandler, badRequest } from '../utils/helpers.js';
import { optionalAuth } from '../middleware/auth.js';
import { verifyTransaction } from '../utils/paystackHelper.js';
import { requireFeature } from '../utils/settingsCache.js';
import { confirmPayment, orderJustPaid, startPayment } from '../utils/payments.js';
import { openOrder, rememberOrder } from '../utils/orderAccess.js';

const router = express.Router();

// Resolve the requester's cart id (logged-in user's cart, else the guest cart
// keyed by X-Session-Id) — mirrors cart.js's resolveCart, read-only.
async function resolveCartId(req) {
  if (req.user) {
    const r = await query('SELECT id FROM carts WHERE user_id = $1 ORDER BY id DESC LIMIT 1', [req.user.id]);
    return r.rows[0]?.id ?? null;
  }
  const sid = req.get('X-Session-Id');
  if (!sid) return null;
  const r = await query('SELECT id FROM carts WHERE session_id = $1 ORDER BY id DESC LIMIT 1', [sid]);
  return r.rows[0]?.id ?? null;
}

// POST /api/checkout/session — initialize a Paystack transaction for a pending order
router.post(
  '/session',
  optionalAuth,
  requireFeature('feature_paystack'),
  body('order_id').isInt(),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw badRequest('Validation', errors.array());

    const { order_id, payment_method } = req.body;
    // Only the buyer pays from here, since starting a payment gives the order a
    // new reference. (An admin emails the customer a payment link instead.)
    const order = await openOrder(req, order_id, { buyerOnly: true });
    if (order.payment_method === 'cod') throw badRequest('COD orders do not need a Paystack session');
    if (order.payment_status === 'paid') throw badRequest('Already paid');
    // An order left unpaid for 2 hours is released (jobs/orderExpiry.js), and
    // its stock may already be someone else's.
    if (order.status === 'cancelled') throw badRequest('This order has expired. Please place it again.');

    const CHANNELS = {
      mobile_money: ['mobile_money'],
      card:         ['card', 'bank'],
    };
    const data = await startPayment(order, CHANNELS[payment_method]);

    // The payment journey has genuinely started — NOW it's safe to clear the
    // cart (order creation deliberately no longer does this for Paystack, so a
    // failed init leaves the cart intact for a clean retry). No-op on retries.
    const cartId = await resolveCartId(req);
    if (cartId) await query('DELETE FROM cart_items WHERE cart_id = $1', [cartId]);

    // Frontend expects { url } — keep the field name stable.
    res.json({ url: data.authorization_url, reference: data.reference, access_code: data.access_code });
  })
);

// GET /api/checkout/verify/:reference — for customers who land on the callback
// before the webhook has fired. Asks Paystack, then confirms exactly as the
// webhook would (history, points, email, SMS, referral), so whichever comes
// first does it all and the other does nothing.
router.get('/verify/:reference', asyncHandler(async (req, res) => {
  const { reference } = req.params;
  const data = await verifyTransaction(reference);
  if (data?.status === 'success') {
    await confirmPayment(reference, data);
    // The thank-you page opens in whichever browser Paystack sends the customer
    // back to. That may not be the one they ordered in, and an order an admin
    // placed for them wasn't ordered in a browser of theirs at all.
    const order = await orderJustPaid(reference, data);
    if (order) rememberOrder(req, res, order);
  }
  res.json({ status: data?.status, reference: data?.reference });
}));

export default router;
