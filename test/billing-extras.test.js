// Phase 3 billing: more intervals, trials, installments, extra charges, tax, currencies,
// pausing with an end date, and moving a project to another client.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generateKeypair } = require('../src/licensing/token');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-extras-test-'));
Object.assign(process.env, {
  DB_FILE: path.join(dir, 'test.db'),
  TURSO_DATABASE_URL: '',
  TURSO_AUTH_TOKEN: '',
  SMTP_HOST: '',
  SMTP_USER: '',
  SMTP_PASS: '',
  ADMIN_EMAIL: '',
  SESSION_SECRET: 'test-session-secret',
  PAYSTACK_SECRET_KEY: 'sk_test_unit',
  ADMIN_PASSWORD: 'correct horse battery',
  LICENSE_PRIVATE_KEY: generateKeypair().privateKeyBase64,
  DEFAULT_CURRENCY: 'GHS',
  SUPPORTED_CURRENCIES: 'USD, ngn, bad1',
  BUSINESS_NAME: 'Test Business',
  TAX_NAME: '',
  TAX_PERCENT: '',
});

const app = require('../src/server');
const db = require('../src/db');
const store = require('../src/subscriptionStore');
const service = require('../src/subscriptions');
const { addInterval } = require('../src/licensing/time');

const BASE = 'https://billing.test';
const at = (text) => new Date(`${text}T00:00:00.000Z`);
let counter = 0;

function mailbox() {
  const sent = [];
  return {
    sent,
    deps: {
      sendEmail: async (message) => (sent.push(message), true),
      sendAdminEmail: async (message) => (sent.push({ ...message, to: 'admin' }), true),
      verifyTransaction: async () => {
        throw new Error('Transaction reference not found');
      },
    },
  };
}

async function makeProject(name = 'App') {
  counter += 1;
  const clientRecord = await db.createClientRecord({ name: `Esi ${counter}`, email: `esi${counter}@example.com` });
  const project = await db.createProject({ clientId: clientRecord.id, name });
  return { clientRecord, project };
}

function subscribe(clientRecord, project, paidThrough, overrides = {}) {
  return store.createSubscription({
    clientId: clientRecord.id,
    projectId: project.id,
    planName: 'Plan',
    amount: 10000,
    currency: 'GHS',
    interval: 'monthly',
    paidThrough,
    graceDays: 7,
    suspendAfterDays: 30,
    invoiceLeadDays: 14,
    autoInvoice: true,
    ...overrides,
  });
}

async function stageOf(project, now) {
  const row = await store.getProjectWithClient(project.id);
  const [subs, invoices] = await Promise.all([store.listSubscriptionsForProject(project.id), store.listOpenInvoicesForProject(project.id)]);
  return service.licensePayload(row, { subs, invoices, now, base: BASE });
}

let server;
let origin;
let cookie = '';
async function request(method, url, body) {
  const response = await fetch(origin + url, {
    method,
    redirect: 'manual',
    headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
    body: body ? new URLSearchParams(body).toString() : undefined,
  });
  const set = response.headers.getSetCookie();
  if (set.length) cookie = set.map((header) => header.split(';')[0]).join('; ');
  return response;
}

test.before(async () => {
  server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  await request('GET', '/');
  await request('POST', '/admin/login', { password: 'correct horse battery' });
});

test.after(() => server.close());

test('every two and every six months renew by exactly that much', () => {
  assert.equal(addInterval(at('2026-01-31'), 'every_2_months').toISOString().slice(0, 10), '2026-03-31');
  assert.equal(addInterval(at('2026-08-31'), 'every_6_months').toISOString().slice(0, 10), '2027-02-28');
});

test('the supported currencies are the default plus valid listed codes', () => {
  assert.deepEqual(db.supportedCurrencies(), ['GHS', 'USD', 'NGN']);
});

test('tax is added on top of new invoices and kept on record, and none is added when unset', async () => {
  const { clientRecord, project } = await makeProject();
  const plain = await db.createInvoice({ clientId: clientRecord.id, projectId: project.id, clientName: 'x', clientEmail: 'x@example.com', description: 'a', amount: 10000, currency: 'GHS' });
  assert.equal(plain.amount, 10000);
  assert.equal(plain.tax_amount, 0);

  process.env.TAX_NAME = 'VAT';
  process.env.TAX_PERCENT = '15';
  try {
    const taxed = await db.createInvoice({ clientId: clientRecord.id, projectId: project.id, clientName: 'x', clientEmail: 'x@example.com', description: 'b', amount: 10000, currency: 'GHS' });
    assert.equal(taxed.amount, 11500, 'the client pays the price plus tax');
    assert.equal(taxed.tax_amount, 1500);
    assert.equal(taxed.tax_name, 'VAT');
    const page = await (await fetch(`${origin}/pay/${taxed.id}`)).text();
    assert.match(page, /Includes VAT \(15%\): 15\.00 GHS/);
  } finally {
    process.env.TAX_NAME = '';
    process.env.TAX_PERCENT = '';
  }
});

