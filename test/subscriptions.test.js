const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Its own throwaway database, chosen before db.js is loaded.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subs-test-'));
process.env.DB_FILE = path.join(dir, 'test.db');
process.env.DEFAULT_CURRENCY = 'GHS';
process.env.BUSINESS_NAME = 'Test Business';

const db = require('../src/db');
const store = require('../src/subscriptionStore');
const service = require('../src/subscriptions');

const BASE = 'https://billing.test';
const at = (text) => new Date(`${text}T00:00:00.000Z`);
let counter = 0;

// Captures every email instead of sending it.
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
    to: (email) => sent.filter((message) => message.to === email),
    subjects: (email) => sent.filter((message) => message.to === email).map((message) => message.subject),
  };
}

async function makeSubscription(overrides = {}) {
  counter += 1;
  const clientRecord = await db.createClientRecord({ name: `Client ${counter}`, email: `client${counter}@example.com` });
  const sub = await store.createSubscription({
    clientId: clientRecord.id,
    planName: 'Data Hub',
    amount: 50000,
    currency: 'GHS',
    interval: 'monthly',
    paidThrough: '2026-11-20T00:00:00.000Z',
    graceDays: 7,
    suspendAfterDays: 30,
    invoiceLeadDays: 14,
    autoInvoice: true,
    ...overrides,
  });
  return { sub, email: clientRecord.email };
}

test.before(async () => {
  await db.init();
});

// Best effort: on Windows the database file is still held open at this point,
// and a leftover temp folder is not worth failing a test run over.
test.after(() => {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    // ignored
  }
});

test('nothing happens while the renewal is far off', async () => {
  const { sub, email } = await makeSubscription();
  const mail = mailbox();
  await service.runDaily({ now: at('2026-10-01'), base: BASE, deps: mail.deps });
  assert.equal(await store.getOpenInvoice(sub.id), undefined);
  assert.equal(mail.to(email).length, 0);
});

test('the renewal invoice and reminders go out once, however often the job runs', async () => {
  const { sub, email } = await makeSubscription();
  const mail = mailbox();
  const now = at('2026-11-06');

  await service.runDaily({ now, base: BASE, deps: mail.deps });
  await service.runDaily({ now, base: BASE, deps: mail.deps });

  const invoices = await store.listInvoices(sub.id);
  assert.equal(invoices.length, 1);
  assert.equal(invoices[0].amount, 50000);
  assert.equal(invoices[0].period_start, '2026-11-20T00:00:00.000Z');
  assert.equal(invoices[0].period_end, '2026-12-20T00:00:00.000Z');
  assert.match(mail.to(email)[0].subject, /Invoice for your Data Hub renewal/);
  assert.equal(mail.subjects(email).filter((subject) => /renews on/.test(subject)).length, 1);
  assert.equal(mail.to(email).length, 2, 'one invoice email and one reminder, not four');
  assert.match(mail.to(email)[1].text, new RegExp(`${BASE}/pay/${invoices[0].id}`));
});

test('two overlapping runs still create a single invoice and a single reminder', async () => {
  const { sub, email } = await makeSubscription();
  const mail = mailbox();
  const now = at('2026-11-13');
  await Promise.all([
    service.runDaily({ now, base: BASE, deps: mail.deps }),
    service.runDaily({ now, base: BASE, deps: mail.deps }),
    service.runDaily({ now, base: BASE, deps: mail.deps }),
  ]);
  assert.equal((await store.listInvoices(sub.id)).length, 1);
  assert.equal(mail.subjects(email).filter((subject) => /renews in 7 days/.test(subject)).length, 1);
});

test('paying on time extends by one period, exactly once', async () => {
  const { sub, email } = await makeSubscription();
  const mail = mailbox();
  await service.runDaily({ now: at('2026-11-10'), base: BASE, deps: mail.deps });
  const invoice = await store.getOpenInvoice(sub.id);

  const first = await service.recordPayment(invoice, 'ref-1', { base: BASE, paidAt: at('2026-11-12'), deps: mail.deps });
  const second = await service.recordPayment(invoice, 'ref-1', { base: BASE, paidAt: at('2026-11-12'), deps: mail.deps });

  assert.equal(first.justPaid, true);
  assert.equal(second.justPaid, false, 'the same payment arriving again does nothing');
  const updated = await store.getSubscription(sub.id);
  assert.equal(updated.paid_through, '2026-12-20T00:00:00.000Z');
  assert.equal(mail.subjects(email).filter((subject) => /Payment received/.test(subject)).length, 1);

  // And the next renewal is not invoiced until its own window opens.
  await service.runDaily({ now: at('2026-11-30'), base: BASE, deps: mail.deps });
  assert.equal((await store.listInvoices(sub.id)).length, 1);
});

