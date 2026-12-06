const { chromium } = require('playwright');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const dataDir = require('path').join(require('os').tmpdir(), 'hookahpos_e2e_sales_flow');
fs.rmSync(dataDir, { recursive: true, force: true }); fs.mkdirSync(dataDir, { recursive: true });
const server = spawn(process.env.HOOKAHPOS_BIN || './hookah_linux', [], { env: { ...process.env, HOOKAHPOS_DATA_DIR: dataDir, HOOKAHPOS_NO_BROWSER: '1' }, stdio: 'ignore' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const legacy = (() => {
  const salt = 'abc123';
  const hash = crypto.createHash('sha256').update(salt + '|1234').digest('hex');
  return {
    settings: { rates: { AZN: 1, USD: 1.7, EUR: 1.85 }, storeName: 'Старый магазин', adminSalt: salt, adminHash: hash, lowStockThreshold: 3 },
    products: [
      { id: 'p1', name: 'Уголь старый', barcode: '111', category: 'Угли', price: 10, cost: 6, stock: 8, active: true },
      { id: 'p2', name: 'Кальян старый', barcode: '222', category: 'Кальяны', price: 100, cost: 60, stock: 2, active: true },
    ],
    customers: [{ id: 'c1', name: 'Старый клиент', phone: '1' }],
    suppliers: [], returns: [], payments: [], purchases: [],
    sales: [
      { id: 's1', number: '00001', date: '2026-11-01T08:00:00.000Z', lines: [{ productId: 'p1', name: 'Уголь старый', barcode: '111', qty: 1, priceAzn: 10, costAzn: 6 }], grossAzn: 10, discountAzn: 0, totalAzn: 10, currency: 'AZN', rate: 1, totalCurrency: 10, paidAzn: 10, debtAzn: 0, customerId: null, paymentMethod: 'cash' },
      { id: 's2', number: '00002', date: '2026-11-02T08:00:00.000Z', lines: [{ productId: 'p2', name: 'Кальян старый', barcode: '222', qty: 1, priceAzn: 100, costAzn: 60 }], grossAzn: 100, discountAzn: 0, totalAzn: 100, currency: 'AZN', rate: 1, totalCurrency: 100, paidAzn: 40, debtAzn: 60, customerId: 'c1', paymentMethod: 'cash' },
    ],
  };
})();
(async () => {
  await sleep(800);
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ timezoneId: 'Asia/Baku', viewport: { width: 1400, height: 900 } });
  await ctx.addInitScript((data) => { if (!localStorage.getItem('hookah_pos_local_v1') && !sessionStorage.getItem('seeded')) { localStorage.setItem('hookah_pos_local_v1', JSON.stringify(data)); sessionStorage.setItem('seeded', '1'); } }, legacy);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  const state = async (p = page) => (await p.evaluate(async () => (await fetch('/api/state')).json())).data;
  const nav = async (p) => { await page.click(`.navbtn[data-page="${p}"]`); await page.waitForTimeout(250); };
  const modalOk = async () => { await page.click('.modalback:last-child [data-ok]'); await page.waitForTimeout(250); };

  // A. legacy migration
  await page.goto('http://127.0.0.1:17831/'); await page.waitForSelector('.navbtn');
  await page.waitForTimeout(500);
  let s = await state();
  ok(s.products.length === 2 && s.sales.length === 2 && s.customers.length === 1, 'legacy data migrated into SQLite');
  ok(s.settings.storeName === 'Старый магазин' && s.settings.users?.[0]?.alg === 'sha256' && !s.settings.adminHash, 'legacy admin hash converted to a user');
  ok(/Новый клиент|Старый клиент/.test('Старый клиент'), 'noop');

  // B. admin gating on settings
  await page.click('.navbtn[data-page="settings"]'); await page.waitForTimeout(300);
  ok(await page.locator('.modalback input[type=password]').count() === 1, 'settings asks for admin password');
  await page.fill('.modalback input[type=password]', 'wrong'); await modalOk();
  ok(await page.locator('.modalback').count() === 0 && (await page.locator('#main h1').innerText()) !== 'Настройки', 'wrong password refused');
  await page.click('.navbtn[data-page="settings"]'); await page.waitForTimeout(300);
  await page.fill('.modalback input[type=password]', '1234'); await modalOk(); await page.waitForTimeout(400);
  ok((await page.locator('#main h1').innerText()) === 'Настройки', 'right password opens settings');
  s = await state();
  ok(s.settings.users[0].alg === 'pbkdf2' && s.settings.users[0].iter >= 100000, 'legacy hash upgraded to PBKDF2');
  ok(s.audit.some(a => a.action === 'admin_override'), 'override audited');

  // C. add cashier + enable login
  await page.click('[data-act="user-add"]'); await page.waitForTimeout(250);
  await page.fill('#uName', 'Кассир Лейла'); await page.selectOption('#uRole', 'cashier'); await page.fill('#uSecret', '0000'); await modalOk();
  await page.check('#sLogin'); await page.waitForTimeout(400);
  s = await state(); ok(s.settings.users.length === 2 && s.settings.loginRequired === true, 'cashier added, login required');
  await page.reload(); await page.waitForSelector('#loginSecret');
  await page.click('[data-u]:has-text("Лейла")'); await page.fill('#loginSecret', '1111'); await page.press('#loginSecret', 'Enter'); await page.waitForTimeout(500);
  ok(/Неверный/.test(await page.locator('#loginErr').innerText()), 'wrong PIN refused');
  await page.fill('#loginSecret', '0000'); await page.press('#loginSecret', 'Enter'); await page.waitForSelector('.navbtn');
  const navs = await page.$$eval('.navbtn', b => b.map(x => x.dataset.page));
  ok(!navs.includes('reports') && !navs.includes('settings'), 'cashier does not see reports/settings: ' + navs.join(','));
  await nav('products');
  ok(await page.locator('[data-act="new"]').count() === 0 && !/Закупка/.test(await page.locator('#tabBody thead').innerText()), 'cashier: no new-product button, no cost column');

  // D. cashier sale; big discount needs admin
  await nav('cash');
  await page.click('[data-act="open-shift"]'); await page.fill('#sFloat', '20'); await modalOk();
  await page.fill('#scanInput', '222'); await page.press('#scanInput', 'Enter');
  await page.fill('#discIn', '50'); await page.click('#discMode'); // percent
  await page.click('#payBtn'); await page.waitForTimeout(400);
  ok(await page.locator('.modalback input[type=password]').count() === 1, 'discount above limit asks admin');
  await page.click('.modalback [data-cancel]'); await page.waitForTimeout(200);
  await page.fill('#discIn', '10');
  await page.click('#payBtn'); await page.waitForTimeout(500);
  s = await state();
  const sale = s.sales.find(x => x.number === '00003');
  ok(sale && sale.totalAzn === 90 && sale.user === 'Кассир Лейла', 'sale 00003 (after legacy 00001/2) by cashier, total 90');
  await page.click('.modalback [data-ok]').catch(() => {});

  // E. park a cart
  await page.fill('#scanInput', '111'); await page.press('#scanInput', 'Enter');
  await page.click('[data-act="park"]'); await page.waitForTimeout(200);
  ok(await page.locator('[data-unpark]').count() === 1 && await page.locator('#cartLines .cartline').count() === 0, 'cart parked');
  await page.click('[data-unpark="0"]'); await page.waitForTimeout(200);
  ok(await page.locator('#cartLines .cartline').count() === 1, 'cart restored');
  await page.click('[data-act="clear"]'); await page.click('.modalback [data-ok]'); await page.waitForTimeout(200);

  // F. switch to admin
  await page.click('#userBtn'); await page.waitForSelector('#loginSecret');
  await page.click('[data-u]:has-text("Администратор")'); await page.fill('#loginSecret', '1234'); await page.press('#loginSecret', 'Enter'); await page.waitForSelector('#loginSecret', { state: 'detached' }); await page.waitForTimeout(400);
  ok((await page.$$eval('.navbtn', b => b.length)) === 9, 'admin sees all pages');

  // G. inventory
  await nav('products'); await page.click('.tab[data-tab="inventory"]');
  await page.fill('#iScan', '111'); await page.press('#iScan', 'Enter'); await page.waitForTimeout(200);
  await page.fill('[data-ic="p1"]', '5');
  await page.click('[data-act="inv-apply"]'); await page.waitForTimeout(250); await modalOk(); await page.waitForTimeout(400);
  s = await state(); ok(s.products.find(p => p.id === 'p1').stock === 5 && s.adjustments.some(a => a.kind === 'inventory' && a.delta === -3), 'inventory applied: 8 -> 5');

  // H. write-off
  await page.click('.tab[data-tab="writeoff"]'); await page.click('[data-act="wo-new"]'); await page.waitForTimeout(250);
  await page.fill('#pkQ', '222'); await page.press('#pkQ', 'Enter'); await page.waitForTimeout(250);
  await page.fill('#aDelta', '-1'); await page.selectOption('#aReason', 'tester'); await modalOk(); await page.waitForTimeout(300);
  s = await state(); ok(s.products.find(p => p.id === 'p2').stock === 0 && s.adjustments.some(a => a.reason === 'tester'), 'write-off tester');

  // I. CSV import
  await page.click('.tab[data-tab="list"]');
  fs.writeFileSync(require('path').join(require('os').tmpdir(), 'imp.csv'), '﻿Название;Штрихкод;Категория;Цена;Закупка;Остаток;Артикул\r\nЩипцы;333;Щипцы и инструменты;7,5;3;12;SH-1\r\nУголь старый;111;Угли;11;6;9;\r\n;;;;;;\r\nБез цены;444;;;;;\r\n');
  await page.setInputFiles('#csvFile', require('path').join(require('os').tmpdir(), 'imp.csv')); await page.waitForTimeout(300); await modalOk(); await page.waitForTimeout(500);
  s = await state();
  ok(s.products.find(p => p.barcode === '333')?.stock === 12 && s.products.find(p => p.id === 'p1').price === 11 && s.products.find(p => p.id === 'p1').stock === 9, 'CSV import adds + updates (stock via ledger)');

  // J. order tab
  await page.click('.tab[data-tab="order"]'); await page.waitForTimeout(200);
  ok(/Кальян старый/.test(await page.locator('#tabBody').innerText()), 'order list lists out-of-stock hookah');

  // K. labels dialog
  await page.click('.tab[data-tab="list"]'); await page.check('[data-sel="p2"]'); await page.click('[data-act="labels"]'); await page.waitForTimeout(250);
  ok(await page.locator('.modalback select#lLayout').count() === 1, 'label dialog opens');
  await page.click('.modalback [data-cancel]');

  // L. server backup + restore through UI
  await nav('settings'); await page.waitForSelector('.modalback input[type=password]'); await page.keyboard.type('1234', { delay: 20 }); await page.keyboard.press('Enter'); await page.waitForSelector('[data-act="backup-now"]');
  await page.click('[data-act="backup-now"]'); await page.waitForTimeout(800);
  const nBackups = await page.locator('[data-restore]').count();
  ok(nBackups >= 1, 'backup listed in settings: ' + nBackups);
  // change data, then restore
  await page.evaluate(async () => { const r = await fetch('/api/state'); const j = await r.json(); await fetch('/api/sync', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Rev': String(j.rev) }, body: JSON.stringify({ delete: { products: ['p1'] } }) }); });
  await page.click('[data-restore]:first-of-type'); await page.waitForTimeout(300); await modalOk();
  await page.waitForSelector('#loginSecret', { timeout: 8000 }); await page.waitForTimeout(300);
  s = await state(); ok(s.products.some(p => p.id === 'p1'), 'restore brought the deleted product back');

  await page.fill('#loginSecret', '1234'); await page.press('#loginSecret', 'Enter'); await page.waitForSelector('#loginSecret', { state: 'detached' }); await page.waitForTimeout(400);
  // M. conflict between two windows
  const page2 = await ctx.newPage();
  await page2.goto('http://127.0.0.1:17831/'); await page2.waitForSelector('#loginSecret');
  await page2.fill('#loginSecret', '1234'); await page2.press('#loginSecret', 'Enter'); await page2.waitForSelector('.navbtn');
  await page2.click('.navbtn[data-page="customers"]'); await page2.click('[data-act="new"]'); await page2.fill('#cName', 'Из второго окна'); await page2.click('.modalback:last-child [data-ok]'); await page2.waitForTimeout(600);
  await nav('customers'); await page.click('[data-act="new"]'); await page.fill('#cName', 'Из первого'); await modalOk(); await page.waitForTimeout(800);
  ok(await page.locator('#blockRoot .blockbox').count() === 1, 'stale window is blocked with an overlay');
  s = await state(page2); ok(!s.customers.some(c => c.name === 'Из первого'), 'stale write did not reach the database');

  console.log('ERRORS', JSON.stringify(errors, null, 1));
  console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
  await browser.close(); server.kill();
})().catch(e => { console.error('CRASH', e.message.split('\n').slice(0, 6).join('\n')); server.kill(); process.exit(1); });
