# UrbanPulse API

The backend for [UrbanPulse](https://urbanpulsee.vercel.app), a storefront for a Ghanaian streetwear brand. It handles accounts, products, carts, checkout in cedis through Paystack, orders and returns, the drop list, loyalty and referrals, and the admin that runs the shop.

The storefront lives in [UrbanPulse-frontend](https://github.com/blacksensei-hub/UrbanPulse-frontend). The [case study](https://jeffrey-ankrah.pages.dev/projects/urbanpulse/) explains the decisions behind both.

## What it does

- **Checkout:** mobile money and card through Paystack, plus cash on delivery. A payment webhook marks an order paid only after its signature checks out. Delivery can be priced per region, and bundle discounts are worked out on the server.
- **Keeping the sale:** back-in-stock alerts by email or SMS, a drop list with batched announcements and unsubscribe links, and order tracking with just an order number and an email or phone number.
- **Customer accounts:**
  - order history, returns, saved addresses and a wishlist
  - PDF receipts
  - optional two-factor sign-in, and Google sign-in
  - loyalty tiers and referral credit
  - exporting your data, or deleting your account
- **Admin:**
  - orders, products, customers, coupons and returns
  - the drop list, content pages and email templates
  - analytics and activity logs
  - settings for delivery rates, bundles and loyalty
- **Housekeeping:**
  - visit counts kept as daily totals, with no IP addresses or cookies
  - a sitemap
  - orders left unpaid for 2 hours give their stock back, without waiting for a timer
  - daily jobs for abandoned carts and loyalty expiry, each switched on by its own setting

## Stack

Node.js and Express on PostgreSQL (`pg`). The API also uses:
- Paystack for payments, Cloudinary for images
- Nodemailer for email, Arkesel for SMS
- PDFKit for receipts, otplib for two-factor sign-in
- Vercel's Cron Jobs for daily jobs, or node-cron on a host where the API keeps running
- Sentry for errors, Winston for logs

## Running it locally

You need Node.js 20 or later and PostgreSQL.

```bash
npm install
npm run dev        # http://localhost:5000
```

### Settings

Put these in `.env`. Only the first group is needed to start; the rest switch features on.

| Variable | What it's for |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string. SSL is used only when `NODE_ENV=production` |
| `JWT_SECRET`, `JWT_REFRESH_SECRET` | Sign the sign-in and refresh tokens, and the list of orders a guest's browser can open. Long random strings |
| `FRONTEND_URL` | Where the storefront runs, for example `http://localhost:5173`. Used for CORS and for links in emails |
| `PORT` | Defaults to `5000` |
| `JWT_EXPIRES_IN`, `JWT_REFRESH_EXPIRES_IN` | Token lifetimes. Default `15m` and `7d` |
| `PAYSTACK_SECRET_KEY` | Paystack payments and webhooks. Use a test key locally |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Product image uploads from the admin |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Sending email. Without `SMTP_HOST`, emails are logged instead of sent |
| `SMS_API_KEY`, `SMS_SENDER_ID`, `SMS_BASE_URL` | Sending SMS through Arkesel. Without a key, SMS is off |
| `GOOGLE_CLIENT_ID` | Google sign-in |
| `BACKEND_URL` | The API's public address, used in unsubscribe links |
| `ADMIN_EMAIL` | Where return requests and refunds that haven't gone through are sent. Defaults to `SMTP_FROM` |
| `RETURN_ADDRESS` | The return address printed in return emails |
| `ENABLE_CART_RECOVERY`, `ENABLE_LOYALTY_EXPIRY` | Set to `true` to run those daily jobs |
| `CRON_SECRET` | Lets Vercel's timer, or a run by hand, start the daily jobs. A long random string; without it they refuse to run |
| `SENTRY_DSN`, `LOG_LEVEL` | Error reporting, and log detail (default `info`). Passwords, codes, tokens and session cookies are blanked before a report leaves (`src/utils/sentryScrub.js`) |

### Database

`sql/schema.sql` creates every table, index and constraint, with no data. It also creates the `pg_trgm` extension, which ships with PostgreSQL. Load it into an empty database:

```bash
createdb urbanpulse
psql urbanpulse -v ON_ERROR_STOP=1 -f sql/schema.sql
psql urbanpulse -f sql/seed_content_pages.sql
```

The other files in `sql/` are changes for databases made before them:

- `2026-10_features.sql` and `2026-10_drops.sql` add the tables and columns for restock alerts, bundles, visit stats, size charts and the drop list. `schema.sql` already includes them, and running them again changes nothing.
- `seed_content_pages.sql` and the `update_*` files set the About, FAQ and policy page copy and the support address.
- `normalize_category.sql` tidies category names.
- `2026-12_manual_payments.sql` lets an order record that it was paid in cash or by mobile money outside Paystack, for the admin's New order form. It's optional, so it isn't in `schema.sql`: without it, the form offers cash on delivery and Paystack, and explains itself if one of the other two is chosen.

Each file says at the top whether it is safe to run more than once.

### Seeding

`npm run seed` **empties every store table** (products, orders, customers, everything) and creates one admin account, so only use it on a database you can wipe. It needs:

```bash
SEED_WIPE=yes SEED_ADMIN_EMAIL=you@example.com SEED_ADMIN_PASSWORD='at least 12 characters' npm run seed
```

`node scripts-seed-dev.mjs` adds three sample products (their slugs start with `dev-`) for trying the store locally.

## Unpaid orders and daily jobs

Placing an order takes its stock, store credit, points and coupon use straight away. If a Paystack order isn't paid within 2 hours, it's cancelled and all of that goes back:

- **As people shop.** Before answering a request about products, the bag, orders or the wishlist, the API releases any overdue orders, looking at most every 2 minutes (`src/middleware/releaseOverdue.js`). An abandoned order can't keep an item sold out, whatever happens to the timer below.
- **Paystack is asked first.** An order that was paid after all is confirmed instead, and one Paystack says is still being paid gets up to a day. If Paystack can't be reached, the order keeps its stock until it can.
- **A payment that arrives late** brings the order back if its stock is still there. If not, it's refunded.
- **Ordering again before paying** puts the new order in the unpaid one's place (`src/utils/replaceOrder.js`), for customers whose payment page didn't open, or who came back from it to change something. The checkout names the last order in `replaces`. The stock, credit, points and code it held go to the new order, all in one step, so nobody waits behind their own order. Paystack is asked first here too: if the last order was paid after all, no other is placed. If it's still being paid, the customer is told, and can go on anyway: a payment for a replaced order is refunded.
- **Pressing the button again when no answer came** gives the order that's already there (`src/utils/orderAttempt.js`). The checkout asks for an order id first (`POST /api/orders/attempts`), places the order with it, and keeps that id until it knows what came of it. So if the connection drops in between, nothing is ordered twice, and a page that was loaded again can ask what happened.
- **The bag keeps what was ordered until it's paid,** and Cancel on Paystack's page leads back to the checkout.
- **An order with nothing left to pay is paid as soon as it's placed**, whichever way to pay was chosen: store credit, points or a code covered all of it. Less than 10 pesewas counts as nothing, because Paystack doesn't take that little (`LEAST_PAYMENT_GHS` in `src/utils/pricing.js`).
- **People waiting for a size** that comes free this way are told, by email or SMS, just as when an admin restocks it (`src/utils/stockAlerts.js`). The shopper's request doesn't wait for that. A message that can't be sent is tried again after the next change, at the latest by the daily job.

Vercel also runs three jobs once a day (`vercel.json`). Times are in UTC, which is Ghana time, and on Vercel's free plan a job starts at any minute within its hour.

| Job | When | What it does |
|---|---|---|
| `loyalty-expire` | 03:00 | Expires old loyalty points, if `ENABLE_LOYALTY_EXPIRY` is on |
| `expire-orders` | 05:00 | Releases overdue orders on days when nobody visits, tells anyone still waiting for a size that's in stock, and finishes refunds that were left halfway |
| `abandoned-cart` | 10:00 | Emails customers about bags left for 3 to 72 hours, once each, with the newest discount code they can use, if `ENABLE_CART_RECOVERY` is on |

To run one by hand on GitHub: Actions → run a scheduled job → Run workflow. It needs a repository secret named `CRON_SECRET`, with the same value as on Vercel.

## Staying signed in, and the bag

- **An access token lasts 15 minutes, a refresh token 7 days.** On a 401, the shop trades the refresh token for a new pair (`POST /api/auth/refresh`). Pages that also work without an account, like the bag and checkout, recognise the customer by the refresh token themselves (`optionalAuth`), so nobody turns into a guest by pausing.
- **A replaced refresh token counts for another half minute,** for requests on their way and for tabs that renew at the same moment (`src/utils/signIns.js`). Once a sign-in has ended, none of its tokens count.
- **What a guest put in their bag comes along when they sign in** (`src/utils/bag.js`). Something in both bags is kept once, with the larger number.
- **How many of one size fit in the bag:** as many as are in stock, up to 99. A pre-order is sold before it's in stock, so only the 99 counts there, and the product's own limit once it's ordered.

## What an order needs

An email address, a name, an address, a town, a region and a phone number, however it's paid (`src/utils/deliveryDetails.js`). `POST /api/orders` takes nothing less, and says why in words for the customer. `details` names every field that's missing, so the checkout page can say it there. A signed-in customer who gives no email gets their account's.

The address is saved in the customer's address book. If it's already there but lacks the region or phone number, those are filled in.

**Store credit and points** have to be there when the order is placed. If the customer spent some after the checkout page opened, or their sign-in has ended, the order would cost more than the page said. So it isn't placed: the answer is a 409, and its `details` say what's left for the page to count on (`src/utils/creditAndPoints.js`).

## Two-factor sign-in

With it on, signing in takes the password or Google, and then a code: six digits from the authenticator app, or one of ten recovery codes (`src/routes/auth.js`).

- **A code works once.** One from the app is good for its own half minute, and for the ones just before and after.
- **Changing how an account signs in, or deleting it,** takes the current password. That goes for a new password, two-factor sign-in on or off, and linking or removing Google. An account without a password gives a code instead, but has to set a password before it can remove Google or be deleted.
- **After five wrong tries in 15 minutes,** at a code or at that password, the account has to wait, wherever they came from.
- **A new password signs out every other device,** within 15 minutes.

## Signing in with Google

- **The first time, for an address that already has an account,** it takes that account's password, once. After that, Google is enough. The answer says `requires_password`, and the sign-in page asks for it.
- **It isn't asked for** once Google or a password reset by email has confirmed the address, or if the account has no password yet, like one that the shop opened for an order.
- **The first password reset by email** also removes a Google account that was linked before the address was confirmed. It can be linked again on the account page.

## Email addresses

One rule in `src/utils/emailAddress.js` says when two addresses are the same: capitals don't matter, and neither do the dots in a Gmail address. New accounts are stored that way, and nothing else in an address is changed.

- **Older accounts can be written differently.** Google sign-in kept Google's spelling, and sign-up cut off what came after a `+` (Gmail, Outlook, iCloud) or a `-` (Yahoo). They're found all the same, so look accounts up with the functions there and not with `WHERE email =`.
- **A password** opens the account it belongs to, among those the address could mean.
- **A reset link, Google and New order** need an address that surely leads to the account's mailbox. The link goes to the address on the account.

## Too many tries

- **Wrong passwords at sign-in:** after five in 15 minutes, for one account from one internet address, that address has to wait before it can sign in to that account. Nobody else does. Signing in, or a new password, starts the count again. An email without an account gets the same answers.
- **Reset emails:** asking for one works three times an hour for one account. The links in them work for that long, and the answer is the same whether or not one went out. An admin can still send one from the customer's page.
- **One internet address as a whole** has to wait after 50 refused requests in 15 minutes. Customers on mobile data often share one, so signing in right doesn't count. Opening an account and asking for a reset email do.
- **Everything else** has a limit per internet address too, with room for a crowd that shares it:

| What | Limit for one address |
|------|-----------------------|
| All requests together | 1,200 a minute, which is some 240 pages |
| Tracking an order | 50 tries that find nothing in 15 minutes. Those that find an order don't count |
| Joining the drop list, or asking to be told when a size is back | 100 each in 10 minutes |
| Asking for an order id | 100 in 10 minutes. After that, orders are placed without one |

The first two are counted in the database (`src/routes/auth.js`). The others are counted in memory by each running copy of the API (`src/utils/rateLimiter.js`), so they aren't exact on Vercel.

## Who can open an order

`src/utils/orderAccess.js` decides who can see an order, its history and its receipt, and who can start its payment:

- **Customers** open the orders in their account. **Admins** open any order, but only the buyer can start its payment from the shop.
- **Guests** open the orders placed in their browser, for 30 days. The browser keeps them on a signed list, in a cookie called `orderTokens`. Signing out clears it.
- **After paying**, the order also opens in the browser Paystack sends the customer back to, if that's within half an hour. So the thank-you page works for payment links an admin emails.

Anyone else is told the order wasn't found. Without an account or that browser, a customer can still track the order with its number and their email or phone number.

An order in an account is on its browser's list too, for 2 hours, in case the customer's sign-in ends while they pay, or they pay in another browser.

## Changing an order as an admin

The status menu, the bulk buttons, Edit order, Force status and the cash-on-delivery buttons all follow the rules in `src/utils/orderStatus.js`:

- **Cancelling an unpaid order gives back what it took**, once: stock, store credit, points and the coupon use. A paid order is refunded instead.
- **A cancelled or refunded order can't be reopened**, because its stock has gone back.
- **A refund gives back what was paid** (`src/utils/refunds.js`): money as money, or as store credit if the admin chooses, and store credit and points only to the customer's account. Returns, manual refunds and a refund of the whole order together never come to more than was paid.
- **The customer is told once the change is saved**, by email and SMS, when an order is being prepared, shipped or delivered.

New order and Edit order take and return stock the way checkout does (`src/utils/orderItems.js`). Edit order won't change what a paid order cost unless the new total is typed in, or the total of an unpaid order whose payment page is already open.

## Refunds through Paystack

A payment that came too late, a whole order, part of one or a return: whatever goes back through Paystack is sent the same way (`src/utils/paystackRefunds.js`).

- **It's written down before Paystack is asked,** as a row in `order_edits` whose `field` says how far it got. If the server stops halfway, the refund is taken up again after 10 minutes, at the next shopper's visit or by the daily job (`src/jobs/stuckRefunds.js`).
- **A refund that doesn't go through waits** in "Payments to refund" on the admin's Today page, and the store is emailed. Paystack may have refused it or given no answer. It can also say later that a refund failed, or that it needs the customer's account details: those messages (`refund.*`) come to the same webhook as payments.
- **The same refund never goes out twice.** Paystack keeps a note of ours with each one. Before a retry, and whenever there was no answer, the API looks for that note among Paystack's refunds.
- **One at a time:** an order's next refund has to wait until the last one has gone through, or an admin has marked it as refunded by hand.

If Paystack refuses a refund an admin has just asked for, nothing has changed, and the admin gets the reason.

## Sending an email

An email goes out once the change it's about is saved. There are two ways to send one (`src/utils/email.js`):

- **`await sendEmail(...)`** holds the answer until the email has gone.
- **`emailInBackground(...)`** answers straight away, for when nobody should wait, such as signing in. Vercel pauses the app once it has answered, so this asks it to wait until the email has gone. An email that fails is only logged.

Without either, the email may never leave: Vercel can pause the app halfway through sending it.

## Finding payments that went astray

`node scripts-find-unpaid-payments.mjs` lists two kinds of Paystack order from before the October 2026 checkout fixes:
- orders Paystack was paid for that still show unpaid;
- paid orders that were never confirmed, which likely got no email or SMS.

It reads `DATABASE_URL` and `PAYSTACK_SECRET_KEY` from `.env` and changes nothing. The database is opened read-only, and Paystack is only asked to list payments. `--days 365` looks further back than the default 120 days.

## Checks

```bash
npm run lint       # ESLint's recommended rules (eslint.config.js)
npm test           # pricing checks, then the tests in test/
```

The tests go through the real routes. Among them:
- `checkout.test.js`: order totals, coupons, store credit, stock (including two customers buying the last unit at once), and the Paystack payment that marks an order paid
- `order-again.test.js`: ordering again before the last order is paid: what the new order takes over, a payment that was already on its way, and what stays in the bag
- `credit-and-points.test.js`: store credit and points that were spent after the checkout page opened, or by two orders at the same moment
- `nothing-to-pay.test.js`: orders that store credit, points or a code cover completely, and how what they were paid with goes back
- `delivery-details.test.js`: what checkout has to know before it takes an order, and what the address book keeps of it
- `sign-in.test.js`: signing in with a password or Google, with and without two-factor sign-in, finding an account however its email address is written, how many wrong tries there are, what counts as being signed in, and what it takes to change how an account signs in or to delete it
- `bag.test.js`: whose bag it is after a pause, when a sign-in has ended, and when a guest signs in, and how many of something fit in it
- `order-access.test.js`: who can open an order, get its receipt, pay for it or return it, and coming back from Paystack
- `receipt.test.js`: the finished PDF, read back page by page, from one thing bought to dozens
- `lost-answer.test.js`: pressing the button again, or loading the page again, after the connection dropped while an order was being placed
- `request-limits.test.js`: how many customers can use the store from one internet address, and when a script is stopped
- `returns.test.js`: asking to return things, never more of them than were bought
- `order-expiry.test.js` and `money-back.test.js`: releasing unpaid orders, and refunds of every kind
- `stuck-refunds.test.js`: refunds Paystack doesn't answer or gives up on later, and those the server stopped in the middle of
- `checkout-rush.test.js`: many people buying the same things at once, also while a refund, a return, a late payment, saving a product or importing a file changes the same stock
- `admin-orders.test.js` and `admin-new-order.test.js`: every way an admin can change or place an order, what each gives back, and what the customer is told
- `admin-delete.test.js`: which products, sizes and codes can be deleted, and what the admin is told about the others
- `admin-stock.test.js`: stock changed by an admin, in a form or an imported file, while customers go on buying
- `product-import.test.js`: what a CSV of products changes, what it leaves alone, and which lines are refused
- `shop-filters.test.js`: the sizes and colors the shop's filters offer, that they find them however they were typed, and the one spelling they get when a product is saved or imported
- `abandoned-cart.test.js`: who gets the email about a bag left behind, and that checkout accepts the code in it
- `back-in-stock.test.js`: who is told that a size is back when an unpaid order frees it, once, without a shopper waiting for it
- `emails-after-answering.test.js`: the emails nobody waits for still go out when Vercel pauses the app, and which sign-ins get one

Each test file builds a throwaway database from `sql/schema.sql` and drops it afterwards. Paystack, the mail server and the SMS service are replaced by stand-ins. The tests run only when `TEST_DATABASE_URL` points at a PostgreSQL server on this machine; they refuse any other host, so they can't reach the live database:

```bash
TEST_DATABASE_URL=postgres://postgres:yourpassword@localhost:5432/postgres npm test
```

GitHub Actions runs all of it on every pull request, with PostgreSQL in a container, along with a syntax check of every source file (`.github/workflows/ci.yml`).
