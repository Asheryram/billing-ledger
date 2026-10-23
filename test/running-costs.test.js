// Running costs (what you pay providers), earnings, and who sees what: the app sees its own
// subscriptions only; the client sees everything they owe in their billing login; nobody
// but you sees provider costs or margins.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generateKeypair } = require('../src/licensing/token');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'running-costs-test-'));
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
  BUSINESS_NAME: 'Test Business',
});

const app = require('../src/server');
const db = require('../src/db');
const store = require('../src/subscriptionStore');
const service = require('../src/subscriptions');
const runningCosts = require('../src/runningCosts');

const BASE = 'https://billing.test';
const at = (text) => new Date(`${text}T00:00:00.000Z`);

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

async function setup() {
  const clientRecord = await db.createClientRecord({ name: 'Efo', email: `efo${Date.now()}${Math.random()}@example.com` });
  const project = await db.createProject({ clientId: clientRecord.id, name: 'Efo app' });
  const hosting = await store.createSubscription({
    clientId: clientRecord.id, projectId: project.id, planName: 'Hosting', amount: 10000, currency: 'GHS', interval: 'monthly',
    paidThrough: '2026-12-01T00:00:00.000Z', graceDays: 7, suspendAfterDays: 30, invoiceLeadDays: 14, autoInvoice: true,
  });
  return { clientRecord, project, hosting };
}

test('a provider cost shows on Running costs with the margin, and paying it records an expense and moves the date on', async () => {
  const { hosting } = await setup();
  await db.setProviderCost(hosting.id, { providerName: 'Render', providerCost: 7000, providerNextDue: '2026-11-15T00:00:00.000Z' });

  const bills = (await runningCosts.providerBills(at('2026-11-10'))).filter((b) => b.sub.id === hosting.id);
  assert.equal(bills.length, 1);
  assert.equal(bills[0].cost, 7000);
  assert.equal(bills[0].margin, 3000, 'the client pays 100.00, the host costs 70.00: 30.00 is yours');
  assert.equal(bills[0].covered, true, 'the client has paid you through 1 Dec, past the host\'s 15 Nov bill');
  assert.equal(bills[0].state, 'soon');

  const result = await runningCosts.payProvider(await store.getSubscription(hosting.id), { note: 'card' });
  assert.equal(result.ok, true);
  assert.equal((await store.getSubscription(hosting.id)).provider_next_due.slice(0, 10), '2026-12-15');
  const [expense] = (await db.raw.execute("SELECT * FROM transactions WHERE category = 'Running costs'")).rows;
  assert.equal(expense.type, 'expense');
  assert.equal(expense.amount, 7000);
  // Clicking again on the old page does not pay twice.
  assert.equal((await runningCosts.payProvider(hosting, {})).ok, false);
});

test('a service the client pays the provider for directly never appears on your Running costs', async () => {
  const { hosting } = await setup();
  await db.setProviderCost(hosting.id, { providerName: 'Namecheap', providerCost: 5000, clientPaysProvider: true });
  const bills = (await runningCosts.providerBills(at('2026-11-10'))).filter((b) => b.sub.id === hosting.id);
  assert.equal(bills.length, 0);
});

test('a provider bill the client has not paid you for yet is flagged', async () => {
  const { hosting } = await setup();
  await db.setProviderCost(hosting.id, { providerName: 'Neon', providerCost: 4000, providerNextDue: '2026-12-10T00:00:00.000Z' });
  const [bill] = (await runningCosts.providerBills(at('2026-12-05'))).filter((b) => b.sub.id === hosting.id);
  assert.equal(bill.covered, false, 'paid through 1 Dec only: the 10 Dec host bill is not covered yet');
});

test('the app never sees provider costs, margins or the developer\'s own fees; the client login shows everything owed', async () => {
  const { clientRecord, project, hosting } = await setup();
  await db.setProviderCost(hosting.id, { providerName: 'Render', providerCost: 7000 });
  const fee = await db.createInvoice({
    clientId: clientRecord.id, projectId: project.id, clientName: clientRecord.name, clientEmail: clientRecord.email,
    description: 'Build fee', amount: 90000, currency: 'GHS', dueDate: '2026-11-01T00:00:00.000Z',
  });

  const row = await store.getProjectWithClient(project.id);
  const payload = service.licensePayload(row, {
    subs: await store.listSubscriptionsForProject(project.id),
    invoices: await store.listOpenInvoicesForProject(project.id),
    now: at('2026-11-10'),
    base: BASE,
  });
  const text = JSON.stringify(payload);
  assert.doesNotMatch(text, /Render|7000|provider|margin/i, 'nothing about what you pay or keep');
  assert.doesNotMatch(text, /Build fee|90000/, 'nothing about your project fees');
  assert.deepEqual(payload.subscriptions.map((s) => s.name), ['Hosting']);

  // The client's own billing login shows the fee, what is owed, and no provider details.
  const page = await (await fetch(`${origin}/admin/clients/${clientRecord.id}`, { headers: { cookie } })).text();
  assert.match(page, /Build fee|Efo app/);
  await db.raw.execute({ sql: "UPDATE invoices SET status = 'pending' WHERE id = ?", args: [fee.id] });
  const portalCookie = await clientLogin(clientRecord);
  const portal = await (await fetch(`${origin}/portal`, { headers: { cookie: portalCookie } })).text();
  assert.match(portal, /Build fee/);
  assert.match(portal, /You owe 900\.00 GHS/);
  assert.doesNotMatch(portal, /Render|70\.00/);
});

test('Running costs and the provider form work from the admin screens', async () => {
  const { hosting } = await setup();
  await request('POST', `/admin/subscriptions/${hosting.id}/provider`, { providerName: 'Vercel', providerCost: '50', providerNextDue: '2026-11-20' });
  const saved = await store.getSubscription(hosting.id);
  assert.equal(saved.provider_name, 'Vercel');
  assert.equal(saved.provider_cost, 5000);
  const page = await (await request('GET', '/admin/running-costs')).text();
  assert.match(page, /Vercel/);
  assert.match(page, /you keep 50\.00/);
  const paid = await request('POST', `/admin/running-costs/${hosting.id}/paid`, { amount: '50', note: 'card' });
  assert.match(decodeURIComponent(paid.headers.get('location')), /Next Vercel bill: 2026-12-20/);
});

// Signs a client in to their billing login: the same signed session cookie the magic link sets.
async function clientLogin(clientRecord) {
  const Keygrip = require('keygrip');
  const value = Buffer.from(JSON.stringify({ clientId: clientRecord.id })).toString('base64');
  const sig = Keygrip([process.env.SESSION_SECRET]).sign(`session=${value}`);
  return `session=${value}; session.sig=${sig}`;
}
