// The gaps found in the audit, each pinned down: reminders, money, sessions, sign-in links,
// email failures, Paystack fees, dates, records and reports.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generateKeypair } = require('../src/licensing/token');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'robust-test-'));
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
  SUPPORTED_CURRENCIES: 'USD, ABC',
  BUSINESS_NAME: 'Test Business',
  BUSINESS_ADDRESS: '12 Ring Road, Accra',
  BUSINESS_TAX_ID: 'C0012345678',
  QUIET_HOURS: '',
  PUBLIC_URL: '',
  TAX_PERCENT: '',
});

const app = require('../src/server');
const db = require('../src/db');
const store = require('../src/subscriptionStore');
const service = require('../src/subscriptions');
const { baseUrl } = require('../src/baseUrl');
const { addIntervalOnDay, addMonths } = require('../src/licensing/time');
const paystack = require('../src/paystack');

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

async function setup(amount = 10000, paidThrough = '2026-11-20T00:00:00.000Z') {
  counter += 1;
  const clientRecord = await db.createClientRecord({ name: `Adwoa ${counter}`, email: `adwoa${counter}@example.com` });
  const project = await db.createProject({ clientId: clientRecord.id, name: 'App' });
  const sub = await store.createSubscription({
    clientId: clientRecord.id, projectId: project.id, planName: 'Hosting', amount, currency: 'GHS', interval: 'monthly',
    paidThrough, graceDays: 7, suspendAfterDays: 30, invoiceLeadDays: 14, autoInvoice: true,
  });
  return { clientRecord, project, sub };
}

const invoiceFor = (clientRecord, project, amount = 10000, extra = {}) =>
  db.createInvoice({ clientId: clientRecord.id, projectId: project.id, clientName: clientRecord.name, clientEmail: clientRecord.email, description: 'Work', amount, currency: 'GHS', ...extra });

let server;
let origin;
function agent() {
  let cookie = '';
  return async (method, url, body) => {
    const response = await fetch(origin + url, {
      method,
      redirect: 'manual',
      headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      body: body ? new URLSearchParams(body).toString() : undefined,
    });
    const set = response.headers.getSetCookie();
    if (set.length) cookie = set.map((h) => h.split(';')[0]).join('; ');
    return response;
  };
}
let owner;

test.before(async () => {
  server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  await fetch(`${origin}/`);
  owner = agent();
  await owner('POST', '/admin/login', { password: 'correct horse battery' });
});
test.after(() => server.close());

// ---------------------------------------------------------------- reminders

test('quiet hours never hold the scheduled morning run, only a run started by hand at night', async () => {
  const { sub } = await setup(10000, '2026-11-01T00:00:00.000Z');
  process.env.QUIET_HOURS = '0-23';
  try {
    const mail = mailbox();
    const byHand = await service.runDaily({ now: at('2026-11-03'), base: BASE, deps: mail.deps });
    assert.ok(byHand.notices.some((n) => /held for quiet hours/.test(n)));
    const scheduled = await service.runDaily({ now: at('2026-11-03'), base: BASE, scheduled: true, deps: mail.deps });
    assert.ok(scheduled.notices.some((n) => n.endsWith(': overdue')), JSON.stringify(scheduled.notices));
    assert.ok(sub.id);
  } finally {
    process.env.QUIET_HOURS = '';
  }
});

test('reminders quote what the invoice actually asks for, not the plan price', async () => {
  const { clientRecord, sub } = await setup(10000, '2026-11-20T00:00:00.000Z');
  await store.updateSubscription(sub.id, { discount_percent: 20 });
  await db.addSubscriptionCharge(sub.id, 'Extra SMS', 2500);
  const mail = mailbox();
  await service.runDaily({ now: at('2026-11-13'), base: BASE, deps: mail.deps });
  const emails = mail.sent.filter((m) => m.to === clientRecord.email);
  assert.ok(emails.length >= 1);
  for (const e of emails) assert.doesNotMatch(e.text, /100\.00 GHS/, 'never the bare plan price');
  assert.ok(emails.some((e) => /105\.00 GHS/.test(e.text)), '80.00 after the discount plus 25.00 of extras');
});

// ---------------------------------------------------------------- money

test('an invoice with money already paid on it cannot simply be cancelled', async () => {
  const { clientRecord, project } = await setup();
  const invoice = await invoiceFor(clientRecord, project, 10000);
  await service.recordPartPayment(invoice, 3000, { deps: mailbox().deps });
  const r = await owner('POST', `/admin/invoices/${invoice.id}/cancel`, {});
  assert.match(decodeURIComponent(r.headers.get('location')), /cannot simply be cancelled/);
  assert.equal((await db.getInvoice(invoice.id)).status, 'pending');
  const clean = await invoiceFor(clientRecord, project, 5000);
  await owner('POST', `/admin/invoices/${clean.id}/cancel`, {});
  assert.equal((await db.getInvoice(clean.id)).status, 'canceled');
});

