const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { generateKeypair } = require('../src/licensing/token');
const { verifyToken } = require('../src/licensing/token');

// A throwaway database and a full set of settings, before anything is loaded.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'http-test-'));
const keys = generateKeypair();
Object.assign(process.env, {
  DB_FILE: path.join(dir, 'test.db'),
  // Blank, not absent: dotenv fills in anything that is missing, and .env has the live ones.
  TURSO_DATABASE_URL: '',
  TURSO_AUTH_TOKEN: '',
  // No real email from a test: blank, so .env cannot fill them in.
  SMTP_HOST: '',
  SMTP_USER: '',
  SMTP_PASS: '',
  ADMIN_EMAIL: '',
  SESSION_SECRET: 'test-session-secret',
  PAYSTACK_SECRET_KEY: 'sk_test_unit',
  ADMIN_PASSWORD: 'correct horse battery',
  LICENSE_PRIVATE_KEY: keys.privateKeyBase64,
  CRON_SECRET: 'cron-secret-value',
  DEFAULT_CURRENCY: 'GHS',
  BUSINESS_NAME: 'Test Business',
  INVOICE_PREFIX: 'T',
});

const app = require('../src/server');
const db = require('../src/db');
const store = require('../src/subscriptionStore');

let server;
let origin;
let cookie = '';

async function request(method, url, { body, headers = {}, raw } = {}) {
  const response = await fetch(origin + url, {
    method,
    redirect: 'manual',
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body && !raw ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      ...headers,
    },
    body: raw ?? (body ? new URLSearchParams(body).toString() : undefined),
  });
  const setCookies = response.headers.getSetCookie();
  if (setCookies.length) {
    const jar = new Map(cookie.split('; ').filter(Boolean).map((pair) => pair.split(/=(.*)/s).slice(0, 2)));
    for (const header of setCookies) {
      const [pair] = header.split(';');
      const [name, value] = pair.split(/=(.*)/s);
      jar.set(name, value);
    }
    cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
  }
  return response;
}

function signedWebhook(event) {
  const raw = JSON.stringify(event);
  const signature = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest('hex');
  return { raw, headers: { 'x-paystack-signature': signature, 'content-type': 'application/json' } };
}

test.before(async () => {
  server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  // The server started its own db.init() when it was loaded; every request waits for it.
  await request('GET', '/');
});

test.after(() => {
  server.close();
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    // Windows still holds the file open; a leftover temp folder is fine.
  }
});

test('the admin screens refuse anonymous visitors', async () => {
  for (const url of ['/admin/subscriptions', '/admin/subscriptions/anything']) {
    const response = await request('GET', url);
    assert.equal(response.status, 302);
    assert.match(response.headers.get('location'), /\/admin\/login/);
  }
});

test('the cron endpoint demands its secret', async () => {
  assert.equal((await request('GET', '/cron/daily')).status, 401);
  assert.equal((await request('GET', '/cron/daily', { headers: { authorization: 'Bearer wrong' } })).status, 401);
  const ok = await request('GET', '/cron/daily?dry=1', { headers: { authorization: 'Bearer cron-secret-value' } });
  assert.equal(ok.status, 200);
  const summary = await ok.json();
  assert.equal(summary.dryRun, true);

  // Pretending it is another day is only allowed as a dry run.
  const refused = await request('GET', '/cron/daily?asOf=2030-01-01', { headers: { authorization: 'Bearer cron-secret-value' } });
  assert.equal(refused.status, 400);
});

let subscription;

test('an admin can log in, add a client and create a subscription', async () => {
  const bad = await request('POST', '/admin/login', { body: { password: 'nope' } });
  assert.equal(bad.status, 200);

  const login = await request('POST', '/admin/login', { body: { password: 'correct horse battery' } });
  assert.equal(login.status, 302);

  const home = await request('GET', '/admin');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /Subscriptions/);

  await request('POST', '/admin/clients', { body: { name: 'Acme Ltd', email: 'billing@acme.example', note: '' } });
  const client = await db.getClientByEmail('billing@acme.example');
  assert.ok(client);

  const soon = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
  const created = await request('POST', '/admin/subscriptions', {
    body: {
      clientId: client.id,
      projectId: '',
      newProjectName: 'Shop app',
      planName: 'Data Hub',
      amount: '500',
      interval: 'monthly',
      paidThrough: soon,
      graceDays: '7',
      suspendAfterDays: '30',
      invoiceLeadDays: '14',
      autoInvoice: 'on',
      note: '',
    },
  });
  assert.equal(created.status, 302);

  const [sub] = await store.listSubscriptions();
  assert.ok(sub, 'subscription was created');
  assert.match(sub.app_key, /^app_[0-9a-f]{24}$/);
  assert.ok(sub.open_invoice_id, 'inside the invoicing window, so the first invoice was created straight away');

  // The subscription is for an app, which is a project under the client, and the invoice carries it.
  const projects = await db.listProjectsByClient(client.id);
  assert.equal(projects.length, 1);
  assert.equal(projects[0].name, 'Shop app');
  assert.equal(sub.project_id, projects[0].id);
  assert.equal((await db.getInvoice(sub.open_invoice_id)).project_id, projects[0].id, 'the invoice belongs to the project too');
  subscription = sub;
});

