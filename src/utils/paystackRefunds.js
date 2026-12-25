// Refunds through Paystack, of every kind: a payment for a cancelled order goes
// back by itself (payments.js), and an admin can refund a whole order, part of
// one, or a return (routes/admin.js).
//
// Each refund is one row in order_edits, the history admins see on an order.
// It's written down before Paystack is asked, and its `field` says how far it
// got:
//
//   refunding      It's being sent. If it still is ten minutes later, the server
//                  stopped halfway, and jobs/stuckRefunds.js takes it up again.
//   refund_failed  The money hasn't gone back, as far as the store can tell:
//                  Paystack refused, didn't answer, or couldn't do it after all.
//                  The store is emailed, and it waits in "Payments to refund" on
//                  the admin's Today page, to be retried or refunded by hand.
//   the rest       It was sent (SENT_AS).
//
// The same refund never goes out twice. Paystack keeps a note of ours with it,
// so when there's no telling what became of a refund, and before every retry,
// Paystack is asked for the one with that note.
//
// Failures stay out of the order's status history: customers see that, and
// Paystack's reason can be about the store's own account.

import { randomBytes } from 'node:crypto';
import { query, tx } from '../db/index.js';
import { emailInBackground, emailTemplates, sendEmail } from './email.js';
import { badRequest, HttpError, notFound } from './helpers.js';
import { logger } from './logger.js';
import { clawbackPointsForOrder } from './loyalty.js';
import { findRefunds, refundTransaction } from './paystackHelper.js';
import { giveOrderBack, lastCancelNote, lockOrder, REFUND_WAITS, REPLACED_NOTE, restockReturn } from './refunds.js';

// The kinds of refund, and what each is called once it's sent. 'late' is a
// payment for an order that was cancelled. It and 'whole' are all of a payment,
// so the order's payment_status follows them.
const SENT_AS = { late: 'refund', whole: 'refund', part: 'manual_refund', return: 'return_refund' };
const isWholePayment = ({ kind }) => kind === 'late' || kind === 'whole';

// A retry looks, sends, and looks again if there's no answer: 16 seconds at
// most, and the admin's page waits for it.
const SEND_TIMEOUT_MS = 8000;
const LOOK_TIMEOUT_MS = 4000;
const DAY_MS = 24 * 60 * 60 * 1000;

// How long a refund can take to send, with plenty to spare.
export const STUCK_AFTER_MINUTES = 10;

// Why a payment for a cancelled order went back, for admins.
export const LATE_REASON = 'Paid after the order was cancelled (automatic refund)';

// What can come of a refund. `error` says why it has to wait, and is shown after
// "Paystack: ".
const SENT = { sent: true };
const NO_ANSWER = { error: "No answer, so this refund may or may not have gone through. A retry checks first and won't send it twice." };
const NEEDS_DETAILS = { error: "The customer's account details are needed to finish this refund. Add them in your Paystack dashboard, under Refunds." };
const FELL_THROUGH = { error: "The refund didn't go through, and the money is back in your Paystack balance." };

// Money on its way counts as sent. If it doesn't arrive, Paystack says so later
// (refundNotice).
const outcomeOf = (status) => ({ failed: FELL_THROUGH, 'needs-attention': NEEDS_DETAILS })[status] ?? SENT;

// ── Writing it down ──

/**
 * Writes down a refund that's about to be sent. The caller has the order
 * locked, and calls sendRefund once this is committed. `details` are kept with
 * the refund.
 */
export async function claimRefund(client, order, { kind, amount, reason, adminId = null, reference = order.paystack_reference, ...details }) {
  const refund = { kind, amount, reference, ...details, ...newNote(order) };
  const { rows: [row] } = await client.query(
    `INSERT INTO order_edits (order_id, field, before_value, after_value, reason, admin_id)
     VALUES ($1, 'refunding', '{}', $2, $3, $4) RETURNING *`,
    [order.id, refund, reason, adminId]
  );
  await setPayment(client, row, 'refunding');
  return row;
}

// How the refund is found among Paystack's, and from when on to look for it.
const newNote = (order) => ({
  note: `${order.order_number} refund ${randomBytes(4).toString('hex')}`,
  since: new Date().toISOString(),
});

async function setPayment(client, refund, status) {
  if (!isWholePayment(refund.after_value)) return;
  await client.query('UPDATE orders SET payment_status = $1 WHERE id = $2', [status, refund.order_id]);
}