test('finishing a payment twice is harmless', async () => {
  const { sub } = await makeSubscription();
  const mail = mailbox();
  await service.runDaily({ now: at('2026-11-10'), base: BASE, deps: mail.deps });
  const invoice = await store.getOpenInvoice(sub.id);
  await db.markPaid(invoice.id, 'ref-x', at('2026-11-12'));

  const first = await service.finishSubscriptionPayment(invoice.id, { now: at('2026-11-12'), base: BASE, deps: mail.deps });
  const second = await service.finishSubscriptionPayment(invoice.id, { now: at('2026-11-12'), base: BASE, deps: mail.deps });
  assert.ok(first);
  assert.equal(second, null);
  assert.equal((await store.getSubscription(sub.id)).paid_through, '2026-12-20T00:00:00.000Z');
});

test('a client who never pays is walked through every stage, and one payment brings everything back', async () => {
  const { sub, email } = await makeSubscription();
  const mail = mailbox();
  const run = (day) => service.runDaily({ now: at(day), base: BASE, deps: mail.deps });

  await run('2026-11-21');
  assert.equal((await store.getSubscription(sub.id)).last_stage, 'grace');
  await run('2026-11-27');
  assert.equal((await store.getSubscription(sub.id)).last_stage, 'restricted');
  await run('2026-12-21');
  assert.equal((await store.getSubscription(sub.id)).last_stage, 'suspended');

  const subjects = mail.subjects(email);
  assert.ok(subjects.some((subject) => /is overdue/.test(subject)));
  assert.ok(subjects.some((subject) => /is now limited/.test(subject)));
  assert.ok(subjects.some((subject) => /is paused/.test(subject)));

  // Paying a month and more late: the lapsed time is not billed, a fresh period starts.
  const invoice = await store.getOpenInvoice(sub.id);
  const result = await service.recordPayment(invoice, 'ref-late', { base: BASE, paidAt: at('2027-01-15'), deps: mail.deps });
  assert.equal(result.applied.restored, true);
  const after = await store.getSubscription(sub.id);
  assert.equal(after.paid_through, '2027-02-15T00:00:00.000Z');
  assert.equal(after.last_stage, 'active');
  assert.ok(mail.subjects(email).some((subject) => /is back to normal/.test(subject)));

  const events = (await store.listEvents(sub.id)).map((event) => event.kind);
  assert.ok(events.includes('paid') && events.includes('stage_changed') && events.includes('invoice_created'));
});

test('after an outage, a client gets the one reminder that fits today, not the ones they missed', async () => {
  const { email } = await makeSubscription();
  const mail = mailbox();
  await service.runDaily({ now: new Date('2026-11-19T12:00:00Z'), base: BASE, deps: mail.deps });
  const reminders = mail.subjects(email).filter((subject) => /renews/.test(subject));
  assert.deepEqual(reminders, ['Your Data Hub renews tomorrow']);
});

test('a dry run reports what would happen and changes nothing', async () => {
  const { sub, email } = await makeSubscription();
  const mail = mailbox();
  const summary = await service.runDaily({ now: at('2026-11-21'), base: BASE, dryRun: true, deps: mail.deps });

  assert.equal(summary.dryRun, true);
  assert.ok(summary.notices.some((line) => line.includes('overdue (would send)')));
  assert.equal(mail.to(email).length, 0);
  assert.equal((await store.listInvoices(sub.id)).length, 0);
  assert.equal((await store.getSubscription(sub.id)).last_stage, 'active', 'the stored stage is untouched');
});

test('exempt and paused clients are never invoiced, reminded or restricted', async () => {
  const exempt = await makeSubscription({ mode: 'exempt' });
  const paused = await makeSubscription({ mode: 'paused' });
  const mail = mailbox();
  await service.runDaily({ now: at('2027-06-01'), base: BASE, deps: mail.deps });
  for (const { sub, email } of [exempt, paused]) {
    assert.equal(mail.to(email).length, 0);
    assert.equal((await store.listInvoices(sub.id)).length, 0);
  }
});

