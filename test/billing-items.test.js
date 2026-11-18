const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Its own throwaway database, chosen before db.js is loaded.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-items-test-'));
process.env.DB_FILE = path.join(dir, 'test.db');
process.env.DEFAULT_CURRENCY = 'GHS';
process.env.BUSINESS_NAME = 'Test Business';

const db = require('../src/db');
const store = require('../src/subscriptionStore');
const service = require('../src/subscriptions');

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
    subjects: (email) => sent.filter((message) => message.to === email).map((message) => message.subject),
  };
}

async function makeProject(name = 'JKBK Data Hub') {
  counter += 1;
  const clientRecord = await db.createClientRecord({ name: `James ${counter}`, email: `james${counter}@example.com` });
  const project = await db.createProject({ clientId: clientRecord.id, name });
  return { clientRecord, project };
}

function subscribe(clientRecord, project, planName, paidThrough) {
  return store.createSubscription({
    clientId: clientRecord.id,
    projectId: project.id,
    planName,
    amount: 50000,
    currency: 'GHS',
    interval: 'monthly',
    paidThrough,
    graceDays: 7,
    suspendAfterDays: 30,
    invoiceLeadDays: 14,
    autoInvoice: true,
  });
}

function oneTime(clientRecord, project, { description = 'Final project payment', amount = 50000, due = '2026-11-01', pauses = true, graceDays = 7, suspendAfterDays = 30 } = {}) {
  return db.createInvoice({
    clientId: clientRecord.id,
    projectId: project.id,
    clientName: clientRecord.name,
    clientEmail: clientRecord.email,
    description,
    amount,
    currency: 'GHS',
    dueDate: `${due}T00:00:00.000Z`,
    pausesProject: pauses,
    graceDays,
    suspendAfterDays,
  });
}

async function licenceFor(project, now) {
  const row = await store.getProjectWithClient(project.id);
  const [subs, invoices] = await Promise.all([store.listSubscriptionsForProject(project.id), store.listOpenInvoicesForProject(project.id)]);
  return service.licensePayload(row, { subs, invoices, now, base: BASE });
}

async function incomeFor(invoiceId) {
  const result = await db.raw.execute({ sql: 'SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE invoice_id = ?', args: [invoiceId] });
  return Number(result.rows[0].total);
}

test.before(async () => {
  await db.init();
});

// ---------------------------------------------------------------- one-time items

test('a one-time item allowed to limit the project goes through every stage, and paying it clears them', async () => {
  const { clientRecord, project } = await makeProject();
  const item = await oneTime(clientRecord, project, { due: '2026-11-01' });

  assert.equal((await licenceFor(project, at('2026-10-20'))).stage, 'active');
  assert.equal((await licenceFor(project, at('2026-11-03'))).stage, 'grace');
  assert.equal((await licenceFor(project, at('2026-11-15'))).stage, 'restricted');
  const late = await licenceFor(project, at('2026-12-15'));
  assert.equal(late.stage, 'suspended');
  // The app is told a payment to its developer is overdue, and where to look: never what it is.
  assert.match(late.message, /payment to your developer is long overdue/);
  assert.doesNotMatch(late.message, /Final project payment/);
  assert.equal(late.payUrl, `${BASE}/portal`);
  assert.deepEqual(late.subscriptions, [], 'a project fee is not one of the app\'s subscriptions');
  assert.deepEqual(late.invoices, [], 'nor one of its invoices');

  const mail = mailbox();
  await service.recordPayment(item, 'ref-final', { base: BASE, paidAt: at('2026-12-15'), deps: mail.deps });
  const after = await licenceFor(project, at('2026-12-15'));
  assert.equal(after.stage, 'active');
  assert.equal(after.exempt, true, 'nothing left to pay for');
  assert.deepEqual(mail.subjects(clientRecord.email), [`Payment received: ${item.invoice_number}`]);
});

test('a one-time item NOT allowed to limit the project never stops the app, however late', async () => {
  const { clientRecord, project } = await makeProject();
  await oneTime(clientRecord, project, { description: 'Domain renewal', due: '2026-01-01', pauses: false });

  const payload = await licenceFor(project, at('2026-12-01'));
  assert.equal(payload.stage, 'active');
  assert.equal(payload.invoices.length, 0, 'the app never sees the developer\'s own fees; the client sees them in their billing account');
});