// What a refund's row says about it. Before December 2026 it said less, and was
// only written once the refund was sent and all the rest was done, or when it
// had failed.
function detailsOf({ field, after_value: value }, order) {
  if (value.kind) return value;
  const kind = field === 'manual_refund' ? 'part' : order.status === 'cancelled' ? 'late' : 'whole';
  return { reference: order.paystack_reference, ...value, kind, restDone: true, customerTold: field !== 'refund_failed' };
}

// The refund of an order that waits to go through, the last one unless
// `refundId` says which. Locks the order.
async function waitingRefund(client, orderId, refundId = null) {
  const order = await lockOrder(client, orderId);
  if (!order) throw notFound("We couldn't find that order.");
  const { rows: [refund] } = await client.query(
    `SELECT e.*, e.created_at > LOCALTIMESTAMP - INTERVAL '1 minute' AS just_tried
       FROM order_edits e JOIN orders o ON o.id = e.order_id
      WHERE o.id = $1 AND ($2::int IS NULL OR e.id = $2) AND ${REFUND_WAITS}
      ORDER BY e.id DESC LIMIT 1`,
    [order.id, refundId]
  );
  if (!refund) throw badRequest('This order has no failed refund');
  return { order, refund };
}

// Writes down that it's about to be sent again.
async function claimAgain(client, { order, refund }) {
  const { rows: [row] } = await client.query(
    `UPDATE order_edits SET field = 'refunding', after_value = $2, created_at = LOCALTIMESTAMP WHERE id = $1 RETURNING *`,
    [refund.id, { ...newNote(order), ...detailsOf(refund, order) }]
  );
  await setPayment(client, row, 'refunding');
  return row;
}

// Paystack can still be working on a refund it gave no answer about, and until
// that's done, looking for it finds nothing.
const isTooSoon = ({ refund }) => refund.just_tried && refund.after_value.error === NO_ANSWER.error;

/** Claims the refund that waits on a cancelled order, to send it after all, unless it's too soon for that. */
export async function claimWaitingRefund(client, orderId) {
  const waiting = await waitingRefund(client, orderId);
  return isTooSoon(waiting) ? null : claimAgain(client, waiting);
}

// ── Sending it ──

/**
 * Sends a refund that was written down, and records what came of it: whether
 * it's `sent`, or else the `error` it waits with. `again` says it may have been
 * sent before. `undo` is for a refund an admin has just asked for: if Paystack
 * refuses it, nothing has changed, and they get the reason.
 */
export async function sendRefund(refund, { again = false, adminId = null, undo } = {}) {
  const outcome = await send(refund.after_value, again);
  if (outcome.refused && undo) {
    const undone = await tx(async (c) => {
      await lockOrder(c, refund.order_id);
      const { rowCount } = await c.query("DELETE FROM order_edits WHERE id = $1 AND field = 'refunding'", [refund.id]);
      if (rowCount) await undo(c);
      return rowCount > 0;
    });
    if (undone) throw new HttpError(502, outcome.error);
  }

  const { row, news } = await tx(async (c) => {
    const order = await lockOrder(c, refund.order_id);
    const { rows: [now] } = await c.query('SELECT * FROM order_edits WHERE id = $1', [refund.id]);
    // Paystack's notice can be faster than its answer: then that stands.
    return now.field === 'refunding' ? settle(c, order, now, outcome, { adminId }) : { row: now };
  });
  await tell(news, adminId);
  return { sent: row.field !== 'refund_failed', error: row.after_value.error, amount: row.after_value.amount };
}

// Sends it, unless Paystack has it already.
async function send(refund, again) {
  const known = again && await lookUp(refund);
  if (known) return known;
  const { reference, amount, note } = refund;
  try {
    const { status } = await refundTransaction({ reference, amount, note, timeoutMs: SEND_TIMEOUT_MS });
    return outcomeOf(status);
  } catch (err) {
    if (!(err instanceof HttpError)) { // no answer, but Paystack may have it
      logger.warn('Paystack did not answer a refund', { reference, note, err: err.message });
      return await lookUp(refund) ?? NO_ANSWER;
    }
    // It has all gone back already, say from Paystack's own pages.
    if (isWholePayment(refund) && /fully reversed/i.test(err.message)) return SENT;
    return { error: err.message, refused: true };
  }
}

