# Roadmap: what is left to build

Everything still to do on the billing app, in one place, so work can pick up from here at
any time. Each item says what is missing, why it matters, where in the code it starts,
and a suggested way to build it. Tick items off (or delete them) as they ship.

Last reviewed: 23 October 2026, after the audit fixes (PR #7).

## Before you build anything: the checklist

The app grew one request at a time, and that is how gaps crept in. Before calling any change
done, walk it through the whole life of a client project and these checks:

- **Life of an engagement:** proposal, deposit, build fee, going live, running costs, price
  changes, reminders, payment (Paystack, bank, cash, part, over), refunds and waivers, provider
  payments, pausing and cancelling, moving or archiving, and winding down.
- **Who sees what:** the owner, finance and viewer roles, the client in their portal, and the
  client's app (which only ever sees its own subscriptions).
- **Money:** integer pesewas only, never counted twice, one currency per total, income versus
  pass-through (running costs) versus fees.
- **Failure:** what happens if a step stops halfway, an email fails, Paystack sends the same
  event twice, or the billing app is down (apps must keep working as if paid).
- **Security:** every new form is admin-only or rate-limited, every emailed link uses
  `PUBLIC_URL`, nothing secret is logged or shown.
- **Tests:** a test for the rule, plus a run of `npm test`. Bump `SCHEMA_VERSION` in
  `src/db.js` whenever the schema changes.

## Do first (setup, not code)

- [ ] **Optional: `PUBLIC_URL`.** Not needed on Vercel: links in emails use the project's main
  address (`https://svge-billing-ledger.vercel.app`) automatically. Set it only for a custom
  domain or another host.
- [ ] **Set your business details** for printed invoices: `BUSINESS_ADDRESS`, `BUSINESS_EMAIL`,
  `BUSINESS_PHONE`, `BUSINESS_TAX_ID`.
- [ ] **Turn on two-factor sign-in** under Account and sign-in.
- [ ] **Add a free uptime check** (UptimeRobot or similar): HTTP check of
  `https://svge-billing-ledger.vercel.app/admin/login` every 5 minutes, alerting your email.
  It keeps the app warm and tells you if it goes down.
- [ ] **Check email deliverability:** make sure the sending domain has SPF and DKIM records,
  so invoices and reminders do not land in spam. Failed sends now show on Reports.

## Features

### 1. Proposals with prices, terms and a deposit (high value)

- **Today:** a proposal is a name and a message. Accepting it creates a client and a
  project, and nothing else (`src/routes/proposals.js`, `src/routes/propose.js`).
- **Why it matters:** this is where a project starts and where the build fee is agreed. Today
  that agreement lives outside the app.
- **Build:** add line items (description, amount), payment terms (deposit percent, the rest in
  installments or on delivery), and a validity date to a proposal. On acceptance, create the
  client, the project, a deposit invoice (a one-time item, optionally able to pause the app)
  and the remaining installments, and email them. Keep the accepted proposal as a record.

### 2. Provider costs in another currency (high value)

- **Today:** a provider cost is entered in the subscription's currency
  (`setProviderCost` in `src/db.js`, `src/runningCosts.js`). Render, Vercel and Neon bill in
  US dollars, so the margin is an estimate.
- **Build:** add `provider_currency` and store the provider's own price. When you mark a
  provider bill paid, record the exact local amount that left your account (already
  possible) and keep the rate it implies. Show margins from the latest rate, and flag a margin
  that has gone negative because the dollar rose.

### 3. Pay everything at once (client portal)

- **Today:** a client pays each invoice on its own (`views/portal-dashboard.ejs`).
- **Build:** a "Pay all" button in the portal that starts one Paystack transaction for the
  total owed in one currency, with every invoice id in the metadata. The webhook then settles
  each invoice in turn (oldest first) through `settleIncoming`, so a partial amount is spread
  correctly. Never mix currencies in one payment.

### 4. Clients update their own details

- **Today:** only you can change a client's name, email or billing contacts.
- **Build:** a "Your details" form in the portal for the billing contacts, phone numbers for
  reminders, and their address for invoices. Changing the main email should send a
  confirmation to both the old and new address. Record every change in the audit log.

### 5. Late fees (optional, policy decision first)

- **Today:** none.
- **Decide first:** a flat fee or a percentage, after how many days, once or monthly, and
  whether it applies to subscriptions, one-time items or both. Late fees can harm
  relationships, so make it a per-project setting that is off by default.
- **Build:** the daily job adds the fee as a one-time item linked to the late invoice, once
  per invoice (guard it like reminders, with a claim table), and the reminder mentions it.

### 6. Client address on invoices

- **Today:** printed invoices show the client's name and email only
  (`views/invoice-print.ejs`).
- **Build:** add an address and an optional tax number to clients, and print them. Needed for
  some business clients' accounts teams.

### 7. Archive or close a project

- **Today:** a project has a status (active, on hold, done) but stays in every list, and a
  client can be archived but a single project cannot.
- **Build:** when a project is marked done, offer to cancel its subscriptions (choosing what
  happens to the app) and hide it from everyday lists, keeping its full history.

### 8. Paystack refund status

- **Today:** a refund through Paystack is recorded when the request is accepted
  (`refundInvoice` in `src/subscriptions.js`). Paystack can still fail it later.
- **Build:** handle the `refund.processed` and `refund.failed` webhook events; on failure,
  reverse the refund record and alert you.

### 9. Check currencies against your Paystack account

- **Today:** only currencies Paystack supports are offered, but your own account may not have
  all of them switched on, and the pay page then fails with a general error.
- **Build:** when starting a payment fails because of the currency, say so clearly on the pay
  page and alert you once.

### 10. Paystack settlements

- **Today:** a payment counts as collected when Paystack confirms it. The money reaches your
  bank later, minus fees, in batches.
- **Build:** import or fetch Paystack settlements and match them to payments, so Reports can
  show money still on its way to your bank.

### 11. Backups you can restore

- **Today:** the data is in Turso. CSV exports exist for reading, not for restoring.
- **Build:** a scheduled full export (or Turso's own backups switched on and tested), and a
  written restore procedure in the README. Try a restore once.

### 12. Invoice numbers

- **Today:** numbers are `COUNT + 1` (`createInvoice` in `src/db.js`). Safe only because
  nothing is ever deleted.
- **Build:** if deleting invoices is ever added, switch to a counter table first, so numbers
  never repeat.

## Known limits (by design, for now)

- The daily job runs once a day (Vercel Cron on this plan), so quiet hours only matter for
  runs started by hand.
- The licence endpoint is public by design: it reveals only the stage and what the app owes.
- In-memory rate limits count per server instance on Vercel; the admin sign-in limit is
  stored in the database and holds across instances.

## Outside this app

- **The shop (`jj`)**: PR #10 shows a coming price change; merge it with this app's PR #7.
- **The shop's `develop` branch** is behind `main`; bring it up to date if that environment is
  used. Its GitHub `deploy.yml` workflow fails at start (missing infra secrets or access); real
  deploys go through Vercel and Render.
- **Walkthrough videos** for the billing app: scenes are written in the shop repo under
  `videos/scenes/billing-*.mjs`; record them again once the screens above settle.
