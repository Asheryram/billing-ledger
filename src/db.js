const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@libsql/client');
const { hashPassword } = require('./password');

// With TURSO_DATABASE_URL set, this talks to a real Turso database over the
// network. Without it, it falls back to a local libSQL file — same client,
// same SQL, so local dev needs no external account.
// An explicit DB_FILE always wins over Turso. The app loads .env on startup, which
// holds the real Turso credentials, so a test that sets DB_FILE must be
// guaranteed never to reach the live database whatever else is in the environment.
const useRemote = process.env.TURSO_DATABASE_URL && !process.env.DB_FILE;
const client = useRemote
  ? createClient({
      url: process.env.TURSO_DATABASE_URL,
      authToken: process.env.TURSO_AUTH_TOKEN,
    })
  : createClient({ url: `file:${process.env.DB_FILE || path.join(__dirname, '..', 'data', 'invoices.db')}` });


// Says plainly which database this process is using, once at startup, so it is
// never a guess whether a run touched the live Turso database or a local file.
console.log(
  useRemote
    ? `Database in use: Turso (remote), ${new URL(process.env.TURSO_DATABASE_URL.replace(/^libsql:/, 'https:')).host}`
    : `Database in use: local file, ${process.env.DB_FILE || path.join(__dirname, '..', 'data', 'invoices.db')}`
);

const INVOICE_PREFIX = process.env.INVOICE_PREFIX || 'SAGEINV';

// Bump this whenever migrate() below changes (a new table, column, index or backfill).
// A database already at this version skips migrate() entirely, which matters on a
// serverless host: each cold start used to run every statement below, one network round
// trip each, and took long enough that client apps gave up waiting for their licence.
const SCHEMA_VERSION = '2026-11-18.1';

async function init() {
  // A local file is shared with scripts and the daily job: wait a moment for a lock
  // instead of failing at once. (Turso has no such locks and ignores this.)
  if (!useRemote) {
    try {
      await client.execute('PRAGMA busy_timeout = 5000');
    } catch (err) {
      // Not supported here; carry on.
    }
  }

  // One query in the usual case: already up to date, nothing to do.
  try {
    const current = await client.execute("SELECT value FROM schema_meta WHERE key = 'version'");
    if (current.rows[0] && current.rows[0].value === SCHEMA_VERSION) return;
  } catch (err) {
    // No schema_meta table yet: a new database, or one from before versions existed.
  }

  await migrate();
  await client.execute('CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  await client.execute({
    sql: "INSERT INTO schema_meta (key, value) VALUES ('version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    args: [SCHEMA_VERSION],
  });
}

