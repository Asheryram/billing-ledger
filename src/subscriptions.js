// The subscription engine: the daily job, what happens when an invoice is paid,
// the reminder emails, and the signed licence a client app asks for.
//
// The rules themselves (which stage a date falls in, what a payment extends to)
// live in licensing/stage.js as pure functions. This file is the part that
// touches the database and the outside world, and it is written so that
// running any of it twice is harmless: the job can overlap itself, a webhook
// can be retried, and a half-finished run can be picked up by the next one.
const db = require('./db');
const store = require('./subscriptionStore');
const paystack = require('./paystack');
const mailer = require('./mailer');
const sms = require('./sms');
const {
  computeStage,
  currentNotice,
  aggregateProject,
  buildProjectLicensePayload,
  balanceOf,
  isBlockingOneTime,
  oneTimeAsSubscription,
  effectiveDueAt,
} = require('./licensing/stage');
const { INTERVALS, INTERVAL_LABELS, addInterval, addIntervalOnDay, addDays, addMonths, isoDate, toDate } = require('./licensing/time');

const { fmtDate } = require('./format');
const money = (amount) => (amount / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const businessName = () => process.env.BUSINESS_NAME || 'Your Business';

function realDeps(overrides = {}) {
  return {
    verifyTransaction: paystack.verifyTransaction,
    refundTransaction: paystack.refundTransaction,
    sendSms: sms.sendSms,
    sendEmail: mailer.sendEmail,
    sendAdminEmail: mailer.sendAdminEmail,
    ...overrides,
  };
}

// The client, plus anyone else the project's billing emails go to.
function recipients(primary, extra) {
  const all = [primary, ...String(extra || '').split(/[\s,;]+/)].map((email) => (email || '').trim()).filter(Boolean);
  return [...new Set(all)].join(', ');
}
const subRecipients = (sub) => recipients(sub.client_email, sub.project_billing_emails);

function link(base, path) {
  return base ? `${base.replace(/\/$/, '')}${path}` : null;
}

// ---------------------------------------------------------------- emails

function noticeEmail(kind, { sub, info, invoice, base }) {
  const plan = sub.plan_name;
  // What the client will actually be asked for: the invoice's balance once there is one,
  // otherwise the price in force for the coming period, less any standing discount.
  const discount = Math.min(100, Math.max(0, Number(sub.discount_percent) || 0));
  const owed = invoice ? balanceOf(invoice) : Math.round(priceFor(sub, info.dueAt) * (1 - discount / 100));
  const amount = `${money(owed)} ${invoice ? invoice.currency : sub.currency}`;
  const due = isoDate(info.dueAt);
  const graceEnd = isoDate(info.graceEndsAt);
  const payLink = invoice ? link(base, `/pay/${invoice.id}`) : link(base, '/portal');
  const pay = payLink ? `\n\nPay here: ${payLink}${require('./paymentFee').feeNote()}` : '';
  const sign = `\n\n${businessName()}`;

  const messages = {
    upcoming_14: [`Your ${plan} subscription renews on ${due}`, `Your ${plan} subscription renews on ${due}. The renewal is ${amount}.${pay}`],
    upcoming_7: [`Your ${plan} renews in 7 days`, `A reminder that your ${plan} subscription renews on ${due} (${amount}).${pay}`],
    upcoming_3: [`Your ${plan} renews in 3 days`, `Your ${plan} subscription renews on ${due} (${amount}). Please pay before then so nothing is interrupted.${pay}`],
    upcoming_1: [`Your ${plan} renews tomorrow`, `Your ${plan} subscription renews tomorrow, ${due} (${amount}).${pay}`],
    overdue: [
      `Your ${plan} subscription is overdue`,
      `Your ${plan} subscription was due on ${due}. Everything keeps working until ${graceEnd}, so there is still time to pay (${amount}) without any interruption.${pay}`,
    ],
    grace_final: [
      `Last day before ${plan} is limited`,
      `Your grace period for ${plan} ends on ${graceEnd}. After that, new sales will be paused (payouts and refunds will keep working). Pay now (${amount}) to avoid this.${pay}`,
    ],
    restricted: [
      `${plan} is now limited`,
      `Your ${plan} subscription is overdue and new orders and sign-ups are now paused. Payouts, refunds and your data are not affected. Pay (${amount}) and everything resumes straight away.${pay}`,
    ],
    suspended: [
      `${plan} is paused`,
      `Your ${plan} subscription is long overdue, so your site is now showing a "temporarily unavailable" page to the public. Payouts, refunds and your data are not affected. Pay (${amount}) and it comes back straight away.${pay}`,
    ],
    invoice: [
      `Invoice for your ${plan} renewal`,
      `Your renewal invoice for ${plan} (${amount}) is ready, due ${due}.${pay}`,
    ],
  };
  const [subject, body] = messages[kind];
  // A note the project wants on all its billing emails (who to call, how to pay by bank).
  const note = sub.project_notice_note ? `\n\n${sub.project_notice_note}` : '';
  return { subject, text: `Hello ${sub.client_name},\n\n${body}${note}${sign}` };
}

// The short text version of the reminders that matter: only once something is overdue.
const SMS_KINDS = ['overdue', 'grace_final', 'restricted', 'suspended'];
function noticeSms(kind, { name, amount, currency, payLink }) {
  const pay = payLink ? ` Pay: ${payLink}` : '';
  const text = {
    overdue: `${name}: payment of ${amount} ${currency} is overdue.${pay}`,
    grace_final: `${name}: last day before new sales pause. ${amount} ${currency} is due.${pay}`,
    restricted: `${name}: new sales are paused until ${amount} ${currency} is paid.${pay}`,
    suspended: `${name}: your app is paused until ${amount} ${currency} is paid.${pay}`,
  }[kind];
  return `${text} - ${businessName()}`;
}

// Quiet hours (QUIET_HOURS="21-7" in BUSINESS_TIMEZONE, e.g. Africa/Accra): reminders that
// would go out at night wait for the next run instead.
function inQuietHours(now = new Date()) {
  const match = /^(\d{1,2})-(\d{1,2})$/.exec(String(process.env.QUIET_HOURS || '').trim());
  if (!match) return false;
  const [from, to] = [Number(match[1]), Number(match[2])];
  let hour;
  try {
    hour = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: process.env.BUSINESS_TIMEZONE || 'UTC' }).format(toDate(now)));
  } catch (err) {
    hour = toDate(now).getUTCHours();
  }
  return from > to ? hour >= from || hour < to : hour >= from && hour < to;
}

// Reminders for a one-time item. Only an item allowed to limit the project ever says
// that anything will be paused; any other one only ever says it is due or overdue.
function oneTimeNoticeEmail(kind, { invoice, info, base }) {
  const what = invoice.description || invoice.invoice_number;
  const amount = `${money(balanceOf(invoice))} ${invoice.currency}`;
  const due = isoDate(info.dueAt);
  const graceEnd = isoDate(info.graceEndsAt);
  const payLink = link(base, `/pay/${invoice.id}`);
  const pay = payLink ? `\n\nPay here: ${payLink}${require('./paymentFee').feeNote()}` : '';
  const sign = `\n\n${businessName()}`;
  const upcoming = (days) => [`${what}: payment due ${days === 1 ? 'tomorrow' : `in ${days} days`}`, `A reminder that ${amount} for ${what} is due on ${due}.${pay}`];

  const messages = {
    upcoming_14: upcoming(14),
    upcoming_7: upcoming(7),
    upcoming_3: upcoming(3),
    upcoming_1: upcoming(1),
    overdue: [`${what}: payment overdue`, `${amount} for ${what} was due on ${due} and has not been paid yet.${pay}`],
    grace_final: [
      `${what}: last day before the service is limited`,
      `${amount} for ${what} is overdue. After ${graceEnd}, new sales on your app will be paused (payouts and refunds keep working). Pay now to avoid this.${pay}`,
    ],
    restricted: [
      `${what}: new sales are paused`,
      `${amount} for ${what} is overdue, so new orders and sign-ups on your app are paused. Payouts, refunds and your data are not affected. Pay and everything resumes straight away.${pay}`,
    ],
    suspended: [
      `${what}: service paused`,
      `${amount} for ${what} is long overdue, so your app is paused for the public. Payouts, refunds and your data are not affected. Pay and it comes back straight away.${pay}`,
    ],
  };
  const [subject, body] = messages[kind];
  return { subject, text: `Hello ${invoice.client_name},\n\n${body}${sign}` };
}