test('a canceled subscription gets no new invoice but still runs out on schedule', async () => {
  const { sub, email } = await makeSubscription({ mode: 'canceled' });
  const mail = mailbox();
  await service.runDaily({ now: at('2026-11-06'), base: BASE, deps: mail.deps });
  assert.equal((await store.listInvoices(sub.id)).length, 0);
  await service.runDaily({ now: at('2026-12-05'), base: BASE, deps: mail.deps });
  assert.equal((await store.getSubscription(sub.id)).last_stage, 'restricted');
  assert.ok(mail.to(email).length >= 1);
});

test('a payment whose webhook never arrived is found by the daily check', async () => {
  const { sub } = await makeSubscription();
  const mail = mailbox();
  await service.runDaily({ now: at('2026-11-10'), base: BASE, deps: mail.deps });
  const invoice = await store.getOpenInvoice(sub.id);
  await db.setLastReference(invoice.id, `${invoice.invoice_number}-abc123`);

  mail.deps.verifyTransaction = async () => ({ status: 'success', amount: invoice.amount, paid_at: '2026-11-15T10:00:00.000Z' });
  const summary = await service.runDaily({ now: at('2026-11-16'), base: BASE, deps: mail.deps });

  assert.deepEqual(summary.reconciled, [invoice.invoice_number]);
  const updated = await store.getSubscription(sub.id);
  assert.equal(updated.paid_through, '2026-12-20T00:00:00.000Z');
  assert.equal((await db.getInvoice(invoice.id)).paid_at, '2026-11-15T10:00:00.000Z', 'uses when they really paid');
});

test('a payment amount that does not match is never treated as a payment', async () => {
  const { sub } = await makeSubscription();
  const mail = mailbox();
  await service.runDaily({ now: at('2026-11-10'), base: BASE, deps: mail.deps });
  const invoice = await store.getOpenInvoice(sub.id);
  await db.setLastReference(invoice.id, `${invoice.invoice_number}-short`);
  mail.deps.verifyTransaction = async () => ({ status: 'success', amount: invoice.amount - 100, paid_at: '2026-11-15T10:00:00.000Z' });

  await service.runDaily({ now: at('2026-11-16'), base: BASE, deps: mail.deps });
  assert.equal((await db.getInvoice(invoice.id)).status, 'pending');
  assert.equal((await store.getSubscription(sub.id)).paid_through, '2026-11-20T00:00:00.000Z');
});

test('a paid invoice whose subscription was never told is finished by the next run', async () => {
  const { sub } = await makeSubscription();
  const mail = mailbox();
  await service.runDaily({ now: at('2026-11-10'), base: BASE, deps: mail.deps });
  const invoice = await store.getOpenInvoice(sub.id);
  await db.markPaid(invoice.id, 'ref-crash', at('2026-11-12')); // the process "stopped" here

  const summary = await service.runDaily({ now: at('2026-11-13'), base: BASE, deps: mail.deps });
  assert.deepEqual(summary.applied, [invoice.invoice_number]);
  assert.equal((await store.getSubscription(sub.id)).paid_through, '2026-12-20T00:00:00.000Z');
});

test('invoices created at the very same moment never share a number', async () => {
  const { sub } = await makeSubscription();
  const make = (index) =>
    db.createInvoice({
      clientId: sub.client_id,
      clientName: 'X',
      clientEmail: 'x@example.com',
      description: `parallel ${index}`,
      amount: 100,
      currency: 'GHS',
    });
  const invoices = await Promise.all(Array.from({ length: 8 }, (_, index) => make(index)));
  assert.equal(new Set(invoices.map((invoice) => invoice.invoice_number)).size, 8);
});

test('the same renewal period cannot be invoiced twice, but can again once canceled', async () => {
  const { sub } = await makeSubscription();
  const mail = mailbox();
  const first = await service.ensureRenewalInvoice(await store.getSubscription(sub.id), { now: at('2026-11-10'), base: BASE, deps: mail.deps });
  assert.ok(first);
  const again = await service.ensureRenewalInvoice(await store.getSubscription(sub.id), { now: at('2026-11-10'), base: BASE, deps: mail.deps });
  assert.equal(again, null, 'an open invoice already exists');

  await db.cancelInvoice(first.id);
  const reissued = await service.ensureRenewalInvoice(await store.getSubscription(sub.id), { now: at('2026-11-10'), base: BASE, deps: mail.deps });
  assert.ok(reissued, 'a canceled invoice no longer blocks the period');
  assert.notEqual(reissued.id, first.id);
});

