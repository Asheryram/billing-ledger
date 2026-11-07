// What the business looks like from the billing side: who owes what and for how long,
// what comes in each month, a project's whole history on one page, everything as CSV,
// and the audit log of changes made here.
const express = require('express');
const router = express.Router();
const db = require('../db');
const store = require('../subscriptionStore');
const service = require('../subscriptions');
const { requireAdmin } = require('../middleware/auth');
const { INTERVALS, addDays, toDate, isoDate } = require('../licensing/time');
const { balanceOf, isBlockingOneTime, oneTimeAsSubscription, computeStage } = require('../licensing/stage');
const runningCosts = require('../runningCosts');

// Checked on each route: this router is mounted on /admin itself, so a router-wide check
// would also lock the login page.

const sql = async (text, args = []) => (await db.raw.execute({ sql: text, args })).rows;

function viewVars(extra = {}) {
  return {
    businessName: process.env.BUSINESS_NAME || 'Your Business',
    currency: process.env.DEFAULT_CURRENCY || 'GHS',
    ...extra,
  };
}

const monthKey = (date) => toDate(date).toISOString().slice(0, 7);

// Everything owed, oldest debt first, with how late it is.
async function overdueRows(now) {
  const open = await sql(
    `SELECT i.*, p.name AS project_name FROM invoices i LEFT JOIN projects p ON p.id = i.project_id
     WHERE i.status = 'pending' ORDER BY COALESCE(i.due_date, i.created_at)`
  );
  return open
    .map((invoice) => {
      const due = invoice.due_date || invoice.created_at;
      const daysLate = Math.floor((toDate(now).getTime() - toDate(due).getTime()) / 86400000);
      const stage = isBlockingOneTime(invoice)
        ? computeStage(oneTimeAsSubscription(invoice), now).stage
        : invoice.subscription_id
          ? null
          : 'never limits';
      return { invoice, due, daysLate, owed: balanceOf(invoice), stage };
    })
    .sort((a, b) => b.daysLate - a.daysLate);
}

router.get('/reports', requireAdmin, async (req, res) => {
  const now = new Date();
  // Money in different currencies is never added together: the page shows one at a time.
  const currencies = db.supportedCurrencies();
  const currency = currencies.includes(req.query.currency) ? req.query.currency : currencies[0];
  const overdue = (await overdueRows(now)).filter((row) => row.invoice.currency === currency);
  const buckets = { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90: 0 };
  for (const row of overdue) {
    const key = row.daysLate <= 0 ? 'current' : row.daysLate <= 30 ? 'd1_30' : row.daysLate <= 60 ? 'd31_60' : row.daysLate <= 90 ? 'd61_90' : 'd90';
    buckets[key] += row.owed;
  }

  // Recurring revenue: what the live subscriptions bring in a month, discounts applied.
  const subs = await store.listSubscriptions();
  const mrr = {};
  const upcoming = [];
  for (const sub of subs) {
    const view = service.describe(sub, now);
    if (view.exempt || view.ended || sub.mode === 'canceled') continue;
    const discount = Math.min(100, Math.max(0, Number(sub.discount_percent) || 0));
    mrr[sub.currency] = (mrr[sub.currency] || 0) + (sub.amount * (1 - discount / 100)) / (INTERVALS[sub.billing_interval] || 1);
    const due = toDate(view.dueAt);
    if (due.getTime() >= now.getTime() && due.getTime() <= addDays(now, 30).getTime()) upcoming.push({ sub, view });
  }
  upcoming.sort((a, b) => new Date(a.view.dueAt) - new Date(b.view.dueAt));

  // Collections, month by month: money in (never counting credit used), refunds, waived.
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1)).toISOString();
  const payments = await sql(
    "SELECT ip.amount, ip.via, ip.paid_at FROM invoice_payments ip JOIN invoices i ON i.id = ip.invoice_id WHERE ip.paid_at >= ? AND ip.via != 'credit' AND i.currency = ?",
    [since, currency]
  );
  const refunds = await sql("SELECT amount, occurred_at FROM transactions WHERE category = 'Refunds' AND type = 'expense' AND occurred_at >= ? AND currency = ?", [since.slice(0, 10), currency]);
  const waived = await sql('SELECT amount, amount_paid, paid_at FROM invoices WHERE waived_reason IS NOT NULL AND paid_at >= ? AND currency = ?', [since, currency]);
  const providerPaid = await sql(
    "SELECT amount, occurred_at FROM transactions WHERE category IN ('Running costs', 'Payment fees') AND type = 'expense' AND occurred_at >= ? AND currency = ?",
    [since.slice(0, 10), currency]
  );
  const months = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    months.push({ key: monthKey(d), collected: 0, refunded: 0, waived: 0, providers: 0 });
  }
  const byKey = new Map(months.map((m) => [m.key, m]));
  for (const p of payments) byKey.get(monthKey(p.paid_at)) && (byKey.get(monthKey(p.paid_at)).collected += Number(p.amount));
  for (const r of refunds) byKey.get(String(r.occurred_at).slice(0, 7)) && (byKey.get(String(r.occurred_at).slice(0, 7)).refunded += Number(r.amount));
  for (const w of waived) byKey.get(monthKey(w.paid_at)) && (byKey.get(monthKey(w.paid_at)).waived += Number(w.amount) - Number(w.amount_paid));
  for (const p of providerPaid) byKey.get(String(p.occurred_at).slice(0, 7)) && (byKey.get(String(p.occurred_at).slice(0, 7)).providers += Number(p.amount));

  const [credit] = await sql('SELECT COALESCE(SUM(amount), 0) AS total FROM credit_entries WHERE currency = ?', [currency]);
  const unsentEmails = await db.listUnsentEmails(20);
  res.render(
    'reports',
    viewVars({
      overdue: overdue.filter((row) => row.daysLate > 0),
      buckets,
      outstanding: overdue.reduce((sum, row) => sum + row.owed, 0),
      mrr: Object.entries(mrr).map(([code, value]) => ({ code, value: Math.round(value) })),
      upcoming,
      months,
      creditHeld: Number(credit.total),
      jobHealth: await service.dailyJobHealth(now),
      jobRuns: await db.lastJobRuns('daily', 7),
      currency,
      currencies,
      unsentEmails,
    })
  );
});

