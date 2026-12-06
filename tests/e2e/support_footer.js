const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const dataDir = require('path').join(require('os').tmpdir(), 'hookahpos_e2e_support_footer');
fs.rmSync(dataDir, { recursive: true, force: true }); fs.mkdirSync(dataDir, { recursive: true });
const server = spawn(process.env.HOOKAHPOS_BIN || './hookah_linux', [], { env: { ...process.env, HOOKAHPOS_DATA_DIR: dataDir, HOOKAHPOS_NO_BROWSER: '1' }, stdio: 'ignore' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
(async () => {
  await sleep(800);
  const b = await chromium.launch();
  const page = await (await b.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 })).newPage();
  const errs = []; page.on('pageerror', e => errs.push(e.message));
  await page.goto('http://127.0.0.1:17831/'); await page.waitForSelector('.app-footer');
  for (const lang of ['ru', 'az', 'en']) {
    await page.click(`[data-lang="${lang}"]`); await page.waitForTimeout(150);
    const f = await page.locator('.app-footer').innerText();
    ok(/\+994-55-329-25-30/.test(f) && /Техподдержка|Texniki dəstək|Support/.test(f), `footer in ${lang}: ${f.replace(/\n/g, ' ')}`);
  }
  await page.click('[data-lang="ru"]');
  ok((await page.getAttribute('.app-footer a.wa', 'href')) === 'https://wa.me/994553292530', 'WhatsApp link');
  ok((await page.getAttribute('.app-footer a[href^="tel:"]', 'href')) === 'tel:+994553292530', 'tel link');
  await page.locator('.app-footer').screenshot({ path: require('path').join(require('os').tmpdir(), 'footer.png') });
  console.log('ERRORS', errs);
  await b.close(); server.kill(); console.log(fails ? 'FAILS' : 'ALL PASSED');
})();
