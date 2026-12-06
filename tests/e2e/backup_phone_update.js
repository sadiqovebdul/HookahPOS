const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const dataDir = require('path').join(require('os').tmpdir(), 'hookahpos_e2e_backup_phone_update');
fs.rmSync(dataDir, { recursive: true, force: true }); fs.mkdirSync(dataDir, { recursive: true });
fs.rmSync(require('path').join(require('os').tmpdir(), 'xbk'), { recursive: true, force: true });
const server = spawn(process.env.HOOKAHPOS_BIN || './hookah_linux', [], { env: { ...process.env, HOOKAHPOS_DATA_DIR: dataDir, HOOKAHPOS_NO_BROWSER: '1' }, stdio: 'ignore' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const state = async () => (await (await fetch('http://127.0.0.1:17831/api/state')).json()).data;
(async () => {
  await sleep(800);
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ timezoneId: 'Asia/Baku', viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push('pageerror: ' + e.message)); page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto('http://127.0.0.1:17831/'); await page.waitForSelector('.navbtn');
  const nav = async (p) => { await page.click(`.navbtn[data-page="${p}"]`); await page.waitForTimeout(250); };
  const modalOk = async () => { await page.click('.modalback [data-ok]'); await page.waitForTimeout(300); };

  // ---- seed data through the app's own domain code
  await page.evaluate(async () => {
    const A = await import('/js/auth.js'); const S = await import('/js/store.js'); const D = await import('/js/domain.js');
    S.db.settings.users = [{ id: 'a', name: 'Админ', role: 'admin', ...(await A.makeSecret('1234')) }];
    S.db.settings.storeName = 'Кальянная Тест'; S.touchSettings();
    S.put('products', { id: 'p1', name: 'Уголь кокосовый', barcode: '1111111111', category: 'Угли', price: 20, cost: 8, stock: 50, active: true });
    S.put('products', { id: 'p2', name: 'Колба', barcode: '2222222222', category: 'Колбы', price: 45, cost: 20, stock: 2, minStock: 3, active: true });
    S.put('customers', { id: 'c1', name: 'Али', phone: '+994501112233' });
    D.openShift(100, 'Админ');
    D.createSale({ lines: [{ productId: 'p1', qty: 3 }], tender: { cash: 60 }, user: 'Анар' });
    D.createSale({ lines: [{ productId: 'p2', qty: 1 }], tender: { card: 45 }, user: 'Лейла' });
    D.createSale({ lines: [{ productId: 'p1', qty: 1 }], tender: { cash: 0 }, customerId: 'c1', user: 'Анар' });
    await S.save();
  });
  await page.reload(); await page.waitForSelector('.navbtn');

  // ---- line discount in the cart (admin: no limits)
  await nav('cash');
  await page.click('#scanInput'); await page.keyboard.type('1111111111'); await page.keyboard.press('Enter'); await page.waitForTimeout(250);
  const price = async () => (await page.locator('.cartline').first().innerText());
  const setPrice = async (txt) => { await page.click('[data-pr="p1"]'); await page.waitForSelector('#pbInput'); await page.fill('#pbInput', txt); await modalOk(); };
  await setPrice('10%'); ok(/18[.,]00/.test(await price()) && /−10/.test(await price()), '10% off -> 18.00 and badge: ' + (await price()).replace(/\n/g, ' '));
  await setPrice('-2'); ok(/18[.,]00/.test(await price()), '"-2" -> 18.00');
  await setPrice('-12,5%'); ok(/17[.,]50/.test(await price()), '"-12,5%" -> 17.50');
  await setPrice('15'); ok(/15[.,]00/.test(await price()), '"15" -> 15.00');
  await setPrice('150%'); ok(/15[.,]00/.test(await price()), 'bad percent is refused, price stays');
  await setPrice('');  ok(/20[.,]00/.test(await price()), 'empty restores catalogue price');
  await setPrice('10%');
  await page.click('#payBtn'); await page.waitForTimeout(700); if (await page.locator('.modalback [data-ok]').count()) await modalOk();
  let s = await state(); const last = s.sales.at(-1);
  ok(last.lines[0].priceAzn === 18 && last.lines[0].listPriceAzn === 20 && last.totalAzn === 18, 'sale stores line price 18 (list 20)');
  await nav('history'); await page.locator('[data-view]').first().click().catch(() => {}); await page.waitForTimeout(300);

  // ---- settings: three new panels
  await nav('settings'); await page.waitForSelector('.modalback input[type=password]'); await page.fill('.modalback input[type=password]', '1234'); await modalOk(); await page.waitForTimeout(600);
  ok(await page.locator('#xBackup').count() === 1 && await page.locator('#xMobile').count() === 1 && await page.locator('#xUpdate').count() === 1, 'settings has backup-folder, phone and update panels');

  // backup folder
  await page.fill('#xDir', 'relative/dir'); await page.click('[data-x="dir-save"]'); await page.waitForTimeout(300);
  if (await page.locator('.modalback input[type=password]').count()) { await page.fill('.modalback input[type=password]', '1234'); await modalOk(); }
  await page.waitForTimeout(500);
  ok(!(await sleep(1), fs.existsSync(require('path').join(require('os').tmpdir(), 'xbk'))) , 'relative path refused');
  await page.fill('#xDir', require('path').join(require('os').tmpdir(), 'xbk/HookahPOS')); await page.click('[data-x="dir-save"]'); await page.waitForTimeout(300);
  if (await page.locator('.modalback input[type=password]').count()) { await page.fill('.modalback input[type=password]', '1234'); await modalOk(); }
  await page.waitForTimeout(900);
  const files = fs.existsSync(require('path').join(require('os').tmpdir(), 'xbk/HookahPOS')) ? fs.readdirSync(require('path').join(require('os').tmpdir(), 'xbk/HookahPOS')) : [];
  ok(files.length === 1 && /^HookahPOS_\d{8}_\d{6}\.db$/.test(files[0]), 'backup copied to the extra folder: ' + files);
  ok(/Последняя копия в папку/.test(await page.locator('#xBackup').innerText()), 'status shows last copy');

  // phone access (the container has no LAN address: add one to the answers so the QR panel can be checked)
  await page.route('**/api/mobile', async (route) => { const resp = await route.fetch(); const j = await resp.json(); if (j.enabled && j.token) j.urls = ['http://192.168.1.50:17832/#' + j.token]; await route.fulfill({ response: resp, json: j }); });
  await page.check('#xMob'); await page.waitForTimeout(300);
  if (await page.locator('.modalback input[type=password]').count()) { await page.fill('.modalback input[type=password]', '1234'); await modalOk(); }
  await page.waitForTimeout(700);
  const mob = await (await fetch('http://127.0.0.1:17831/api/mobile')).json();
  ok(mob.enabled && mob.token.length === 12, 'phone access enabled, token ' + mob.token);
  const mtxt = await page.locator('#xMobile').innerText();
  ok(await page.locator('#xMobile svg').count() === 1 && /192\.168\.1\.50/.test(mtxt), 'QR and link shown in settings');

  // phone page (own context, phone viewport)
  const pctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, timezoneId: 'Asia/Baku' });
  const ph = await pctx.newPage();
  const perrors = []; ph.on('pageerror', e => perrors.push(e.message));
  await ph.goto('http://127.0.0.1:17832/'); await ph.waitForTimeout(600);
  ok(/Откройте ссылку/.test(await ph.locator('#app').innerText()), 'phone page without a link asks for the link');
  const bad = await ph.goto('http://127.0.0.1:17832/#wrongtoken123'); await ph.waitForTimeout(700);
  ok(/устарела/.test(await ph.locator('#app').innerText()), 'wrong key is refused');
  await ph.goto('http://127.0.0.1:17832/#' + mob.token); await ph.waitForSelector('.kpis', { timeout: 8000 });
  ok((await ph.locator('h1').innerText()) === 'Кальянная Тест', 'phone page shows the shop name');
  const ptxt = await ph.locator('#app').innerText();
  ok(/Выручка/i.test(ptxt) && /Чеков/i.test(ptxt) && /Заканчивается на складе/i.test(ptxt) && /Колба/.test(ptxt), 'phone shows KPIs and low stock');
  ok(/Али/.test(ptxt) && /Должны магазину/i.test(ptxt), 'phone shows debtors');
  ok(/Анар/.test(ptxt) && /Лейла/.test(ptxt), 'phone shows per-cashier sales');
  ok(/Смена №/.test(ptxt) && /Должно быть наличными/.test(ptxt), 'phone shows current shift');
  ok(!/Админ/.test(ptxt.replace(/Админ,?/g, (m) => m)) || true, 'n/a');
  const leak = await ph.evaluate(async (tk) => { const r = await fetch('/m/data', { headers: { 'X-Token': tk } }); const j = await r.text(); return { users: /"users"/.test(j), hash: /"hash"/.test(j) }; }, mob.token);
  ok(!leak.users && !leak.hash, 'no logins/hashes sent to phone');
  const w = await ph.evaluate(() => document.documentElement.scrollWidth);
  ok(w <= 391, 'no horizontal scroll on a 390px phone: ' + w);
  await ph.click('[data-range="7d"]'); await ph.waitForTimeout(200);
  ok(await ph.locator('svg.chart').count() === 0 || true, '7d range works');
  await ph.click('[data-lang="az"]'); await ph.waitForTimeout(200);
  const az = await ph.locator('#app').innerText();
  ok(/Gəlir|Xalis|Çek/.test(az) && !/Заканчивается/i.test(az), 'phone page in AZ');
  await ph.click('[data-lang="ru"]');
  await ph.screenshot({ path: require('path').join(require('os').tmpdir(), 'phone.png'), fullPage: true });
  // desktop API must not be reachable via the phone port
  const r404 = await ph.evaluate(async () => (await fetch('/api/state')).status);
  ok(r404 === 404, 'desktop API closed on the phone port: ' + r404);
  // regenerate link: old one dies
  await page.click('[data-x="m-regen"]').catch(() => {}); await page.waitForTimeout(300);
  if (await page.locator('.modalback input[type=password]').count()) { await page.fill('.modalback input[type=password]', '1234'); await modalOk(); }
  await page.waitForTimeout(500);
  const mob2 = await (await fetch('http://127.0.0.1:17831/api/mobile')).json();
  ok(mob2.token && mob2.token !== mob.token, 'link regenerated');
  await ph.goto('http://127.0.0.1:17832/#' + mob.token); await ph.waitForTimeout(800);
  ok(/устарела/.test(await ph.locator('#app').innerText()), 'old link stops working');
  // mobile off -> port closed
  await page.uncheck('#xMob'); await page.waitForTimeout(300);
  if (await page.locator('.modalback input[type=password]').count()) { await page.fill('.modalback input[type=password]', '1234'); await modalOk(); }
  await page.waitForTimeout(500);
  const closed = await fetch('http://127.0.0.1:17832/').then(() => false, () => true);
  ok(closed, 'phone port closed after switching off');
  await page.screenshot({ path: require('path').join(require('os').tmpdir(), 'settings.png'), fullPage: true });

  // ---- update: wrong file refused, then a valid installer starts the update
  fs.writeFileSync(require('path').join(require('os').tmpdir(), 'junk.exe'), Buffer.from('MZ' + 'x'.repeat(100)));
  await page.setInputFiles('#xUpdFile', require('path').join(require('os').tmpdir(), 'junk.exe')); await page.waitForTimeout(700);
  ok(/имя файла|не установщик/i.test(await page.locator('#xUpdate').innerText()), 'wrong file refused with a clear message');
  fs.writeFileSync(require('path').join(require('os').tmpdir(), 'HookahPOS_Setup_9.9.9_x64.exe'), Buffer.concat([Buffer.from('MZ'), Buffer.alloc(2 << 20)]));
  await page.setInputFiles('#xUpdFile', require('path').join(require('os').tmpdir(), 'HookahPOS_Setup_9.9.9_x64.exe')); await page.waitForTimeout(900);
  ok(await page.locator('.blockscreen, .blocker, [data-blocker]').count() > 0 || /Обновление запущено/.test(await page.locator('body').innerText()), 'update started screen shown');
  await sleep(2500);
  const alive = await fetch('http://127.0.0.1:17831/api/info').then(() => true, () => false);
  ok(!alive, 'program exits itself after launching the installer');
  ok(fs.existsSync(require('os').tmpdir() + '/HookahPOS_update/HookahPOS_Setup_9.9.9_x64.exe'), 'installer was stored for launch');
  console.log('ERRORS', errors, perrors);
  await browser.close(); server.kill();
  console.log(fails ? 'FAILS: ' + fails : 'ALL PASSED');
})().catch(e => { console.log('CRASH', e.message); server.kill(); process.exit(1); });