// The receipt a client gets for every payment, whole or part.
function receiptEmail(invoice, { received, balance, base }) {
  const what = invoice.description || invoice.invoice_number;
  const rest =
    balance > 0
      ? ` ${money(balance)} ${invoice.currency} is still to pay.${base ? `\n\nPay the rest here: ${link(base, `/pay/${invoice.id}`)}` : ''}`
      : ' This invoice is now fully paid.';
  return {
    to: invoice.client_email,
    subject: balance > 0 ? `Part payment received: ${invoice.invoice_number}` : `Payment received: ${invoice.invoice_number}`,
    text:
      `Hello ${invoice.client_name},\n\nThank you, we have received ${money(received)} ${invoice.currency} ` +
      `for ${invoice.invoice_number} (${what}).${rest}\n\n${businessName()}`,
  };
}

// ---------------------------------------------------------------- prices

// The plan price that applies to a billing period starting on this date.
function priceFor(sub, periodStart) {
  if (sub.next_amount !== null && sub.next_amount !== undefined && sub.next_amount_from && toDate(periodStart).getTime() >= toDate(sub.next_amount_from).getTime()) {
    return Number(sub.next_amount);
  }
  return Number(sub.amount);
}

// Once a period at the new price has been billed, the new price simply is the price.
async function promotePriceIfDue(sub, periodStart) {
  if (sub.next_amount === null || sub.next_amount === undefined || !sub.next_amount_from) return sub;
  if (toDate(periodStart).getTime() < toDate(sub.next_amount_from).getTime()) return sub;
  await store.updateSubscription(sub.id, { amount: Number(sub.next_amount), next_amount: null, next_amount_from: null });
  await store.addEvent(sub.id, 'price_changed', `now ${money(sub.next_amount)} ${sub.currency} (was ${money(sub.amount)})`);
  return store.getSubscription(sub.id);
}

// A price change: the new price, from the next renewal or from a date, with a reason. The
// client and the project's billing contacts are told in advance. A renewal invoice already
// issued for a period at or after that date is repriced, if nothing has been paid on it yet.
async function schedulePriceChange(sub, { amount, from = null, reason, base, deps, now = new Date() } = {}) {
  const d = realDeps(deps);
  const why = (reason || '').trim();
  if (!(amount > 0)) return { ok: false, reason: 'Enter the new price, above zero.' };
  if (why.length < 3) return { ok: false, reason: 'Write a short reason; it goes in the notice to the client.' };
  if (Number(amount) === Number(sub.amount) && !sub.next_amount) return { ok: false, reason: 'That is already the price.' };

  // Never inside a period already being billed: the earliest is the next renewal.
  const nextRenewal = toDate(sub.paid_through);
  const effective = from && toDate(from).getTime() > nextRenewal.getTime() ? toDate(from) : nextRenewal;

  await store.updateSubscription(sub.id, { next_amount: amount, next_amount_from: effective.toISOString() });
  await store.addEvent(sub.id, 'price_change_scheduled', `${money(sub.amount)} to ${money(amount)} ${sub.currency} from ${isoDate(effective)}. ${why}`);

  // A renewal invoice already sent for a period at or after the change: reprice it if unpaid.
  let repriced = null;
  if (sub.open_invoice_id) {
    const open = await db.getInvoice(sub.open_invoice_id);
    if (open && open.period_start && toDate(open.period_start).getTime() >= effective.getTime() && !open.period_months) {
      const discount = Math.min(100, Math.max(0, Number(sub.discount_percent) || 0));
      const delta = Math.round(amount * (1 - discount / 100)) - Math.round(Number(sub.amount) * (1 - discount / 100));
      if (await db.repriceUnpaidInvoice(open.id, delta)) {
        repriced = await db.getInvoice(open.id);
        await store.addEvent(sub.id, 'invoice_repriced', `${repriced.invoice_number} now ${money(repriced.amount)} ${repriced.currency}`);
      }
    }
  }

  const direction = amount > Number(sub.amount) ? 'goes up' : 'goes down';
  await d.sendEmail({
    to: subRecipients(sub),
    subject: `${sub.plan_name}: new price from ${isoDate(effective)}`,
    text:
      `Hello ${sub.client_name},\n\nFrom ${isoDate(effective)}, your ${sub.plan_name} subscription ${direction} from ${money(sub.amount)} to ${money(amount)} ${sub.currency} ${INTERVAL_LABELS[sub.billing_interval] || sub.billing_interval}. ${why}` +
      `${repriced ? `\n\nYour invoice ${repriced.invoice_number} has been updated to ${money(repriced.amount)} ${repriced.currency}.` : ''}` +
      `\n\nNothing else changes.\n\n${businessName()}`,
  });
  return { ok: true, effective, repriced };
}

async function cancelPriceChange(sub, { reason } = {}) {
  if (sub.next_amount === null || sub.next_amount === undefined) return { ok: false, reason: 'No price change is scheduled.' };
  await store.updateSubscription(sub.id, { next_amount: null, next_amount_from: null });
  await store.addEvent(sub.id, 'price_change_canceled', `the change to ${money(sub.next_amount)} is off. ${(reason || '').trim()}`);
  return { ok: true };
}

// ---------------------------------------------------------------- price check before renewal

// How many days before a renewal invoice is created you are asked to check its price.
// PRICE_REVIEW_DAYS=0 turns the reminder off.
function priceReviewDays() {
  const n = parseInt(process.env.PRICE_REVIEW_DAYS, 10);
  return Number.isInteger(n) && n >= 0 && n <= 60 ? n : 3;
}

// Subscriptions whose renewal invoice goes out on its own within the review window, with
// what it will charge and, where you pay a provider, what you last actually paid them.
// A price changed now (Change price) is used by that invoice: nothing is sent yet.
async function priceReviews(now = new Date(), { days = priceReviewDays() } = {}) {
  if (!days) return [];
  const at = toDate(now).getTime();
  const reviews = [];
  for (const sub of await store.listSubscriptions()) {
    if (!sub.auto_invoice || sub.mode !== 'auto' || sub.ends_at || sub.open_invoice_id) continue;
    if (computeStage(sub, now).exempt) continue;
    const invoiceOn = addDays(sub.paid_through, -Math.max(0, Number(sub.invoice_lead_days) || 0));
    if (at < addDays(invoiceOn, -days).getTime() || at >= invoiceOn.getTime()) continue;

    const renewsOn = toDate(sub.paid_through);
    const price = priceFor(sub, renewsOn);
    const discount = Math.min(100, Math.max(0, Number(sub.discount_percent) || 0));
    const billed = Math.round(price * (1 - discount / 100));
    const paysProvider = Number(sub.provider_cost) > 0 && Number(sub.client_pays_provider) !== 1;
    const lastPaid = paysProvider ? await db.lastProviderPayment(sub.id) : null;
    // What you really paid last time beats the saved figure: the exchange rate may have moved it.
    const cost = paysProvider ? (lastPaid ? Number(lastPaid.amount) : Number(sub.provider_cost)) : null;
    const margin = cost === null ? null : billed - cost;
    reviews.push({
      sub,
      invoiceOn,
      renewsOn,
      price,
      billed,
      discount,
      changeScheduled: price !== Number(sub.amount),
      savedCost: paysProvider ? Number(sub.provider_cost) : null,
      lastPaid,
      cost,
      margin,
      // Under 15% of the price, or a loss: worth a real look.
      thin: margin !== null && (margin < 0 || margin < billed * 0.15),
    });
  }
  return reviews.sort((a, b) => a.invoiceOn - b.invoiceOn);
}

// A price that keeps the margin you had when the price and provider cost were set,
// now that the provider has actually charged `lastPaid` (both in pesewas/cents).
// Rounded up to a whole 5 so the client sees a tidy number. Null when nothing has
// gone up or there is no margin to keep.
function suggestedPrice(sub, lastPaid) {
  const price = Number(sub.amount);
  const saved = Number(sub.provider_cost);
  const paid = Number(lastPaid);
  if (!(saved > 0) || !(paid > saved) || !(price > saved) || Number(sub.client_pays_provider) === 1) return null;
  const share = (price - saved) / price; // the part of the price you kept
  const raw = paid / (1 - share);
  return Math.ceil(raw / 500) * 500;
}

