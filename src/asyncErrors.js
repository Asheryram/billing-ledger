// Express 4 does not notice when an async route handler fails: the rejected promise goes
// nowhere, the request hangs, and on a long-running server the whole process can stop.
// This hands any such failure to Express's error handling instead, for every route at
// once. Loaded before the routes are built (see server.js).
const Layer = require('express/lib/router/layer');

if (!Layer.prototype.__asyncErrorsPatched) {
  const original = Layer.prototype.handle_request;
  Layer.prototype.handle_request = function handleRequest(req, res, next) {
    // Error handlers (four arguments) keep their own behaviour.
    if (this.handle.length > 3) return original.call(this, req, res, next);
    try {
      const result = this.handle(req, res, next);
      if (result && typeof result.catch === 'function') result.catch(next);
    } catch (err) {
      next(err);
    }
  };
  Layer.prototype.__asyncErrorsPatched = true;
}

// The last stop for anything that went wrong: logged in full, a plain page for the person.
function errorPage(err, req, res, next) {
  console.error(`${req.method} ${req.originalUrl} failed:`, err);
  if (res.headersSent) return next(err);
  const busy = err && /SQLITE_BUSY|database is locked/i.test(String(err.message));
  res
    .status(busy ? 503 : 500)
    .send(busy ? 'The system is busy for a moment. Please try again.' : 'Something went wrong. Nothing was changed by the failed step; please try again.');
}

module.exports = { errorPage };
