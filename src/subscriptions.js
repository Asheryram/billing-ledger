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
const {
  computeStage,
  currentNotice,
  aggregateProject,
  buildProjectLicensePayload,
  balanceOf,
  isBlockingOneTime,
  oneTimeAsSubscription,
} = require('./licensing/stage');
const { addInterval, addDays, isoDate, toDate } = require('./licensing/time');

const money = (amount) => (amount / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const businessName = () => process.env.BUSINESS_NAME || 'Your Business';

function realDeps(overrides = {}) {
  return {
    verifyTransaction: paystack.verifyTransaction,
    sendEmail: mailer.sendEmail,
    sendAdminEmail: mailer.sendAdminEmail,
    ...overrides,
  };
}

function link(base, path) {
  return base ? `${base.replace(/\/$/, '')}${path}` : null;
}

// ---------------------------------------------------------------- emails

function noticeEmail(kind, { sub, info, invoice, base }) {
  const plan = sub.plan_name;
  const amount = `${money(sub.amount)} ${sub.currency}`;
  const due = isoDate(info.dueAt);
  const graceEnd = isoDate(info.graceEndsAt);
  const payLink = invoice ? link(base, `/pay/${invoice.id}`) : link(base, '/portal');
  const pay = payLink ? `\n\nPay here: ${payLink}` : '';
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
  return { subject, text: `Hello ${sub.client_name},\n\n${body}${sign}` };
}

// Reminders for a one-time item. Only an item allowed to limit the project ever says
// that anything will be paused; any other one only ever says it is due or overdue.
function oneTimeNoticeEmail(kind, { invoice, info, base }) {
  const what = invoice.description || invoice.invoice_number;
  const amount = `${money(balanceOf(invoice))} ${invoice.currency}`;
  const due = isoDate(info.dueAt);
  const graceEnd = isoDate(info.graceEndsAt);
  const payLink = link(base, `/pay/${invoice.id}`);
  const pay = payLink ? `\n\nPay here: ${payLink}` : '';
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

// ---------------------------------------------------------------- invoices

// Creates the next renewal invoice if one is due and none is open. Idempotent:
// the database refuses a second live invoice for the same period.
// `force` is the admin pressing "create the invoice now": it skips the automatic
// schedule (the lead window, the auto-invoice switch) but never the guard
// against billing the same period twice.
async function ensureRenewalInvoice(sub, { now = new Date(), base, deps, dryRun = false, force = false } = {}) {
  const d = realDeps(deps);
  if (!force && (!sub.auto_invoice || sub.mode !== 'auto')) return null;
  if (sub.open_invoice_id) return null;

  if (!force) {
    const leadStart = addDays(sub.paid_through, -Math.max(0, Number(sub.invoice_lead_days) || 0));
    if (toDate(now).getTime() < leadStart.getTime()) return null;
  }

  const periodStart = toDate(sub.paid_through);
  const periodEnd = addInterval(periodStart, sub.billing_interval);
  if (dryRun) return { dryRun: true, periodStart, periodEnd };

  let invoice;
  try {
    invoice = await db.createInvoice({
      clientId: sub.client_id,
      projectId: sub.project_id,
      clientName: sub.client_name,
      clientEmail: sub.client_email,
      description: `${sub.plan_name} subscription, ${isoDate(periodStart)} to ${isoDate(periodEnd)}`,
      amount: sub.amount,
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
  const info = computeStage(sub, now);
  const email = noticeEmail('invoice', { sub, info, invoice, base });
  await d.sendEmail({ to: sub.client_email, ...email });
  return invoice;
}

// ---------------------------------------------------------------- payments

// Every way an invoice can become paid (the browser coming back from Paystack,
// the webhook, the job double-checking with Paystack, an admin marking it paid
// by hand) goes through here, so they all behave the same.
async function recordPayment(invoice, reference, { base, via = 'paystack', note, paidAt, deps } = {}) {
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
    await d.sendAdminEmail({
      subject: `Payment needs attention: ${invoice.invoice_number}`,
      text: `${money(invoice.amount)} ${invoice.currency} arrived (reference ${reference}) for ${invoice.invoice_number}, which was canceled and replaced by a newer invoice for the same period. Please check Paystack and sort out which invoice it belongs to.`,
    });
    return { justPaid: false, applied: null, conflict: true };
  }
  if (!justPaid) return { justPaid: false, applied: null };

  const how = manual ? `marked paid manually${note ? ` (${note})` : ''}` : `paid via Paystack${via === 'reconcile' ? ' (found by the daily check)' : ''}`;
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
  return { justPaid: true, applied };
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
    const result = await recordPayment(invoice, null, { base, via: 'manual', note, paidAt, deps: d });
    return { ok: true, full: true, ...result };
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
  await d.sendEmail({ to: sub.client_email, subject: restored ? `${sub.plan_name} is back to normal` : `Payment received for ${sub.plan_name}`, text });
  return { subscription: sub, restored, before, after: after.stage };
}

// ---------------------------------------------------------------- daily job

// `now` is a parameter so the whole job can be rehearsed for any date, and
// `dryRun` reports what it would do without doing any of it.
async function runDaily({ now = new Date(), base, dryRun = false, deps } = {}) {
  const d = realDeps(deps);
  const summary = {
    at: toDate(now).toISOString(),
    dryRun,
    reconciled: [],
    applied: [],
    invoicesCreated: [],
    notices: [],
    stageChanges: [],
    errors: [],
  };

  if (!dryRun) {
    // 1. A client may have paid at Paystack while our webhook never arrived.
    //    Ask Paystack, so nobody stays blocked over a lost message.
    const since = addDays(now, -30).toISOString();
    for (const invoice of await store.listPendingForReconcile({ sinceIso: since })) {
      try {
        const data = await d.verifyTransaction(invoice.last_reference);
        if (data.status === 'success' && data.amount === balanceOf(invoice)) {
          const result = await recordPayment(invoice, invoice.last_reference, { base, via: 'reconcile', paidAt: data.paid_at, deps: d });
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

  // 3. Each subscription on its own, so one bad row can't stop the rest.
  for (const sub of await store.listSubscriptions()) {
    const label = `${sub.client_name} / ${sub.plan_name}`;
    try {
      const info = computeStage(sub, now);

      if (sub.last_stage !== info.stage) {
        summary.stageChanges.push(`${label}: ${sub.last_stage || 'new'} to ${info.stage}`);
        if (!dryRun) {
          await store.updateSubscription(sub.id, { last_stage: info.stage });
          await store.addEvent(sub.id, 'stage_changed', `${sub.last_stage || 'new'} to ${info.stage}`, toDate(now).toISOString());
        }
      }

      const created = await ensureRenewalInvoice(sub, { now, base, deps: d, dryRun });
      if (created) summary.invoicesCreated.push(created.invoice_number || `${label} (would create)`);

      const kind = currentNotice(sub, info, now);
      if (!kind) continue;
      if (dryRun) {
        summary.notices.push(`${label}: ${kind} (would send)`);
        continue;
      }
      const periodKey = sub.paid_through;
      if (!(await store.claimNotice(sub.id, periodKey, kind, toDate(now)))) continue;

      const invoice = created && !created.dryRun ? created : sub.open_invoice_id ? await db.getInvoice(sub.open_invoice_id) : null;
      const sent = await d.sendEmail({ to: sub.client_email, ...noticeEmail(kind, { sub, info, invoice, base }) });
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
      if (!isBlockingOneTime(invoice) && ['grace_final', 'restricted', 'suspended'].includes(kind)) kind = 'overdue';
      if (dryRun) {
        summary.notices.push(`${label}: ${kind} (would send)`);
        continue;
      }
      if (!(await db.claimInvoiceNotice(invoice.id, kind, toDate(now)))) continue;
      const sent = await d.sendEmail({ to: invoice.client_email, ...oneTimeNoticeEmail(kind, { invoice, info, base }) });
      if (sent) summary.notices.push(`${label}: ${kind}`);
      else await db.releaseInvoiceNotice(invoice.id, kind);
    } catch (err) {
      summary.errors.push(`${label}: ${err.message}`);
    }
  }

  // 5. One short email to the admin, only when something actually happened.
  const interesting =
    summary.reconciled.length || summary.applied.length || summary.invoicesCreated.length || summary.stageChanges.length || summary.errors.length;
  if (interesting && !dryRun) {
    const lines = [
      ['Payments found by the daily check', summary.reconciled],
      ['Payments applied late', summary.applied],
      ['Renewal invoices created', summary.invoicesCreated],
      ['Stage changes', summary.stageChanges],
      ['Reminders sent', summary.notices],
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
  if (info.exempt) label = sub.mode === 'paused' ? 'Paused' : 'Exempt';
  else if (info.stage === 'active') label = days <= 30 ? `Due in ${days} day${days === 1 ? '' : 's'}` : 'Paid up';
  else {
    // Whole days since it fell due: 40.3 days late reads as 40, not 41.
    const late = Math.floor(-info.daysUntilDue);
    label = `${late} day${late === 1 ? '' : 's'} overdue`;
  }
  return { ...info, label, stageClass: info.exempt ? 'exempt' : info.stage };
}

module.exports = {
  noticeEmail,
  oneTimeNoticeEmail,
  receiptEmail,
  ensureRenewalInvoice,
  recordPayment,
  recordPartPayment,
  waiveInvoice,
  finishSubscriptionPayment,
  runDaily,
  licensePayload,
  describe,
};
