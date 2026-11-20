const express = require('express');
const router = express.Router();
const db = require('../db');
const store = require('../subscriptionStore');
const service = require('../subscriptions');
const { requireAdmin } = require('../middleware/auth');
const { baseUrl } = require('../baseUrl');
const { INTERVALS, parseDateInput, addDays, isoDate } = require('../licensing/time');
const { MODES, effectiveDueAt } = require('../licensing/stage');
const { loadPrivateKey, publicKeyBase64 } = require('../licensing/token');

router.use(requireAdmin);

function viewVars(extra = {}) {
  return {
    businessName: process.env.BUSINESS_NAME || 'Your Business',
    currency: process.env.DEFAULT_CURRENCY || 'GHS',
    ...extra,
  };
}

// A whole number inside a range, or null: forms are checked on the server
// whatever the browser let through.
function whole(value, min, max) {
  const number = Number(value);
  return Number.isInteger(number) && number >= min && number <= max ? number : null;
}

function back(res, id, { msg, err }) {
  const query = err ? `err=${encodeURIComponent(err)}` : `msg=${encodeURIComponent(msg)}`;
  res.redirect(id ? `/admin/subscriptions/${id}?${query}` : `/admin/subscriptions?${query}`);
}

const SEVERITY = { suspended: 0, restricted: 1, grace: 2, active: 3 };

function monthlyValue(sub) {
  return sub.amount / (INTERVALS[sub.billing_interval] || 1);
}

async function renderList(req, res, extra = {}) {
  const now = new Date();
  const [subs, clients, projects] = await Promise.all([store.listSubscriptions(), db.listClients(), db.listAllProjects()]);

  const rows = subs.map((sub) => ({ sub, view: service.describe(sub, now) }));
  // Worst first, then soonest due: the screen answers "who do I need to chase?".
  rows.sort((a, b) => {
    const rank = (row) => (row.view.exempt ? 4 : (SEVERITY[row.view.stage] ?? 3));
    return rank(a) - rank(b) || new Date(a.view.dueAt) - new Date(b.view.dueAt);
  });

  const counts = { active: 0, grace: 0, restricted: 0, suspended: 0, exempt: 0 };
  let monthly = 0;
  for (const { sub, view } of rows) {
    if (view.exempt) counts.exempt += 1;
    else counts[view.stage] += 1;
    if (!view.exempt && sub.mode !== 'canceled') monthly += monthlyValue(sub);
  }
  counts.attention = counts.grace + counts.restricted + counts.suspended;

  // Filters narrow the list only; the counts above always describe everything.
  const STAGES = ['attention', 'active', 'grace', 'restricted', 'suspended', 'exempt'];
  const stage = STAGES.includes(req.query.stage) ? req.query.stage : '';
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
  const needle = q.toLowerCase();
  const shown = rows.filter(({ sub, view }) => {
    if (stage === 'exempt' && !view.exempt) return false;
    if (stage === 'attention' && (view.exempt || !['grace', 'restricted', 'suspended'].includes(view.stage))) return false;
    if (stage && stage !== 'exempt' && stage !== 'attention' && (view.exempt || view.stage !== stage)) return false;
    if (needle && ![sub.client_name, sub.project_name, sub.plan_name].some((t) => String(t || '').toLowerCase().includes(needle))) return false;
    return true;
  });

  res.render(
    'subscriptions',
    viewVars({
      rows: shown,
      total: rows.length,
      stage,
      q,
      clients,
      projects,
      counts,
      monthly,
      intervals: Object.keys(INTERVALS),
      selectedClient: typeof req.query.client === 'string' ? req.query.client : '',
      keyConfigured: Boolean(loadPrivateKey()),
      jobHealth: await service.dailyJobHealth(now),
      cronConfigured: Boolean(process.env.CRON_SECRET),
      msg: typeof req.query.msg === 'string' ? req.query.msg : '',
      err: typeof req.query.err === 'string' ? req.query.err : '',
      summary: null,
      today: isoDate(now),
      ...extra,
    })
  );
}