// Creates and upgrades every table. Safe to run any number of times.
async function migrate() {
  await client.execute(`
    CREATE TABLE IF NOT EXISTS clients (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      note TEXT,
      created_at TEXT NOT NULL
    )
  `);

  await client.execute(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES clients(id),
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      link TEXT,
      created_at TEXT NOT NULL
    )
  `);

  await client.execute(`
    CREATE TABLE IF NOT EXISTS invoices (
      id TEXT PRIMARY KEY,
      invoice_number TEXT NOT NULL UNIQUE,
      client_id TEXT REFERENCES clients(id),
      project_id TEXT REFERENCES projects(id),
      client_name TEXT NOT NULL,
      client_email TEXT NOT NULL,
      description TEXT,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      last_reference TEXT,
      paystack_reference TEXT,
      created_at TEXT NOT NULL,
      paid_at TEXT
    )
  `);

  // What kind of money movement this is (Rent, Salary, Gift, ...).
  await client.execute(`
    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(name, type)
    )
  `);

  // Who's on the other side of it (a person or entity) — independent of
  // category, and independent of which phone number/account they used, so
  // "Q" stays "Q" no matter which of her numbers a transfer came from.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS parties (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      note TEXT,
      created_at TEXT NOT NULL
    )
  `);

  await client.execute(`
    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      category TEXT NOT NULL,
      category_id TEXT REFERENCES categories(id),
      party TEXT,
      party_id TEXT REFERENCES parties(id),
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL,
      description TEXT,
      occurred_at TEXT NOT NULL,
      invoice_id TEXT REFERENCES invoices(id),
      created_at TEXT NOT NULL
    )
  `);

  // Singleton row (id is always 1) holding the admin password hash. Seeded
  // from ADMIN_PASSWORD on first run; after that, ADMIN_PASSWORD in .env has
  // no further effect — changing the password means using "change password"
  // or the emailed reset link, both of which update this row instead.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS admin_credentials (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      password_hash TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);

  // Tokens are stored as a SHA-256 hash, never the raw value, so a database
  // leak alone can't be used to reset the password.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS password_reset_requests (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT
    )
  `);

  // Backs the login rate limit. Stored in the database rather than
  // in-process memory (e.g. express-rate-limit's default store) because on
  // a serverless host like Vercel, each request can land on a completely
  // different instance with no shared memory — an in-memory counter would
  // silently stop limiting anything.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS login_attempts (
      id TEXT PRIMARY KEY,
      ip TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);

  // A prospect's inbound request, before they're a client at all — reviewed
  // and accepted (creates the client_id/project_id below) or declined from
  // the admin side.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS proposals (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      client_id TEXT REFERENCES clients(id),
      project_id TEXT REFERENCES projects(id),
      decision_note TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT
    )
  `);

  // Caps how many proposals one IP can submit per day — the form is public
  // and reachable by anyone with the link.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS proposal_attempts (
      id TEXT PRIMARY KEY,
      ip TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);

  // Magic-link sign-in for clients — same shape as password_reset_requests
  // (hashed, single-use, expiring token) since it's the same underlying
  // pattern, just for a client_id instead of the one admin.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS client_login_tokens (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES clients(id),
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT
    )
  `);

  // Caps how many sign-in links can be requested per email per day, so one
  // client's inbox can't be email-bombed via the public login form.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS client_login_requests (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);

  // One row per client app that has to be paid for. paid_through is when the
  // money runs out; everything else (stage, reminders, what the client app is
  // told) is worked out from it, so there is only one date to keep right.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY,
      app_key TEXT NOT NULL UNIQUE,
      client_id TEXT NOT NULL REFERENCES clients(id),
      project_id TEXT REFERENCES projects(id),
      plan_name TEXT NOT NULL,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL,
      billing_interval TEXT NOT NULL DEFAULT 'monthly',
      paid_through TEXT NOT NULL,
      courtesy_until TEXT,
      grace_days INTEGER NOT NULL DEFAULT 7,
      suspend_after_days INTEGER NOT NULL DEFAULT 30,
      invoice_lead_days INTEGER NOT NULL DEFAULT 14,
      auto_invoice INTEGER NOT NULL DEFAULT 1,
      mode TEXT NOT NULL DEFAULT 'auto',
      note TEXT,
      last_stage TEXT,
      last_seen_at TEXT,
      last_seen_version TEXT,
      last_seen_stage TEXT,
      created_at TEXT NOT NULL
    )
  `);

  // Everything that happens to a subscription, newest last. When a client asks
  // "why was I restricted?" this is the answer.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS subscription_events (
      id TEXT PRIMARY KEY,
      subscription_id TEXT NOT NULL REFERENCES subscriptions(id),
      at TEXT NOT NULL,
      kind TEXT NOT NULL,
      detail TEXT
    )
  `);
  await client.execute(
    'CREATE INDEX IF NOT EXISTS idx_subscription_events_sub ON subscription_events(subscription_id, at)'
  );

  // The UNIQUE key is what makes a reminder go out once per billing period even
  // if the daily job runs twice at the same moment.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS subscription_notices (
      id TEXT PRIMARY KEY,
      subscription_id TEXT NOT NULL REFERENCES subscriptions(id),
      period_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      claimed_at TEXT NOT NULL,
      UNIQUE(subscription_id, period_key, kind)
    )
  `);

  // Best-effort migration for a database created before clients/projects, or
  // categories/parties, existed — CREATE TABLE IF NOT EXISTS above won't add
  // columns to a table that already exists without them.
  for (const stmt of [
    'ALTER TABLE invoices ADD COLUMN client_id TEXT',
    'ALTER TABLE invoices ADD COLUMN project_id TEXT',
    'ALTER TABLE transactions ADD COLUMN category_id TEXT',
    'ALTER TABLE transactions ADD COLUMN party TEXT',
    'ALTER TABLE transactions ADD COLUMN party_id TEXT',
    'ALTER TABLE invoices ADD COLUMN subscription_id TEXT',
    'ALTER TABLE invoices ADD COLUMN period_start TEXT',
    'ALTER TABLE invoices ADD COLUMN period_end TEXT',
    'ALTER TABLE invoices ADD COLUMN due_date TEXT',
    'ALTER TABLE invoices ADD COLUMN applied_through TEXT',
    // A project is an app, and the app asks about ITSELF: its own licence key and check-ins.
    'ALTER TABLE projects ADD COLUMN app_key TEXT',
    'ALTER TABLE projects ADD COLUMN last_seen_at TEXT',
    'ALTER TABLE projects ADD COLUMN last_seen_version TEXT',
    'ALTER TABLE projects ADD COLUMN last_seen_stage TEXT',
    // Money already received against an invoice that is not yet fully paid.
    'ALTER TABLE invoices ADD COLUMN amount_paid INTEGER NOT NULL DEFAULT 0',
    // A one-time item (an invoice with a due date and no subscription) can be allowed to
    // limit its project when it is left unpaid, on the same grace and suspend schedule.
    'ALTER TABLE invoices ADD COLUMN pauses_project INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE invoices ADD COLUMN grace_days INTEGER',
    'ALTER TABLE invoices ADD COLUMN suspend_after_days INTEGER',
    // Set when an invoice was let go without payment: closed, but never counted as income.
    'ALTER TABLE invoices ADD COLUMN waived_reason TEXT',
    // Money given back on a paid invoice, and how many months an invoice covers when it
    // is for several periods at once (null means one period of its subscription).
    'ALTER TABLE invoices ADD COLUMN refunded_amount INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE invoices ADD COLUMN period_months INTEGER',
    // A standing discount on every renewal invoice of a subscription, in percent.
    'ALTER TABLE subscriptions ADD COLUMN discount_percent INTEGER NOT NULL DEFAULT 0',
    // A cancellation: when it ends, and what happens to the app then ('release' stops it
    // counting, 'pause' stops the app).
    'ALTER TABLE subscriptions ADD COLUMN ends_at TEXT',
    'ALTER TABLE subscriptions ADD COLUMN end_effect TEXT',
    // Per project: the timings new items start with, and extra people who get its billing emails.
    'ALTER TABLE projects ADD COLUMN default_grace_days INTEGER',
    'ALTER TABLE projects ADD COLUMN default_suspend_after_days INTEGER',
    'ALTER TABLE projects ADD COLUMN default_invoice_lead_days INTEGER',
    'ALTER TABLE projects ADD COLUMN billing_emails TEXT',
    // Tax added on top of an invoice's price, as it was when the invoice was made.
    'ALTER TABLE invoices ADD COLUMN tax_name TEXT',
    'ALTER TABLE invoices ADD COLUMN tax_percent REAL',
    'ALTER TABLE invoices ADD COLUMN tax_amount INTEGER NOT NULL DEFAULT 0',
    // A one-time invoice the client's app may list with a pay button. Off by default:
    // most one-time items are the developer's own fees and stay out of the app.
    'ALTER TABLE invoices ADD COLUMN show_in_app INTEGER NOT NULL DEFAULT 0',
    // A one-time invoice whose money you pass on to a provider (hosting, a database). Once
    // the client pays, it waits on Running costs until you tick that the provider is paid.
    'ALTER TABLE invoices ADD COLUMN pass_on INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE invoices ADD COLUMN passed_on_at TEXT',
    'ALTER TABLE invoices ADD COLUMN passed_on_note TEXT',
    // What was paid to the provider, so a month's money in and out adds up per project.
    'ALTER TABLE invoices ADD COLUMN passed_on_amount INTEGER',
    // A free trial, and a pause with an end date (time paid for is kept for afterwards).
    'ALTER TABLE subscriptions ADD COLUMN trial_until TEXT',
    'ALTER TABLE subscriptions ADD COLUMN paused_at TEXT',
    'ALTER TABLE subscriptions ADD COLUMN pause_until TEXT',
    // Two-factor sign-in for the owner account (the original single password).
    'ALTER TABLE admin_credentials ADD COLUMN totp_secret TEXT',
    'ALTER TABLE admin_credentials ADD COLUMN totp_last_counter INTEGER',
    // Per project: numbers for text or WhatsApp reminders, a note added to its billing
    // emails, and a short notice its app shows the public while it is paused.
    'ALTER TABLE projects ADD COLUMN sms_numbers TEXT',
    'ALTER TABLE projects ADD COLUMN notice_note TEXT',
    'ALTER TABLE projects ADD COLUMN public_notice TEXT',
    // Running costs: who you pay to keep a subscription's service going, how much, and when
    // they bill you next. The client's payment for it is mostly passed on, not earnings.
    'ALTER TABLE subscriptions ADD COLUMN provider_name TEXT',
    'ALTER TABLE subscriptions ADD COLUMN provider_cost INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE subscriptions ADD COLUMN provider_next_due TEXT',
    'ALTER TABLE subscriptions ADD COLUMN client_pays_provider INTEGER NOT NULL DEFAULT 0',
    // A price change waiting to take effect: the new price, and the first period it applies to.
    'ALTER TABLE subscriptions ADD COLUMN next_amount INTEGER',
    'ALTER TABLE subscriptions ADD COLUMN next_amount_from TEXT',
    // The day of the month a subscription renews on, so a plan that started on the 31st
    // renews on the last day of each month instead of drifting to the 28th for ever.
    'ALTER TABLE subscriptions ADD COLUMN anchor_day INTEGER',
    // Signing out everywhere: bumped when the owner's password changes.
    'ALTER TABLE admin_credentials ADD COLUMN session_version INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE admin_users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 1',
    // A client can be archived: kept for the records, out of the everyday lists.
    'ALTER TABLE clients ADD COLUMN archived INTEGER NOT NULL DEFAULT 0',
  ]) {
    try {
      await client.execute(stmt);
    } catch (err) {
      // Column already exists — fine.
    }
  }

  // An index rather than a column constraint, since SQLite can't ALTER a
  // column to add UNIQUE after the fact — this achieves the same
  // enforcement. If any pre-existing rows already have duplicate emails,
  // this fails silently (logged) rather than blocking startup; magic-link
  // sign-in just won't work correctly for that email until it's fixed.
  try {
    await client.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_email_unique ON clients(email)');
  } catch (err) {
    console.error(
      'Could not enforce unique client emails — you likely have two client records sharing an email.',
      'Client magic-link sign-in will be ambiguous for that email until it is fixed.',
      err.message
    );
  }

  // At most one live renewal invoice per subscription period. A second attempt
  // to create the same period (the job running twice, two admins clicking at
  // once) fails here instead of billing the client twice. A canceled invoice
  // is out of the way, so the period can be invoiced again.
  await client.execute(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_subscription_period
    ON invoices(subscription_id, period_start)
    WHERE subscription_id IS NOT NULL AND status != 'canceled'
  `);

  // One Paystack charge settles at most one invoice. Bundle charges are the exception by
  // design (one reference shared by every invoice in it), and the app's own MANUAL-, PART-,
  // CREDIT- and WAIVED- markers are not Paystack charges, so all of those are left out.
  // Like the client email index, a database that already breaks this rule logs it rather
  // than refusing to start: a billing app that is down helps nobody.
  try {
    await client.execute(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_paystack_reference
      ON invoices(paystack_reference)
      WHERE paystack_reference IS NOT NULL
        AND paystack_reference NOT GLOB 'BUNDLE-*'
        AND paystack_reference NOT GLOB 'MANUAL-*'
        AND paystack_reference NOT GLOB 'PART-*'
        AND paystack_reference NOT GLOB 'CREDIT-*'
        AND paystack_reference NOT GLOB 'WAIVED-*'
    `);
  } catch (err) {
    console.error(
      'Could not enforce one invoice per Paystack reference: two invoices already share one.',
      'Run: SELECT paystack_reference, COUNT(*) FROM invoices GROUP BY 1 HAVING COUNT(*) > 1;',
      err.message
    );
  }

  // Every amount received against an invoice, part payments included: the history behind amount_paid.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS invoice_payments (
      id TEXT PRIMARY KEY,
      invoice_id TEXT NOT NULL REFERENCES invoices(id),
      amount INTEGER NOT NULL,
      via TEXT NOT NULL,
      reference TEXT,
      note TEXT,
      paid_at TEXT NOT NULL
    )
  `);

  // People who can sign in to the admin area besides the owner, each with a role:
  // owner (everything), finance (billing work, not people or settings), viewer (read only).
  await client.execute(`
    CREATE TABLE IF NOT EXISTS admin_users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      totp_secret TEXT,
      totp_last_counter INTEGER,
      disabled INTEGER NOT NULL DEFAULT 0,
      session_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    )
  `);

  // Every change made in the admin area: who, when, from where, and what was sent.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id TEXT PRIMARY KEY,
      at TEXT NOT NULL,
      actor TEXT NOT NULL,
      ip TEXT,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      status INTEGER,
      detail TEXT
    )
  `);

  // Each run of a scheduled job, so a job that stopped running is noticed.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS job_runs (
      id TEXT PRIMARY KEY,
      job TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      ok INTEGER,
      summary TEXT,
      error TEXT
    )
  `);

  // Extra charges (usage, add-ons) waiting to go on a subscription's next renewal invoice.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS subscription_charges (
      id TEXT PRIMARY KEY,
      subscription_id TEXT NOT NULL REFERENCES subscriptions(id),
      description TEXT NOT NULL,
      amount INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      invoice_id TEXT
    )
  `);

  // Emails that could not be sent, kept so they are retried and so a failure is seen.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS email_failures (
      id TEXT PRIMARY KEY,
      to_address TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 1,
      first_failed_at TEXT NOT NULL,
      last_tried_at TEXT NOT NULL,
      sent_at TEXT
    )
  `);

  // Each payment you made to a provider (host, registrar, database) for a subscription.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS provider_payments (
      id TEXT PRIMARY KEY,
      subscription_id TEXT NOT NULL REFERENCES subscriptions(id),
      provider_name TEXT,
      period_due TEXT,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL,
      note TEXT,
      paid_at TEXT NOT NULL
    )
  `);

  // Each client's account credit, as a ledger: positive lines add, negative lines use it.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS credit_entries (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES clients(id),
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL,
      kind TEXT NOT NULL,
      note TEXT,
      invoice_id TEXT,
      created_at TEXT NOT NULL
    )
  `);

  // Reminders for one-time items, each sent once: the same guard subscriptions have.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS invoice_notices (
      id TEXT PRIMARY KEY,
      invoice_id TEXT NOT NULL REFERENCES invoices(id),
      kind TEXT NOT NULL,
      claimed_at TEXT NOT NULL,
      UNIQUE(invoice_id, kind)
    )
  `);

  // Every project is an app with its own licence key: the thing a client app asks about.
  await client.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_app_key ON projects(app_key) WHERE app_key IS NOT NULL');
  // A project that already had a subscription keeps that subscription's key, so an app
  // already pointed at it carries on working. Every other project is given a fresh one.
  await client.execute(`
    UPDATE projects SET
      app_key = (SELECT s.app_key FROM subscriptions s WHERE s.project_id = projects.id ORDER BY s.created_at LIMIT 1),
      last_seen_at = (SELECT s.last_seen_at FROM subscriptions s WHERE s.project_id = projects.id ORDER BY s.created_at LIMIT 1),
      last_seen_version = (SELECT s.last_seen_version FROM subscriptions s WHERE s.project_id = projects.id ORDER BY s.created_at LIMIT 1),
      last_seen_stage = (SELECT s.last_seen_stage FROM subscriptions s WHERE s.project_id = projects.id ORDER BY s.created_at LIMIT 1)
    WHERE app_key IS NULL AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.project_id = projects.id)
  `);
  const unkeyed = await client.execute('SELECT id FROM projects WHERE app_key IS NULL');
  for (const row of unkeyed.rows) {
    await client.execute({ sql: 'UPDATE projects SET app_key = ? WHERE id = ?', args: [newAppKey(), row.id] });
  }

  await client.execute(
    "UPDATE subscriptions SET anchor_day = CAST(strftime('%d', paid_through) AS INTEGER) WHERE anchor_day IS NULL"
  );

  await seedDefaultCategories();
  await seedAdminCredentials();
}

// ADMIN_PASSWORD is honored if set (handy for local dev), but nothing
// requires it — with no env var, a random password is generated so no
// known/default credential ever exists. Either way, this only matters once:
// after the first row is inserted, the real password lives in the database
// and .env has no further effect — use "Forgot password?" to change it.
async function seedAdminCredentials() {
  const result = await client.execute('SELECT COUNT(*) as count FROM admin_credentials');
  if (Number(result.rows[0].count) > 0) return;

  const generated = !process.env.ADMIN_PASSWORD;
  const initialPassword = process.env.ADMIN_PASSWORD || crypto.randomBytes(16).toString('base64url');

  await client.execute({
    // OR IGNORE: two instances starting on an empty database at once must not crash
    // each other. Whichever gets there first sets the password.
    sql: 'INSERT OR IGNORE INTO admin_credentials (id, password_hash, updated_at) VALUES (1, ?, ?)',
    args: [hashPassword(initialPassword), new Date().toISOString()],
  });

  if (generated) {
    console.log('\n=== First-run admin password (ADMIN_PASSWORD was not set) ===');
    console.log(`  ${initialPassword}`);
    console.log('Log in with this once, then set your own via "Forgot password?" on the login page');
    console.log('(or right away, if ADMIN_EMAIL/SMTP are already configured).\n');
  }
}

