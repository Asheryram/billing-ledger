// Makes the key pair that signs licences: node scripts/keygen.js
//
// The PRIVATE key goes in this app's environment (.env locally, the host's
// settings in production) and nowhere else. The PUBLIC key goes to every
// client app, and is safe to share: it can check a licence but never make one.
// Nothing is written to disk; copy what is printed.
const crypto = require('crypto');
const { generateKeypair } = require('../src/licensing/token');

const { privateKeyBase64, publicKeyBase64 } = generateKeypair();
const cronSecret = crypto.randomBytes(24).toString('hex');

console.log(`
Add these to this app's environment (.env, and your host's settings):

LICENSE_PRIVATE_KEY=${privateKeyBase64}
CRON_SECRET=${cronSecret}

Keep LICENSE_PRIVATE_KEY secret and keep a copy somewhere safe, like a password
manager. It is never shown again. If it is lost you can make a new pair, but
every client app then needs the new public key.

Give each client app this one (each subscription page also shows it):

LICENSE_PUBLIC_KEY=${publicKeyBase64}
`);
