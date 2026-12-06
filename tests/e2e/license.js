const { chromium } = require('playwright');
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const HM = 'HookahPOS/license-record/v1/Abo-Team-MMC';
function record(first, last, key = '') {
  const sig = crypto.createHmac('sha256', HM).update(first + '|' + last + '|' + key).digest('hex');
  return JSON.stringify({ first, last, ...(key ? { key } : {}), sig });
}
function start(dir) {
  return spawn(process.env.HOOKAHPOS_BIN || './hookah_linux', [], { env: { ...process.env, HOOKAHPOS_DATA_DIR: dir, HOOKAHPOS_NO_BROWSER: '1', HOOKAHPOS_MACHINE_GUID: 'TEST-GUID-1' }, stdio: 'ignore' });
}
const gen = (args) => execFileSync(process.env.LICGEN_BIN || './licgen', args, { env: { ...process.env, LICGEN_KEY: process.env.LICGEN_KEY, LICGEN_NOPAUSE: '1' } }).toString().trim();
(async () => {
  const dir = require('path').join(require('os').tmpdir(), 'hookahpos_e2e_license');
  fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  const old = new Date(Date.now() - 20 * 864e5).toISOString().replace(/\.\d+Z/, 'Z');
  const now = new Date().toISOString().replace(/\.\d+Z/, 'Z');
  fs.writeFileSync(dir + '/license.json', record(old, now));
  let server = start(dir); await sleep(900);
  const lic = await (await fetch('http://127.0.0.1:17831/api/license')).json();
  ok(lic.state === 'expired' && lic.reason === 'trial_over', 'expired trial: ' + JSON.stringify(lic));
  const w = await fetch('http://127.0.0.1:17831/api/sync', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Rev': '0' }, body: '{}' });
  ok(w.status === 402, 'sync refused with 402: ' + w.status);
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1200, height: 800 }, acceptDownloads: true });
  const page = await ctx.newPage(); const errs = []; page.on('pageerror', e => errs.push(e.message));
  await page.goto('http://127.0.0.1:17831/'); await page.waitForSelector('#licLock .blockbox');
  ok(!(await page.locator('.topbar').count()), 'app is not shown behind the lock');
  const txt = await page.locator('#licLock').innerText();
  ok(/Пробный период \(14 дней\) закончился/.test(txt) && txt.includes(lic.machineId) && /994-55-329-25-30/.test(txt), 'lock text');
  await page.screenshot({ path: require('path').join(require('os').tmpdir(), 'lic_lock.png') });
  // downloading data works
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#licSave')]);
  ok(/^HookahPOS_data_\d{4}-\d\d-\d\d\.json$/.test(dl.suggestedFilename()), 'data download: ' + dl.suggestedFilename());
  // bad keys
  await page.fill('#licKey', 'abc'); await page.click('#licGo'); await page.waitForSelector('#licErr:not(.hidden)');
  ok(/не похоже на ключ/.test(await page.locator('#licErr').innerText()), 'garbage key message');
  const other = gen(['-machine', 'FFFF-FFFF-FFFF-FFFF', '-months', '1']);
  await page.fill('#licKey', other); await page.click('#licGo'); await page.waitForFunction(() => /другого/.test(document.querySelector('#licErr').innerText));
  ok(/другого компьютера/.test(await page.locator('#licErr').innerText()), 'other computer key message');
  const tampered = other.slice(0, -3) + (other.endsWith('AAA') ? 'BBB' : 'AAA');
  await page.fill('#licKey', tampered); await page.click('#licGo'); await page.waitForFunction(() => /недействителен|не похоже/.test(document.querySelector('#licErr').innerText));
  ok(/недействителен|не похоже/.test(await page.locator('#licErr').innerText()), 'tampered key rejected');
  // good key, pasted with a line break in the middle
  const good = gen(['-machine', lic.machineId, '-months', '3', '-customer', 'Test Shop']);
  await page.fill('#licKey', good.slice(0, 50) + '\n' + good.slice(50)); await page.click('#licGo');
  await page.waitForSelector('.app-footer'); await page.waitForTimeout(500);
  ok(!(await page.locator('#licLock .blockbox').count()), 'lock gone');
  ok((await page.locator('#licChip').count()) === 0, 'no chip with 3 months left');
  const l2 = await (await fetch('http://127.0.0.1:17831/api/license')).json();
  ok(l2.state === 'licensed' && l2.customer === 'Test Shop' && l2.daysLeft > 85, 'licensed: ' + JSON.stringify(l2));
  await page.click('[data-page="settings"]'); await page.waitForSelector('#xLicense .notice.good');
  ok(/Лицензия активна/.test(await page.locator('#xLicense').innerText()), 'settings panel shows license');
  await page.locator('#xLicense').screenshot({ path: require('path').join(require('os').tmpdir(), 'lic_panel.png') });
  // renewal from the settings panel with an unlimited key
  await page.fill('#xLicKey', gen(['-machine', '*', '-forever'])); await page.click('[data-x="lic-go"]');
  await page.waitForFunction(() => /Бессрочная/.test(document.querySelector('#xLicense').innerText));
  ok(true, 'renewal in settings (unlimited)');
  // the program really works again
  const w2 = await fetch('http://127.0.0.1:17831/api/state'); ok(w2.status === 200, 'state readable');
  // restart: license survives
  server.kill(); await sleep(500); server = start(dir); await sleep(900);
  const l3 = await (await fetch('http://127.0.0.1:17831/api/license')).json();
  ok(l3.state === 'licensed' && l3.unlimited, 'license survives restart');
  // deleting license.json alone does not reset the start: here no mirrors exist (data dir env), so just check invalid edits
  server.kill(); await sleep(400);
  const tam = JSON.parse(fs.readFileSync(dir + '/license.json')); tam.first = now; fs.writeFileSync(dir + '/license.json', JSON.stringify(tam));
  server = start(dir); await sleep(900);
  const l4 = await (await fetch('http://127.0.0.1:17831/api/license')).json();
  ok(l4.state === 'trial' && l4.daysLeft === 14, 'edited file is ignored (treated as new): ' + JSON.stringify(l4));
  await page.reload(); await page.waitForSelector('.app-footer');
  ok((await page.locator('#licChip').innerText()).includes('14'), 'trial chip: ' + (await page.locator('#licChip').innerText()));
  await page.click('#licChip'); await page.waitForSelector('#xLicense .notice.warn');
  ok(true, 'chip opens settings license panel');
  await page.screenshot({ path: require('path').join(require('os').tmpdir(), 'lic_trial.png') });
  for (const lang of ['az', 'en']) { await page.click(`[data-lang="${lang}"]`); await page.waitForTimeout(150);
    const t = await page.locator('#xLicense').innerText(); ok(!/[а-яА-Я]/.test(t.replace(/Ə/g,'')), `no Russian left in ${lang} panel: ` + t.split('\n')[0]); }
  console.log('ERRORS', errs);
  await b.close(); server.kill(); console.log(fails ? 'FAILS' : 'ALL PASSED');
})();
