// Phase 3 platform: two-factor codes, roles, people, rate limits, text reminders,
// quiet hours and the messages a project sends.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generateKeypair } = require('../src/licensing/token');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'access-test-'));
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
  SMS_PROVIDER: '',
  QUIET_HOURS: '',
});

const app = require('../src/server');
const db = require('../src/db');
const store = require('../src/subscriptionStore');
const service = require('../src/subscriptions');
const totp = require('../src/totp');
const sms = require('../src/sms');
const { roleAllows } = require('../src/middleware/auth');

const BASE = 'https://billing.test';
const at = (text) => new Date(`${text}T00:00:00.000Z`);

let server;
let origin;
function agent() {
  let cookie = '';
  return async function request(method, url, body) {
    const response = await fetch(origin + url, {
      method,
      redirect: 'manual',
      headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      body: body ? new URLSearchParams(body).toString() : undefined,
    });
    const set = response.headers.getSetCookie();
    if (set.length) cookie = set.map((header) => header.split(';')[0]).join('; ');
    return response;
  };
}

test.before(async () => {
  server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  await fetch(`${origin}/`);
});

test.after(() => server.close());

// ---------------------------------------------------------------- codes

test('codes match the RFC 6238 test vector and an app\'s secret round-trips', () => {
  const secret = totp.base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.equal(totp.codeAt(secret, totp.counterFor(59 * 1000)), '287082');
  assert.equal(totp.codeAt(secret, totp.counterFor(1111111109 * 1000)), '081804');
});

test('a code works once, a little early or late, and never twice', () => {
  const secret = totp.generateSecret();
  const now = Date.now();
  const code = totp.codeAt(secret, totp.counterFor(now));
  const counter = totp.verify(secret, code, { time: now });
  assert.equal(counter, totp.counterFor(now));
  assert.equal(totp.verify(secret, code, { time: now, lastCounter: counter }), null, 'not twice');
  assert.equal(totp.verify(secret, totp.codeAt(secret, totp.counterFor(now) - 1), { time: now }) !== null, true, 'one step late is fine');
  assert.equal(totp.verify(secret, '000000x', { time: now }), null);
});

// ---------------------------------------------------------------- roles

test('roles: finance does billing but not people, a viewer only looks', () => {
  assert.equal(roleAllows('owner', 'POST', '/users'), true);
  assert.equal(roleAllows('finance', 'POST', '/invoices/x/mark-paid'), true);
  assert.equal(roleAllows('finance', 'GET', '/users'), false);
  assert.equal(roleAllows('viewer', 'GET', '/reports'), true);
  assert.equal(roleAllows('viewer', 'POST', '/invoices'), false);
  assert.equal(roleAllows('viewer', 'POST', '/account/password'), true, 'their own sign-in settings');
  assert.equal(roleAllows('viewer', 'POST', '/logout'), true);
});

test('the owner adds people; each signs in with their email, and their role holds', async () => {
  const owner = agent();
  await owner('POST', '/admin/login', { password: 'correct horse battery' });
  await owner('POST', '/admin/users', { email: 'Viewer@Example.com', name: 'Vee', role: 'viewer', password: 'viewer-password-1' });
  await owner('POST', '/admin/users', { email: 'money@example.com', name: 'Fin', role: 'finance', password: 'finance-password-1' });
  assert.equal((await db.getAdminUserByEmail('viewer@example.com')).role, 'viewer');

  const viewer = agent();
  const wrong = await viewer('POST', '/admin/login', { email: 'viewer@example.com', password: 'nope' });
  assert.equal(wrong.status, 200, 'shown the form again');
  assert.equal((await viewer('POST', '/admin/login', { email: 'viewer@example.com', password: 'viewer-password-1' })).status, 302);
  assert.equal((await viewer('GET', '/admin/reports')).status, 200, 'a viewer can look');
  assert.equal((await viewer('POST', '/admin/clients', { name: 'X', email: 'x@example.com' })).status, 403, 'but not change');
  assert.equal((await viewer('GET', '/admin/users')).status, 403);

  const finance = agent();
  await finance('POST', '/admin/login', { email: 'money@example.com', password: 'finance-password-1' });
  assert.equal((await finance('POST', '/admin/clients', { name: 'Fin client', email: 'fc@example.com' })).status, 302);
  assert.equal((await finance('GET', '/admin/users')).status, 403);

  // A disabled person cannot sign in.
  const fin = await db.getAdminUserByEmail('money@example.com');
  await owner('POST', `/admin/users/${fin.id}`, { action: 'disable' });
  const blocked = agent();
  await blocked('POST', '/admin/login', { email: 'money@example.com', password: 'finance-password-1' });
  assert.equal((await blocked('GET', '/admin/reports')).status, 302);

  // What they did is in the audit log under their own email.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const audit = await db.listAudit(100);
  assert.ok(audit.some((e) => e.actor === 'money@example.com' && e.path === '/admin/clients'));
});