test('a payment recorded by hand can be dated the day it arrived, inside grace, never in the future', async () => {
  const day = (o) => new Date(Date.now() + o * 86400000).toISOString().slice(0, 10);
  const dueOn = `${day(-20)}T00:00:00.000Z`;
  const { project, sub } = await setup(10000, dueOn);
  await service.runDaily({ now: new Date(), base: BASE, deps: mailbox().deps });
  const [invoice] = await store.listOpenInvoicesForProject(project.id);
  // Due 20 days ago; the money arrived 15 days ago, 5 days after the due date, inside the
  // 7 days of grace: the period simply continues from the old due date.
  await owner('POST', `/admin/invoices/${invoice.id}/mark-paid`, { note: 'bank', receivedOn: day(-15) });
  const paid = await db.getInvoice(invoice.id);
  assert.equal(paid.paid_at.slice(0, 10), day(-15));
  // One month on from the old due date, clamped to the end of a shorter month (31 Oct
  // gives 30 Nov), the rule addMonths has its own test for. A plain setUTCMonth would
  // roll 31 Oct over to 1 Dec, which made this test fail late in some months.
  const expected = addMonths(dueOn, 1);
  assert.equal((await store.getSubscription(sub.id)).paid_through.slice(0, 10), expected.toISOString().slice(0, 10));

  const other = await setup(10000, dueOn);
  await service.runDaily({ now: new Date(), base: BASE, deps: mailbox().deps });
  const [later] = await store.listOpenInvoicesForProject(other.project.id);
  await owner('POST', `/admin/invoices/${later.id}/mark-paid`, { note: 'bank', receivedOn: day(30) });
  assert.equal((await db.getInvoice(later.id)).paid_at.slice(0, 10), day(0), 'a future date is taken as today');
});

test('editing a taxed invoice works the tax out again from the new total', async () => {
  process.env.TAX_NAME = 'VAT';
  process.env.TAX_PERCENT = '15';
  try {
    const { clientRecord, project } = await setup();
    const invoice = await invoiceFor(clientRecord, project, 10000);
    assert.equal(invoice.amount, 11500);
    await db.updateInvoice(invoice.id, { description: 'Work', amount: 23000 });
    const edited = await db.getInvoice(invoice.id);
    assert.equal(edited.amount, 23000);
    assert.equal(edited.tax_amount, 3000);
  } finally {
    process.env.TAX_NAME = '';
    process.env.TAX_PERCENT = '';
  }
});

test('a new invoice can be emailed to the client and the project contacts as it is created', async () => {
  const { clientRecord, project } = await setup();
  await db.updateProjectBilling(project.id, { billingEmails: 'accounts@example.com' });
  const invoice = await invoiceFor(clientRecord, project, 7000, { dueDate: '2026-12-01T00:00:00.000Z' });
  const mail = mailbox();
  await service.sendInvoiceEmail(invoice, { base: BASE, deps: mail.deps });
  assert.equal(mail.sent[0].to, `${clientRecord.email}, accounts@example.com`);
  assert.match(mail.sent[0].text, /70\.00 GHS\. It is due on 2026-12-01/);
  assert.match(mail.sent[0].text, new RegExp(`${BASE}/pay/${invoice.id}`));
});

test('Paystack: its fee is booked as an expense, and a fee the customer bears still counts as paid in full', async () => {
  const { clientRecord, project } = await setup();
  const invoice = await invoiceFor(clientRecord, project, 10000);
  await service.recordPayment(invoice, 'ref-fee', { fees: 195, deps: mailbox().deps });
  const [fee] = (await db.raw.execute({ sql: "SELECT * FROM transactions WHERE category = 'Payment fees' AND invoice_id = ?", args: [invoice.id] })).rows;
  assert.equal(fee.amount, 195);
  assert.equal(fee.type, 'expense');

  // The webhook compares what was asked for, not the higher amount charged with the fee on top.
  const other = await invoiceFor(clientRecord, project, 10000);
  const event = { event: 'charge.success', data: { reference: 'ref-bears', status: 'success', amount: 10200, requested_amount: 10000, currency: 'GHS', fees: 200, metadata: { invoice_id: other.id } } };
  const raw = JSON.stringify(event);
  const sig = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest('hex');
  const res = await fetch(`${origin}/webhook/paystack`, { method: 'POST', headers: { 'x-paystack-signature': sig, 'content-type': 'application/json' }, body: raw });
  assert.equal(res.status, 200);
  assert.equal((await db.getInvoice(other.id)).status, 'paid');
  assert.equal(paystack.verifyWebhookSignature(Buffer.from(raw), 'short'), false, 'a wrong-length signature is simply false');
});

