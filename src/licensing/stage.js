// The rules of the whole system, as pure functions: no database, no clock, no
// network. Whatever "now" is gets passed in, so every transition below can be
// tested by simply asking "what if it were this date?".
//
// A subscription is paid through some moment (`dueAt`). From there:
//
//   active      before dueAt
//   grace       dueAt .. dueAt + graceDays          everything still works
//   restricted  .. dueAt + suspendAfterDays         new sales stop, payouts and refunds still work
//   suspended   after that                          public side paused, payouts and refunds STILL work
//
// What each stage blocks is the client app's decision (see its licence guard);
// this file only says which stage a subscription is in and when it changes.
const { addDays, addInterval, addMonths, daysBetween, toDate } = require('./time');

const STAGES = ['active', 'grace', 'restricted', 'suspended'];

// How a subscription can be handled outside the normal schedule.
//   auto      follow the schedule
//   exempt    never restricted, never invoiced (a friend, a pilot, your own app)
//   paused    never restricted, never invoiced, temporarily
//   canceled  no more renewal invoices; the schedule still runs out normally
const MODES = ['auto', 'exempt', 'paused', 'canceled'];
const FREE_MODES = ['exempt', 'paused'];

const UPCOMING_NOTICES = [14, 7, 3, 1];

function effectiveDueAt(sub) {
  const paidThrough = toDate(sub.paid_through);
  if (!sub.courtesy_until) return paidThrough;
  const courtesy = toDate(sub.courtesy_until);
  return courtesy.getTime() > paidThrough.getTime() ? courtesy : paidThrough;
}

function computeStage(sub, now) {
  const at = toDate(now);
  const dueAt = effectiveDueAt(sub);
  const graceDays = Math.max(0, Number(sub.grace_days) || 0);
  // Never earlier than the end of grace: restricted may be skipped entirely,
  // but suspension cannot arrive before grace has run out.
  const suspendAfterDays = Math.max(graceDays, Number(sub.suspend_after_days) || 0);
  const graceEndsAt = addDays(dueAt, graceDays);
  const suspendsAt = addDays(dueAt, suspendAfterDays);
  const daysUntilDue = daysBetween(at, dueAt);

  const base = {
    dueAt: dueAt.toISOString(),
    graceEndsAt: graceEndsAt.toISOString(),
    suspendsAt: suspendsAt.toISOString(),
    daysUntilDue,
    exempt: false,
  };

  if (FREE_MODES.includes(sub.mode)) return { ...base, stage: 'active', exempt: true };

  // A cancelled subscription that has reached its end. 'release': the client no longer
  // needs it, so it stops counting and never limits the app. 'pause': the app itself was
  // cancelled, so it stops.
  if (sub.ends_at && at.getTime() >= toDate(sub.ends_at).getTime()) {
    if (sub.end_effect === 'pause') return { ...base, stage: 'suspended', ended: true };
    return { ...base, stage: 'active', exempt: true, ended: true };
  }

  let stage;
  if (at.getTime() < dueAt.getTime()) stage = 'active';
  else if (at.getTime() < graceEndsAt.getTime()) stage = 'grace';
  else if (at.getTime() < suspendsAt.getTime()) stage = 'restricted';
  else stage = 'suspended';
  return { ...base, stage };
}

// Which reminder applies right now, or null. Always exactly one candidate, so
// after an outage (the daily job didn't run for a week) the client gets the one
// message that matches today, never a burst of the ones they missed. The caller
// records what it sent, so a notice goes out once per billing period.
function currentNotice(sub, info, now) {
  // Nothing to chase once a cancellation has taken effect.
  if (info.exempt || info.ended) return null;
  const at = toDate(now);

  if (info.stage === 'active') {
    const applicable = UPCOMING_NOTICES.filter((days) => info.daysUntilDue <= days);
    return applicable.length ? `upcoming_${Math.min(...applicable)}` : null;
  }
  if (info.stage === 'grace') {
    const hoursLeft = (toDate(info.graceEndsAt).getTime() - at.getTime()) / 3600000;
    return hoursLeft <= 24 ? 'grace_final' : 'overdue';
  }
  if (info.stage === 'restricted') return 'restricted';
  return 'suspended';
}

// What `paid_through` becomes when an invoice is paid.
//
//   Paid before the due date, or within grace: the period simply continues, so
//     nobody loses days by paying early and nobody gains by paying late.
//   Paid after grace has run out: the lapsed time is not billed after the
//     fact. A fresh period starts the day they pay.
//
// Depends only on its arguments (the invoice's own paid_at, never "now"), so
// applying the same payment twice gives the same answer.
function computeNewPaidThrough({ dueAt, invoicePeriodEnd, paidAt, interval, graceDays, periodMonths = null }) {
  const continuityCutoff = addDays(dueAt, Math.max(0, Number(graceDays) || 0));
  if (toDate(paidAt).getTime() <= continuityCutoff.getTime()) {
    const periodEnd = toDate(invoicePeriodEnd);
    const due = toDate(dueAt);
    return periodEnd.getTime() > due.getTime() ? periodEnd : due;
  }
  // An invoice for several periods at once buys all of them, from the day it is paid.
  return periodMonths ? addMonths(paidAt, Number(periodMonths)) : addInterval(paidAt, interval);
}