test('with two-factor on, the password alone does not get anyone in', async () => {
  const owner = agent();
  await owner('POST', '/admin/login', { password: 'correct horse battery' });
  await owner('POST', '/admin/users', { email: 'secure@example.com', name: 'Sec', role: 'finance', password: 'secure-password-1' });

  const person = agent();
  await person('POST', '/admin/login', { email: 'secure@example.com', password: 'secure-password-1' });
  await person('POST', '/admin/account/2fa/start');
  const page = await (await person('GET', '/admin/account')).text();
  const secret = /<pre class="code-block">([A-Z2-7 ]+)<\/pre>/.exec(page)[1].replace(/ /g, '');
  const confirm = await person('POST', '/admin/account/2fa/confirm', { code: totp.codeAt(secret, totp.counterFor(Date.now())) });
  assert.match(confirm.headers.get('location'), /msg=/);
  assert.ok((await db.getAdminUserByEmail('secure@example.com')).totp_secret);

  const again = agent();
  const first = await again('POST', '/admin/login', { email: 'secure@example.com', password: 'secure-password-1' });
  assert.equal(first.headers.get('location'), '/admin/login/2fa');
  assert.equal((await again('GET', '/admin/reports')).status, 302, 'not in yet');
  assert.equal((await again('POST', '/admin/login/2fa', { code: '000000' })).status, 200, 'a wrong code is refused');
  // The code used to confirm set-up cannot be used again: the next one works.
  const next = totp.codeAt(secret, totp.counterFor(Date.now()) + 1);
  const ok = await again('POST', '/admin/login/2fa', { code: next });
  assert.equal(ok.headers.get('location'), '/admin');
  assert.equal((await again('GET', '/admin/reports')).status, 200);

  await new Promise((resolve) => setTimeout(resolve, 100));
  const entry = (await db.listAudit(50)).find((e) => e.path === '/admin/login/2fa');
  assert.match(entry.detail, /\[hidden\]/, 'the code is never stored');
});

// ---------------------------------------------------------------- rate limits

test('the licence endpoint turns a flood away', async () => {
  let last;
  for (let i = 0; i < 65; i++) last = await fetch(`${origin}/license/app_000000000000000000000000`);
  assert.equal(last.status, 429);
});

// ---------------------------------------------------------------- texts, notes, quiet hours