router.get('/', (req, res) => renderList(req, res));

router.post('/', async (req, res) => {
  const b = req.body;
  const clientRecord = await db.getClient(b.clientId);
  if (!clientRecord) return back(res, null, { err: 'Choose a client.' });

  const planName = (b.planName || '').trim();
  const amountNum = parseFloat(b.amount);
  const interval = b.interval;
  const paidThrough = parseDateInput(b.paidThrough);
  // A blank timing takes the project's billing setting, or the app-wide default.
  const blank = (value) => value === undefined || value === null || String(value).trim() === '';
  const typed = {
    grace: blank(b.graceDays) ? undefined : whole(b.graceDays, 0, 90),
    suspend: blank(b.suspendAfterDays) ? undefined : whole(b.suspendAfterDays, 0, 365),
    lead: blank(b.invoiceLeadDays) ? undefined : whole(b.invoiceLeadDays, 0, 60),
  };

  if (!planName) return back(res, null, { err: 'Give the plan a name.' });
  if (!amountNum || amountNum <= 0) return back(res, null, { err: 'Enter an amount above zero.' });
  if (!INTERVALS[interval]) return back(res, null, { err: 'Choose how often it renews.' });
  if (!paidThrough) return back(res, null, { err: 'Enter the paid through date as a real date.' });
  if (typed.grace === null || typed.suspend === null || typed.lead === null) {
    return back(res, null, { err: 'Grace, suspend and invoice lead days must be whole numbers in range.' });
  }

  // A subscription is for one app, and an app is a project under the client (a client
  // can have several, each with its own subscription and its own invoices). So a project
  // is required: pick one of theirs, or name a new one and it is created here.
  let projectId = null;
  if (b.projectId) {
    const project = await db.getProject(b.projectId);
    if (!project || project.client_id !== clientRecord.id) return back(res, null, { err: 'That project belongs to another client.' });
    projectId = project.id;
  } else {
    const newName = (b.newProjectName || '').trim();
    if (!newName) return back(res, null, { err: 'Choose the project this subscription is for, or name a new one.' });
    const project = await db.createProject({ clientId: clientRecord.id, name: newName, link: (b.newProjectLink || '').trim() });
    projectId = project.id;
  }

  const projectRow = await db.getProject(projectId);
  const pick = (value, projectValue, fallback) => (value !== undefined ? value : projectValue ?? fallback);
  const graceDays = pick(typed.grace, projectRow.default_grace_days, 7);
  const suspendAfterDays = Math.max(graceDays, pick(typed.suspend, projectRow.default_suspend_after_days, 30));
  const invoiceLeadDays = pick(typed.lead, projectRow.default_invoice_lead_days, 14);

  // A free trial starts today and the first invoice goes out before it ends, as usual.
  const trialDays = blank(b.trialDays) ? 0 : whole(b.trialDays, 0, 365);
  if (trialDays === null) return back(res, null, { err: 'Free trial days must be a whole number up to 365.' });
  const start = trialDays > 0 ? addDays(new Date(), trialDays) : paidThrough;
  const currency = db.supportedCurrencies().includes(b.currency) ? b.currency : process.env.DEFAULT_CURRENCY || 'GHS';

  const sub = await store.createSubscription({
    clientId: clientRecord.id,
    projectId,
    planName,
    amount: Math.round(amountNum * 100),
    currency,
    interval,
    paidThrough: start.toISOString(),
    graceDays,
    suspendAfterDays,
    invoiceLeadDays,
    autoInvoice: b.autoInvoice === 'on',
    note: (b.note || '').trim(),
  });

  if (trialDays > 0) {
    await store.updateSubscription(sub.id, { trial_until: start.toISOString() });
    await store.addEvent(sub.id, 'trial', `${trialDays} day free trial, to ${isoDate(start)}`);
  }

  // If the renewal is already inside its invoicing window, invoice it now
  // instead of leaving the first one for tomorrow's job.
  const fresh = await store.getSubscription(sub.id);
  await service.ensureRenewalInvoice(fresh, { base: baseUrl(req) });
  back(res, sub.id, { msg: 'Subscription created. Copy the settings below into the client app.' });
});

