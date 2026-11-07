# How to use the billing app

Every process you can do in the billing app, grouped by what you are trying to get done.
Admin screens are at `/admin`. Each process says where to click and what happens next.

For what is still to be built, see `ROADMAP.md`.

---

## 1. Signing in and keeping it safe

| Process | Where | What happens |
|---|---|---|
| **Sign in as the owner** | `/admin/login`: leave Email blank, enter your password | You are in with full access |
| **Sign in as a team member** | `/admin/login`: enter their email and password | They get the access their role allows |
| **Turn on two-factor sign-in** | Account and sign-in → Set up two-factor sign-in, add the key to an authenticator app, type the code | Each sign-in then also asks for a 6-digit code from the phone |
| **Turn off two-factor sign-in** | Account and sign-in → Turn it off (needs a current code) | Password only again |
| **Change your password** | Account and sign-in → Change your password | You stay signed in here; every other session is signed out |
| **Forgot password (owner)** | `/admin/login` → Forgot password? | A reset link is emailed (at most 2 a day) |
| **Sign out** | Log out, bottom of the sidebar | |

### Your team (owner only)

| Process | Where | What happens |
|---|---|---|
| **Add a person** | People → Add someone (email, name, role, starting password) | They sign in with their email. Send them the password yourself |
| **Change a role** | People → role → Save | Takes effect on their next click |
| **Disable / enable** | People → Disable / Enable | Disabling signs them out at once |
| **Reset their two-factor** | People → Reset two-factor | They set it up again |
| **Set a new password for them** | People → New password | Their other sessions end |

Roles: **owner** does everything; **finance** does all billing work but not People;
**viewer** can look at everything and change nothing.

---

## 2. Clients and projects

A **client** is who pays you. A **project** is one app you built for them. A client can have
many projects; each is billed and checked on its own.

| Process | Where | What happens |
|---|---|---|
| **Add a client** | Clients → Add client (name, email, note) | |
| **Edit a client** | Clients → View → edit form | Open invoices take the new name and email; paid ones keep the old |
| **Archive / restore a client** | Client page → Archive this client / Restore | Hidden from the list, nothing deleted. See them under "Archived clients" |
| **Add a project** | Client page → Add a project (name, link) | The project gets its own licence key |
| **Edit a project** | Client page → project → Edit (name, link, status) | |
| **Connect an app** | Client page → project → Licence settings for this app | Copy `LICENSE_URL` and `LICENSE_PUBLIC_KEY` into the app's server settings once |
| **Project billing settings** | Client page → project → Billing settings | See the next table |
| **See a project's whole history** | Client page → Full billing history | What the app is told, subscriptions, every invoice and payment, every event |
| **Move a project to a new owner** | Full billing history → Move to another client (with a reason) | Subscriptions and unpaid invoices go with it; paid invoices and credit stay |

### Project billing settings

| Setting | Effect |
|---|---|
| Grace days, fully paused after, invoice lead days | The defaults for new subscriptions and one-time items on this project (blank = 7, 30, 14) |
| Also send billing emails to | Extra people who get every invoice, reminder and receipt |
| Text or WhatsApp reminders to | Phone numbers for texts once something is overdue (needs an SMS provider set up) |
| A note added to every billing email | For example your bank details |
| What the app tells the public while paused | Your own words on the app's paused page |

---

## 3. Subscriptions (what a project pays for every month or year)

Hosting, database, domain, app plan, maintenance. Each renews by itself and creates its own
invoices.

### Creating one

