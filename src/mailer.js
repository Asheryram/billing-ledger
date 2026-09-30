const nodemailer = require('nodemailer');

function getTransport() {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) return null;
  const port = Number(process.env.SMTP_PORT) || 587;
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
}

// Never throws — a notification failing to send should never break the
// request that triggered it (a login, a payment, a reset request).
async function sendAdminEmail({ subject, text }) {
  const to = process.env.ADMIN_EMAIL;
  if (!to) {
    console.log(`[email skipped: ADMIN_EMAIL not set] ${subject}`);
    return;
  }

  const transport = getTransport();
  if (!transport) {
    console.log(`[email skipped: SMTP not configured]\nTo: ${to}\nSubject: ${subject}\n\n${text}`);
    return;
  }

  try {
    await transport.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to,
      subject,
      text,
    });
  } catch (err) {
    console.error('Failed to send email:', err.message);
  }
}

module.exports = { sendAdminEmail };