// Rehearse or run the daily job by hand. Pretending it is another date is only
// allowed as a dry run, because a real run for an invented date would email real
// clients and change real records.
router.post('/run', async (req, res) => {
  const dryRun = req.body.dry === 'on';
  const asOf = req.body.asOf ? parseDateInput(req.body.asOf) : null;
  if (req.body.asOf && !asOf) return back(res, null, { err: 'That date is not valid.' });
  if (asOf && !dryRun) return back(res, null, { err: 'Choosing a date only works as a dry run.' });

  try {
    const summary = await service.runDailyRecorded({ now: asOf || new Date(), base: baseUrl(req), dryRun });
    await renderList(req, res, { summary });
  } catch (err) {
    console.error('Manual run failed:', err);
    back(res, null, { err: `The run failed: ${err.message}` });
  }
});

router.get('/:id', async (req, res) => {
  const sub = await store.getSubscription(req.params.id);
  if (!sub) return res.status(404).send('Subscription not found');

  const now = new Date();
  const base = baseUrl(req);
  const [events, invoices, projects] = await Promise.all([
    store.listEvents(sub.id, 40),
    store.listInvoices(sub.id),
    db.listProjectsByClient(sub.client_id),
  ]);
  const privateKey = loadPrivateKey();
  const lastProviderPaid = Number(sub.provider_cost) > 0 ? await db.lastProviderPayment(sub.id) : null;

  // The licence belongs to the PROJECT (the app), not to this one subscription: it covers
  // every subscription the project has and every invoice still waiting.
  const project = sub.project_id ? await store.getProjectWithClient(sub.project_id) : null;
  const [projectSubs, projectInvoices] = project
    ? await Promise.all([store.listSubscriptionsForProject(project.id), store.listOpenInvoicesForProject(project.id)])
    : [[], []];

  res.render(
    'subscription-detail',
    viewVars({
      sub,
      view: service.describe(sub, now),
      events,
      charges: await db.listUnbilledCharges(sub.id),
      lastProviderPaid,
      suggested: lastProviderPaid ? service.suggestedPrice(sub, lastProviderPaid.amount) : null,
      invoices,
      projects,
      intervals: Object.keys(INTERVALS),
      modes: MODES,
      project,
      siblings: projectSubs.filter((other) => other.id !== sub.id),
      licenseUrl: project ? `${base}/license/${project.app_key}` : null,
      publicKey: privateKey ? publicKeyBase64(privateKey) : '',
      payload: project ? service.licensePayload(project, { subs: projectSubs, invoices: projectInvoices, now, base }) : null,
      now: now.toISOString(),
      msg: typeof req.query.msg === 'string' ? req.query.msg : '',
      err: typeof req.query.err === 'string' ? req.query.err : '',
    })
  );
});

router.post('/:id/edit', async (req, res) => {
  const sub = await store.getSubscription(req.params.id);
  if (!sub) return res.status(404).send('Subscription not found');
  const b = req.body;

  const planName = (b.planName || '').trim();
  const amountNum = parseFloat(b.amount);
  const graceDays = whole(b.graceDays, 0, 90);
  const suspendAfterDays = whole(b.suspendAfterDays, 0, 365);
  const invoiceLeadDays = whole(b.invoiceLeadDays, 0, 60);

  if (!planName) return back(res, sub.id, { err: 'Give the plan a name.' });
  if (!amountNum || amountNum <= 0) return back(res, sub.id, { err: 'Enter an amount above zero.' });
  if (!INTERVALS[b.interval]) return back(res, sub.id, { err: 'Choose how often it renews.' });
  if (graceDays === null || suspendAfterDays === null || invoiceLeadDays === null) {
    return back(res, sub.id, { err: 'Grace, suspend and invoice lead days must be whole numbers in range.' });
  }
  if (suspendAfterDays < graceDays) return back(res, sub.id, { err: 'Suspension cannot come before the end of grace.' });

  let projectId = null;
  if (b.projectId) {
    const project = await db.getProject(b.projectId);
    if (!project || project.client_id !== sub.client_id) return back(res, sub.id, { err: 'That project belongs to another client.' });
    projectId = project.id;
  }

  await store.updateSubscription(sub.id, {
    plan_name: planName,
    amount: Math.round(amountNum * 100),
    billing_interval: b.interval,
    grace_days: graceDays,
    suspend_after_days: suspendAfterDays,
    invoice_lead_days: invoiceLeadDays,
    auto_invoice: b.autoInvoice === 'on' ? 1 : 0,
    project_id: projectId,
    note: (b.note || '').trim(),
  });
  if (projectId !== sub.project_id) await store.setPendingInvoicesProject(sub.id, projectId);
  await store.addEvent(sub.id, 'edited', `${planName}, ${(Math.round(amountNum * 100) / 100).toFixed(2)} ${b.interval}, grace ${graceDays}d, suspend ${suspendAfterDays}d`);
  back(res, sub.id, { msg: 'Saved. A price change applies from the next renewal invoice.' });
});