test('texts go out through the configured provider, only for overdue reminders, with the project\'s note on the emails', async () => {
  const clientRecord = await db.createClientRecord({ name: 'Yaw', email: 'yaw@example.com' });
  const project = await db.createProject({ clientId: clientRecord.id, name: 'Yaw app' });
  await db.updateProjectMessages(project.id, { smsNumbers: '+233241234567, nonsense', noticeNote: 'Pay by bank: GCB 123', publicNotice: 'Back soon.' });
  await store.createSubscription({
    clientId: clientRecord.id, projectId: project.id, planName: 'Plan', amount: 10000, currency: 'GHS', interval: 'monthly',
    paidThrough: '2026-11-01T00:00:00.000Z', graceDays: 7, suspendAfterDays: 30, invoiceLeadDays: 14, autoInvoice: true,
  });
  const texts = [];
  const emails = [];
  const deps = {
    sendEmail: async (m) => (emails.push(m), true),
    sendAdminEmail: async () => true,
    sendSms: async (m) => (texts.push(m), true),
    verifyTransaction: async () => { throw new Error('not found'); },
  };
  await service.runDaily({ now: at('2026-10-25'), base: BASE, deps });
  assert.equal(texts.length, 0, 'no text for an upcoming renewal');
  await service.runDaily({ now: at('2026-11-03'), base: BASE, deps });
  assert.equal(texts.length, 1);
  assert.match(texts[0].message, /Plan: payment of 100\.00 GHS is overdue\. Pay: https:\/\/billing\.test\/pay\//);
  assert.ok(emails.some((m) => m.to === 'yaw@example.com' && /Pay by bank: GCB 123/.test(m.text)));

  const row = await store.getProjectWithClient(project.id);
  const payload = service.licensePayload(row, { subs: await store.listSubscriptionsForProject(project.id), invoices: [], now: at('2026-11-03') });
  assert.equal(payload.publicNotice, 'Back soon.');
});

test('the SMS sender is off until set up, and sends to each valid number through a webhook', async () => {
  assert.equal(await sms.sendSms({ to: '+233241234567', message: 'x' }), false);
  process.env.SMS_PROVIDER = 'webhook';
  process.env.SMS_WEBHOOK_URL = 'https://sms.example.com/send';
  try {
    const calls = [];
    const fetchImpl = async (url, options) => (calls.push({ url, body: JSON.parse(options.body) }), { ok: true });
    assert.equal(await sms.sendSms({ to: '+233241234567, 12, +233201112223', message: 'hello' }, { fetchImpl }), true);
    assert.deepEqual(calls.map((c) => c.body.to), ['+233241234567', '+233201112223']);
  } finally {
    process.env.SMS_PROVIDER = '';
    process.env.SMS_WEBHOOK_URL = '';
  }
});

test('quiet hours hold reminders until the next run, in the business timezone', async () => {
  process.env.QUIET_HOURS = '21-7';
  process.env.BUSINESS_TIMEZONE = 'Africa/Accra';
  try {
    assert.equal(service.inQuietHours(new Date('2026-11-03T22:30:00Z')), true);
    assert.equal(service.inQuietHours(new Date('2026-11-03T06:59:00Z')), true);
    assert.equal(service.inQuietHours(new Date('2026-11-03T07:00:00Z')), false);
    process.env.BUSINESS_TIMEZONE = 'Africa/Nairobi'; // UTC+3
    assert.equal(service.inQuietHours(new Date('2026-11-03T05:00:00Z')), false, '08:00 in Nairobi');
  } finally {
    process.env.QUIET_HOURS = '';
    process.env.BUSINESS_TIMEZONE = '';
  }
});

test('signing in correctly never counts toward the login limit; wrong passwords still do', async () => {
  // Each case has its own address (the app trusts one proxy hop), so nothing here
  // limits the other tests.
  const login = (ip, password) =>
    fetch(`${origin}/admin/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip },
      body: new URLSearchParams({ password }).toString(),
    });

  for (let i = 0; i < 15; i++) {
    const ok = await login('203.0.113.10', 'correct horse battery');
    assert.equal(ok.status, 302, `correct sign-in number ${i + 1} goes through`);
  }

  for (let i = 0; i < 10; i++) assert.equal((await login('203.0.113.11', 'wrong')).status, 200, 'refused, not yet limited');
  assert.equal((await login('203.0.113.11', 'correct horse battery')).status, 429, 'after 10 wrong tries even the right password waits');

  // Sent all at once, guesses are still counted in full: the limit holds under a burst.
  const burst = await Promise.all(Array.from({ length: 25 }, () => login('203.0.113.12', 'wrong')));
  assert.ok(burst.filter((r) => r.status === 429).length >= 15, 'at most about 10 of a burst get a try');
});