const MESSAGES = {
  active: (info, ctx) =>
    info.daysUntilDue <= 14 && !info.exempt
      ? `Your subscription renews on ${ctx.dueDate}. Pay before then to avoid any interruption.`
      : '',
  grace: (info, ctx) =>
    `Your subscription was due on ${ctx.dueDate}. Everything keeps working until ${ctx.graceDate}. Please pay to avoid interruption.`,
  restricted: (info, ctx) =>
    `Your subscription is overdue. New orders and sign-ups are paused. Payouts and refunds still work. Pay now to resume.`,
  suspended: (info, ctx) =>
    `Service is paused because the subscription is overdue. Payouts and refunds still work. Pay now to resume.`,
};

const SEVERITY = { active: 0, grace: 1, restricted: 2, suspended: 3 };

const DEFAULT_GRACE_DAYS = 7;
const DEFAULT_SUSPEND_AFTER_DAYS = 30;

// What is still owed on an invoice, after any part payments.
function balanceOf(invoice) {
  return Math.max(0, Number(invoice.amount) - (Number(invoice.amount_paid) || 0));
}

// A one-time item is an open invoice with a due date and no subscription. When it is
// allowed to limit its project, it goes through the same stages as a subscription
// that was paid up to its due date, so every rule above applies to it unchanged.
function isBlockingOneTime(invoice) {
  return (
    invoice.status === 'pending' &&
    !invoice.subscription_id &&
    Boolean(invoice.due_date) &&
    Number(invoice.pauses_project) === 1
  );
}

function oneTimeAsSubscription(invoice) {
  const grace = invoice.grace_days === null || invoice.grace_days === undefined ? DEFAULT_GRACE_DAYS : Number(invoice.grace_days);
  const suspend =
    invoice.suspend_after_days === null || invoice.suspend_after_days === undefined
      ? DEFAULT_SUSPEND_AFTER_DAYS
      : Number(invoice.suspend_after_days);
  return {
    id: `invoice:${invoice.id}`,
    invoice_id: invoice.id,
    plan_name: invoice.description || invoice.invoice_number,
    amount: balanceOf(invoice),
    currency: invoice.currency,
    billing_interval: 'once',
    paid_through: invoice.due_date,
    courtesy_until: null,
    grace_days: grace,
    suspend_after_days: suspend,
    mode: 'auto',
    client_name: invoice.client_name,
    client_email: invoice.client_email,
  };
}

/**
 * Where a PROJECT stands, from all of its subscriptions together.
 *
 * A project is one app, and it can have several things it has to keep paying for
 * (the app itself, hosting, maintenance). It is only as healthy as the worst of
 * them: one overdue subscription is enough to limit the app, until it is paid.
 * Free ones (exempt or paused) do not count, and a project with nothing to pay is
 * simply never limited.
 *
 * Other projects, even of the same client, are separate: this only ever looks at
 * the subscriptions it is given.
 */
function aggregateProject(subs, now) {
  const items = subs.map((sub) => ({ sub, info: computeStage(sub, now) }));
  const billable = items.filter((item) => !item.info.exempt);
  if (billable.length === 0) return { exempt: true, stage: 'active', worst: null, items, overdue: [] };

  const ranked = [...billable].sort(
    (a, b) => SEVERITY[b.info.stage] - SEVERITY[a.info.stage] || new Date(a.info.dueAt) - new Date(b.info.dueAt)
  );
  const worst = ranked[0];
  return {
    exempt: false,
    stage: worst.info.stage,
    worst,
    items,
    overdue: billable.filter((item) => item.info.stage !== 'active'),
  };
}

const TEN_YEARS_MS = 3650 * 24 * 60 * 60 * 1000;