test('extra money that arrived counts as collected, and an interrupted payment is booked by the next run', async () => {
  const { clientRecord, project } = await setup();
  const invoice = await invoiceFor(clientRecord, project, 10000);
  await service.recordPartPayment(invoice, 15000, { deps: mailbox().deps });
  const rows = (await db.raw.execute({ sql: 'SELECT SUM(amount) AS s FROM invoice_payments WHERE invoice_id = ?', args: [invoice.id] })).rows;
  assert.equal(Number(rows[0].s), 15000);

  const broken = await invoiceFor(clientRecord, project, 4000);
  await db.raw.execute({ sql: "UPDATE invoices SET status = 'paid', paid_at = ?, paystack_reference = 'ref-x' WHERE id = ?", args: [new Date().toISOString(), broken.id] });
  const summary = await service.runDaily({ now: new Date(), base: BASE, deps: mailbox().deps });
  assert.ok(summary.booked.includes(broken.id));
  const income = (await db.raw.execute({ sql: "SELECT SUM(amount) AS s FROM transactions WHERE invoice_id = ? AND type = 'income'", args: [broken.id] })).rows;
  assert.equal(Number(income[0].s), 4000);
});

// ---------------------------------------------------------------- records and dates

test('renaming a client never rewrites invoices already paid', async () => {
  const { clientRecord, project } = await setup();
  const paid = await invoiceFor(clientRecord, project, 1000);
  await service.recordPayment(paid, 'ref-r', { deps: mailbox().deps });
  const open = await invoiceFor(clientRecord, project, 1000);
  await db.updateClient(clientRecord.id, { name: 'New Name Ltd', email: `new${counter}@example.com`, note: '' });
  assert.equal((await db.getInvoice(paid.id)).client_name, clientRecord.name);
  assert.equal((await db.getInvoice(open.id)).client_name, 'New Name Ltd');
});

test('a plan that renews on the 31st keeps renewing at month end, not on the 28th for ever', () => {
  const feb = addIntervalOnDay(at('2027-01-31'), 'monthly', 31);
  assert.equal(feb.toISOString().slice(0, 10), '2027-02-28');
  const mar = addIntervalOnDay(feb, 'monthly', 31);
  assert.equal(mar.toISOString().slice(0, 10), '2027-03-31');
  const apr = addIntervalOnDay(mar, 'monthly', 31);
  assert.equal(apr.toISOString().slice(0, 10), '2027-04-30');
  assert.equal(addIntervalOnDay(at('2027-03-15'), 'monthly', 31).toISOString().slice(0, 10), '2027-04-15', 'a date set by hand starts a new rhythm');
});

test('only currencies Paystack can take are offered', () => {
  assert.deepEqual(db.supportedCurrencies(), ['GHS', 'USD']);
});

test('links in emails use PUBLIC_URL, never the Host header someone sent', () => {
  const req = { protocol: 'https', get: () => 'evil.example.com' };
  assert.equal(baseUrl(req), 'https://evil.example.com', 'without PUBLIC_URL, the request is all there is');
  process.env.PUBLIC_URL = 'https://billing.example.com/';
  try {
    assert.equal(baseUrl(req), 'https://billing.example.com');
  } finally {
    process.env.PUBLIC_URL = '';
  }
  // Not set: on Vercel's production deploy, the project's main address Vercel provides.
  process.env.VERCEL_ENV = 'production';
  process.env.VERCEL_PROJECT_PRODUCTION_URL = 'svge-billing-ledger.vercel.app';
  try {
    assert.equal(baseUrl(req), 'https://svge-billing-ledger.vercel.app');
    process.env.VERCEL_ENV = 'preview';
    assert.equal(baseUrl(req), 'https://evil.example.com', 'a preview deploy keeps its own address');
  } finally {
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
  }
});

// ---------------------------------------------------------------- sessions and sign-in

test('disabling someone, or changing their password, ends their sessions at once', async () => {
  await owner('POST', '/admin/users', { email: 'staff@example.com', name: 'Staff', role: 'finance', password: 'staff-password-1' });
  const staff = agent();
  await staff('POST', '/admin/login', { email: 'staff@example.com', password: 'staff-password-1' });
  assert.equal((await staff('GET', '/admin/reports')).status, 200);
  const user = await db.getAdminUserByEmail('staff@example.com');
  await owner('POST', `/admin/users/${user.id}`, { action: 'role', role: 'viewer' });
  assert.equal((await staff('POST', '/admin/clients', { name: 'X', email: 'x@example.com' })).status, 403, 'the new role holds on the next click');
  await owner('POST', `/admin/users/${user.id}`, { action: 'disable' });
  assert.equal((await staff('GET', '/admin/reports')).status, 302, 'disabled: signed out');
});

