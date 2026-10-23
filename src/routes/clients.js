const express = require('express');
const router = express.Router();
const db = require('../db');
const { requireAdmin } = require('../middleware/auth');
const subscriptionStore = require('../subscriptionStore');
const { describe: describeSubscription, addCreditNote } = require('../subscriptions');
const { baseUrl } = require('../baseUrl');
const { loadPrivateKey, publicKeyBase64 } = require('../licensing/token');

router.use(requireAdmin);

function viewVars(extra = {}) {
  return {
    businessName: process.env.BUSINESS_NAME || 'Your Business',
    currency: process.env.DEFAULT_CURRENCY || 'GHS',
    ...extra,
  };
}

router.get('/', async (req, res) => {
  const showArchived = req.query.archived === '1';
  const all = await db.listClients();
  const clients = all.filter((c) => (showArchived ? Number(c.archived) === 1 : Number(c.archived) !== 1));
  res.render('clients', viewVars({ clients, error: null, showArchived, archivedCount: all.filter((c) => Number(c.archived) === 1).length }));
});

// Archived: kept with all its history, out of the everyday list. Nothing is deleted.
router.post('/:id/archive', async (req, res) => {
  await db.setClientArchived(req.params.id, req.body.archived === '1');
  res.redirect(`/admin/clients/${req.params.id}`);
});

router.post('/', async (req, res) => {
  const { name, email, note } = req.body;
  if (!name?.trim() || !email?.trim()) return res.redirect('/admin/clients');

  try {
    await db.createClientRecord({ name, email, note });
    res.redirect('/admin/clients');
  } catch (err) {
    const clients = await db.listClients();
    res.status(409).render('clients', viewVars({ clients, error: err.message }));
  }
});

router.post('/:id/edit', async (req, res) => {
  const { name, email, note } = req.body;
  if (!name?.trim() || !email?.trim()) return res.redirect(`/admin/clients/${req.params.id}`);

  try {
    await db.updateClient(req.params.id, { name, email, note });
    res.redirect(`/admin/clients/${req.params.id}`);
  } catch (err) {
    const clientRecord = await db.getClient(req.params.id);
    const [projects, invoices] = await Promise.all([
      db.listProjectsByClient(req.params.id),
      db.listInvoicesByClient(req.params.id),
    ]);
    res.status(409).render(
      'client-detail',
      viewVars({ clientRecord, projects, invoices, subscriptions: [], publicKey: '', creditBalance: 0, creditEntries: [], error: err.message })
    );
  }
});

router.get('/:id', async (req, res) => {
  const clientRecord = await db.getClient(req.params.id);
  if (!clientRecord) return res.status(404).send('Client not found');

  const [projects, invoices, subscriptionRows] = await Promise.all([
    db.listProjectsByClient(clientRecord.id),
    db.listInvoicesByClient(clientRecord.id),
    subscriptionStore.listSubscriptionsByClient(clientRecord.id),
  ]);
  const subscriptions = subscriptionRows.map((sub) => ({ sub, view: describeSubscription(sub) }));

  // Not `client` — EJS's Express integration treats a data key literally
  // named `client` as its own internal compile option, which silently
  // breaks recursive include() in the template.
  // Each project is an app with its own licence, so each gets its own settings to hand over.
  const base = baseUrl(req);
  const privateKey = loadPrivateKey();
  const publicKey = privateKey ? publicKeyBase64(privateKey) : '';
  const projectCards = projects.map((project) => ({
    ...project,
    licenseUrl: project.app_key ? `${base}/license/${project.app_key}` : null,
    subscriptions: subscriptions.filter((row) => row.sub.project_id === project.id),
  }));

  const currency = process.env.DEFAULT_CURRENCY || 'GHS';
  const [creditBalance, creditEntries] = await Promise.all([db.creditBalance(clientRecord.id, currency), db.listCreditEntries(clientRecord.id)]);
  const error = typeof req.query.err === 'string' ? req.query.err.slice(0, 200) : null;

  res.render(
    'client-detail',
    viewVars({ clientRecord, projects: projectCards, invoices, subscriptions, publicKey, creditBalance, creditEntries, error })
  );
});

// Credit for the client (goodwill, a correction). Pays their open invoices first, oldest
// first, then waits for the next one.
router.post('/:id/credit', async (req, res) => {
  const clientRecord = await db.getClient(req.params.id);
  if (!clientRecord) return res.status(404).send('Client not found');
  const amount = Math.round(parseFloat(req.body.amount) * 100);
  const result = await addCreditNote(clientRecord, amount, req.body.reason, { base: baseUrl(req) });
  if (!result.ok) return res.redirect(`/admin/clients/${clientRecord.id}?err=${encodeURIComponent(result.reason)}`);
  res.redirect(`/admin/clients/${clientRecord.id}`);
});

router.post('/:id/projects', async (req, res) => {
  const { name, link } = req.body;
  if (!name?.trim()) return res.redirect(`/admin/clients/${req.params.id}`);

  await db.createProject({ clientId: req.params.id, name, link });
  res.redirect(`/admin/clients/${req.params.id}`);
});

router.post('/:id/projects/:projectId', async (req, res) => {
  const { name, link, status } = req.body;
  if (!name?.trim() || !['active', 'on_hold', 'done'].includes(status)) {
    return res.redirect(`/admin/clients/${req.params.id}`);
  }
  await db.updateProject(req.params.projectId, { name, status, link });
  res.redirect(`/admin/clients/${req.params.id}`);
});

router.post('/:id/projects/:projectId/billing', async (req, res) => {
  const project = await db.getProject(req.params.projectId);
  if (!project || project.client_id !== req.params.id) return res.redirect(`/admin/clients/${req.params.id}`);
  const inRange = (value, max) => {
    if (value === undefined || value === null || String(value).trim() === '') return null;
    const n = Number(value);
    return Number.isInteger(n) && n >= 0 && n <= max ? n : null;
  };
  const grace = inRange(req.body.graceDays, 90);
  let suspend = inRange(req.body.suspendAfterDays, 365);
  if (grace !== null && suspend !== null && suspend < grace) suspend = grace;
  await db.updateProjectMessages(project.id, {
    smsNumbers: req.body.smsNumbers,
    noticeNote: req.body.noticeNote,
    publicNotice: req.body.publicNotice,
  });
  await db.updateProjectBilling(project.id, {
    graceDays: grace,
    suspendAfterDays: suspend,
    invoiceLeadDays: inRange(req.body.invoiceLeadDays, 60),
    billingEmails: req.body.billingEmails,
  });
  res.redirect(`/admin/clients/${req.params.id}`);
});

module.exports = router;