// The signed statement the client app receives, for ONE project. Carries the dates
// as well as the stage, so an app that can't reach the server for a while can still
// tell where it is on the schedule, and the bill itself (every subscription, every
// open invoice with its own pay link) so the app can show what is actually owed.
function buildProjectLicensePayload(project, aggregate, { clientName, now, ttlHours = 24, invoices = [], base = null }) {
  const issuedAt = toDate(now);
  const { worst } = aggregate;

  // Nothing to pay for: dates far in the future keep the shape the same for the client app.
  const far = new Date(issuedAt.getTime() + TEN_YEARS_MS).toISOString();
  const info = worst ? worst.info : { stage: 'active', dueAt: far, graceEndsAt: far, suspendsAt: far, daysUntilDue: 3650, exempt: true };

  // What the app shows is about the app: its subscriptions and their renewal invoices. A
  // one-time item (the developer's own project fees) is between the developer and the client,
  // seen in the client's billing account, not inside the app, unless it was marked to show
  // there. If a hidden one is holding the app back, the app only says that a payment is
  // overdue and where to look.
  const appInvoices = invoices.filter((invoice) => invoice.subscription_id || Number(invoice.show_in_app) === 1);
  const portal = base ? `${base.replace(/\/$/, '')}/portal` : null;
  const blockedByProjectFee = Boolean(worst && worst.sub.billing_interval === 'once' && !aggregate.exempt && worst.info.stage !== 'active');

  let message = '';
  if (worst && !aggregate.exempt) {
    const ctx = { dueDate: info.dueAt.slice(0, 10), graceDate: info.graceEndsAt.slice(0, 10) };
    message = MESSAGES[info.stage](info, ctx);
    if (blockedByProjectFee) {
      message = {
        grace: 'A payment to your developer is overdue. Everything keeps working for now; please check your billing account.',
        restricted: 'A payment to your developer is overdue, so new orders and sign-ups are paused. Payouts and refunds still work. Please check your billing account.',
        suspended: 'A payment to your developer is long overdue, so the service is paused. Payouts and refunds still work. Please check your billing account.',
      }[worst.info.stage] || '';
    } else if (worst.sub.billing_interval === 'once') {
      const what = `the payment for ${worst.sub.plan_name}`;
      message = message
        .replace('Your subscription renews on', `${what[0].toUpperCase()}${what.slice(1)} is due on`)
        .replace('Your subscription was due', `${what[0].toUpperCase()}${what.slice(1)} was due`)
        .replace('Your subscription is overdue', `${what[0].toUpperCase()}${what.slice(1)} is overdue`)
        .replace('the subscription is overdue', `${what} is overdue`);
    }
    if (aggregate.overdue.length > 1) {
      message += ` Overdue: ${aggregate.overdue.map((item) => item.sub.plan_name).join(', ')}.`;
    }
  }

  const nameOf = new Map(aggregate.items.map(({ sub }) => [sub.id, sub.plan_name]));
  // `amount` is what is still owed, so a client app that only shows `amount` shows the
  // right figure after a part payment; `total` and `paid` give the whole picture.
  const openInvoices = appInvoices.map((invoice) => ({
    number: invoice.invoice_number,
    amount: balanceOf(invoice),
    total: Number(invoice.amount),
    paid: Number(invoice.amount_paid) || 0,
    oneTime: !invoice.subscription_id,
    pausesProject: !invoice.subscription_id ? Number(invoice.pauses_project) === 1 : true,
    currency: invoice.currency,
    dueDate: invoice.due_date || null,
    periodStart: invoice.period_start || null,
    periodEnd: invoice.period_end || null,
    description: invoice.description || '',
    subscription: invoice.subscription_id ? nameOf.get(invoice.subscription_id) || null : null,
    payUrl: base ? `${base.replace(/\/$/, '')}/pay/${invoice.id}` : null,
  }));

  // The most useful single link: the invoice for whatever is furthest behind.
  const first = blockedByProjectFee
    ? null
    : appInvoices.find((invoice) => worst && invoice.subscription_id === worst.sub.id) || appInvoices[0];
  const root = base ? base.replace(/\/$/, '') : null;
  const payUrl = first && root ? `${root}/pay/${first.id}` : portal;
  // Two or more waiting in one currency: one link pays them all (see bundle.js).
  const sameCurrency = appInvoices.length > 1 && appInvoices.every((invoice) => invoice.currency === appInvoices[0].currency);
  const payAllUrl = sameCurrency && root ? `${root}/pay/bundle?ids=${appInvoices.map((invoice) => invoice.id).join(',')}` : null;

  return {
    v: 1,
    app: project.app_key,
    project: project.name,
    client: clientName,
    stage: aggregate.exempt ? 'active' : info.stage,
    exempt: aggregate.exempt,
    dueAt: info.dueAt,
    graceEndsAt: info.graceEndsAt,
    suspendsAt: info.suspendsAt,
    message,
    subscriptions: aggregate.items.filter(({ sub }) => sub.billing_interval !== 'once').map(({ sub, info: subInfo }) => ({
      name: sub.plan_name,
      amount: sub.amount,
      currency: sub.currency,
      interval: sub.billing_interval,
      stage: subInfo.exempt ? 'active' : subInfo.stage,
      dueAt: subInfo.dueAt,
      mode: sub.mode,
      trialUntil: sub.trial_until || null,
      nextAmount: sub.next_amount === null || sub.next_amount === undefined ? null : Number(sub.next_amount),
      nextAmountFrom: sub.next_amount_from || null,
    })),
    invoices: openInvoices,
    // What the app shows the public while paused, in the client's own words (may be empty).
    publicNotice: project.public_notice || '',
    payUrl,
    payAllUrl,
    issuedAt: issuedAt.toISOString(),
    expiresAt: new Date(issuedAt.getTime() + ttlHours * 3600000).toISOString(),
  };
}

module.exports = {
  STAGES,
  MODES,
  FREE_MODES,
  UPCOMING_NOTICES,
  effectiveDueAt,
  computeStage,
  currentNotice,
  computeNewPaidThrough,
  SEVERITY,
  DEFAULT_GRACE_DAYS,
  DEFAULT_SUSPEND_AFTER_DAYS,
  balanceOf,
  isBlockingOneTime,
  oneTimeAsSubscription,
  aggregateProject,
  buildProjectLicensePayload,
};
