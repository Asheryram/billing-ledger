const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-credit-test-'));
process.env.DB_FILE = path.join(dir, 'test.db');
process.env.DEFAULT_CURRENCY = 'GHS';
process.env.BUSINESS_NAME = 'Test Business';

const db = require('../src/db');
const store = require('../src/subscriptionStore');
const service = require('../src/subscriptions');

const BASE = 'https://billing.test';
const at = (text) => new Date(`${text}T00:00:00.000Z`);
let counter = 0;

function mailbox(extra = {}) {
  const sent = [];
  return {
    sent,
    deps: {
      sendEmail: async (message) => (sent.push(message), true),
      sendAdminEmail: async (message) => (sent.push({ ...message, to: 'admin' }), true),
      verifyTransaction: async () => {
        throw new Error('Transaction reference not found');
      },
      refundTransaction: async () => ({ status: 'pending' }),
      ...extra,
    },
    subjects: (email) => sent.filter((message) => message.to === email).map((message) => message.subject),
  };
}

async function makeProject() {
  counter += 1;
  const clientRecord = await db.createClientRecord({ name: `Ama ${counter}`, email: `ama${counter}@example.com` });
  const project = await db.createProject({ clientId: clientRecord.id, name: 'Shop' });
  return { clientRecord, project };
}

