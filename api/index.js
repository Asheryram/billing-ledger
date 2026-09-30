// Vercel convention: any file under /api becomes a serverless function.
// require()-ing server.js (rather than running it) means its
// `require.main === module` check is false, so it exports the Express app
// instead of calling app.listen() — Vercel invokes the exported app
// directly, once per request.
module.exports = require('../src/server');
