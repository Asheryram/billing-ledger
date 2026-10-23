// Runs the daily subscription job from the command line, for a host without a
// scheduler of its own (a cron entry on a server, a scheduled task):
//
//   node scripts/run-daily.js                      the real run
//   node scripts/run-daily.js --dry                say what would happen, change nothing
//   node scripts/run-daily.js --dry --as-of=2026-12-01   the same, pretending it is that day
//
// PUBLIC_URL (this app's public address) is what the links in the emails use.
require('dotenv').config();
const db = require('../src/db');
const { runDailyRecorded: runDaily } = require('../src/subscriptions');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry');
const asOfArg = args.find((arg) => arg.startsWith('--as-of='));
let now = new Date();
if (asOfArg) {
  if (!dryRun) {
    console.error('--as-of only works together with --dry: a real run for an invented date would email real clients.');
    process.exit(1);
  }
  now = new Date(`${asOfArg.slice('--as-of='.length)}T00:00:00.000Z`);
  if (Number.isNaN(now.getTime())) {
    console.error('--as-of must look like 2026-12-01');
    process.exit(1);
  }
}

(async () => {
  await db.init();
  const summary = await runDaily({ now, base: process.env.PUBLIC_URL, dryRun, scheduled: true });
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.errors.length ? 2 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
