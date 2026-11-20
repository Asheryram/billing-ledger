// What needs doing, in one list, most urgent first: the home page's "To do".
// Built only from what the other pages already know; nothing new is stored.
const db = require('./db');
const store = require('./subscriptionStore');
const { providerBills } = require('./runningCosts');
const { describe, priceReviews } = require('./subscriptions');

const DAY_MS = 24 * 60 * 60 * 1000;
const { fmtDate } = require('./format');
const isoDay = (value) => fmtDate(new Date(value));
const owedOn = (invoice) => Math.max(0, Number(invoice.amount) - (Number(invoice.amount_paid) || 0));

// Each item: urgency (1 now, 2 soon, 3 coming up), title, detail, amount and currency (or
// null), and the link and button that deal with it.
async function todoList(now = new Date()) {
  const items = [];
  const nowMs = now.getTime();

  // Unpaid invoices: overdue, or due within the week.
  const pending = await db.listInvoices({ status: 'pending' });
  const subsWithOpenInvoice = new Set();
  for (const invoice of pending) {
    if (invoice.subscription_id) subsWithOpenInvoice.add(invoice.subscription_id);
    if (!invoice.due_date) continue;
    const due = new Date(invoice.due_date).getTime();
    const what = [invoice.client_name, invoice.description].filter(Boolean).join(' · ');
    if (due < nowMs) {
      const late = Math.floor((nowMs - due) / DAY_MS);
      items.push({
        urgency: 1,
        title: `${invoice.invoice_number} is overdue${late > 0 ? `, ${late} day${late === 1 ? '' : 's'}` : ''}`,
        detail: `${what}. Was due ${isoDay(due)}.`,
        amount: owedOn(invoice),
        currency: invoice.currency,
        link: `/admin/invoices/${invoice.id}`,
        action: 'Open',
      });
    } else if (due - nowMs <= 7 * DAY_MS) {
      items.push({
        urgency: 2,
        title: `${invoice.invoice_number} is due ${isoDay(due)}`,
        detail: what,
        amount: owedOn(invoice),
        currency: invoice.currency,
        link: `/admin/invoices/${invoice.id}`,
        action: 'Open',
      });
    }
  }

  // The client has paid; now the provider has to be paid.
  for (const invoice of await db.listPassOnWaiting()) {
    items.push({
      urgency: 2,
      title: `Pay the provider for ${invoice.description || invoice.invoice_number}`,
      detail: `${invoice.client_name} paid ${invoice.invoice_number} on ${isoDay(invoice.paid_at)}.`,
      amount: null,
      currency: invoice.currency,
      link: '/admin/running-costs',
      action: 'Tick off',
    });
  }
  for (const bill of await providerBills(now)) {
    if (bill.days > 7) continue;
    items.push({
      urgency: bill.days < 0 ? 1 : 2,
      title: `${bill.sub.provider_name || 'Provider'} bill ${bill.days < 0 ? 'is overdue' : `due ${bill.due}`}`,
      detail: `${bill.sub.client_name} / ${bill.sub.plan_name}${bill.covered ? '' : '. The client has not paid you for it yet.'}`,
      amount: bill.cost,
      currency: bill.sub.currency,
      link: '/admin/running-costs',
      action: 'Mark paid',
    });
  }

  // Renewal invoices about to go out on their own: check the price while it can still change.
  const reviewing = new Set();
  for (const review of await priceReviews(now)) {
    const { sub } = review;
    reviewing.add(sub.id);
    const money2 = (v) => (v / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const keep = review.margin === null ? '' : review.margin < 0
      ? ` You would lose ${money2(-review.margin)} on it: your provider last cost ${money2(review.cost)}.`
      : ` You keep ${money2(review.margin)} after the provider (${money2(review.cost)}).`;
    items.push({
      urgency: review.margin !== null && review.margin < 0 ? 1 : review.thin ? 2 : 3,
      title: `Check the ${sub.project_name || sub.plan_name} price: invoice goes out ${isoDay(review.invoiceOn)}`,
      detail: `${sub.client_name}.${review.changeScheduled ? ' Your new price is already set.' : ''}${keep}`,
      amount: review.billed,
      currency: sub.currency,
      link: `/admin/subscriptions/${sub.id}#change-price`,
      action: 'Review',
    });
  }

  // Subscriptions without an open invoice (one with an invoice is listed above already).
  for (const sub of await store.listSubscriptions()) {
    if (subsWithOpenInvoice.has(sub.id) || reviewing.has(sub.id)) continue;
    const view = describe(sub, now);
    if (view.exempt || view.ended) continue;
    const who = `${sub.client_name}${sub.project_name ? ` / ${sub.project_name}` : ''}`;
    if (view.stage !== 'active') {
      items.push({
        urgency: 1,
        title: `${sub.plan_name}: ${view.label}`,
        detail: `${who}. No invoice is open for it; send one from the subscription.`,
        amount: Number(sub.amount),
        currency: sub.currency,
        link: `/admin/subscriptions/${sub.id}`,
        action: 'Open',
      });
    } else if (view.daysUntilDue <= 7) {
      items.push({
        urgency: 3,
        title: `${sub.plan_name} renews ${isoDay(view.dueAt)}`,
        detail: `${who}. Its invoice goes out on its own.`,
        amount: Number(sub.amount),
        currency: sub.currency,
        link: `/admin/subscriptions/${sub.id}`,
        action: 'Open',
      });
    }
  }

  const unsent = await db.listUnsentEmails(50);
  if (unsent.length > 0) {
    items.push({
      urgency: 2,
      title: `${unsent.length} email${unsent.length === 1 ? '' : 's'} could not be sent`,
      detail: 'The daily job tries them again. If this stays, check the mail settings.',
      amount: null,
      currency: null,
      link: '/admin/reports',
      action: 'See',
    });
  }

  return items.sort((a, b) => a.urgency - b.urgency);
}

module.exports = { todoList };