// What became of a refund at Paystack: SENT, NEEDS_DETAILS, or NO_ANSWER when
// Paystack can't be asked. Undefined means it has to be sent: Paystack never got
// it, or gave up on it.
async function lookUp({ note, since }) {
  if (!note) return undefined;
  try {
    const found = await findRefunds(note, { from: new Date(Date.parse(since) - DAY_MS), timeoutMs: LOOK_TIMEOUT_MS });
    const outcomes = found.map(({ status }) => outcomeOf(status));
    return [SENT, NEEDS_DETAILS].find((outcome) => outcomes.includes(outcome));
  } catch (err) {
    logger.warn("Paystack couldn't say what became of a refund", { note, err: err.message });
    return NO_ANSWER;
  }
}

// ── What came of it ──

// Records it, with the order locked, along with everything else a refund does.
// Returns the refund's row and the news to tell once this is committed.
async function settle(client, order, refund, outcome, { adminId = null, byHand = false } = {}) {
  const { error: waited, ...details } = detailsOf(refund, order);
  if (!details.restDone) await doTheRest(client, order, refund);
  const tellCustomer = Boolean(outcome.sent) && !details.customerTold;
  if (tellCustomer && isWholePayment(details)) {
    let note = 'Refunded through Paystack';
    if (byHand) note = 'Refunded directly by the store';
    else if (details.kind === 'late') note = 'Paid after the order was cancelled; refunded through Paystack';
    await client.query('INSERT INTO order_status_history (order_id, status, note) VALUES ($1, $2, $3)', [order.id, 'refunded', note]);
  }

  const { rows: [row] } = await client.query(
    `UPDATE order_edits SET field = $2, before_value = $3, after_value = $4, reason = $5, admin_id = $6, created_at = LOCALTIMESTAMP
      WHERE id = $1 RETURNING *`,
    [
      refund.id,
      outcome.sent ? SENT_AS[details.kind] : 'refund_failed',
      outcome.sent ? { amount: 0 } : {},
      {
        ...details, restDone: true,
        ...(outcome.sent ? { customerTold: true } : { error: outcome.error }),
        ...(byHand && { method: 'by_hand' }),
      },
      byHand ? `${refund.reason} (refunded by hand)` : refund.reason,
      byHand ? adminId : refund.admin_id ?? adminId,
    ]
  );
  await setPayment(client, row, outcome.sent ? 'refunded' : 'refund_failed');

  const context = { orderId: order.id, refundId: refund.id, kind: details.kind, amount: details.amount, reference: details.reference };
  if (!outcome.sent) logger.error("A refund hasn't gone through", { ...context, err: outcome.error });
  else if (details.kind === 'late') logger.warn('Refunded a payment for a cancelled order', context);
  return { row, news: { order, refund: row, toCustomer: tellCustomer && !byHand, toStore: !outcome.sent && !waited } };
}

// What a refund changes besides the money, once: the stock, credit and points
// that go back with it, and the points the order earned. For a cancelled order
// the cancellation did all that.
async function doTheRest(client, order, { after_value: { kind, return_id: returnId, restock }, admin_id: adminId }) {
  if (kind === 'late') return;
  if (kind === 'whole') await giveOrderBack(client, order, adminId);
  if (kind === 'return' && restock) await restockReturn(client, returnId, adminId);
  await clawbackPointsForOrder(client, order.id);
}

// ── Telling people ──

// The customer hears of a refund when it's sent, and the store when one starts
// to wait, not each time a retry fails. An admin's answer doesn't wait for the
// email; anything else does, as the server may stop once it has answered.
async function tell(news, adminId) {
  if (!news) return;
  const { order, refund, toCustomer, toStore } = news;
  const send = async (message, failure) => {
    if (!message?.to) return;
    if (adminId) emailInBackground(message, failure, { orderId: order.id });
    else await sendEmail(message).catch((err) => logger.error(failure, { orderId: order.id, err: err.message }));
  };
  if (toCustomer) await send(...await customersEmail(order, refund.after_value));
  if (toStore) {
    const { amount, reference, error } = refund.after_value;
    const message = emailTemplates.refundFailed({ order_number: order.order_number, amount, reference, reason: refund.reason, error });
    await send({ to: process.env.ADMIN_EMAIL || process.env.SMTP_FROM, ...message }, 'Refund-needed staff email failed');
  }
}

