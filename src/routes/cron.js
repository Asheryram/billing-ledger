const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const service = require('../subscriptions');
const { baseUrl } = require('../baseUrl');

// Compared as hashes so the comparison takes the same time whatever is guessed.
function secretMatches(given, expected) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

// Called once a day by the host's scheduler (Vercel Cron sends
// `Authorization: Bearer $CRON_SECRET` on its own when CRON_SECRET is set).
//
//   /cron/daily                      the real run
//   /cron/daily?dry=1                says what it would do, changes nothing
//   /cron/daily?dry=1&asOf=2026-12-01  the same, pretending today is that date
//
// A dry run is the only way to pretend it is another day: running the real job
// for a made-up date would send real emails and change real records.
router.get('/daily', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ error: 'cron_not_configured' });

  const given = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!secretMatches(given, secret)) return res.status(401).json({ error: 'unauthorized' });

  const dryRun = req.query.dry === '1';
  let now = new Date();
  if (req.query.asOf) {
    if (!dryRun) return res.status(400).json({ error: 'asOf_requires_dry_run' });
    now = new Date(`${req.query.asOf}T00:00:00.000Z`);
    if (Number.isNaN(now.getTime())) return res.status(400).json({ error: 'bad_asOf_date' });
  }

  try {
    res.json(await service.runDailyRecorded({ now, base: baseUrl(req), dryRun, scheduled: true }));
  } catch (err) {
    console.error('Daily subscription job failed:', err);
    res.status(500).json({ error: 'job_failed', message: err.message });
  }
});

module.exports = router;
