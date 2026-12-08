// "Monkey" test: seeds rich data, then opens every page in all 3 languages, presses every button / tab / option it finds
// (cancelling dialogs afterwards) and fails on any JavaScript error. Finds crashes that scripted scenarios do not reach.
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const dataDir = require('path').join(require('os').tmpdir(), 'hookahpos_e2e_monkey');
fs.rmSync(dataDir, { recursive: true, force: true }); fs.mkdirSync(dataDir, { recursive: true });
const server = spawn(process.env.HOOKAHPOS_BIN || './hookah_linux', [], { env: { ...process.env, HOOKAHPOS_DATA_DIR: dataDir, HOOKAHPOS_NO_BROWSER: '1' }, stdio: 'ignore' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const SKIP = /del|remove|reset|clear|restore|install|rollback|logout|quit|off|wipe|erase|cancel-receipt|void|purge/i;
(async () => {
  await sleep(900);
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ timezoneId: 'Asia/Baku', viewport: { width: 1400, height: 900 }, acceptDownloads: true });
  await ctx.route(/wa\.me|t\.me/, r => r.fulfill({ status: 200, body: 'ok' }));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/status of (400|402|404|409)|ERR_CONNECTION|favicon/.test(m.text())) errors.push('console: ' + m.text()); });
  page.on('dialog', d => d.dismiss().catch(() => {}));
  page.on('popup', p => p.close().catch(() => {}));
  await page.goto('http://127.0.0.1:17831/'); await page.waitForSelector('.navbtn');
  await page.evaluate(async () => {
    const A = await import('/js/auth.js'); const S = await import('/js/store.js'); const D = await import('/js/domain.js');
    S.db.settings.users = [{ id: 'a', name: 'Админ', role: 'admin', ...(await A.makeSecret('1234')) }];
    S.db.settings.storeName = 'Тест'; S.db.settings.allowOversell = true; S.touchSettings();
    S.put('suppliers', { id: 's1', name: 'Али', phone: '055 111 22 33' });
    for (let i = 0; i < 12; i++) S.put('products', { id: 'p' + i, name: 'Товар ' + i, barcode: '20000000000' + (10 + i), category: ['Угли', 'Колбы', 'Табак'][i % 3], price: 5 + i, cost: 2 + i / 2, stock: i * 3, minStock: 5, supplierId: i % 2 ? 's1' : '', active: true });
    S.put('products', { id: 'b1', name: 'Набор', price: 20, bundle: [{ productId: 'p1', qty: 1 }, { productId: 'p2', qty: 2 }], active: true });
    S.put('customers', { id: 'c1', name: 'Вугар', phone: '050 123 45 67', debtLimit: 100 }); S.put('customers', { id: 'c2', name: 'Нигяр' });
    D.openShift(100, 'Админ');
    const a = D.createSale({ lines: [{ productId: 'p3', qty: 2 }, { productId: 'b1', qty: 1 }], tender: { cash: 100 }, user: 'Админ' }).sale;
    D.createSale({ lines: [{ productId: 'p4', qty: 3 }], tender: {}, customerId: 'c1', user: 'Админ' });
    D.createSale({ lines: [{ productId: 'p5', qty: 40 }], tender: { card: 1000 }, user: 'Админ' });
    D.createReturn(a, [{ productId: 'p3', qty: 1 }], { method: 'cash', user: 'Админ' });
    D.receiveGoods({ supplierId: 's1', invoice: 'A1', lines: [{ productId: 'p6', qty: 5, cost: 3 }], user: 'Админ' });
    D.adjustStock(S.get('products', 'p7'), -2, { user: 'Админ' });
    D.addCashMove({ type: 'expense', amount: 5, reason: 'вода', user: 'Админ' });
    D.addCost({ date: new Date().toISOString(), amount: 300, category: 'Аренда', user: 'Админ' });
    await S.save();
  });
  await page.reload(); await page.waitForSelector('.navbtn');
  const unlock = async () => { await page.waitForTimeout(250); if (await page.locator('.modalback input[type=password]').count()) { await page.fill('.modalback input[type=password]', '1234'); await page.click('.modalback [data-ok]'); await page.waitForTimeout(400); } };
  const closeModals = async () => { for (let i = 0; i < 4; i++) { const c = page.locator('.modalback [data-cancel], .modalback [data-close]').first(); if (await c.count()) { await c.click({ timeout: 800 }).catch(() => {}); await page.waitForTimeout(120); } else break; } if (await page.locator('.modalback').count()) await page.keyboard.press('Escape'); };
  let pressed = 0;
  for (const lang of ['ru', 'az', 'en']) {
    await page.evaluate((l) => import('/js/i18n.js').then(m => m.setLang && m.setLang(l)), lang).catch(() => {});
    await page.waitForTimeout(300);
    const pages = await page.locator('.navbtn[data-page]').evaluateAll(els => els.map(e => e.dataset.page));
    for (const pg of pages) {
      await page.click(`.navbtn[data-page="${pg}"]`).catch(() => {}); await unlock(); await page.waitForTimeout(300);
      // tabs first, then buttons on each tab
      const tabs = await page.locator('[data-tab], [data-rtab]').evaluateAll(els => els.map(e => e.getAttribute('data-tab') !== null ? ['data-tab', e.getAttribute('data-tab')] : ['data-rtab', e.getAttribute('data-rtab')]));
      const variants = tabs.length ? tabs : [null];
      for (const tb of variants) {
        if (tb) { await page.click(`[${tb[0]}="${tb[1]}"]`, { timeout: 1500 }).catch(() => {}); await unlock(); await page.waitForTimeout(250); }
        const sels = await page.locator('main button, #app button, .content button').evaluateAll(els => els.filter(e => e.offsetParent && !e.disabled).slice(0, 60).map((e, i) => ({ i, text: (e.innerText || '').trim().slice(0, 30), attrs: Array.from(e.attributes).map(a => a.name + '=' + a.value).join(' ') })));
        for (let k = 0; k < sels.length; k++) {
          const s = sels[k];
          if (SKIP.test(s.attrs) || SKIP.test(s.text) || /^[×✕x]$/.test(s.text) || /data-nav|data-lang|data-theme/.test(s.attrs)) continue;
          const loc = page.locator('main button, #app button, .content button').filter({ visible: true }).nth(k);
          await loc.click({ timeout: 1200 }).catch(() => {}); pressed++;
          await page.waitForTimeout(90);
          await unlock(); await closeModals();
          if (!/\/$|\/\?/.test(new URL(page.url()).pathname + '/')) await page.goBack().catch(() => {});
        }
        // selects and text inputs
        const selects = await page.locator('select:visible').count();
        for (let k = 0; k < Math.min(selects, 8); k++) {
          const sel = page.locator('select:visible').nth(k);
          const opts = await sel.locator('option').evaluateAll(o => o.map(x => x.value));
          for (const v of opts.slice(0, 8)) { await sel.selectOption(v, { timeout: 800 }).catch(() => {}); await page.waitForTimeout(80); }
        }
        for (const txt of ['', 'а', '<b>"\'&', '999999999999', '-5', '0,5']) {
          const inputs = await page.locator('input[type=text]:visible, input:not([type]):visible, input[inputmode]:visible').count();
          for (let k = 0; k < Math.min(inputs, 4); k++) await page.locator('input[type=text]:visible, input:not([type]):visible, input[inputmode]:visible').nth(k).fill(txt, { timeout: 500 }).catch(() => {});
          await page.waitForTimeout(80);
        }
      }
    }
  }
  ok(pressed > 150, 'pressed ' + pressed + ' controls across 3 languages');
  const uniq = Array.from(new Set(errors));
  ok(uniq.length === 0, 'no JavaScript errors: ' + uniq.slice(0, 6).join(' || '));
  await browser.close(); server.kill();
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); server.kill(); process.exit(2); });
