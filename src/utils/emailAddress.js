// Email addresses, by one rule: capitals don't matter, and neither do the dots
// in a Gmail address, which Gmail ignores. Nothing else is changed.
//
// New accounts are stored that way. Older ones can be written differently, so
// accounts are looked up here and not with "WHERE email =":
// - Google sign-in and the admin's New order kept capitals and dots.
// - Sign-up cut some addresses short: ama+shop@ became ama@ at Gmail, Outlook
//   and iCloud, and ama-shop@yahoo.com became ama@yahoo.com.

import validator from 'validator';

export const { isEmail } = validator;

/** An address the way an account stores it. */
export function storedAddress(email) {
  const parts = email.toLowerCase().split('@');
  const domain = parts.pop();
  const name = parts.join('@');
  return `${domain === 'gmail.com' ? name.replaceAll('.', '') : name}@${domain}`;
}

/**
 * An address cut short the way sign-up used to do it. That comes out the same
 * for every spelling of it. +shop@gmail.com has no short form, so it stays.
 */
export const cutShort = (email, options) => validator.normalizeEmail(String(email), options) || String(email).toLowerCase();

// Cut short, except at Yahoo, where ama@ isn't sure to be the same mailbox.
const mailbox = (email) => cutShort(email, { yahoo_remove_subaddress: false });

/** Whether two addresses surely lead to the same mailbox. */
export const sameMailbox = (one, other) => mailbox(one) === mailbox(other);

/**
 * SQL for the rows whose `column` could be the same address as `param`, which
 * takes startOf(address). It lets others through: sameMailbox has the last word.
 */
export const startsLike = (column, param) => `starts_with(replace(lower(${column}), '.', ''), ${param})`;
export const startOf = (email) => cutShort(email).split('@')[0].replaceAll('.', '');

// How an account's address can match the one that was typed, the closest first.
const MATCHES = [
  (stored, typed) => stored === typed,
  (stored, typed) => stored.toLowerCase() === typed.toLowerCase(),
  (stored, typed) => storedAddress(stored) === storedAddress(typed),
  sameMailbox,
  (stored, typed) => stored === cutShort(typed), // sign-up may have cut it short
];

/**
 * Every account that could be this person's, as { id, email }, the closest
 * spelling first. That's enough where a password settles whose it is, and to
 * keep one mailbox from opening a second account. `db` is the pool, or a
 * transaction's client.
 */
export async function possibleAccounts(db, email) {
  const { rows } = await db.query(`SELECT id, email FROM users WHERE ${startsLike('email', '$1')} ORDER BY id`, [startOf(email)]);
  const closeness = (account) => MATCHES.findIndex((matches) => matches(account.email, email));
  return rows.filter((account) => closeness(account) >= 0).sort((one, other) => closeness(one) - closeness(other));
}

/** The account of this mailbox, where the address alone has to settle it. */
export async function accountOf(db, email) {
  return (await possibleAccounts(db, email)).find((account) => sameMailbox(account.email, email));
}
