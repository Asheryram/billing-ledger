const test = require('node:test');
const assert = require('node:assert/strict');

const { addMonths, addInterval, addDays, parseDateInput, daysBetween } = require('../src/licensing/time');
const { computeStage, currentNotice, computeNewPaidThrough, aggregateProject, buildProjectLicensePayload } = require('../src/licensing/stage');
const { generateKeypair, loadPrivateKey, signToken, verifyToken, publicKeyBase64 } = require('../src/licensing/token');

const iso = (value) => new Date(value).toISOString();
const sub = (overrides = {}) => ({
  id: 's1',
  app_key: 'app123',
  plan_name: 'Data Hub',
  amount: 50000,
  currency: 'GHS',
  billing_interval: 'monthly',
  paid_through: '2026-11-20T00:00:00.000Z',
  courtesy_until: null,
  grace_days: 7,
  suspend_after_days: 30,
  mode: 'auto',
  ...overrides,
});

test('addMonths keeps the day, and clamps to the end of a shorter month', () => {
  assert.equal(iso(addMonths('2026-01-15T00:00:00Z', 1)), '2026-02-15T00:00:00.000Z');
  assert.equal(iso(addMonths('2026-01-31T00:00:00Z', 1)), '2026-02-28T00:00:00.000Z');
  assert.equal(iso(addMonths('2028-01-31T00:00:00Z', 1)), '2028-02-29T00:00:00.000Z', 'leap year');
  assert.equal(iso(addMonths('2026-12-10T00:00:00Z', 1)), '2027-01-10T00:00:00.000Z', 'year rollover');
  assert.equal(iso(addInterval('2026-03-31T00:00:00Z', 'yearly')), '2027-03-31T00:00:00.000Z');
  assert.throws(() => addInterval('2026-01-01T00:00:00Z', 'weekly'));
});

test('parseDateInput accepts only a plain date', () => {
  assert.equal(iso(parseDateInput('2026-11-20')), '2026-11-20T00:00:00.000Z');
  assert.equal(parseDateInput('20/11/2026'), null);
  assert.equal(parseDateInput(''), null);
  assert.equal(parseDateInput(undefined), null);
});

test('stage follows the schedule, with each boundary on the later side', () => {
  const s = sub();
  const at = (value) => computeStage(s, value).stage;
  assert.equal(at('2026-11-19T23:59:59Z'), 'active');
  assert.equal(at('2026-11-20T00:00:00Z'), 'grace', 'the moment it is due, grace starts');
  assert.equal(at('2026-11-26T23:59:59Z'), 'grace');
  assert.equal(at('2026-11-27T00:00:00Z'), 'restricted', 'grace is 7 whole days');
  assert.equal(at('2026-12-19T23:59:59Z'), 'restricted');
  assert.equal(at('2026-12-20T00:00:00Z'), 'suspended', 'suspended 30 days after the due date');
});

test('suspension can never arrive before grace has ended', () => {
  const info = computeStage(sub({ grace_days: 10, suspend_after_days: 3 }), '2026-11-25T00:00:00Z');
  assert.equal(info.stage, 'grace');
  assert.equal(info.suspendsAt, info.graceEndsAt);
});

test('exempt and paused subscriptions are never restricted', () => {
  for (const mode of ['exempt', 'paused']) {
    const info = computeStage(sub({ mode }), '2030-01-01T00:00:00Z');
    assert.equal(info.stage, 'active');
    assert.equal(info.exempt, true);
  }
  assert.equal(computeStage(sub({ mode: 'canceled' }), '2030-01-01T00:00:00Z').stage, 'suspended');
});

test('courtesy days push the due date out, and only ever later', () => {
  const extended = sub({ courtesy_until: '2026-11-30T00:00:00.000Z' });
  assert.equal(computeStage(extended, '2026-11-25T00:00:00Z').stage, 'active');
  assert.equal(computeStage(extended, '2026-11-30T00:00:00Z').stage, 'grace');
  const earlier = sub({ courtesy_until: '2026-11-01T00:00:00.000Z' });
  assert.equal(computeStage(earlier, '2026-11-25T00:00:00Z').stage, 'grace', 'a stale courtesy date changes nothing');
});

