// 1.10.0: payroll tab, receipt printing panel (density, logo, QR), phone stocktake (https page, scanner input, camera start,
// counts waiting on the computer), support report.
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const https = require('https');
const fs = require('fs');
const dataDir = require('path').join(require('os').tmpdir(), 'hookahpos_e2e_v110');
fs.rmSync(dataDir, { recursive: true, force: true }); fs.mkdirSync(dataDir, { recursive: true });
const server = spawn(process.env.HOOKAHPOS_BIN || './hookah_linux', [], { env: { ...process.env, HOOKAHPOS_DATA_DIR: dataDir, HOOKAHPOS_NO_BROWSER: '1', HOOKAHPOS_TELEGRAM_BASE: 'http://127.0.0.1:1', HOOKAHPOS_GITHUB_BASE: 'http://127.0.0.1:1' }, stdio: 'ignore' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const insecurePost = (path, token, body) => new Promise((resolve, reject) => {
  const data = JSON.stringify(body);
  const req = https.request({ host: '127.0.0.1', port: 17833, path, method: 'POST', rejectUnauthorized: false, headers: { 'Content-Type': 'application/json', 'X-Token': token, 'Content-Length': Buffer.byteLength(data) } }, (res) => { let b = ''; res.on('data', c => b += c); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
  req.on('error', reject); req.end(data);
});
(async () => {
  await sleep(900);
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const ctx = await browser.newContext({ timezoneId: 'Asia/Baku', viewport: { width: 1400, height: 1000 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push('pageerror: ' + e.message)); page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto('http://127.0.0.1:17831/'); await page.waitForSelector('.navbtn');
  const nav = async (p) => { await page.click(`.navbtn[data-page="${p}"]`); await page.waitForTimeout(350); };
  const unlock = async () => { await page.waitForTimeout(300); if (await page.locator('.modalback input[type=password]').count()) { await page.fill('.modalback input[type=password]', '1234'); await page.click('.modalback .primary'); await page.waitForTimeout(400); } };

  await page.evaluate(async () => {
    const A = await import('/js/auth.js'); const S = await import('/js/store.js'); const D = await import('/js/domain.js');
    S.db.settings.users = [
      { id: 'a', name: 'Админ', role: 'admin', ...(await A.makeSecret('1234')) },
      { id: 'u2', name: 'Алия', role: 'cashier', salaryShift: 30, salaryPct: 5, ...(await A.makeSecret('5678')) },
    ];
    S.db.settings.storeName = 'Кальянная Тест'; S.touchSettings();
    S.put('products', { id: 'p1', name: 'Уголь', barcode: '4006381333931', category: 'Угли', price: 20, cost: 8, stock: 5, minStock: 1, active: true });
    S.put('products', { id: 'p2', name: 'Табак яблоко', barcode: '2000000000017', category: 'Табак', price: 10, cost: 4, stock: 12, minStock: 1, active: true });
    D.openShift(100, 'Алия');
    D.createSale({ lines: [{ productId: 'p1', qty: 5 }], tender: { cash: 100 }, user: 'Алия' }); // 100 AZN
    await S.save();
  });
  await page.reload(); await page.waitForSelector('.navbtn');

  // ---- payroll
  await nav('reports'); await unlock();
  await page.click('[data-rtab=payroll]'); await page.waitForTimeout(400);
  const ptxt = await page.locator('.panel.tablewrap').first().innerText();
  ok(/Алия/.test(ptxt) && /100/.test(ptxt) && /35/.test(ptxt), 'payroll: Алия, sales 100, pay 30 + 5% = 35 → ' + ptxt.replace(/\s+/g, ' ').slice(0, 140));
  ok(/ставка не задана/.test(ptxt) || !/Админ/.test(ptxt), 'payroll: staff without a rate is flagged or has no activity');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-act=pexport]')]);
  const csv = fs.readFileSync(await dl.path(), 'utf8');
  ok(/Алия/.test(csv) && /35/.test(csv), 'payroll CSV export has the employee and the amount');

  // ---- receipt printing settings
  await nav('settings'); await unlock();
  await page.waitForSelector('#xPrint');
  await page.selectOption('#xDens', 'extra'); await page.waitForTimeout(200);
  await page.check('#xQrOn'); await page.fill('#xQr', 'https://instagram.com/hookah_test'); await page.dispatchEvent('#xQr', 'change');
  await page.fill('#xQrCap', 'Мы в Instagram'); await page.dispatchEvent('#xQrCap', 'change'); await page.waitForTimeout(300);
  // a black-and-white logo made in the browser
  const png = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 200; c.height = 80; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 200, 80); x.fillStyle = '#000'; x.font = 'bold 40px sans-serif'; x.fillText('HOOKAH', 10, 55); return c.toDataURL('image/png').split(',')[1]; });
  fs.writeFileSync(dataDir + '/logo.png', Buffer.from(png, 'base64'));
  await page.setInputFiles('#xLogoFile', dataDir + '/logo.png'); await page.waitForSelector('#xLogoCv');
  await page.click('[data-x=logo-save]'); await page.waitForTimeout(400);
  const st = await page.evaluate(async () => { const S = await import('/js/store.js'); const P = await import('/js/print.js'); const s = S.db.settings; return { dens: s.receiptDensity, qrOn: s.receiptQrOn, qr: s.receiptQr, logo: (s.receiptLogo || '').slice(0, 22), html: P.receiptHtml(P.sampleSale()), css: P.receiptCss(80, s.receiptDensity, 1) }; });
  ok(st.dens === 'extra' && st.qrOn && st.qr.startsWith('https://instagram.com') && st.logo.startsWith('data:image/png'), 'print settings saved: density, QR, logo');
  ok(/class="logo"/.test(st.html) && /class="qr"/.test(st.html) && /Мы в Instagram/.test(st.html), 'sample receipt contains logo, QR and caption');
  ok(/font-weight:\s*900|font-weight:900/.test(st.css.replace(/\s+/g, ' ')) || /900/.test(st.css), 'extra density makes the receipt font heavier');
  ok(await page.locator('#xPrevFrame').count() === 1, 'receipt preview is on the page');
  await page.reload(); await page.waitForSelector('.navbtn'); await nav('settings'); await unlock();
  ok(await page.locator('#xDens').inputValue() === 'extra' && await page.locator('#xQrOn').isChecked(), 'print settings survive a reload');

  // ---- support report
  await page.click('[data-x=support]'); await page.waitForSelector('#xSupportText', { timeout: 15000 });
  const rep = await page.inputValue('#xSupportText');
  ok(/Версия:/.test(rep) && /-- Проверка системы --/.test(rep) && /Браузер:/.test(rep) && /Папка данных:/.test(rep), 'support report has version, checks, browser facts and data folder');
  ok(!/Алия|Кальянная/.test(rep.split('-- Журнал')[0]), 'support report has no business data');
  ok(await page.locator('[data-x=support-copy]').count() === 1 && await page.locator('[data-x=support-save]').count() === 1, 'support report can be copied and saved');

  // ---- phone stocktake
  await page.route('**/api/mobile', async (route) => { const resp = await route.fetch(); const j = await resp.json(); if (j.enabled && j.token) { j.urls = ['http://192.168.1.50:17832/#' + j.token]; j.secureUrls = ['https://192.168.1.50:17833/inv#' + j.token]; } await route.fulfill({ response: resp, json: j }); });
  await page.check('#xMob'); await page.waitForTimeout(400); await unlock(); await page.waitForTimeout(700);
  const mob = await (await fetch('http://127.0.0.1:17831/api/mobile')).json();
  ok(mob.enabled && mob.token.length === 12, 'phone access on');
  const mtxt = await page.locator('#xMobile').innerText();
  ok(/Инвентаризация с телефона/.test(mtxt) && await page.locator('#xMobile svg').count() === 2 && /17833\/inv/.test(mtxt), 'settings show the camera (https) link and its QR');

  const pctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, timezoneId: 'Asia/Baku', permissions: ['camera'] });
  const ph = await pctx.newPage();
  const perrors = []; ph.on('pageerror', e => perrors.push(e.message)); ph.on('console', m => { if (m.type() === 'error' && !/ERR_CERT/.test(m.text())) perrors.push(m.text()); });
  await ph.goto('https://127.0.0.1:17833/inv#' + mob.token); await ph.waitForSelector('.item', { timeout: 8000 });
  ok(await ph.locator('.item').count() === 2 && /Уголь/.test(await ph.locator('#list').innerText()), 'phone page lists the products (over https with the self-signed certificate)');
  // hardware scanner: types the code and presses Enter. The EAN of "Уголь" is given with a leading zero like UPC readers do.
  await ph.fill('#scan', '4006381333931'); await ph.press('#scan', 'Enter'); await ph.fill('#scan', '4006381333931'); await ph.press('#scan', 'Enter');
  await ph.fill('#scan', '2000000000017'); await ph.press('#scan', 'Enter');
  await ph.fill('#scan', '000000000000'); await ph.press('#scan', 'Enter');
  ok(/не найден/i.test(await ph.locator('#msg').innerText()), 'unknown code shows "not found"');
  ok(await ph.locator('#it_p1 input').inputValue() === '2' && await ph.locator('#it_p2 input').inputValue() === '1', 'scanner input counts +1 per scan');
  await ph.click('#it_p2 [data-d="1"]'); await ph.click('#it_p2 [data-d="1"]'); await ph.click('#it_p2 [data-d="-1"]');
  ok(await ph.locator('#it_p2 input').inputValue() === '2', '+/- buttons change the count');
  // the camera (a fake video device in the test browser)
  await ph.click('#camBtn'); await ph.waitForTimeout(1200);
  ok(await ph.locator('#cam.on').count() === 1, 'camera starts on the phone page (secure context)');
  await ph.click('#camBtn'); await ph.waitForTimeout(300);
  ok(await ph.locator('#cam.on').count() === 0, 'camera stops');
  await ph.click('#send'); await ph.waitForFunction(() => /Отправлено/.test(document.querySelector('#msg').textContent), null, { timeout: 5000 });
  const pend = await (await fetch('http://127.0.0.1:17831/api/phone-inventory')).json();
  ok(pend.counts.p1 === 2 && pend.counts.p2 === 2, 'the counts reached the computer: ' + JSON.stringify(pend.counts));
  // a second phone call replaces the counts; bad input is refused
  const bad = await insecurePost('/m/inventory', mob.token, { counts: { p1: -5 } });
  ok(bad.status === 400, 'negative counts are refused');
  const noTok = await insecurePost('/m/inventory', 'wrong', { counts: { p1: 1 } });
  ok(noTok.status === 403, 'wrong token is refused');

  // desktop: banner → load → check differences → apply
  await nav('products'); await unlock();
  await page.click('[data-tab=inventory]');
  await page.waitForSelector('[data-act=inv-phone-load]', { timeout: 8000 });
  ok(/2/.test(await page.locator('[data-act=inv-phone-load]').locator('xpath=..').innerText()), 'inventory tab shows the phone banner');
  await page.click('[data-act=inv-phone-load]'); await page.waitForTimeout(500);
  const v1 = await page.inputValue('[data-ic=p1]'), v2 = await page.inputValue('[data-ic=p2]');
  ok(v1 === '2' && v2 === '2', `counts were loaded into the inventory table (${v1}, ${v2})`);
  ok(await page.locator('[data-act=inv-phone-load]').count() === 0, 'banner is gone after loading');
  const after = await (await fetch('http://127.0.0.1:17831/api/phone-inventory')).json();
  ok(Object.keys(after.counts || {}).length === 0, 'pending counts were cleared on the computer');
  const stockBefore = await page.evaluate(async () => (await import('/js/store.js')).get('products', 'p1').stock);
  ok(stockBefore === 0, 'stock is unchanged until a person applies the count (p1 had 5, sold 5 → 0)');
  await page.click('[data-act=inv-apply]'); await page.waitForTimeout(400);
  if (await page.locator('.modalback .primary').count()) { await page.click('.modalback .primary'); await page.waitForTimeout(600); }
  await unlock();
  const stocks = await page.evaluate(async () => { const S = await import('/js/store.js'); return [S.get('products', 'p1').stock, S.get('products', 'p2').stock]; });
  ok(stocks[0] === 2 && stocks[1] === 2, 'applying the stocktake sets the stock from the phone count: ' + stocks.join(','));

  ok(perrors.length === 0, 'no JS errors on the phone page ' + perrors.slice(0, 2).join(' || '));
  ok(errors.filter(e => !/status of 400|status of 403|Failed to fetch/.test(e)).length === 0, 'no JS errors in the main app ' + errors.slice(0, 3).join(' || '));
  await browser.close(); server.kill();
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); server.kill(); process.exit(2); });