// A few extra days, with a reason on the record. Runs from today if the client
// is already overdue, so "give them a week" means a week from now.
router.post('/:id/courtesy', async (req, res) => {
  const sub = await store.getSubscription(req.params.id);
  if (!sub) return res.status(404).send('Subscription not found');

  const days = whole(req.body.days, 1, 90);
  const reason = (req.body.reason || '').trim();
  if (days === null) return back(res, sub.id, { err: 'Courtesy days must be between 1 and 90.' });
  if (reason.length < 3) return back(res, sub.id, { err: 'Write a short reason, so you remember why.' });

  const start = new Date(Math.max(Date.now(), effectiveDueAt(sub).getTime()));
  const until = addDays(start, days).toISOString();
  await store.updateSubscription(sub.id, { courtesy_until: until });
  await store.addEvent(sub.id, 'courtesy', `${days} extra days, to ${isoDate(until)}. ${reason}`);
  back(res, sub.id, { msg: `Extended to ${isoDate(until)}.` });
});

router.post('/:id/mode', async (req, res) => {
  const sub = await store.getSubscription(req.params.id);
  if (!sub) return res.status(404).send('Subscription not found');

  const mode = req.body.mode;
  const reason = (req.body.reason || '').trim();
  if (!MODES.includes(mode)) return back(res, sub.id, { err: 'Choose a valid mode.' });
  if (reason.length < 3) return back(res, sub.id, { err: 'Write a short reason, so you remember why.' });

  await store.updateSubscription(sub.id, { mode });
  await store.addEvent(sub.id, 'mode_changed', `${sub.mode} to ${mode}. ${reason}`);
  back(res, sub.id, { msg: `Mode is now ${mode}.` });
});

// For onboarding a client who has already paid, or fixing a mistake. The one
// place a date is set by hand, so it always asks why.
router.post('/:id/paid-through', async (req, res) => {
  const sub = await store.getSubscription(req.params.id);
  if (!sub) return res.status(404).send('Subscription not found');

  const date = parseDateInput(req.body.paidThrough);
  const reason = (req.body.reason || '').trim();
  if (!date) return back(res, sub.id, { err: 'Enter a real date.' });
  if (reason.length < 3) return back(res, sub.id, { err: 'Write a short reason, so you remember why.' });

  await store.updateSubscription(sub.id, { paid_through: date.toISOString(), courtesy_until: null });
  await store.addEvent(sub.id, 'paid_through_set', `${isoDate(sub.paid_through)} to ${isoDate(date)}. ${reason}`);
  back(res, sub.id, { msg: `Paid through ${isoDate(date)}.` });
});