async function getAdminPasswordHash() {
  const result = await client.execute('SELECT password_hash FROM admin_credentials WHERE id = 1');
  return result.rows[0]?.password_hash || null;
}

async function setAdminPasswordHash(hash) {
  await client.execute({
    sql: `INSERT INTO admin_credentials (id, password_hash, updated_at) VALUES (1, ?, ?)
          ON CONFLICT(id) DO UPDATE SET password_hash = excluded.password_hash, updated_at = excluded.updated_at`,
    args: [hash, new Date().toISOString()],
  });
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

// Global, not per-IP — there's exactly one admin, so the cap applies to
// reset requests overall regardless of where they come from.
async function countTodaysResetRequests() {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const result = await client.execute({
    sql: 'SELECT COUNT(*) as count FROM password_reset_requests WHERE created_at >= ?',
    args: [startOfDay.toISOString()],
  });
  return Number(result.rows[0].count);
}

async function createResetRequest(rawToken, ttlMinutes = 60) {
  const id = generateId();
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + ttlMinutes * 60 * 1000);
  await client.execute({
    sql: 'INSERT INTO password_reset_requests (id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?)',
    args: [id, sha256(rawToken), createdAt.toISOString(), expiresAt.toISOString()],
  });
}

// Unused-and-unexpired lookup happens by hashing the presented token and
// matching it — an attacker who only has the hash (e.g. from a DB dump)
// can't derive a token that would match here.
async function getValidResetRequest(rawToken) {
  const result = await client.execute({
    sql: `SELECT * FROM password_reset_requests
          WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`,
    args: [sha256(rawToken), new Date().toISOString()],
  });
  return result.rows[0];
}

async function markResetRequestUsed(id) {
  await client.execute({
    sql: 'UPDATE password_reset_requests SET used_at = ? WHERE id = ?',
    args: [new Date().toISOString(), id],
  });
}

// Counts the attempts from this IP in the window that were not forgotten after
// succeeding (see forgetLoginAttempt). Also sweeps out anything older than the
// window so the table doesn't grow forever.
async function countRecentLoginAttempts(ip, windowMinutes = 15) {
  const since = new Date(Date.now() - windowMinutes * 60 * 1000).toISOString();
  await client.execute({ sql: 'DELETE FROM login_attempts WHERE created_at < ?', args: [since] });
  const result = await client.execute({
    sql: 'SELECT COUNT(*) as count FROM login_attempts WHERE ip = ? AND created_at >= ?',
    args: [ip, since],
  });
  return Number(result.rows[0].count);
}

// Recorded before the password or code is checked, so a burst of requests sent at
// once is counted in full. Returns the attempt's id for forgetLoginAttempt.
async function recordLoginAttempt(ip) {
  const id = generateId();
  await client.execute({
    sql: 'INSERT INTO login_attempts (id, ip, created_at) VALUES (?, ?, ?)',
    args: [id, ip, new Date().toISOString()],
  });
  return id;
}

// A sign-in step that succeeded is not held against the IP: only failures add up
// toward the limit. Removes that one attempt, never anyone else's.
async function forgetLoginAttempt(id) {
  if (!id) return;
  await client.execute({ sql: 'DELETE FROM login_attempts WHERE id = ?', args: [id] });
}

async function seedDefaultCategories() {
  const result = await client.execute('SELECT COUNT(*) as count FROM categories');
  if (Number(result.rows[0].count) > 0) return;

  const defaults = [
    ['Invoicing', 'income'],
    ['Salary', 'income'],
    ['Other client work', 'income'],
    ['Gift', 'income'],
    ['Rent', 'expense'],
    ['Software & tools', 'expense'],
    ['Transport', 'expense'],
    ['Food', 'expense'],
    ['Utilities', 'expense'],
    ['Taxes', 'expense'],
    ['Misc', 'expense'],
  ];
  for (const [name, type] of defaults) {
    await createCategory({ name, type });
  }
}

function generateId() {
  return crypto.randomBytes(5).toString('hex');
}

// An identifier, not a secret: the licence it unlocks is signed, so knowing a key reveals
// nothing and forges nothing.
function newAppKey() {
  return `app_${crypto.randomBytes(12).toString('hex')}`;
}

// The tax rate in force, from TAX_NAME and TAX_PERCENT (none when unset).
function taxFor(net) {
  const percent = Number(process.env.TAX_PERCENT);
  if (!Number.isFinite(percent) || percent <= 0) return { name: null, percent: null, amount: 0 };
  return { name: (process.env.TAX_NAME || 'Tax').trim(), percent, amount: Math.round((net * percent) / 100) };
}

// The currencies invoices and subscriptions can be in: the default first.
function supportedCurrencies() {
  const fallback = process.env.DEFAULT_CURRENCY || 'GHS';
  // Only currencies Paystack can charge in; anything else could never be paid online.
  const PAYSTACK = ['GHS', 'NGN', 'USD', 'ZAR', 'KES', 'XOF', 'EGP'];
  const listed = String(process.env.SUPPORTED_CURRENCIES || '')
    .split(/[\s,]+/)
    .map((code) => code.trim().toUpperCase())
    .filter((code) => PAYSTACK.includes(code));
  return [...new Set([fallback, ...listed])];
}