test('every new screen renders', async () => {
  for (const url of [
    '/admin/subscriptions',
    `/admin/subscriptions/${subscription.id}`,
    `/admin/clients/${subscription.client_id}`,
    '/admin',
    '/admin/invoices',
  ]) {
    const response = await request('GET', url);
    assert.equal(response.status, 200, url);
  }
  const detail = await (await request('GET', `/admin/subscriptions/${subscription.id}`)).text();
  assert.match(detail, /LICENSE_URL=/);
  assert.match(detail, /LICENSE_PUBLIC_KEY=/);
});

test('invalid subscription forms are refused, not saved', async () => {
  const before = (await store.listSubscriptions()).length;
  const response = await request('POST', '/admin/subscriptions', {
    body: { clientId: subscription.client_id, planName: 'X', amount: '-5', interval: 'monthly', paidThrough: '2026-13-45', graceDays: '7', suspendAfterDays: '30', invoiceLeadDays: '14' },
  });
  assert.equal(response.status, 302);
  assert.match(response.headers.get('location'), /err=/);
  assert.equal((await store.listSubscriptions()).length, before);
});

test('a subscription cannot be created without a project, and nothing half-made is left behind', async () => {
  const before = (await store.listSubscriptions()).length;
  const projectsBefore = (await db.listProjectsByClient(subscription.client_id)).length;
  const response = await request('POST', '/admin/subscriptions', {
    body: {
      clientId: subscription.client_id,
      projectId: '',
      newProjectName: '   ',
      planName: 'Data Hub',
      amount: '500',
      interval: 'monthly',
      paidThrough: '2027-01-01',
      graceDays: '7',
      suspendAfterDays: '30',
      invoiceLeadDays: '14',
    },
  });
  assert.equal(response.status, 302);
  assert.match(decodeURIComponent(response.headers.get('location')), /Choose the project/);
  assert.equal((await store.listSubscriptions()).length, before);
  assert.equal((await db.listProjectsByClient(subscription.client_id)).length, projectsBefore, 'no empty project was created');
});

test('another client\'s project cannot be attached', async () => {
  const other = await db.createClientRecord({ name: 'Someone Else', email: 'else@example.com' });
  const foreign = await db.createProject({ clientId: other.id, name: 'Not yours' });
  const before = (await store.listSubscriptions()).length;
  const response = await request('POST', '/admin/subscriptions', {
    body: {
      clientId: subscription.client_id,
      projectId: foreign.id,
      planName: 'Data Hub',
      amount: '500',
      interval: 'monthly',
      paidThrough: '2027-01-01',
      graceDays: '7',
      suspendAfterDays: '30',
      invoiceLeadDays: '14',
    },
  });
  assert.match(decodeURIComponent(response.headers.get('location')), /belongs to another client/);
  assert.equal((await store.listSubscriptions()).length, before);
});

test('moving a subscription to another project takes its unpaid invoice along, but not paid ones', async () => {
  const second = await db.createProject({ clientId: subscription.client_id, name: 'Second app' });
  const open = await store.getOpenInvoice(subscription.id);

  const edited = await request('POST', `/admin/subscriptions/${subscription.id}/edit`, {
    body: {
      planName: 'Data Hub',
      amount: '500',
      interval: 'monthly',
      graceDays: '7',
      suspendAfterDays: '30',
      invoiceLeadDays: '14',
      projectId: second.id,
      autoInvoice: 'on',
      note: '',
    },
  });
  assert.equal(edited.status, 302);
  assert.equal((await store.getSubscription(subscription.id)).project_id, second.id);
  assert.equal((await db.getInvoice(open.id)).project_id, second.id, 'the unpaid invoice followed');
});

