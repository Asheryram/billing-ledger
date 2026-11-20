// Paying several invoices at once: one Paystack charge for all of them, and each invoice
// then recorded as paid on its own, with its own receipt, exactly as if it had been paid
// alone. Nothing new is stored about the bundle itself: every invoice in it carries the
// bundle's reference as its `last_reference`, and the charge's metadata lists their ids.
const db = require('./db');
const { sendAdminEmail } = require('./mailer');
const paymentFee = require('./paymentFee');

const BUNDLE_PREFIX = 'BUNDLE-';
const MAX_INVOICES = 20;

const isBundleReference = (reference) => typeof reference === 'string' && reference.startsWith(BUNDLE_PREFIX);

function parseIds(raw) {
  const ids = String(raw || '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => /^[0-9a-zA-Z_-]{4,64}$/.test(id));
  return [...new Set(ids)].slice(0, MAX_INVOICES);
}

// The invoices that can be paid together: open, with something owed, one client, one
// currency. Anything else is left out and said so, never charged by surprise.
async function payable(ids) {
  const found = (await Promise.all(ids.map((id) => db.getInvoice(id)))).filter(Boolean);
  const open = found.filter((invoice) => invoice.status === 'pending' && db.invoiceBalance(invoice) > 0);
  if (open.length === 0) return { invoices: [], total: 0, currency: null, skipped: found.length };
  const first = open[0];
  const invoices = open.filter(
    (invoice) => invoice.currency === first.currency && (invoice.client_id || invoice.client_email) === (first.client_id || first.client_email)
  );
  return {
    invoices,
    total: invoices.reduce((sum, invoice) => sum + db.invoiceBalance(invoice), 0),
    currency: first.currency,
    skipped: found.length - invoices.length,
  };
}

// Paystack's fee on the one charge, shared out by each invoice's part of it (the last one
// takes the odd pesewa), so each invoice's own fee line adds up to the real fee.
function shareFees(fees, balances) {
  const total = balances.reduce((sum, b) => sum + b, 0);
  if (!(fees > 0) || !(total > 0)) return balances.map(() => 0);
  let given = 0;
  return balances.map((balance, index) => {
    if (index === balances.length - 1) return fees - given;
    const share = Math.floor((fees * balance) / total);
    given += share;
    return share;
  });
}

// A successful bundle charge: record each invoice in it. Safe to run more than once, from
// the browser's return, the webhook and the daily check alike: an invoice already paid by
// this same charge counts towards what was expected but is not recorded again.
async function settleBundle(reference, data, { base, via = 'paystack', recordPayment }) {
  if (!data || data.status !== 'success') return { settled: false };
  const metaIds = data.metadata && Array.isArray(data.metadata.invoice_ids) ? data.metadata.invoice_ids : [];
  const byRef = await db.findAllByReference(reference);
  const ids = [...new Set([...byRef.map((invoice) => invoice.id), ...metaIds])];
  const invoices = (await Promise.all(ids.map((id) => db.getInvoice(id)))).filter(Boolean);

  const ours = invoices.filter(
    (invoice) => invoice.status === 'pending' || (invoice.status === 'paid' && invoice.paystack_reference === reference)
  );
  const pending = ours.filter((invoice) => invoice.status === 'pending');
  if (pending.length === 0) return { settled: true, invoices: ours };

  const expected = ours.reduce((sum, invoice) => sum + db.invoiceBalance(invoice), 0);
  const asked = data.requested_amount ?? data.amount;
  const currencyOk = !data.currency || ours.every((invoice) => invoice.currency === data.currency);
  if (!paymentFee.paysExactly(data, expected) || !currencyOk) {
    await sendAdminEmail({
      subject: `A payment for several invoices does not match (${reference})`,
      text:
        `Paystack reported ${(asked / 100).toFixed(2)} ${data.currency || ''} (reference ${reference}) for ` +
        `${ours.map((invoice) => invoice.invoice_number).join(', ')}, which come to ${(expected / 100).toFixed(2)} now. ` +
        'None of them has been marked paid. Check Paystack and record them by hand if it is right.',
    });
    return { settled: false, mismatch: true, invoices: ours };
  }

  const balances = pending.map((invoice) => db.invoiceBalance(invoice));
  const fees = shareFees(Number(data.fees) || 0, balances);
  // The online payment fee the client paid, shared out the same way.
  const collected = shareFees(paymentFee.feeIn(data), balances);
  for (const [index, invoice] of pending.entries()) {
    await recordPayment(invoice, reference, { base, via, paidAt: data.paid_at, fees: fees[index], feeCollected: collected[index] });
  }
  return { settled: true, invoices: await Promise.all(ours.map((invoice) => db.getInvoice(invoice.id))) };
}

module.exports = { BUNDLE_PREFIX, MAX_INVOICES, isBundleReference, parseIds, payable, shareFees, settleBundle };
