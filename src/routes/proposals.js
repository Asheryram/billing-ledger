const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../db');
const { requireAdmin } = require('../middleware/auth');
const { baseUrl } = require('../baseUrl');
const { sendEmail } = require('../mailer');

router.use(requireAdmin);

function viewVars(extra = {}) {
  return {
    businessName: process.env.BUSINESS_NAME || 'Your Business',
    ...extra,
  };
}

router.get('/', async (req, res) => {
  const status = typeof req.query.status === 'string' && req.query.status ? req.query.status : 'pending';
  const proposals = await db.listProposals({ status });
  res.render('proposals', viewVars({ proposals, status, error: null }));
});

router.post('/:id/accept', async (req, res) => {
  const { projectName, projectLink } = req.body;

  try {
    const proposal = await db.getProposal(req.params.id);
    if (!proposal) return res.redirect('/admin/proposals');

    const result = await db.acceptProposal(req.params.id, { projectName, projectLink });
    if (!result) return res.redirect('/admin/proposals');

    // Doubles as their first sign-in — one email both confirms they're
    // accepted and gets them straight into their project dashboard.
    const rawToken = crypto.randomBytes(32).toString('hex');
    await db.createClientLoginToken(result.client.id, rawToken);
    const loginUrl = `${baseUrl(req)}/portal/verify?token=${rawToken}`;

    await sendEmail({
      to: proposal.email,
      subject: `You're set — ${process.env.BUSINESS_NAME || 'we'} will be working on ${result.project.name}`,
      text:
        `Hi ${proposal.name},\n\n` +
        `Your proposal has been accepted — "${result.project.name}" is now underway.\n\n` +
        `You can view your project and any invoices here any time:\n${loginUrl}\n\n` +
        `(That link signs you in — it's valid for 1 hour. If it expires, just request a new one from the sign-in page.)`,
    });

    res.redirect('/admin/proposals');
  } catch (err) {
    const proposals = await db.listProposals({ status: 'pending' });
    res.status(409).render('proposals', viewVars({ proposals, status: 'pending', error: err.message }));
  }
});

router.post('/:id/decline', async (req, res) => {
  const { note } = req.body;
  const proposal = await db.getProposal(req.params.id);
  if (!proposal) return res.redirect('/admin/proposals');

  await db.declineProposal(req.params.id, note);

  await sendEmail({
    to: proposal.email,
    subject: `Re: your proposal to ${process.env.BUSINESS_NAME || 'us'}`,
    text:
      `Hi ${proposal.name},\n\n` +
      `Thanks for reaching out — I'm not able to take this on right now.` +
      (note?.trim() ? `\n\n${note.trim()}` : '') +
      `\n\nAppreciate you thinking of me.`,
  });

  res.redirect('/admin/proposals');
});

module.exports = router;
