require('dotenv').config();

const path = require('path');
const express = require('express');
const session = require('express-session');

const db = require('./db');
const webhookRouter = require('./routes/webhook');
const adminRouter = require('./routes/admin');
const payRouter = require('./routes/pay');
const clientsRouter = require('./routes/clients');
const transactionsRouter = require('./routes/transactions');

const REQUIRED_ENV = ['PAYSTACK_SECRET_KEY', 'SESSION_SECRET'];
const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
if (missing.length) {
  console.error(`Missing required environment variable(s): ${missing.join(', ')}`);
  console.error('Copy .env.example to .env and fill these in before starting the server.');
  process.exit(1);
}

const app = express();

// Trust exactly one reverse proxy hop (Railway, Render, Heroku, etc. all sit
// in front of the app this way), so req.protocol/req.ip reflect the real
// client instead of the proxy. Using `true` here would trust the whole
// X-Forwarded-* chain, letting a client fake its own IP and dodge the login
// rate limiter below.
app.set('trust proxy', 1);

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.use('/static', express.static(path.join(__dirname, '..', 'public')));

// Available in every template without importing anything — money amounts
// are stored in the smallest currency unit (cents/pesewas), and this is the
// one place that turns them into a comma-formatted display string.
app.locals.money = (amountInSmallestUnit) =>
  (amountInSmallestUnit / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Must be registered before the body parsers below — it needs the raw
// request body to verify Paystack's webhook signature.
app.use('/webhook', webhookRouter);

app.use(express.urlencoded({ extended: true }));
app.use(express.json());

app.use(
  session({
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    // 'auto' marks the cookie Secure when the request is actually HTTPS
    // (via req.secure, which respects the trust proxy setting above) and
    // leaves it off over plain http so local dev keeps working.
    cookie: { maxAge: 1000 * 60 * 60 * 8, secure: 'auto' },
  })
);

app.get('/', (req, res) => res.redirect('/admin'));
app.use('/admin/clients', clientsRouter);
app.use('/admin/transactions', transactionsRouter);
app.use('/admin', adminRouter);
app.use('/pay', payRouter);

app.use((req, res) => {
  res.status(404).send('Not found');
});

const PORT = process.env.PORT || 3000;

db.init()
  .then(() => {
    app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
  })
  .catch((err) => {
    console.error('Failed to initialize the database:', err.message);
    process.exit(1);
  });
