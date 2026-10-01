function requireAdmin(req, res, next) {
  if (req.session && req.session.isAdmin) return next();
  return res.redirect('/admin/login');
}

// Admin and client sessions share the same cookie (set as a fresh object on
// each login, never merged), so a session is exactly one or the other —
// never both at once.
function requireClient(req, res, next) {
  if (req.session && req.session.clientId) return next();
  return res.redirect('/portal/login');
}

module.exports = { requireAdmin, requireClient };