test('exactly one reminder applies at any moment, and none when it is far off', () => {
  const s = sub();
  const notice = (value) => currentNotice(s, computeStage(s, value), value);
  assert.equal(notice('2026-10-01T00:00:00Z'), null, 'more than 14 days out');
  assert.equal(notice('2026-11-06T00:00:00Z'), 'upcoming_14');
  assert.equal(notice('2026-11-12T00:00:00Z'), 'upcoming_14', '8 days out: still the 14 day one');
  assert.equal(notice('2026-11-13T00:00:00Z'), 'upcoming_7');
  assert.equal(notice('2026-11-17T00:00:00Z'), 'upcoming_3');
  assert.equal(notice('2026-11-19T12:00:00Z'), 'upcoming_1');
  assert.equal(notice('2026-11-21T00:00:00Z'), 'overdue');
  assert.equal(notice('2026-11-26T12:00:00Z'), 'grace_final');
  assert.equal(notice('2026-12-01T00:00:00Z'), 'restricted');
  assert.equal(notice('2027-01-05T00:00:00Z'), 'suspended');
  assert.equal(currentNotice(sub({ mode: 'exempt' }), computeStage(sub({ mode: 'exempt' }), '2030-01-01'), '2030-01-01'), null);
});

test('paying on time or within grace continues the period; no days are lost or gained', () => {
  const dueAt = '2026-11-20T00:00:00.000Z';
  const base = { dueAt, invoicePeriodEnd: '2026-12-20T00:00:00.000Z', interval: 'monthly', graceDays: 7 };
  assert.equal(iso(computeNewPaidThrough({ ...base, paidAt: '2026-11-10T00:00:00Z' })), '2026-12-20T00:00:00.000Z', 'early');
  assert.equal(iso(computeNewPaidThrough({ ...base, paidAt: '2026-11-26T00:00:00Z' })), '2026-12-20T00:00:00.000Z', 'in grace');
});

test('paying after grace restarts the period from the payment day', () => {
  const result = computeNewPaidThrough({
    dueAt: '2026-11-20T00:00:00.000Z',
    invoicePeriodEnd: '2026-12-20T00:00:00.000Z',
    paidAt: '2027-01-15T00:00:00Z',
    interval: 'monthly',
    graceDays: 7,
  });
  assert.equal(iso(result), '2027-02-15T00:00:00.000Z');
});

test('applying the same payment twice gives the same answer', () => {
  const args = {
    dueAt: '2026-11-20T00:00:00.000Z',
    invoicePeriodEnd: '2026-12-20T00:00:00.000Z',
    paidAt: '2026-12-30T00:00:00Z',
    interval: 'monthly',
    graceDays: 7,
  };
  assert.equal(iso(computeNewPaidThrough(args)), iso(computeNewPaidThrough(args)));
});