async function createInvoice({
  clientId,
  projectId,
  clientName,
  clientEmail,
  description,
  amount,
  currency,
  showInApp,
  passOn,
  subscriptionId,
  periodStart,
  periodEnd,
  dueDate,
  pausesProject = false,
  graceDays = null,
  suspendAfterDays = null,
  periodMonths = null,
  applyTax = true,
}) {
  const createdAt = new Date().toISOString();
  // Tax goes on top of the price, at the rate set when the invoice is made. The invoice's
  // amount is what the client pays, tax included; the tax is kept alongside for the record.
  const tax = applyTax ? taxFor(amount) : { name: null, percent: null, amount: 0 };
  amount += tax.amount;
  let lastError;
  // A collision on the invoice number just means someone else took it a moment
  // ago; look again and take the next one.
  for (let attempt = 0; attempt < 6; attempt++) {
    const id = generateId();
    try {
      await client.execute({
        sql: `INSERT INTO invoices
                (id, invoice_number, client_id, project_id, client_name, client_email, description, amount, currency,
                 status, created_at, subscription_id, period_start, period_end, due_date,
                 pauses_project, grace_days, suspend_after_days, period_months, tax_name, tax_percent, tax_amount, show_in_app, pass_on)
              VALUES (?, ? || printf('%04d', (SELECT COUNT(*) + 1 FROM invoices)), ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          id,
          `${INVOICE_PREFIX}-`,
          clientId || null,
          projectId || null,
          clientName,
          clientEmail,
          description || '',
          amount,
          currency,
          createdAt,
          subscriptionId || null,
          periodStart || null,
          periodEnd || null,
          dueDate || null,
          pausesProject ? 1 : 0,
          graceDays === null || graceDays === undefined ? null : Number(graceDays),
          suspendAfterDays === null || suspendAfterDays === undefined ? null : Number(suspendAfterDays),
          periodMonths === null || periodMonths === undefined ? null : Number(periodMonths),
          tax.name,
          tax.percent,
          tax.amount,
          showInApp ? 1 : 0,
          passOn ? 1 : 0,
        ],
      });
      return getInvoice(id);
    } catch (err) {
      lastError = err;
      // Only the invoice number is worth retrying. The subscription-period
      // guard is the caller's to handle: it means "already invoiced".
      if (/UNIQUE/i.test(err.message) && /invoice_number/i.test(err.message)) continue;
      throw err;
    }
  }
  throw lastError;
}

async function getInvoice(id) {
  const result = await client.execute({ sql: 'SELECT * FROM invoices WHERE id = ?', args: [id] });
  return result.rows[0];
}

const INVOICE_STATUSES = ['pending', 'paid', 'canceled', 'refunded'];

async function listInvoices({ status, q, limit } = {}) {
  const conditions = [];
  const args = [];

  if (status && INVOICE_STATUSES.includes(status)) {
    conditions.push('status = ?');
    args.push(status);
  }
  if (q) {
    conditions.push('(client_name LIKE ? OR client_email LIKE ? OR invoice_number LIKE ? OR description LIKE ?)');
    const like = `%${q}%`;
    args.push(like, like, like, like);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const limitClause = limit ? 'LIMIT ?' : '';
  if (limit) args.push(limit);
  const result = await client.execute({
    sql: `SELECT * FROM invoices ${where} ORDER BY created_at DESC ${limitClause}`,
    args,
  });
  return result.rows;
}

// Independent of any filter above, so the dashboard's totals always reflect
// the whole business rather than whatever's currently filtered into view.
async function getInvoiceStats() {
  const result = await client.execute(`
    SELECT
      COALESCE(SUM(CASE WHEN status IN ('paid', 'refunded') AND waived_reason IS NULL THEN amount - refunded_amount WHEN status = 'pending' THEN amount_paid ELSE 0 END), 0) AS total_paid,
      COALESCE(SUM(CASE WHEN status = 'pending' THEN amount - amount_paid ELSE 0 END), 0) AS total_outstanding,
      COUNT(*) AS total_count
    FROM invoices
  `);
  return result.rows[0];
}

async function listInvoicesByClient(clientId) {
  const result = await client.execute({
    sql: 'SELECT * FROM invoices WHERE client_id = ? ORDER BY created_at DESC',
    args: [clientId],
  });
  return result.rows;
}

async function setLastReference(id, reference) {
  await client.execute({ sql: 'UPDATE invoices SET last_reference = ? WHERE id = ?', args: [reference, id] });
}

// Every invoice a charge was started for: one, or several paid together (see bundle.js).
async function findAllByReference(reference) {
  const result = await client.execute({ sql: 'SELECT * FROM invoices WHERE last_reference = ?', args: [reference] });
  return result.rows;
}

async function findByReference(reference) {
  const result = await client.execute({ sql: 'SELECT * FROM invoices WHERE last_reference = ?', args: [reference] });
  return result.rows[0];
}

// Shared by both payment paths below — logs the income transaction once an
// invoice has actually flipped to paid, whichever way that happened.
async function logInvoiceIncome(id, note) {
  const invoice = await getInvoice(id);
  const category = await createCategory({ name: 'Invoicing', type: 'income' });
  let description = invoice.description
    ? `${invoice.invoice_number} — ${invoice.client_name}: ${invoice.description}`
    : `${invoice.invoice_number} — ${invoice.client_name}`;
  if (note) description += ` (${note})`;

  // Only what is still owed is new income: any part payments were logged when they came in.
  const remaining = invoice.amount - (Number(invoice.amount_paid) || 0);
  if (remaining > 0) {
    await createTransaction({
      categoryId: category.id,
      amount: remaining,
      currency: invoice.currency,
      description,
      occurredAt: invoice.paid_at.slice(0, 10),
      invoiceId: invoice.id,
    });
  }
  await recordInvoicePaymentRow(invoice.id, remaining, invoice.paystack_reference, note || null, invoice.paid_at);
  await client.execute({ sql: 'UPDATE invoices SET amount_paid = amount WHERE id = ?', args: [invoice.id] });
}

function paymentVia(reference) {
  if (!reference || reference.startsWith('MANUAL-')) return 'manual';
  if (reference.startsWith('PART-')) return 'part';
  if (reference.startsWith('CREDIT-')) return 'credit';
  return 'paystack';
}

async function recordInvoicePaymentRow(invoiceId, amount, reference, note, paidAt) {
  if (!(amount > 0)) return;
  const via = paymentVia(reference);
  await client.execute({
    sql: 'INSERT INTO invoice_payments (id, invoice_id, amount, via, reference, note, paid_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    args: [generateId(), invoiceId, amount, via, reference || null, note, new Date(paidAt).toISOString()],
  });
}

// What is still owed on an invoice.
function invoiceBalance(invoice) {
  return Math.max(0, invoice.amount - (Number(invoice.amount_paid) || 0));
}

// Part of an invoice paid (cash, transfer, momo sent directly). The invoice stays open,
// and so does anything it is holding back, until the rest arrives. Refused when it would
// cover the whole balance: that is a full payment and goes through recordPayment instead.
async function addPartPayment(id, amount, note, paidAt = new Date(), reference = null) {
  const when = new Date(paidAt).toISOString();
  // The browser callback and the webhook both report the same Paystack payment: count it once.
  if (reference) {
    const seen = await client.execute({ sql: 'SELECT 1 FROM invoice_payments WHERE reference = ? LIMIT 1', args: [reference] });
    if (seen.rows.length) return false;
  }
  const result = await client.execute({
    sql: `UPDATE invoices SET amount_paid = amount_paid + ?
          WHERE id = ? AND status = 'pending' AND amount_paid + ? < amount`,
    args: [amount, id, amount],
  });
  if (result.rowsAffected === 0) return false;

  const invoice = await getInvoice(id);
  const category = await createCategory({ name: 'Invoicing', type: 'income' });
  await createTransaction({
    categoryId: category.id,
    amount,
    currency: invoice.currency,
    description: `${invoice.invoice_number} — ${invoice.client_name}: part payment${note ? ` (${note})` : ''}`,
    occurredAt: when.slice(0, 10),
    invoiceId: invoice.id,
  });
  await recordInvoicePaymentRow(id, amount, reference || `PART-${Date.now()}`, note || null, when);
  return true;
}

// ---------------------------------------------------------------- client credit
//
// A ledger per client and currency: overpayments and credit notes add to it, invoices
// draw from it. The balance is the sum, so it can always be explained line by line.

async function creditBalance(clientId, currency) {
  const result = await client.execute({
    sql: 'SELECT COALESCE(SUM(amount), 0) AS balance FROM credit_entries WHERE client_id = ? AND currency = ?',
    args: [clientId, currency],
  });
  return Number(result.rows[0].balance);
}

async function addCredit({ clientId, amount, currency, kind, note, invoiceId = null, at = new Date() }) {
  if (!(amount > 0)) throw new Error('Credit must be above zero');
  await client.execute({
    sql: 'INSERT INTO credit_entries (id, client_id, amount, currency, kind, note, invoice_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    args: [generateId(), clientId, amount, currency, kind, note || null, invoiceId, new Date(at).toISOString()],
  });
}

async function listCreditEntries(clientId) {
  const result = await client.execute({
    sql: 'SELECT * FROM credit_entries WHERE client_id = ? ORDER BY created_at DESC',
    args: [clientId],
  });
  return result.rows;
}

// Draws up to `amount` of the client's credit onto an invoice. The draw is written only
// while the balance still covers it, so two invoices drawing at once can never take more
// credit than there is. Returns what was actually used (0 when nothing was).
async function drawCreditOntoInvoice(invoice, amount, at = new Date()) {
  if (!(amount > 0) || !invoice.client_id) return 0;
  const when = new Date(at).toISOString();
  const entryId = generateId();
  // One transaction: the credit is taken and the invoice moved together, or neither. If the
  // invoice did not move (it changed meanwhile), the third statement removes the draw again.
  const [taken, moved] = await client.batch(
    [
      {
        sql: `INSERT INTO credit_entries (id, client_id, amount, currency, kind, note, invoice_id, created_at)
              SELECT ?, ?, ?, ?, 'applied', ?, ?, ?
              WHERE (SELECT COALESCE(SUM(amount), 0) FROM credit_entries WHERE client_id = ? AND currency = ?) >= ?`,
        args: [entryId, invoice.client_id, -amount, invoice.currency, `used on ${invoice.invoice_number}`, invoice.id, when, invoice.client_id, invoice.currency, amount],
      },
      {
        sql: `UPDATE invoices SET amount_paid = amount_paid + ? WHERE id = ? AND status = 'pending' AND amount_paid + ? <= amount
              AND EXISTS (SELECT 1 FROM credit_entries WHERE id = ?)`,
        args: [amount, invoice.id, amount, entryId],
      },
      { sql: 'DELETE FROM credit_entries WHERE id = ? AND changes() = 0', args: [entryId] },
    ],
    'write'
  );
  if (taken.rowsAffected === 0 || moved.rowsAffected === 0) return 0;
  await recordInvoicePaymentRow(invoice.id, amount, `CREDIT-${Date.now()}`, 'from account credit', when);
  return amount;
}

// ---------------------------------------------------------------- refunds

// Money given back on a paid invoice. Never more than was received. A full refund marks
// the invoice refunded; a partial one leaves it paid with the refunded amount on record.
async function addRefund(id, amount, reason, at = new Date()) {
  const result = await client.execute({
    sql: `UPDATE invoices SET refunded_amount = refunded_amount + ?,
                 status = CASE WHEN refunded_amount + ? >= amount THEN 'refunded' ELSE status END
          WHERE id = ? AND status = 'paid' AND waived_reason IS NULL AND refunded_amount + ? <= amount`,
    args: [amount, amount, id, amount],
  });
  if (result.rowsAffected === 0) return false;
  const invoice = await getInvoice(id);
  const category = await createCategory({ name: 'Refunds', type: 'expense' });
  await createTransaction({
    categoryId: category.id,
    amount,
    currency: invoice.currency,
    description: `${invoice.invoice_number} — ${invoice.client_name}: refund (${reason})`,
    occurredAt: new Date(at).toISOString().slice(0, 10),
    invoiceId: invoice.id,
  });
  return true;
}

// Extra money that arrived with a payment, logged as income now and held for the client
// as credit. Using that credit later is never counted as income a second time.
async function logOverpayment(invoice, extra, at = new Date()) {
  const category = await createCategory({ name: 'Invoicing', type: 'income' });
  await createTransaction({
    categoryId: category.id,
    amount: extra,
    currency: invoice.currency,
    description: `${invoice.invoice_number} — ${invoice.client_name}: overpayment held as credit`,
    occurredAt: new Date(at).toISOString().slice(0, 10),
    invoiceId: invoice.id,
  });
  await addCredit({ clientId: invoice.client_id, amount: extra, currency: invoice.currency, kind: 'overpayment', note: `extra paid on ${invoice.invoice_number}`, invoiceId: invoice.id, at });
  // It really arrived: it counts as money collected in the reports.
  await client.execute({
    sql: 'INSERT INTO invoice_payments (id, invoice_id, amount, via, reference, note, paid_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    args: [generateId(), invoice.id, extra, 'overpayment', null, 'kept as account credit', new Date(at).toISOString()],
  });
}

// The payment processor's fee on a payment: an expense, so earnings are net of it.
async function logPaymentFee(invoice, fee, at = new Date()) {
  if (!(fee > 0)) return;
  const category = await createCategory({ name: 'Payment fees', type: 'expense' });
  await createTransaction({
    categoryId: category.id,
    amount: fee,
    currency: invoice.currency,
    description: `Paystack fee on ${invoice.invoice_number}`,
    occurredAt: new Date(at).toISOString().slice(0, 10),
    invoiceId: invoice.id,
  });
}

// The online payment fee a client paid on top of an invoice (see paymentFee.js). Kept
// apart from the invoice's own income so the price you set and the fee stay visible.
async function logPaymentFeeCollected(invoice, fee, at = new Date()) {
  if (!(fee > 0)) return;
  const category = await createCategory({ name: 'Online payment fees collected', type: 'income' });
  await createTransaction({
    categoryId: category.id,
    amount: fee,
    currency: invoice.currency,
    description: `Online payment fee on ${invoice.invoice_number}`,
    occurredAt: new Date(at).toISOString().slice(0, 10),
    invoiceId: invoice.id,
  });
}

// A paid invoice whose bookkeeping was interrupted (the status flipped, then the process
// stopped before the income was logged): amount_paid is only set to the full amount last.
async function listPaidUnbooked() {
  const result = await client.execute(
    "SELECT id FROM invoices WHERE status = 'paid' AND waived_reason IS NULL AND amount_paid < amount"
  );
  return result.rows;
}

async function bookPaidInvoice(id) {
  const invoice = await getInvoice(id);
  if (!invoice || invoice.status !== 'paid' || invoice.waived_reason || Number(invoice.amount_paid) >= Number(invoice.amount)) return false;
  await logInvoiceIncome(id, 'recorded late');
  return true;
}

// ---------------------------------------------------------------- email failures

async function recordEmailFailure({ to, subject, text, error }) {
  const now = new Date().toISOString();
  await client.execute({
    sql: 'INSERT INTO email_failures (id, to_address, subject, body, error, attempts, first_failed_at, last_tried_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    args: [generateId(), to, subject, text, error || null, now, now],
  });
}

async function listUnsentEmails(limit = 50) {
  const result = await client.execute({ sql: 'SELECT * FROM email_failures WHERE sent_at IS NULL ORDER BY first_failed_at LIMIT ?', args: [limit] });
  return result.rows;
}

async function markEmailRetry(id, { sent, error }) {
  await client.execute({
    sql: 'UPDATE email_failures SET attempts = attempts + 1, last_tried_at = ?, sent_at = ?, error = COALESCE(?, error) WHERE id = ?',
    args: [new Date().toISOString(), sent ? new Date().toISOString() : null, error || null, id],
  });
}

// ---------------------------------------------------------------- sessions and clients

async function getSessionVersion(userId) {
  if (userId) {
    const r = await client.execute({ sql: 'SELECT session_version, disabled, role FROM admin_users WHERE id = ?', args: [userId] });
    return r.rows[0] || null;
  }
  const r = await client.execute('SELECT session_version FROM admin_credentials WHERE id = 1');
  return r.rows[0] ? { session_version: r.rows[0].session_version, disabled: 0, role: 'owner' } : null;
}

async function bumpSessionVersion(userId) {
  if (userId) await client.execute({ sql: 'UPDATE admin_users SET session_version = session_version + 1 WHERE id = ?', args: [userId] });
  else await client.execute('UPDATE admin_credentials SET session_version = session_version + 1 WHERE id = 1');
}

async function setClientArchived(id, archived) {
  await client.execute({ sql: 'UPDATE clients SET archived = ? WHERE id = ?', args: [archived ? 1 : 0, id] });
}

// Let an invoice go without payment, with a reason. It closes like a paid one (so a
// subscription it belongs to moves on), but it is never counted as income.
async function waiveInvoice(id, reason, at = new Date()) {
  const result = await client.execute({
    sql: `UPDATE invoices SET status = 'paid', paystack_reference = ?, paid_at = ?, waived_reason = ?
          WHERE id = ? AND status = 'pending'`,
    args: [`WAIVED-${Date.now()}`, new Date(at).toISOString(), reason, id],
  });
  return result.rowsAffected > 0;
}

async function listInvoicePayments(invoiceId) {
  const result = await client.execute({
    sql: 'SELECT * FROM invoice_payments WHERE invoice_id = ? ORDER BY paid_at, rowid',
    args: [invoiceId],
  });
  return result.rows;
}

// One-time items still waiting: open invoices that are not renewals and have a due date.
async function listOpenOneTimeInvoices() {
  const result = await client.execute(
    "SELECT * FROM invoices WHERE status = 'pending' AND subscription_id IS NULL AND due_date IS NOT NULL ORDER BY due_date"
  );
  return result.rows;
}

async function claimInvoiceNotice(invoiceId, kind, at = new Date()) {
  const result = await client.execute({
    sql: 'INSERT OR IGNORE INTO invoice_notices (id, invoice_id, kind, claimed_at) VALUES (?, ?, ?, ?)',
    args: [generateId(), invoiceId, kind, new Date(at).toISOString()],
  });
  return result.rowsAffected > 0;
}

async function releaseInvoiceNotice(invoiceId, kind) {
  await client.execute({ sql: 'DELETE FROM invoice_notices WHERE invoice_id = ? AND kind = ?', args: [invoiceId, kind] });
}

async function markPaid(id, reference, paidAt = new Date()) {
  const result = await client.execute({
    sql: `UPDATE invoices SET status = 'paid', paystack_reference = ?, paid_at = ?
          WHERE id = ? AND status IN ('pending', 'canceled')`,
    args: [reference, new Date(paidAt).toISOString(), id],
  });
  const justPaid = result.rowsAffected > 0;

  // Both the browser callback and the webhook call markPaid for the same
  // payment; the status guard above means only whichever one actually flips
  // the row also logs the income, so this never double-counts.
  if (justPaid) await logInvoiceIncome(id);

  return justPaid;
}

// For payment that happened outside Paystack entirely — cash, bank
// transfer, mobile money sent directly rather than through checkout. Same
// status guard as markPaid, so if a Paystack payment somehow also lands on
// this invoice later, it's a no-op rather than double-counted income.
async function markPaidManually(id, note, paidAt = new Date()) {
  const reference = `MANUAL-${Date.now()}`;
  const result = await client.execute({
    sql: `UPDATE invoices SET status = 'paid', paystack_reference = ?, paid_at = ?
          WHERE id = ? AND status IN ('pending', 'canceled')`,
    args: [reference, new Date(paidAt).toISOString(), id],
  });
  const justPaid = result.rowsAffected > 0;

  if (justPaid) await logInvoiceIncome(id, note ? `paid manually — ${note}` : 'paid manually');

  return justPaid;
}

// Only an invoice with nothing paid on it: money already received must be waived, refunded
// or kept as credit on purpose, never silently dropped.
async function cancelInvoice(id) {
  const result = await client.execute({
    sql: `UPDATE invoices SET status = 'canceled' WHERE id = ? AND status = 'pending' AND amount_paid = 0`,
    args: [id],
  });
  return result.rowsAffected > 0;
}

// Only while pending — once paid or canceled, the invoice is a record of
// what actually happened (or was sent to the client), not a draft.
// Whether the client's app lists this one-time invoice. Renewals always show, so this
// only ever touches a one-time invoice that is still open.
async function setInvoiceShowInApp(id, show) {
  await client.execute({
    sql: `UPDATE invoices SET show_in_app = ? WHERE id = ? AND status = 'pending' AND subscription_id IS NULL`,
    args: [show ? 1 : 0, id],
  });
}

// Whether you pass this one-time invoice's money on to a provider. Changeable until the
// provider has been paid.
async function setInvoicePassOn(id, passOn) {
  await client.execute({
    sql: 'UPDATE invoices SET pass_on = ? WHERE id = ? AND subscription_id IS NULL AND passed_on_at IS NULL',
    args: [passOn ? 1 : 0, id],
  });
}

// Paid by the client, and waiting for you to pay the provider.
async function listPassOnWaiting() {
  const result = await client.execute(
    "SELECT * FROM invoices WHERE pass_on = 1 AND passed_on_at IS NULL AND status = 'paid' ORDER BY paid_at"
  );
  return result.rows;
}

// You paid the provider. Booked as a Running costs expense when an amount is given.
async function markPassedOn(id, { amount, note, paidAt = new Date() } = {}) {
  const invoice = await getInvoice(id);
  if (!invoice) return false;
  const when = new Date(paidAt).toISOString();
  const done = await client.execute({
    sql: "UPDATE invoices SET passed_on_at = ?, passed_on_note = ?, passed_on_amount = ? WHERE id = ? AND pass_on = 1 AND passed_on_at IS NULL AND status = 'paid'",
    args: [when, note || null, amount > 0 ? amount : null, id],
  });
  if (done.rowsAffected === 0) return false;
  if (amount > 0) {
    const category = await createCategory({ name: 'Running costs', type: 'expense' });
    await createTransaction({
      categoryId: category.id,
      amount,
      currency: invoice.currency,
      description: `Provider for ${invoice.client_name} / ${invoice.description || invoice.invoice_number}${note ? ` (${note})` : ''}`,
      occurredAt: when.slice(0, 10),
    });
  }
  return true;
}

// Money in and out for each project over one month: what its client paid (real
// money only; account credit was counted when it first came in), what was paid to its
// providers, by subscription or ticked off on a one-time invoice.
async function projectMoneyForMonth(fromIso, toIso) {
  const result = await client.execute({
    sql: `SELECT p.id, p.name, c.id AS client_id, c.name AS client_name,
            (SELECT COALESCE(SUM(ip.amount), 0) FROM invoice_payments ip JOIN invoices i ON i.id = ip.invoice_id
               WHERE i.project_id = p.id AND ip.via != 'credit' AND ip.paid_at >= ? AND ip.paid_at < ?) AS paid_in,
            (SELECT COALESCE(SUM(pp.amount), 0) FROM provider_payments pp JOIN subscriptions s ON s.id = pp.subscription_id
               WHERE s.project_id = p.id AND pp.paid_at >= ? AND pp.paid_at < ?) AS to_providers,
            (SELECT COALESCE(SUM(i.passed_on_amount), 0) FROM invoices i
               WHERE i.project_id = p.id AND i.passed_on_at >= ? AND i.passed_on_at < ?) AS passed_on,
            (SELECT COUNT(*) FROM invoices i
               WHERE i.project_id = p.id AND i.pass_on = 1 AND i.status = 'paid' AND i.passed_on_at IS NULL) AS waiting
          FROM projects p JOIN clients c ON c.id = p.client_id
          ORDER BY c.name, p.name`,
    args: [fromIso, toIso, fromIso, toIso, fromIso, toIso],
  });
  return result.rows
    .map((row) => {
      const paidIn = Number(row.paid_in) || 0;
      const paidOut = (Number(row.to_providers) || 0) + (Number(row.passed_on) || 0);
      return { ...row, paidIn, paidOut, kept: paidIn - paidOut, waiting: Number(row.waiting) || 0 };
    })
    .filter((row) => row.paidIn > 0 || row.paidOut > 0 || row.waiting > 0);
}

// Moves a one-time invoice's due date. A renewal's date comes from its subscription, so
// this only ever touches a one-time invoice that is still open and already has a date.
async function setInvoiceDueDate(id, dueDate) {
  await client.execute({
    sql: `UPDATE invoices SET due_date = ? WHERE id = ? AND status = 'pending' AND subscription_id IS NULL AND due_date IS NOT NULL`,
    args: [dueDate, id],
  });
}

async function updateInvoice(id, { description, amount }) {
  // The amount entered is what the client pays; on a taxed invoice the tax part is
  // worked out again from it, so the record and the pay page stay right.
  const current = await getInvoice(id);
  const percent = current ? Number(current.tax_percent) || 0 : 0;
  if (percent > 0) {
    const tax = Math.round((amount * percent) / (100 + percent));
    await client.execute({
      sql: `UPDATE invoices SET description = ?, amount = ?, tax_amount = ? WHERE id = ? AND status = 'pending' AND ? > amount_paid`,
      args: [(description || '').trim(), amount, tax, id, amount],
    });
    return;
  }
  await client.execute({
    // Never below what has already been paid against it.
    sql: `UPDATE invoices SET description = ?, amount = ? WHERE id = ? AND status = 'pending' AND ? > amount_paid`,
    args: [(description || '').trim(), amount, id, amount],
  });
}

async function createClientRecord({ name, email, note }) {
  const trimmedName = (name || '').trim();
  const trimmedEmail = (email || '').trim();
  if (!trimmedName || !trimmedEmail) throw new Error('Client name and email are required');

  const id = generateId();
  const createdAt = new Date().toISOString();
  try {
    await client.execute({
      sql: 'INSERT INTO clients (id, name, email, note, created_at) VALUES (?, ?, ?, ?, ?)',
      args: [id, trimmedName, trimmedEmail, (note || '').trim(), createdAt],
    });
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) throw new Error('A client with that email already exists');
    throw err;
  }
  return getClient(id);
}

// Used for magic-link sign-in and for reusing an existing client when a
// proposal is accepted — email is the unique identifier for a client, not
// their name.
async function getClientByEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  const result = await client.execute({ sql: 'SELECT * FROM clients WHERE LOWER(email) = ?', args: [clean] });
  if (result.rows[0]) return result.rows[0];
  // One of a project's extra billing contacts: they sign in to the client they work for.
  if (!clean) return undefined;
  const contacts = await client.execute({
    sql: "SELECT c.* FROM projects p JOIN clients c ON c.id = p.client_id WHERE (', ' || LOWER(p.billing_emails) || ',') LIKE ?",
    args: [`%, ${clean},%`],
  });
  return contacts.rows[0];
}

async function getClient(id) {
  const result = await client.execute({ sql: 'SELECT * FROM clients WHERE id = ?', args: [id] });
  return result.rows[0];
}

// Cascades the name/email onto that client's invoices too, since they're
// stored as a point-in-time snapshot — otherwise fixing a typo here would
// leave every existing invoice still showing the typo.
async function updateClient(id, { name, email, note }) {
  const trimmedName = (name || '').trim();
  const trimmedEmail = (email || '').trim();
  if (!trimmedName || !trimmedEmail) throw new Error('Client name and email are required');

  try {
    await client.execute({
      sql: 'UPDATE clients SET name = ?, email = ?, note = ? WHERE id = ?',
      args: [trimmedName, trimmedEmail, (note || '').trim(), id],
    });
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) throw new Error('A client with that email already exists');
    throw err;
  }
  // Only what is still open: a paid invoice is a record of who it was issued to.
  await client.execute({
    sql: "UPDATE invoices SET client_name = ?, client_email = ? WHERE client_id = ? AND status = 'pending'",
    args: [trimmedName, trimmedEmail, id],
  });
}

// Includes per-client totals so the client list can show "how much have they
// paid me" without a separate round trip per row.
async function listClients() {
  const result = await client.execute(`
    SELECT c.*,
      (SELECT COUNT(*) FROM projects p WHERE p.client_id = c.id) AS project_count,
      (SELECT COALESCE(SUM(CASE WHEN i.status IN ('paid', 'refunded') AND i.waived_reason IS NULL THEN i.amount - i.refunded_amount
                                WHEN i.status = 'pending' THEN i.amount_paid ELSE 0 END), 0)
         FROM invoices i WHERE i.client_id = c.id AND i.currency = '${process.env.DEFAULT_CURRENCY || 'GHS'}') AS total_paid,
      (SELECT COALESCE(SUM(i.amount - i.amount_paid), 0) FROM invoices i
         WHERE i.client_id = c.id AND i.status = 'pending' AND i.currency = '${process.env.DEFAULT_CURRENCY || 'GHS'}') AS total_outstanding
    FROM clients c
    ORDER BY c.created_at DESC
  `);
  return result.rows;
}

async function createProject({ clientId, name, status, link }) {
  const trimmedName = (name || '').trim();
  if (!trimmedName) throw new Error('Project name is required');

  const id = generateId();
  const createdAt = new Date().toISOString();
  await client.execute({
    sql: 'INSERT INTO projects (id, client_id, name, status, link, created_at, app_key) VALUES (?, ?, ?, ?, ?, ?, ?)',
    args: [id, clientId, trimmedName, status || 'active', (link || '').trim(), createdAt, newAppKey()],
  });
  return getProject(id);
}

async function getProject(id) {
  const result = await client.execute({ sql: 'SELECT * FROM projects WHERE id = ?', args: [id] });
  return result.rows[0];
}

async function listProjectsByClient(clientId) {
  const result = await client.execute({
    sql: 'SELECT * FROM projects WHERE client_id = ? ORDER BY created_at DESC',
    args: [clientId],
  });
  return result.rows;
}

// For the invoice-creation dropdown: every project, labeled with its client.
async function listAllProjects() {
  const result = await client.execute(`
    SELECT p.*, c.name AS client_name
    FROM projects p
    JOIN clients c ON c.id = p.client_id
    ORDER BY c.name, p.created_at DESC
  `);
  return result.rows;
}

async function updateProject(id, { name, status, link }) {
  const trimmedName = (name || '').trim();
  if (!trimmedName) throw new Error('Project name is required');

  await client.execute({
    sql: 'UPDATE projects SET name = ?, status = ?, link = ? WHERE id = ?',
    args: [trimmedName, status, (link || '').trim(), id],
  });
}

// The billing settings of a project: the timings its new items start with (null means the
// app-wide default) and the extra addresses its billing emails go to.
// A project changing hands (a client sold or transferred their app). Its subscriptions and
// everything still unpaid go with it; paid invoices stay as the record of who paid them,
// and the old client's account credit stays theirs.
async function moveProject(projectId, toClientId) {
  const target = await getClient(toClientId);
  if (!target) throw new Error('Unknown client');
  await client.batch(
    [
      { sql: 'UPDATE projects SET client_id = ? WHERE id = ?', args: [target.id, projectId] },
      { sql: 'UPDATE subscriptions SET client_id = ? WHERE project_id = ?', args: [target.id, projectId] },
      {
        sql: "UPDATE invoices SET client_id = ?, client_name = ?, client_email = ? WHERE project_id = ? AND status = 'pending'",
        args: [target.id, target.name, target.email, projectId],
      },
    ],
    'write'
  );
  return target;
}

async function addSubscriptionCharge(subscriptionId, description, amount) {
  const id = generateId();
  await client.execute({
    sql: 'INSERT INTO subscription_charges (id, subscription_id, description, amount, created_at) VALUES (?, ?, ?, ?, ?)',
    args: [id, subscriptionId, description, amount, new Date().toISOString()],
  });
  return id;
}

async function listUnbilledCharges(subscriptionId) {
  const result = await client.execute({
    sql: 'SELECT * FROM subscription_charges WHERE subscription_id = ? AND invoice_id IS NULL ORDER BY created_at',
    args: [subscriptionId],
  });
  return result.rows;
}

async function markChargesBilled(ids, invoiceId) {
  for (const id of ids) {
    await client.execute({ sql: 'UPDATE subscription_charges SET invoice_id = ? WHERE id = ? AND invoice_id IS NULL', args: [invoiceId, id] });
  }
}

async function removeUnbilledCharge(id) {
  await client.execute({ sql: 'DELETE FROM subscription_charges WHERE id = ? AND invoice_id IS NULL', args: [id] });
}

// The owner's two-factor settings (the owner signs in with the original single password).
async function getOwnerSecurity() {
  const result = await client.execute('SELECT totp_secret, totp_last_counter FROM admin_credentials WHERE id = 1');
  return result.rows[0] || { totp_secret: null, totp_last_counter: null };
}

async function setOwnerTotp(secret) {
  await client.execute({ sql: 'UPDATE admin_credentials SET totp_secret = ?, totp_last_counter = NULL WHERE id = 1', args: [secret] });
}

async function setOwnerTotpCounter(counter) {
  await client.execute({ sql: 'UPDATE admin_credentials SET totp_last_counter = ? WHERE id = 1', args: [counter] });
}

const ADMIN_ROLES = ['owner', 'finance', 'viewer'];

async function createAdminUser({ email, name, role, passwordHash }) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail)) throw new Error('Enter a valid email address.');
  if (!ADMIN_ROLES.includes(role)) throw new Error('Choose a role.');
  const id = generateId();
  try {
    await client.execute({
      sql: 'INSERT INTO admin_users (id, email, name, role, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      args: [id, cleanEmail, String(name || '').trim() || cleanEmail, role, passwordHash, new Date().toISOString()],
    });
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) throw new Error('Someone already signs in with that email.');
    throw err;
  }
  return getAdminUser(id);
}

async function getAdminUser(id) {
  const result = await client.execute({ sql: 'SELECT * FROM admin_users WHERE id = ?', args: [id] });
  return result.rows[0];
}

async function getAdminUserByEmail(email) {
  const result = await client.execute({ sql: 'SELECT * FROM admin_users WHERE email = ?', args: [String(email || '').trim().toLowerCase()] });
  return result.rows[0];
}

async function listAdminUsers() {
  const result = await client.execute('SELECT * FROM admin_users ORDER BY created_at');
  return result.rows;
}

async function updateAdminUser(id, { role, disabled }) {
  if (role !== undefined && !ADMIN_ROLES.includes(role)) throw new Error('Choose a role.');
  if (role !== undefined) await client.execute({ sql: 'UPDATE admin_users SET role = ? WHERE id = ?', args: [role, id] });
  if (disabled !== undefined) await client.execute({ sql: 'UPDATE admin_users SET disabled = ? WHERE id = ?', args: [disabled ? 1 : 0, id] });
}

async function setAdminUserPassword(id, passwordHash) {
  await client.execute({ sql: 'UPDATE admin_users SET password_hash = ? WHERE id = ?', args: [passwordHash, id] });
}

async function setAdminUserTotp(id, secret) {
  await client.execute({ sql: 'UPDATE admin_users SET totp_secret = ?, totp_last_counter = NULL WHERE id = ?', args: [secret, id] });
}

async function setAdminUserTotpCounter(id, counter) {
  await client.execute({ sql: 'UPDATE admin_users SET totp_last_counter = ? WHERE id = ?', args: [counter, id] });
}

// How a project talks to its client: text or WhatsApp numbers, a note on its billing emails,
// and what its app shows the public while paused.
async function updateProjectMessages(id, { smsNumbers, noticeNote, publicNotice }) {
  const clean = (value, max) => (String(value || '').trim().slice(0, max) || null);
  await client.execute({
    sql: 'UPDATE projects SET sms_numbers = ?, notice_note = ?, public_notice = ? WHERE id = ?',
    args: [clean(smsNumbers, 300), clean(noticeNote, 500), clean(publicNotice, 300), id],
  });
}

// What it costs you to keep a subscription's service running.
async function setProviderCost(subscriptionId, { providerName, providerCost, providerNextDue, clientPaysProvider }) {
  await client.execute({
    sql: 'UPDATE subscriptions SET provider_name = ?, provider_cost = ?, provider_next_due = ?, client_pays_provider = ? WHERE id = ?',
    args: [
      String(providerName || '').trim().slice(0, 100) || null,
      Math.max(0, Number(providerCost) || 0),
      providerNextDue || null,
      clientPaysProvider ? 1 : 0,
      subscriptionId,
    ],
  });
}

// Records paying a provider for one billing period, as an expense, and moves the next due
// date on. Only while the due date is still the one being paid, so a double click pays once.
async function recordProviderPayment(sub, { amount, note, paidAt = new Date(), nextDue }) {
  const moved = await client.execute({
    sql: 'UPDATE subscriptions SET provider_next_due = ? WHERE id = ? AND provider_next_due IS ?',
    args: [nextDue, sub.id, sub.provider_next_due || null],
  });
  if (moved.rowsAffected === 0) return false;
  const when = new Date(paidAt).toISOString();
  await client.execute({
    sql: 'INSERT INTO provider_payments (id, subscription_id, provider_name, period_due, amount, currency, note, paid_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    args: [generateId(), sub.id, sub.provider_name || null, sub.provider_next_due || null, amount, sub.currency, note || null, when],
  });
  const category = await createCategory({ name: 'Running costs', type: 'expense' });
  await createTransaction({
    categoryId: category.id,
    amount,
    currency: sub.currency,
    description: `${sub.provider_name || 'Provider'} for ${sub.client_name} / ${sub.plan_name}${note ? ` (${note})` : ''}`,
    occurredAt: when.slice(0, 10),
  });
  return true;
}

// The most recent amount actually paid to the provider for one subscription, or null.
// What you really paid last time (the exchange rate may have moved it) beats the saved cost.
async function lastProviderPayment(subscriptionId) {
  const result = await client.execute({
    sql: 'SELECT amount, currency, paid_at FROM provider_payments WHERE subscription_id = ? ORDER BY paid_at DESC LIMIT 1',
    args: [subscriptionId],
  });
  return result.rows[0] || null;
}

async function listProviderPayments(limit = 100) {
  const result = await client.execute({
    sql: `SELECT pp.*, s.plan_name, c.name AS client_name FROM provider_payments pp
          JOIN subscriptions s ON s.id = pp.subscription_id JOIN clients c ON c.id = s.client_id
          ORDER BY pp.paid_at DESC LIMIT ?`,
    args: [limit],
  });
  return result.rows;
}

// Changes the price on a renewal invoice already issued but not yet paid at all, keeping
// its discount, extra charges and tax right. Returns false when anything has been paid on it.
async function repriceUnpaidInvoice(invoiceId, delta) {
  const invoice = await getInvoice(invoiceId);
  if (!invoice || invoice.status !== 'pending' || Number(invoice.amount_paid) > 0) return false;
  const percent = Number(invoice.tax_percent) || 0;
  const taxDelta = percent > 0 ? Math.round((delta * percent) / 100) : 0;
  const result = await client.execute({
    sql: "UPDATE invoices SET amount = amount + ?, tax_amount = tax_amount + ? WHERE id = ? AND status = 'pending' AND amount_paid = 0 AND amount + ? > 0",
    args: [delta + taxDelta, taxDelta, invoiceId, delta + taxDelta],
  });
  return result.rowsAffected > 0;
}

async function updateProjectBilling(id, { graceDays, suspendAfterDays, invoiceLeadDays, billingEmails }) {
  const n = (value) => (value === null || value === undefined || value === '' ? null : Number(value));
  const emails = String(billingEmails || '')
    .split(/[\s,;]+/)
    .map((email) => email.trim())
    .filter((email) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email));
  await client.execute({
    sql: `UPDATE projects SET default_grace_days = ?, default_suspend_after_days = ?, default_invoice_lead_days = ?, billing_emails = ?
          WHERE id = ?`,
    args: [n(graceDays), n(suspendAfterDays), n(invoiceLeadDays), emails.join(', ') || null, id],
  });
}

// ---------------------------------------------------------------- audit and job health

async function addAudit({ actor, ip, method, path, status, detail }) {
  await client.execute({
    sql: 'INSERT INTO audit_log (id, at, actor, ip, method, path, status, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    args: [generateId(), new Date().toISOString(), actor, ip || null, method, path, status || null, detail || null],
  });
}

async function listAudit(limit = 200) {
  const result = await client.execute({ sql: 'SELECT * FROM audit_log ORDER BY at DESC LIMIT ?', args: [limit] });
  return result.rows;
}

async function startJobRun(job) {
  const id = generateId();
  await client.execute({ sql: 'INSERT INTO job_runs (id, job, started_at) VALUES (?, ?, ?)', args: [id, job, new Date().toISOString()] });
  return id;
}

async function finishJobRun(id, { ok, summary, error }) {
  await client.execute({
    sql: 'UPDATE job_runs SET finished_at = ?, ok = ?, summary = ?, error = ? WHERE id = ?',
    args: [new Date().toISOString(), ok ? 1 : 0, summary ? JSON.stringify(summary).slice(0, 20000) : null, error || null, id],
  });
}

async function lastJobRuns(job, limit = 10) {
  const result = await client.execute({ sql: 'SELECT * FROM job_runs WHERE job = ? ORDER BY started_at DESC LIMIT ?', args: [job, limit] });
  return result.rows;
}

// name+type is idempotent (get-or-create): re-adding "Rent"/expense, even
// as "rent" or " Rent ", resolves to the existing row instead of creating a
// near-duplicate — checked case-insensitively before inserting, since the
// UNIQUE constraint itself is case-sensitive and wouldn't catch that alone.
async function createCategory({ name, type }) {
  if (!['income', 'expense'].includes(type)) throw new Error('Invalid category type');
  const trimmedName = (name || '').trim();
  if (!trimmedName) throw new Error('Category name is required');

  const existing = await getCategoryByName(trimmedName, type);
  if (existing) return existing;

  const id = generateId();
  const createdAt = new Date().toISOString();
  try {
    await client.execute({
      sql: 'INSERT INTO categories (id, name, type, created_at) VALUES (?, ?, ?, ?)',
      args: [id, trimmedName, type, createdAt],
    });
  } catch (err) {
    if (!/UNIQUE/i.test(err.message)) throw err;
  }
  return getCategoryByName(trimmedName, type);
}

async function getCategory(id) {
  const result = await client.execute({ sql: 'SELECT * FROM categories WHERE id = ?', args: [id] });
  return result.rows[0];
}

async function getCategoryByName(name, type) {
  const result = await client.execute({
    sql: 'SELECT * FROM categories WHERE LOWER(name) = LOWER(?) AND type = ?',
    args: [name, type],
  });
  return result.rows[0];
}

// Renaming, not retyping: a category's type is load-bearing (it's what
// makes a transaction income vs expense), so changing it after the fact
// would silently misclassify every transaction already tagged with it.
async function updateCategory(id, name) {
  const trimmedName = (name || '').trim();
  if (!trimmedName) throw new Error('Category name is required');

  await client.execute({ sql: 'UPDATE categories SET name = ? WHERE id = ?', args: [trimmedName, id] });
  await client.execute({
    sql: 'UPDATE transactions SET category = ? WHERE category_id = ?',
    args: [trimmedName, id],
  });
}

// Includes how many transactions use each category, so the "manage
// categories" list can tell you which ones are safe to delete.
async function listCategories({ type } = {}) {
  const conditions = [];
  const args = [];
  if (type && ['income', 'expense'].includes(type)) {
    conditions.push('c.type = ?');
    args.push(type);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await client.execute({
    sql: `
      SELECT c.*, COUNT(t.id) AS usage_count
      FROM categories c
      LEFT JOIN transactions t ON t.category_id = c.id
      ${where}
      GROUP BY c.id
      ORDER BY c.type, c.name
    `,
    args,
  });
  return result.rows;
}

// Guarded by NOT EXISTS rather than checked-then-deleted in application
// code, so it can't race with a transaction being added between the check
// and the delete.
async function deleteCategory(id) {
  await client.execute({
    sql: 'DELETE FROM categories WHERE id = ? AND NOT EXISTS (SELECT 1 FROM transactions WHERE category_id = ?)',
    args: [id, id],
  });
}

async function getCategoryBreakdown() {
  const result = await client.execute(`
    SELECT c.id, c.name, c.type, COALESCE(SUM(t.amount), 0) AS total, COUNT(t.id) AS count
    FROM categories c
    LEFT JOIN transactions t ON t.category_id = c.id
    GROUP BY c.id
    HAVING COUNT(t.id) > 0
    ORDER BY c.type, total DESC
  `);
  return result.rows;
}

// Name is globally unique — same get-or-create idea as categories, checked
// case-insensitively before inserting, so "Q", "q", and " Q " all resolve
// to the one record rather than fragmenting into near-duplicates.
async function createParty({ name, note }) {
  const trimmedName = (name || '').trim();
  if (!trimmedName) throw new Error('Party name is required');

  const existing = await getPartyByName(trimmedName);
  if (existing) return existing;

  const id = generateId();
  const createdAt = new Date().toISOString();
  try {
    await client.execute({
      sql: 'INSERT INTO parties (id, name, note, created_at) VALUES (?, ?, ?, ?)',
      args: [id, trimmedName, (note || '').trim(), createdAt],
    });
  } catch (err) {
    if (!/UNIQUE/i.test(err.message)) throw err;
  }
  return getPartyByName(trimmedName);
}

async function getParty(id) {
  const result = await client.execute({ sql: 'SELECT * FROM parties WHERE id = ?', args: [id] });
  return result.rows[0];
}

async function getPartyByName(name) {
  const result = await client.execute({ sql: 'SELECT * FROM parties WHERE LOWER(name) = LOWER(?)', args: [name] });
  return result.rows[0];
}

async function updateParty(id, { name, note }) {
  const trimmedName = (name || '').trim();
  if (!trimmedName) throw new Error('Party name is required');

  await client.execute({
    sql: 'UPDATE parties SET name = ?, note = ? WHERE id = ?',
    args: [trimmedName, (note || '').trim(), id],
  });
  await client.execute({ sql: 'UPDATE transactions SET party = ? WHERE party_id = ?', args: [trimmedName, id] });
}

async function listParties() {
  const result = await client.execute(`
    SELECT p.*, COUNT(t.id) AS usage_count
    FROM parties p
    LEFT JOIN transactions t ON t.party_id = p.id
    GROUP BY p.id
    ORDER BY p.name
  `);
  return result.rows;
}

async function deleteParty(id) {
  await client.execute({
    sql: 'DELETE FROM parties WHERE id = ? AND NOT EXISTS (SELECT 1 FROM transactions WHERE party_id = ?)',
    args: [id, id],
  });
}

// Per party, how much has moved each way — "how much has Q sent me in
// total" regardless of which of her numbers it came from each time.
async function getPartyBreakdown() {
  const result = await client.execute(`
    SELECT p.id, p.name,
      COALESCE(SUM(CASE WHEN t.type = 'income' THEN t.amount ELSE 0 END), 0) AS total_income,
      COALESCE(SUM(CASE WHEN t.type = 'expense' THEN t.amount ELSE 0 END), 0) AS total_expense,
      COUNT(t.id) AS count
    FROM parties p
    LEFT JOIN transactions t ON t.party_id = p.id
    GROUP BY p.id
    HAVING COUNT(t.id) > 0
    ORDER BY (total_income + total_expense) DESC
  `);
  return result.rows;
}

async function createTransaction({ categoryId, partyId, amount, currency, description, occurredAt, invoiceId }) {
  const category = await getCategory(categoryId);
  if (!category) throw new Error('Unknown category');
  const party = partyId ? await getParty(partyId) : null;

  const id = generateId();
  const createdAt = new Date().toISOString();
  await client.execute({
    sql: `INSERT INTO transactions
            (id, type, category, category_id, party, party_id, amount, currency, description, occurred_at, invoice_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      id,
      category.type,
      category.name,
      category.id,
      party ? party.name : null,
      party ? party.id : null,
      amount,
      currency,
      description || '',
      occurredAt,
      invoiceId || null,
      createdAt,
    ],
  });
  return getTransaction(id);
}

async function getTransaction(id) {
  const result = await client.execute({ sql: 'SELECT * FROM transactions WHERE id = ?', args: [id] });
  return result.rows[0];
}

// Same invoice_id IS NULL guard as deleteTransaction: an invoice-derived
// entry is a record of a real payment, not a manual entry to correct.
async function updateTransaction(id, { categoryId, partyId, amount, description, occurredAt }) {
  const category = await getCategory(categoryId);
  if (!category) throw new Error('Unknown category');
  const party = partyId ? await getParty(partyId) : null;

  await client.execute({
    sql: `UPDATE transactions
          SET type = ?, category = ?, category_id = ?, party = ?, party_id = ?, amount = ?, description = ?, occurred_at = ?
          WHERE id = ? AND invoice_id IS NULL`,
    args: [
      category.type,
      category.name,
      category.id,
      party ? party.name : null,
      party ? party.id : null,
      amount,
      description || '',
      occurredAt,
      id,
    ],
  });
}

async function listTransactions({ type, q, categoryId, partyId, limit } = {}) {
  const conditions = [];
  const args = [];

  if (type && ['income', 'expense'].includes(type)) {
    conditions.push('type = ?');
    args.push(type);
  }
  if (categoryId) {
    conditions.push('category_id = ?');
    args.push(categoryId);
  }
  if (partyId) {
    conditions.push('party_id = ?');
    args.push(partyId);
  }
  if (q) {
    conditions.push('(category LIKE ? OR party LIKE ? OR description LIKE ?)');
    const like = `%${q}%`;
    args.push(like, like, like);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const limitClause = limit ? 'LIMIT ?' : '';
  if (limit) args.push(limit);
  const result = await client.execute({
    sql: `SELECT * FROM transactions ${where} ORDER BY occurred_at DESC, created_at DESC ${limitClause}`,
    args,
  });
  return result.rows;
}

async function getTransactionStats() {
  const result = await client.execute(`
    SELECT
      COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS total_income,
      COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS total_expense
    FROM transactions
  `);
  const row = result.rows[0];
  return {
    total_income: row.total_income,
    total_expense: row.total_expense,
    net: row.total_income - row.total_expense,
  };
}

// Real daily net (income minus expense) for the last N days, zero-filled for
// days with no activity — used for a sparkline. Never interpolated or
// invented: a flat run of zeros just means nothing happened those days.
async function getDailyNetTrend(days = 14) {
  const since = new Date();
  since.setDate(since.getDate() - (days - 1));
  const sinceStr = since.toISOString().slice(0, 10);

  const result = await client.execute({
    sql: `
      SELECT occurred_at AS day,
        SUM(CASE WHEN type = 'income' THEN amount ELSE -amount END) AS net
      FROM transactions
      WHERE occurred_at >= ?
      GROUP BY occurred_at
    `,
    args: [sinceStr],
  });
  const byDay = new Map(result.rows.map((r) => [r.day, Number(r.net)]));

  const points = [];
  for (let i = 0; i < days; i += 1) {
    const d = new Date(since);
    d.setDate(d.getDate() + i);
    const key = d.toISOString().slice(0, 10);
    points.push({ date: key, net: byDay.get(key) || 0 });
  }
  return points;
}

// Deliberately can't delete an invoice-derived entry (invoice_id set) — it
// isn't a manual mistake to undo, it's a record of a real payment, and the
// invoice it came from stays "paid" regardless.
async function deleteTransaction(id) {
  await client.execute({ sql: 'DELETE FROM transactions WHERE id = ? AND invoice_id IS NULL', args: [id] });
}

// --- Proposals (public "work with me" intake) ---

async function createProposal({ name, email, description }) {
  const trimmedName = (name || '').trim();
  const trimmedEmail = (email || '').trim();
  const trimmedDescription = (description || '').trim();
  if (!trimmedName || !trimmedEmail || !trimmedDescription) {
    throw new Error('Name, email, and description are required');
  }

  const id = generateId();
  const createdAt = new Date().toISOString();
  await client.execute({
    sql: `INSERT INTO proposals (id, name, email, description, status, created_at)
          VALUES (?, ?, ?, ?, 'pending', ?)`,
    args: [id, trimmedName, trimmedEmail, trimmedDescription, createdAt],
  });
  return getProposal(id);
}

async function getProposal(id) {
  const result = await client.execute({ sql: 'SELECT * FROM proposals WHERE id = ?', args: [id] });
  return result.rows[0];
}

async function listProposals({ status } = {}) {
  const conditions = [];
  const args = [];
  if (status && ['pending', 'accepted', 'declined'].includes(status)) {
    conditions.push('status = ?');
    args.push(status);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await client.execute({
    sql: `SELECT * FROM proposals ${where} ORDER BY created_at DESC`,
    args,
  });
  return result.rows;
}

// Reuses an existing client by email if one already exists, rather than
// creating a second client record for someone already known.
async function acceptProposal(id, { projectName, projectLink }) {
  const proposal = await getProposal(id);
  if (!proposal || proposal.status !== 'pending') return null;

  const trimmedProjectName = (projectName || '').trim();
  if (!trimmedProjectName) throw new Error('Project name is required');

  let clientRecord = await getClientByEmail(proposal.email);
  if (!clientRecord) {
    clientRecord = await createClientRecord({ name: proposal.name, email: proposal.email, note: '' });
  }

  const project = await createProject({ clientId: clientRecord.id, name: trimmedProjectName, link: projectLink });

  await client.execute({
    sql: `UPDATE proposals SET status = 'accepted', client_id = ?, project_id = ?, decided_at = ? WHERE id = ?`,
    args: [clientRecord.id, project.id, new Date().toISOString(), id],
  });

  return { client: clientRecord, project };
}

async function declineProposal(id, note) {
  await client.execute({
    sql: `UPDATE proposals SET status = 'declined', decision_note = ?, decided_at = ?
          WHERE id = ? AND status = 'pending'`,
    args: [(note || '').trim(), new Date().toISOString(), id],
  });
}

async function countTodaysProposalAttempts(ip) {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const result = await client.execute({
    sql: 'SELECT COUNT(*) as count FROM proposal_attempts WHERE ip = ? AND created_at >= ?',
    args: [ip, startOfDay.toISOString()],
  });
  return Number(result.rows[0].count);
}

async function recordProposalAttempt(ip) {
  await client.execute({
    sql: 'INSERT INTO proposal_attempts (id, ip, created_at) VALUES (?, ?, ?)',
    args: [generateId(), ip, new Date().toISOString()],
  });
}

// --- Client magic-link sign-in ---

async function createClientLoginToken(clientId, rawToken, ttlMinutes = 60) {
  const id = generateId();
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + ttlMinutes * 60 * 1000);
  await client.execute({
    sql: 'INSERT INTO client_login_tokens (id, client_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    args: [id, clientId, sha256(rawToken), createdAt.toISOString(), expiresAt.toISOString()],
  });
}

async function getValidClientLoginToken(rawToken) {
  const result = await client.execute({
    sql: `SELECT * FROM client_login_tokens
          WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`,
    args: [sha256(rawToken), new Date().toISOString()],
  });
  return result.rows[0];
}

async function markClientLoginTokenUsed(id) {
  await client.execute({
    sql: 'UPDATE client_login_tokens SET used_at = ? WHERE id = ?',
    args: [new Date().toISOString(), id],
  });
}

async function countTodaysClientLoginRequests(email) {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const result = await client.execute({
    sql: 'SELECT COUNT(*) as count FROM client_login_requests WHERE email = ? AND created_at >= ?',
    args: [email, startOfDay.toISOString()],
  });
  return Number(result.rows[0].count);
}

async function recordClientLoginRequest(email) {
  await client.execute({
    sql: 'INSERT INTO client_login_requests (id, email, created_at) VALUES (?, ?, ?)',
    args: [generateId(), email, new Date().toISOString()],
  });
}

module.exports = {
  raw: client,
  generateId,
  newAppKey,
  init,
  createInvoice,
  getInvoice,
  listInvoices,
  listInvoicesByClient,
  getInvoiceStats,
  setLastReference,
  findByReference,
  findAllByReference,
  markPaid,
  markPaidManually,
  updateProjectBilling,
  logPaymentFee,
  logPaymentFeeCollected,
  listPaidUnbooked,
  bookPaidInvoice,
  recordEmailFailure,
  listUnsentEmails,
  markEmailRetry,
  getSessionVersion,
  bumpSessionVersion,
  setClientArchived,
  repriceUnpaidInvoice,
  setProviderCost,
  recordProviderPayment,
  lastProviderPayment,
  listProviderPayments,
  updateProjectMessages,
  getOwnerSecurity,
  setOwnerTotp,
  setOwnerTotpCounter,
  ADMIN_ROLES,
  createAdminUser,
  getAdminUser,
  getAdminUserByEmail,
  listAdminUsers,
  updateAdminUser,
  setAdminUserPassword,
  setAdminUserTotp,
  setAdminUserTotpCounter,
  moveProject,
  taxFor,
  supportedCurrencies,
  addSubscriptionCharge,
  listUnbilledCharges,
  markChargesBilled,
  removeUnbilledCharge,
  addAudit,
  listAudit,
  startJobRun,
  finishJobRun,
  lastJobRuns,
  invoiceBalance,
  addPartPayment,
  creditBalance,
  addCredit,
  listCreditEntries,
  drawCreditOntoInvoice,
  addRefund,
  logOverpayment,
  waiveInvoice,
  listInvoicePayments,
  listOpenOneTimeInvoices,
  claimInvoiceNotice,
  releaseInvoiceNotice,
  cancelInvoice,
  updateInvoice,
  setInvoiceShowInApp,
  setInvoicePassOn,
  listPassOnWaiting,
  markPassedOn,
  projectMoneyForMonth,
  setInvoiceDueDate,
  createClientRecord,
  getClient,
  listClients,
  updateClient,
  createProject,
  getProject,
  listProjectsByClient,
  listAllProjects,
  updateProject,
  createTransaction,
  listTransactions,
  getTransactionStats,
  getDailyNetTrend,
  deleteTransaction,
  updateTransaction,
  createCategory,
  listCategories,
  deleteCategory,
  updateCategory,
  getCategoryBreakdown,
  createParty,
  listParties,
  deleteParty,
  updateParty,
  getPartyBreakdown,
  getAdminPasswordHash,
  setAdminPasswordHash,
  countTodaysResetRequests,
  createResetRequest,
  getValidResetRequest,
  markResetRequestUsed,
  countRecentLoginAttempts,
  recordLoginAttempt,
  forgetLoginAttempt,
  createProposal,
  getProposal,
  listProposals,
  acceptProposal,
  declineProposal,
  countTodaysProposalAttempts,
  recordProposalAttempt,
  getClientByEmail,
  createClientLoginToken,
  getValidClientLoginToken,
  markClientLoginTokenUsed,
  countTodaysClientLoginRequests,
  recordClientLoginRequest,
};