function subscribe(clientRecord, project, paidThrough, overrides = {}) {
  return store.createSubscription({
    clientId: clientRecord.id,
    projectId: project.id,
    planName: 'App',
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

function invoiceFor(clientRecord, project, amount = 10000) {
  return db.createInvoice({
    clientId: clientRecord.id,
    projectId: project.id,
    clientName: clientRecord.name,
    clientEmail: clientRecord.email,
    description: 'Work',
    amount,
    currency: 'GHS',
  });
}

async function income(invoiceId) {
  const r = await db.raw.execute({
    sql: "SELECT COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE -amount END), 0) AS net FROM transactions WHERE invoice_id = ?",
    args: [invoiceId],
  });
  return Number(r.rows[0].net);
}

async function licenceStage(project, now) {
  const row = await store.getProjectWithClient(project.id);
  const [subs, invoices] = await Promise.all([store.listSubscriptionsForProject(project.id), store.listOpenInvoicesForProject(project.id)]);
  return service.licensePayload(row, { subs, invoices, now, base: BASE }).stage;
}

test.before(async () => {
  await db.init();
});

// ---------------------------------------------------------------- overpayment and credit

test('paying more than owed settles the invoice and keeps the rest as credit, counted as income once', async () => {
  const { clientRecord, project } = await makeProject();
  const invoice = await invoiceFor(clientRecord, project, 10000);
  const mail = mailbox();

  const result = await service.recordPartPayment(invoice, 15000, { base: BASE, note: 'Bank transfer', deps: mail.deps });
  assert.equal(result.full, true);
  assert.equal((await db.getInvoice(invoice.id)).status, 'paid');
  assert.equal(await db.creditBalance(clientRecord.id, 'GHS'), 5000);
  assert.equal(await income(invoice.id), 15000, 'all the money that arrived is income, once');
  assert.ok(mail.subjects(clientRecord.email).includes('Extra payment kept as credit'));
});

test('credit pays the next invoice automatically and is never income a second time', async () => {
  const { clientRecord, project } = await makeProject();
  await db.addCredit({ clientId: clientRecord.id, amount: 4000, currency: 'GHS', kind: 'credit_note', note: 'goodwill' });
  const invoice = await invoiceFor(clientRecord, project, 10000);
  const mail = mailbox();

  const used = await service.applyAccountCredit(invoice, { base: BASE, deps: mail.deps });
  assert.deepEqual(used, { used: 4000, paid: false });
  const after = await db.getInvoice(invoice.id);
  assert.equal(db.invoiceBalance(after), 6000, 'only the rest is owed');
  assert.equal(await db.creditBalance(clientRecord.id, 'GHS'), 0);
  assert.equal(await income(invoice.id), 0, 'a credit note is not income');

  await service.recordPayment(after, 'ref-rest', { base: BASE, deps: mail.deps });
  assert.equal(await income(invoice.id), 6000, 'only the money that actually arrived');
});

test('credit that covers a renewal settles it, so the client is never asked to pay', async () => {
  const { clientRecord, project } = await makeProject();
  const sub = await subscribe(clientRecord, project, '2026-11-20T00:00:00.000Z');
  await db.addCredit({ clientId: clientRecord.id, amount: 25000, currency: 'GHS', kind: 'overpayment', note: 'earlier' });
  const mail = mailbox();

  await service.runDaily({ now: at('2026-11-10'), base: BASE, deps: mail.deps });
  assert.equal((await store.getSubscription(sub.id)).paid_through.slice(0, 10), '2026-12-20');
  assert.equal(await db.creditBalance(clientRecord.id, 'GHS'), 15000);
  assert.ok(!mail.subjects(clientRecord.email).some((s) => /Invoice for your/.test(s)), 'no "please pay" email');
  assert.ok(mail.subjects(clientRecord.email).includes('Payment received for App'));
});

test('two invoices drawing at once never take more credit than there is', async () => {
  const { clientRecord, project } = await makeProject();
  await db.addCredit({ clientId: clientRecord.id, amount: 10000, currency: 'GHS', kind: 'credit_note', note: 'x' });
  const a = await invoiceFor(clientRecord, project, 10000);
  const b = await invoiceFor(clientRecord, project, 10000);
  const mail = mailbox();
  await Promise.all([service.applyAccountCredit(a, { deps: mail.deps }), service.applyAccountCredit(b, { deps: mail.deps })]);
  const paid = [await db.getInvoice(a.id), await db.getInvoice(b.id)].filter((i) => i.status === 'paid').length;
  assert.equal(paid, 1);
  assert.equal(await db.creditBalance(clientRecord.id, 'GHS'), 0);
});

test('a credit note pays open invoices oldest first and tells the client', async () => {
  const { clientRecord, project } = await makeProject();
  const first = await invoiceFor(clientRecord, project, 3000);
  const second = await invoiceFor(clientRecord, project, 3000);
  const mail = mailbox();
  const result = await service.addCreditNote(clientRecord, 4000, 'Goodwill after the outage', { base: BASE, deps: mail.deps });
  assert.equal(result.ok, true);
  assert.equal((await db.getInvoice(first.id)).status, 'paid');
  assert.equal(db.invoiceBalance(await db.getInvoice(second.id)), 2000);
  assert.equal(result.balance, 0);
  assert.ok(mail.subjects(clientRecord.email).includes('Credit added to your account'));
  assert.equal((await service.addCreditNote(clientRecord, 100, '', { deps: mail.deps })).ok, false, 'a reason is required');
});

// ---------------------------------------------------------------- several periods at once

test('an invoice for six months, paid on time, moves the subscription on by six months', async () => {
  const { clientRecord, project } = await makeProject();
  const sub = await subscribe(clientRecord, project, '2026-11-20T00:00:00.000Z');
  const mail = mailbox();
  const result = await service.createMultiPeriodInvoice(sub, 6, { discountPercent: 10, base: BASE, deps: mail.deps });
  assert.equal(result.ok, true);
  assert.equal(result.invoice.amount, 54000, 'six months at 100.00 less 10%');
  assert.equal(result.invoice.period_end.slice(0, 10), '2027-05-20');

  await service.recordPayment(result.invoice, 'ref-six', { base: BASE, paidAt: at('2026-11-18'), deps: mail.deps });
  assert.equal((await store.getSubscription(sub.id)).paid_through.slice(0, 10), '2027-05-20');
});

test('the same six months paid late still buys all six, from the day it is paid', async () => {
  const { clientRecord, project } = await makeProject();
  const sub = await subscribe(clientRecord, project, '2026-11-20T00:00:00.000Z');
  const mail = mailbox();
  const { invoice } = await service.createMultiPeriodInvoice(sub, 6, { base: BASE, deps: mail.deps });
  await service.recordPayment(invoice, 'ref-late', { base: BASE, paidAt: at('2027-01-10'), deps: mail.deps });
  assert.equal((await store.getSubscription(sub.id)).paid_through.slice(0, 10), '2027-07-10');
});

test('several periods at once are refused while another invoice is open, or out of range', async () => {
  const { clientRecord, project } = await makeProject();
  const sub = await subscribe(clientRecord, project, '2026-11-20T00:00:00.000Z');
  const mail = mailbox();
  assert.equal((await service.createMultiPeriodInvoice(sub, 1, { deps: mail.deps })).ok, false);
  assert.equal((await service.createMultiPeriodInvoice(sub, 3, { discountPercent: 80, deps: mail.deps })).ok, false);
  await service.createMultiPeriodInvoice(sub, 3, { deps: mail.deps });
  assert.equal((await service.createMultiPeriodInvoice(await store.getSubscription(sub.id), 3, { deps: mail.deps })).ok, false);
});

test('a standing discount comes off every renewal invoice', async () => {
  const { clientRecord, project } = await makeProject();
  const sub = await subscribe(clientRecord, project, '2026-11-20T00:00:00.000Z');
  await store.updateSubscription(sub.id, { discount_percent: 25 });
  await service.runDaily({ now: at('2026-11-10'), base: BASE, deps: mailbox().deps });
  const [invoice] = await store.listOpenInvoicesForProject(project.id);
  assert.equal(invoice.amount, 7500);
  assert.match(invoice.description, /25% discount/);
});

// ---------------------------------------------------------------- refunds

test('a full refund of a renewal takes back the time it bought and the app is limited again', async () => {
  const { clientRecord, project } = await makeProject();
  const sub = await subscribe(clientRecord, project, '2026-11-01T00:00:00.000Z');
  const mail = mailbox();
  await service.runDaily({ now: at('2026-10-25'), base: BASE, deps: mail.deps });
  const [invoice] = await store.listOpenInvoicesForProject(project.id);
  await service.recordPayment(invoice, 'ref-paid', { base: BASE, paidAt: at('2026-10-30'), deps: mail.deps });
  assert.equal((await store.getSubscription(sub.id)).paid_through.slice(0, 10), '2026-12-01');

  const paid = await db.getInvoice(invoice.id);
  const result = await service.refundInvoice(paid, 10000, 'Charged by mistake', { throughPaystack: true, base: BASE, deps: mail.deps, now: at('2026-11-20') });
  assert.equal(result.ok, true, result.reason);
  assert.equal((await db.getInvoice(invoice.id)).status, 'refunded');
  assert.equal((await store.getSubscription(sub.id)).paid_through.slice(0, 10), '2026-11-01', 'back to where it was');
  assert.equal(await licenceStage(project, at('2026-11-20')), 'restricted');
  assert.equal(await income(invoice.id), 0, 'income and refund cancel out');
  assert.ok(mail.subjects(clientRecord.email).includes(`Refund for ${invoice.invoice_number}`));

  // A late duplicate of the original Paystack event must not mark it paid again.
  assert.equal(await db.markPaid(invoice.id, 'ref-paid'), false);
  // And the daily job must not re-apply the refunded payment.
  await service.runDaily({ now: at('2026-11-21'), base: BASE, deps: mail.deps });
  assert.equal((await store.getSubscription(sub.id)).paid_through.slice(0, 10), '2026-11-01');
});

test('a partial refund is only money: the invoice stays paid and the subscription stays put', async () => {
  const { clientRecord, project } = await makeProject();
  const sub = await subscribe(clientRecord, project, '2026-11-01T00:00:00.000Z');
  const mail = mailbox();
  await service.runDaily({ now: at('2026-10-25'), base: BASE, deps: mail.deps });
  const [invoice] = await store.listOpenInvoicesForProject(project.id);
  await service.recordPayment(invoice, 'ref-paid-partial', { base: BASE, paidAt: at('2026-10-30'), deps: mail.deps });

  const result = await service.refundInvoice(await db.getInvoice(invoice.id), 3000, 'Partial goodwill', { base: BASE, deps: mail.deps });
  assert.equal(result.ok, true);
  const after = await db.getInvoice(invoice.id);
  assert.equal(after.status, 'paid');
  assert.equal(after.refunded_amount, 3000);
  assert.equal((await store.getSubscription(sub.id)).paid_through.slice(0, 10), '2026-12-01');
  assert.equal((await service.refundInvoice(after, 8000, 'too much', { deps: mail.deps })).ok, false, 'never more than was paid');
});

test('a refund through Paystack is refused for money that did not come through Paystack, and Paystack errors stop it', async () => {
  const { clientRecord, project } = await makeProject();
  const invoice = await invoiceFor(clientRecord, project, 5000);
  const mail = mailbox({ refundTransaction: async () => { throw new Error('Insufficient balance'); } });
  await service.recordPayment(invoice, null, { via: 'manual', note: 'cash', deps: mail.deps });
  const manual = await db.getInvoice(invoice.id);
  assert.equal((await service.refundInvoice(manual, 5000, 'by hand', { throughPaystack: true, deps: mail.deps })).ok, false);

  const other = await invoiceFor(clientRecord, project, 5000);
  await service.recordPayment(other, 'ref-ps', { deps: mail.deps });
  const failed = await service.refundInvoice(await db.getInvoice(other.id), 5000, 'card', { throughPaystack: true, deps: mail.deps });
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /Insufficient balance/);
  assert.equal((await db.getInvoice(other.id)).status, 'paid', 'nothing recorded when Paystack refused');
});

test('totals: refunds and waivers are taken out of what was paid', async () => {
  const before = await db.getInvoiceStats();
  const { clientRecord, project } = await makeProject();
  const invoice = await invoiceFor(clientRecord, project, 2000);
  await service.recordPayment(invoice, 'ref-x', { deps: mailbox().deps });
  await service.refundInvoice(await db.getInvoice(invoice.id), 500, 'part back', { deps: mailbox().deps });
  const after = await db.getInvoiceStats();
  assert.equal(Number(after.total_paid) - Number(before.total_paid), 1500);
});
