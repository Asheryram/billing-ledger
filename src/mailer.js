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
//
// Returns true only when the message was actually handed to the mail server,
// so a caller that must not lose a message (the reminder job) can tell sent
// from skipped. Callers that don't care can ignore the result.
async function sendEmail({ to, subject, text }, { retrying = false } = {}) {
  if (!to) {
    console.log(`[email skipped: no recipient] ${subject}`);
    return false;
  }

  const transport = getTransport();
  if (!transport) {
    console.log(`[email skipped: SMTP not configured]\nTo: ${to}\nSubject: ${subject}\n\n${text}`);
    return false;
  }

  try {
    await transport.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to,
      subject,
      text,
    });
    return true;
  } catch (err) {
    console.error('Failed to send email:', err.message);
    // Kept so it is retried by the daily job and shows on Reports, instead of vanishing.
    if (!retrying) {
      try {
        await require('./db').recordEmailFailure({ to, subject, text, error: err.message });
      } catch (recordErr) {
        console.error('Could not record the failed email:', recordErr.message);
      }
    }
    return false;
  }
}

function sendAdminEmail({ subject, text }) {
  return sendEmail({ to: process.env.ADMIN_EMAIL, subject, text });
}

module.exports = { sendEmail, sendAdminEmail };
