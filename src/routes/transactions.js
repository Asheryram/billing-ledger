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
  const type = typeof req.query.type === 'string' ? req.query.type : '';
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const categoryId = typeof req.query.categoryId === 'string' ? req.query.categoryId : '';
  const partyId = typeof req.query.partyId === 'string' ? req.query.partyId : '';

  const [transactions, stats, categories, parties, categoryBreakdown, partyBreakdown] = await Promise.all([
    db.listTransactions({ type, q, categoryId, partyId }),
    db.getTransactionStats(),
    db.listCategories(),
    db.listParties(),
    db.getCategoryBreakdown(),
    db.getPartyBreakdown(),
  ]);

  const filterCategory = categoryId ? categories.find((c) => c.id === categoryId) : null;
  const filterParty = partyId ? parties.find((p) => p.id === partyId) : null;

  res.render(
    'transactions',
    viewVars({
      transactions,
      stats,
      categories,
      parties,
      categoryBreakdown,
      partyBreakdown,
      type,
      q,
      categoryId,
      partyId,
      filterCategory,
      filterParty,
    })
  );
});

router.post('/', async (req, res) => {
  const { categoryId, newCategoryName, newCategoryType, partyId, newPartyName, amount, description, occurredAt } = req.body;
  const amountNum = parseFloat(amount);

  if (!categoryId || !amountNum || amountNum <= 0 || !occurredAt) {
    return res.redirect('/admin/transactions');
  }

  // "+ Add new..." in either dropdown submits "__new__" alongside a name
  // typed in the same form — create that category/party inline rather than
  // sending the admin away to a separate screen and back.
  let resolvedCategoryId = categoryId;
  if (categoryId === '__new__') {
    if (!newCategoryName?.trim() || !['income', 'expense'].includes(newCategoryType)) {
      return res.redirect('/admin/transactions');
    }
    const category = await db.createCategory({ name: newCategoryName, type: newCategoryType });
    resolvedCategoryId = category.id;
  }

  let resolvedPartyId = partyId || null;
  if (partyId === '__new__') {
    if (!newPartyName?.trim()) {
      return res.redirect('/admin/transactions');
    }
    const party = await db.createParty({ name: newPartyName, note: '' });
    resolvedPartyId = party.id;
  }

  await db.createTransaction({
    categoryId: resolvedCategoryId,
    partyId: resolvedPartyId,
    amount: Math.round(amountNum * 100),
    currency: process.env.DEFAULT_CURRENCY || 'GHS',
    description,
    occurredAt,
  });

  res.redirect('/admin/transactions');
});

router.post('/:id/delete', async (req, res) => {
  await db.deleteTransaction(req.params.id);
  res.redirect('/admin/transactions');
});

router.post('/:id/edit', async (req, res) => {
  const { categoryId, partyId, amount, description, occurredAt } = req.body;
  const amountNum = parseFloat(amount);

  if (!categoryId || !amountNum || amountNum <= 0 || !occurredAt) {
    return res.redirect('/admin/transactions');
  }

  await db.updateTransaction(req.params.id, {
    categoryId,
    partyId: partyId || null,
    amount: Math.round(amountNum * 100),
    description,
    occurredAt,
  });

  res.redirect('/admin/transactions');
});

router.post('/categories', async (req, res) => {
  const { name, type } = req.body;
  if (name?.trim() && ['income', 'expense'].includes(type)) {
    await db.createCategory({ name, type });
  }
  res.redirect('/admin/transactions');
});

router.post('/categories/:id/edit', async (req, res) => {
  const { name } = req.body;
  if (name?.trim()) {
    await db.updateCategory(req.params.id, name);
  }
  res.redirect('/admin/transactions');
});

router.post('/categories/:id/delete', async (req, res) => {
  await db.deleteCategory(req.params.id);
  res.redirect('/admin/transactions');
});

router.post('/parties', async (req, res) => {
  const { name, note } = req.body;
  if (name?.trim()) {
    await db.createParty({ name, note });
  }
  res.redirect('/admin/transactions');
});

router.post('/parties/:id/edit', async (req, res) => {
  const { name, note } = req.body;
  if (name?.trim()) {
    await db.updateParty(req.params.id, { name, note });
  }
  res.redirect('/admin/transactions');
});

router.post('/parties/:id/delete', async (req, res) => {
  await db.deleteParty(req.params.id);
  res.redirect('/admin/transactions');
});

module.exports = router;
