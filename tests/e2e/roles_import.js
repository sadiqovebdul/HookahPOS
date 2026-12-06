const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const dataDir = require('path').join(require('os').tmpdir(), 'hookahpos_e2e_roles_import');
fs.rmSync(dataDir, { recursive: true, force: true }); fs.mkdirSync(dataDir, { recursive: true });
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

  // ---- seed: admin 1234, cashier Лейла 0000 + cashier Анар 1111, products, login on
  await page.evaluate(async () => {
    const A = await import('/js/auth.js'); const S = await import('/js/store.js');
    const mk = async (name, role, secret) => ({ id: name, name, role, ...(await A.makeSecret(secret)) });
    S.db.settings.users = [await mk('Админ', 'admin', '1234'), await mk('Лейла', 'cashier', '0000'), await mk('Анар', 'cashier', '1111')];
    S.db.settings.loginRequired = true; S.db.settings.maxCashierDiscount = 10;
    S.touchSettings();
    S.put('products', { id: 'p1', name: 'Уголь кокосовый', barcode: '1111111111', category: 'Угли', price: 20, cost: 8, stock: 50, active: true });
    S.put('products', { id: 'p2', name: 'Колба', barcode: '2222222222', category: 'Колбы', price: 45, cost: 20, stock: 20, active: true });
    S.put('suppliers', { id: 's1', name: 'Поставщик А', phone: '' });
    await S.save();
  });
  await page.reload();
  const login = async (name, pin) => { await page.waitForSelector('#loginSecret'); await page.click(`[data-u]:has-text("${name}")`); await page.keyboard.type(pin); await page.keyboard.press('Enter'); await page.waitForSelector('.navbtn'); await page.waitForTimeout(300); };
  const switchTo = async (name, pin) => { await page.click('#userBtn'); await login(name, pin); };
  const navs = async () => page.$$eval('.navbtn', b => b.map(x => x.dataset.page));

  // ---- admin opens shift
  await login('Админ', '1234');
  ok((await navs()).includes('suppliers'), 'admin sees Поставщики');
  await nav('shift'); await page.click('[data-act="open"]'); await page.waitForSelector('#sFloat'); await page.keyboard.type('100'); await modalOk();

  // ---- Лейла: sale with changed price
  await switchTo('Лейла', '0000');
  let n = await navs();
  ok(!n.includes('suppliers') && !n.includes('reports') && !n.includes('settings'), 'cashier does not see suppliers/reports/settings: ' + n);
  await nav('cash');
  await page.click('#scanInput'); await page.keyboard.type('1111111111'); await page.keyboard.press('Enter'); await page.waitForTimeout(250);
  // lower price within 10% -> no password
  await page.click('[data-pr="p1"]'); await page.waitForSelector('#pbInput'); await page.fill('#pbInput', '18.5'); await modalOk();
  ok(await page.locator('.modalback input[type=password]').count() === 0, 'cashier -7.5% price: no admin prompt');
  ok(/18[.,]50/.test(await page.locator('.cartline').first().innerText()), 'cart shows new price 18.50');
  // deeper cut -> asks admin, cancel keeps price
  await page.click('[data-pr="p1"]'); await page.waitForSelector('#pbInput'); await page.fill('#pbInput', '10'); await modalOk();
  ok(await page.locator('.modalback input[type=password]').count() === 1, 'cashier -50% price asks admin');
  await page.click('.modalback [data-cancel]'); await page.waitForTimeout(250);
  ok(/18[.,]50/.test(await page.locator('.cartline').first().innerText()), 'price unchanged after cancel');
  // raising needs no password
  await page.click('[data-pr="p1"]'); await page.waitForSelector('#pbInput'); await page.fill('#pbInput', '25'); await modalOk();
  ok(await page.locator('.modalback input[type=password]').count() === 0 && /25[.,]00/.test(await page.locator('.cartline').first().innerText()), 'cashier price increase needs no admin password');
  await page.click('[data-pr="p1"]'); await page.waitForSelector('#pbInput'); await page.fill('#pbInput', '18.5'); await modalOk();
  await page.click('#payBtn'); await page.waitForTimeout(600);
  if (await page.locator('.modalback [data-ok]').count()) await modalOk();
  let s = await state(); let sale = s.sales[0];
  ok(sale && sale.lines[0].priceAzn === 18.5 && sale.lines[0].listPriceAzn === 20 && sale.totalAzn === 18.5 && sale.user === 'Лейла', 'sale saved with line price 18.5, by Лейла');
  ok(s.products.find(p => p.id === 'p1').price === 20, 'catalogue price intact');

  // ---- Анар: own sale
  await switchTo('Анар', '1111');
  await nav('cash');
  await page.click('#scanInput'); await page.keyboard.type('3*2222222222'); await page.keyboard.press('Enter'); await page.waitForTimeout(250);
  await page.click('#payBtn'); await page.waitForTimeout(600);
  if (await page.locator('.modalback [data-ok]').count()) await modalOk();
  s = await state(); ok(s.sales.length === 2 && s.sales[1].user === 'Анар', 'Анар sale saved');
  await nav('history');
  let rows = await page.locator('#hBody tbody tr').count();
  let txt = await page.locator('#hBody tbody').innerText();
  ok(rows === 1 && /Анар/.test(txt) && !/Лейла/.test(txt), 'Анар sees only his own receipt (rows=' + rows + ')');
  // cashier shift page: blind
  await nav('shift');
  txt = await page.locator('#main').innerText();
  ok(!/Размен на начало|Прошлые смены/.test(txt), 'shift page hides opening float / past shifts for cashier');
  ok(/Чеков/.test(txt) && /1\b/.test(txt), 'shift page shows own receipt count');
  await page.click('[data-act="close"]'); await page.waitForSelector('#cCount');
  txt = await page.locator('.modalback').innerText();
  ok(/Должно быть наличными/.test(txt) && /253[.,]50/.test(txt), 'close dialog shows expected cash to cashier'); await page.fill('#cCount','90'); await page.waitForTimeout(200); ok(/Недостача/.test(await page.locator('#diffBox').innerText()), 'cashier sees shortage live'); 
  await page.click('.modalback [data-cancel]'); await page.waitForTimeout(200);
  // products / receiving: no purchase sums
  await nav('products'); await page.click('[data-act="goto-receive"]').catch(() => {}); await page.waitForSelector('#rScan');
  await page.click('#rScan'); await page.keyboard.type('2222222222'); await page.keyboard.press('Enter'); await page.waitForTimeout(300);
  txt = await page.locator('#tabBody').innerText();
  ok(!/Закупка|Маржа|Сумма/.test(txt) && await page.locator('[data-f="cost"]').count() === 0, 'cashier receiving shows no cost/margin/sum');
  await page.locator('[data-rl="0"][data-f="qty"]').fill('4'); // must not throw
  await page.click('[data-act="recv-save"]'); await page.waitForSelector('.modalback [data-ok]');
  ok(!/\d+[.,]\d\d\s*₼/.test(await page.locator('.modalback').innerText()), 'receive confirm text has no money amount');
  await modalOk(); await page.waitForTimeout(600);
  s = await state(); const rc = s.purchases.at(-1);
  ok(s.products.find(p => p.id === 'p2').stock === 21 && rc && rc.costAzn === 20, 'received 4 pcs, cost kept as in catalogue: stock ' + s.products.find(p => p.id === 'p2').stock);

  // ---- Админ sees everything
  await switchTo('Админ', '1234');
  await nav('history');
  rows = await page.locator('#hBody tbody tr').count();
  txt = await page.locator('#hBody tbody').innerText();
  ok(rows === 2 && /Анар/.test(txt) && /Лейла/.test(txt), 'admin sees all receipts');
  await nav('suppliers'); ok((await page.locator('#main h1').innerText()).length > 0, 'admin can open Поставщики');
  await nav('shift'); txt = await page.locator('#main').innerText(); ok(/Должно быть наличными/.test(txt) && /Чеков/.test(txt), 'admin sees full shift summary');

  // ---- cash search: leftovers never reappear
  await nav('cash');
  await page.click('#scanInput'); await page.keyboard.type('уг'); await page.waitForTimeout(250);
  ok(await page.locator('.producttile').count() === 1, 'search "уг" -> 1 tile');
  await page.click('.catchips [data-cat="Колбы"]'); await page.waitForTimeout(250);
  ok((await page.inputValue('#scanInput')) === '' && await page.locator('.producttile').count() === 1 && /Колба/.test(await page.locator('.producttile').innerText()), 'category click clears search and shows only that category');
  await page.click('#scanInput'); await page.keyboard.type('кол'); await page.keyboard.press('Control+A'); await page.keyboard.press('Backspace'); await page.keyboard.type('уг'); await page.waitForTimeout(250);
  ok((await page.inputValue('#scanInput')) === 'уг', 'deleting and retyping shows only the new text');
  await nav('products'); await nav('cash');
  ok((await page.inputValue('#scanInput')) === '' && await page.locator('.catchips .active').innerText().then(x => /Все|All/i.test(x)), 'returning to the till starts with empty search and category "all"');
  // tile click clears query
  await page.click('#scanInput'); await page.keyboard.type('кол'); await page.waitForTimeout(200);
  await page.click('.producttile'); await page.waitForTimeout(250);
  ok((await page.inputValue('#scanInput')) === '', 'after adding a product by tile the search text is cleared');

  // ---- CSV import with AZ headers incl. Brend / Kod / Barkod
  await page.click('[data-lang="az"]'); await nav('products'); await page.click('[data-tab="list"]'); await page.waitForTimeout(200);
  fs.writeFileSync(require('path').join(require('os').tmpdir(), 'az.csv'), '﻿Ad;Barkod;Kateqoriya;Qiymət;Alış;Qalıq;Kod;Brend;Minimum\nTest məhsul;9990001112223;Tütün;5,5;3;7;KD-1;AlFakher;2\n');
  await page.setInputFiles('#csvFile', require('path').join(require('os').tmpdir(), 'az.csv')); await page.waitForSelector('.modalback [data-ok]');
  ok(!/Tanınmayan|Не распознаны/.test(await page.locator('.modalback').innerText()), 'AZ template: all columns recognised');
  await modalOk(); await page.waitForTimeout(500);
  s = await state(); const tp = s.products.find(p => p.name === 'Test məhsul');
  ok(tp && tp.barcode === '9990001112223' && tp.brand === 'AlFakher' && tp.sku === 'KD-1' && tp.stock === 7 && tp.minStock === 2, 'AZ CSV: barcode+brand+sku imported: ' + JSON.stringify(tp && [tp.barcode, tp.brand, tp.sku]));
  // our own template download in each language round-trips
  fs.writeFileSync(require('path').join(require('os').tmpdir(), 'en.csv'), 'Name,Barcode,Category,Price,Cost,Stock,SKU,Brand,Minimum\nEN item,8880001112223,Tobacco,4,2,3,E-1,Adalya,1\n');
  await page.setInputFiles('#csvFile', require('path').join(require('os').tmpdir(), 'en.csv')); await page.waitForSelector('.modalback [data-ok]'); await modalOk(); await page.waitForTimeout(500);
  s = await state(); const ep = s.products.find(p => p.name === 'EN item'); ok(ep && ep.barcode === '8880001112223' && ep.brand === 'Adalya', 'EN CSV: barcode+brand imported');
  // Excel-mangled barcode is reported, not stored
  fs.writeFileSync(require('path').join(require('os').tmpdir(), 'sci.csv'), 'Название;Штрихкод;Цена;Бренд\nПорченый;4,78E+12;3;X\nХороший;4780000000999;3;Y\n');
  await page.click('[data-lang="ru"]'); await page.waitForTimeout(200);
  await page.setInputFiles('#csvFile', require('path').join(require('os').tmpdir(), 'sci.csv')); await page.waitForSelector('.modalback [data-ok]');
  ok(/E\+12|Excel/.test(await page.locator('.modalback').innerText()), 'Excel-mangled barcode warning is shown');
  await modalOk(); await page.waitForTimeout(500);
  s = await state(); ok(!s.products.find(p => p.name === 'Порченый') && s.products.find(p => p.name === 'Хороший')?.brand === 'Y', 'mangled row skipped, good row imported');

  console.log('ERRORS', errors);
  await browser.close(); server.kill();
  console.log(fails ? 'FAILS: ' + fails : 'ALL PASSED');
})().catch(e => { console.log('CRASH', e.message); server.kill(); process.exit(1); });
