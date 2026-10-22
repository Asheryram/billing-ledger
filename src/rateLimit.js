// A simple fixed-window limit per key (an IP, an IP and a path). Kept in memory: on a
// serverless host each instance counts on its own, which still stops one caller hammering
// an endpoint, and the database is never touched to do it. The admin login keeps its own
// stricter, database-backed limit.
function rateLimit({ windowMs, max, key = (req) => req.ip, message = 'Too many requests. Please slow down.' }) {
  const hits = new Map();
  return function limit(req, res, next) {
    const now = Date.now();
    const id = key(req);
    let entry = hits.get(id);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(id, entry);
    }
    entry.count += 1;
    if (hits.size > 10000) {
      for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    }
    if (entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: 'rate_limited', message });
    }
    next();
  };
}

module.exports = { rateLimit };