router.post('/:id/cancel', async (req, res) => {
  const sub = await store.getSubscription(req.params.id);
  if (!sub) return res.status(404).send('Subscription not found');
  const finalAmount = req.body.finalAmount ? Math.round(parseFloat(req.body.finalAmount) * 100) : 0;
  if (Number.isNaN(finalAmount) || finalAmount < 0) return back(res, sub.id, { err: 'The final invoice amount is not valid.' });
  const result = await service.cancelSubscription(sub, {
    when: req.body.when,
    effect: req.body.effect,
    finalAmount,
    reason: req.body.reason,
    base: baseUrl(req),
  });
  if (!result.ok) return back(res, sub.id, { err: result.reason });
  back(res, sub.id, { msg: `Cancelled. It ends ${isoDate(result.endsAt)}.` });
});

router.post('/:id/reactivate', async (req, res) => {
  const sub = await store.getSubscription(req.params.id);
  if (!sub) return res.status(404).send('Subscription not found');
  const paidThrough = req.body.paidThrough ? parseDateInput(req.body.paidThrough) : null;
  if (req.body.paidThrough && !paidThrough) return back(res, sub.id, { err: 'Enter a real date.' });
  const fee = req.body.fee ? Math.round(parseFloat(req.body.fee) * 100) : 0;
  if (Number.isNaN(fee) || fee < 0) return back(res, sub.id, { err: 'The reactivation fee is not valid.' });
  const result = await service.reactivateSubscription(sub, {
    paidThrough,
    billNow: req.body.billNow === '1',
    fee,
    reason: req.body.reason,
    base: baseUrl(req),
  });
  if (!result.ok) return back(res, sub.id, { err: result.reason });
  back(res, sub.id, { msg: 'Reactivated.' });
});

// What it costs you to keep this service running: who you pay, how much, and when they bill
// you next. "Client pays the provider" means it never appears on your Running costs.
router.post('/:id/price', async (req, res) => {
  const sub = await store.getSubscription(req.params.id);
  if (!sub) return res.status(404).send('Subscription not found');
  const amount = Math.round(parseFloat(req.body.amount) * 100);
  const from = req.body.when === 'date' ? parseDateInput(req.body.from) : null;
  if (req.body.when === 'date' && !from) return back(res, sub.id, { err: 'Choose the date the new price starts.' });
  const result = await service.schedulePriceChange(sub, { amount, from, reason: req.body.reason, base: baseUrl(req) });
  if (!result.ok) return back(res, sub.id, { err: result.reason });
  back(res, sub.id, { msg: `New price from ${isoDate(result.effective)}. The client has been told.${result.repriced ? ` Invoice ${result.repriced.invoice_number} was updated.` : ''}` });
});

router.post('/:id/price/cancel', async (req, res) => {
  const sub = await store.getSubscription(req.params.id);
  if (!sub) return res.status(404).send('Subscription not found');
  const result = await service.cancelPriceChange(sub, { reason: req.body.reason });
  if (!result.ok) return back(res, sub.id, { err: result.reason });
  back(res, sub.id, { msg: 'The price change is off.' });
});

router.post('/:id/provider', async (req, res) => {
  const sub = await store.getSubscription(req.params.id);
  if (!sub) return res.status(404).send('Subscription not found');
  const cost = req.body.providerCost ? Math.round(parseFloat(req.body.providerCost) * 100) : 0;
  if (Number.isNaN(cost) || cost < 0) return back(res, sub.id, { err: 'The provider cost is not valid.' });
  const nextDue = req.body.providerNextDue ? parseDateInput(req.body.providerNextDue) : null;
  if (req.body.providerNextDue && !nextDue) return back(res, sub.id, { err: 'Enter the provider\'s next billing date as a real date.' });
  await db.setProviderCost(sub.id, {
    providerName: req.body.providerName,
    providerCost: cost,
    providerNextDue: nextDue ? nextDue.toISOString() : null,
    clientPaysProvider: req.body.clientPaysProvider === '1',
  });
  await store.addEvent(sub.id, 'provider_cost', `${(req.body.providerName || 'Provider').trim()}, ${(cost / 100).toFixed(2)} ${sub.currency}${nextDue ? `, next bill ${isoDate(nextDue)}` : ''}${req.body.clientPaysProvider === '1' ? ', paid by the client directly' : ''}`);
  back(res, sub.id, { msg: 'Provider cost saved. It shows on Running costs.' });
});

