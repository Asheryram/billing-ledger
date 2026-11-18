// Phase 2: project defaults, cancel and reactivate, billing contacts, alerts, the job's
// health, reports, CSV export and the audit log. Service rules first, then over HTTP.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generateKeypair } = require('../src/licensing/token');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'operations-test-'));
Object.assign(process.env, {
  HEALTHCHECK_URL: '', // blank so a real .env cannot make tests ping it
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
  CRON_SECRET: 'cron-secret-value',
  DEFAULT_CURRENCY: 'GHS',
  BUSINESS_NAME: 'Test Business',
});

const app = require('../src/server');
const db = require('../src/db');
const store = require('../src/subscriptionStore');
const service = require('../src/subscriptions');
const { csv } = require('../src/routes/reports');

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
    admin: () => sent.filter((m) => m.to === 'admin').map((m) => m.subject),
  };
}

async function makeProject() {
  counter += 1;
  const clientRecord = await db.createClientRecord({ name: `Kofi ${counter}`, email: `kofi${counter}@example.com` });
  const project = await db.createProject({ clientId: clientRecord.id, name: `App ${counter}` });
  return { clientRecord, project };
}

function subscribe(clientRecord, project, paidThrough, planName = 'Plan') {
  return store.createSubscription({
    clientId: clientRecord.id,
    projectId: project.id,
    planName,
    amount: 10000,
    currency: 'GHS',
    interval: 'monthly',
    paidThrough,
    graceDays: 7,
    suspendAfterDays: 30,
    invoiceLeadDays: 14,
    autoInvoice: true,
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
});

test.after(() => server.close());

// ---------------------------------------------------------------- cancel and reactivate

test('cancelled at term end, a service the client no longer needs stops counting and never limits the app', async () => {
  const { clientRecord, project } = await makeProject();
  await subscribe(clientRecord, project, '2027-03-01T00:00:00.000Z', 'App');
  const hosting = await subscribe(clientRecord, project, '2026-12-01T00:00:00.000Z', 'Old hosting');
  const mail = mailbox();

  const result = await service.cancelSubscription(hosting, { when: 'term_end', effect: 'release', reason: 'Moved to their own server', deps: mail.deps, now: at('2026-11-15') });
  assert.equal(result.ok, true);
  assert.equal(result.endsAt.toISOString().slice(0, 10), '2026-12-01');
  assert.equal((await stageOf(project, at('2026-11-20'))).stage, 'active');
  assert.equal((await stageOf(project, at('2027-01-20'))).stage, 'active', 'long after its end, it never makes the app overdue');

  // No renewal invoice is ever made for it, even inside the invoicing window.
  await service.runDaily({ now: at('2026-11-25'), base: BASE, deps: mail.deps });
  const open = await store.listOpenInvoicesForProject(project.id);
  assert.ok(!open.some((invoice) => invoice.subscription_id === hosting.id));
  assert.equal(service.describe(await store.getSubscription(hosting.id), at('2027-01-01')).label, 'Ended');
});

test('cancelled now with the app itself ended, the app pauses and is not chased for payment', async () => {
  const { clientRecord, project } = await makeProject();
  const sub = await subscribe(clientRecord, project, '2026-11-20T00:00:00.000Z');
  const mail = mailbox();
  await service.runDaily({ now: at('2026-11-10'), base: BASE, deps: mail.deps });
  assert.equal((await store.listOpenInvoicesForProject(project.id)).length, 1, 'a renewal was waiting');

  const fresh = await store.getSubscription(sub.id);
  const result = await service.cancelSubscription(fresh, { when: 'now', effect: 'pause', finalAmount: 2500, reason: 'Contract ended', base: BASE, deps: mail.deps, now: at('2026-11-12') });
  assert.equal(result.ok, true);
  assert.equal((await stageOf(project, at('2026-11-13'))).stage, 'suspended');
  const open = await store.listOpenInvoicesForProject(project.id);
  assert.equal(open.length, 1, 'the renewal is cancelled; only the final invoice is left');
  assert.equal(open[0].amount, 2500);

  const before = mail.sent.length;
  await service.runDaily({ now: at('2026-12-30'), base: BASE, deps: mail.deps });
  const later = mail.sent.slice(before).filter((m) => m.to === clientRecord.email).map((m) => m.subject);
  assert.ok(!later.some((s) => /^Plan is (paused|now limited)|^Your Plan subscription is overdue|^Last day before Plan/.test(s)), 'the cancelled subscription itself is never chased');
  assert.ok(later.some((s) => /final invoice on cancellation: payment overdue/.test(s)), 'the final invoice is, because it is owed');
});

test('reactivating brings a cancelled subscription back, with an optional fee', async () => {
  const { clientRecord, project } = await makeProject();
  const sub = await subscribe(clientRecord, project, '2026-11-20T00:00:00.000Z');
  const mail = mailbox();
  await service.cancelSubscription(sub, { when: 'now', effect: 'pause', reason: 'Stopped', deps: mail.deps, now: at('2026-11-12') });
  assert.equal((await service.cancelSubscription(await store.getSubscription(sub.id), { reason: 'again', deps: mail.deps })).ok, false, 'cannot cancel twice');

  const result = await service.reactivateSubscription(await store.getSubscription(sub.id), { billNow: true, fee: 5000, reason: 'Back on board', base: BASE, deps: mail.deps, now: at('2027-01-05') });
  assert.equal(result.ok, true);
  const back = await store.getSubscription(sub.id);
  assert.equal(back.mode, 'auto');
  assert.equal(back.ends_at, null);
  const open = await store.listOpenInvoicesForProject(project.id);
  assert.deepEqual(open.map((i) => i.amount).sort(), [10000, 5000].sort(), 'the next period and the fee');
  assert.equal((await service.reactivateSubscription(back, { billNow: true, reason: 'x x x', deps: mail.deps })).ok, false, 'only a cancelled one');
});

// ---------------------------------------------------------------- contacts and alerts

test('billing emails also go to the project\'s extra contacts', async () => {
  const { clientRecord, project } = await makeProject();
  await db.updateProjectBilling(project.id, { billingEmails: 'accounts@client.com; bad-address, cfo@client.com' });
  await subscribe(clientRecord, project, '2026-11-20T00:00:00.000Z');
  const mail = mailbox();
  await service.runDaily({ now: at('2026-11-10'), base: BASE, deps: mail.deps });
  const invoiceEmail = mail.sent.find((m) => /Invoice for your/.test(m.subject));
  assert.equal(invoiceEmail.to, `${clientRecord.email}, accounts@client.com, cfo@client.com`);
});

test('a project that just stopped gets its own urgent email, and quiet apps are reported', async () => {
  const { clientRecord, project } = await makeProject();
  const sub = await subscribe(clientRecord, project, '2026-10-01T00:00:00.000Z');
  await store.updateSubscription(sub.id, { last_stage: 'restricted' });
  // Created well before the simulated day, not "now" on the wall clock: otherwise this
  // test passes or fails depending on the date it runs.
  await db.raw.execute({ sql: 'UPDATE subscriptions SET created_at = ? WHERE id = ?', args: ['2026-09-01T00:00:00.000Z', sub.id] });
  const mail = mailbox();
  const summary = await service.runDaily({ now: at('2026-11-15'), base: BASE, deps: mail.deps });
  assert.ok(mail.admin().some((s) => s.startsWith('Paused for non-payment')));
  assert.ok(summary.silentApps.some((line) => line.startsWith(project.name)), 'it has never checked in');
});

test('the daily job keeps a record, and says when it has stopped running', async () => {
  const fresh = await service.dailyJobHealth(at('2026-11-15'));
  const mail = mailbox();
  await service.runDailyRecorded({ now: new Date(), base: BASE, deps: mail.deps });
  const health = await service.dailyJobHealth(new Date());
  assert.equal(health.last !== null, true);
  const later = await service.dailyJobHealth(new Date(Date.now() + 3 * 86400000));
  assert.equal(later.ok, false);
  assert.match(later.message, /last ran 3 day/);
  assert.ok(fresh.message);
});

// ---------------------------------------------------------------- CSV

test('CSV quotes what needs quoting and never lets a cell run as a formula', () => {
  const out = csv([{ a: 'plain', b: 'has, comma', c: '=SUM(A1)', d: 'say "hi"' }], ['a', 'b', 'c', 'd']);
  assert.equal(out, 'a,b,c,d\r\nplain,"has, comma",\'=SUM(A1),"say ""hi"""');
});

// ---------------------------------------------------------------- over HTTP

test('reports, project history, exports and the audit log are admin only, and changes are audited', async () => {
  for (const url of ['/admin/reports', '/admin/audit', '/admin/export/invoices.csv', '/admin/projects/x']) {
    assert.equal((await request('GET', url)).status, 302, url);
  }
  assert.equal((await request('GET', '/admin/login')).status, 200, 'the login page itself stays open');

  await request('POST', '/admin/login', { password: 'wrong' });
  await request('POST', '/admin/login', { password: 'correct horse battery' });

  const { project } = await makeProject();
  const projectPage = await request('GET', `/admin/projects/${project.id}`);
  assert.equal(projectPage.status, 200);
  const reports = await request('GET', '/admin/reports');
  assert.equal(reports.status, 200);
  assert.match(await reports.text(), /Recurring revenue a month/);

  const exported = await request('GET', '/admin/export/subscriptions.csv');
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-type'), /text\/csv/);
  assert.match(await exported.text(), /client_name,project_name,plan_name/);

  await request('POST', `/admin/clients/${project.client_id}/projects/${project.id}/billing`, { graceDays: '3', suspendAfterDays: '10', invoiceLeadDays: '', billingEmails: 'ops@client.com' });
  const saved = await db.getProject(project.id);
  assert.equal(saved.default_grace_days, 3);
  assert.equal(saved.default_suspend_after_days, 10);
  assert.equal(saved.default_invoice_lead_days, null);

  // A subscription created with blank timings takes the project's.
  await request('POST', '/admin/subscriptions', {
    clientId: project.client_id, projectId: project.id, planName: 'Defaults', amount: '10', interval: 'monthly',
    paidThrough: '2027-05-01', graceDays: '', suspendAfterDays: '', invoiceLeadDays: '', autoInvoice: 'on',
  });
  const [created] = (await store.listSubscriptionsForProject(project.id)).filter((s) => s.plan_name === 'Defaults');
  assert.deepEqual([created.grace_days, created.suspend_after_days, created.invoice_lead_days], [3, 10, 14]);

  await new Promise((resolve) => setTimeout(resolve, 100)); // the log is written when each response finishes
  const audit = await db.listAudit(50);
  const failedLogin = audit.find((e) => e.path === '/admin/login' && e.actor === 'anonymous');
  assert.ok(failedLogin, 'a failed login is recorded');
  assert.equal(failedLogin.detail, null, 'never the password');
  const billing = audit.find((e) => e.path.endsWith('/billing'));
  assert.equal(billing.actor, 'owner');
  assert.match(billing.detail, /ops@client.com/);
  const page = await request('GET', '/admin/audit');
  assert.match(await page.text(), /\/billing/);
});

test('a failure inside an admin action gives an error page and the app keeps running', async () => {
  const original = db.getClient;
  db.getClient = async () => {
    throw new Error('simulated database failure');
  };
  try {
    const failed = await request('POST', '/admin/clients/x/credit', { amount: '1', reason: 'boom test' });
    assert.equal(failed.status, 500);
  } finally {
    db.getClient = original;
  }
  assert.equal((await request('GET', '/admin/reports')).status, 200, 'still serving');
});

test('the daily job pings an outside heartbeat when set, and /fail when it had problems', async () => {
  const pings = [];
  const mail = mailbox();
  const deps = { ...mail.deps, fetch: async (url) => (pings.push(url), { ok: true }) };
  process.env.HEALTHCHECK_URL = 'https://hc.example/abc/';
  try {
    await service.runDailyRecorded({ now: new Date(), base: BASE, deps });
    assert.ok(['https://hc.example/abc', 'https://hc.example/abc/fail'].includes(pings[0]), pings.join());
    const broken = { ...deps, fetch: async () => { throw new Error('offline'); } };
    await service.runDailyRecorded({ now: new Date(), base: BASE, deps: broken });
    // A heartbeat that cannot be reached never breaks the job itself.
  } finally {
    process.env.HEALTHCHECK_URL = '';
  }
  const before = pings.length;
  await service.runDailyRecorded({ now: new Date(), base: BASE, deps });
  assert.equal(pings.length, before, 'no URL, no ping');
});