test('moving a subscription to another project moves its unpaid invoice and leaves paid ones alone', async () => {
  const { sub } = await makeSubscription();
  const first = await db.createProject({ clientId: sub.client_id, name: 'First app' });
  const second = await db.createProject({ clientId: sub.client_id, name: 'Second app' });
  await store.updateSubscription(sub.id, { project_id: first.id });

  const mail = mailbox();
  await service.runDaily({ now: at('2026-11-10'), base: BASE, deps: mail.deps });
  const open = await store.getOpenInvoice(sub.id);
  assert.equal(open.project_id, first.id, 'a new renewal invoice picks up the subscription\'s project');
  await service.recordPayment(open, 'ref-project', { base: BASE, paidAt: at('2026-11-12'), deps: mail.deps });

  await service.runDaily({ now: at('2026-12-10'), base: BASE, deps: mail.deps });
  const next = await store.getOpenInvoice(sub.id);
  await store.setPendingInvoicesProject(sub.id, second.id);

  assert.equal((await db.getInvoice(next.id)).project_id, second.id, 'the unpaid one moved');
  assert.equal((await db.getInvoice(open.id)).project_id, first.id, 'the paid one stayed as the record');
});

test('the screens count overdue days as whole days since it fell due', async () => {
  const { sub } = await makeSubscription();
  const fresh = await store.getSubscription(sub.id);
  // 3 days and 8 hours after the due date of 20 November.
  assert.equal(service.describe(fresh, new Date('2026-11-23T08:00:00Z')).label, '3 days overdue');
  assert.equal(service.describe(fresh, new Date('2026-11-21T01:00:00Z')).label, '1 day overdue');
  assert.equal(service.describe(fresh, new Date('2026-11-10T00:00:00Z')).label, 'Due in 10 days');
});

// A project is an app. It is billed through its own subscriptions, and stands or falls by them.
async function makeProjectWithClient(name = 'JKBK Data Hub') {
  counter += 1;
  const clientRecord = await db.createClientRecord({ name: `James ${counter}`, email: `james${counter}@example.com` });
  const project = await db.createProject({ clientId: clientRecord.id, name });
  return { clientRecord, project };
}

function subscribe(clientRecord, project, planName, paidThrough, overrides = {}) {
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
    ...overrides,
  });
}

async function licenceFor(project, now) {
  const row = await store.getProjectWithClient(project.id);
  const [subs, invoices] = await Promise.all([store.listSubscriptionsForProject(project.id), store.listOpenInvoicesForProject(project.id)]);
  return service.licensePayload(row, { subs, invoices, now, base: BASE });
}

test('a project stands at the worst of its subscriptions, and paying the overdue one clears it', async () => {
  const { clientRecord, project } = await makeProjectWithClient();
  await subscribe(clientRecord, project, 'App', '2027-03-20T00:00:00.000Z'); // paid well ahead
  await subscribe(clientRecord, project, 'Hosting', '2026-11-20T00:00:00.000Z'); // runs out first
  const mail = mailbox();
  const now = at('2026-12-05'); // 15 days after hosting fell due: past grace

  const before = await licenceFor(project, now);
  assert.equal(before.stage, 'restricted');
  assert.equal(before.app, project.app_key);
  assert.equal(before.project, 'JKBK Data Hub');
  assert.deepEqual(
    before.subscriptions.map((item) => [item.name, item.stage]).sort(),
    [['App', 'active'], ['Hosting', 'restricted']]
  );

  await service.runDaily({ now, base: BASE, deps: mail.deps });
  const hostingInvoice = (await store.listOpenInvoicesForProject(project.id)).find((invoice) => /Hosting/.test(invoice.description));
  assert.ok(hostingInvoice, 'hosting was invoiced, the app (paid ahead) was not');
  assert.equal(hostingInvoice.project_id, project.id);

  await service.recordPayment(hostingInvoice, 'ref-hosting', { base: BASE, paidAt: now, deps: mail.deps });
  const after = await licenceFor(project, now);
  assert.equal(after.stage, 'active', 'both subscriptions are paid up, so the project is too');
});

