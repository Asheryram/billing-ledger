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
// request that triggered it (a login, a payment, a client sign-in).
async function sendEmail({ to, subject, text }) {
  if (!to) {
    console.log(`[email skipped: no recipient] ${subject}`);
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

function sendAdminEmail({ subject, text }) {
  return sendEmail({ to: process.env.ADMIN_EMAIL, subject, text });
}

module.exports = { sendEmail, sendAdminEmail };
