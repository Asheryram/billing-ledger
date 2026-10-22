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

// What each role may do in the admin area, checked on every request under /admin.
//   owner    everything
//   finance  all billing work; not the people who can sign in
//   viewer   look at anything; change nothing (except their own sign-in settings)
// A session from before roles existed is the owner's: that was the only way in.
const ALWAYS_OPEN = /^\/(login|logout|forgot-password|reset-password|account)(\/|$)/;

function roleOf(req) {
  return (req.session && req.session.role) || 'owner';
}

function roleAllows(role, method, path) {
  if (ALWAYS_OPEN.test(path)) return true;
  if (role === 'owner') return true;
  if (/^\/users(\/|$)/.test(path)) return false;
  if (role === 'finance') return true;
  if (role === 'viewer') return method === 'GET' || method === 'HEAD';
  return false;
}

function enforceRole(req, res, next) {
  if (!req.session || !req.session.isAdmin) return next(); // requireAdmin deals with it
  if (roleAllows(roleOf(req), req.method, req.path)) return next();
  res.status(403).send('Your role does not allow this. Ask the owner if you need it.');
}

module.exports = { requireAdmin, requireClient, enforceRole, roleAllows, roleOf };
