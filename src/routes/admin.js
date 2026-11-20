const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { todoList } = require('../todo');
const db = require('../db');
const { requireAdmin } = require('../middleware/auth');
const { baseUrl } = require('../baseUrl');
const { hashPassword, verifyPassword } = require('../password');
const { sendAdminEmail } = require('../mailer');
const {
  recordPayment,
  recordPartPayment,
  waiveInvoice,
  refundInvoice,
  applyAccountCredit,
  sendInvoiceEmail,
  describe: describeSubscription,
} = require('../subscriptions');
const { parseDateInput, addMonths } = require('../licensing/time');
const subscriptionStore = require('../subscriptionStore');
const { signIn } = require('./access');

function viewVars(extra = {}) {
  return {
    currency: process.env.DEFAULT_CURRENCY || 'GHS',
    businessName: process.env.BUSINESS_NAME || 'Your Business',
    ...extra,
  };
}

const LOGIN_ATTEMPT_LIMIT = 10;
const LOGIN_ATTEMPT_WINDOW_MINUTES = 15;

router.get('/login', (req, res) => {
  res.render('login', viewVars({ error: null, notice: null }));
});

// The admin panel is protected by a single shared password, so it's an
// obvious brute-force target once the URL is known. Caps attempts per IP,
// counted in the database rather than in-process memory — a host that
// routes each request to a different serverless instance (Vercel) shares no
// memory between them, so an in-memory counter would never actually trip.
router.post('/login', async (req, res) => {
  const attempts = await db.countRecentLoginAttempts(req.ip, LOGIN_ATTEMPT_WINDOW_MINUTES);
  if (attempts >= LOGIN_ATTEMPT_LIMIT) {
    sendAdminEmail({
      subject: 'Repeated failed admin login attempts',
      text: `More than ${LOGIN_ATTEMPT_LIMIT} login attempts from IP ${req.ip} in the last ${LOGIN_ATTEMPT_WINDOW_MINUTES} minutes.`,
    });
    return res
      .status(429)
      .render('login', viewVars({ error: 'Too many attempts. Please try again in a few minutes.', notice: null }));
  }
  const attemptId = await db.recordLoginAttempt(req.ip);

  // With an email: one of the people the owner added. Without: the owner's own password.
  const { password } = req.body;
  const email = (req.body.email || '').trim();
  let identity = null;
  let secret = null;
  if (email) {
    const user = await db.getAdminUserByEmail(email);
    if (user && !user.disabled && password && verifyPassword(password, user.password_hash)) {
      identity = { kind: 'user', id: user.id, role: user.role, actor: user.email, sv: user.session_version };
      secret = user.totp_secret;
    }
  } else if (password && verifyPassword(password, await db.getAdminPasswordHash())) {
    identity = { kind: 'owner', id: null, role: 'owner', actor: 'owner', sv: (await db.getSessionVersion(null)).session_version };
    secret = (await db.getOwnerSecurity()).totp_secret;
  }

  if (!identity) return res.render('login', viewVars({ error: 'Incorrect email or password', notice: null }));
  // The password was right: this attempt does not count toward the limit. With
  // two-factor on, the code step that follows is counted on its own.
  await db.forgetLoginAttempt(attemptId);

  // Two-factor sign-in on: the password alone is not enough, a code from the app comes next.
  if (secret) {
    req.session = { pending2fa: { ...identity, at: Date.now() } };
    return res.redirect('/admin/login/2fa');
  }
  signIn(req, identity);
  sendAdminEmail({
    subject: 'New admin login',
    text: `${identity.actor} signed in to the admin panel from IP ${req.ip}.`,
  });
  return res.redirect('/admin');
});

router.post('/logout', (req, res) => {
  req.session = null;
  res.redirect('/admin/login');
});

router.get('/forgot-password', (req, res) => {
  res.render('forgot-password', viewVars({ error: null, sent: false }));
});

router.post('/forgot-password', async (req, res) => {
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
  await db.bumpSessionVersion(null); // every session signed in with the old password ends
  await db.markResetRequestUsed(request.id);
  req.session = null;

  sendAdminEmail({
    subject: 'Your admin password was changed',
    text: "Your admin password was just reset via the emailed link. If this wasn't you, that's a real problem — reply to investigate.",
  });

  res.render('login', viewVars({ error: null, notice: 'Password updated — log in with your new password.' }));
});