// One project's whole billing history on one page.
router.get('/projects/:id', requireAdmin, async (req, res) => {
  const project = await store.getProjectWithClient(req.params.id);
  if (!project) return res.status(404).send('Project not found');
  const now = new Date();
  const subs = await store.listSubscriptionsForProject(project.id);
  const invoices = await sql('SELECT * FROM invoices WHERE project_id = ? ORDER BY created_at DESC', [project.id]);
  const payments = await sql(
    `SELECT ip.*, i.invoice_number FROM invoice_payments ip JOIN invoices i ON i.id = ip.invoice_id
     WHERE i.project_id = ? ORDER BY ip.paid_at DESC`,
    [project.id]
  );
  const events = subs.length
    ? await sql(
        `SELECT e.*, s.plan_name FROM subscription_events e JOIN subscriptions s ON s.id = e.subscription_id
         WHERE s.project_id = ? ORDER BY e.at DESC LIMIT 200`,
        [project.id]
      )
    : [];
  const open = invoices.filter((invoice) => invoice.status === 'pending');
  res.render(
    'project',
    viewVars({
      project,
      subs: subs.map((sub) => ({ sub, view: service.describe(sub, now) })),
      invoices,
      payments,
      events,
      licence: service.licensePayload(project, { subs, invoices: open, now }),
      creditBalance: await db.creditBalance(project.client_id, process.env.DEFAULT_CURRENCY || 'GHS'),
      clients: await db.listClients(),
      err: typeof req.query.err === 'string' ? req.query.err.slice(0, 200) : '',
    })
  );
});

// A project changing hands: its subscriptions and unpaid invoices go to the new client.
router.post('/projects/:id/move', requireAdmin, async (req, res) => {
  const project = await db.getProject(req.params.id);
  if (!project) return res.status(404).send('Project not found');
  const reason = (req.body.reason || '').trim();
  if (reason.length < 3) return res.redirect(`/admin/projects/${project.id}?err=${encodeURIComponent('Write a short reason.')}`);
  if (!req.body.clientId || req.body.clientId === project.client_id) {
    return res.redirect(`/admin/projects/${project.id}?err=${encodeURIComponent('Choose a different client.')}`);
  }
  try {
    const target = await db.moveProject(project.id, req.body.clientId);
    for (const sub of await store.listSubscriptionsForProject(project.id)) {
      await store.addEvent(sub.id, 'moved', `project moved to ${target.name}. ${reason}`);
    }
  } catch (err) {
    return res.redirect(`/admin/projects/${project.id}?err=${encodeURIComponent(err.message)}`);
  }
  res.redirect(`/admin/projects/${project.id}`);
});

// ---------------------------------------------------------------- CSV

