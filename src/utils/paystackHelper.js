import crypto from 'crypto';
import { HttpError } from './helpers.js';

const PAYSTACK_API = 'https://api.paystack.co';

function secret() {
  if (!process.env.PAYSTACK_SECRET_KEY) throw new Error('PAYSTACK_SECRET_KEY missing');
  return process.env.PAYSTACK_SECRET_KEY;
}

/**
 * Initialize a Paystack transaction.
 * Amount must be in pesewas (1 GHS = 100 pesewas).
 * Docs: https://paystack.com/docs/api/transaction/#initialize
 */
export async function initializeTransaction({
  email, amount, reference, callback_url, metadata,
  channels = ['mobile_money', 'card', 'bank'],
}) {
  const res = await fetch(`${PAYSTACK_API}/transaction/initialize`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      email,
      amount: Math.round(Number(amount) * 100), // GHS → pesewas
      currency: 'GHS',
      reference,
      callback_url,
      metadata,
      channels,
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.status) {
    throw new Error(data?.message || `Paystack init failed (${res.status})`);
  }
  return data.data; // { authorization_url, access_code, reference }
}

/**
 * Verify a transaction by reference (fallback when webhook hasn't fired yet).
 * With `timeoutMs`, gives up on Paystack after that long.
 * Docs: https://paystack.com/docs/api/transaction/#verify
 */
export async function verifyTransaction(reference, { timeoutMs } = {}) {
  const res = await fetch(`${PAYSTACK_API}/transaction/verify/${encodeURIComponent(reference)}`, {
    headers: { Authorization: `Bearer ${secret()}` },
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  const data = await res.json();
  if (!res.ok || !data.status) {
    throw new Error(data?.message || `Paystack verify failed (${res.status})`);
  }
  return data.data;
}

/**
 * Verify the Paystack webhook signature.
 * Paystack sends an HMAC-SHA512 of the raw request body in the `x-paystack-signature` header.
 */
export function verifyWebhookSignature(rawBody, signature) {
  if (!signature) return false;
  const hash = crypto
    .createHmac('sha512', secret())
    .update(rawBody)
    .digest('hex');
  // Use timingSafeEqual to avoid timing attacks
  const a = Buffer.from(hash, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Refund part or all of a Paystack transaction. If Paystack refuses, it throws
 * an HttpError with its reason. Any other error means there's no telling
 * whether it took the refund: it didn't answer within `timeoutMs`, or not
 * sensibly. `note` is ours, to find the refund by afterwards (findRefunds).
 * Docs: https://paystack.com/docs/api/refund/#create
 */
export async function refundTransaction({ reference, amount, note, timeoutMs }) {
  const res = await fetch(`${PAYSTACK_API}/refund`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      transaction: reference,
      amount: Math.round(Number(amount) * 100), // GHS → pesewas
      merchant_note: note,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json();
  if (res.status >= 500) throw new Error(data?.message || `Paystack refund failed (${res.status})`);
  // Paystack's reason ("Refund declined: insufficient balance") is for the
  // admin who asked, so it goes back as a 502 rather than a hidden crash.
  if (!res.ok || !data.status) {
    throw new HttpError(502, data?.message || `Paystack refund failed (${res.status})`);
  }
  return data.data;
}

const REFUNDS_PER_PAGE = 100;

/**
 * The refunds made with `note` since `from`, as Paystack has them now. Gives up
 * after `timeoutMs`, however many pages there are.
 * Docs: https://paystack.com/docs/api/refund/#list
 */
export async function findRefunds(note, { from, timeoutMs }) {
  const signal = AbortSignal.timeout(timeoutMs);
  const found = [];
  for (let page = 1; ; page += 1) {
    const params = new URLSearchParams({ perPage: REFUNDS_PER_PAGE, page, from: from.toISOString() });
    const res = await fetch(`${PAYSTACK_API}/refund?${params}`, { headers: { Authorization: `Bearer ${secret()}` }, signal });
    const data = await res.json();
    if (!res.ok || !data.status) {
      throw new Error(data?.message || `Paystack refund list failed (${res.status})`);
    }
    found.push(...data.data.filter((refund) => refund.merchant_note === note));
    if (data.data.length < REFUNDS_PER_PAGE) return found;
  }
}
