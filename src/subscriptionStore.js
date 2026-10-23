// Database access for subscriptions. Kept apart from db.js (which is already
// the size of a small app) but sharing its connection.
const crypto = require('crypto');
const db = require('./db');
const { computeNewPaidThrough, effectiveDueAt } = require('./licensing/stage');
const { INTERVALS, addMonths } = require('./licensing/time');

const sql = () => db.raw;
const nowIso = () => new Date().toISOString();

// Subscription columns an admin edit may change. Anything not listed here
// cannot be set through updateSubscription, however the form is crafted.
const EDITABLE = new Set([
  'project_id',
  'plan_name',
  'amount',
  'billing_interval',
  'paid_through',
  'courtesy_until',
  'grace_days',
  'suspend_after_days',
  'invoice_lead_days',
  'auto_invoice',
  'mode',
  'note',
  'last_stage',
  'discount_percent',
  'ends_at',
  'end_effect',
  'trial_until',
  'paused_at',
  'pause_until',
  'provider_name',
  'provider_cost',
  'provider_next_due',
  'client_pays_provider',
  'next_amount',
  'next_amount_from',
]);

const LIST_SQL = `
  SELECT s.*,
         c.name AS client_name,
         c.email AS client_email,
         p.name AS project_name,
         p.link AS project_link,
         p.app_key AS project_app_key,
         p.last_seen_at AS project_last_seen_at,
         p.last_seen_version AS project_last_seen_version,
         p.last_seen_stage AS project_last_seen_stage,
         p.billing_emails AS project_billing_emails,
         p.sms_numbers AS project_sms_numbers,
         p.notice_note AS project_notice_note,
         (SELECT i.id FROM invoices i
           WHERE i.subscription_id = s.id AND i.status = 'pending'
           ORDER BY i.created_at DESC LIMIT 1) AS open_invoice_id
  FROM subscriptions s
  JOIN clients c ON c.id = s.client_id
  LEFT JOIN projects p ON p.id = s.project_id
`;

