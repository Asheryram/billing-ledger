// Dates for reading ("1 Dec 2026"), taken from the stored calendar day so no time zone
// can move them. Form inputs keep the ISO day; this is only for display.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function fmtDate(value) {
  const text = value instanceof Date ? value.toISOString() : value ? String(value) : '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : '—';
}

module.exports = { fmtDate };
