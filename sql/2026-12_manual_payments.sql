-- Lets an order record that it was paid in cash or by mobile money outside
-- Paystack: the two extra choices in the admin's New order form.
--
-- Optional. Without it, New order works for Cash on delivery and Paystack, and
-- explains itself when cash or mobile money is chosen. Changes no existing
-- order, and is safe to run more than once.

BEGIN;

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_payment_method_check;
ALTER TABLE orders ADD CONSTRAINT orders_payment_method_check
  CHECK (payment_method IN ('paystack', 'cod', 'manual_cash', 'manual_momo'));

COMMIT;