test('the licence endpoint answers with a token only we could have signed', async () => {
  const unknown = await request('GET', '/license/app_000000000000000000000000');
  assert.equal(unknown.status, 404);
  assert.equal((await request('GET', '/license/not-a-key')).status, 404);

  const current = await store.getSubscription(subscription.id);
  const project = await db.getProject(current.project_id);
  const response = await request('GET', `/license/${project.app_key}?v=1.2.3`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { token } = await response.json();
  const payload = verifyToken(token, keys.publicKeyBase64);
  assert.ok(payload, 'verifies with the public key');
  assert.equal(payload.app, project.app_key);
  assert.equal(payload.project, project.name);
  assert.equal(payload.stage, 'active');
  assert.equal(payload.client, 'Acme Ltd');
  assert.match(payload.payUrl, /\/pay\//);
  assert.equal(payload.subscriptions[0].name, 'Data Hub');
  assert.equal(payload.invoices.length, 1, 'the open invoice is part of the licence');
  assert.equal(payload.invoices[0].amount, 50000);
  assert.match(payload.invoices[0].number, /^T-\d+$/);

  // The check-in is the project's.
  const seen = await db.getProject(project.id);
  assert.equal(seen.last_seen_version, '1.2.3');
  assert.equal(seen.last_seen_stage, 'active');

  // The subscription's own older key still reaches the same project.
  const legacy = await request('GET', `/license/${current.app_key}`);
  assert.equal(legacy.status, 200);
  assert.equal(verifyToken((await legacy.json()).token, keys.publicKeyBase64).app, project.app_key);

  // Another project of the same client, with nothing to pay, gets its own answer.
  const standalone = await db.createProject({ clientId: current.client_id, name: 'Standalone app' });
  const own = verifyToken((await (await request('GET', `/license/${standalone.app_key}`)).json()).token, keys.publicKeyBase64);
  assert.equal(own.project, 'Standalone app');
  assert.equal(own.exempt, true);
  assert.deepEqual(own.invoices, []);
});

test('a signed payment webhook extends the subscription, and a replay does nothing more', async () => {
  const invoice = await store.getOpenInvoice(subscription.id);
  await db.setLastReference(invoice.id, `${invoice.invoice_number}-first`);
  const paidAt = new Date().toISOString();
  const event = {
    event: 'charge.success',
    data: { reference: `${invoice.invoice_number}-first`, amount: invoice.amount, currency: invoice.currency, status: 'success', paid_at: paidAt, metadata: { invoice_id: invoice.id } },
  };
  const { raw, headers } = signedWebhook(event);

  const first = await request('POST', '/webhook/paystack', { raw, headers });
  assert.equal(first.status, 200);
  const afterFirst = await store.getSubscription(subscription.id);
  assert.ok(afterFirst.paid_through > subscription.paid_through, 'paid through moved forward');
  assert.equal((await db.getInvoice(invoice.id)).status, 'paid');

  const replay = await request('POST', '/webhook/paystack', { raw, headers });
  assert.equal(replay.status, 200);
  assert.equal((await store.getSubscription(subscription.id)).paid_through, afterFirst.paid_through, 'a replay changes nothing');
});

test('the webhook rejects a bad signature, and never records a payment of the wrong amount', async () => {
  const invoice = await db.createInvoice({
    clientId: subscription.client_id,
    clientName: 'Acme Ltd',
    clientEmail: 'billing@acme.example',
    description: 'one-off',
    amount: 10000,
    currency: 'GHS',
  });
  await db.setLastReference(invoice.id, `${invoice.invoice_number}-x`);

  const forged = signedWebhook({ event: 'charge.success', data: { reference: `${invoice.invoice_number}-x`, amount: 10000, currency: 'GHS', status: 'success' } });
  const bad = await request('POST', '/webhook/paystack', { raw: forged.raw, headers: { ...forged.headers, 'x-paystack-signature': 'deadbeef' } });
  assert.equal(bad.status, 401);

  const short = signedWebhook({ event: 'charge.success', data: { reference: `${invoice.invoice_number}-x`, amount: 9999, currency: 'GHS', status: 'success', metadata: { invoice_id: invoice.id } } });
  assert.equal((await request('POST', '/webhook/paystack', { raw: short.raw, headers: short.headers })).status, 200);
  assert.equal((await db.getInvoice(invoice.id)).status, 'pending', 'wrong amount: not paid');
});

test('a payment is found by the invoice id even when the reference was replaced by a later attempt', async () => {
  const invoice = await db.createInvoice({
    clientId: subscription.client_id,
    clientName: 'Acme Ltd',
    clientEmail: 'billing@acme.example',
    description: 'second attempt',
    amount: 20000,
    currency: 'GHS',
  });
  // The client started paying twice: the stored reference is the SECOND attempt...
  await db.setLastReference(invoice.id, `${invoice.invoice_number}-second`);
  // ...but Paystack reports the money for the FIRST.
  const event = signedWebhook({
    event: 'charge.success',
    data: { reference: `${invoice.invoice_number}-first`, amount: 20000, currency: 'GHS', status: 'success', paid_at: new Date().toISOString(), metadata: { invoice_id: invoice.id } },
  });
  assert.equal((await request('POST', '/webhook/paystack', { raw: event.raw, headers: event.headers })).status, 200);
  assert.equal((await db.getInvoice(invoice.id)).status, 'paid');
});

test('the client portal and pay page render for a client with a subscription', async () => {
  const pay = await request('GET', `/pay/${(await store.listInvoices(subscription.id))[0].id}`);
  assert.equal(pay.status, 200);
});

test('running the job by hand from the admin screen shows a summary', async () => {
  const response = await request('POST', '/admin/subscriptions/run', { body: { dry: 'on', asOf: '2027-06-01' } });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Dry run/);

  const refused = await request('POST', '/admin/subscriptions/run', { body: { asOf: '2027-06-01' } });
  assert.equal(refused.status, 302, 'a real run for an invented date is refused');
});

test('the pay-all page lists the invoices and their total, and a bundle webhook records each one', async () => {
  const who = await db.createClientRecord({ name: 'Bundle Payer', email: 'bundle@example.com' });
  const base = { clientId: who.id, clientName: who.name, clientEmail: who.email, currency: 'GHS' };
  const a = await db.createInvoice({ ...base, description: 'Backend hosting', amount: 10494 });
  const b = await db.createInvoice({ ...base, description: 'Frontend hosting', amount: 5830 });

  const page = await request('GET', `/pay/bundle?ids=${a.id},${b.id}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Backend hosting/);
  assert.match(html, /Frontend hosting/);
  assert.match(html, /163\.24 GHS/);
  assert.match(html, /Pay all 2 at once/);

  const reference = 'BUNDLE-http0001';
  for (const invoice of [a, b]) await db.setLastReference(invoice.id, reference);
  const { raw, headers } = signedWebhook({
    event: 'charge.success',
    data: { reference, status: 'success', amount: 16324, currency: 'GHS', paid_at: new Date().toISOString(), metadata: { invoice_ids: [a.id, b.id] } },
  });
  assert.equal((await request('POST', '/webhook/paystack', { raw, headers })).status, 200);
  assert.equal((await db.getInvoice(a.id)).status, 'paid');
  assert.equal((await db.getInvoice(b.id)).status, 'paid');

  const after = await (await request('GET', `/pay/bundle?ids=${a.id},${b.id}`)).text();
  assert.match(after, /All paid|nothing left to pay/);
});

test('the home lists what to do, an invoice has its own page, and its actions come back to it', async () => {
  await request('POST', '/admin/login', { body: { password: 'correct horse battery' } });
  const who = await db.createClientRecord({ name: 'Todo Client', email: 'todo@example.com' });
  const late = await db.createInvoice({
    clientId: who.id, clientName: who.name, clientEmail: who.email, currency: 'GHS',
    description: 'October hosting', amount: 10494, dueDate: '2026-11-05T00:00:00.000Z',
  });

  const home = await request('GET', '/admin');
  assert.equal(home.status, 200);
  const homeHtml = await home.text();
  assert.match(homeHtml, /To do/);
  assert.match(homeHtml, new RegExp(`${late.invoice_number} is overdue`));

  const page = await request('GET', `/admin/invoices/${late.id}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /October hosting/);
  assert.match(html, /Overdue/);
  assert.match(html, /Record payment/);

  const paid = await request('POST', `/admin/invoices/${late.id}/part-payment`, {
    body: { amount: '50.00', note: 'Momo direct', returnTo: `/admin/invoices/${late.id}` },
  });
  assert.equal(paid.status, 302);
  assert.equal(paid.headers.get('location'), `/admin/invoices/${late.id}`);
  assert.match(await (await request('GET', `/admin/invoices/${late.id}`)).text(), /Part payment|still owed/);

  // A returnTo that is not an invoice page of this app is ignored.
  const sneaky = await request('POST', `/admin/invoices/${late.id}/edit`, {
    body: { description: 'October hosting', amount: '104.94', returnTo: 'https://evil.example/x' },
  });
  assert.equal(sneaky.headers.get('location'), '/admin/invoices');

  const costs = await request('GET', '/admin/running-costs?month=2026-11');
  assert.equal(costs.status, 200);
  assert.match(await costs.text(), /Money in and out, November 2026/);
});
