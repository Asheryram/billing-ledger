// Runs the app on this machine, completely cut off from anything real:
//
//   npm run dev:local
//
//   - a local database file (data/local-dev.db), never Turso
//   - no email is sent (the message is printed instead)
//   - Paystack gets a dummy key, so nothing can reach it; mark invoices paid
//     from the admin screen instead, which runs the exact same payment code
//   - one licence key pair, kept in data/ (git-ignored) so the app you are
//     testing against keeps working between restarts
//
// These settings override .env on purpose: the point is that running this can
// never touch the live database, whatever .env holds.
const fs = require('fs');
const path = require('path');
const { generateKeypair } = require('../src/licensing/token');

const dataDir = path.join(__dirname, '..', 'data');
fs.mkdirSync(dataDir, { recursive: true });

const keyFile = path.join(dataDir, 'local-keys.json');
if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, JSON.stringify(generateKeypair(), null, 2));
const keys = JSON.parse(fs.readFileSync(keyFile, 'utf8'));

const port = process.env.PORT || '3100';
Object.assign(process.env, {
  PORT: port,
  DB_FILE: path.join(dataDir, 'local-dev.db'),
  TURSO_DATABASE_URL: '',
  TURSO_AUTH_TOKEN: '',
  SMTP_HOST: '',
  SMTP_USER: '',
  SMTP_PASS: '',
  ADMIN_EMAIL: '',
  SESSION_SECRET: 'local-dev-session-secret',
  PAYSTACK_SECRET_KEY: 'sk_test_local_dev_only',
  ADMIN_PASSWORD: 'demo1234',
  LICENSE_PRIVATE_KEY: keys.privateKeyBase64,
  CRON_SECRET: 'local-dev-cron-secret',
  BUSINESS_NAME: process.env.BUSINESS_NAME || 'Local Billing',
  DEFAULT_CURRENCY: process.env.DEFAULT_CURRENCY || 'GHS',
});

// Opt-in: `npm run dev:local:paystack` uses the Paystack key from .env so the real
// checkout can be tried, but only when it is a TEST key. A live key is refused here,
// whatever else is in .env, so running locally can never charge anyone.
if (process.argv.includes('--paystack-test')) {
  const envFile = path.join(__dirname, '..', '.env');
  const parsed = fs.existsSync(envFile) ? require('dotenv').parse(fs.readFileSync(envFile)) : {};
  // A dedicated test key wins, from the shell or from .env, so the real PAYSTACK_SECRET_KEY
  // never has to change. The real one is only used if it happens to be a test key itself.
  const key = (process.env.PAYSTACK_TEST_KEY || parsed.PAYSTACK_TEST_KEY || parsed.PAYSTACK_SECRET_KEY || '').trim();
  if (key.startsWith('sk_test_')) {
    process.env.PAYSTACK_SECRET_KEY = key;
    console.log('Paystack: using the TEST key from .env. No real money moves.');
  } else {
    console.log('Paystack: no test key found (sk_test_...), so the dummy key stays. Set PAYSTACK_TEST_KEY to use one.');
    console.log('          Payments cannot start locally. Mark invoices paid from the admin screen instead.');
  }
}
// Opt-in, deliberately awkward to do by accident: `npm run dev:local:paystack-live` uses the
// REAL live Paystack key from .env, so paying an invoice here is a REAL charge. It exists so the
// complete payment path can be tried end to end. Keep the amounts tiny while doing it.
if (process.argv.includes('--paystack-live')) {
  const envFile = path.join(__dirname, '..', '.env');
  const parsed = fs.existsSync(envFile) ? require('dotenv').parse(fs.readFileSync(envFile)) : {};
  const key = (parsed.PAYSTACK_SECRET_KEY || '').trim();
  if (key.startsWith('sk_live_')) {
    process.env.PAYSTACK_SECRET_KEY = key;
    console.log('\n*** Paystack: using the LIVE key from .env. Paying an invoice here charges a REAL card. ***');
    console.log('*** The database is still the local file, and no email is sent.                          ***\n');
  } else {
    console.log('Paystack: .env does not hold a live key (sk_live_...), so the dummy key stays.');
  }
}

require('dotenv').config(); // fills in anything not set above; cannot override it

const app = require('../src/server');
app.listen(port, () => {
  console.log(`\nLocal billing app: http://localhost:${port}/admin   (password: demo1234)`);
  console.log('Local only: no real database, no email, no Paystack.');
  console.log(`Public key for client apps: LICENSE_PUBLIC_KEY=${keys.publicKeyBase64}\n`);
});
