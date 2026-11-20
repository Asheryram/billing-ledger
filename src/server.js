require('dotenv').config();

const path = require('path');
const express = require('express');
// Before any router is built: failures in async routes become error pages, not crashes.
const { errorPage } = require('./asyncErrors');
const cookieSession = require('cookie-session');

const db = require('./db');
const webhookRouter = require('./routes/webhook');
const adminRouter = require('./routes/admin');
const payRouter = require('./routes/pay');
const clientsRouter = require('./routes/clients');
const transactionsRouter = require('./routes/transactions');
const proposeRouter = require('./routes/propose');
const proposalsRouter = require('./routes/proposals');
const portalRouter = require('./routes/portal');
const subscriptionsRouter = require('./routes/subscriptions');
const licenseRouter = require('./routes/license');
const cronRouter = require('./routes/cron');
const reportsRouter = require('./routes/reports');
const { auditAdminChanges } = require('./audit');
const accessRouter = require('./routes/access');
const { enforceRole, checkAdminSession } = require('./middleware/auth');

const REQUIRED_ENV = ['PAYSTACK_SECRET_KEY', 'SESSION_SECRET'];
const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
if (missing.length) {
  console.error(`Missing required environment variable(s): ${missing.join(', ')}`);
  console.error('Copy .env.example to .env and fill these in before starting the server.');
  // Only exit the process when actually run directly (local dev, or a
  // traditional always-on host). On a serverless host, this file is
  // `require()`d instead of run — exiting the process there would crash the
  // whole function; letting requests fail individually is the right way to
  // surface a config error on that kind of platform.
  if (require.main === module) process.exit(1);
}

const app = express();

// Trust exactly one reverse proxy hop (Railway, Render, Vercel, etc. all sit
// in front of the app this way), so req.protocol/req.ip reflect the real
// client instead of the proxy. Using `true` here would trust the whole
// X-Forwarded-* chain, letting a client fake its own IP and dodge the login
// rate limiter.
app.set('trust proxy', 1);

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.use('/static', express.static(path.join(__dirname, '..', 'public')));

// Available in every template without importing anything — money amounts
// are stored in the smallest currency unit (cents/pesewas), and this is the
// one place that turns them into a comma-formatted display string.
app.locals.intervalLabel = (interval) => require('./licensing/time').INTERVAL_LABELS[interval] || interval;
app.locals.currencies = () => db.supportedCurrencies();
app.locals.money = (amountInSmallestUnit) =>
  (amountInSmallestUnit / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// Dates for reading ("1 Dec 2026"), taken from the stored calendar day so no time zone
// can move them. Form inputs keep the ISO day; this is only for display.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
app.locals.fmtDate = (value) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value ? String(value) : '');
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : '—';
};

// Must be registered before the body parsers below — it needs the raw
// request body to verify Paystack's webhook signature.
app.use('/webhook', webhookRouter);

app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// cookie-session stores the whole (tiny: just `{ isAdmin: true }`) session
// in a signed cookie, with no server-side store at all — unlike
// express-session's default MemoryStore, which doesn't survive a serverless
// host routing consecutive requests to different, unrelated instances.
app.use(
  cookieSession({
    name: 'session',
    keys: [process.env.SESSION_SECRET],
    maxAge: 1000 * 60 * 60 * 8,
    httpOnly: true,
    // Stops another site making the admin's browser submit a form here.
    sameSite: 'lax',
    // Always HTTPS in any real deployment (Vercel, Railway, Render all
    // terminate TLS in front of the app); only plain local dev is HTTP.
    secure: process.env.NODE_ENV === 'production',
  })
);

// Runs once per cold start (or once, period, for a long-lived process) —
// awaited per-request below rather than gating app.listen(), since a
// serverless host invokes this exported app directly with no listen() call
// to gate in the first place.
const dbReady = db.init().catch((err) => {
  console.error('Failed to initialize the database:', err.message);
  throw err;
});

app.use(async (req, res, next) => {
  try {
    await dbReady;
    next();
  } catch (err) {
    res.status(500).send('Service temporarily unavailable.');
  }
});

// The bare domain is what gets shared with clients (e.g. dropped in
// WhatsApp), so it has to work for them with zero prior knowledge of the
// app's URLs — it's a landing page with both client entry points, not a
// shortcut into the admin area (that's reached directly at /admin by the one
// person who already knows it exists).
app.get('/', (req, res) => res.render('home-public', { businessName: process.env.BUSINESS_NAME || 'Your Business' }));
// Every change made in the admin area is written to the audit log.
app.use('/admin', auditAdminChanges);
// What the signed-in person's role allows; screens use it to hide what they cannot do.
app.use('/admin', (req, res, next) => {
  res.locals.adminRole = (req.session && req.session.isAdmin && (req.session.role || 'owner')) || null;
  res.locals.adminActor = (req.session && req.session.actor) || 'owner';
  next();
});
app.use('/admin', checkAdminSession);
app.use('/admin', enforceRole);
app.use('/admin', accessRouter);
app.use('/admin/subscriptions', subscriptionsRouter);
app.use('/admin/clients', clientsRouter);
app.use('/admin/transactions', transactionsRouter);
app.use('/admin/proposals', proposalsRouter);
app.use('/admin', reportsRouter);
app.use('/admin', adminRouter);
app.use('/pay', payRouter);
app.use('/propose', proposeRouter);
app.use('/portal', portalRouter);
app.use('/license', licenseRouter);
app.use('/cron', cronRouter);

app.use((req, res) => {
  res.status(404).send('Not found');
});

app.use(errorPage);

// Only start a listening server when this file is run directly — `node
// src/server.js` / `npm start` (local dev, Railway, Render). On Vercel,
// api/index.js requires this module and calls the exported app directly
// per-request instead.
if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  dbReady
    .then(() => app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`)))
    .catch(() => process.exit(1));
}

module.exports = app;
