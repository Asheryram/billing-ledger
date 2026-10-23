const crypto = require('crypto');

const API_BASE = 'https://api.paystack.co';

function secretKey() {
  const key = process.env.PAYSTACK_SECRET_KEY;
  if (!key) throw new Error('PAYSTACK_SECRET_KEY is not set');
  return key;
}

async function initializeTransaction({ email, amount, currency, reference, callback_url, metadata }) {
  const res = await fetch(`${API_BASE}/transaction/initialize`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secretKey()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ email, amount, currency, reference, callback_url, metadata }),
  });
  const data = await res.json();
  if (!res.ok || !data.status) {
    throw new Error(data.message || 'Failed to initialize Paystack transaction');
  }
  return data.data; // { authorization_url, access_code, reference }
}

async function verifyTransaction(reference) {
  const res = await fetch(`${API_BASE}/transaction/verify/${encodeURIComponent(reference)}`, {
    headers: { Authorization: `Bearer ${secretKey()}` },
  });
  const data = await res.json();
  if (!res.ok || !data.status) {
    throw new Error(data.message || 'Failed to verify Paystack transaction');
  }
  return data.data; // { status, amount, reference, ... }
}

// Gives money back on a successful transaction (all of it, or part, in the smallest unit).
async function refundTransaction(reference, amount) {
  const res = await fetch(`${API_BASE}/refund`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secretKey()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ transaction: reference, amount }),
  });
  const data = await res.json();
  if (!res.ok || !data.status) throw new Error(data.message || 'Failed to refund Paystack transaction');
  return data.data;
}

function verifyWebhookSignature(rawBody, signature) {
  if (!signature) return false;
  const hash = crypto.createHmac('sha512', secretKey()).update(rawBody).digest('hex');
  const a = Buffer.from(hash);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { initializeTransaction, verifyTransaction, refundTransaction, verifyWebhookSignature };