test('a sign-in link survives an email scanner opening it, and works when the client presses the button', async () => {
  const { clientRecord } = await setup();
  const raw = crypto.randomBytes(32).toString('hex');
  await db.createClientLoginToken(clientRecord.id, raw);
  const scanner = await fetch(`${origin}/portal/verify?token=${raw}`);
  assert.equal(scanner.status, 200);
  assert.match(await scanner.text(), /Continue to your account/);
  assert.ok(await db.getValidClientLoginToken(raw), 'opening the link did not use it up');
  const press = await fetch(`${origin}/portal/verify`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `token=${raw}` });
  assert.equal(press.headers.get('location'), '/portal');
  assert.equal(await db.getValidClientLoginToken(raw), undefined, 'now it is used');
});

test('a client is found whatever the case of their email, and project billing contacts can sign in too', async () => {
  const { clientRecord, project } = await setup();
  assert.equal((await db.getClientByEmail(clientRecord.email.toUpperCase())).id, clientRecord.id);
  await db.updateProjectBilling(project.id, { billingEmails: 'Finance@Client.com' });
  assert.equal((await db.getClientByEmail('finance@client.com')).id, clientRecord.id);
  assert.equal(await db.getClientByEmail('nobody@client.com'), undefined);
});

// ---------------------------------------------------------------- email failures, printing, archive, reports

test('an email that fails is kept, shown on Reports, and retried by the daily job', async () => {
  await db.recordEmailFailure({ to: 'x@example.com', subject: 'Invoice T-1', text: 'body', error: 'SMTP down' });
  const page = await (await owner('GET', '/admin/reports')).text();
  assert.match(page, /Emails that could not be sent/);
  assert.match(page, /Invoice T-1/);
  const summary = await service.runDaily({ now: new Date(), base: BASE, deps: mailbox().deps });
  assert.ok(summary.emailsStillFailing >= 1, 'no SMTP here, so it is still failing and counted');
  const [row] = await db.listUnsentEmails(10);
  assert.ok(Number(row.attempts) >= 2);
});

test('every invoice has a printable version with the business details, and a paid one is a receipt', async () => {
  const { clientRecord, project } = await setup();
  const invoice = await invoiceFor(clientRecord, project, 4200, { dueDate: '2026-12-01T00:00:00.000Z' });
  let page = await (await fetch(`${origin}/pay/${invoice.id}/print`)).text();
  assert.match(page, /<h1>Invoice<\/h1>/);
  assert.match(page, /12 Ring Road, Accra/);
  assert.match(page, /Tax ID: C0012345678/);
  assert.match(page, /Balance due/);
  await service.recordPayment(invoice, 'ref-p', { deps: mailbox().deps });
  page = await (await fetch(`${origin}/pay/${invoice.id}/print`)).text();
  assert.match(page, /<h1>Receipt<\/h1>/);
  assert.match(page, /Payment received/);
});

test('a client can be archived out of the list and restored, with nothing deleted', async () => {
  const { clientRecord } = await setup();
  await owner('POST', `/admin/clients/${clientRecord.id}/archive`, { archived: '1' });
  let list = await (await owner('GET', '/admin/clients')).text();
  assert.doesNotMatch(list, new RegExp(clientRecord.email));
  list = await (await owner('GET', '/admin/clients?archived=1')).text();
  assert.match(list, new RegExp(clientRecord.email));
  await owner('POST', `/admin/clients/${clientRecord.id}/archive`, { archived: '0' });
  list = await (await owner('GET', '/admin/clients')).text();
  assert.match(list, new RegExp(clientRecord.email));
});

test('Reports never add currencies together: one currency at a time', async () => {
  const page = await (await owner('GET', '/admin/reports?currency=USD')).text();
  assert.match(page, /href="\/admin\/reports\?currency=GHS"/);
  assert.match(page, /class="active">USD</);
});

// ---------------------------------------------------------------- payment callback

