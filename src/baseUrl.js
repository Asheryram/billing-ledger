// This app's public address, for links in emails (sign-in links, password resets, pay links).
//
//   1. PUBLIC_URL, when set, always wins.
//   2. Otherwise, on Vercel's production deploy, the project's main address, which Vercel
//      provides itself (VERCEL_PROJECT_PRODUCTION_URL, e.g. svge-billing-ledger.vercel.app).
//      Links then never point at a one-off deployment URL, and need no setting at all.
//   3. Otherwise (local development, preview deploys), the address the request came in on.
function baseUrl(req) {
  const fixed = (process.env.PUBLIC_URL || '').trim().replace(/\/$/, '');
  if (fixed) return fixed;
  const production = (process.env.VERCEL_PROJECT_PRODUCTION_URL || '').trim().replace(/\/$/, '');
  if (process.env.VERCEL_ENV === 'production' && production) {
    return /^https?:\/\//.test(production) ? production : `https://${production}`;
  }
  return `${req.protocol}://${req.get('host')}`;
}

module.exports = { baseUrl };
