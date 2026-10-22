// Text and WhatsApp reminders, through whichever provider is set up. Off until one is:
// every function here returns false and sends nothing when the settings are missing.
//
//   SMS_PROVIDER=hubtel   HUBTEL_CLIENT_ID, HUBTEL_CLIENT_SECRET, SMS_FROM (sender name)
//   SMS_PROVIDER=twilio   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, SMS_FROM (a number, or
//                         whatsapp:+1... to send on WhatsApp)
//   SMS_PROVIDER=webhook  SMS_WEBHOOK_URL (gets POST {to, message}), SMS_WEBHOOK_TOKEN optional
//
// Numbers are taken as given; international format (+233...) works with every provider.

function configured() {
  const provider = (process.env.SMS_PROVIDER || '').toLowerCase();
  if (provider === 'hubtel') return Boolean(process.env.HUBTEL_CLIENT_ID && process.env.HUBTEL_CLIENT_SECRET && process.env.SMS_FROM);
  if (provider === 'twilio') return Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.SMS_FROM);
  if (provider === 'webhook') return Boolean(process.env.SMS_WEBHOOK_URL);
  return false;
}

function numbers(text) {
  return String(text || '')
    .split(/[\s,;]+/)
    .map((n) => n.trim())
    .filter((n) => /^\+?[0-9]{8,15}$/.test(n));
}

async function sendOne(to, message, fetchImpl = fetch) {
  const provider = (process.env.SMS_PROVIDER || '').toLowerCase();
  if (provider === 'hubtel') {
    const url = new URL('https://smsc.hubtel.com/v1/messages/send');
    url.search = new URLSearchParams({
      clientid: process.env.HUBTEL_CLIENT_ID,
      clientsecret: process.env.HUBTEL_CLIENT_SECRET,
      from: process.env.SMS_FROM,
      to,
      content: message,
    }).toString();
    const res = await fetchImpl(url);
    return res.ok;
  }
  if (provider === 'twilio') {
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const from = process.env.SMS_FROM;
    const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ From: from, To: from.startsWith('whatsapp:') ? `whatsapp:${to}` : to, Body: message }).toString(),
    });
    return res.ok;
  }
  if (provider === 'webhook') {
    const res = await fetchImpl(process.env.SMS_WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.SMS_WEBHOOK_TOKEN ? { Authorization: `Bearer ${process.env.SMS_WEBHOOK_TOKEN}` } : {}),
      },
      body: JSON.stringify({ to, message }),
    });
    return res.ok;
  }
  return false;
}

// Sends to every number in the list; true if at least one went. Never throws: a text that
// fails must not stop the email or the rest of the daily job.
async function sendSms({ to, message }, { fetchImpl } = {}) {
  if (!configured()) return false;
  const list = numbers(to);
  if (!list.length) return false;
  let any = false;
  for (const number of list) {
    try {
      if (await sendOne(number, message.slice(0, 459), fetchImpl)) any = true;
    } catch (err) {
      console.error(`SMS to ${number} failed:`, err.message);
    }
  }
  return any;
}

module.exports = { sendSms, configured, numbers };
