const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../db');
const { requireClient } = require('../middleware/auth');
const { baseUrl } = require('../baseUrl');
const { sendEmail } = require('../mailer');

function businessName() {
  return process.env.BUSINESS_NAME || 'Your Business';
}

const LOGIN_LINK_LIMIT_PER_DAY = 5;

router.get('/login', (req, res) => {
  res.render('portal-login', { businessName: businessName(), error: null, sent: false });
});

const loginLimit = require('../rateLimit').rateLimit({ windowMs: 60 * 60 * 1000, max: 20, key: (req) => req.ip, message: 'Too many sign-in requests from here. Try again later.' });

router.post('/login', loginLimit, async (req, res) => {
  const email = (req.body.email || '').trim();
  if (!email) {
    return res.render('portal-login', { businessName: businessName(), error: 'Enter your email.', sent: false });
  }

  const count = await db.countTodaysClientLoginRequests(email.toLowerCase());
  if (count >= LOGIN_LINK_LIMIT_PER_DAY) {
    return res
      .status(429)
      .render('portal-login', { businessName: businessName(), error: 'Too many requests today. Please try again tomorrow.', sent: false });
  }
  await db.recordClientLoginRequest(email.toLowerCase());

  // Same response whether or not the email matches a client, so this can't
  // be used to probe which emails are (or aren't) clients.
  const clientRecord = await db.getClientByEmail(email);
  if (clientRecord) {
    const rawToken = crypto.randomBytes(32).toString('hex');
    await db.createClientLoginToken(clientRecord.id, rawToken);
    const loginUrl = `${baseUrl(req)}/portal/verify?token=${rawToken}`;

    await sendEmail({
      to: email,
      subject: `Sign in to ${businessName()}`,
      text: `Click to sign in (valid for 1 hour):\n${loginUrl}\n\nIf you didn't request this, you can ignore it.`,
    });
  }

  res.render('portal-login', { businessName: businessName(), error: null, sent: true });
});

// Email security scanners open links before the person does. Opening the link only shows a
// button; the sign-in happens when the person presses it, so the scanner never uses it up.
router.get('/verify', async (req, res) => {
  const { token } = req.query;
  const request = token ? await db.getValidClientLoginToken(token) : null;
  if (!request) {
    return res.status(400).render('portal-login', {
      businessName: businessName(),
      error: 'That sign-in link is invalid or has expired. Request a new one below.',
      sent: false,
    });
  }
  res.set('Cache-Control', 'no-store');
  res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in</title><link rel="stylesheet" href="/static/style.css"></head>
<body><div class="container narrow"><div class="card center"><p class="brand-mark">${businessName().replace(/[<>&"]/g, '')}</p><h1>Sign in</h1>
<form method="POST" action="/portal/verify"><input type="hidden" name="token" value="${String(token).replace(/[^a-f0-9]/gi, '')}"><button type="submit" style="width:100%">Continue to your account</button></form></div></div></body></html>`);
});

router.post('/verify', async (req, res) => {
  const { token } = req.body;
  const request = token ? await db.getValidClientLoginToken(token) : null;

  if (!request) {
    return res.status(400).render('portal-login', {
      businessName: businessName(),
      error: 'That sign-in link is invalid or has expired. Request a new one below.',
      sent: false,
    });
  }

  await db.markClientLoginTokenUsed(request.id);
  req.session = { clientId: request.client_id };
  res.redirect('/portal');
});

router.post('/logout', (req, res) => {
  req.session = null;
  res.redirect('/portal/login');
});

const subscriptionStore = require('../subscriptionStore');
const { describe: describeSubscription, priceFor } = require('../subscriptions');

router.get('/', requireClient, async (req, res) => {
  const clientRecord = await db.getClient(req.session.clientId);
  if (!clientRecord) {
    req.session = null;
    return res.redirect('/portal/login');
  }

  const [projects, invoices, subscriptionRows] = await Promise.all([
    db.listProjectsByClient(clientRecord.id),
    db.listInvoicesByClient(clientRecord.id),
    subscriptionStore.listSubscriptionsByClient(clientRecord.id),
  ]);
  const subscriptions = subscriptionRows.map((sub) => ({ sub, view: describeSubscription(sub), price: priceFor(sub, sub.paid_through) }));
  const credit = await db.creditBalance(clientRecord.id, process.env.DEFAULT_CURRENCY || 'GHS');

  res.render('portal-dashboard', {
    subscriptions,
    businessName: businessName(),
    clientRecord,
    projects,
    invoices,
    credit,
    currency: process.env.DEFAULT_CURRENCY || 'GHS',
  });
});

module.exports = router;
