// 1.9.1: day summary on the till, debt limit and reminder, oversell stock, supplier order sending,
// report comparison + weekday chart, daily summary / long-shift reminder, system check.
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const dataDir = require('path').join(require('os').tmpdir(), 'hookahpos_e2e_v19');
fs.rmSync(dataDir, { recursive: true, force: true }); fs.mkdirSync(dataDir, { recursive: true });
const tg = [];
const stub = http.createServer((req, res) => {
  let b = ''; req.on('data', c => b += c); req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url.includes('/bot')) { const f = new URLSearchParams(b); if (req.url.endsWith('/sendMessage')) tg.push(f.get('text')); return res.end('{"ok":true,"result":{}}'); }
    res.end('{"tag_name":"v9.9.9","body":"","assets":[]}');
  });
}).listen(18996);
let server = spawn(process.env.HOOKAHPOS_BIN || './hookah_linux', [], { env: { ...process.env, HOOKAHPOS_DATA_DIR: dataDir, HOOKAHPOS_NO_BROWSER: '1', HOOKAHPOS_TELEGRAM_BASE: 'http://127.0.0.1:18996', HOOKAHPOS_GITHUB_BASE: 'http://127.0.0.1:18996' }, stdio: 'ignore' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const TOK = '123456789:AAEabcdefghijklmnopqrstuvwxyz_12345';
(async () => {
  await sleep(900);
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ timezoneId: 'Asia/Baku', viewport: { width: 1400, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push('pageerror: ' + e.message)); page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto('http://127.0.0.1:17831/'); await page.waitForSelector('.navbtn');
  const nav = async (p) => { await page.click(`.navbtn[data-page="${p}"]`); await page.waitForTimeout(350); };
  const unlock = async () => { await page.waitForTimeout(300); if (await page.locator('.modalback input[type=password]').count()) { await page.fill('.modalback input[type=password]', '1234'); await page.click('.modalback [data-ok]'); await page.waitForTimeout(500); } };

  await page.evaluate(async () => {
    const A = await import('/js/auth.js'); const S = await import('/js/store.js'); const D = await import('/js/domain.js');
    S.db.settings.users = [{ id: 'a', name: 'Админ', role: 'admin', ...(await A.makeSecret('1234')) }];
    S.db.settings.storeName = 'Кальянная Тест'; S.touchSettings();
    S.put('suppliers', { id: 's1', name: 'Поставщик Али', phone: '055 111 22 33' });
    S.put('products', { id: 'p1', name: 'Уголь', barcode: '1111111111', category: 'Угли', price: 20, cost: 8, stock: 5, minStock: 4, supplierId: 's1', active: true });
    S.put('customers', { id: 'c1', name: 'Вугар', phone: '050 123 45 67', debtLimit: 30 });
    D.openShift(100, 'Админ');
    D.createSale({ lines: [{ productId: 'p1', qty: 1 }], tender: { cash: 20 }, user: 'Админ' });
    await S.save();
  });
  await page.reload(); await page.waitForSelector('.navbtn');

  // day summary strip
  await nav('reports'); await unlock(); await nav('cash');
  const sum = await page.locator('#daySum').innerText().catch(() => '');
  ok(/20/.test(sum) && /12/.test(sum), 'day summary strip shows revenue and profit: ' + sum.replace(/\n/g, ' '));
  ok(/120/.test(sum), 'day summary shows expected cash in the drawer (100 + 20)');

  // debt limit + oversell (domain through the real app)
  const r = await page.evaluate(async () => {
    const D = await import('/js/domain.js'); const S = await import('/js/store.js');
    const a = D.createSale({ lines: [{ productId: 'p1', qty: 2 }], tender: {}, customerId: 'c1' }); // 40 > 30
    const b = D.createSale({ lines: [{ productId: 'p1', qty: 1 }], tender: {}, customerId: 'c1' }); // 20 <= 30
    S.db.settings.allowOversell = true;
    const o = D.createSale({ lines: [{ productId: 'p1', qty: 10 }], tender: { cash: 200 }, user: 'x' });
    const stockAfter = S.get('products', 'p1').stock;
    await S.save(); window.__oversold = o.sale.id;
    return { a: a.error, b: !!b.sale, stockAfter, oversold: o.oversold };
  });
  await page.reload(); await page.waitForSelector('.navbtn');
  const r2 = await page.evaluate(async () => {
    const D = await import('/js/domain.js'); const S = await import('/js/store.js');
    const afterReload = S.get('products', 'p1').stock;
    const sale = S.db.sales.find(x => x.lines.some(l => l.qty === 10));
    D.voidSale(sale, 'test', 'x');
    return { afterReload, stockRestored: S.get('products', 'p1').stock };
  });
  r.stockRestored = r2.stockRestored;
  ok(r2.afterReload === -7, 'negative stock survives a reload (' + r2.afterReload + ')');
  ok(r.a === 'debt_limit' && r.b, 'debt limit: 40 refused, 20 allowed');
  ok(r.oversold && r.stockAfter === -7 && r.stockRestored === 3, `oversell keeps the real balance (${r.stockAfter}) and void restores it (${r.stockRestored})`);

  // customers: limit field, reminder through wa.me
  await nav('customers');
  let waUrl = ''; await ctx.route(/wa\.me/, rt => { waUrl = rt.request().url(); rt.fulfill({ status: 200, body: 'ok' }); });
  await page.click('[data-edit]'); await page.waitForSelector('#cLimit');
  ok(await page.inputValue('#cLimit') === '30', 'customer dialog has the debt limit');
  await page.click('.modalback [data-cancel]'); await page.waitForTimeout(300);
  await page.click('[data-remind]'); await page.waitForTimeout(700);
  ok(/wa\.me\/994501234567\?text=/.test(waUrl) && /20/.test(decodeURIComponent(waUrl)) && /Кальянная Тест/.test(decodeURIComponent(waUrl)), 'reminder opens wa.me with the customer number and the debt: ' + decodeURIComponent(waUrl).slice(0, 120));

  // reports: comparison and weekday
  await nav('reports'); await unlock();
  const rep = await page.locator('#app, main, body').first().innerText();
  ok(/Сравнение с прошлым периодом/.test(rep) && /По дням недели/.test(rep), 'reports show the comparison and the weekday chart');
  ok(await page.locator('svg.chart').count() >= 2, 'charts are drawn');

  // supplier order: WhatsApp to the supplier, Telegram share link, CSV
  await nav('products'); await page.click('[data-tab="order"]'); await page.waitForTimeout(400);
  waUrl = '';
  await page.click('[data-owa]'); await page.waitForTimeout(700);
  ok(/wa\.me\/994551112233\?text=/.test(waUrl) && /Уголь/.test(decodeURIComponent(waUrl)), 'order → WhatsApp of the supplier with the list');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-ocsv]')]);
  ok(/order\.csv$/.test(dl.suggestedFilename()), 'order downloads as CSV: ' + dl.suggestedFilename());
  ok(await page.locator('[data-otg]').count() === 1, 'order has a Telegram button');

  // Telegram + daily summary + long shift
  await page.evaluate(async (tok) => { await fetch('/api/telegram', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: tok, chat: '555' }) }); }, TOK);
  const sent = await page.evaluate(async () => {
    const S = await import('/js/store.js'); const Sc = await import('/js/scheduler.js');
    S.db.settings.dailySummaryOn = true; S.db.settings.dailySummaryTime = '00:00'; S.db.settings.dailySummaryLast = ''; S.touchSettings();
    await Sc.tick(); const day1 = S.db.settings.dailySummaryLast;
    await Sc.tick(); // must not send twice
    return day1;
  });
  ok(tg.filter(x => /Итог дня/.test(x)).length === 1 && !!sent, 'daily summary sent exactly once: ' + tg.length + ' messages');
  ok(/Кальянная Тест/.test(tg[0] || '') && /Чеков/.test(tg[0] || ''), 'summary text carries the shop name and figures');
  tg.length = 0;
  await page.evaluate(async () => {
    const S = await import('/js/store.js'); const Sc = await import('/js/scheduler.js'); const D = await import('/js/domain.js');
    const sh = D.currentShift(); sh.openedAt = new Date(Date.now() - 20 * 3600000).toISOString(); S.put('shifts', sh);
    await Sc.tick(); await Sc.tick();
  });
  ok(tg.filter(x => /открыта уже больше/.test(x)).length === 1, 'long-shift reminder sent once: ' + tg.join(' | ').slice(0, 100));

  // system check
  await nav('settings'); await unlock(); await page.waitForSelector('#xCheck [data-x="syscheck"]');
  await page.click('[data-x="syscheck"]'); await page.waitForSelector('#xCheck tbody tr');
  const rows = await page.locator('#xCheck tbody tr').allInnerTexts();
  ok(rows.length === 8, 'system check lists 8 items: ' + rows.length);
  ok(/✅/.test(rows.find(x => /Целостность/.test(x)) || '') && /✅/.test(rows.find(x => /Запись/.test(x)) || ''), 'database and writing are OK');
  ok(/✅/.test(rows.find(x => /Telegram/.test(x)) || '') && /✅/.test(rows.find(x => /GitHub/.test(x)) || ''), 'Telegram and GitHub connectivity OK');
  ok(/➖/.test(rows.find(x => /WhatsApp/.test(x)) || ''), 'WhatsApp not set up is skipped, not an error');
  // daily panel settings
  ok(await page.isChecked('#xDayOn') && await page.inputValue('#xDayTime') === '00:00', 'daily summary settings are shown');
  await page.click('[data-lang="az"]'); await page.waitForTimeout(500);
  const az = (await page.locator('#xDaily').innerText()) + (await page.locator('#xCheck').innerText());
  ok(!/[А-Яа-я]/.test(az), 'new settings panels have no Russian left in AZ: ' + (az.match(/[А-Яа-я]+/g) || []).slice(0, 4));
  await page.click('[data-lang="en"]'); await page.waitForTimeout(500);
  const en = (await page.locator('#xDaily').innerText()) + (await page.locator('#xCheck').innerText());
  ok(!/[А-Яа-я]/.test(en), 'new settings panels have no Russian left in EN');
  await page.click('[data-lang="ru"]').catch(() => {});
  // receipts are printed bold
  ok(/font:700/.test(await page.evaluate(async () => (await import('/js/print.js')).receiptCss(80))), 'receipt text is bold (default density)');

  // the program stops while the window is open: warning bar; reopening the window shows the friendly page; restart reconnects
  await page.evaluate(() => navigator.serviceWorker.ready); await page.waitForTimeout(500);
  ok(await page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration('/'))), 'service worker is registered');
  server.kill(); await sleep(600);
  await page.waitForSelector('#lostBar', { timeout: 9000 });
  ok(/hookahpos:\/\/start/.test(await page.locator('#lostBar a').getAttribute('href')), 'lost-connection bar offers to start the program');
  await page.reload({ waitUntil: 'domcontentloaded' }); await page.waitForTimeout(600);
  ok(/Программа не запущена/.test(await page.locator('body').innerText()) && await page.locator('a#go[href="hookahpos://start"]').count() === 1, 'program off + window refreshed → friendly page instead of connection refused');
  server = spawn(process.env.HOOKAHPOS_BIN || './hookah_linux', ['--restarted'], { env: { ...process.env, HOOKAHPOS_DATA_DIR: dataDir, HOOKAHPOS_NO_BROWSER: '1', HOOKAHPOS_TELEGRAM_BASE: 'http://127.0.0.1:18996', HOOKAHPOS_GITHUB_BASE: 'http://127.0.0.1:18996' }, stdio: 'ignore' });
  await page.waitForSelector('.navbtn', { timeout: 15000 });
  ok(true, 'after the program starts the page opens by itself');
  ok(errors.filter(e => !/status of 400|ERR_CONNECTION|Failed to fetch|Unhandled/.test(e)).length === 0, 'no JS errors ' + errors.slice(0, 3).join(' || '));
  await browser.close(); server.kill(); stub.close();
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); server.kill(); process.exit(2); });