test('one project lapsing never touches another project of the same client', async () => {
  const { clientRecord, project: lapsing } = await makeProjectWithClient('JKBK Data Hub');
  const standalone = await db.createProject({ clientId: clientRecord.id, name: 'Inventory app' });
  await subscribe(clientRecord, lapsing, 'JKBK plan', '2026-10-01T00:00:00.000Z'); // long overdue
  await subscribe(clientRecord, standalone, 'Inventory plan', '2027-06-01T00:00:00.000Z'); // paid ahead
  const now = at('2026-12-15');

  const stopped = await licenceFor(lapsing, now);
  const fine = await licenceFor(standalone, now);
  assert.equal(stopped.stage, 'suspended');
  assert.equal(fine.stage, 'active');
  assert.notEqual(stopped.app, fine.app, 'each project has its own key');
  assert.deepEqual(fine.subscriptions.map((item) => item.name), ['Inventory plan'], 'it sees only its own subscriptions');
});

test('the app is shown its subscriptions\' invoices only, never a one-off fee, and a one-off fee does not stop it', async () => {
  const { clientRecord, project } = await makeProjectWithClient();
  const sub = await subscribe(clientRecord, project, 'App', '2027-03-20T00:00:00.000Z');
  const oneOff = await db.createInvoice({
    clientId: clientRecord.id,
    projectId: project.id,
    clientName: clientRecord.name,
    clientEmail: clientRecord.email,
    description: 'Extra report module',
    amount: 20000,
    currency: 'GHS',
  });
  // Someone else's invoice on a different project must not leak in.
  const other = await db.createProject({ clientId: clientRecord.id, name: 'Other app' });
  await db.createInvoice({ clientId: clientRecord.id, projectId: other.id, clientName: 'x', clientEmail: 'x@example.com', description: 'not yours', amount: 999, currency: 'GHS' });

  const payload = await licenceFor(project, at('2026-12-01'));
  assert.equal(payload.stage, 'active', 'an unpaid one-off invoice does not stop the app');
  assert.equal(payload.invoices.length, 0, 'a one-off fee is between the developer and the client');
  assert.ok(oneOff.id);
  assert.equal(payload.subscriptions.length, 1);
  assert.equal(sub.project_id, project.id);
});

test('a one-time invoice marked to show is listed in the app with a pay link, and unmarking hides it', async () => {
  const { clientRecord, project } = await makeProjectWithClient();
  await subscribe(clientRecord, project, 'App', '2027-03-20T00:00:00.000Z');
  const base = { clientId: clientRecord.id, projectId: project.id, clientName: clientRecord.name, clientEmail: clientRecord.email, currency: 'GHS' };
  const shown = await db.createInvoice({ ...base, description: 'October hosting', amount: 5830, showInApp: true });
  await db.createInvoice({ ...base, description: 'Build fee', amount: 90000 });

  const payload = await licenceFor(project, at('2026-12-01'));
  assert.deepEqual(payload.invoices.map((i) => i.description), ['October hosting'], 'only the marked one, never the build fee');
  assert.equal(payload.invoices[0].oneTime, true);
  assert.equal(payload.invoices[0].pausesProject, false);
  assert.match(payload.invoices[0].payUrl, new RegExp(`/pay/${shown.id}$`));
  assert.equal(payload.stage, 'active', 'showing it does not make it able to stop the app');

  await db.setInvoiceShowInApp(shown.id, false);
  assert.equal((await licenceFor(project, at('2026-12-01'))).invoices.length, 0);
});

test('a one-time invoice\'s due date can be moved, and a renewal\'s cannot', async () => {
  const { clientRecord, project } = await makeProjectWithClient();
  const base = { clientId: clientRecord.id, projectId: project.id, clientName: clientRecord.name, clientEmail: clientRecord.email, currency: 'GHS' };
  const item = await db.createInvoice({ ...base, description: 'October hosting', amount: 5830, dueDate: '2026-11-12T00:00:00.000Z' });
  await db.setInvoiceDueDate(item.id, '2026-11-05T00:00:00.000Z');
  assert.equal((await db.getInvoice(item.id)).due_date, '2026-11-05T00:00:00.000Z');

  const sub = await subscribe(clientRecord, project, 'App', '2027-03-20T00:00:00.000Z');
  const renewal = await db.createInvoice({ ...base, description: 'Renewal', amount: 100, subscriptionId: sub.id, dueDate: '2027-03-20T00:00:00.000Z' });
  await db.setInvoiceDueDate(renewal.id, '2026-11-05T00:00:00.000Z');
  assert.equal((await db.getInvoice(renewal.id)).due_date, '2027-03-20T00:00:00.000Z');
});

