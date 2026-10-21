// Signs and verifies licence tokens with Ed25519.
//
// The private key stays here, in this app's environment. A client app only
// ever holds the PUBLIC key, which can check a signature but can't make one,
// so a client can't write itself a longer subscription. A token looks like
// `<payload>.<signature>`, both base64url, nothing secret inside.
const crypto = require('crypto');

const b64u = (buffer) => Buffer.from(buffer).toString('base64url');

// Keys travel through environment variables as base64 of the PEM text, because
// raw PEM contains newlines that env files and dashboards mangle.
function pemFromEnv(value) {
  if (!value) return null;
  const text = value.includes('BEGIN') ? value.replace(/\\n/g, '\n') : Buffer.from(value, 'base64').toString('utf8');
  return text.includes('BEGIN') ? text : null;
}

function loadPrivateKey(env = process.env) {
  const pem = pemFromEnv(env.LICENSE_PRIVATE_KEY);
  return pem ? crypto.createPrivateKey(pem) : null;
}

function publicKeyBase64(privateKey) {
  const pem = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
  return Buffer.from(pem).toString('base64');
}

function generateKeypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
  return {
    privateKeyBase64: Buffer.from(privatePem).toString('base64'),
    publicKeyBase64: Buffer.from(publicPem).toString('base64'),
  };
}

function signToken(payload, privateKey) {
  const body = b64u(JSON.stringify(payload));
  const signature = crypto.sign(null, Buffer.from(body), privateKey);
  return `${body}.${b64u(signature)}`;
}

// Returns the payload, or null for anything that isn't a valid, untampered token.
function verifyToken(token, publicKeyPemOrBase64) {
  try {
    const [body, signature] = String(token).split('.');
    if (!body || !signature) return null;
    const pem = pemFromEnv(publicKeyPemOrBase64);
    if (!pem) return null;
    const ok = crypto.verify(null, Buffer.from(body), crypto.createPublicKey(pem), Buffer.from(signature, 'base64url'));
    return ok ? JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) : null;
  } catch (err) {
    return null;
  }
}

module.exports = { loadPrivateKey, publicKeyBase64, generateKeypair, signToken, verifyToken };
