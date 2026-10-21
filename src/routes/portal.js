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

router.post('/login', async (req, res) => {
  const email = (req.body.email || '').trim();
  if (!email) {
    return res.render('portal-login', { businessName: businessName(), error: 'Enter your email.', sent: false });
  }

  const count = await db.countTodaysClientLoginRequests(email);
  if (count >= LOGIN_LINK_LIMIT_PER_DAY) {
    return res
      .status(429)
      .render('portal-login', { businessName: businessName(), error: 'Too many requests today. Please try again tomorrow.', sent: false });
  }
  await db.recordClientLoginRequest(email);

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

  await db.markClientLoginTokenUsed(request.id);
  req.session = { clientId: request.client_id };
  res.redirect('/portal');
});

router.post('/logout', (req, res) => {
  req.session = null;
  res.redirect('/portal/login');
});

const subscriptionStore = require('../subscriptionStore');
const { describe: describeSubscription } = require('../subscriptions');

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
  const subscriptions = subscriptionRows.map((sub) => ({ sub, view: describeSubscription(sub) }));

  res.render('portal-dashboard', {
    subscriptions,
    businessName: businessName(),
    clientRecord,
    projects,
    invoices,
    currency: process.env.DEFAULT_CURRENCY || 'GHS',
  });
});

module.exports = router;