test('two or more invoices waiting give the app one link to pay them all, one invoice does not', async () => {
  const { clientRecord, project } = await makeProjectWithClient();
  await subscribe(clientRecord, project, 'App', '2027-03-20T00:00:00.000Z');
  const base = { clientId: clientRecord.id, projectId: project.id, clientName: clientRecord.name, clientEmail: clientRecord.email, currency: 'GHS', showInApp: true };
  const a = await db.createInvoice({ ...base, description: 'October backend', amount: 10494 });
  assert.equal((await licenceFor(project, at('2026-12-01'))).payAllUrl, null);
  const b = await db.createInvoice({ ...base, description: 'October frontend', amount: 5830 });
  assert.equal((await licenceFor(project, at('2026-12-01'))).payAllUrl, `${BASE}/pay/bundle?ids=${a.id},${b.id}`);
});

test('one charge for several invoices records each of them once, and a wrong amount records none', async () => {
  const bundle = require('../src/bundle');
  const { clientRecord, project } = await makeProjectWithClient();
  const base = { clientId: clientRecord.id, projectId: project.id, clientName: clientRecord.name, clientEmail: clientRecord.email, currency: 'GHS' };
  const a = await db.createInvoice({ ...base, description: 'Backend', amount: 10494 });
  const b = await db.createInvoice({ ...base, description: 'Frontend', amount: 5830 });

  const wrong = 'BUNDLE-wrong01';
  for (const invoice of [a, b]) await db.setLastReference(invoice.id, wrong);
  const off = await bundle.settleBundle(wrong, { status: 'success', amount: 10000, currency: 'GHS', metadata: { invoice_ids: [a.id, b.id] } }, { base: BASE, recordPayment: service.recordPayment });
  assert.equal(off.mismatch, true);
  assert.equal((await db.getInvoice(a.id)).status, 'pending', 'never guesses');

  const ref = 'BUNDLE-right01';
  for (const invoice of [a, b]) await db.setLastReference(invoice.id, ref);
  const data = { status: 'success', amount: 16324, currency: 'GHS', fees: 245, paid_at: '2026-11-07T10:00:00.000Z', metadata: { invoice_ids: [a.id, b.id] } };
  const first = await bundle.settleBundle(ref, data, { base: BASE, recordPayment: service.recordPayment });
  assert.equal(first.settled, true);
  for (const id of [a.id, b.id]) {
    const paid = await db.getInvoice(id);
    assert.equal(paid.status, 'paid');
    assert.equal(paid.paystack_reference, ref);
  }
  // The webhook and the browser both arrive: the second changes nothing and is not a mismatch.
  const again = await bundle.settleBundle(ref, data, { base: BASE, recordPayment: service.recordPayment });
  assert.equal(again.settled, true);
  assert.notEqual(again.mismatch, true);
});

test('the fee on a combined charge is shared out to the pesewa', () => {
  const { shareFees } = require('../src/bundle');
  const shares = shareFees(245, [10494, 5830]);
  assert.equal(shares.reduce((sum, n) => sum + n, 0), 245);
  assert.deepEqual(shareFees(0, [1, 2]), [0, 0]);
});

