// Who can sign in to the admin area, and how: the second step of signing in (an
// authenticator code), each person's own sign-in settings, and the owner's list of people.
const express = require('express');
const router = express.Router();
const db = require('../db');
const totp = require('../totp');
const { requireAdmin, roleOf } = require('../middleware/auth');
const { hashPassword, verifyPassword } = require('../password');
const { sendAdminEmail } = require('../mailer');

const businessName = () => process.env.BUSINESS_NAME || 'Your Business';
const viewVars = (extra = {}) => ({ businessName: businessName(), currency: process.env.DEFAULT_CURRENCY || 'GHS', ...extra });
const PENDING_MINUTES = 5;
const CODE_ATTEMPT_LIMIT = 10;

// Signing in, once every step is done. A fresh session object, never merged with the old one.
function signIn(req, identity) {
  req.session = { isAdmin: true, role: identity.role, actor: identity.actor, userId: identity.id || null, sv: identity.sv || 1 };
}

// Who is signed in, with their two-factor settings.
async function currentAccount(req) {
  if (req.session.userId) {
    const user = await db.getAdminUser(req.session.userId);
    return user ? { kind: 'user', id: user.id, email: user.email, name: user.name, role: user.role, secret: user.totp_secret, lastCounter: user.totp_last_counter } : null;
  }
  const owner = await db.getOwnerSecurity();
  return { kind: 'owner', id: null, email: 'owner', name: 'Owner', role: 'owner', secret: owner.totp_secret, lastCounter: owner.totp_last_counter };
}

async function saveCounter(account, counter) {
  if (account.kind === 'user') await db.setAdminUserTotpCounter(account.id, counter);
  else await db.setOwnerTotpCounter(counter);
}

// ---------------------------------------------------------------- the second step

router.get('/login/2fa', (req, res) => {
  if (!req.session || !req.session.pending2fa) return res.redirect('/admin/login');
  res.render('login-2fa', viewVars({ error: null }));
});

router.post('/login/2fa', async (req, res) => {
  const pending = req.session && req.session.pending2fa;
  if (!pending || Date.now() - pending.at > PENDING_MINUTES * 60 * 1000) {
    req.session = null;
    return res.redirect('/admin/login');
  }
  if ((await db.countRecentLoginAttempts(req.ip, 15)) >= CODE_ATTEMPT_LIMIT) {
    return res.status(429).render('login-2fa', viewVars({ error: 'Too many attempts. Please try again in a few minutes.' }));
  }
  const attemptId = await db.recordLoginAttempt(req.ip);

  const account = pending.kind === 'user' ? await db.getAdminUser(pending.id) : await db.getOwnerSecurity();
  if (!account || account.disabled) {
    req.session = null;
    return res.redirect('/admin/login');
  }
  const counter = totp.verify(account.totp_secret, req.body.code, { lastCounter: account.totp_last_counter });
  if (counter === null) return res.render('login-2fa', viewVars({ error: 'That code is not right, or was already used. Try the next one.' }));
  await saveCounter({ kind: pending.kind, id: pending.id }, counter);
  await db.forgetLoginAttempt(attemptId); // a right code is not held against the IP

  signIn(req, { ...pending, sv: (await db.getSessionVersion(pending.kind === 'user' ? pending.id : null)).session_version });
  sendAdminEmail({ subject: 'New admin login', text: `${pending.actor} signed in to the admin panel from IP ${req.ip}, with a two-factor code.` });
  res.redirect('/admin');
});

// ---------------------------------------------------------------- your own sign-in settings

router.get('/account', requireAdmin, async (req, res) => {
  const account = await currentAccount(req);
  if (!account) return res.redirect('/admin/logout');
  const setup = req.session.pendingTotp
    ? { secret: req.session.pendingTotp, url: totp.otpauthUrl(req.session.pendingTotp, account.email, businessName()) }
    : null;
  res.render('account', viewVars({ account, setup, role: roleOf(req), msg: req.query.msg || '', err: req.query.err || '' }));
});

const back = (res, { msg, err }) => res.redirect(`/admin/account?${err ? `err=${encodeURIComponent(err)}` : `msg=${encodeURIComponent(msg)}`}`);

router.post('/account/2fa/start', requireAdmin, (req, res) => {
  req.session.pendingTotp = totp.generateSecret();
  res.redirect('/admin/account');
});