function priceReviewText(review, base) {
  const { sub } = review;
  const lines = [
    `${sub.project_name || sub.plan_name} for ${sub.client_name}: ${money(review.billed)} ${sub.currency} ${INTERVAL_LABELS[sub.billing_interval] || sub.billing_interval}` +
      `${review.discount ? ` (after ${review.discount}% discount)` : ''}${review.changeScheduled ? ', the new price you already set' : ''}.`,
    `Invoice goes out ${fmtDate(review.invoiceOn)}, for the period from ${fmtDate(review.renewsOn)}.`,
  ];
  if (review.cost !== null) {
    const paid = review.lastPaid
      ? `you last paid the provider ${money(review.lastPaid.amount)} ${sub.currency} on ${fmtDate(review.lastPaid.paid_at)}${Number(review.lastPaid.amount) !== review.savedCost ? ` (saved cost ${money(review.savedCost)})` : ''}`
      : `provider cost ${money(review.savedCost)} ${sub.currency} (nothing paid yet)`;
    const pct = review.billed > 0 ? Math.round((review.margin / review.billed) * 100) : 0;
    lines.push(`${paid[0].toUpperCase()}${paid.slice(1)}: you keep ${money(review.margin)} ${sub.currency} (${pct}%)${review.margin < 0 ? '. THIS IS A LOSS.' : review.thin ? '. That is thin.' : '.'}`);
  }
  lines.push(`Change the price: ${link(base, `/admin/subscriptions/${sub.id}#change-price`)}`);
  return lines.join('\n    ');
}

// ---------------------------------------------------------------- invoices

// Creates the next renewal invoice if one is due and none is open. Idempotent:
// the database refuses a second live invoice for the same period.
// `force` is the admin pressing "create the invoice now": it skips the automatic
// schedule (the lead window, the auto-invoice switch) but never the guard
// against billing the same period twice.
async function ensureRenewalInvoice(sub, { now = new Date(), base, deps, dryRun = false, force = false } = {}) {
  const d = realDeps(deps);
  if (!force && (!sub.auto_invoice || sub.mode !== 'auto')) return null;
  if (sub.ends_at) return null; // cancelled: nothing more to bill
  if (sub.open_invoice_id) return null;

  if (!force) {
    const leadStart = addDays(sub.paid_through, -Math.max(0, Number(sub.invoice_lead_days) || 0));
    if (toDate(now).getTime() < leadStart.getTime()) return null;
  }

  const periodStart = toDate(sub.paid_through);
  const periodEnd = addIntervalOnDay(periodStart, sub.billing_interval, sub.anchor_day);
  if (dryRun) return { dryRun: true, periodStart, periodEnd };

  // A standing discount comes off every renewal; the subscription's own price is unchanged.
  // Extra charges added since the last renewal go on this invoice, at full price.
  const discount = Math.min(100, Math.max(0, Number(sub.discount_percent) || 0));
  const charges = await db.listUnbilledCharges(sub.id);
  const extras = charges.reduce((sum, charge) => sum + Number(charge.amount), 0);
  const price = priceFor(sub, periodStart);
  const amount = Math.round(price * (1 - discount / 100)) + extras;
  if (amount <= 0) return null; // a 100% discount and nothing extra: nothing to bill

  let invoice;
  try {
    invoice = await db.createInvoice({
      clientId: sub.client_id,
      projectId: sub.project_id,
      clientName: sub.client_name,
      clientEmail: sub.client_email,
      description: `${sub.plan_name} subscription, ${isoDate(periodStart)} to ${isoDate(periodEnd)}${discount ? ` (${discount}% discount)` : ''}${charges.length ? `, plus ${charges.map((c) => `${c.description} ${money(c.amount)}`).join(', ')}` : ''}`,
      amount,
      currency: sub.currency,
      subscriptionId: sub.id,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      dueDate: periodStart.toISOString(),
    });
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) return null; // already invoiced for this period
    throw err;
  }

  await store.addEvent(sub.id, 'invoice_created', `${invoice.invoice_number}, ${money(invoice.amount)} ${invoice.currency}`);
  if (charges.length) await db.markChargesBilled(charges.map((c) => c.id), invoice.id);
  // The first period at a new price makes it the price from now on.
  sub = await promotePriceIfDue(sub, periodStart);
  // Any account credit the client has pays this first; if it covers it all, there is
  // nothing to email about but the receipt.
  const credited = await applyAccountCredit(invoice, { base, deps: d, now });
  if (credited.paid) return invoice;
  const info = computeStage(sub, now);
  const email = noticeEmail('invoice', { sub, info, invoice: await db.getInvoice(invoice.id), base });
  await d.sendEmail({ to: subRecipients(sub), ...email });
  return invoice;
}

// Bills several periods of a subscription in one invoice, with an optional discount for
// paying ahead. Paid on time, the subscription moves on by all of them; paid late, it
// still buys all of them, from the day it is paid.
async function createMultiPeriodInvoice(sub, periods, { discountPercent = 0, base, deps, now = new Date() } = {}) {
  const d = realDeps(deps);
  const count = Number(periods);
  if (!Number.isInteger(count) || count < 2 || count > 24) return { ok: false, reason: 'Choose between 2 and 24 periods.' };
  const discount = Number(discountPercent) || 0;
  if (discount < 0 || discount > 50) return { ok: false, reason: 'The discount must be between 0 and 50 percent.' };
  if (sub.open_invoice_id) return { ok: false, reason: 'There is already an unpaid invoice for this subscription.' };

  const months = (INTERVALS[sub.billing_interval] || 1) * count;
  const periodStart = toDate(sub.paid_through);
  const periodEnd = addMonths(periodStart, months);
  // Each period at the price in force for it: a scheduled change counts from its date.
  let gross = 0;
  for (let index = 0; index < count; index++) gross += priceFor(sub, addMonths(periodStart, (INTERVALS[sub.billing_interval] || 1) * index));
  const amount = Math.round(gross * (1 - discount / 100));
  let invoice;
  try {
    invoice = await db.createInvoice({
      clientId: sub.client_id,
      projectId: sub.project_id,
      clientName: sub.client_name,
      clientEmail: sub.client_email,
      description: `${sub.plan_name} subscription, ${count} periods, ${isoDate(periodStart)} to ${isoDate(periodEnd)}${discount ? ` (${discount}% off)` : ''}`,
      amount,
      currency: sub.currency,
      subscriptionId: sub.id,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      dueDate: periodStart.toISOString(),
      periodMonths: months,
    });
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) return { ok: false, reason: 'That period has already been invoiced.' };
    throw err;
  }
  await store.addEvent(sub.id, 'invoice_created', `${invoice.invoice_number}, ${count} periods, ${money(amount)} ${invoice.currency}`);
  const credited = await applyAccountCredit(invoice, { base, deps: d, now });
  if (!credited.paid) {
    const info = computeStage(sub, now);
    await d.sendEmail({ to: subRecipients(sub), ...noticeEmail('invoice', { sub, info, invoice: await db.getInvoice(invoice.id), base }) });
  }
  return { ok: true, invoice };
}

// Emails an invoice made by hand to the client (and the project's billing contacts).
async function sendInvoiceEmail(invoice, { base, deps } = {}) {
  const d = realDeps(deps);
  const project = invoice.project_id ? await db.getProject(invoice.project_id) : null;
  const what = invoice.description || invoice.invoice_number;
  const due = invoice.due_date ? ` It is due on ${isoDate(invoice.due_date)}.` : '';
  return d.sendEmail({
    to: recipients(invoice.client_email, project && project.billing_emails),
    subject: `Invoice ${invoice.invoice_number}: ${what}`,
    text:
      `Hello ${invoice.client_name},\n\nHere is invoice ${invoice.invoice_number} for ${what}: ${money(balanceOf(invoice))} ${invoice.currency}.${due}` +
      `${base ? `\n\nPay or print it here: ${link(base, `/pay/${invoice.id}`)}${require('./paymentFee').feeNote()}` : ''}${project && project.notice_note ? `\n\n${project.notice_note}` : ''}\n\n${businessName()}`,
  });
}

// ---------------------------------------------------------------- account credit

