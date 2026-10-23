// Running costs: what you pay providers (hosting, domains, databases) to keep each client's
// services going. A client's payment for such a service is mostly passed on to the provider;
// only the difference is your earnings.
const db = require('./db');
const store = require('./subscriptionStore');
const { computeStage } = require('./licensing/stage');
const { addInterval, toDate, isoDate, daysBetween } = require('./licensing/time');

// Every provider bill you are responsible for, soonest first, with whether the client has
// already paid you for the period it covers.
async function providerBills(now = new Date()) {
  const subs = await store.listSubscriptions();
  const bills = [];
  for (const sub of subs) {
    if (!(Number(sub.provider_cost) > 0) || Number(sub.client_pays_provider) === 1) continue;
    const info = computeStage(sub, now);
    if (info.ended && info.exempt) continue; // a cancelled service you no longer pay for
    const due = sub.provider_next_due ? toDate(sub.provider_next_due) : toDate(sub.paid_through);
    const days = Math.ceil(daysBetween(now, due));
    // The client has paid you for the period this provider bill covers.
    const covered = toDate(sub.paid_through).getTime() >= due.getTime();
    let state = 'later';
    if (days < 0) state = 'overdue';
    else if (days <= 7) state = 'soon';
    bills.push({
      sub,
      due: isoDate(due),
      days,
      covered,
      state,
      cost: Number(sub.provider_cost),
      margin: Number(sub.amount) - Number(sub.provider_cost),
    });
  }
  return bills.sort((a, b) => a.due.localeCompare(b.due));
}

// You paid the provider for this period: recorded as an expense, and the next due date moves on.
async function payProvider(sub, { amount, note, now = new Date() } = {}) {
  if (!(Number(sub.provider_cost) > 0)) return { ok: false, reason: 'This subscription has no provider cost set.' };
  const paid = Number.isFinite(amount) && amount > 0 ? amount : Number(sub.provider_cost);
  const current = sub.provider_next_due ? toDate(sub.provider_next_due) : toDate(sub.paid_through);
  const nextDue = addInterval(current, sub.billing_interval).toISOString();
  const done = await db.recordProviderPayment({ ...sub, provider_next_due: sub.provider_next_due || null }, { amount: paid, note, paidAt: now, nextDue });
  if (!done) return { ok: false, reason: 'That bill was already marked paid. Reload the page.' };
  await store.addEvent(sub.id, 'provider_paid', `${sub.provider_name || 'Provider'} paid ${(paid / 100).toFixed(2)} ${sub.currency} for the period due ${isoDate(current)}; next due ${isoDate(nextDue)}`);
  return { ok: true, nextDue };
}

module.exports = { providerBills, payProvider };