// The landing page after login: an overview of both dashboards, plus a
// glance at recent activity, without belonging to either one itself.
router.get('/', requireAdmin, async (req, res) => {
  const [invoiceStats, transactionStats, clients, recentInvoices, recentTransactions, trend, subscriptions, todo] = await Promise.all([
    db.getInvoiceStats(),
    db.getTransactionStats(),
    db.listClients(),
    db.listInvoices({ limit: 5 }),
    db.listTransactions({ limit: 5 }),
    db.getDailyNetTrend(14),
    subscriptionStore.listSubscriptions(),
    todoList().catch((err) => {
      console.error('Could not build the to do list:', err.message);
      return null;
    }),
  ]);
  const subscriptionStats = { total: subscriptions.length, attention: 0, overdueLabels: [] };
  for (const sub of subscriptions) {
    const view = describeSubscription(sub);
    if (!view.exempt && view.stage !== 'active') {
      subscriptionStats.attention += 1;
      subscriptionStats.overdueLabels.push(sub.client_name);
    }
  }
  res.render(
    'home',
    viewVars({
      invoiceStats,
      transactionStats,
      clientCount: clients.length,
      subscriptionStats,
      recentInvoices,
      recentTransactions,
      trend,
      todo,
    })
  );
});

/**
 * Back to where an invoice action was started: its own page when the form says so,
 * otherwise the list. Only an invoice page of this app, never a link from elsewhere.
 */
function back(req, res, { err } = {}) {
  const target = typeof req.body.returnTo === 'string' && /^\/admin\/invoices\/[A-Za-z0-9_-]{4,64}$/.test(req.body.returnTo)
    ? req.body.returnTo
    : '/admin/invoices';
  res.redirect(err ? `${target}?err=${encodeURIComponent(err)}` : target);
}

router.get('/invoices', requireAdmin, async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status : '';
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';

  const [invoices, clients, projects, stats] = await Promise.all([
    db.listInvoices({ status, q }),
    db.listClients(),
    db.listAllProjects(),
    db.getInvoiceStats(),
  ]);
  const err = typeof req.query.err === 'string' ? req.query.err.slice(0, 200) : '';
  res.render('dashboard', viewVars({ invoices, clients, projects, stats, status, q, err, baseUrl: baseUrl(req) }));
});

router.post('/invoices', requireAdmin, async (req, res) => {
  const { clientId, projectId, description, amount, dueDate, pausesProject, graceDays, suspendAfterDays } = req.body;
  const amountNum = parseFloat(amount);

  if (!clientId || !amountNum || amountNum <= 0) {
    return res.redirect('/admin/invoices');
  }

  const clientRecord = await db.getClient(clientId);
  if (!clientRecord) return res.redirect('/admin/invoices');

  // A due date makes it a one-time item: reminded about, and, if allowed and left
  // unpaid, able to limit its project on the usual grace and suspend schedule.
  const due = dueDate ? parseDateInput(dueDate) : null;
  const blocks = Boolean(pausesProject) && Boolean(due) && Boolean(projectId);
  const days = (value, fallback) => {
    const n = parseInt(value, 10);
    return Number.isFinite(n) && n >= 0 && n <= 365 ? n : fallback;
  };
  // Blank timings take the project's billing settings, or 7 and 30.
  const projectRow = projectId ? await db.getProject(projectId) : null;
  const grace = days(graceDays, projectRow?.default_grace_days ?? 7);

  const currency = db.supportedCurrencies().includes(req.body.currency) ? req.body.currency : process.env.DEFAULT_CURRENCY || 'GHS';
  const total = Math.round(amountNum * 100);
  // Installments: the same item split into equal monthly parts, each its own one-time item
  // with its own due date (the last part takes any odd pesewa).
  const parts = due ? Math.min(24, Math.max(1, parseInt(req.body.installments, 10) || 1)) : 1;
  const text = (description || '').trim();
  for (let index = 0; index < parts; index++) {
    const share = index < parts - 1 ? Math.floor(total / parts) : total - Math.floor(total / parts) * (parts - 1);
    const dueAt = due ? addMonths(due, index) : null;
    const invoice = await db.createInvoice({
      clientId: clientRecord.id,
      projectId: projectId || null,
      clientName: clientRecord.name,
      clientEmail: clientRecord.email,
      description: parts > 1 ? `${text || 'Payment'} (${index + 1} of ${parts})` : text,
      amount: share,
      currency,
      dueDate: dueAt ? dueAt.toISOString() : null,
      pausesProject: blocks,
      showInApp: Boolean(projectId) && req.body.showInApp === '1',
      passOn: req.body.passOn === '1',
      graceDays: due ? grace : null,
      suspendAfterDays: due ? Math.max(grace, days(suspendAfterDays, projectRow?.default_suspend_after_days ?? 30)) : null,
    });
    // Any account credit the client has pays this first; whatever is left is emailed.
    const credited = await applyAccountCredit(invoice, { base: baseUrl(req) });
    if (!credited.paid && req.body.emailNow === '1') await sendInvoiceEmail(await db.getInvoice(invoice.id), { base: baseUrl(req) });
  }

  res.redirect('/admin/invoices');
});