// Pays what it can of an invoice from the client's account credit. Settles it outright
// when the credit covers it all. Never counted as income: the money was counted when it
// first arrived, and a credit note was never income to begin with.
async function applyAccountCredit(invoice, { base, deps, now = new Date() } = {}) {
  const d = realDeps(deps);
  if (!invoice.client_id || invoice.status !== 'pending') return { used: 0, paid: false };
  const available = await db.creditBalance(invoice.client_id, invoice.currency);
  const owed = balanceOf(invoice);
  const use = Math.min(available, owed);
  if (use <= 0) return { used: 0, paid: false };

  const used = await db.drawCreditOntoInvoice(invoice, use, now);
  if (!used) return { used: 0, paid: false };
  const updated = await db.getInvoice(invoice.id);
  if (updated.subscription_id) {
    await store.addEvent(updated.subscription_id, 'credit_used', `${money(used)} ${updated.currency} of account credit on ${updated.invoice_number}`);
  }
  if (balanceOf(updated) === 0) {
    await recordPayment(updated, `CREDIT-${Date.now()}`, { base, via: 'credit', paidAt: now, deps: d });
    return { used, paid: true };
  }
  return { used, paid: false };
}

// Credit given to a client (a goodwill credit note, a correction). It pays their open
// invoices oldest first, then waits for the next one.
async function addCreditNote(clientRecord, amount, reason, { currency, base, deps, now = new Date() } = {}) {
  const d = realDeps(deps);
  const why = (reason || '').trim();
  if (!(amount > 0)) return { ok: false, reason: 'Enter an amount above zero.' };
  if (why.length < 3) return { ok: false, reason: 'Write a short reason.' };
  const cur = currency || process.env.DEFAULT_CURRENCY || 'GHS';
  await db.addCredit({ clientId: clientRecord.id, amount, currency: cur, kind: 'credit_note', note: why, at: now });
  const open = (await db.listInvoicesByClient(clientRecord.id))
    .filter((invoice) => invoice.status === 'pending' && invoice.currency === cur)
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  for (const invoice of open) {
    if ((await db.creditBalance(clientRecord.id, cur)) <= 0) break;
    await applyAccountCredit(invoice, { base, deps: d, now });
  }
  await d.sendEmail({
    to: clientRecord.email,
    subject: 'Credit added to your account',
    text: `Hello ${clientRecord.name},\n\nWe have added ${money(amount)} ${cur} of credit to your account (${why}). It is used automatically on your invoices. Your credit balance is now ${money(await db.creditBalance(clientRecord.id, cur))} ${cur}.\n\n${businessName()}`,
  });
  return { ok: true, balance: await db.creditBalance(clientRecord.id, cur) };
}

// Money that arrived for an invoice, of whatever size: less than owed is a part payment,
// exactly owed settles it, more settles it and keeps the rest as account credit.
async function settleIncoming(invoice, received, reference, { via = 'paystack', note, paidAt, base, deps } = {}) {
  const d = realDeps(deps);
  const owed = balanceOf(invoice);
  if (!(received > 0)) return { ok: false };
  if (received < owed) {
    const added = await db.addPartPayment(invoice.id, received, note || (via === 'manual' ? null : 'paid via Paystack'), paidAt || new Date(), via === 'manual' ? null : reference);
    if (!added) return { ok: false };
    const updated = await db.getInvoice(invoice.id);
    const left = balanceOf(updated);
    if (updated.subscription_id) {
      await store.addEvent(updated.subscription_id, 'part_paid', `${updated.invoice_number}, ${money(received)} ${updated.currency}, ${money(left)} still owed`);
    }
    await d.sendEmail(receiptEmail(updated, { received, balance: left, base }));
    await d.sendAdminEmail({
      subject: `Part payment on ${updated.invoice_number}`,
      text: `${updated.invoice_number}: ${money(received)} ${updated.currency} from ${updated.client_name}${note ? ` (${note})` : ''}. ${money(left)} ${updated.currency} still owed.`,
    });
    return { ok: true, full: false, balance: left };
  }
  const result = await recordPayment(invoice, reference, { base, via, note, paidAt, deps: d });
  if (result.justPaid && received > owed && invoice.client_id) {
    const extra = received - owed;
    await db.logOverpayment(invoice, extra, paidAt || new Date());
    await d.sendEmail({
      to: invoice.client_email,
      subject: `Extra payment kept as credit`,
      text: `Hello ${invoice.client_name},\n\nYou paid ${money(extra)} ${invoice.currency} more than ${invoice.invoice_number} needed. We have kept it as credit on your account, and it will be used automatically on your next invoice.\n\n${businessName()}`,
    });
  }
  return { ok: result.justPaid, full: true, ...result };
}

// ---------------------------------------------------------------- refunds

// Gives money back on a paid invoice, optionally through Paystack. A full refund of a
// renewal takes back the time that payment bought; a partial one is only money.
async function refundInvoice(invoice, amount, reason, { throughPaystack = false, base, deps, now = new Date() } = {}) {
  const d = realDeps(deps);
  const why = (reason || '').trim();
  if (why.length < 3) return { ok: false, reason: 'Write a short reason for the refund.' };
  if (invoice.status !== 'paid' || invoice.waived_reason) return { ok: false, reason: 'Only a paid invoice can be refunded.' };
  const refundable = invoice.amount - (Number(invoice.refunded_amount) || 0);
  if (!(amount > 0) || amount > refundable) return { ok: false, reason: `You can refund up to ${money(refundable)} ${invoice.currency}.` };

  if (throughPaystack) {
    const reference = invoice.paystack_reference;
    if (!reference || /^(MANUAL|PART|CREDIT|WAIVED)-/.test(reference)) {
      return { ok: false, reason: 'This invoice was not paid through Paystack. Refund it by hand, then record it here without Paystack.' };
    }
    try {
      await d.refundTransaction(reference, amount);
    } catch (err) {
      return { ok: false, reason: `Paystack refused the refund: ${err.message}` };
    }
  }

  const done = await db.addRefund(invoice.id, amount, why, now);
  if (!done) return { ok: false, reason: 'That invoice changed in the meantime. Reload and try again.' };
  const updated = await db.getInvoice(invoice.id);
  let rolledBack = null;
  if (updated.status === 'refunded' && updated.subscription_id) {
    rolledBack = await store.rollBackPayment(updated.id);
    if (rolledBack) {
      const after = computeStage(rolledBack.subscription, now).stage;
      await store.addEvent(updated.subscription_id, 'refunded', `${updated.invoice_number} refunded (${why}), now paid through ${isoDate(rolledBack.subscription.paid_through)}`);
      await store.updateSubscription(updated.subscription_id, { last_stage: after });
    }
  } else if (updated.subscription_id) {
    await store.addEvent(updated.subscription_id, 'refunded', `${money(amount)} ${updated.currency} of ${updated.invoice_number} refunded (${why})`);
  }
  await d.sendEmail({
    to: updated.client_email,
    subject: `Refund for ${updated.invoice_number}`,
    text: `Hello ${updated.client_name},\n\nWe have refunded ${money(amount)} ${updated.currency} for ${updated.invoice_number} (${why}).${throughPaystack ? ' It goes back to the card or account you paid with, which can take a few working days.' : ''}\n\n${businessName()}`,
  });
  await d.sendAdminEmail({
    subject: `Refund on ${updated.invoice_number}`,
    text: `${money(amount)} ${updated.currency} refunded on ${updated.invoice_number} for ${updated.client_name}${throughPaystack ? ' through Paystack' : ' (recorded by hand)'}: ${why}.${rolledBack ? ` The subscription is now paid through ${isoDate(rolledBack.subscription.paid_through)}.` : ''}`,
  });
  return { ok: true, invoice: updated, rolledBack };
}

// ---------------------------------------------------------------- payments

