// Orders left unpaid for 2 hours are released (jobs/orderExpiry.js) before a
// shopper's request reads stock, so an abandoned order can't keep an item sold
// out while people are shopping, whatever the timer does. It goes in front of
// the routes that show or sell stock.
//
// Each running copy of the API looks at most once every 2 minutes, and a look
// that finds nothing is one small query. Copies don't take turns: that would
// cost a write to the database, more than the look itself, and an order can
// only be released once, because the release locks it and checks it again.
//
// The request waits for the look instead of leaving it running, since Vercel
// can freeze a function once it has answered, and a release frozen halfway
// would keep its rows locked. Requests that arrive meanwhile share the same
// look. Whatever goes wrong with it, shopping carries on.
import { setTimeout as sleep } from 'node:timers/promises';
import { waitUntil } from '@vercel/functions';
import { runOrderExpiryJob, AT_ONCE } from '../jobs/orderExpiry.js';
import { logger } from '../utils/logger.js';

const LOOK_EVERY_MS = 2 * 60_000;
const PAYSTACK_TIMEOUT_MS = 2500;
// A last resort. Paystack and the row locks have shorter limits of their own,
// so this is for a confirmation email or SMS that hangs.
const LONGEST_WAIT_MS = 10_000;

let nextLook = 0;
let looking = null;

async function look() {
  nextLook = Date.now() + LOOK_EVERY_MS;
  try {
    const { checked, expired, confirmed } = await runOrderExpiryJob({ limit: AT_ONCE, paystackTimeoutMs: PAYSTACK_TIMEOUT_MS });
    // More may be waiting, as after a busy drop: the next request carries on.
    if (checked === AT_ONCE && expired + confirmed > 0) lookAgain();
  } catch (err) {
    logger.error('Releasing overdue orders failed', { err: err.message });
  }
}

/** Makes the next request look, however recent the last look was. */
export function lookAgain() {
  nextLook = 0;
}

export async function releaseOverdueOrders(_req, _res, next) {
  if (!looking && Date.now() >= nextLook) {
    const looked = look();
    // Keeps Vercel from pausing a look that outlasts the wait, which may still
    // be sending a customer their confirmation.
    waitUntil(looked);
    looking = Promise.race([looked, sleep(LONGEST_WAIT_MS, null, { ref: false })])
      .finally(() => { looking = null; });
  }
  if (looking) await looking;
  next();
}