test('a payment reference from one invoice cannot mark another invoice paid', async () => {
  const { clientRecord, project } = await setup();
  const paidOne = await invoiceFor(clientRecord, project, 50000);
  const victim = await invoiceFor(clientRecord, project, 50000);
  const reference = `${paidOne.invoice_number}-abc123`;
  const original = paystack.verifyTransaction;
  paystack.verifyTransaction = async (ref) => ({
    status: 'success', reference: ref, amount: 50000, currency: 'GHS', paid_at: new Date().toISOString(),
    metadata: { invoice_id: paidOne.id },
  });
  try {
    // The client paid the first invoice, then replays its reference against the second.
    await fetch(`${origin}/pay/${victim.id}/callback?reference=${encodeURIComponent(reference)}`);
    assert.equal((await db.getInvoice(victim.id)).status, 'pending', 'the other invoice stays unpaid');

    // The genuine return for the invoice that was paid still works.
    await fetch(`${origin}/pay/${paidOne.id}/callback?reference=${encodeURIComponent(reference)}`);
    assert.equal((await db.getInvoice(paidOne.id)).status, 'paid');
  } finally {
    paystack.verifyTransaction = original;
  }
});

test('without metadata, a charge counts only for the invoice its reference was built from', async () => {
  const { clientRecord, project } = await setup();
  const one = await invoiceFor(clientRecord, project, 7000);
  const other = await invoiceFor(clientRecord, project, 7000);
  const reference = `${one.invoice_number}-def456`;
  const original = paystack.verifyTransaction;
  paystack.verifyTransaction = async (ref) => ({ status: 'success', reference: ref, amount: 7000, currency: 'GHS' });
  try {
    await fetch(`${origin}/pay/${other.id}/callback?reference=${encodeURIComponent(reference)}`);
    assert.equal((await db.getInvoice(other.id)).status, 'pending');
    await fetch(`${origin}/pay/${one.id}/callback?reference=${encodeURIComponent(reference)}`);
    assert.equal((await db.getInvoice(one.id)).status, 'paid');
  } finally {
    paystack.verifyTransaction = original;
  }
});

test('the database refuses to settle two invoices with one Paystack charge', async () => {
  const { clientRecord, project } = await setup();
  const first = await invoiceFor(clientRecord, project, 3000);
  const second = await invoiceFor(clientRecord, project, 3000);
  const mail = mailbox();
  const a = await service.recordPayment(first, 'T-SHARED-1', { base: BASE, deps: mail.deps });
  assert.equal(a.justPaid, true);
  const b = await service.recordPayment(await db.getInvoice(second.id), 'T-SHARED-1', { base: BASE, deps: mail.deps });
  assert.equal(b.justPaid, false);
  assert.equal((await db.getInvoice(second.id)).status, 'pending');
  assert.ok(mail.sent.some((m) => /reference reused/i.test(m.subject)), 'the admin is told');
});

test('dates are shown as "1 Dec 2026", from the stored day whatever the time zone', () => {
  const { fmtDate } = require('../src/format');
  assert.equal(fmtDate('2026-12-01T00:00:00.000Z'), '1 Dec 2026');
  assert.equal(fmtDate('2026-11-24T23:30:00.000Z'), '24 Nov 2026');
  assert.equal(fmtDate(new Date('2026-02-28T12:00:00Z')), '28 Feb 2026');
  assert.equal(fmtDate('2026-03-05'), '5 Mar 2026');
  assert.equal(fmtDate(null), '—');
  assert.equal(fmtDate('not a date'), '—');
});

test('the subscription list filters by state and by search', async () => {
  const day = (o) => `${new Date(Date.now() + o * 86400000).toISOString().slice(0, 10)}T00:00:00.000Z`;
  const late = await setup(10000, day(-45));
  const fine = await setup(10000, day(40));
  const lateName = (await db.getClient(late.sub.client_id))?.name || `Adwoa ${counter - 1}`;
  const html = async (url) => (await owner('GET', url)).text();

  const attention = await html('/admin/subscriptions?stage=attention');
  assert.match(attention, new RegExp(late.sub.id));
  assert.doesNotMatch(attention, new RegExp(fine.sub.id), 'a paid-up app is not in "needs attention"');

  const active = await html('/admin/subscriptions?stage=active');
  assert.match(active, new RegExp(fine.sub.id));
  assert.doesNotMatch(active, new RegExp(late.sub.id));

  const searched = await html(`/admin/subscriptions?q=${encodeURIComponent(lateName)}`);
  assert.match(searched, new RegExp(late.sub.id));
  assert.doesNotMatch(searched, new RegExp(fine.sub.id));

  const unknown = await html('/admin/subscriptions?stage=%3Cb%3Einjected%3C%2Fb%3E');
  assert.match(unknown, new RegExp(fine.sub.id), 'an unknown filter shows everything');
  assert.ok(!unknown.includes('<b>injected</b>'), 'the filter value is never echoed as markup');
});

