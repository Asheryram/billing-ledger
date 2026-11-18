# Paystack Invoices

A tiny app for collecting payments: you (the admin) keep a list of clients
and their projects, create an invoice against one, the app gives you a link,
you send that link to the client, they pay through Paystack, and the invoice
is automatically marked paid.

## How it works

1. You log in to `/admin` with a single admin password.
2. Under **Clients**, you add a client (name, email) and, optionally, one or
   more projects for them (name + a repo/site link, with a status you can
   flip between active / on hold / done).
3. Under **Invoices**, you pick a client (and optionally one of their
   projects), fill in what it's for and the amount.
4. The app creates an invoice and gives you a link like
   `https://yourapp.com/pay/f8fbe5818d`.
5. You send that link to the client (WhatsApp, email, wherever).
6. The client opens it, sees the amount, clicks **Pay now**, and is sent to
   Paystack's checkout.
7. Once they pay, Paystack redirects them back and also pings the app's
   webhook. Either way, the invoice flips to **Paid**, and each client's page
   shows how much they've paid vs. how much is still outstanding. It's also
   logged automatically under **Transactions** as income.
8. Under **Transactions**, you can log anything invoicing doesn't cover —
   other income (salary, other clients, gifts) and your expenses (rent,
   tools, whatever) — to see your actual net position in one place, not just
   what came through Paystack.

Money goes straight to your Paystack balance — this app never touches or
stores card details itself; it only talks to Paystack's API.

This intentionally stays lightweight — it's not a full CRM, project tracker,
or accounting system. No task lists, no budgets, no recurring rules, no
multi-account reconciliation; just enough structure to see who you're
working for, what for, whether they've paid, and where your money stands.

## 1. Local setup

Requires Node.js 22 or newer (the test script relies on `node --test` glob support).

```bash
npm install
cp .env.example .env
```

Edit `.env`:

