const express = require('express');
const router = express.Router();
const db = require('../db');
const paystack = require('../paystack');
const { sendAdminEmail } = require('../mailer');

// Mounted before the global body parsers in server.js so req.body here is
// the raw Buffer Paystack's signature is computed over — parsing it as JSON
// first would break signature verification.
router.post('/paystack', express.raw({ type: '*/*' }), async (req, res) => {
  const signature = req.headers['x-paystack-signature'];

  if (!paystack.verifyWebhookSignature(req.body, signature)) {
    return res.status(401).send('Invalid signature');
  }

  // Acknowledge immediately; Paystack retries if it doesn't get a fast 200.
  res.sendStatus(200);

  let event;
  try {
    event = JSON.parse(req.body.toString('utf8'));
  } catch (err) {
    console.error('Webhook payload was not valid JSON:', err.message);
    return;
  }

  if (event.event === 'charge.success') {
    const { reference, amount, status } = event.data;
    const invoice = await db.findByReference(reference);
    if (invoice && status === 'success' && amount === invoice.amount) {
      const justPaid = await db.markPaid(invoice.id, reference);
      if (justPaid) {
        sendAdminEmail({
          subject: `Invoice ${invoice.invoice_number} paid`,
          text: `${invoice.invoice_number} — ${(invoice.amount / 100).toFixed(2)} ${invoice.currency} from ${invoice.client_name}, paid via Paystack (webhook).`,
        });
      }
    }
  }
});

module.exports = router;