**Subscriptions → New subscription**: client, project, plan name, amount, currency, how often it
renews, **paid through** (the date their current paid time runs out), optional free trial days,
optional timings (blank uses the project's), and Create subscription.

- Paid through in the future: nothing is billed until two weeks before then.
- Paid through today or past: the invoice is created and emailed at once.
- Free trial days: starts today, the first invoice goes out before the trial ends.

### What happens by itself

- The invoice is created **two weeks before** each renewal (the lead days) and emailed with a pay link.
- Reminders go out 14, 7, 3 and 1 day before, then overdue, last day of grace, restricted and
  suspended, each **once**.
- Unpaid, the project moves through **grace** (everything works, the app's owner is warned),
  **restricted** (new sales and sign-ups pause), and **suspended** (the app pauses for the public).
  Payouts, refunds and staff log in are never blocked.
- Paid (by link or recorded by you), it moves on to the next period, and the app is back to
  normal at its next check.

### Everything you can do on a subscription (open it from Subscriptions)

| Process | Section | What happens |
|---|---|---|
| **Send the next invoice now** | Create the renewal invoice now | Bills early, or re-issues a cancelled one |
| **Change the price** | Change price (new price, from the next renewal or a later date, reason) | The client and billing contacts are emailed in advance. An invoice already sent and not yet paid is updated |
| **Call off a price change** | Change price → Call off this change | |
| **Record what it costs you** | Provider cost (provider, cost per period in your currency, their next bill, or "client pays the provider directly") | It appears on Running costs with your margin. The client never sees it |
| **Add a one-off charge to the next renewal** | Extra charges on the next renewal | Usage or add-ons, billed once on the next invoice. Can be removed before then |
| **Pause until a date** | Pause until a date (resume date, reason) | Nothing billed or limited meanwhile; paid time is kept; resumes by itself |
| **Resume early** | Paused → Resume now | |
| **Bill several periods upfront** | Bill several periods upfront (2 to 24, optional discount up to 50%) | One invoice; paid, it moves the subscription on by all of them |
| **Standing discount** | Standing discount (percent, reason) | Comes off every renewal from the next one |
| **Give extra days** | Give extra days (courtesy) (1 to 90, reason) | The app keeps working while you wait for payment |
| **Exempt, pause or cancel by mode** | Exempt, pause or cancel | Exempt: never billed or limited (a friend, your own app). Paused: the same, temporarily |
| **Cancel** | Cancel (now or at the end of paid time; then it stops counting, or the app pauses; optional final invoice) | No more renewals, never chased again |
| **Reactivate** | Reactivate (paid-up date or bill from today, optional fee) | Back on the schedule |
| **Set paid through by hand** | Set the paid through date by hand (date, reason) | For a client who paid before you set this up, or to fix a mistake |
| **Edit plan, price and timings** | Edit plan, price and timings | Plan name, amount (from the next invoice, no notice; use Change price to notify), interval, grace, suspend, lead days, project |
| **See what the app is told** | What the app is told right now | The exact signed answer the app receives |

---

## 4. Invoices (one-time items and everything else)

**Invoices → New invoice**: client, project, what it is for, amount, currency.

- Open **One-time item with a due date** to give it a due date (reminders before and after it).
- Tick **If unpaid, it can limit the project's app** to make it pause the app like an overdue
  subscription. Leave it unticked for something that should only be reminded about.
- **Split into monthly installments**: equal parts, each with its own due date, adding up exactly.
- Keep **Email it to the client now** ticked to send it with the pay link.
- Any account credit the client has pays it first.

One-time items (your project fees) are only seen by the client in their billing login, unless you
tick **Show it in the client's app** on the invoice (also under Edit while it is unpaid). Then it
is listed in their app with a pay button.

### On an unpaid invoice (Invoices → the row)

| Process | Button | What happens |
|---|---|---|
| **Copy the pay link** | Copy | Send it yourself by WhatsApp or email |
| **Print or save as PDF** | Printable invoice | A proper invoice with your details and tax ID |
| **Record a full payment** | Mark as paid (how they paid, date received) | Receipt to the client; a subscription moves on |
| **Record part of a payment** | Part payment (amount, how, date received) | Stays open for the rest; receipt sent. More than owed: settled, the extra kept as account credit |
| **Let it go** | Waive (reason) | Closed, never counted as income. A renewal still moves on by its period |
| **Cancel it** | Cancel | Only when nothing has been paid on it |
| **Change it** | Edit (description, amount, and the due date of a one-time item) | Never below what has been paid; tax worked out again |

### On a paid invoice

| Process | Button | What happens |
|---|---|---|
| **Receipt** | Receipt | Printable receipt with every payment |
| **Refund** | Refund (amount, reason, through Paystack or by hand) | A full refund of a renewal takes back the time it paid for |

Filter the list by **Pending, Paid, Canceled, Refunded**, or search by client, number or description.

---

## 5. Getting paid

| How the client pays | What you do |
|---|---|
| **Pay link** (card or mobile money through Paystack) | Nothing. It is recorded, the receipt is sent, the app updates. Paystack's fee is booked as an expense |
| **Pay all** (several invoices in one Paystack payment, from the app or `/pay/bundle?ids=…`) | Nothing. Each invoice is recorded and gets its own receipt; Paystack's fee is shared across them |
| **Bank transfer, cash, mobile money sent directly** | Mark as paid or Part payment, with the date it arrived |
| **Paid too much** | Recorded as usual; the extra becomes account credit |
| **The webhook was missed** | Nothing. The daily job asks Paystack and records it |

---

## 6. Account credit

| Process | Where | What happens |
|---|---|---|
| **Give credit** (goodwill, a correction) | Client page → Account credit → Give credit (amount, reason) | Pays their open invoices, oldest first, then the next ones. The client is emailed |
| **See where credit came from and went** | Client page → Account credit table | Every line: overpayment, credit given, used on an invoice |

Credit is never counted as income twice.

---

## 7. Running costs (what you pay providers)

| Process | Where | What happens |
|---|---|---|
| **Record a provider cost** | Subscription → Provider cost | |
| **See bills to pay** | Running costs | Soonest first: overdue, due soon, whether the client has paid you for that period, your margin |
| **Record paying a provider** | Running costs → Mark paid (exact amount, note) | Booked as a Running costs expense; next due date moves on |
| **Reminders** | Automatic | The daily summary email lists provider bills due within 3 days |
| **Told when the client pays** | Automatic | When a client pays a renewal with a provider cost, or a one-time invoice ticked *I pay a provider out of this*, you get an email to pay the provider |
| **Tick off a one-time provider payment** | Running costs → The client has paid: now pay the provider → Provider paid (optional amount, note) | Leaves the list and the daily summary; an amount is booked as a Running costs expense |

---

## 8. Proposals (clients asking you to build something)

| Process | Where | What happens |
|---|---|---|
| **Client sends a proposal** | Public page `/propose` | It appears under Proposals |
| **Accept** | Proposals → Accept | Creates the client and the project |
| **Decline** | Proposals → Decline | |

(Prices, terms and deposits on proposals are on the roadmap.)

---

## 9. Money tracker (all income and expenses)

| Process | Where |
|---|---|
| **Add income or an expense by hand** | Transactions → add (amount, category, party, date, description) |
| **Edit or delete a transaction** | Transactions → the row |
| **Categories** (add, rename, delete) | Transactions → categories |
| **Parties** (who you pay or get paid by) | Transactions → parties |

Invoice payments, refunds, provider payments and Paystack fees are added here automatically.

---

## 10. Watching the business

| Process | Where | What it shows |
|---|---|---|
| **Overview** | Overview | Paid, outstanding, recent invoices and transactions |
| **Who is behind** | Subscriptions | Every subscription, worst first, with when each app last checked in |
| **Reports** | Reports (choose a currency at the top) | Recurring revenue, how late the money owed is, overdue across clients, renewals in 30 days, collections by month (collected, refunded, providers and fees, earnings), daily job runs, emails that could not be sent |
| **Download spreadsheets** | Reports → Download as CSV | Invoices, payments, subscriptions, account credit, transactions, audit log |
| **Audit log** | Audit log | Every change: who, when, from where, what, and whether it worked |
| **Rehearse a day** | Subscriptions → Run the daily job: pick a date, tick Dry run | Who would be invoiced, reminded or limited, changing nothing |
| **Run the daily job now** | Subscriptions → Run the daily job (no date, not dry) | What the morning job does, right now |

Emails you get automatically: a daily summary when something happened, an urgent one when a
project is paused, one when a Paystack payment cannot be recorded, and one for each payment.

---

## 11. What the client can do

In their **billing login** (`/portal`, they request a sign-in link by email; billing contacts can
sign in too):

- See every invoice they owe, with due dates, part payments and a "You owe" total.
- Pay any invoice, view or print it, and download receipts.
- See their account credit and their subscriptions with the price in force.

From an **invoice email**: open the pay link, pay by card or mobile money, view or print it.

**Inside their app**: its own subscriptions, renewal invoices and any one-time invoice marked to
show there, each with a pay button, the stage, and a check-again button. Never your other project
fees, provider costs or margins.

---

## 12. Settings (in Vercel, all optional unless noted)

| Setting | Use |
|---|---|
| `LICENSE_PRIVATE_KEY`, `CRON_SECRET` | Required. Signing licences and the daily job |
| `PUBLIC_URL` | Address for links in emails. Not needed on Vercel |
| `BUSINESS_ADDRESS`, `BUSINESS_EMAIL`, `BUSINESS_PHONE`, `BUSINESS_TAX_ID` | Printed on invoices and receipts |
| `SUPPORTED_CURRENCIES` | Bill in more than one currency (Paystack-supported ones only) |
| `TAX_NAME`, `TAX_PERCENT` | Tax added on top of every new invoice |
| `QUIET_HOURS`, `BUSINESS_TIMEZONE` | No reminders from runs started by hand at night |
| `SMS_PROVIDER` and its keys | Text or WhatsApp reminders (Hubtel, Twilio or a webhook) |

On a connected app's own server: `LICENSE_URL`, `LICENSE_PUBLIC_KEY`, and `LICENSE_ENFORCE`
(`false` to only report at first, `true` to really pause unpaid projects).
