const express = require('express');
const router = express.Router();
const store = require('../subscriptionStore');
const service = require('../subscriptions');
const { loadPrivateKey, signToken } = require('../licensing/token');
const { baseUrl } = require('../baseUrl');
const { rateLimit } = require('../rateLimit');

// An app checks in about once an hour; this is far above that, and only stops a flood.
router.use(rateLimit({ windowMs: 60 * 1000, max: 60, key: (req) => `${req.ip} ${req.path}` }));

// What a client app asks, over and over: "what is my status?". The answer is a
// signed token, so the client can check it came from here and wasn't edited,
// but cannot make one of its own.
//
// The answer is about ONE project, the app that is asking: all of its subscriptions
// and every invoice still waiting, and where it stands overall. Another project of
// the same client has its own key and its own answer, and is never affected.
//
// Public on purpose (the client app has no login here), which is why it reveals
// almost nothing: the key it takes is an identifier and not a secret, an
// unknown key gets the same answer as a mistyped one, and the token holds only
// the stage, the dates and what is owed.
router.get('/:appKey', async (req, res) => {
  res.set('Cache-Control', 'no-store');

  const privateKey = loadPrivateKey();
  if (!privateKey) return res.status(503).json({ error: 'licensing_not_configured' });

  if (!/^app_[0-9a-f]{24}$/.test(req.params.appKey)) return res.status(404).json({ error: 'unknown_app' });
  const project = await store.getProjectByAppKey(req.params.appKey);
  if (!project) return res.status(404).json({ error: 'unknown_app' });

  const now = new Date();
  const [subs, invoices] = await Promise.all([store.listSubscriptionsForProject(project.id), store.listOpenInvoicesForProject(project.id)]);
  const payload = service.licensePayload(project, { subs, invoices, now, base: baseUrl(req) });

  // Noting that the app checked in is a convenience; failing to write it must
  // never stop the app getting its answer.
  try {
    await store.touchProjectSeen(project.id, { version: typeof req.query.v === 'string' ? req.query.v : '', stage: payload.stage, now });
  } catch (err) {
    console.error('Could not record licence check-in:', err.message);
  }

  res.json({ token: signToken(payload, privateKey) });
});

module.exports = router;