// The email, and what to log if it can't be sent.
async function customersEmail(order, { kind, amount, return_id: returnId }) {
  if (kind === 'part') return []; // the admin tells them
  if (kind === 'return') {
    const { rows: [ret] } = await query('SELECT r.*, u.email FROM returns r JOIN users u ON u.id = r.user_id WHERE r.id = $1', [returnId]);
    return [ret && { to: ret.email, ...emailTemplates.returnRefunded(ret, amount) }, 'Return-refunded email failed'];
  }
  const to = order.email || order.shipping_address?.email;
  const why = kind === 'late' ? await whySentBack(order.id).catch(() => '') : ''; // the email can do without it
  return [{ to, ...emailTemplates.refunded({ ...order, total: amount }, why) }, 'Refund email failed'];
}

// Why the payment for a cancelled order went back.
async function whySentBack(orderId) {
  const note = await lastCancelNote({ query }, orderId);
  return note?.startsWith(REPLACED_NOTE)
    ? "You placed a newer order instead of this one, so we've sent this payment back. The newer order is paid for separately."
    : "This payment arrived after the order was cancelled, so we've sent it back.";
}

// ── Refunds that wait ──

/** An admin's retry. Answers as sendRefund does. */
export async function retryRefund(orderId, refundId, adminId) {
  const refund = await tx(async (c) => {
    const waiting = await waitingRefund(c, orderId, refundId);
    if (isTooSoon(waiting)) throw badRequest('Paystack may still be working on this refund. Give it a minute, then try again.');
    return claimAgain(c, waiting);
  });
  return sendRefund(refund, { again: true, adminId });
}

/** The admin gave the customer the money some other way. */
export async function refundedByHand(orderId, refundId, adminId) {
  await tx(async (c) => {
    const { order, refund } = await waitingRefund(c, orderId, refundId);
    await settle(c, order, refund, SENT, { adminId, byHand: true });
  });
}

/**
 * Takes up a refund the server stopped in the middle of, unless another run
 * has. Without `refundId`, it's a payment for a cancelled order from before
 * refunds were written down first.
 */
export async function resumeRefund(orderId, refundId) {
  const refund = await tx(async (c) => {
    const order = await lockOrder(c, orderId);
    if (refundId) {
      const { rows: [stuck] } = await c.query(
        `UPDATE order_edits SET created_at = LOCALTIMESTAMP
          WHERE id = $1 AND field = 'refunding' AND created_at < LOCALTIMESTAMP - make_interval(mins => $2) RETURNING *`,
        [refundId, STUCK_AFTER_MINUTES]
      );
      return stuck;
    }
    const { rows: [taken] } = await c.query("SELECT id FROM order_edits WHERE order_id = $1 AND field = 'refunding'", [order.id]);
    if (taken || order.payment_status !== 'refunding') return null;
    return claimRefund(c, order, { kind: 'late', amount: Number(order.total), reason: LATE_REASON });
  });
  if (refund) await sendRefund(refund, { again: true });
}

/**
 * Paystack's notice that a refund is on its way or done, has failed, or needs
 * the customer's account details. It names the payment and the amount, not the
 * refund, and can come late or twice, so Paystack is asked about each refund it
 * could be.
 */
export async function refundNotice(status, { transaction_reference: reference, amount }) {
  const { rows: refunds } = await query(
    `SELECT e.* FROM order_edits e JOIN orders o ON o.id = e.order_id
      WHERE COALESCE(e.after_value->>'reference', o.paystack_reference) = $1
        AND ROUND((e.after_value->>'amount')::numeric * 100) = $2
        AND COALESCE(e.after_value->>'method', 'paystack') = 'paystack'
        AND (e.field = ANY($3) OR ${REFUND_WAITS})
      ORDER BY e.field = 'refund_failed', e.id DESC`,
    [String(reference), Number(amount), ['refunding', ...Object.values(SENT_AS)]]
  );
  const said = outcomeOf(status);
  for (const refund of refunds) {
    if (said.sent && refund.field !== 'refund_failed') continue; // that's no news
    const known = await lookUp(refund.after_value);
    if (said.sent ? known !== SENT : known === SENT) continue; // about another refund, or out of date
    const { news } = await tx(async (c) => {
      const order = await lockOrder(c, refund.order_id);
      const { rows: [now] } = await c.query('SELECT * FROM order_edits WHERE id = $1', [refund.id]);
      // The answer to sending it may have come in meanwhile, and this is newer.
      // Any other change is somebody dealing with it.
      if (!now || (now.field !== refund.field && refund.field !== 'refunding')) return {};
      return settle(c, order, now, known === NEEDS_DETAILS ? known : said);
    });
    await tell(news);
    return;
  }
  if (!said.sent && !refunds.length) logger.error("Paystack couldn't complete a refund the store has no record of", { reference, amount, status });
}