test('a project stands at the worst of its subscriptions and its one-time items together', async () => {
  const { clientRecord, project } = await makeProject();
  await subscribe(clientRecord, project, 'App', '2027-03-01T00:00:00.000Z'); // paid ahead
  await oneTime(clientRecord, project, { description: 'Setup fee', due: '2026-11-01' });

  const payload = await licenceFor(project, at('2026-11-15'));
  assert.equal(payload.stage, 'restricted', 'the unpaid setup fee limits the app even though the plan is paid');
  assert.deepEqual(payload.subscriptions.map((s) => [s.name, s.stage]), [['App', 'active']], 'the app lists only its own subscriptions');
});

test('a one-time item uses its own grace and suspend days', async () => {
  const { clientRecord, project } = await makeProject();
  await oneTime(clientRecord, project, { due: '2026-11-01', graceDays: 2, suspendAfterDays: 5 });
  assert.equal((await licenceFor(project, at('2026-11-02'))).stage, 'grace');
  assert.equal((await licenceFor(project, at('2026-11-04'))).stage, 'restricted');
  assert.equal((await licenceFor(project, at('2026-11-07'))).stage, 'suspended');
});

test('one-time reminders go out once each, and one that cannot limit the app never says it will', async () => {
  const { clientRecord, project } = await makeProject();
  const blocking = await oneTime(clientRecord, project, { description: 'Setup fee', due: '2026-11-08' });
  const { clientRecord: other, project: otherProject } = await makeProject();
  await oneTime(other, otherProject, { description: 'Domain renewal', due: '2026-09-01', pauses: false });

  const mail = mailbox();
  await service.runDaily({ now: at('2026-11-01'), base: BASE, deps: mail.deps });
  await service.runDaily({ now: at('2026-11-01'), base: BASE, deps: mail.deps });
  assert.deepEqual(mail.subjects(clientRecord.email), ['Setup fee: payment due in 7 days'], 'sent once, however often the job runs');
  assert.match(mail.sent.find((m) => m.to === clientRecord.email).text, new RegExp(`/pay/${blocking.id}`));

  const late = mail.subjects(other.email);
  assert.deepEqual(late, ['Domain renewal: payment overdue'], 'two months late, but it only ever says overdue');
});

// ---------------------------------------------------------------- part payments

test('a part payment leaves the rest owed, keeps the item holding the app back, and is counted once', async () => {
  const { clientRecord, project } = await makeProject();
  const item = await oneTime(clientRecord, project, { amount: 50000, due: '2026-11-01' });
  const mail = mailbox();

  const part = await service.recordPartPayment(item, 20000, { base: BASE, note: 'Cash', paidAt: at('2026-11-10'), deps: mail.deps });
  assert.equal(part.ok, true);
  assert.equal(part.full, false);
  assert.equal(part.balance, 30000);

  const payload = await licenceFor(project, at('2026-11-15'));
  assert.equal(payload.stage, 'restricted', 'still limited until it is paid in full');
  assert.deepEqual(payload.invoices, [], 'the amounts stay between the developer and the client');
  assert.equal(await incomeFor(item.id), 20000);
  assert.deepEqual(mail.subjects(clientRecord.email), [`Part payment received: ${item.invoice_number}`]);

  // The rest arrives through Paystack.
  const fresh = await db.getInvoice(item.id);
  await service.recordPayment(fresh, 'ref-rest', { base: BASE, paidAt: at('2026-11-15'), deps: mail.deps });
  assert.equal((await db.getInvoice(item.id)).status, 'paid');
  assert.equal(await incomeFor(item.id), 50000, 'income adds up to the invoice, never more');
  assert.equal((await licenceFor(project, at('2026-11-15'))).stage, 'active');
  assert.equal((await db.listInvoicePayments(item.id)).map((p) => p.amount).join('+'), '20000+30000');
});

test('a part payment that covers the whole balance is a full payment', async () => {
  const { clientRecord, project } = await makeProject();
  const item = await oneTime(clientRecord, project, { amount: 10000 });
  const mail = mailbox();
  const result = await service.recordPartPayment(item, 10000, { base: BASE, deps: mail.deps });
  assert.equal(result.full, true);
  assert.equal((await db.getInvoice(item.id)).status, 'paid');
  assert.equal(await incomeFor(item.id), 10000);
});