router.post('/account/2fa/confirm', requireAdmin, async (req, res) => {
  const account = await currentAccount(req);
  const secret = req.session.pendingTotp;
  if (!account || !secret) return back(res, { err: 'Start again.' });
  const counter = totp.verify(secret, req.body.code);
  if (counter === null) return back(res, { err: 'That code did not match. Check the time on your phone and try the next code.' });
  if (account.kind === 'user') await db.setAdminUserTotp(account.id, secret);
  else await db.setOwnerTotp(secret);
  await saveCounter(account, counter);
  delete req.session.pendingTotp;
  sendAdminEmail({ subject: 'Two-factor sign-in turned on', text: `Two-factor sign-in was turned on for ${account.email}.` });
  back(res, { msg: 'Two-factor sign-in is on. You will be asked for a code each time you sign in.' });
});

router.post('/account/2fa/off', requireAdmin, async (req, res) => {
  const account = await currentAccount(req);
  if (!account || !account.secret) return back(res, { err: 'It is not on.' });
  const counter = totp.verify(account.secret, req.body.code, { lastCounter: account.lastCounter });
  if (counter === null) return back(res, { err: 'Enter a current code to turn it off.' });
  if (account.kind === 'user') await db.setAdminUserTotp(account.id, null);
  else await db.setOwnerTotp(null);
  sendAdminEmail({ subject: 'Two-factor sign-in turned off', text: `Two-factor sign-in was turned off for ${account.email} from IP ${req.ip}.` });
  back(res, { msg: 'Two-factor sign-in is off.' });
});

router.post('/account/password', requireAdmin, async (req, res) => {
  const account = await currentAccount(req);
  const { current, password, confirmPassword } = req.body;
  if (!password || password.length < 10) return back(res, { err: 'Use at least 10 characters.' });
  if (password !== confirmPassword) return back(res, { err: 'The two new passwords do not match.' });
  const stored = account.kind === 'user' ? (await db.getAdminUser(account.id)).password_hash : await db.getAdminPasswordHash();
  if (!verifyPassword(current || '', stored)) return back(res, { err: 'Your current password is not right.' });
  if (account.kind === 'user') await db.setAdminUserPassword(account.id, hashPassword(password));
  else await db.setAdminPasswordHash(hashPassword(password));
  // Signed out everywhere else; this session carries on.
  await db.bumpSessionVersion(account.kind === 'user' ? account.id : null);
  req.session.sv = (await db.getSessionVersion(account.kind === 'user' ? account.id : null)).session_version;
  sendAdminEmail({ subject: 'Admin password changed', text: `The password for ${account.email} was changed from IP ${req.ip}.` });
  back(res, { msg: 'Password changed.' });
});

// ---------------------------------------------------------------- people (owner only)

router.get('/users', requireAdmin, async (req, res) => {
  res.render('users', viewVars({ users: await db.listAdminUsers(), roles: db.ADMIN_ROLES, msg: req.query.msg || '', err: req.query.err || '' }));
});

const usersBack = (res, { msg, err }) => res.redirect(`/admin/users?${err ? `err=${encodeURIComponent(err)}` : `msg=${encodeURIComponent(msg)}`}`);

router.post('/users', requireAdmin, async (req, res) => {
  const { email, name, role, password } = req.body;
  if (!password || password.length < 10) return usersBack(res, { err: 'Give them a starting password of at least 10 characters.' });
  try {
    const user = await db.createAdminUser({ email, name, role, passwordHash: hashPassword(password) });
    sendAdminEmail({ subject: 'Admin user added', text: `${user.email} can now sign in to the admin panel as ${user.role}.` });
    usersBack(res, { msg: `${user.email} added as ${user.role}. Send them the starting password yourself; they can change it under Account.` });
  } catch (err) {
    usersBack(res, { err: err.message });
  }
});

router.post('/users/:id', requireAdmin, async (req, res) => {
  const user = await db.getAdminUser(req.params.id);
  if (!user) return usersBack(res, { err: 'Not found.' });
  try {
    if (req.body.action === 'role') await db.updateAdminUser(user.id, { role: req.body.role });
    if (req.body.action === 'disable') {
      await db.updateAdminUser(user.id, { disabled: true });
      await db.bumpSessionVersion(user.id);
    }
    if (req.body.action === 'enable') await db.updateAdminUser(user.id, { disabled: false });
    if (req.body.action === 'reset-2fa') await db.setAdminUserTotp(user.id, null);
    if (req.body.action === 'password') {
      if (!req.body.password || req.body.password.length < 10) return usersBack(res, { err: 'At least 10 characters.' });
      await db.setAdminUserPassword(user.id, hashPassword(req.body.password));
      await db.bumpSessionVersion(user.id);
    }
  } catch (err) {
    return usersBack(res, { err: err.message });
  }
  usersBack(res, { msg: `Saved for ${user.email}.` });
});

module.exports = router;
module.exports.signIn = signIn;