test('a free trial starts today, is labelled, and the first invoice goes out before it ends', async () => {
  const { clientRecord, project } = await makeProject();
  await request('POST', '/admin/subscriptions', {
    clientId: clientRecord.id, projectId: project.id, planName: 'Trial plan', amount: '50', currency: 'USD', interval: 'monthly',
    paidThrough: '2020-01-01', trialDays: '30', autoInvoice: 'on',
  });
  const [sub] = await store.listSubscriptionsForProject(project.id);
  assert.equal(sub.currency, 'USD');
  assert.ok(sub.trial_until, 'the trial is recorded');
  const ends = new Date(sub.trial_until);
  assert.equal(Math.round((ends - Date.now()) / 86400000), 30);
  assert.match(service.describe(sub).label, /^Free trial, ends /);
  assert.equal((await stageOf(project, new Date())).stage, 'active');
  assert.equal((await stageOf(project, new Date())).subscriptions[0].trialUntil, sub.trial_until);
});

test('installments split one item into monthly parts that add up exactly, each with its own due date', async () => {
  const { clientRecord, project } = await makeProject();
  await request('POST', '/admin/invoices', {
    clientId: clientRecord.id, projectId: project.id, description: 'Build', amount: '100', currency: 'GHS',
    dueDate: '2026-11-01', installments: '3', pausesProject: '1',
  });
  const parts = (await store.listOpenInvoicesForProject(project.id)).sort((a, b) => a.due_date.localeCompare(b.due_date));
  assert.deepEqual(parts.map((p) => p.amount), [3333, 3333, 3334]);
  assert.deepEqual(parts.map((p) => p.due_date.slice(0, 10)), ['2026-11-01', '2026-12-01', '2027-01-01']);
  assert.deepEqual(parts.map((p) => p.description), ['Build (1 of 3)', 'Build (2 of 3)', 'Build (3 of 3)']);
  // Only the overdue part limits the app; the later ones are not due yet.
  assert.equal((await stageOf(project, at('2026-11-15'))).stage, 'restricted');
});

test('extra charges go on the next renewal invoice once, and not again', async () => {
  const { clientRecord, project } = await makeProject();
  const sub = await subscribe(clientRecord, project, '2026-11-20T00:00:00.000Z');
  await db.addSubscriptionCharge(sub.id, 'Extra SMS', 2500);
  const removed = await db.addSubscriptionCharge(sub.id, 'Mistake', 999);
  await db.removeUnbilledCharge(removed);
  const mail = mailbox();
  await service.runDaily({ now: at('2026-11-10'), base: BASE, deps: mail.deps });
  const [invoice] = await store.listOpenInvoicesForProject(project.id);
  assert.equal(invoice.amount, 12500);
  assert.match(invoice.description, /plus Extra SMS 25\.00/);
  assert.equal((await db.listUnbilledCharges(sub.id)).length, 0);

  await service.recordPayment(invoice, 'ref', { base: BASE, paidAt: at('2026-11-12'), deps: mail.deps });
  await service.runDaily({ now: at('2026-12-10'), base: BASE, deps: mail.deps });
  const [next] = await store.listOpenInvoicesForProject(project.id);
  assert.equal(next.amount, 10000, 'the charge was billed once');
});

test('a pause with an end date keeps the paid time for afterwards and resumes on its own', async () => {
  const { clientRecord, project } = await makeProject();
  const sub = await subscribe(clientRecord, project, '2026-11-30T00:00:00.000Z');
  const result = await service.pauseSubscription(sub, { until: at('2026-12-20'), reason: 'Closed for the season', now: at('2026-11-20') });
  assert.equal(result.ok, true);
  assert.equal((await stageOf(project, at('2026-12-10'))).stage, 'active', 'nothing is limited while paused');
  assert.equal(service.describe(await store.getSubscription(sub.id), at('2026-12-01')).label, 'Paused until 2026-12-20');

  await service.runDaily({ now: at('2026-12-20'), base: BASE, deps: mailbox().deps });
  const back = await store.getSubscription(sub.id);
  assert.equal(back.mode, 'auto');
  assert.equal(back.paid_through.slice(0, 10), '2026-12-30', 'the 10 paid days left at the pause are still there');
  assert.equal((await service.pauseSubscription(back, { until: at('2026-01-01'), reason: 'past date', now: at('2026-12-21') })).ok, false);
});

test('moving a project takes its subscriptions and unpaid invoices to the new client, and leaves the rest', async () => {
  const { clientRecord, project } = await makeProject('Sold app');
  const sub = await subscribe(clientRecord, project, '2026-11-20T00:00:00.000Z');
  const mail = mailbox();
  const paid = await db.createInvoice({ clientId: clientRecord.id, projectId: project.id, clientName: clientRecord.name, clientEmail: clientRecord.email, description: 'old', amount: 500, currency: 'GHS' });
  await service.recordPayment(paid, 'ref-old', { deps: mail.deps });
  await service.runDaily({ now: at('2026-11-10'), base: BASE, deps: mail.deps });
  await db.addCredit({ clientId: clientRecord.id, amount: 700, currency: 'GHS', kind: 'credit_note', note: 'kept' });

  const buyer = await db.createClientRecord({ name: 'Buyer', email: 'buyer@example.com' });
  const response = await request('POST', `/admin/projects/${project.id}/move`, { clientId: buyer.id, reason: 'Sold the business' });
  assert.equal(response.status, 302);
  assert.equal((await db.getProject(project.id)).client_id, buyer.id);
  assert.equal((await store.getSubscription(sub.id)).client_id, buyer.id);
  const [open] = await store.listOpenInvoicesForProject(project.id);
  assert.equal(open.client_email, 'buyer@example.com');
  assert.equal((await db.getInvoice(paid.id)).client_id, clientRecord.id, 'a paid invoice stays with whoever paid it');
  assert.equal(await db.creditBalance(clientRecord.id, 'GHS'), 700, 'credit stays with the old client');
});
