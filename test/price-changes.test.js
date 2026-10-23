// Changing a subscription's price: announced, from the right period, never touching what was
// already paid, and repricing an invoice already sent only when nothing has been paid on it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'price-changes-test-'));
process.env.DB_FILE = path.join(dir, 'test.db');
process.env.DEFAULT_CURRENCY = 'GHS';
process.env.BUSINESS_NAME = 'Test Business';
process.env.TAX_PERCENT = '';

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
      sendEmail: async (m) => (sent.push(m), true),
      sendAdminEmail: async (m) => (sent.push({ ...m, to: 'admin' }), true),
      verifyTransaction: async () => {
        throw new Error('not found');
      },
    },
  };
}

async function subscription(paidThrough = '2026-11-20T00:00:00.000Z', overrides = {}) {
  counter += 1;
  const clientRecord = await db.createClientRecord({ name: `Kwesi ${counter}`, email: `kwesi${counter}@example.com` });
  const project = await db.createProject({ clientId: clientRecord.id, name: 'App' });
  const sub = await store.createSubscription({
    clientId: clientRecord.id, projectId: project.id, planName: 'Hosting', amount: 10000, currency: 'GHS', interval: 'monthly',
    paidThrough, graceDays: 7, suspendAfterDays: 30, invoiceLeadDays: 14, autoInvoice: true, ...overrides,
  });
  return { clientRecord, project, sub };
}

const openInvoices = (project) => store.listOpenInvoicesForProject(project.id);

test.before(async () => {
  await db.init();
});

test('a change from the next renewal is announced, used on that invoice, and then becomes the price', async () => {
  const { clientRecord, project, sub } = await subscription();
  const mail = mailbox();
  const result = await service.schedulePriceChange(sub, { amount: 15000, reason: 'Our host raised its prices', base: BASE, deps: mail.deps, now: at('2026-11-01') });
  assert.equal(result.ok, true);
  assert.equal(result.effective.toISOString().slice(0, 10), '2026-11-20');
  const notice = mail.sent.find((m) => m.to === clientRecord.email);
  assert.equal(notice.subject, 'Hosting: new price from 2026-11-20');
  assert.match(notice.text, /goes up from 100\.00 to 150\.00 GHS a month\. Our host raised its prices/);

  const waiting = await store.getSubscription(sub.id);
  assert.equal(waiting.amount, 10000, 'the current price is unchanged until then');
  assert.equal(waiting.next_amount, 15000);

  await service.runDaily({ now: at('2026-11-10'), base: BASE, deps: mail.deps });
  const [invoice] = await openInvoices(project);
  assert.equal(invoice.amount, 15000, 'the renewal from 20 Nov is at the new price');
  const after = await store.getSubscription(sub.id);
  assert.equal(after.amount, 15000, 'and from then on it simply is the price');
  assert.equal(after.next_amount, null);
});

test('a change from a later date leaves the next renewal at the old price', async () => {
  const { project, sub } = await subscription();
  const mail = mailbox();
  await service.schedulePriceChange(sub, { amount: 15000, from: at('2027-01-01'), reason: 'New year pricing', deps: mail.deps });

  await service.runDaily({ now: at('2026-11-10'), base: BASE, deps: mail.deps });
  const [first] = await openInvoices(project);
  assert.equal(first.amount, 10000, 'the period from 20 Nov starts before 1 Jan');
  await service.recordPayment(first, 'ref-1', { base: BASE, paidAt: at('2026-11-15'), deps: mail.deps });

  await service.runDaily({ now: at('2026-12-10'), base: BASE, deps: mail.deps });
  const [second] = await openInvoices(project);
  assert.equal(second.amount, 10000, 'the period from 20 Dec also starts before 1 Jan');
  await service.recordPayment(second, 'ref-2', { base: BASE, paidAt: at('2026-12-15'), deps: mail.deps });

  await service.runDaily({ now: at('2027-01-10'), base: BASE, deps: mail.deps });
  const [third] = await openInvoices(project);
  assert.equal(third.amount, 15000, 'the period from 20 Jan is at the new price');
});

