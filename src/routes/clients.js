const express = require('express');
const router = express.Router();
const db = require('../db');
const { requireAdmin } = require('../middleware/auth');

router.use(requireAdmin);

function viewVars(extra = {}) {
  return {
    businessName: process.env.BUSINESS_NAME || 'Your Business',
    currency: process.env.DEFAULT_CURRENCY || 'GHS',
    ...extra,
  };
}

router.get('/', async (req, res) => {
  const clients = await db.listClients();
  res.render('clients', viewVars({ clients, error: null }));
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
    res.status(409).render('client-detail', viewVars({ clientRecord, projects, invoices, error: err.message }));
  }
});

router.get('/:id', async (req, res) => {
  const clientRecord = await db.getClient(req.params.id);
  if (!clientRecord) return res.status(404).send('Client not found');

  const [projects, invoices] = await Promise.all([
    db.listProjectsByClient(clientRecord.id),
    db.listInvoicesByClient(clientRecord.id),
  ]);

  // Not `client` — EJS's Express integration treats a data key literally
  // named `client` as its own internal compile option, which silently
  // breaks recursive include() in the template.
  res.render('client-detail', viewVars({ clientRecord, projects, invoices, error: null }));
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

module.exports = router;
