const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../db');
const paystack = require('../paystack');
const { baseUrl } = require('../baseUrl');
const { sendAdminEmail } = require('../mailer');

function businessName() {
  return process.env.BUSINESS_NAME || 'Your Business';
}

router.get('/:id', async (req, res) => {
  const invoice = await db.getInvoice(req.params.id);
  if (!invoice) return res.status(404).render('invoice-not-found', { businessName: businessName() });
  res.render('invoice-pay', { invoice, businessName: businessName(), error: null });
});

router.get('/:id/start', async (req, res) => {
  const invoice = await db.getInvoice(req.params.id);
  if (!invoice) return res.status(404).render('invoice-not-found', { businessName: businessName() });

  if (invoice.status !== 'pending') {
    return res.redirect(`/pay/${invoice.id}`);
  }

  // Based on the invoice number (e.g. SAGEINV-0001) so it's recognizable in
  // the Paystack dashboard; the random suffix is only there because Paystack
  // requires a fresh reference if a client retries after a failed attempt.
  const reference = `${invoice.invoice_number}-${crypto.randomBytes(3).toString('hex')}`;
  await db.setLastReference(invoice.id, reference);

  try {
    const data = await paystack.initializeTransaction({
      email: invoice.client_email,
      amount: invoice.amount,
      currency: invoice.currency,
      reference,
      callback_url: `${baseUrl(req)}/pay/${invoice.id}/callback`,
      metadata: { invoice_id: invoice.id },
    });
    res.redirect(data.authorization_url);
  } catch (err) {
    console.error('Paystack initialize failed:', err.message);
    res.status(502).render('invoice-pay', {
      invoice,
      businessName: businessName(),
      error: 'Could not start payment right now. Please try again shortly.',
    });
  }
});

router.get('/:id/callback', async (req, res) => {
  const invoice = await db.getInvoice(req.params.id);
  if (!invoice) return res.status(404).render('invoice-not-found', { businessName: businessName() });

  const { reference } = req.query;

  try {
    if (reference) {
      const data = await paystack.verifyTransaction(reference);
      if (data.status === 'success' && data.amount === invoice.amount) {
        const justPaid = await db.markPaid(invoice.id, reference);
        if (justPaid) {
          sendAdminEmail({
            subject: `Invoice ${invoice.invoice_number} paid`,
            text: `${invoice.invoice_number} — ${(invoice.amount / 100).toFixed(2)} ${invoice.currency} from ${invoice.client_name}, paid via Paystack.`,
          });
        }
      }
    }
  } catch (err) {
    console.error('Paystack verify failed:', err.message);
  }

  const updated = await db.getInvoice(invoice.id);
  res.render('invoice-result', { invoice: updated, businessName: businessName() });
});

module.exports = router;
