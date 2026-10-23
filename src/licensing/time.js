// Date arithmetic for billing periods. Everything is UTC: a subscription that
// renews "on the 20th" renews on the same instant for everyone, whatever the
// server's own timezone happens to be, and tests behave the same on any machine.
const MS_DAY = 24 * 60 * 60 * 1000;

function toDate(value) {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid date: ${value}`);
  return date;
}

function addDays(value, days) {
  return new Date(toDate(value).getTime() + days * MS_DAY);
}

// Calendar months, not 30-day blocks. Clamps to the last day of a shorter
// month (31 Jan + 1 month = 28 Feb), so a renewal never spills into the next
// month and "monthly" always means the same day each month where it can.
function addMonths(value, months) {
  const date = toDate(value);
  const day = date.getUTCDate();
  const target = new Date(
    Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth() + months,
      1,
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds()
    )
  );
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target;
}

const INTERVALS = { monthly: 1, every_2_months: 2, quarterly: 3, every_6_months: 6, yearly: 12 };
const INTERVAL_LABELS = {
  monthly: 'a month',
  every_2_months: 'every 2 months',
  quarterly: 'every 3 months',
  every_6_months: 'every 6 months',
  yearly: 'a year',
  once: 'one time',
};

function addInterval(value, interval) {
  const months = INTERVALS[interval];
  if (!months) throw new Error(`Unknown billing interval: ${interval}`);
  return addMonths(value, months);
}

function daysBetween(from, to) {
  return (toDate(to).getTime() - toDate(from).getTime()) / MS_DAY;
}

// "2026-11-20" -> midnight UTC that day. Anything else is rejected rather than
// guessed at, because a mis-parsed date here is a client billed on the wrong day.
function parseDateInput(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text.trim())) return null;
  const date = new Date(`${text.trim()}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function isoDate(value) {
  return toDate(value).toISOString().slice(0, 10);
}

function lastDayOfMonth(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
}

// The end of a billing period, keeping the subscription's own day of the month: a plan that
// renews on the 31st renews on the 28th in February and on the 31st again in March, instead
// of drifting to the 28th for ever. The anchor only counts while the start date is the
// anchor itself or a month end it was squeezed onto; a date set by hand starts a new rhythm.
function addIntervalOnDay(value, interval, anchorDay) {
  const start = toDate(value);
  const end = addInterval(start, interval);
  const anchor = Number(anchorDay) || 0;
  const startDay = start.getUTCDate();
  const squeezed = startDay === lastDayOfMonth(start) && anchor > startDay;
  if (!anchor || (startDay !== anchor && !squeezed)) return end;
  const day = Math.min(anchor, lastDayOfMonth(end));
  end.setUTCDate(day);
  return end;
}

module.exports = { MS_DAY, INTERVALS, INTERVAL_LABELS, addIntervalOnDay, toDate, addDays, addMonths, addInterval, daysBetween, parseDateInput, isoDate };