// Money given back on a paid invoice: through Paystack, or recorded after refunding by hand.
// A full refund of a renewal takes back the time it bought.
router.post('/invoices/:id/refund', requireAdmin, async (req, res) => {
  const invoice = await db.getInvoice(req.params.id);
  if (!invoice) return back(req, res);
  const result = await refundInvoice(invoice, Math.round(parseFloat(req.body.amount) * 100), req.body.reason, {
    throughPaystack: req.body.throughPaystack === '1',
    base: baseUrl(req),
  });
  if (!result.ok) return back(req, res, { err: result.reason });
  back(req, res);
});

// Part of an invoice paid outside Paystack. The rest stays owed, and anything the
// invoice holds back stays held back until it is paid in full.
router.post('/invoices/:id/part-payment', requireAdmin, async (req, res) => {
  const invoice = await db.getInvoice(req.params.id);
  const amountNum = parseFloat(req.body.amount);
  if (invoice && amountNum > 0) {
    const result = await recordPartPayment(invoice, Math.round(amountNum * 100), {
      base: baseUrl(req),
      note: (req.body.note || '').trim(),
      paidAt: receivedOn(req.body.receivedOn),
    });
    if (!result.ok) return back(req, res, { err: result.reason });
  }
  back(req, res);
});

// Let an invoice go without payment, with a reason that is kept on the invoice.
router.post('/invoices/:id/waive', requireAdmin, async (req, res) => {
  const invoice = await db.getInvoice(req.params.id);
  if (invoice) {
    const result = await waiveInvoice(invoice, req.body.reason, { base: baseUrl(req) });
    if (!result.ok) return back(req, res, { err: result.reason });
  }
  back(req, res);
});

router.post('/invoices/:id/cancel', requireAdmin, async (req, res) => {
  const cancelled = await db.cancelInvoice(req.params.id);
  if (!cancelled) {
    return back(req, res, { err: 'Part of this invoice has been paid, so it cannot simply be cancelled. Waive the rest, or refund what was paid.' });
  }
  back(req, res);
});

// The day money actually arrived (a bank transfer from last week), never in the future.
function receivedOn(value) {
  const day = parseDateInput(value || '');
  if (!day) return new Date();
  return day.getTime() > Date.now() ? new Date() : new Date(day.getTime() + 12 * 3600 * 1000);
}

router.post('/invoices/:id/edit', requireAdmin, async (req, res) => {
  const { description, amount } = req.body;
  const amountNum = parseFloat(amount);
  if (!amountNum || amountNum <= 0) return back(req, res);

  await db.updateInvoice(req.params.id, { description, amount: Math.round(amountNum * 100) });
  // Only the one-time edit form carries this; an unticked box sends nothing, hence the marker.
  if (req.body.showInAppField === '1') await db.setInvoiceShowInApp(req.params.id, req.body.showInApp === '1');
  if (req.body.passOnField === '1') await db.setInvoicePassOn(req.params.id, req.body.passOn === '1');
  const due = req.body.dueDate ? parseDateInput(req.body.dueDate) : null;
  if (due) await db.setInvoiceDueDate(req.params.id, due.toISOString());
  back(req, res);
});

// For payment that happened outside Paystack — cash, bank transfer, mobile
// money sent directly. Clears the invoice and logs the income transaction
// in one step, same as a real Paystack payment would.
router.post('/invoices/:id/mark-paid', requireAdmin, async (req, res) => {
  const invoice = await db.getInvoice(req.params.id);
  if (invoice) {
    await recordPayment(invoice, null, { base: baseUrl(req), via: 'manual', note: (req.body.note || '').trim(), paidAt: receivedOn(req.body.receivedOn) });
  }
  back(req, res);
});

// One invoice: what it is for, what has been paid and how, and everything that can be
// done with it, each action coming back here.
router.get('/invoices/:id', requireAdmin, async (req, res) => {
  const invoice = await db.getInvoice(req.params.id);
  if (!invoice) return res.redirect('/admin/invoices');
  const [payments, clientRecord, project, subscription] = await Promise.all([
    db.listInvoicePayments(invoice.id),
    invoice.client_id ? db.getClient(invoice.client_id) : null,
    invoice.project_id ? db.getProject(invoice.project_id) : null,
    invoice.subscription_id ? subscriptionStore.getSubscription(invoice.subscription_id) : null,
  ]);
  res.render(
    'invoice-detail',
    viewVars({
      invoice,
      payments,
      clientRecord,
      project,
      subscription,
      baseUrl: baseUrl(req),
      err: typeof req.query.err === 'string' ? req.query.err.slice(0, 300) : '',
    })
  );
});

module.exports = router;