test('a part payment on a renewal keeps the subscription overdue until the rest is paid', async () => {
  const { clientRecord, project } = await makeProject();
  const sub = await subscribe(clientRecord, project, 'App', '2026-11-01T00:00:00.000Z');
  const mail = mailbox();
  await service.runDaily({ now: at('2026-11-15'), base: BASE, deps: mail.deps });
  const invoice = (await store.listOpenInvoicesForProject(project.id))[0];

  await service.recordPartPayment(invoice, 20000, { base: BASE, deps: mail.deps });
  assert.equal((await licenceFor(project, at('2026-11-15'))).stage, 'restricted');
  assert.equal((await store.getSubscription(sub.id)).paid_through.slice(0, 10), '2026-11-01', 'not moved on by a part payment');

  await service.recordPayment(await db.getInvoice(invoice.id), 'ref-rest-renewal', { base: BASE, paidAt: at('2026-11-15'), deps: mail.deps });
  assert.equal((await licenceFor(project, at('2026-11-15'))).stage, 'active');
  assert.equal(await incomeFor(invoice.id), 50000);
});

test('a payment through Paystack is only accepted for the amount still owed', async () => {
  const { clientRecord, project } = await makeProject();
  const item = await oneTime(clientRecord, project, { amount: 50000 });
  await service.recordPartPayment(item, 20000, { base: BASE, deps: mailbox().deps });
  assert.equal(db.invoiceBalance(await db.getInvoice(item.id)), 30000);
});

test('an invoice cannot be edited below what has already been paid against it', async () => {
  const { clientRecord, project } = await makeProject();
  const item = await oneTime(clientRecord, project, { amount: 50000 });
  await service.recordPartPayment(item, 20000, { base: BASE, deps: mailbox().deps });
  await db.updateInvoice(item.id, { description: 'cut', amount: 10000 });
  assert.equal((await db.getInvoice(item.id)).amount, 50000, 'refused');
  await db.updateInvoice(item.id, { description: 'raised', amount: 60000 });
  assert.equal((await db.getInvoice(item.id)).amount, 60000);
});

// ---------------------------------------------------------------- waivers

test('waiving a renewal moves the subscription on, is never income, and tells the client', async () => {
  const { clientRecord, project } = await makeProject();
  const sub = await subscribe(clientRecord, project, 'App', '2026-11-01T00:00:00.000Z');
  const mail = mailbox();
  await service.runDaily({ now: at('2026-11-15'), base: BASE, deps: mail.deps });
  const invoice = (await store.listOpenInvoicesForProject(project.id))[0];

  const result = await service.waiveInvoice(invoice, 'Goodwill after downtime', { base: BASE, at: at('2026-11-15'), deps: mail.deps });
  assert.equal(result.ok, true);
  const waived = await db.getInvoice(invoice.id);
  assert.equal(waived.status, 'paid');
  assert.equal(waived.waived_reason, 'Goodwill after downtime');
  assert.equal(await incomeFor(invoice.id), 0);
  assert.equal((await store.getSubscription(sub.id)).paid_through.slice(0, 10), '2026-12-01');
  assert.equal((await licenceFor(project, at('2026-11-15'))).stage, 'active');
  assert.match(mail.sent.filter((m) => m.to === clientRecord.email).at(-1).text, /waived/);
});

test('a waiver needs a reason, and only an unpaid invoice can be waived', async () => {
  const { clientRecord, project } = await makeProject();
  const item = await oneTime(clientRecord, project);
  const mail = mailbox();
  assert.equal((await service.waiveInvoice(item, '  ', { deps: mail.deps })).ok, false);
  await service.recordPayment(item, 'ref', { base: BASE, deps: mail.deps });
  assert.equal((await service.waiveInvoice(await db.getInvoice(item.id), 'too late', { deps: mail.deps })).ok, false);
});

test('a waived one-time item stops holding the app back and the totals leave it out', async () => {
  const { clientRecord, project } = await makeProject();
  const item = await oneTime(clientRecord, project, { due: '2026-11-01' });
  assert.equal((await licenceFor(project, at('2026-11-20'))).stage, 'restricted');
  await service.waiveInvoice(item, 'Agreed with the client', { deps: mailbox().deps });
  assert.equal((await licenceFor(project, at('2026-11-20'))).stage, 'active');
  assert.equal(await incomeFor(item.id), 0);
});