test('a paid one-time invoice marked pass-on tells the owner to pay the provider and waits to be ticked off', async () => {
  const { clientRecord, project } = await makeProjectWithClient();
  const base = { clientId: clientRecord.id, projectId: project.id, clientName: clientRecord.name, clientEmail: clientRecord.email, currency: 'GHS' };
  const hosting = await db.createInvoice({ ...base, description: 'October backend', amount: 10494, passOn: true });
  const fee = await db.createInvoice({ ...base, description: 'Build fee', amount: 90000 });

  const mail = mailbox();
  await service.recordPayment(hosting, 'MANUAL-1', { base: BASE, via: 'manual', deps: mail.deps });
  await service.recordPayment(fee, 'MANUAL-2', { base: BASE, via: 'manual', deps: mail.deps });
  const reminders = mail.sent.filter((m) => /now pay the provider/.test(m.subject));
  assert.equal(reminders.length, 1, 'only the pass-on invoice, never the build fee');
  assert.match(reminders[0].text, /October backend/);

  assert.deepEqual((await db.listPassOnWaiting()).map((i) => i.id).filter((id) => id === hosting.id), [hosting.id]);
  assert.equal(await db.markPassedOn(hosting.id, { amount: 9000, note: 'Render' }), true);
  assert.equal(await db.markPassedOn(hosting.id, { amount: 9000 }), false, 'once only');
  assert.ok(!(await db.listPassOnWaiting()).some((i) => i.id === hosting.id));
});

test('a paid renewal of a subscription with a provider cost tells the owner which provider to pay', async () => {
  const { clientRecord, project } = await makeProjectWithClient();
  const sub = await subscribe(clientRecord, project, 'Database', '2026-12-05T00:00:00.000Z');
  await db.setProviderCost(sub.id, { providerName: 'Neon', providerCost: 15000, providerNextDue: null, clientPaysProvider: false });
  const renewal = await db.createInvoice({ clientId: clientRecord.id, projectId: project.id, clientName: clientRecord.name, clientEmail: clientRecord.email, description: 'Database', amount: 17490, currency: 'GHS', subscriptionId: sub.id });
  const mail = mailbox();
  await service.recordPayment(renewal, 'MANUAL-3', { base: BASE, via: 'manual', deps: mail.deps });
  const reminder = mail.sent.find((m) => /now pay the provider/.test(m.subject));
  assert.ok(reminder);
  assert.match(reminder.text, /Pay Neon 150\.00 GHS for Database/);
});

test('a project with nothing to pay for is never limited', async () => {
  const { project } = await makeProjectWithClient();
  const payload = await licenceFor(project, at('2030-01-01'));
  assert.equal(payload.stage, 'active');
  assert.equal(payload.exempt, true);
});

test('a key that belonged to a subscription before projects had keys still finds its project', async () => {
  const { clientRecord, project } = await makeProjectWithClient();
  const sub = await subscribe(clientRecord, project, 'App', '2027-03-20T00:00:00.000Z');
  assert.notEqual(sub.app_key, project.app_key);
  assert.equal((await store.getProjectByAppKey(project.app_key)).id, project.id);
  assert.equal((await store.getProjectByAppKey(sub.app_key)).id, project.id, 'the older key still works');
  assert.equal(await store.getProjectByAppKey('app_000000000000000000000000'), undefined);
});

test('on upgrade, a project that already had a subscription keeps that subscription\'s key', async () => {
  const { clientRecord, project } = await makeProjectWithClient();
  const sub = await subscribe(clientRecord, project, 'App', '2027-03-20T00:00:00.000Z');
  await db.raw.execute({ sql: 'UPDATE projects SET app_key = NULL WHERE id = ?', args: [project.id] }); // as it was before

  // A database from before this version has an older schema version (or none).
  await db.raw.execute("DELETE FROM schema_meta WHERE key = 'version'");
  await db.init(); // what starting the new version does

  const upgraded = await db.getProject(project.id);
  assert.equal(upgraded.app_key, sub.app_key, 'an app already pointed at the old key carries on working');
  const bare = await db.createProject({ clientId: clientRecord.id, name: 'Never had a subscription' });
  await db.raw.execute({ sql: 'UPDATE projects SET app_key = NULL WHERE id = ?', args: [bare.id] });
  await db.raw.execute("DELETE FROM schema_meta WHERE key = 'version'");
  await db.init();
  assert.match((await db.getProject(bare.id)).app_key, /^app_[0-9a-f]{24}$/, 'every project ends up with a key');
});

test('a database that is already up to date starts with a single query', async () => {
  const seen = [];
  const original = db.raw.execute.bind(db.raw);
  db.raw.execute = (statement) => (seen.push(statement), original(statement));
  try {
    await db.init();
  } finally {
    db.raw.execute = original;
  }
  assert.ok(seen.length <= 2, `startup ran ${seen.length} statements`);
});
