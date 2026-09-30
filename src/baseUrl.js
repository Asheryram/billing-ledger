// Infers this app's own public URL from the incoming request instead of a
// hardcoded env var, so the same code works unchanged on whatever host it's
// deployed to. Requires app.set('trust proxy', true) in server.js so
// req.protocol reflects X-Forwarded-Proto behind a reverse proxy.
function baseUrl(req) {
  return `${req.protocol}://${req.get('host')}`;
}

module.exports = { baseUrl };