test('an invoice already sent at the old price is updated, but only if nothing has been paid on it', async () => {
  const { project, sub } = await subscription();
  const mail = mailbox();
  await service.runDaily({ now: at('2026-11-10'), base: BASE, deps: mail.deps });
  const [sent] = await openInvoices(project);
  assert.equal(sent.amount, 10000);

  const result = await service.schedulePriceChange(await store.getSubscription(sub.id), { amount: 12000, reason: 'Price update', deps: mail.deps });
  assert.equal(result.repriced.amount, 12000);
  assert.match(mail.sent.at(-1).text, new RegExp(`${sent.invoice_number} has been updated to 120\\.00`));

  // Partly paid: never repriced behind the client's back.
  const { project: p2, sub: s2 } = await subscription();
  await service.runDaily({ now: at('2026-11-10'), base: BASE, deps: mail.deps });
  const [partly] = await openInvoices(p2);
  await service.recordPartPayment(partly, 3000, { deps: mail.deps });
  const second = await service.schedulePriceChange(await store.getSubscription(s2.id), { amount: 12000, reason: 'Price update', deps: mail.deps });
  assert.equal(second.repriced, null);
  assert.equal((await db.getInvoice(partly.id)).amount, 10000);
});

test('a discount still comes off the new price', async () => {
  const { project, sub } = await subscription();
  await store.updateSubscription(sub.id, { discount_percent: 10 });
  const mail = mailbox();
  await service.schedulePriceChange(await store.getSubscription(sub.id), { amount: 20000, reason: 'Upgrade', deps: mail.deps });
  await service.runDaily({ now: at('2026-11-10'), base: BASE, deps: mail.deps });
  const [invoice] = await openInvoices(project);
  assert.equal(invoice.amount, 18000);
});

test('several periods upfront are each billed at the price in force for them', async () => {
  const { sub } = await subscription();
  const mail = mailbox();
  await service.schedulePriceChange(sub, { amount: 20000, from: at('2027-01-20'), reason: 'New year', deps: mail.deps });
  const { invoice } = await service.createMultiPeriodInvoice(await store.getSubscription(sub.id), 4, { deps: mail.deps });
  // 20 Nov and 20 Dec at 100.00, 20 Jan and 20 Feb at 200.00.
  assert.equal(invoice.amount, 60000);
});

test('a scheduled change can be called off, and nonsense is refused', async () => {
  const { sub } = await subscription();
  const mail = mailbox();
  assert.equal((await service.schedulePriceChange(sub, { amount: 0, reason: 'x x x', deps: mail.deps })).ok, false);
  assert.equal((await service.schedulePriceChange(sub, { amount: 15000, reason: '', deps: mail.deps })).ok, false);
  assert.equal((await service.schedulePriceChange(sub, { amount: 10000, reason: 'same price', deps: mail.deps })).ok, false);
  await service.schedulePriceChange(sub, { amount: 15000, reason: 'Upgrade', deps: mail.deps });
  assert.equal((await service.cancelPriceChange(await store.getSubscription(sub.id), { reason: 'agreed to keep it' })).ok, true);
  assert.equal((await store.getSubscription(sub.id)).next_amount, null);
});

test('the app is told about a coming price change, so it can show it', async () => {
  const { project, sub } = await subscription();
  await service.schedulePriceChange(sub, { amount: 15000, from: at('2027-01-01'), reason: 'New year', deps: mailbox().deps });
  const row = await store.getProjectWithClient(project.id);
  const payload = service.licensePayload(row, { subs: await store.listSubscriptionsForProject(project.id), invoices: [], now: at('2026-11-01') });
  assert.equal(payload.subscriptions[0].amount, 10000);
  assert.equal(payload.subscriptions[0].nextAmount, 15000);
  assert.equal(payload.subscriptions[0].nextAmountFrom.slice(0, 10), '2027-01-01');
});
