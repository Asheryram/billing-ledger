// A fee added when a client pays online through Paystack, to cover what Paystack keeps.
// The invoice stays at the price you set; only an online payment adds the fee, so cash,
// bank transfers and Mobile Money recorded by hand pay the plain price.
//
// ONLINE_PAYMENT_FEE_PERCENT=2 adds 2% (500.00 -> 510.00). Blank or 0: no fee.
//
// The fee for each charge is written into the charge's metadata when it starts, and every
// check afterwards (the browser coming back, the webhook, the daily job) reads it from
// there. So a payment started before the setting changed is still matched exactly.

function feePercent() {
  const n = parseFloat(process.env.ONLINE_PAYMENT_FEE_PERCENT);
  return Number.isFinite(n) && n > 0 && n <= 10 ? n : 0;
}

// The fee on an amount in the smallest unit (pesewas/cents), rounded to the nearest one.
function feeFor(amount, percent = feePercent()) {
  if (!(amount > 0) || !(percent > 0)) return 0;
  return Math.round((amount * percent) / 100);
}

function metadataOf(data) {
  let metadata = data && data.metadata;
  if (typeof metadata === 'string') {
    try {
      metadata = JSON.parse(metadata);
    } catch {
      metadata = null;
    }
  }
  return metadata && typeof metadata === 'object' ? metadata : {};
}

// The fee this charge carried, as we set it when starting it (0 for older charges).
function feeIn(data) {
  const fee = Number(metadataOf(data).payment_fee);
  return Number.isInteger(fee) && fee > 0 ? fee : 0;
}

// Whether a verified charge paid exactly `owed` plus the fee it was started with.
function paysExactly(data, owed) {
  const asked = data.requested_amount ?? data.amount;
  return asked === owed + feeIn(data);
}

// One line for emails and messages with a pay link, so the fee is never a surprise.
function feeNote() {
  const percent = feePercent();
  return percent ? ` Paying online (card or Mobile Money) adds a ${percent}% payment fee; paying us directly by bank transfer or cash does not.` : '';
}

module.exports = { feePercent, feeFor, feeIn, paysExactly, metadataOf, feeNote };
