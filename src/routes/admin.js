const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const router = express.Router();
const db = require('../db');
const { requireAdmin } = require('../middleware/auth');
const { baseUrl } = require('../baseUrl');
const { hashPassword, verifyPassword } = require('../password');
const { sendAdminEmail } = require('../mailer');

function viewVars(extra = {}) {
  return {
    currency: process.env.DEFAULT_CURRENCY || 'GHS',
    businessName: process.env.BUSINESS_NAME || 'Your Business',
    ...extra,
  };
}

// The admin panel is protected by a single shared password, so it's an
// obvious brute-force target once the URL is known. Caps attempts per IP
// instead of per session, since a wrong password never establishes one.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    sendAdminEmail({
      subject: 'Repeated failed admin login attempts',
      text: `More than 10 failed login attempts from IP ${req.ip} in the last 15 minutes.`,
    });
    res.status(429).render('login', viewVars({ error: 'Too many attempts. Please try again in a few minutes.', notice: null }));
  },
});

// A light per-IP cap on hitting the endpoint at all — the real limit (2 per
// day, from anywhere) is enforced separately via countTodaysResetRequests.
const resetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
});

router.get('/login', (req, res) => {
  res.render('login', viewVars({ error: null, notice: null }));
});

router.post('/login', loginLimiter, async (req, res) => {
  const { password } = req.body;
  const hash = await db.getAdminPasswordHash();

  if (password && verifyPassword(password, hash)) {
    req.session.isAdmin = true;
    sendAdminEmail({
      subject: 'New admin login',
      text: `Your admin panel was just logged into from IP ${req.ip}.`,
    });
    return res.redirect('/admin');
  }
  res.render('login', viewVars({ error: 'Incorrect password', notice: null }));
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/admin/login'));
});

router.get('/forgot-password', (req, res) => {
  res.render('forgot-password', viewVars({ error: null, sent: false }));
});

router.post('/forgot-password', resetLimiter, async (req, res) => {
  const count = await db.countTodaysResetRequests();
  if (count >= 2) {
    return res.render(
      'forgot-password',
      viewVars({ error: "You've reached the limit of 2 reset requests per day. Try again tomorrow.", sent: false })
    );
  }

  const rawToken = crypto.randomBytes(32).toString('hex');
  await db.createResetRequest(rawToken);

  const resetUrl = `${baseUrl(req)}/admin/reset-password?token=${rawToken}`;
  await sendAdminEmail({
    subject: 'Reset your admin password',
    text:
      'Someone requested a password reset for your admin panel.\n\n' +
      `If this was you, set a new password here (link expires in 1 hour):\n${resetUrl}\n\n` +
      "If this wasn't you, ignore this — your password hasn't changed.",
  });

  res.render('forgot-password', viewVars({ error: null, sent: true }));
});

router.get('/reset-password', async (req, res) => {
  const { token } = req.query;
  const request = token ? await db.getValidResetRequest(token) : null;
  if (!request) {
    return res.status(400).render('reset-password', viewVars({ error: 'This reset link is invalid or has expired.', token: null }));
  }
  res.render('reset-password', viewVars({ error: null, token }));
});

router.post('/reset-password', async (req, res) => {
  const { token, password, confirmPassword } = req.body;
  const request = token ? await db.getValidResetRequest(token) : null;

  if (!request) {
    return res.status(400).render('reset-password', viewVars({ error: 'This reset link is invalid or has expired.', token: null }));
  }
  if (!password || password.length < 8) {
    return res.render('reset-password', viewVars({ error: 'Password must be at least 8 characters.', token }));
  }
  if (password !== confirmPassword) {
    return res.render('reset-password', viewVars({ error: "Passwords don't match.", token }));
  }

  await db.setAdminPasswordHash(hashPassword(password));
  await db.markResetRequestUsed(request.id);
  req.session.destroy(() => {});

  sendAdminEmail({
    subject: 'Your admin password was changed',
    text: "Your admin password was just reset via the emailed link. If this wasn't you, that's a real problem — reply to investigate.",
  });

  res.render('login', viewVars({ error: null, notice: 'Password updated — log in with your new password.' }));
});

// The landing page after login: an overview of both dashboards, plus a
// glance at recent activity, without belonging to either one itself.
router.get('/', requireAdmin, async (req, res) => {
  const [invoiceStats, transactionStats, clients, recentInvoices, recentTransactions, trend] = await Promise.all([
    db.getInvoiceStats(),
    db.getTransactionStats(),
    db.listClients(),
    db.listInvoices({ limit: 5 }),
    db.listTransactions({ limit: 5 }),
    db.getDailyNetTrend(14),
  ]);
  res.render(
    'home',
    viewVars({
      invoiceStats,
      transactionStats,
      clientCount: clients.length,
      recentInvoices,
      recentTransactions,
      trend,
    })
  );
});

router.get('/invoices', requireAdmin, async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status : '';
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';

  const [invoices, clients, projects, stats] = await Promise.all([
    db.listInvoices({ status, q }),
    db.listClients(),
    db.listAllProjects(),
    db.getInvoiceStats(),
  ]);
  res.render('dashboard', viewVars({ invoices, clients, projects, stats, status, q, baseUrl: baseUrl(req) }));
});

router.post('/invoices', requireAdmin, async (req, res) => {
  const { clientId, projectId, description, amount } = req.body;
  const amountNum = parseFloat(amount);

  if (!clientId || !amountNum || amountNum <= 0) {
    return res.redirect('/admin/invoices');
  }

  const clientRecord = await db.getClient(clientId);
  if (!clientRecord) return res.redirect('/admin/invoices');

  await db.createInvoice({
    clientId: clientRecord.id,
    projectId: projectId || null,
    clientName: clientRecord.name,
    clientEmail: clientRecord.email,
    description: (description || '').trim(),
    amount: Math.round(amountNum * 100),
    currency: process.env.DEFAULT_CURRENCY || 'GHS',
  });

  res.redirect('/admin/invoices');
});

router.post('/invoices/:id/cancel', requireAdmin, async (req, res) => {
  await db.cancelInvoice(req.params.id);
  res.redirect('/admin/invoices');
});

router.post('/invoices/:id/edit', requireAdmin, async (req, res) => {
  const { description, amount } = req.body;
  const amountNum = parseFloat(amount);
  if (!amountNum || amountNum <= 0) return res.redirect('/admin/invoices');

  await db.updateInvoice(req.params.id, { description, amount: Math.round(amountNum * 100) });
  res.redirect('/admin/invoices');
});

// For payment that happened outside Paystack — cash, bank transfer, mobile
// money sent directly. Clears the invoice and logs the income transaction
// in one step, same as a real Paystack payment would.
router.post('/invoices/:id/mark-paid', requireAdmin, async (req, res) => {
  const { note } = req.body;
  const justPaid = await db.markPaidManually(req.params.id, (note || '').trim());

  if (justPaid) {
    const invoice = await db.getInvoice(req.params.id);
    const currency = invoice.currency;
    sendAdminEmail({
      subject: `Invoice ${invoice.invoice_number} marked paid`,
      text:
        `${invoice.invoice_number} — ${(invoice.amount / 100).toFixed(2)} ${currency} from ${invoice.client_name}\n` +
        `Marked paid manually${note ? ` (${note.trim()})` : ''}.`,
    });
  }

  res.redirect('/admin/invoices');
});

module.exports = router;
