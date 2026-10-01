const express = require('express');
const router = express.Router();
const db = require('../db');
const { sendAdminEmail } = require('../mailer');

function businessName() {
  return process.env.BUSINESS_NAME || 'Your Business';
}

const PROPOSAL_LIMIT_PER_DAY = 5;

router.get('/', (req, res) => {
  res.render('propose', { businessName: businessName(), error: null, sent: false });
});

router.post('/', async (req, res) => {
  const count = await db.countTodaysProposalAttempts(req.ip);
  if (count >= PROPOSAL_LIMIT_PER_DAY) {
    return res
      .status(429)
      .render('propose', { businessName: businessName(), error: 'Too many submissions today. Please try again tomorrow.', sent: false });
  }
  await db.recordProposalAttempt(req.ip);

  const { name, email, description } = req.body;
  if (!name?.trim() || !email?.trim() || !description?.trim()) {
    return res.render('propose', { businessName: businessName(), error: 'Please fill in every field.', sent: false });
  }

  await db.createProposal({ name, email, description });

  sendAdminEmail({
    subject: `New project proposal from ${name.trim()}`,
    text: `${name.trim()} (${email.trim()}) submitted a proposal:\n\n${description.trim()}\n\nReview it from the admin panel under Proposals.`,
  });

  res.render('propose', { businessName: businessName(), error: null, sent: true });
});

module.exports = router;