// Every way an invoice can become paid (the browser coming back from Paystack,
// the webhook, the job double-checking with Paystack, an admin marking it paid
// by hand) goes through here, so they all behave the same.
async function recordPayment(invoice, reference, { base, via = 'paystack', note, paidAt, fees = 0, feeCollected = 0, deps } = {}) {
  const d = realDeps(deps);
  const manual = via === 'manual';
  // The moment the money really arrived. A delayed webhook must not turn a
  // payment made inside the grace period into a late one.
  const when = paidAt ? toDate(paidAt) : new Date();
  let justPaid;
  try {
    justPaid = manual ? await db.markPaidManually(invoice.id, note, when) : await db.markPaid(invoice.id, reference, when);
  } catch (err) {
    // A payment for an invoice that was canceled and then issued again for the
    // same period. The money is real but the books need a human to decide.
    if (!/UNIQUE/i.test(err.message)) throw err;
    // The same Paystack charge already settled a different invoice: never count it twice.
    if (/paystack_reference/i.test(err.message)) {
      await d.sendAdminEmail({
        subject: `Payment reference reused: ${invoice.invoice_number}`,
        text: `Paystack reference ${reference} already paid another invoice, so it was NOT applied to ${invoice.invoice_number}. If this was not you testing, someone may be trying to reuse a payment. Check Paystack.`,
      });
      return { justPaid: false, applied: null, conflict: true };
    }
    await d.sendAdminEmail({
      subject: `Payment needs attention: ${invoice.invoice_number}`,
      text: `${money(invoice.amount)} ${invoice.currency} arrived (reference ${reference}) for ${invoice.invoice_number}, which was canceled and replaced by a newer invoice for the same period. Please check Paystack and sort out which invoice it belongs to.`,
    });
    return { justPaid: false, applied: null, conflict: true };
  }
  if (!justPaid) return { justPaid: false, applied: null };

  // Paystack's fee is your expense; the online payment fee the client paid on top is income.
  if (fees > 0) await db.logPaymentFee(invoice, fees, when);
  if (feeCollected > 0) await db.logPaymentFeeCollected(invoice, feeCollected, when);
  const how = manual
    ? `marked paid manually${note ? ` (${note})` : ''}`
    : via === 'credit'
      ? 'paid from account credit'
      : `paid via Paystack${via === 'reconcile' ? ' (found by the daily check)' : ''}`;
  await d.sendAdminEmail({
    subject: `Invoice ${invoice.invoice_number} paid`,
    text: `${invoice.invoice_number}: ${money(invoice.amount)} ${invoice.currency} from ${invoice.client_name}, ${how}.`,
  });

  // A renewal's receipt comes from finishSubscriptionPayment, with the new paid-through date.
  // Anything else gets its receipt here.
  if (!invoice.subscription_id) {
    await d.sendEmail(receiptEmail(invoice, { received: balanceOf(invoice), balance: 0, base }));
  }

  const applied = invoice.subscription_id ? await finishSubscriptionPayment(invoice.id, { now: when, base, deps: d }) : null;
  await remindToPayProvider(invoice, { base, deps: d });
  return { justPaid: true, applied };
}

// The client has paid for something you buy from a provider: now it is your turn. A
// renewal of a subscription with a provider cost, or a one-time invoice marked "pass on".
// Never stops the payment being recorded.
async function remindToPayProvider(invoice, { base, deps } = {}) {
  try {
    const d = realDeps(deps);
    let line = null;
    if (invoice.subscription_id) {
      const sub = await store.getSubscription(invoice.subscription_id);
      if (sub && Number(sub.provider_cost) > 0 && Number(sub.client_pays_provider) !== 1) {
        line = `Pay ${sub.provider_name || 'the provider'} ${money(sub.provider_cost)} ${sub.currency} for ${sub.plan_name}.`;
      }
    } else if (Number(invoice.pass_on) === 1) {
      line = `Pay the provider for "${invoice.description || invoice.invoice_number}".`;
    }
    if (!line) return;
    const link = base ? `${base.replace(/\/$/, '')}/admin/running-costs` : '/admin/running-costs';
    await d.sendAdminEmail({
      subject: `${invoice.client_name} paid: now pay the provider`,
      text:
        `${invoice.client_name} paid ${invoice.invoice_number} (${money(invoice.amount)} ${invoice.currency}). ${line}\n\n` +
        `Tick it off once it is paid: ${link}\nYou are reminded in the daily summary until then.`,
    });
  } catch (err) {
    console.error('Could not send the pay-the-provider reminder:', err.message);
  }
}

// Part of an invoice paid outside Paystack. The invoice stays open, and anything it holds
// back stays held back, until the rest arrives. An amount that covers the whole balance
// is a full payment and is recorded as one.
async function recordPartPayment(invoice, amount, { base, note, paidAt, deps } = {}) {
  const d = realDeps(deps);
  const balance = balanceOf(invoice);
  if (!(amount > 0)) return { ok: false, reason: 'Enter an amount above zero.' };
  if (invoice.status !== 'pending') return { ok: false, reason: 'Only an unpaid invoice can take a payment.' };
  if (amount >= balance) {
    // The whole balance, or more: settled, and anything extra kept as account credit.
    const result = await settleIncoming(invoice, amount, null, { via: 'manual', note, paidAt, base, deps: d });
    return { ...result, ok: true, full: true };
  }

  const added = await db.addPartPayment(invoice.id, amount, note, paidAt || new Date());
  if (!added) return { ok: false, reason: 'That invoice changed in the meantime. Reload and try again.' };

  const updated = await db.getInvoice(invoice.id);
  const left = balanceOf(updated);
  if (updated.subscription_id) {
    await store.addEvent(updated.subscription_id, 'part_paid', `${updated.invoice_number}, ${money(amount)} ${updated.currency}, ${money(left)} still owed`);
  }
  await d.sendEmail(receiptEmail(updated, { received: amount, balance: left, base }));
  await d.sendAdminEmail({
    subject: `Part payment on ${updated.invoice_number}`,
    text: `${updated.invoice_number}: ${money(amount)} ${updated.currency} from ${updated.client_name}${note ? ` (${note})` : ''}. ${money(left)} ${updated.currency} still owed.`,
  });
  return { ok: true, full: false, balance: left };
}

// Lets an invoice go without payment. A renewal moves its subscription on exactly as a
// payment would; a one-time item simply stops counting. Never logged as income.
async function waiveInvoice(invoice, reason, { base, at = new Date(), deps } = {}) {
  const d = realDeps(deps);
  const why = (reason || '').trim();
  if (!why) return { ok: false, reason: 'Say why it is being waived.' };
  const done = await db.waiveInvoice(invoice.id, why, at);
  if (!done) return { ok: false, reason: 'Only an unpaid invoice can be waived.' };

  if (invoice.subscription_id) await store.addEvent(invoice.subscription_id, 'waived', `${invoice.invoice_number}: ${why}`);
  await d.sendAdminEmail({
    subject: `Invoice ${invoice.invoice_number} waived`,
    text: `${invoice.invoice_number} (${money(balanceOf(invoice))} ${invoice.currency} outstanding) for ${invoice.client_name} was waived: ${why}.`,
  });
  const applied = invoice.subscription_id ? await finishSubscriptionPayment(invoice.id, { now: at, base, deps: d }) : null;
  return { ok: true, applied };
}

// Moves the subscription forward after its invoice is paid, then tells the
// client. Returns null when there is nothing to do (not a subscription invoice,
// or it was already applied by someone else).
async function finishSubscriptionPayment(invoiceId, { now = new Date(), base, deps } = {}) {
  const d = realDeps(deps);
  const result = await store.applyPayment(invoiceId);
  if (!result) return null;

  const { subscription: sub, previous, invoice } = result;
  const before = computeStage(previous, now).stage;
  const after = computeStage(sub, now);

  await store.addEvent(sub.id, 'paid', `${invoice.invoice_number}, now paid through ${isoDate(sub.paid_through)}`);
  if (before !== after.stage || previous.last_stage !== after.stage) {
    await store.updateSubscription(sub.id, { last_stage: after.stage });
    if (before !== after.stage) await store.addEvent(sub.id, 'stage_changed', `${before} to ${after.stage}`);
  }

  const restored = before !== 'active' && after.stage === 'active';
  const opening = invoice.waived_reason
    ? `We have waived ${invoice.invoice_number} for ${sub.plan_name}, so there is nothing to pay for this period. `
    : `Thank you, we have received ${money(invoice.amount)} ${invoice.currency} for ${sub.plan_name}. `;
  const text =
    `Hello ${sub.client_name},\n\n${opening}` +
    `You are paid through ${isoDate(sub.paid_through)}.` +
    (restored ? ' Everything is back to normal.' : '') +
    `\n\n${businessName()}`;
  await d.sendEmail({ to: subRecipients(sub), subject: restored ? `${sub.plan_name} is back to normal` : `Payment received for ${sub.plan_name}`, text });
  return { subscription: sub, restored, before, after: after.stage };
}

// ---------------------------------------------------------------- daily job