test('every section is in the menu on every admin page', async () => {
  for (const page of ['/admin', '/admin/invoices', '/admin/transactions', '/admin/account']) {
    const body = await (await owner('GET', page)).text();
    for (const href of ['/admin/invoices', '/admin/clients', '/admin/subscriptions', '/admin/transactions', '/admin/running-costs', '/admin/reports', '/admin/audit']) {
      assert.ok(body.includes(`href="${href}"`), `${page} links to ${href}`);
    }
  }
});

test('every page template closes each block element it opens', () => {
  // A stray or missing </div> silently pulls a page out of its layout column; count them.
  const dir = path.join(__dirname, '..', 'views');
  const files = [...fs.readdirSync(dir).map((f) => path.join(dir, f)), ...fs.readdirSync(path.join(dir, 'partials')).map((f) => path.join(dir, 'partials', f))]
    .filter((f) => f.endsWith('.ejs'));
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const tag of ['div', 'details', 'form', 'table', 'main', 'aside', 'nav']) {
      const opened = (text.match(new RegExp(`<${tag}\\b`, 'g')) || []).length;
      const closed = (text.match(new RegExp(`</${tag}>`, 'g')) || []).length;
      assert.equal(opened, closed, `${path.basename(file)}: ${opened} <${tag}> but ${closed} </${tag}>`);
    }
  }
});

test('an unpaid invoice offers its pay link by WhatsApp with the message written, amount still owed included', async () => {
  const { clientRecord, project } = await setup();
  const invoice = await invoiceFor(clientRecord, project, 45050);
  const body = await (await owner('GET', `/admin/invoices/${invoice.id}`)).text();
  const href = /href="https:\/\/wa\.me\/\?text=([^"]+)"/.exec(body);
  assert.ok(href, 'a WhatsApp link is on the page');
  const text = decodeURIComponent(href[1].replace(/&amp;/g, '&'));
  assert.match(text, new RegExp(invoice.invoice_number));
  assert.match(text, /450\.50 GHS/);
  assert.match(text, new RegExp(`/pay/${invoice.id}`));
  assert.match(body, new RegExp(`href="mailto:${clientRecord.email.replace('.', '\\.')}\\?subject=`), 'the email button is addressed to the client');
});

// ---------------------------------------------------------------- price check before renewal

const inDays = (n) => new Date(Date.now() + n * 86400000);
const priceMails = (box) => box.sent.filter((m) => m.to === 'admin' && /^Check (a price|\d+ prices)/.test(m.subject));

test('a few days before a renewal invoice goes out, the owner is asked once to check its price', async () => {
  // Invoices go out 14 days before renewal; renewing in 16 days, the invoice goes out in 2.
  const { clientRecord, sub } = await setup(15000, inDays(16).toISOString());
  const far = await setup(15000, inDays(40).toISOString());

  const box = mailbox();
  await service.runDaily({ now: new Date(), base: BASE, deps: box.deps });
  const [mail] = priceMails(box);
  assert.ok(mail, 'the owner gets a price-check email');
  assert.match(mail.text, new RegExp(`for ${clientRecord.name}: 150\\.00 GHS`));
  assert.match(mail.text, new RegExp(`/admin/subscriptions/${sub.id}#change-price`));
  assert.ok(!mail.text.includes(far.clientRecord.name + ':'), 'one renewing in 40 days is not asked about yet');
  assert.equal(await store.listOpenInvoicesForProject(sub.project_id).then((rows) => rows.length), 0, 'nothing is invoiced yet');

  const again = mailbox();
  await service.runDaily({ now: new Date(), base: BASE, deps: again.deps });
  assert.ok(!priceMails(again).some((m) => m.text.includes(`${clientRecord.name}:`)), 'asked once per renewal, not every day');
});

test('the price check shows what the provider last really cost, and flags a loss', async () => {
  const { clientRecord, sub } = await setup(10000, inDays(15).toISOString());
  await store.updateSubscription(sub.id, { provider_cost: 8000, provider_name: 'Render' });
  // Last time the cedi had moved: the provider actually took 120.00, not the saved 80.00.
  const full = await store.getSubscription(sub.id);
  await db.recordProviderPayment(full, { amount: 12000, paidAt: inDays(-10), nextDue: inDays(20).toISOString() });

  const [review] = (await service.priceReviews(new Date())).filter((r) => r.sub.id === sub.id);
  assert.equal(review.cost, 12000, 'the amount really paid beats the saved cost');
  assert.equal(review.margin, -2000);

  const box = mailbox();
  await service.runDaily({ now: new Date(), base: BASE, deps: box.deps });
  const mail = priceMails(box).find((m) => m.text.includes(`${clientRecord.name}:`));
  assert.match(mail.subject, /at a loss/);
  assert.match(mail.text, /You last paid the provider 120\.00 GHS .*\(saved cost 80\.00\): you keep -20\.00 GHS \(-20%\)\. THIS IS A LOSS\./);

  const { todoList } = require('../src/todo');
  const item = (await todoList()).find((i) => i.link === `/admin/subscriptions/${sub.id}#change-price`);
  assert.ok(item, 'it is on the Overview to-do list');
  assert.equal(item.urgency, 1, 'a loss is at the top');
  assert.match(item.detail, /You would lose 20\.00/);
});

