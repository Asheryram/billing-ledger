const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../db');
const paystack = require('../paystack');
const { baseUrl } = require('../baseUrl');
const { recordPayment } = require('../subscriptions');
const { rateLimit } = require('../rateLimit');

// Each start creates a Paystack transaction: a person needs a few, a script needs many.
const startLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 20, key: (req) => req.ip });

function businessName() {
  return process.env.BUSINESS_NAME || 'Your Business';
}

router.get('/:id', async (req, res) => {
  const invoice = await db.getInvoice(req.params.id);
  if (!invoice) return res.status(404).render('invoice-not-found', { businessName: businessName() });
  res.render('invoice-pay', { invoice, businessName: businessName(), error: null });
});

// A printable invoice (or receipt, once paid): the client can print it or save it as a PDF.
router.get('/:id/print', async (req, res) => {
  const invoice = await db.getInvoice(req.params.id);
  if (!invoice) return res.status(404).render('invoice-not-found', { businessName: businessName() });
  const payments = await db.listInvoicePayments(invoice.id);
  res.render('invoice-print', {
    invoice,
    payments,
    businessName: businessName(),
    business: {
      address: process.env.BUSINESS_ADDRESS || '',
      email: process.env.BUSINESS_EMAIL || process.env.SMTP_FROM || '',
      phone: process.env.BUSINESS_PHONE || '',
      taxId: process.env.BUSINESS_TAX_ID || '',
    },
  });
});

router.get('/:id/start', startLimit, async (req, res) => {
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
      // What is still owed: after a part payment, only the rest is charged.
      amount: db.invoiceBalance(invoice),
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
      // Compared with what was asked for: if the customer chose to bear Paystack's fee, the
      // amount charged is higher than the invoice, and that is still a full payment.
      const asked = data.requested_amount ?? data.amount;
      if (data.status === 'success' && asked === db.invoiceBalance(invoice) && (!data.currency || data.currency === invoice.currency)) {
        await recordPayment(invoice, reference, { base: baseUrl(req), via: 'paystack', paidAt: data.paid_at, fees: data.fees });
      } else if (data.status === 'success' && invoice.status === 'pending') {
        await require('../mailer').sendAdminEmail({
          subject: `Payment does not match invoice ${invoice.invoice_number}`,
          text: `Paystack reported ${(asked / 100).toFixed(2)} ${data.currency || ''} (reference ${reference}) for ${invoice.invoice_number}, which has ${(db.invoiceBalance(invoice) / 100).toFixed(2)} ${invoice.currency} outstanding. It has NOT been recorded. Check Paystack and record it by hand if it is right.`,
        });
      }
    }
  } catch (err) {
    console.error('Paystack verify failed:', err.message);
  }

  const updated = await db.getInvoice(invoice.id);
  res.render('invoice-result', { invoice: updated, businessName: businessName() });
});

module.exports = router;