// `now` is a parameter so the whole job can be rehearsed for any date, and
// `dryRun` reports what it would do without doing any of it.
async function runDaily({ now = new Date(), base, dryRun = false, scheduled = false, deps } = {}) {
  const d = realDeps(deps);
  const summary = {
    at: toDate(now).toISOString(),
    dryRun,
    reconciled: [],
    applied: [],
    invoicesCreated: [],
    notices: [],
    stageChanges: [],
    suspended: [],
    silentApps: [],
    errors: [],
  };
  // Quiet hours hold reminders from a run started at night by hand. The scheduled morning
  // run is the one that sends them, so it is never held, whatever the window says.
  const quiet = !dryRun && !scheduled && inQuietHours(now);

  if (!dryRun) {
    // 1. A client may have paid at Paystack while our webhook never arrived.
    //    Ask Paystack, so nobody stays blocked over a lost message.
    const since = addDays(now, -30).toISOString();
    const bundlesChecked = new Set();
    for (const invoice of await store.listPendingForReconcile({ sinceIso: since })) {
      // Paid together with others: settle the whole charge once, see bundle.js.
      if (require('./bundle').isBundleReference(invoice.last_reference)) {
        if (bundlesChecked.has(invoice.last_reference)) continue;
        bundlesChecked.add(invoice.last_reference);
        try {
          const data = await d.verifyTransaction(invoice.last_reference);
          const result = await require('./bundle').settleBundle(invoice.last_reference, data, { base, via: 'reconcile', recordPayment });
          if (result.settled) summary.reconciled.push(invoice.last_reference);
        } catch (err) {
          if (!/not found/i.test(err.message)) summary.errors.push(`verify ${invoice.last_reference}: ${err.message}`);
        }
        continue;
      }
      try {
        const data = await d.verifyTransaction(invoice.last_reference);
        if (data.status === 'success' && require('./paymentFee').paysExactly(data, balanceOf(invoice))) {
          const result = await recordPayment(invoice, invoice.last_reference, { base, via: 'reconcile', paidAt: data.paid_at, fees: data.fees, feeCollected: require('./paymentFee').feeIn(data), deps: d });
          if (result.justPaid) summary.reconciled.push(invoice.invoice_number);
        }
      } catch (err) {
        // An abandoned checkout is "not found" at Paystack. That is normal, not a fault.
        if (!/not found/i.test(err.message)) summary.errors.push(`verify ${invoice.invoice_number}: ${err.message}`);
      }
    }

    // 2. Paid invoices whose subscription was never extended (the process
    //    stopped between marking it paid and extending).
    for (const invoice of await store.listPaidUnapplied()) {
      try {
        const result = await finishSubscriptionPayment(invoice.id, { now, base, deps: d });
        if (result) summary.applied.push(invoice.invoice_number);
      } catch (err) {
        summary.errors.push(`apply ${invoice.invoice_number}: ${err.message}`);
      }
    }
  }

  // 2b. Paid invoices whose income was never booked (interrupted), and emails that failed.
  if (!dryRun) {
    summary.booked = [];
    for (const row of await db.listPaidUnbooked()) {
      try {
        if (await db.bookPaidInvoice(row.id)) summary.booked.push(row.id);
      } catch (err) {
        summary.errors.push(`book ${row.id}: ${err.message}`);
      }
    }
    summary.emailsRetried = 0;
    summary.emailsStillFailing = 0;
    for (const failed of await db.listUnsentEmails(50)) {
      if (Number(failed.attempts) >= 6) {
        summary.emailsStillFailing += 1;
        continue;
      }
      const sent = await mailer.sendEmail({ to: failed.to_address, subject: failed.subject, text: failed.body }, { retrying: true });
      await db.markEmailRetry(failed.id, { sent });
      if (sent) summary.emailsRetried += 1;
      else summary.emailsStillFailing += 1;
    }
    if (summary.emailsStillFailing) summary.errors.push(`${summary.emailsStillFailing} email(s) still cannot be sent: see Reports`);
  }

  // 3. Pauses whose end date has come: back on the schedule, paid time intact.
  if (!dryRun) {
    for (const sub of await store.listSubscriptions()) {
      if (sub.mode === 'paused' && sub.pause_until && toDate(sub.pause_until).getTime() <= toDate(now).getTime()) {
        try {
          await resumeSubscription(sub, { now });
          summary.stageChanges.push(`${sub.client_name} / ${sub.plan_name}: pause ended`);
        } catch (err) {
          summary.errors.push(`resume ${sub.plan_name}: ${err.message}`);
        }
      }
    }
  }

  // 4. Each subscription on its own, so one bad row can't stop the rest.
  for (const sub of await store.listSubscriptions()) {
    const label = `${sub.client_name} / ${sub.plan_name}`;
    try {
      const info = computeStage(sub, now);

      if (sub.last_stage !== info.stage) {
        summary.stageChanges.push(`${label}: ${sub.last_stage || 'new'} to ${info.stage}`);
        if (info.stage === 'suspended' && !info.ended) summary.suspended.push(`${sub.project_name || label} (${sub.plan_name})`);
        if (!dryRun) {
          await store.updateSubscription(sub.id, { last_stage: info.stage });
          await store.addEvent(sub.id, 'stage_changed', `${sub.last_stage || 'new'} to ${info.stage}`, toDate(now).toISOString());
        }
      }

      const created = await ensureRenewalInvoice(sub, { now, base, deps: d, dryRun });
      if (created) summary.invoicesCreated.push(created.invoice_number || `${label} (would create)`);

      const kind = currentNotice(sub, info, now);
      if (!kind) continue;
      if (quiet) {
        summary.notices.push(`${label}: ${kind} (held for quiet hours)`);
        continue;
      }
      if (dryRun) {
        summary.notices.push(`${label}: ${kind} (would send)`);
        continue;
      }
      const periodKey = sub.paid_through;
      if (!(await store.claimNotice(sub.id, periodKey, kind, toDate(now)))) continue;

      const invoice = created && !created.dryRun ? created : sub.open_invoice_id ? await db.getInvoice(sub.open_invoice_id) : null;
      const sent = await d.sendEmail({ to: subRecipients(sub), ...noticeEmail(kind, { sub, info, invoice, base }) });
      if (sent && SMS_KINDS.includes(kind) && sub.project_sms_numbers) {
        const owed = invoice ? balanceOf(invoice) : sub.amount;
        const texted = await d.sendSms({
          to: sub.project_sms_numbers,
          message: noticeSms(kind, { name: sub.plan_name, amount: money(owed), currency: sub.currency, payLink: invoice ? link(base, `/pay/${invoice.id}`) : null }),
        });
        if (texted) await store.addEvent(sub.id, 'sms_sent', kind);
      }
      if (sent) {
        summary.notices.push(`${label}: ${kind}`);
        await store.addEvent(sub.id, 'notice_sent', kind);
      } else {
        await store.releaseNotice(sub.id, periodKey, kind); // try again tomorrow
      }
    } catch (err) {
      summary.errors.push(`${label}: ${err.message}`);
    }
  }

  // 4. One-time items: the same reminders, each once. One that may not limit the project
  //    is only ever called due or overdue, never "paused".
  for (const invoice of await db.listOpenOneTimeInvoices()) {
    const label = `${invoice.client_name} / ${invoice.description || invoice.invoice_number}`;
    try {
      const info = computeStage(oneTimeAsSubscription(invoice), now);
      let kind = currentNotice({}, info, now);
      if (!kind) continue;
      if (quiet) {
        summary.notices.push(`${label}: ${kind} (held for quiet hours)`);
        continue;
      }
      if (!isBlockingOneTime(invoice) && ['grace_final', 'restricted', 'suspended'].includes(kind)) kind = 'overdue';
      if (dryRun) {
        summary.notices.push(`${label}: ${kind} (would send)`);
        continue;
      }
      if (!(await db.claimInvoiceNotice(invoice.id, kind, toDate(now)))) continue;
      const project = invoice.project_id ? await db.getProject(invoice.project_id) : null;
      const email = oneTimeNoticeEmail(kind, { invoice, info, base });
      if (project && project.notice_note) email.text = email.text.replace(/\n\n([^\n]*)$/, `\n\n${project.notice_note}\n\n$1`);
      const sent = await d.sendEmail({ to: recipients(invoice.client_email, project && project.billing_emails), ...email });
      if (sent && SMS_KINDS.includes(kind) && project && project.sms_numbers && isBlockingOneTime(invoice)) {
        await d.sendSms({
          to: project.sms_numbers,
          message: noticeSms(kind, { name: invoice.description || invoice.invoice_number, amount: money(balanceOf(invoice)), currency: invoice.currency, payLink: link(base, `/pay/${invoice.id}`) }),
        });
      }
      if (sent) summary.notices.push(`${label}: ${kind}`);
      else await db.releaseInvoiceNotice(invoice.id, kind);
    } catch (err) {
      summary.errors.push(`${label}: ${err.message}`);
    }
  }

  // 5. Apps that should be checking in but have gone quiet: down, or someone removed the check.
  try {
    const quietSince = addDays(now, -3).getTime();
    const seen = new Set();
    for (const sub of await store.listSubscriptions()) {
      if (!sub.project_id || seen.has(sub.project_id)) continue;
      if (computeStage(sub, now).exempt) continue;
      const last = sub.project_last_seen_at ? toDate(sub.project_last_seen_at).getTime() : null;
      const created = toDate(sub.created_at).getTime();
      if ((last === null && created < quietSince) || (last !== null && last < quietSince)) {
        seen.add(sub.project_id);
        summary.silentApps.push(`${sub.project_name}: ${last === null ? 'has never checked in' : `last checked in ${isoDate(new Date(last))}`}`);
      }
    }
  } catch (err) {
    summary.errors.push(`check-ins: ${err.message}`);
  }

  // 5b. Provider bills you need to pay in the next three days (or already overdue).
  summary.providerBills = [];
  try {
    const { providerBills } = require('./runningCosts');
    for (const bill of await providerBills(now)) {
      if (bill.days <= 3) {
        summary.providerBills.push(`${bill.sub.provider_name || 'Provider'}: ${money(bill.cost)} ${bill.sub.currency} for ${bill.sub.client_name} / ${bill.sub.plan_name}, ${bill.days < 0 ? `${-bill.days} day(s) overdue` : `due ${bill.due}`}${bill.covered ? '' : ' (client has not paid you yet)'}`);
      }
    }
    // Paid by the client, provider not paid yet: every day until it is ticked off.
    for (const invoice of await db.listPassOnWaiting()) {
      summary.providerBills.push(`${invoice.client_name} paid ${invoice.invoice_number} (${invoice.description || 'one-time'}) on ${String(invoice.paid_at).slice(0, 10)}: pay the provider, then tick it off on Running costs`);
    }
  } catch (err) {
    summary.errors.push(`provider bills: ${err.message}`);
  }

  // 5c. Renewal invoices about to go out on their own: a chance to check the price first,
  //     each one asked about once per period, in one email.
  summary.priceReviews = [];
  try {
    const asking = [];
    for (const review of await priceReviews(now)) {
      const label = `${review.sub.client_name} / ${review.sub.plan_name}: ${money(review.billed)} ${review.sub.currency}, invoice ${fmtDate(review.invoiceOn)}${review.thin ? (review.margin < 0 ? ' (LOSS)' : ' (thin margin)') : ''}`;
      if (dryRun) {
        summary.priceReviews.push(`${label} (would ask)`);
        continue;
      }
      if (await store.claimNotice(review.sub.id, review.sub.paid_through, 'price_review', toDate(now))) asking.push({ review, label });
    }
    if (asking.length) {
      const losses = asking.filter((a) => a.review.margin !== null && a.review.margin < 0).length;
      const sent = await d.sendAdminEmail({
        subject: `Check ${asking.length === 1 ? 'a price' : `${asking.length} prices`} before renewal invoices go out${losses ? ` (${losses} at a loss)` : ''}`,
        text:
          `These renewal invoices go out on their own in the next few days. If a price should change (the cedi has moved, or your provider now costs more), change it before then: the client is told, and the invoice uses the new price.\n\n` +
          asking.map((a) => `  - ${priceReviewText(a.review, base)}`).join('\n\n') +
          `\n\nNothing to change? Do nothing: the invoices go out as usual. If one has already gone out, changing the price still updates it while it is unpaid.`,
      });
      for (const a of asking) {
        if (sent) {
          summary.priceReviews.push(a.label);
          await store.addEvent(a.review.sub.id, 'price_review_sent', `asked to check ${money(a.review.billed)} ${a.review.sub.currency} before the invoice on ${isoDate(a.review.invoiceOn)}`);
        } else {
          await store.releaseNotice(a.review.sub.id, a.review.sub.paid_through, 'price_review'); // try again tomorrow
        }
      }
    }
  } catch (err) {
    summary.errors.push(`price check: ${err.message}`);
  }

  // 6. A project that just stopped is urgent: its own email, not a line in the summary.
  if (summary.suspended.length && !dryRun) {
    await d.sendAdminEmail({
      subject: `Paused for non-payment: ${summary.suspended.join(', ')}`,
      text: `These apps have just been paused for the public because a payment is long overdue:\n\n${summary.suspended.map((item) => `  - ${item}`).join('\n')}\n\nPayouts and refunds still work. They come back as soon as the payment is recorded.`,
    });
  }

  // 7. One short email to the admin, only when something actually happened.
  const interesting =
    summary.reconciled.length || summary.applied.length || summary.invoicesCreated.length || summary.stageChanges.length || summary.errors.length || summary.silentApps.length || summary.providerBills.length;
  if (interesting && !dryRun) {
    const lines = [
      ['Payments found by the daily check', summary.reconciled],
      ['Payments applied late', summary.applied],
      ['Renewal invoices created', summary.invoicesCreated],
      ['Stage changes', summary.stageChanges],
      ['Reminders sent', summary.notices],
      ['Apps not checking in', summary.silentApps],
      ['Pay your providers', summary.providerBills],
      ['Prices to check before invoices go out', summary.priceReviews],
      ['Problems', summary.errors],
    ]
      .filter(([, items]) => items.length)
      .map(([title, items]) => `${title}:\n${items.map((item) => `  - ${item}`).join('\n')}`);
    await d.sendAdminEmail({ subject: 'Subscriptions: daily summary', text: lines.join('\n\n') });
  }

  return summary;
}

