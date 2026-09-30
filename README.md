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

Requires Node.js 18 or newer.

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

## Notes on scope

This intentionally does not include: recurring/subscription billing,
part-payments, multi-currency invoices, PDF invoice generation, or email
sending (you send the link yourself, however you like). If you need any of
those later, they're straightforward to add on top of this.
