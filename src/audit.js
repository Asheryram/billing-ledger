// Records every change made in the admin area: who, when, from where, and what was sent.
// Read-only requests are not recorded; passwords and secrets never are.
const db = require('./db');

const HIDDEN = /pass|secret|token|key|code/i;

function cleanBody(body) {
  if (!body || typeof body !== 'object') return null;
  const out = {};
  for (const [key, value] of Object.entries(body)) {
    out[key] = HIDDEN.test(key) ? '[hidden]' : String(value).slice(0, 300);
  }
  const text = JSON.stringify(out);
  return text === '{}' ? null : text.slice(0, 2000);
}

function auditAdminChanges(req, res, next) {
  if (req.method !== 'POST') return next();
  const path = req.originalUrl.split('?')[0];
  const detail = cleanBody(req.body);
  res.on('finish', () => {
    // A failed login is recorded too: that is exactly what an audit log is for.
    const actor = req.session && req.session.isAdmin ? req.session.actor || 'owner' : 'anonymous';
    db.addAudit({
      actor,
      ip: req.ip,
      method: req.method,
      path,
      status: res.statusCode,
      detail: path.endsWith('/login') ? null : detail,
    }).catch((err) => console.error('Could not write the audit log:', err.message));
  });
  next();
}

module.exports = { auditAdminChanges, cleanBody };
