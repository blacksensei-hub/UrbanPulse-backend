// What an order has to say before it can be delivered: who it's for, where it
// goes and how to reach them. The checkout page asks for the same things first
// (src/utils/checkoutDetails.js in the front end); this has the last word.

import { isEmail } from './emailAddress.js';
import { badRequest } from './helpers.js';

const text = (value) => (typeof value === 'string' ? value.trim() : '');

// A Ghana number has 9 digits after the 0 or +233.
const tooShort = (phone) => phone.replace(/\D/g, '').length < 9;

/**
 * The email and address of a new order, without stray spaces around them. A
 * signed-in customer who gives no email gets their account's.
 *
 * Anything missing is refused, in the words of the first problem. `details` has
 * them all, as { path, msg }, for a page that points at each field.
 */
export function deliveryDetails({ email, shipping_address }, user) {
  const to = text(email) || user?.email || '';
  const address = { ...shipping_address };
  for (const part of ['name', 'line1', 'city', 'state', 'phone']) address[part] = text(address[part]);

  const problems = [];
  const refuse = (path, msg) => problems.push({ path, msg });
  if (!to) refuse('email', 'Enter your email address.');
  else if (!isEmail(to)) refuse('email', "That email address doesn't look right.");
  if (!address.name) refuse('name', 'Enter your name.');
  if (!address.line1) refuse('line1', 'Enter your address. A landmark nearby helps too.');
  if (!address.city) refuse('city', 'Enter your town or city.');
  if (!address.state) refuse('state', 'Choose your region.');
  if (!address.phone) refuse('phone', 'Enter a phone number, so we can reach you about the delivery.');
  else if (tooShort(address.phone)) refuse('phone', 'That phone number looks too short.');

  if (problems.length) throw badRequest(problems[0].msg, problems);
  return { email: to, address };
}