async function createSubscription({
  clientId,
  projectId,
  planName,
  amount,
  currency,
  interval,
  paidThrough,
  graceDays,
  suspendAfterDays,
  invoiceLeadDays,
  autoInvoice,
  mode,
  note,
}) {
  const id = db.generateId();
  // An identifier, not a secret: the licence it unlocks is signed, so knowing
  // the key reveals nothing and forges nothing.
  const appKey = `app_${crypto.randomBytes(12).toString('hex')}`;
  await sql().execute({
    sql: `INSERT INTO subscriptions
            (id, app_key, client_id, project_id, plan_name, amount, currency, billing_interval, paid_through,
             grace_days, suspend_after_days, invoice_lead_days, auto_invoice, mode, note, last_stage, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
    args: [
      id,
      appKey,
      clientId,
      projectId || null,
      planName,
      amount,
      currency,
      interval,
      paidThrough,
      graceDays,
      suspendAfterDays,
      invoiceLeadDays,
      autoInvoice ? 1 : 0,
      mode || 'auto',
      note || '',
      nowIso(),
    ],
  });
  await addEvent(id, 'created', `${planName}, paid through ${paidThrough.slice(0, 10)}`);
  return getSubscription(id);
}

async function getSubscription(id) {
  const result = await sql().execute({ sql: `${LIST_SQL} WHERE s.id = ?`, args: [id] });
  return result.rows[0];
}

async function getSubscriptionByAppKey(appKey) {
  const result = await sql().execute({ sql: `${LIST_SQL} WHERE s.app_key = ?`, args: [appKey] });
  return result.rows[0];
}

async function listSubscriptions() {
  const result = await sql().execute(`${LIST_SQL} ORDER BY s.paid_through ASC`);
  return result.rows;
}

async function listSubscriptionsByClient(clientId) {
  const result = await sql().execute({ sql: `${LIST_SQL} WHERE s.client_id = ? ORDER BY s.created_at DESC`, args: [clientId] });
  return result.rows;
}

async function updateSubscription(id, fields) {
  const entries = Object.entries(fields).filter(([key]) => EDITABLE.has(key));
  if (entries.length === 0) return;
  const assignments = entries.map(([key]) => `${key} = ?`).join(', ');
  await sql().execute({
    sql: `UPDATE subscriptions SET ${assignments} WHERE id = ?`,
    args: [...entries.map(([, value]) => value), id],
  });
}

async function addEvent(subscriptionId, kind, detail, at = nowIso()) {
  await sql().execute({
    sql: 'INSERT INTO subscription_events (id, subscription_id, at, kind, detail) VALUES (?, ?, ?, ?, ?)',
    args: [db.generateId(), subscriptionId, at, kind, detail || ''],
  });
}

async function listEvents(subscriptionId, limit = 50) {
  const result = await sql().execute({
    sql: 'SELECT * FROM subscription_events WHERE subscription_id = ? ORDER BY at DESC, rowid DESC LIMIT ?',
    args: [subscriptionId, limit],
  });
  return result.rows;
}

// Remembers when a project's app last asked, but at most once every few minutes: the app
// checks often, and a write per check would be wasted work on a serverless database.
async function touchProjectSeen(projectId, { version, stage, now = new Date(), minGapMinutes = 10 }) {
  const threshold = new Date(now.getTime() - minGapMinutes * 60000).toISOString();
  await sql().execute({
    sql: `UPDATE projects
          SET last_seen_at = ?, last_seen_version = ?, last_seen_stage = ?
          WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)`,
    args: [now.toISOString(), (version || '').slice(0, 40), stage, projectId, threshold],
  });
}

// What a client app asks about. The project's own key is the normal way in. A key that
// used to belong to one of its subscriptions still resolves to that subscription's project,
// so an app configured before projects had keys keeps working.
const PROJECT_SQL = `
  SELECT p.*, c.name AS client_name, c.email AS client_email
  FROM projects p
  JOIN clients c ON c.id = p.client_id
`;

async function getProjectByAppKey(appKey) {
  const direct = await sql().execute({ sql: `${PROJECT_SQL} WHERE p.app_key = ?`, args: [appKey] });
  if (direct.rows[0]) return direct.rows[0];
  const legacy = await sql().execute({
    sql: `${PROJECT_SQL} WHERE p.id = (SELECT s.project_id FROM subscriptions s WHERE s.app_key = ? AND s.project_id IS NOT NULL)`,
    args: [appKey],
  });
  return legacy.rows[0];
}

async function getProjectWithClient(projectId) {
  const result = await sql().execute({ sql: `${PROJECT_SQL} WHERE p.id = ?`, args: [projectId] });
  return result.rows[0];
}

async function listSubscriptionsForProject(projectId) {
  const result = await sql().execute({ sql: `${LIST_SQL} WHERE s.project_id = ? ORDER BY s.created_at`, args: [projectId] });
  return result.rows;
}

// Every invoice for this project that is still waiting to be paid: the renewals AND any
// one-off invoice raised against it. All of it is shown to the app, as the real bill.
async function listOpenInvoicesForProject(projectId) {
  const result = await sql().execute({
    sql: "SELECT * FROM invoices WHERE project_id = ? AND status = 'pending' ORDER BY created_at",
    args: [projectId],
  });
  return result.rows;
}

// Takes the right to send one notice. Returns true only for whoever got there
// first, which is what stops two overlapping job runs both emailing a client.
async function claimNotice(subscriptionId, periodKey, kind, now = new Date()) {
  const result = await sql().execute({
    sql: `INSERT OR IGNORE INTO subscription_notices (id, subscription_id, period_key, kind, claimed_at)
          VALUES (?, ?, ?, ?, ?)`,
    args: [db.generateId(), subscriptionId, periodKey, kind, now.toISOString()],
  });
  return result.rowsAffected > 0;
}

// Gives the claim back when the email could not actually be sent, so the next
// run tries again instead of the client never hearing.
async function releaseNotice(subscriptionId, periodKey, kind) {
  await sql().execute({
    sql: 'DELETE FROM subscription_notices WHERE subscription_id = ? AND period_key = ? AND kind = ?',
    args: [subscriptionId, periodKey, kind],
  });
}

// A subscription belongs to one project, and so does what it bills. When the project
// changes, the invoice still waiting to be paid follows it. Paid invoices stay as the
// record of what was billed at the time.
async function setPendingInvoicesProject(subscriptionId, projectId) {
  await sql().execute({
    sql: "UPDATE invoices SET project_id = ? WHERE subscription_id = ? AND status = 'pending'",
    args: [projectId, subscriptionId],
  });
}

async function getOpenInvoice(subscriptionId) {
  const result = await sql().execute({
    sql: `SELECT * FROM invoices WHERE subscription_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1`,
    args: [subscriptionId],
  });
  return result.rows[0];
}

async function listInvoices(subscriptionId, limit = 24) {
  const result = await sql().execute({
    sql: 'SELECT * FROM invoices WHERE subscription_id = ? ORDER BY created_at DESC LIMIT ?',
    args: [subscriptionId, limit],
  });
  return result.rows;
}

// Renewal invoices a client has started paying (so Paystack may know of a
// payment we never heard about) but that are still unpaid here.
async function listPendingForReconcile({ sinceIso, limit = 30 }) {
  const result = await sql().execute({
    sql: `SELECT * FROM invoices
          WHERE subscription_id IS NOT NULL AND status = 'pending'
            AND last_reference IS NOT NULL AND created_at >= ?
          ORDER BY created_at DESC LIMIT ?`,
    args: [sinceIso, limit],
  });
  return result.rows;
}

// Paid, but the subscription was never told (the process stopped between the
// two steps). The daily job finishes the job.
async function listPaidUnapplied(limit = 50) {
  const result = await sql().execute({
    sql: `SELECT * FROM invoices
          WHERE subscription_id IS NOT NULL AND status = 'paid' AND applied_through IS NULL
          LIMIT ?`,
    args: [limit],
  });
  return result.rows;
}

// Extends a subscription because one of its invoices has been paid.
//
// Safe to call any number of times for the same invoice: the first call does
// the work, every later one finds it already done and returns null. The two
// writes (note the invoice as applied; move paid_through) happen in a single
// transaction, so there is no moment where one has happened and the other has not.
async function applyPayment(invoiceId) {
  const invoice = await db.getInvoice(invoiceId);
  if (!invoice || invoice.status !== 'paid' || !invoice.subscription_id || invoice.applied_through) return null;

  const sub = await getSubscription(invoice.subscription_id);
  if (!sub) return null;

  const dueAt = effectiveDueAt(sub);
  const newPaidThrough = computeNewPaidThrough({
    dueAt,
    invoicePeriodEnd: invoice.period_end || sub.paid_through,
    // A waived invoice covers exactly the period it was for, however late it was waived:
    // treat it as settled on its due date so the late-payment rule never applies to it.
    paidAt: invoice.waived_reason ? dueAt : invoice.paid_at,
    interval: sub.billing_interval,
    graceDays: sub.grace_days,
    periodMonths: invoice.period_months,
  }).toISOString();

  const results = await sql().batch(
    [
      {
        sql: 'UPDATE invoices SET applied_through = ? WHERE id = ? AND applied_through IS NULL',
        args: [newPaidThrough, invoice.id],
      },
      {
        // Only if the line above is ours. paid_through never goes backwards. Paid late, the
        // renewal day moves to the day it was paid (the new period runs from then).
        sql: `UPDATE subscriptions
              SET anchor_day = CASE WHEN ? < paid_through THEN anchor_day ELSE CAST(strftime('%d', ?) AS INTEGER) END,
                  paid_through = MAX(paid_through, ?),
                  courtesy_until = CASE WHEN courtesy_until IS NOT NULL AND courtesy_until <= ? THEN NULL ELSE courtesy_until END
              WHERE id = ?
                AND EXISTS (SELECT 1 FROM invoices WHERE id = ? AND applied_through = ?)`,
        args: [newPaidThrough, newPaidThrough, newPaidThrough, newPaidThrough, sub.id, invoice.id, newPaidThrough],
      },
    ],
    'write'
  );

  if (results[0].rowsAffected === 0) return null; // another caller got there first
  return { subscription: await getSubscription(sub.id), previous: sub, newPaidThrough, invoice };
}

// A renewal refunded in full: the time it bought is taken back, so the subscription is
// paid through exactly as far as it would be had that invoice never been paid. Only
// once per invoice, and only for an invoice that actually moved the subscription.
async function rollBackPayment(invoiceId) {
  const invoice = await db.getInvoice(invoiceId);
  if (!invoice || !invoice.subscription_id || !invoice.applied_through) return null;
  const sub = await getSubscription(invoice.subscription_id);
  if (!sub) return null;
  const months = Number(invoice.period_months) || INTERVALS[sub.billing_interval] || 1;
  const back = addMonths(sub.paid_through, -months).toISOString();
  const results = await sql().batch(
    [
      { sql: 'UPDATE invoices SET applied_through = NULL WHERE id = ? AND applied_through IS NOT NULL', args: [invoice.id] },
      {
        sql: 'UPDATE subscriptions SET paid_through = ? WHERE id = ? AND EXISTS (SELECT 1 FROM invoices WHERE id = ? AND applied_through IS NULL)',
        args: [back, sub.id, invoice.id],
      },
    ],
    'write'
  );
  if (results[0].rowsAffected === 0) return null;
  return { previous: sub, subscription: await getSubscription(sub.id) };
}

module.exports = {
  rollBackPayment,
  createSubscription,
  getSubscription,
  getSubscriptionByAppKey,
  listSubscriptions,
  listSubscriptionsByClient,
  updateSubscription,
  addEvent,
  listEvents,
  touchProjectSeen,
  getProjectByAppKey,
  getProjectWithClient,
  listSubscriptionsForProject,
  listOpenInvoicesForProject,
  claimNotice,
  releaseNotice,
  setPendingInvoicesProject,
  getOpenInvoice,
  listInvoices,
  listPendingForReconcile,
  listPaidUnapplied,
  applyPayment,
};