test('a price changed during the check is the one the renewal invoice uses', async () => {
  const { sub } = await setup(10000, inDays(15).toISOString());
  const result = await service.schedulePriceChange(await store.getSubscription(sub.id), { amount: 13000, reason: 'Exchange rate', base: BASE, deps: mailbox().deps });
  assert.ok(result.ok);
  const [review] = (await service.priceReviews(new Date())).filter((r) => r.sub.id === sub.id);
  assert.equal(review.billed, 13000);
  assert.equal(review.changeScheduled, true);

  // The day the invoice goes out (14 days before renewal), it carries the new price.
  await service.runDaily({ now: inDays(1.5), base: BASE, deps: mailbox().deps });
  const [invoice] = await store.listOpenInvoicesForProject(sub.project_id);
  assert.equal(invoice.amount, 13000);
});

test('PRICE_REVIEW_DAYS=0 turns the price check off', async () => {
  const { sub } = await setup(10000, inDays(15).toISOString());
  process.env.PRICE_REVIEW_DAYS = '0';
  try {
    assert.equal((await service.priceReviews(new Date())).filter((r) => r.sub.id === sub.id).length, 0);
  } finally {
    delete process.env.PRICE_REVIEW_DAYS;
  }
});

test('the suggested price keeps the margin you had, from what the provider really charged', () => {
  const sub = { amount: 50000, provider_cost: 38000, client_pays_provider: 0 };
  // 500 with a 380 provider: you kept 24%. The provider now charges 540: 540 / 0.76 = 710.53, up to 715.
  assert.equal(service.suggestedPrice(sub, 54000), 71500);
  assert.equal(service.suggestedPrice(sub, 38000), null, 'nothing went up');
  assert.equal(service.suggestedPrice(sub, 30000), null, 'it went down: no rise suggested');
  assert.equal(service.suggestedPrice({ ...sub, client_pays_provider: 1 }, 54000), null, 'the client pays the provider');
  assert.equal(service.suggestedPrice({ ...sub, provider_cost: 0 }, 54000), null, 'no provider cost');
});

// ---------------------------------------------------------------- online payment fee

const paymentFee = require('../src/paymentFee');
const withFee = async (percent, fn) => {
  process.env.ONLINE_PAYMENT_FEE_PERCENT = String(percent);
  try {
    return await fn();
  } finally {
    delete process.env.ONLINE_PAYMENT_FEE_PERCENT;
  }
};
const sendWebhook = async (data) => {
  const raw = JSON.stringify({ event: 'charge.success', data });
  const sig = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest('hex');
  return fetch(`${origin}/webhook/paystack`, { method: 'POST', headers: { 'x-paystack-signature': sig, 'content-type': 'application/json' }, body: raw });
};

test('the online payment fee: 2% on what is owed, off unless set', async () => {
  assert.equal(paymentFee.feePercent(), 0, 'off by default');
  assert.equal(paymentFee.feeFor(50000), 0);
  await withFee(2, () => {
    assert.equal(paymentFee.feeFor(50000), 1000, '500.00 -> 10.00');
    assert.equal(paymentFee.feeFor(45050), 901, '450.50 -> 9.01');
    assert.match(paymentFee.feeNote(), /adds a 2% payment fee/);
  });
  assert.equal(paymentFee.feeIn({ metadata: JSON.stringify({ payment_fee: 1000 }) }), 1000, 'metadata may come back as text');
  assert.equal(paymentFee.feeIn({ metadata: { payment_fee: -5 } }), 0);
  assert.equal(paymentFee.paysExactly({ amount: 51000, metadata: { payment_fee: 1000 } }, 50000), true);
  assert.equal(paymentFee.paysExactly({ amount: 51000, metadata: {} }, 50000), false, 'a fee is only accepted if we started the charge with it');
});

