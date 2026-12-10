// General test of the whole cash desk: starts the real program for each scenario, drives the web UI
// in a real browser (Playwright) and checks sales, stock, shifts, reports, costs, bundles, roles,
// import, backup, Telegram, update/rollback, languages. Run: node run_all.js (see README.md).
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const BIN = process.env.HOOKAHPOS_BIN || path.resolve(__dirname, 'hookah_linux');
if (!fs.existsSync(BIN)) { console.error('Program binary not found: ' + BIN + ' (set HOOKAHPOS_BIN)'); process.exit(2); }
process.env.HOOKAHPOS_BIN = BIN;

const SCENARIOS = [
  ['audit.js', 'Money, stock, sales and returns arithmetic through the UI'],
  ['sales_flow.js', 'Full day: shift, sales, payments, debts, receiving, inventory, reports'],
  ['roles_import.js', 'Roles/permissions, CSV import (RU/AZ/EN), languages'],
  ['backup_phone_update.js', 'Line discounts, backups, phone reports, update from a file'],
  ['support_footer.js', 'Footer, support contacts, translations'],
  ['costs_bundles_telegram.js', 'Shop costs, bundles, assortment analysis, Telegram reports'],
  ['whatsapp.js', 'WhatsApp reports through the Business API, icons, share buttons'],
  ['app_window.js', 'App window: installable manifest, merged top bar, install guide'],
  ['cash_v19.js', 'Day summary, debt limit/reminder, oversell, supplier order sending, report comparison, daily summary, system check'],
  ['v110.js', 'Payroll, receipt printing settings (density, logo, QR), support report, phone stocktake over https'],
  ['update_rollback.js', 'Update badge, version rollback, footer in 3 languages'],
];
// The monkey test presses every control in 3 languages (about 13 minutes): run it with MONKEY=1.
if (process.env.MONKEY) SCENARIOS.push(['monkey.js', 'Presses every control on every page in RU/AZ/EN and fails on any JavaScript error']);
// The license scenario needs the owner's secret key, which is never in the repository.
if (process.env.LICGEN_KEY && fs.existsSync(process.env.LICGEN_BIN || path.resolve(__dirname, 'licgen'))) SCENARIOS.push(['license.js', 'License: trial, keys, expiry, lock screen']);

const only = process.argv[2];
const results = [];
for (const [file, title] of SCENARIOS) {
  if (only && !file.includes(only)) continue;
  process.stdout.write(`\n=== ${file}: ${title}\n`);
  const r = spawnSync(process.execPath, [path.join(__dirname, file)], { cwd: __dirname, encoding: 'utf8', timeout: (file === 'monkey.js' ? 25 : 5) * 60 * 1000, env: process.env });
  const out = (r.stdout || '') + (r.stderr || '');
  const lines = out.split('\n');
  const fails = lines.filter((l) => l.startsWith('FAIL'));
  const passes = lines.filter((l) => l.startsWith('PASS')).length;
  const good = r.status === 0 && !fails.length;
  results.push({ file, good, passes, fails });
  console.log(good ? `  OK: ${passes} checks` : `  FAILED (${passes} ok)\n` + (fails.length ? fails.join('\n') : out.split('\n').slice(-25).join('\n')));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800); // let the port be released
}
const bad = results.filter((r) => !r.good);
console.log(`\n${results.length - bad.length}/${results.length} scenarios passed, ${results.reduce((a, r) => a + r.passes, 0)} checks`);
process.exit(bad.length ? 1 : 0);