- `ADMIN_PASSWORD` — optional. Leave it blank and the app generates a random password on first run, printed once to the console (fallback for before email is set up). Set it yourself if you'd rather pick the first-run password directly. Either way, this only matters on the very first run — it seeds the hashed password stored in the database, and after that `.env` has no further effect; use "Forgot password?" on the login page to actually change it (see below).
- `ADMIN_EMAIL` / `SMTP_*` — optional, but recommended. With these set, the app emails you: a) whenever someone logs into `/admin`, b) whenever more than 10 failed login attempts happen in 15 minutes, c) whenever an invoice gets paid (via Paystack or marked paid manually), and d) password reset links. Leave them blank for local dev — the app just logs what it would have sent to the console instead of failing. For Gmail, `SMTP_HOST=smtp.gmail.com`, and use an **App Password** (Google Account → Security → App Passwords) rather than your real Gmail password, since Gmail rejects plain SMTP auth otherwise.
- `SESSION_SECRET` — any long random string (e.g. run `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).
- `PAYSTACK_SECRET_KEY` — from your Paystack dashboard under **Settings → API Keys & Webhooks**. Use the `sk_test_...` key first.
- `DEFAULT_CURRENCY` — must be a currency your Paystack account actually supports (GHS, NGN, ZAR, KES, or USD). Check this in your Paystack dashboard if unsure.
- `BUSINESS_NAME` — shown to clients on the invoice page.
- `INVOICE_PREFIX` — prefix for invoice reference numbers (defaults to `SAGEINV`, giving `SAGEINV-0001`, `SAGEINV-0002`, ...). This is also what shows up as the transaction reference in your Paystack dashboard.
- `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` — leave both blank for now. Without them, invoices are stored in a local file at `./data/invoices.db` and no account is needed. See below for setting up the real database before you deploy.

There's no `BASE_URL` to set — the app detects its own public URL from each
incoming request, so the same code works unchanged locally, on Railway, on
Render, or anywhere else.

Then run:

```bash
npm start
```

Open `http://localhost:3000` — it redirects to the admin login.

### Forgot your password?

Click "Forgot password?" on the login page. It emails a reset link (valid
1 hour) to `ADMIN_EMAIL` — there's no email field to fill in, since there's
only ever one admin. You can request this **at most twice per day**, counted
globally regardless of where the request comes from, so it can't be used to
spam your inbox. Following the link lets you set a brand new password
immediately, no old password required.

### Testing a payment locally without going live

Paystack's test mode (while your `PAYSTACK_SECRET_KEY` starts with `sk_test_`)
lets you use their test cards, e.g. card number `4084084084084081`, any future
expiry date, CVV `408`, PIN `0000`, OTP `123456`. No real money moves.

The webhook won't reach `localhost` from the internet, but the payment still
gets confirmed via the callback redirect after checkout, so you can test the
whole flow end to end locally.

## 2. Set up the database (Turso)

Invoice data lives in [Turso](https://turso.tech) — a hosted, SQLite-compatible
database — rather than a file on whatever server runs the app. That means
your invoice history survives redeploys, restarts, and even moving the app to
a different host entirely, without needing a persistent disk anywhere.

1. Install the CLI and sign up (free): `curl -sSfL https://get.tur.so/install.sh | bash`, then `turso auth signup`.
2. Create a database: `turso db create sageinv`.
3. Get the connection URL: `turso db show sageinv --url` → this is `TURSO_DATABASE_URL`.
4. Create a token: `turso db tokens create sageinv` → this is `TURSO_AUTH_TOKEN`.
5. Set both in your `.env` locally (optional — you can keep developing against the local file instead) and as environment variables on whatever host runs the app.

The app creates the table itself on first startup — no migration step.

## 3. Deploying so clients can actually open the link

The app needs a public URL — `localhost` only works on your machine. Since
the database is already external, hosting is now just about running the
Node process; either of these free tiers works fine:

- **[Railway](https://railway.app)** — push this folder to a GitHub repo, create a new project from it, set the environment variables from your `.env` (including the two `TURSO_*` ones). No volume needed anymore.
- **[Render](https://render.com)** — same idea: connect the repo, set the environment variables. The free tier's lack of a persistent disk no longer matters, since nothing is written to local disk that needs to survive a restart.
- **[Vercel](https://vercel.com)** — also supported, but as a serverless function rather than an always-on process (`api/index.js` + `vercel.json` handle this — every route, including `/admin`, `/pay/:id`, and the webhook, is rewritten to that one function). Import the repo, set the same environment variables, and additionally set `NODE_ENV=production` — that's what tells the app to mark its session cookie `Secure` (Vercel always serves over HTTPS, so this is safe to set unconditionally). Login sessions and rate limiting are both designed for this: sessions live entirely in a signed cookie (no server-side session store, which wouldn't survive requests landing on different serverless instances), and login attempt limits are tracked in the database rather than in memory for the same reason.

### Set up the webhook (do this after deploying, on either host)

In your Paystack dashboard → **Settings → API Keys & Webhooks**, set the
webhook URL to:

```
https://<your-deployed-domain>/webhook/paystack
```

This is what marks an invoice paid even if the client closes their browser
right after paying, before the redirect back to your site completes.

## 4. Going live

Once you're happy with test payments, swap `PAYSTACK_SECRET_KEY` in your
environment variables for your `sk_live_...` key, redeploy, and real payments
will start flowing to your actual Paystack balance.

## Subscriptions

Tracks what each client owes for the app you run for them, invoices them on a
schedule, chases them politely, and tells their app when to limit itself. The
rules are small enough to read in one sitting (`src/licensing/stage.js`).

### Knowing the daily job actually ran

The admin screens warn when the daily job has not run, but only if you open them, and
not at all if the whole app is down. Set `HEALTHCHECK_URL` to a heartbeat check (a free
[healthchecks.io](https://healthchecks.io) check works: daily, 06:00 UTC, 1 hour grace)
and you get an email when the ping stops arriving. Runs with problems ping `/fail`.

### The stages

A subscription is paid through a date. From that date:

| Stage | When | What the client's app does |
|---|---|---|
| active | before the due date | everything works; a banner shows in the last 14 days |
| grace | due date, up to the grace days (default 7) | everything works; the admin sees a Pay now banner |
| restricted | after grace, up to the suspend days (default 30) | new sales, sign-ups and top-ups pause; payouts, refunds and data export keep working |
| suspended | after that | the public side shows "temporarily unavailable"; payouts, refunds and data export still work |

Paying brings it back to active at once. Money already owed to the client's own
users is never held hostage: that is by design, and the contract should say so.

### What runs by itself

Every morning at 06:00 UTC (`vercel.json`) the daily job:

1. asks Paystack about any renewal invoice a client started paying but we never heard back on, so a lost webhook never leaves someone blocked;
2. finishes any payment that was recorded but not applied;
3. creates the renewal invoice ahead of time (default 14 days) and emails it;
4. sends the one reminder that fits today (14, 7, 3 and 1 days before; overdue; last day of grace; restricted; suspended), once per billing period;
5. moves each subscription to its new stage and writes it to the history;
6. emails you a short summary when anything happened.

It is safe to run twice, to overlap itself, or to miss a day.

### Setting it up

1. `npm run license:keygen`, and put `LICENSE_PRIVATE_KEY` and `CRON_SECRET` in the environment (`.env` and the host). Keep a copy of the private key somewhere safe.
2. Deploy. Vercel picks up the schedule from `vercel.json`.
3. **Subscriptions → New subscription** for each client. For one who has already paid, set *Paid through* to the date their payment runs out.
4. Open the subscription: it shows the three lines to put in the client app's environment (the licence URL and the public key).

### Day to day

- **Subscriptions** is sorted worst first: overdue, then soonest due. Each row shows when the client's app last checked in; a long silence means the app is down or someone removed the check.
- **Extra days** (courtesy) and **Exempt / pause / cancel** always ask for a reason, and everything is recorded under *History*.
- **Run the daily job** lets you rehearse any date as a dry run, which says who would be invoiced, reminded or restricted that day without sending anything. From a terminal: `npm run subscriptions:daily -- --dry --as-of=2026-12-01`.
- Paying late: inside grace, or early, the period simply continues. After grace the lapsed time is not billed; a fresh period starts the day they pay.

### One-time items, part payments and waivers

- **One-time item:** on *New invoice*, open *One-time item with a due date*. Give it a due date and the client is reminded before and after it, once each. Tick *If unpaid, it can limit the project's app* and, left unpaid, it goes through grace, restricted and suspended exactly like a subscription, with its own grace and suspend days. Without the tick it is listed and reminded about but never pauses anything. It needs a project.
- **Part payment:** on an unpaid invoice, *Part payment* records money received outside Paystack. The invoice stays open, and so does anything it holds back, until the rest arrives. The pay link then charges only what is left, the client gets a receipt each time, and income adds up to the invoice exactly. An amount that covers the whole balance is recorded as a full payment.
- **Waive:** lets an unpaid invoice go, with a reason that is kept on it. A waived renewal moves its subscription on by exactly the period it was for, however late it is waived. A waived invoice is never counted as income.
- **Receipts:** every payment, whole or part, sends the client a receipt.
- **Installments:** a one-time item can be split into equal monthly parts, each with its own due date.

### Credit, refunds and discounts

- **Overpayment:** recording more than is owed settles the invoice and keeps the rest as the client's account credit. Credit pays new invoices automatically, oldest first, and is never counted as income twice.
- **Give credit** (client page): a goodwill credit note, with a reason.
- **Refund** (a paid invoice): through Paystack, or recorded after refunding by hand. A full refund of a renewal takes back the time it bought.
- **Upfront** (subscription page): one invoice for several periods, with an optional discount. **Standing discount**: a percentage off every renewal. **Extra charges**: usage or add-ons that go on the next renewal once.

### Cancelling, pausing and moving

- **Cancel** at term end or now. Then it either stops counting (a service no longer needed) or pauses the app (the app itself ended). Optional final invoice. **Reactivate** brings it back.
- **Pause until a date:** nothing billed or limited meanwhile; time already paid for is kept for afterwards; it resumes on its own.
- **Free trial days** on a new subscription. **Move a project** to another client from its history page: subscriptions and unpaid invoices go with it.

### Per project

On the client page, *Billing settings* for each project: default grace, suspend and invoice-lead days for new items; extra people who get its billing emails; numbers for text or WhatsApp reminders (once something is overdue, when SMS is set up); a note added to its billing emails; and a short notice its app shows the public while paused. *Full billing history* shows everything on one page.

### Running it

- **Reports:** recurring revenue, how late the money owed is, overdue across all clients, renewals in the next 30 days, collections by month, and CSV downloads of everything.
- **Audit log:** every change made in the admin area, by whom, from where.
- **People:** the owner can add people with a role. *Finance* does all billing work but not people; *viewer* looks and changes nothing. They sign in with their email; the owner signs in with the original password and no email.
- **Two-factor sign-in:** under *Account and sign-in*, with any authenticator app.
- **Daily job health:** each run is recorded; the screens say if it stopped running. An urgent email goes out when a project is paused, and the daily summary lists apps that stopped checking in.
- **Optional settings** (see `.env.example`): other currencies, tax, quiet hours and text or WhatsApp providers.

### Rotating the signing key

1. `npm run license:keygen` for a new pair.
2. Add the new public key to every client app *next to* the old one: `LICENSE_PUBLIC_KEY=<old>,<new>`. Deploy them.
3. Put the new private key in this app's `LICENSE_PRIVATE_KEY`. Deploy.
4. A day later (licences last 24 hours), remove the old public key from the client apps.

### Safety notes

- The licence is signed with an Ed25519 key. Client apps only hold the public key, so they cannot make themselves a longer subscription. If a client self-hosts the code they could remove the check, so enforcement is only strong where you run the deployment; the contract covers the rest.
- A client app that cannot reach this one carries on as it was and never blocks because of a network problem.
- `npm test` runs the rules, the database behaviour and the HTTP endpoints against a throwaway database. It never touches your real data: a test that sets `DB_FILE` always uses that file, whatever `.env` says.

## Notes on scope

This intentionally does not include: part-payments, multi-currency invoices, PDF invoice generation, or email
sending (you send the link yourself, however you like). If you need any of
those later, they're straightforward to add on top of this.