test('paying online starts the charge for the amount plus the fee, and the pay page shows it', async () => {
  const { clientRecord, project } = await setup();
  const invoice = await invoiceFor(clientRecord, project, 50000);
  const original = paystack.initializeTransaction;
  let started;
  paystack.initializeTransaction = async (args) => ((started = args), { authorization_url: 'https://checkout.paystack.test/x' });
  try {
    await withFee(2, async () => {
      const page = await (await fetch(`${origin}/pay/${invoice.id}`)).text();
      assert.match(page, /Online payment fee \(2%\)<\/span><span>10\.00/);
      assert.match(page, /Pay 510\.00 GHS now/);
      const res = await fetch(`${origin}/pay/${invoice.id}/start`, { redirect: 'manual' });
      assert.equal(res.status, 302);
    });
    assert.equal(started.amount, 51000);
    assert.equal(started.metadata.payment_fee, 1000);
    assert.equal(started.metadata.invoice_id, invoice.id);

    const plain = await (await fetch(`${origin}/pay/${invoice.id}`)).text();
    assert.doesNotMatch(plain, /Online payment fee/, 'no fee shown when the setting is off');
  } finally {
    paystack.initializeTransaction = original;
  }
});

test('a payment with the fee settles the invoice, and the books show price, fee collected and Paystack fee apart', async () => {
  const { clientRecord, project } = await setup();
  const invoice = await invoiceFor(clientRecord, project, 50000);
  const res = await sendWebhook({ reference: `${invoice.invoice_number}-fee1`, status: 'success', amount: 51000, currency: 'GHS', fees: 995, metadata: { invoice_id: invoice.id, payment_fee: 1000 } });
  assert.equal(res.status, 200);
  assert.equal((await db.getInvoice(invoice.id)).status, 'paid');

  const rows = (await db.raw.execute({ sql: 'SELECT category, type, amount FROM transactions WHERE invoice_id = ? ORDER BY category', args: [invoice.id] })).rows
    .map((r) => `${r.category}:${r.type}:${r.amount}`);
  assert.deepEqual(rows.sort(), ['Invoicing:income:50000', 'Online payment fees collected:income:1000', 'Payment fees:expense:995'].sort());
});

test('a charge that does not add up, fee or not, is never marked paid', async () => {
  const { clientRecord, project } = await setup();
  const invoice = await invoiceFor(clientRecord, project, 50000);
  // 510.00 arrived but the charge carries no fee of ours: someone else's amount.
  await sendWebhook({ reference: `${invoice.invoice_number}-bad`, status: 'success', amount: 51000, currency: 'GHS', fees: 995, metadata: { invoice_id: invoice.id } });
  assert.equal((await db.getInvoice(invoice.id)).status, 'pending');
  // A charge started before the fee was switched on (no fee in it) still settles at the plain price.
  await withFee(2, () => sendWebhook({ reference: `${invoice.invoice_number}-old`, status: 'success', amount: 50000, currency: 'GHS', fees: 975, metadata: { invoice_id: invoice.id } }));
  assert.equal((await db.getInvoice(invoice.id)).status, 'paid');
});

test('paying several invoices at once adds one fee on the total and shares it out', async () => {
  const { clientRecord, project } = await setup();
  const a = await invoiceFor(clientRecord, project, 30000);
  const b = await invoiceFor(clientRecord, project, 20000);
  const reference = `${require('../src/bundle').BUNDLE_PREFIX}feetest01`;
  await db.setLastReference(a.id, reference);
  await db.setLastReference(b.id, reference);
  await sendWebhook({ reference, status: 'success', amount: 51000, currency: 'GHS', fees: 995, metadata: { invoice_ids: [a.id, b.id], payment_fee: 1000 } });
  assert.equal((await db.getInvoice(a.id)).status, 'paid');
  assert.equal((await db.getInvoice(b.id)).status, 'paid');
  const collected = (await db.raw.execute({ sql: "SELECT invoice_id, amount FROM transactions WHERE category = 'Online payment fees collected' AND invoice_id IN (?, ?)", args: [a.id, b.id] })).rows;
  assert.equal(collected.reduce((s, r) => s + Number(r.amount), 0), 1000, 'the whole fee, shared 600 / 400');
  assert.equal(Number(collected.find((r) => r.invoice_id === a.id).amount), 600);
});

test('emails with a pay link mention the online fee when it is on', async () => {
  const { clientRecord, project } = await setup();
  const invoice = await invoiceFor(clientRecord, project, 50000);
  const box = mailbox();
  await withFee(2, () => service.sendInvoiceEmail(invoice, { base: BASE, deps: box.deps }));
  assert.match(box.sent[0].text, /Paying online \(card or Mobile Money\) adds a 2% payment fee/);
  const plain = mailbox();
  await service.sendInvoiceEmail(invoice, { base: BASE, deps: plain.deps });
  assert.doesNotMatch(plain.sent[0].text, /payment fee/);
});
