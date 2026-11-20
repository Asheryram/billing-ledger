const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../db');
const paystack = require('../paystack');
const { baseUrl } = require('../baseUrl');
const { recordPayment } = require('../subscriptions');
const { rateLimit } = require('../rateLimit');
const bundle = require('../bundle');
const paymentFee = require('../paymentFee');

// Each start creates a Paystack transaction: a person needs a few, a script needs many.
const startLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 20, key: (req) => req.ip });

function businessName() {
  return process.env.BUSINESS_NAME || 'Your Business';
}

// The pay page: what is owed, and the online payment fee on top when one is set.
function payView(invoice, error = null) {
  const owed = invoice.status === 'pending' ? db.invoiceBalance(invoice) : 0;
  const fee = paymentFee.feeFor(owed);
  return { invoice, owed, fee, feePercent: paymentFee.feePercent(), businessName: businessName(), error };
}

// Whether a verified Paystack charge was started for this invoice. The reference in the
// callback URL comes from the browser, so a client who paid one invoice could otherwise
// replay that reference against another invoice for the same amount and have it marked
// paid too. Every charge we start carries the invoice id in its metadata and a reference
// built from the invoice number; either one ties it to this invoice.
function chargeIsForInvoice(data, invoice) {
  let metadata = data && data.metadata;
  if (typeof metadata === 'string') {
    try {
      metadata = JSON.parse(metadata);
    } catch {
      metadata = null;
    }
  }
  if (metadata && metadata.invoice_id != null) return String(metadata.invoice_id) === String(invoice.id);
  return typeof data.reference === 'string' && data.reference.startsWith(`${invoice.invoice_number}-`);
}

// ── Several invoices at once ─────────────────────────────────────────────
// Declared before '/:id' so "bundle" is never read as an invoice id.

async function renderBundle(res, ids, { error = null, notice = null, status = 200 } = {}) {
  const invoices = (await Promise.all(ids.map((id) => db.getInvoice(id)))).filter(
    (invoice) => invoice && (invoice.status === 'pending' || invoice.status === 'paid')
  );
  const { total, currency } = await bundle.payable(ids);
  const fee = paymentFee.feeFor(total);
  res.status(status).render('invoice-bundle', { invoices, total, fee, feePercent: paymentFee.feePercent(), currency, businessName: businessName(), error, notice });
}

router.get('/bundle', async (req, res) => {
  await renderBundle(res, bundle.parseIds(req.query.ids));
});

router.get('/bundle/start', startLimit, async (req, res) => {
  const ids = bundle.parseIds(req.query.ids);
  const { invoices, total, currency } = await bundle.payable(ids);
  if (invoices.length === 0) return renderBundle(res, ids, { notice: 'These invoices are already paid.' });
  const fee = paymentFee.feeFor(total);
  // Only one left: the ordinary single-invoice payment, with its own reference.
  if (invoices.length === 1) return res.redirect(`/pay/${invoices[0].id}/start`);

  const reference = `${bundle.BUNDLE_PREFIX}${crypto.randomBytes(5).toString('hex')}`;
  for (const invoice of invoices) await db.setLastReference(invoice.id, reference);
  try {
    const data = await paystack.initializeTransaction({
      email: invoices[0].client_email,
      amount: total + fee,
      currency,
      reference,
      callback_url: `${baseUrl(req)}/pay/bundle/callback`,
      metadata: { invoice_ids: invoices.map((invoice) => invoice.id), payment_fee: fee },
    });
    res.redirect(data.authorization_url);
  } catch (err) {
    console.error('Paystack initialize failed:', err.message);
    await renderBundle(res, ids, { status: 502, error: 'Could not start payment right now. Please try again shortly.' });
  }
});

router.get('/bundle/callback', async (req, res) => {
  const reference = typeof req.query.reference === 'string' ? req.query.reference : '';
  if (!bundle.isBundleReference(reference)) return res.status(404).render('invoice-not-found', { businessName: businessName() });
  let ids = (await db.findAllByReference(reference)).map((invoice) => invoice.id);
  try {
    const data = await paystack.verifyTransaction(reference);
    const result = await bundle.settleBundle(reference, data, { base: baseUrl(req), via: 'paystack', recordPayment });
    if (result.invoices) ids = result.invoices.map((invoice) => invoice.id);
    if (result.mismatch) return renderBundle(res, ids, { error: 'We received your payment but could not match it to these invoices. We have been told and will sort it out.' });
  } catch (err) {
    console.error('Paystack verify failed:', err.message);
  }
  await renderBundle(res, ids, { notice: 'Thank you. Each invoice gets its own receipt by email.' });
});

router.get('/:id', async (req, res) => {
  const invoice = await db.getInvoice(req.params.id);
  if (!invoice) return res.status(404).render('invoice-not-found', { businessName: businessName() });
  res.render('invoice-pay', payView(invoice));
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

  // What is still owed (after a part payment, only the rest), plus the online payment fee.
  const owed = db.invoiceBalance(invoice);
  const fee = paymentFee.feeFor(owed);
  try {
    const data = await paystack.initializeTransaction({
      email: invoice.client_email,
      amount: owed + fee,
      currency: invoice.currency,
      reference,
      callback_url: `${baseUrl(req)}/pay/${invoice.id}/callback`,
      metadata: { invoice_id: invoice.id, payment_fee: fee },
    });
    res.redirect(data.authorization_url);
  } catch (err) {
    console.error('Paystack initialize failed:', err.message);
    res.status(502).render('invoice-pay', payView(invoice, 'Could not start payment right now. Please try again shortly.'));
  }
});

router.get('/:id/callback', async (req, res) => {
  const invoice = await db.getInvoice(req.params.id);
  if (!invoice) return res.status(404).render('invoice-not-found', { businessName: businessName() });

  const { reference } = req.query;

  try {
    if (reference) {
      const data = await paystack.verifyTransaction(String(reference));
      if (!chargeIsForInvoice(data, invoice)) {
        console.warn(`Callback for ${invoice.invoice_number} used reference ${reference}, which belongs to another charge; ignored.`);
        const updated = await db.getInvoice(invoice.id);
        return res.render('invoice-result', { invoice: updated, businessName: businessName() });
      }
      // What was asked for: the balance plus the online fee this charge was started with.
      const asked = data.requested_amount ?? data.amount;
      if (data.status === 'success' && paymentFee.paysExactly(data, db.invoiceBalance(invoice)) && (!data.currency || data.currency === invoice.currency)) {
        await recordPayment(invoice, reference, { base: baseUrl(req), via: 'paystack', paidAt: data.paid_at, fees: data.fees, feeCollected: paymentFee.feeIn(data) });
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
