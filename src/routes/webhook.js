const express = require('express');
const router = express.Router();
const db = require('../db');
const paystack = require('../paystack');
const { sendAdminEmail } = require('../mailer');
const { baseUrl } = require('../baseUrl');
const { recordPayment } = require('../subscriptions');
const bundle = require('../bundle');
const paymentFee = require('../paymentFee');

// Mounted before the global body parsers in server.js so req.body here is
// the raw Buffer Paystack's signature is computed over — parsing it as JSON
// first would break signature verification.
router.post('/paystack', express.raw({ type: '*/*' }), async (req, res) => {
  const signature = req.headers['x-paystack-signature'];

  if (!paystack.verifyWebhookSignature(req.body, signature)) {
    return res.status(401).send('Invalid signature');
  }

  let event;
  try {
    event = JSON.parse(req.body.toString('utf8'));
  } catch (err) {
    console.error('Webhook payload was not valid JSON:', err.message);
    return res.sendStatus(400);
  }

  if (event.event !== 'charge.success') return res.sendStatus(200);

  // The work happens BEFORE the reply, not after it. On a serverless host the
  // function can be frozen the moment the response is sent, which used to mean
  // a paid invoice that never got recorded if the customer had closed their
  // browser. Paystack is happy to wait a few seconds; and if this fails, a 500
  // makes Paystack send the event again rather than lose it.
  try {
    const { reference, status, currency, paid_at: paidAt, metadata, fees } = event.data;
    // What was asked for: if the customer chose to bear Paystack's fee, the charge is higher.
    const amount = event.data.requested_amount ?? event.data.amount;
    if (status !== 'success') return res.sendStatus(200);

    // One charge for several invoices: each is recorded on its own, see bundle.js.
    if (bundle.isBundleReference(reference) || (metadata && Array.isArray(metadata.invoice_ids))) {
      await bundle.settleBundle(reference, event.data, { base: baseUrl(req), via: 'paystack', recordPayment });
      return res.sendStatus(200);
    }

    // The reference changes every time a client opens the pay page, so a client
    // who paid the first attempt after starting a second would not match it.
    // The invoice id we put in the metadata does not change.
    let invoice = await db.findByReference(reference);
    if (!invoice && metadata && metadata.invoice_id) invoice = await db.getInvoice(metadata.invoice_id);
    if (!invoice) return res.sendStatus(200); // not one of ours

    // The invoice's balance, which is its full amount unless part of it was already paid.
    const owed = db.invoiceBalance(invoice);
    // Already settled (paid, or paid and since refunded): a repeat of an old event.
    if (invoice.status === 'paid' || invoice.status === 'refunded') return res.sendStatus(200);
    if (!paymentFee.paysExactly(event.data, owed) || (currency && currency !== invoice.currency)) {
      // Real money, wrong amount. Never guess; tell a human.
      await sendAdminEmail({
        subject: `Payment does not match invoice ${invoice.invoice_number}`,
        text:
          `Paystack reported ${(amount / 100).toFixed(2)} ${currency || ''} (reference ${reference}) ` +
          `for ${invoice.invoice_number}, which has ${(owed / 100).toFixed(2)} ${invoice.currency} outstanding` +
          `${paymentFee.feeIn(event.data) ? ` plus a ${(paymentFee.feeIn(event.data) / 100).toFixed(2)} online payment fee` : ''}. ` +
          `The invoice has NOT been marked paid. Check it in your Paystack dashboard.`,
      });
      return res.sendStatus(200);
    }

    await recordPayment(invoice, reference, { base: baseUrl(req), via: 'paystack', paidAt, fees, feeCollected: paymentFee.feeIn(event.data) });
    return res.sendStatus(200);
  } catch (err) {
    console.error('Webhook processing failed:', err.message);
    // Paystack will retry, but a human should know a payment is stuck.
    try {
      await sendAdminEmail({
        subject: 'A Paystack payment could not be recorded',
        text: `Processing a Paystack webhook failed: ${err.message}. Paystack will retry it, and the daily job checks pending payments too. If this repeats, check the logs.`,
      });
    } catch (mailErr) {
      console.error('Could not email the admin about it:', mailErr.message);
    }
    return res.sendStatus(500);
  }
});

module.exports = router;