// ---------------------------------------------------------------- the licence

// What a client app is told about ITS project: every subscription it has, every invoice
// still waiting, and where it stands overall (the worst of its subscriptions). Unsigned:
// the caller signs it (licensing/token.js) so this stays testable without any key.
function licensePayload(project, { subs, invoices = [], now = new Date(), base } = {}) {
  // One-time items allowed to limit the project count exactly like a subscription would.
  const items = [...subs, ...invoices.filter(isBlockingOneTime).map(oneTimeAsSubscription)];
  const aggregate = aggregateProject(items, now);
  return buildProjectLicensePayload(project, aggregate, { clientName: project.client_name, now, invoices, base });
}

// For the screens: the stage plus a plain label.
function describe(sub, now = new Date()) {
  const info = computeStage(sub, now);
  const days = Math.ceil(info.daysUntilDue);
  let label;
  if (info.ended) label = info.stage === 'suspended' ? 'Ended, app paused' : 'Ended';
  else if (info.exempt) label = sub.mode === 'paused' ? 'Paused' : 'Exempt';
  else if (info.stage === 'active') label = days <= 30 ? `Due in ${days} day${days === 1 ? '' : 's'}` : 'Paid up';
  else {
    // Whole days since it fell due: 40.3 days late reads as 40, not 41.
    const late = Math.floor(-info.daysUntilDue);
    label = `${late} day${late === 1 ? '' : 's'} overdue`;
  }
  if (!info.ended && sub.ends_at) label += `, ends ${isoDate(sub.ends_at)}`;
  if (sub.trial_until && toDate(now).getTime() < toDate(sub.trial_until).getTime() && !info.exempt) label = `Free trial, ends ${isoDate(sub.trial_until)}`;
  if (sub.mode === 'paused' && sub.pause_until) label = `Paused until ${isoDate(sub.pause_until)}`;
  return { ...info, label, stageClass: info.exempt ? 'exempt' : info.stage };
}

// ---------------------------------------------------------------- cancel and reactivate