router.post('/:id/pause', async (req, res) => {
  const sub = await store.getSubscription(req.params.id);
  if (!sub) return res.status(404).send('Subscription not found');
  const result = await service.pauseSubscription(sub, { until: parseDateInput(req.body.until), reason: req.body.reason });
  if (!result.ok) return back(res, sub.id, { err: result.reason });
  back(res, sub.id, { msg: `Paused until ${req.body.until}. Paid time is kept for afterwards.` });
});

router.post('/:id/resume', async (req, res) => {
  const sub = await store.getSubscription(req.params.id);
  if (!sub) return res.status(404).send('Subscription not found');
  const result = await service.resumeSubscription(sub, { why: 'resumed early' });
  if (!result.ok) return back(res, sub.id, { err: result.reason });
  back(res, sub.id, { msg: `Resumed, paid through ${isoDate(result.paidThrough)}.` });
});

// Usage or an add-on: goes on the next renewal invoice, once.
router.post('/:id/charge', async (req, res) => {
  const sub = await store.getSubscription(req.params.id);
  if (!sub) return res.status(404).send('Subscription not found');
  const description = (req.body.description || '').trim();
  const amount = Math.round(parseFloat(req.body.amount) * 100);
  if (!description) return back(res, sub.id, { err: 'Say what the charge is for.' });
  if (!(amount > 0)) return back(res, sub.id, { err: 'Enter an amount above zero.' });
  await db.addSubscriptionCharge(sub.id, description, amount);
  await store.addEvent(sub.id, 'charge_added', `${description}, ${(amount / 100).toFixed(2)} ${sub.currency}, on the next renewal`);
  back(res, sub.id, { msg: 'Added. It goes on the next renewal invoice.' });
});

router.post('/:id/charges/:chargeId/remove', async (req, res) => {
  const sub = await store.getSubscription(req.params.id);
  if (!sub) return res.status(404).send('Subscription not found');
  await db.removeUnbilledCharge(req.params.chargeId);
  back(res, sub.id, { msg: 'Charge removed.' });
});

router.post('/:id/upfront', async (req, res) => {
  const sub = await store.getSubscription(req.params.id);
  if (!sub) return res.status(404).send('Subscription not found');
  const result = await service.createMultiPeriodInvoice(sub, whole(req.body.periods, 2, 24), {
    discountPercent: whole(req.body.discount || '0', 0, 50) ?? -1,
    base: baseUrl(req),
  });
  if (!result.ok) return back(res, sub.id, { err: result.reason });
  back(res, sub.id, { msg: `Invoice ${result.invoice.invoice_number} created and emailed to the client.` });
});

router.post('/:id/discount', async (req, res) => {
  const sub = await store.getSubscription(req.params.id);
  if (!sub) return res.status(404).send('Subscription not found');
  const percent = whole(req.body.percent, 0, 100);
  const reason = (req.body.reason || '').trim();
  if (percent === null) return back(res, sub.id, { err: 'The discount must be a whole number from 0 to 100.' });
  if (reason.length < 3) return back(res, sub.id, { err: 'Write a short reason, so you remember why.' });
  await store.updateSubscription(sub.id, { discount_percent: percent });
  await store.addEvent(sub.id, 'discount', `${Number(sub.discount_percent) || 0}% to ${percent}%. ${reason}`);
  back(res, sub.id, { msg: percent ? `${percent}% comes off every renewal from the next invoice.` : 'Discount removed.' });
});

router.post('/:id/renewal-invoice', async (req, res) => {
  const sub = await store.getSubscription(req.params.id);
  if (!sub) return res.status(404).send('Subscription not found');

  if (sub.open_invoice_id) return back(res, sub.id, { err: 'There is already an unpaid invoice for this subscription.' });
  const invoice = await service.ensureRenewalInvoice(sub, { base: baseUrl(req), force: true });
  if (!invoice) return back(res, sub.id, { err: 'That period has already been invoiced.' });
  back(res, sub.id, { msg: `Invoice ${invoice.invoice_number} created and emailed to the client.` });
});

module.exports = router;
