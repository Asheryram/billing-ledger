// Infers this app's own public URL from the incoming request instead of a
// hardcoded env var, so the same code works unchanged on whatever host it's
// deployed to. Requires app.set('trust proxy', true) in server.js so
// req.protocol reflects X-Forwarded-Proto behind a reverse proxy.
//
// PUBLIC_URL, when set, always wins: links in emails (sign-in links, password resets, pay
// links) must never be built from a Host header someone else can send.
function baseUrl(req) {
  const fixed = (process.env.PUBLIC_URL || '').trim().replace(/\/$/, '');
  if (fixed) return fixed;
  return `${req.protocol}://${req.get('host')}`;
}

module.exports = { baseUrl };