function csv(rows, columns) {
  const cell = (value) => {
    if (value === null || value === undefined) return '';
    const text = String(value);
    // A leading = + - @ would run as a formula in a spreadsheet: neutralise it.
    const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
    return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return [columns.map(cell).join(','), ...rows.map((row) => columns.map((column) => cell(row[column])).join(','))].join('\r\n');
}

const EXPORTS = {
  invoices: {
    query: 'SELECT * FROM invoices ORDER BY created_at',
    columns: ['invoice_number', 'created_at', 'client_name', 'client_email', 'project_id', 'description', 'amount', 'amount_paid', 'refunded_amount', 'currency', 'status', 'due_date', 'paid_at', 'waived_reason', 'subscription_id', 'period_start', 'period_end'],
  },
  payments: {
    query: 'SELECT ip.*, i.invoice_number, i.client_name, i.currency FROM invoice_payments ip JOIN invoices i ON i.id = ip.invoice_id ORDER BY ip.paid_at',
    columns: ['paid_at', 'invoice_number', 'client_name', 'amount', 'currency', 'via', 'reference', 'note'],
  },
  subscriptions: {
    query: `SELECT s.*, c.name AS client_name, p.name AS project_name FROM subscriptions s JOIN clients c ON c.id = s.client_id
            LEFT JOIN projects p ON p.id = s.project_id ORDER BY c.name, s.plan_name`,
    columns: ['client_name', 'project_name', 'plan_name', 'amount', 'currency', 'billing_interval', 'discount_percent', 'paid_through', 'courtesy_until', 'grace_days', 'suspend_after_days', 'mode', 'ends_at', 'end_effect', 'last_stage', 'created_at'],
  },
  credit: {
    query: 'SELECT ce.*, c.name AS client_name FROM credit_entries ce JOIN clients c ON c.id = ce.client_id ORDER BY ce.created_at',
    columns: ['created_at', 'client_name', 'kind', 'amount', 'currency', 'note', 'invoice_id'],
  },
  transactions: {
    query: 'SELECT * FROM transactions ORDER BY occurred_at',
    columns: ['occurred_at', 'type', 'category', 'party', 'amount', 'currency', 'description', 'invoice_id'],
  },
  audit: {
    query: 'SELECT * FROM audit_log ORDER BY at',
    columns: ['at', 'actor', 'ip', 'method', 'path', 'status', 'detail'],
  },
};

router.get('/export/:kind.csv', requireAdmin, async (req, res) => {
  const spec = EXPORTS[req.params.kind];
  if (!spec) return res.status(404).send('Unknown export');
  const rows = await sql(spec.query);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${req.params.kind}-${isoDate(new Date())}.csv"`);
  res.send(`﻿${csv(rows, spec.columns)}`);
});

// ---------------------------------------------------------------- running costs

router.get('/running-costs', requireAdmin, async (req, res) => {
  const now = new Date();
  // Which month the per-project money shows: ?month=YYYY-MM, this month by default.
  const asked = typeof req.query.month === 'string' && /^\d{4}-\d{2}$/.test(req.query.month) ? req.query.month : null;
  const monthStart = asked ? new Date(`${asked}-01T00:00:00.000Z`) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const nextMonth = new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 1));
  const prevMonth = new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() - 1, 1));
  const monthKey = (d) => d.toISOString().slice(0, 7);
  const bills = await runningCosts.providerBills(now);
  const totals = { overdue: 0, next30: 0, monthlyCost: 0, monthlyMargin: 0 };
  for (const bill of bills) {
    if (bill.state === 'overdue') totals.overdue += bill.cost;
    else if (bill.days <= 30) totals.next30 += bill.cost;
    const months = INTERVALS[bill.sub.billing_interval] || 1;
    totals.monthlyCost += bill.cost / months;
    totals.monthlyMargin += bill.margin / months;
  }
  totals.monthlyCost = Math.round(totals.monthlyCost);
  totals.monthlyMargin = Math.round(totals.monthlyMargin);
  res.render(
    'running-costs',
    viewVars({
      bills,
      totals,
      payments: await db.listProviderPayments(50),
      passOn: await db.listPassOnWaiting(),
      byProject: await db.projectMoneyForMonth(monthStart.toISOString(), nextMonth.toISOString()),
      month: {
        label: monthStart.toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
        prev: monthKey(prevMonth),
        next: nextMonth.getTime() <= now.getTime() ? monthKey(nextMonth) : null,
      },
      msg: typeof req.query.msg === 'string' ? req.query.msg.slice(0, 200) : '',
      err: typeof req.query.err === 'string' ? req.query.err.slice(0, 200) : '',
    })
  );
});

router.post('/running-costs/:subId/paid', requireAdmin, async (req, res) => {
  const sub = await store.getSubscription(req.params.subId);
  if (!sub) return res.redirect('/admin/running-costs');
  const result = await runningCosts.payProvider(sub, { amount: Math.round(parseFloat(req.body.amount) * 100), note: (req.body.note || '').trim() });
  const query = result.ok ? `msg=${encodeURIComponent(`Recorded. Next ${sub.provider_name || 'provider'} bill: ${isoDate(result.nextDue)}.`)}` : `err=${encodeURIComponent(result.reason)}`;
  res.redirect(`/admin/running-costs?${query}`);
});

// Ticks off a one-time invoice's provider: paid, with what it cost when known.
router.post('/running-costs/invoice/:id/passed-on', requireAdmin, async (req, res) => {
  const cents = Math.round(parseFloat(req.body.amount) * 100);
  const done = await db.markPassedOn(req.params.id, { amount: Number.isFinite(cents) && cents > 0 ? cents : 0, note: (req.body.note || '').trim() });
  const query = done ? `msg=${encodeURIComponent('Ticked off: the provider is paid.')}` : `err=${encodeURIComponent('That was already ticked off. Reload the page.')}`;
  res.redirect(`/admin/running-costs?${query}`);
});

router.get('/audit', requireAdmin, async (req, res) => {
  res.render('audit', viewVars({ entries: await db.listAudit(300) }));
});

module.exports = router;
module.exports.csv = csv;
