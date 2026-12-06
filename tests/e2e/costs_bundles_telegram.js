const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const dataDir = require('path').join(require('os').tmpdir(), 'hookahpos_e2e_costs_bundles_telegram');
fs.rmSync(dataDir, { recursive: true, force: true }); fs.mkdirSync(dataDir, { recursive: true });
const tgCalls = [];
const stub = http.createServer((req, res) => {
  let b = ''; req.on('data', c => b += c); req.on('end', () => {
    const f = new URLSearchParams(b); tgCalls.push({ path: req.url, chat: f.get('chat_id'), text: f.get('text') });
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/getUpdates')) return res.end(JSON.stringify({ ok: true, result: [{ message: { chat: { id: 555, type: 'private', first_name: 'Али' } } }] }));
    res.end('{"ok":true,"result":{}}');
  });
}).listen(18999);
const server = spawn(process.env.HOOKAHPOS_BIN || './hookah_linux', [], { env: { ...process.env, HOOKAHPOS_DATA_DIR: dataDir, HOOKAHPOS_NO_BROWSER: '1', HOOKAHPOS_TELEGRAM_BASE: 'http://127.0.0.1:18999' }, stdio: 'ignore' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const api = async (p) => (await (await fetch('http://127.0.0.1:17831' + p)).json());
const state = async () => (await api('/api/state')).data;
const TOK = '123456789:AAEabcdefghijklmnopqrstuvwxyz_12345';
(async () => {
  await sleep(900);
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ timezoneId: 'Asia/Baku', viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push('pageerror: ' + e.message)); page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto('http://127.0.0.1:17831/'); await page.waitForSelector('.navbtn');
  const nav = async (p) => { await page.click(`.navbtn[data-page="${p}"]`); await page.waitForTimeout(300); };
  const unlock = async () => { await page.waitForTimeout(300); if (await page.locator('.modalback input[type=password]').count()) { await page.fill('.modalback input[type=password]', '1234'); await page.click('.modalback [data-ok]'); await page.waitForTimeout(500); } };
  const modalOk = async () => { await page.click('.modalback [data-ok]'); await page.waitForTimeout(350); };

  // info boot id + restart flag
  const i1 = await api('/api/info'); ok(typeof i1.boot === 'string' && i1.boot.length >= 8, 'api/info has boot id: ' + i1.boot);

  await page.evaluate(async () => {
    const A = await import('/js/auth.js'); const S = await import('/js/store.js'); const D = await import('/js/domain.js');
    S.db.settings.users = [{ id: 'a', name: 'Админ', role: 'admin', ...(await A.makeSecret('1234')) }];
    S.db.settings.storeName = 'Кальянная Тест'; S.touchSettings();
    S.put('products', { id: 'p1', name: 'Уголь кокосовый', barcode: '1111111111', category: 'Угли', price: 20, cost: 8, stock: 50, active: true });
    S.put('products', { id: 'p2', name: 'Колба', barcode: '2222222222', category: 'Колбы', price: 45, cost: 20, stock: 10, minStock: 3, active: true });
    S.put('products', { id: 'p3', name: 'Табак', barcode: '3333333333', category: 'Табак', price: 30, cost: 12, stock: 100, active: true });
    D.openShift(100, 'Админ');
    D.createSale({ lines: [{ productId: 'p3', qty: 2 }], tender: { cash: 60 }, user: 'Админ' });
    await S.save();
  });
  await page.reload(); await page.waitForSelector('.navbtn');

  // ---- bundle via UI
  await nav('products');
  await page.click('[data-act="new"]'); await page.waitForSelector('#fName');
  await page.fill('#fName', 'Набор Старт'); await page.fill('#fPrice', '55');
  await page.check('#fBundle'); await page.waitForTimeout(200);
  await page.fill('#fBSearch', 'Колба'); await page.waitForTimeout(200); await page.click('[data-badd="p2"]');
  await page.fill('#fBSearch', 'Уголь'); await page.waitForTimeout(200); await page.click('[data-badd="p1"]');
  await page.fill('[data-bq="1"]', '2'); await page.dispatchEvent('[data-bq="1"]', 'change');
  await modalOk();
  let s = await state(); const bun = s.products.find(p => p.name === 'Набор Старт');
  ok(bun && bun.bundle?.length === 2, 'bundle saved with 2 parts');
  ok(bun && bun.cost === 36 && bun.stock === 10, `bundle cost=${bun?.cost} (20+2*8=36) stock=${bun?.stock} (min(10, 50/2=25)=10)`);

  // sell bundle through the cash desk
  await nav('cash');
  await page.fill('#scanInput', 'Набор Старт'); await page.keyboard.press('Enter'); await page.waitForTimeout(400);
  if (await page.locator('.modalback .pickrow, .modalback [data-pick]').count()) await page.locator('.modalback .pickrow, .modalback [data-pick]').first().click();
  await page.waitForTimeout(300);
  await page.click('#payBtn'); await page.waitForTimeout(700); if (await page.locator('.modalback [data-ok]').count()) await modalOk();
  s = await state(); const sale = s.sales.at(-1);
  ok(sale.lines[0].productId === bun.id && sale.totalAzn === 55, 'bundle sale total 55');
  const p1 = s.products.find(p => p.id === 'p1'), p2 = s.products.find(p => p.id === 'p2');
  ok(p1.stock === 48 && p2.stock === 9, `components deducted: coal ${p1.stock} (48), flask ${p2.stock} (9)`);
  ok(s.products.find(p => p.id === bun.id).stock === 9, 'bundle stock recomputed to 9');
  // void/return restores
  const vr = await page.evaluate(async (id) => { const D = await import('/js/domain.js'); const S = await import('/js/store.js'); const sale = S.db.sales.at(-1); const r = D.voidSale ? D.voidSale(sale, 'тест', 'Админ') : null; await S.save(); return r; }, sale.id).catch(e => 'err ' + e.message);
  s = await state();
  ok(s.products.find(p => p.id === 'p1').stock === 50 && s.products.find(p => p.id === 'p2').stock === 10, 'void restores component stock (' + JSON.stringify(vr)?.slice(0, 60) + ')');

  // ---- costs page
  await nav('costs'); await unlock();
  
  await page.click('[data-act="new"]', { timeout: 5000 }); await page.waitForSelector('#cAmt');
  await page.fill('#cAmt', '40'); await page.fill('#cCat', 'Аренда'); await modalOk();
  await page.click('[data-act="recur"]'); await page.waitForSelector('#rAmt');
  await page.fill('#rCat', 'Зарплата'); await page.fill('#rAmt', '300'); await page.fill('#rDay', '1'); await modalOk();
  s = await state();
  ok(s.costs.some(c => c.category === 'Аренда' && c.amountAzn === 40), 'manual cost saved');
  ok(s.costs.some(c => c.category === 'Зарплата' && c.amountAzn === 300 && c.recurId), 'recurring cost applied this month');
  ok((s.settings.recurringCosts || []).length === 1, 'template saved');
  const before = s.costs.length;
  await page.reload(); await page.waitForSelector('.navbtn'); await page.waitForTimeout(500);
  s = await state(); ok(s.costs.length === before, 'recurring not duplicated after reload');
  await nav('costs'); await unlock(); const txt = await page.locator('.stats').innerText();
  ok(/340/.test(txt), 'costs page shows 340 total: ' + txt.replace(/\n/g, ' ').slice(0, 120));
  // delete manual
  await page.locator('[data-del]').first().click(); await page.waitForTimeout(250); await modalOk();
  s = await state(); ok(s.costs.length === before - 1, 'cost deleted');

  // ---- reports: net profit + assortment tab
  await nav('reports'); await unlock(); await page.waitForTimeout(300);
  ok(/Чистая прибыль|Net profit|Xalis/i.test(await page.locator('#main, main, body').first().innerText()), 'reports show net profit');
  await page.click('[data-rtab="assortment"]'); await page.waitForTimeout(400);
  const body = await page.locator('body').innerText();
  ok(/Табак/.test(body) && /Колба/.test(body), 'assortment lists products');
  ok(/Уголь кокосовый/.test(body), 'assortment lists unsold coal too');

  // ---- Telegram settings UI
  await nav('settings'); await page.waitForSelector('.modalback input[type=password]'); await page.fill('.modalback input[type=password]', '1234'); await modalOk(); await page.waitForTimeout(600);
  ok(await page.locator('#xTelegram').count() === 1, 'telegram panel present');
  await page.fill('#xTgToken', TOK).catch(async () => { await page.locator('#xTelegram input').first().fill(TOK); });
  await page.click('[data-x="tg-detect"]'); await page.waitForTimeout(700);
  ok(await page.locator('[data-x="tg-pick"]').count() >= 1, 'chat id detected from stub');
  await page.click('[data-x="tg-pick"]'); await page.waitForTimeout(200);
  await page.click('[data-x="tg-save"]'); await page.waitForTimeout(500);
  if (await page.locator('.modalback input[type=password]').count()) { await page.fill('.modalback input[type=password]', '1234'); await modalOk(); }
  let tg = await api('/api/telegram'); ok(tg.configured === true && tg.chat === '555', 'telegram saved: ' + JSON.stringify(tg));
  ok(!JSON.stringify(tg).includes(TOK), 'token never returned by API');
  await page.click('[data-x="tg-test"]'); await page.waitForTimeout(600);
  ok(tgCalls.some(c => c.path.endsWith('/sendMessage') && c.chat === '555'), 'test message sent via stub');

  // ---- report share buttons + auto send at shift close
  tgCalls.length = 0;
  await nav('reports'); await unlock(); await page.click('[data-rtab="overview"]'); await page.waitForTimeout(300);
  await page.click('[data-share="tg"]'); await page.waitForTimeout(700);
  ok(tgCalls.some(c => /Кальянная Тест/.test(c.text || '') && /Чистая прибыль/.test(c.text || '')), 'reports → Telegram contains store name and net profit');
  tgCalls.length = 0;
  await nav('shift'); await page.waitForTimeout(300);
  await page.click('[data-act="close"]'); await page.waitForSelector('#cCount');
  await page.fill('#cCount', '160'); await modalOk();
  await page.waitForTimeout(900);
  if (await page.locator('.modalback [data-cancel]').count()) await page.click('.modalback [data-cancel]');
  ok(tgCalls.some(c => /Смена №/.test(c.text || '') && c.chat === '555'), 'auto report sent on shift close: ' + (tgCalls[0]?.text || '').split('\n').slice(0, 2).join(' | '));

  // WhatsApp share opens wa.me
  await page.waitForTimeout(300);
  await nav('reports'); await unlock(); await page.click('[data-rtab="overview"]').catch(()=>{});
  let waUrl = ''; await ctx.route(/wa\.me|whatsapp/, r => { waUrl = r.request().url(); r.fulfill({ status: 200, body: 'ok' }); });
  const [pop] = await Promise.all([ctx.waitForEvent('page', { timeout: 3000 }).catch(() => null), page.click('[data-share="wa"]')]);
  await page.waitForTimeout(500); ok(/wa\.me\/\?text=/.test(waUrl) && /%D0%A1%D0%BC%D0%B5%D0%BD|%D0%A7%D0%B8%D1%81%D1%82|Hookah|%D0%9A%D0%B0%D0%BB%D1%8C/.test(waUrl), 'WhatsApp share opens wa.me with text: ' + waUrl.slice(0, 70));

  ok(errors.length === 0, 'no JS errors ' + errors.slice(0, 3).join(' || '));
  await browser.close(); server.kill(); stub.close();
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); server.kill(); process.exit(2); });