test('a licence token verifies with the public key and with nothing else', () => {
  const { privateKeyBase64, publicKeyBase64: publicKey } = generateKeypair();
  const privateKey = loadPrivateKey({ LICENSE_PRIVATE_KEY: privateKeyBase64 });
  assert.equal(publicKeyBase64(privateKey), publicKey);

  const aggregate = aggregateProject([sub()], '2026-11-25T00:00:00Z');
  const payload = buildProjectLicensePayload({ name: 'Shop app', app_key: 'app123' }, aggregate, {
    clientName: 'Acme',
    now: '2026-11-25T00:00:00Z',
    base: 'https://x',
    invoices: [{ id: 'inv1', invoice_number: 'INV-1', amount: 50000, currency: 'GHS', subscription_id: 's1', due_date: '2026-11-20T00:00:00.000Z' }],
  });
  const token = signToken(payload, privateKey);

  assert.deepEqual(verifyToken(token, publicKey), payload);
  assert.equal(payload.stage, 'grace');
  assert.match(payload.message, /Everything keeps working until 2026-11-27/);
  assert.equal(payload.project, 'Shop app');
  assert.equal(payload.invoices[0].number, 'INV-1');
  assert.equal(payload.invoices[0].payUrl, 'https://x/pay/inv1');
  assert.equal(payload.invoices[0].subscription, 'Data Hub');
  assert.equal(payload.payUrl, 'https://x/pay/inv1');

  // Changing one character of the payload breaks the signature.
  const [body, signature] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...payload, stage: 'active' })).toString('base64url');
  assert.equal(verifyToken(`${forged}.${signature}`, publicKey), null);
  assert.equal(verifyToken(`${body}.AAAA`, publicKey), null);
  assert.equal(verifyToken('garbage', publicKey), null);

  // Someone else's key cannot sign for us.
  const other = generateKeypair();
  assert.equal(verifyToken(token, other.publicKeyBase64), null);
});

test('daysBetween and addDays agree', () => {
  assert.equal(daysBetween('2026-11-20T00:00:00Z', addDays('2026-11-20T00:00:00Z', 7)), 7);
});

test('a project stands at the worst of its subscriptions', () => {
  const app = sub({ id: 'a', plan_name: 'App', paid_through: '2027-03-20T00:00:00.000Z' });
  const hosting = sub({ id: 'h', plan_name: 'Hosting', paid_through: '2026-11-20T00:00:00.000Z' });
  const aggregate = aggregateProject([app, hosting], '2026-12-05T00:00:00Z');
  assert.equal(aggregate.stage, 'restricted', 'hosting is 15 days late, and that is enough');
  assert.equal(aggregate.worst.sub.id, 'h');
  assert.deepEqual(aggregate.overdue.map((item) => item.sub.plan_name), ['Hosting']);
});

test('two overdue subscriptions are both named, and the one furthest behind sets the dates', () => {
  const late = sub({ id: 'x', plan_name: 'Maintenance', paid_through: '2026-11-25T00:00:00.000Z' });
  const later = sub({ id: 'y', plan_name: 'Hosting', paid_through: '2026-11-20T00:00:00.000Z' });
  const aggregate = aggregateProject([late, later], '2026-11-26T00:00:00Z');
  assert.equal(aggregate.stage, 'grace');
  assert.equal(aggregate.worst.sub.id, 'y', 'earliest due date among equals');
  const payload = buildProjectLicensePayload({ name: 'P', app_key: 'app123' }, aggregate, { clientName: 'C', now: '2026-11-26T00:00:00Z' });
  assert.match(payload.message, /Overdue: Maintenance, Hosting|Overdue: Hosting, Maintenance/);
});

test('free subscriptions do not count, and a project with nothing to pay is never limited', () => {
  const exempt = aggregateProject([sub({ mode: 'exempt', paid_through: '2020-01-01T00:00:00.000Z' })], '2030-01-01T00:00:00Z');
  assert.equal(exempt.exempt, true);
  assert.equal(exempt.stage, 'active');

  const none = aggregateProject([], '2030-01-01T00:00:00Z');
  assert.equal(none.exempt, true);
  const payload = buildProjectLicensePayload({ name: 'P', app_key: 'app123' }, none, { clientName: 'C', now: '2030-01-01T00:00:00Z' });
  assert.equal(payload.stage, 'active');
  assert.equal(payload.exempt, true);
  assert.deepEqual(payload.invoices, []);

  // An exempt one beside a late one: only the late one matters.
  const mixed = aggregateProject([sub({ id: 'f', mode: 'exempt' }), sub({ id: 'l', paid_through: '2026-11-01T00:00:00.000Z' })], '2026-11-20T00:00:00Z');
  assert.equal(mixed.stage, 'restricted');
});
