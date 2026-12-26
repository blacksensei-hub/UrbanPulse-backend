import { randomInt } from 'node:crypto';

export const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

// An amount in cedis, to the pesewa: adding amounts up can leave them a hair off.
export const toPesewa = (v) => +Number(v).toFixed(2);

export const notFound = (msg = 'Not found') => new HttpError(404, msg);
export const badRequest = (msg, details) => new HttpError(400, msg, details);
export const unauthorized = (msg = 'Unauthorized') => new HttpError(401, msg);
export const forbidden = (msg = 'Forbidden') => new HttpError(403, msg);

// The date and five random letters or digits. Also the payment's reference on
// Paystack, so the random part comes from the secure source.
export function generateOrderNumber() {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = randomInt(36 ** 5).toString(36).padStart(5, '0').toUpperCase();
  return `UP-${date}-${rand}`;
}

// Called after a returns row is inserted — returnId is the auto-increment PK, guaranteeing uniqueness
export function buildRMANumber(returnId) {
  const year = new Date().getFullYear();
  return `RMA-${year}-${String(returnId).padStart(5, '0')}`;
}
