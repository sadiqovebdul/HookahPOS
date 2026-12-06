const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const dataDir = require('path').join(require('os').tmpdir(), 'hookahpos_e2e_audit');
fs.rmSync(dataDir, { recursive: true, force: true }); fs.mkdirSync(dataDir, { recursive: true });
const server = spawn(process.env.HOOKAHPOS_BIN || './hookah_linux', [], { env: { ...process.env, HOOKAHPOS_DATA_DIR: dataDir, HOOKAHPOS_NO_BROWSER: '1' }, stdio: 'ignore' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const state = async () => (await (await fetch('http://127.0.0.1:17831/api/state')).json()).data;
(async () => {
  await sleep(800);
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ timezoneId: 'Asia/Baku', viewport: { width: 1400, height: 900 } });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push('pageerror: ' + e.message)); page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto('http://127.0.0.1:17831/'); await page.waitForSelector('.navbtn');
  const nav = async (p) => { await page.click(`.navbtn[data-page="${p}"]`); await page.waitForTimeout(250); };
  const modalOk = async () => { await page.click('.modalback [data-ok]'); await page.waitForTimeout(300); };
  const h1 = async () => (await page.locator('#main h1').first().innerText());

  // ---- shift
  await nav('shift'); await page.click('[data-act="open"]'); await page.waitForSelector('#sFloat');
  await page.keyboard.type('100'); await modalOk();
  ok((await h1()).length > 0, 'shift opened');

  // ---- product dialog: scanner Enter in barcode field must not submit
  await nav('products'); await page.click('[data-act="new"]'); await page.waitForSelector('#fName');
  await page.fill('#fName', 'Уголь кокосовый'); await page.fill('#fPrice', '12,50'); await page.fill('#fCost', '8'); await page.fill('#fStock', '10');
  await page.click('#fBarcode'); await page.keyboard.type('4780000000012'); await page.keyboard.press('Enter'); await page.waitForTimeout(300);
  ok(await page.locator('.modalback #fName').count() === 1, 'Enter in barcode field keeps dialog open');
  await modalOk();
  ok((await state()).products.length === 1, 'product saved');
  for (const [n, pr, c, st, bc] of [['Колба', '45', '20', '3', '4780000000029'], ['Шланг', '15', '6', '0', '4780000000036'], ['Фольга', '2', '1', '50', '']]) {
    await page.click('[data-act="new"]'); await page.waitForSelector('#fName');
    await page.fill('#fName', n); await page.fill('#fPrice', pr); await page.fill('#fCost', c); await page.fill('#fStock', st); if (bc) await page.fill('#fBarcode', bc); await modalOk();
  }
  ok((await state()).products.length === 4, '4 products');

  // ---- CSV import without stock/cost columns must not wipe stock or cost
  const csv = 'Название;Цена\nУголь кокосовый;13,5\nНовый товар;7\n';
  fs.writeFileSync(require('path').join(require('os').tmpdir(), 'price_only.csv'), '﻿' + csv);
  await page.setInputFiles('#csvFile', require('path').join(require('os').tmpdir(), 'price_only.csv')); await page.waitForSelector('.modalback [data-ok]'); await modalOk(); await page.waitForTimeout(500);
  let s = await state(); const coal = s.products.find(p => p.name === 'Уголь кокосовый');
  ok(coal.price === 13.5 && coal.stock === 10 && coal.cost === 8, `price-only CSV keeps stock/cost: ${coal.price}/${coal.stock}/${coal.cost}`);
  const nw = s.products.find(p => p.name === 'Новый товар'); ok(nw && nw.stock === 0 && nw.cost === 0, 'new product from CSV starts at 0');

  // ---- cash: scan with the keyboard, qty edit, F9 pressed twice => one sale
  await nav('cash');
  await page.click('#scanInput'); await page.keyboard.type('4780000000012'); await page.keyboard.press('Enter'); await page.waitForTimeout(250);
  ok(await page.locator('.cartline').count() === 1, 'barcode scan adds a line');
  await page.keyboard.type('3*4780000000029'); await page.keyboard.press('Enter'); await page.waitForTimeout(250);
  ok(await page.locator('.cartline').count() === 2, '3*barcode adds second line');
  await page.fill('[data-qi]:nth-of-type(1)', '2').catch(() => {});
  // payment: cash 200, change shown
  await page.fill('#cashIn', ''); await page.click('#cashIn'); await page.keyboard.type('200'); await page.waitForTimeout(200);
  ok((await page.locator('.changebox').count()) === 1, 'change is shown');
  const before = (await state()).sales.length;
  await page.keyboard.press('F9'); await page.keyboard.press('F9'); await page.waitForTimeout(800);
  if (await page.locator('.modalback [data-ok]').count()) await modalOk();
  await page.waitForTimeout(500);
  s = await state(); ok(s.sales.length === before + 1, 'double F9 creates exactly one sale: ' + (s.sales.length - before));
  ok(s.products.find(p => p.name === 'Колба').stock === 0, 'stock reduced');

  // ---- split payment after picking USD in cash mode: split is AZN
  await page.click('#scanInput'); await page.keyboard.type('4780000000012'); await page.keyboard.press('Enter'); await page.waitForTimeout(200);
  await page.selectOption('#curSel', 'USD'); await page.waitForTimeout(150);
  await page.click('[data-mode="split"]'); await page.waitForTimeout(200);
  await page.fill('#cashIn', '5'); await page.fill('#cardIn', '8.5'); await page.waitForTimeout(200);
  await page.click('#payBtn'); await page.waitForTimeout(700);
  if (await page.locator('.modalback [data-ok]').count()) await modalOk();
  s = await state(); const sp = s.sales[s.sales.length - 1];
  ok(sp.currency === 'AZN' && sp.paidAzn === 13.5 && sp.debtAzn === 0, `split sale in AZN: ${sp.currency} paid ${sp.paidAzn} debt ${sp.debtAzn}`);

  // ---- debt sale + customer, pay debt, partial return
  await page.click('#custNew'); await page.waitForSelector('#cName'); await page.fill('#cName', 'Али'); await modalOk();
  await page.click('#scanInput'); await page.keyboard.type('4780000000012'); await page.keyboard.press('Enter'); await page.waitForTimeout(200);
  await page.click('[data-mode="debt"]'); await page.click('#payBtn'); await page.waitForTimeout(600);
  if (await page.locator('.modalback [data-ok]').count()) await modalOk();
  s = await state(); ok(s.sales[s.sales.length - 1].debtAzn === 13.5, 'debt sale recorded');
  await nav('customers'); await page.click('[data-pay]'); await page.waitForSelector('#pAmt'); await page.fill('#pAmt', '3.5'); await modalOk();
  s = await state(); ok(s.payments.length === 1, 'debt payment recorded');

  // ---- receiving with keyboard
  await nav('products'); await page.click('[data-act="goto-receive"]'); await page.waitForSelector('#rScan');
  await page.click('#rScan'); await page.keyboard.type('4780000000029'); await page.keyboard.press('Enter'); await page.waitForTimeout(250);
  ok(await page.locator('[data-rl]').count() >= 3, 'received line added');
  await page.locator('[data-rl="0"][data-f="qty"]').fill('5'); await page.locator('[data-rl="0"][data-f="cost"]').fill('21');
  await page.click('[data-act="recv-save"]'); await page.waitForSelector('.modalback [data-ok]'); await modalOk(); await page.waitForTimeout(600);
  s = await state(); ok(s.products.find(p => p.name === 'Колба').stock === 5 && s.purchases.length === 1, 'goods received');

  // ---- inventory by scanning
  await page.click('[data-tab="inventory"]'); await page.waitForSelector('#iScan');
  await page.click('#iScan'); await page.keyboard.type('4780000000029'); await page.keyboard.press('Enter'); await page.waitForTimeout(250);
  ok((await page.locator('[data-ic]').first().inputValue()) !== '' , 'inventory scan counts');

  // ---- no Cyrillic leaks on any page in AZ and EN
  for (const lang of ['az', 'en']) {
    await page.click(`[data-lang="${lang}"]`); await page.waitForTimeout(200);
    for (const p of ['cash', 'products', 'customers', 'suppliers', 'history', 'shift', 'reports']) {
      await nav(p);
      const txt = await page.evaluate(() => document.body.innerText);
      const bad = (txt.match(/[А-Яа-яЁё]{3,}[А-Яа-яЁё ]*/g) || []).filter(x => !/Уголь|Колба|Шланг|Фольга|Новый|Али|кокосовый|товар/.test(x));
      ok(!bad.length, `no Russian text left on ${p} in ${lang}` + (bad.length ? ': ' + bad.slice(0, 5).join(' | ') : ''));
    }
  }
  await page.click('[data-lang="ru"]');
  console.log('ERRORS', errors);
  await browser.close(); server.kill();
  console.log(fails ? 'FAILS: ' + fails : 'ALL PASSED');
})().catch(e => { console.log('CRASH', e.message); server.kill(); process.exit(1); });
