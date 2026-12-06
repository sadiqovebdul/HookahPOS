const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http'); const fs = require('fs');
const dataDir = require('path').join(require('os').tmpdir(), 'hookahpos_e2e_update_rollback');
fs.rmSync(dataDir, { recursive: true, force: true }); fs.mkdirSync(dataDir, { recursive: true });
const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(2 << 20)]);
let gh; const BASE = 'http://127.0.0.1:18998';
const asset = (v) => ({ name: `HookahPOS_Setup_${v}_x64.exe`, size: 1, browser_download_url: `${BASE}/dl/${v}` });
gh = http.createServer((req, res) => {
  if (req.url === '/latest') return res.end(JSON.stringify({ tag_name: 'v1.7.0', body: 'Что нового: тест', assets: [asset('1.7.0')] }));
  if (req.url === '/all') return res.end(JSON.stringify([{ tag_name: 'v1.7.0', body: 'n', assets: [asset('1.7.0')] }, { tag_name: 'v1.6.0', body: 'cur', assets: [asset('1.6.0')] }, { tag_name: 'v1.5.0', body: 'Лицензия', assets: [asset('1.5.0')] }, { tag_name: 'v1.4.1', body: 'old', assets: [asset('1.4.1')] }]));
  if (req.url.startsWith('/dl/')) { res.setHeader('content-type', 'application/octet-stream'); return res.end(exe); }
  res.statusCode = 404; res.end();
}).listen(18998);
const server = spawn(process.env.HOOKAHPOS_BIN || './hookah_linux', [], { env: { ...process.env, HOOKAHPOS_DATA_DIR: dataDir, HOOKAHPOS_NO_BROWSER: '1', HOOKAHPOS_GITHUB_BASE: BASE }, stdio: 'ignore' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
(async () => {
  await sleep(900);
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ timezoneId: 'Asia/Baku', viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto('http://127.0.0.1:17831/'); await page.waitForSelector('.navbtn');
  await page.evaluate(async () => { const A = await import('/js/auth.js'); const S = await import('/js/store.js'); S.db.settings.users = [{ id: 'a', name: 'Админ', role: 'admin', ...(await A.makeSecret('1234')) }]; S.touchSettings(); await S.save(); });
  await page.reload(); await page.waitForSelector('.navbtn');
  const unlock = async () => { await page.waitForTimeout(300); if (await page.locator('.modalback input[type=password]').count()) { await page.fill('.modalback input[type=password]', '1234'); await page.click('.modalback [data-ok]'); await page.waitForTimeout(500); } };

  // main-screen badge
  await page.waitForSelector('#updChip', { timeout: 8000 }).catch(() => {});
  const chip = await page.locator('#updChip').count() ? await page.locator('#updChip').innerText() : '';
  ok(/1\.7\.0/.test(chip), 'badge on the main screen: ' + chip);
  ok(await page.evaluate(() => localStorage.getItem('hookah_upd_seen')) === '1.7.0', 'announcement remembered (toast shown once per version)');
  await page.click('#updChip'); await page.waitForSelector('.modalback');
  const dlg = await page.locator('.modalback').innerText();
  ok(/1\.7\.0/.test(dlg) && /Что нового: тест/.test(dlg) && /Обновить сейчас/.test(dlg), 'dialog shows version, notes and buttons');
  await page.click('.modalback [data-cancel]'); await page.waitForTimeout(300);
  ok(await page.locator('#updChip').count() === 1, '"Later" keeps the badge');

  // footer translations
  const foot = async () => (await page.locator('footer.app-footer').innerText()).split('·').slice(0, 2).join('·').trim();
  ok(/Все права защищены/.test(await foot()), 'footer RU: ' + await foot());
  await page.click('[data-lang="az"]'); await page.waitForTimeout(400); ok(/Bütün hüquqlar qorunur/.test(await foot()), 'footer AZ: ' + await foot());
  await page.click('[data-lang="en"]'); await page.waitForTimeout(400); ok(/All rights reserved/.test(await foot()), 'footer EN: ' + await foot());
  await page.click('[data-lang="ru"]'); await page.waitForTimeout(300);

  // settings: rollback
  await page.click('.navbtn[data-page="settings"]'); await unlock(); await page.waitForSelector('#xUpdate');
  ok(/Откат версии/.test(await page.locator('#xUpdate').innerText()), 'rollback block in settings');
  // opt out of the badge
    await page.uncheck('#xUpdAuto'); await page.waitForTimeout(300);
  ok(await page.locator('#updChip').count() === 0, 'badge hidden when the option is off');
  await page.check('#xUpdAuto'); await page.waitForTimeout(1200);
  ok(await page.locator('#updChip').count() === 1, 'badge returns when the option is on again');
  await page.click('[data-x="rb-list"]'); await page.waitForTimeout(800);
  const rows = await page.locator('[data-x="rb-go"]').evaluateAll(b => b.map(x => x.dataset.v));
  ok(rows.length === 1 && rows[0] === '1.5.0', 'rollback list = [1.5.0] only: ' + JSON.stringify(rows));
  await page.click('[data-x="rb-go"]'); await page.waitForSelector('.modalback'); await page.click('.modalback [data-ok]'); await unlock(); await page.waitForTimeout(1200);
  const panel = await page.locator('#xUpdate').innerText();
  ok(/Откат запущен/.test(await page.locator('body').innerText()), 'rollback started: blocking screen shown, app quits for the installer');

  ok(errors.length === 0, 'no JS errors ' + errors.slice(0, 3).join(' || '));
  await browser.close(); server.kill(); gh.close();
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); server.kill(); process.exit(2); });