// Ends a subscription, now or when its paid time runs out. 'release': the client no longer
// needs it, so it stops counting and never limits the app. 'pause': the app itself is
// being cancelled, so it stops. An optional final invoice bills anything still owed.
async function cancelSubscription(sub, { when = 'term_end', effect = 'release', finalAmount = 0, reason, base, deps, now = new Date() } = {}) {
  const d = realDeps(deps);
  const why = (reason || '').trim();
  if (why.length < 3) return { ok: false, reason: 'Write a short reason, so you remember why.' };
  if (!['term_end', 'now'].includes(when) || !['release', 'pause'].includes(effect)) return { ok: false, reason: 'Choose when it ends and what happens then.' };
  if (sub.ends_at) return { ok: false, reason: 'It is already cancelled. Reactivate it first to change that.' };

  const termEnd = effectiveDueAt(sub);
  const endsAt = when === 'now' || termEnd.getTime() <= toDate(now).getTime() ? toDate(now) : termEnd;
  await store.updateSubscription(sub.id, { mode: 'canceled', ends_at: endsAt.toISOString(), end_effect: effect });
  // Ending now: the renewal waiting to be paid is no longer owed.
  if (endsAt.getTime() <= toDate(now).getTime() && sub.open_invoice_id) await db.cancelInvoice(sub.open_invoice_id);

  let finalInvoice = null;
  if (finalAmount > 0) {
    finalInvoice = await db.createInvoice({
      clientId: sub.client_id,
      projectId: sub.project_id,
      clientName: sub.client_name,
      clientEmail: sub.client_email,
      description: `${sub.plan_name}: final invoice on cancellation`,
      amount: finalAmount,
      currency: sub.currency,
      dueDate: addDays(now, 7).toISOString(),
    });
    await applyAccountCredit(finalInvoice, { base, deps: d, now });
  }
  await store.addEvent(sub.id, 'canceled', `ends ${isoDate(endsAt)}, then ${effect === 'pause' ? 'the app pauses' : 'it stops counting'}${finalInvoice ? `, final invoice ${finalInvoice.invoice_number}` : ''}. ${why}`);
  const finalLine = finalInvoice ? ` A final invoice of ${money(finalAmount)} ${sub.currency} is waiting: ${link(base, `/pay/${finalInvoice.id}`) || finalInvoice.invoice_number}` : '';
  await d.sendEmail({
    to: subRecipients(sub),
    subject: `${sub.plan_name} cancelled`,
    text: `Hello ${sub.client_name},\n\nYour ${sub.plan_name} subscription is cancelled and ends on ${isoDate(endsAt)}. No further renewal invoices will be sent.${finalLine}\n\n${businessName()}`,
  });
  return { ok: true, endsAt, finalInvoice };
}

// Brings a cancelled or ended subscription back. Either from a date already paid up to,
// or billed from today; an optional reactivation fee is invoiced on its own.
async function reactivateSubscription(sub, { paidThrough = null, billNow = false, fee = 0, reason, base, deps, now = new Date() } = {}) {
  const d = realDeps(deps);
  const why = (reason || '').trim();
  if (why.length < 3) return { ok: false, reason: 'Write a short reason, so you remember why.' };
  if (sub.mode !== 'canceled' && !sub.ends_at) return { ok: false, reason: 'It is not cancelled.' };
  if (!paidThrough && !billNow) return { ok: false, reason: 'Give the date it is paid up to, or bill it from today.' };

  const from = paidThrough ? toDate(paidThrough) : toDate(now);
  await store.updateSubscription(sub.id, { mode: 'auto', ends_at: null, end_effect: null, paid_through: from.toISOString(), courtesy_until: null });
  await store.addEvent(sub.id, 'reactivated', `paid through ${isoDate(from)}${fee > 0 ? `, fee ${money(fee)} ${sub.currency}` : ''}. ${why}`);

  if (fee > 0) {
    const feeInvoice = await db.createInvoice({
      clientId: sub.client_id,
      projectId: sub.project_id,
      clientName: sub.client_name,
      clientEmail: sub.client_email,
      description: `${sub.plan_name}: reactivation`,
      amount: fee,
      currency: sub.currency,
      dueDate: toDate(now).toISOString(),
    });
    await applyAccountCredit(feeInvoice, { base, deps: d, now });
  }
  const fresh = await store.getSubscription(sub.id);
  if (billNow) await ensureRenewalInvoice(fresh, { now, base, deps: d, force: true });
  return { ok: true, subscription: await store.getSubscription(sub.id) };
}

// A break with an end date: nothing is billed or limited meanwhile, and whatever time was
// already paid for is still there afterwards. Overdue debt is not wiped by a pause.
async function pauseSubscription(sub, { until, reason, now = new Date() } = {}) {
  const why = (reason || '').trim();
  if (why.length < 3) return { ok: false, reason: 'Write a short reason, so you remember why.' };
  if (!until || toDate(until).getTime() <= toDate(now).getTime()) return { ok: false, reason: 'Choose a date in the future to resume on.' };
  if (sub.mode !== 'auto') return { ok: false, reason: 'Only an active subscription can be paused.' };
  await store.updateSubscription(sub.id, { mode: 'paused', paused_at: toDate(now).toISOString(), pause_until: toDate(until).toISOString() });
  await store.addEvent(sub.id, 'paused', `until ${isoDate(until)}. ${why}`);
  return { ok: true };
}

async function resumeSubscription(sub, { now = new Date(), why = 'pause ended' } = {}) {
  if (sub.mode !== 'paused') return { ok: false, reason: 'It is not paused.' };
  const at = toDate(now);
  let paidThrough = toDate(sub.paid_through);
  if (sub.paused_at) {
    const remaining = paidThrough.getTime() - toDate(sub.paused_at).getTime();
    if (remaining > 0) paidThrough = new Date(at.getTime() + remaining);
  }
  await store.updateSubscription(sub.id, { mode: 'auto', paused_at: null, pause_until: null, paid_through: paidThrough.toISOString() });
  await store.addEvent(sub.id, 'resumed', `${why}, now paid through ${isoDate(paidThrough)}`);
  return { ok: true, paidThrough };
}

// The daily job, with a record of each run so a job that stopped is noticed.
async function runDailyRecorded(options = {}) {
  if (options.dryRun) return runDaily(options);
  const runId = await db.startJobRun('daily');
  try {
    const summary = await runDaily(options);
    await db.finishJobRun(runId, { ok: summary.errors.length === 0, summary, error: summary.errors.join('; ') || null });
    await pingHeartbeat(summary.errors.length === 0, options.deps);
    return summary;
  } catch (err) {
    await db.finishJobRun(runId, { ok: false, error: err.message });
    await pingHeartbeat(false, options.deps);
    throw err;
  }
}

// An outside check that the daily job ran. The job's own health warning lives inside
// the app, so it cannot tell you the app or its scheduler stopped altogether; a
// heartbeat service (healthchecks.io, Better Stack, Cronitor...) alerts when the ping
// does not arrive. Set HEALTHCHECK_URL to the check's ping URL; a run with problems pings
// HEALTHCHECK_URL + "/fail", the convention those services share. Never fails the job.
async function pingHeartbeat(ok, deps = {}) {
  const url = (process.env.HEALTHCHECK_URL || '').trim().replace(/\/$/, '');
  if (!url) return;
  const doFetch = deps.fetch || fetch;
  try {
    await doFetch(ok ? url : `${url}/fail`, { method: 'POST', signal: AbortSignal.timeout(5000) });
  } catch (err) {
    console.error('Heartbeat ping failed:', err.message);
  }
}

// Whether the daily job is healthy: it ran within the last day and a half, and cleanly.
async function dailyJobHealth(now = new Date()) {
  const [last] = await db.lastJobRuns('daily', 1);
  if (!last) return { ok: false, last: null, message: 'The daily job has never run.' };
  const age = (toDate(now).getTime() - toDate(last.started_at).getTime()) / 3600000;
  if (!last.finished_at) return { ok: age < 1, last, message: age < 1 ? 'Running now.' : `The run started ${isoDate(last.started_at)} never finished.` };
  if (age > 36) return { ok: false, last, message: `The daily job last ran ${Math.floor(age / 24)} day(s) ago. Check the scheduler.` };
  if (!last.ok) return { ok: false, last, message: `The last run had problems: ${last.error || 'see the summary'}` };
  return { ok: true, last, message: `Last ran ${last.started_at.slice(0, 16).replace('T', ' ')} UTC, all fine.` };
}

module.exports = {
  priceReviews,
  suggestedPrice,
  priceReviewDays,
  noticeEmail,
  oneTimeNoticeEmail,
  receiptEmail,
  ensureRenewalInvoice,
  recordPayment,
  recordPartPayment,
  waiveInvoice,
  settleIncoming,
  applyAccountCredit,
  addCreditNote,
  createMultiPeriodInvoice,
  refundInvoice,
  finishSubscriptionPayment,
  runDaily,
  runDailyRecorded,
  dailyJobHealth,
  cancelSubscription,
  reactivateSubscription,
  schedulePriceChange,
  cancelPriceChange,
  sendInvoiceEmail,
  priceFor,
  pauseSubscription,
  resumeSubscription,
  recipients,
  inQuietHours,
  noticeSms,
  licensePayload,
  describe,
};
