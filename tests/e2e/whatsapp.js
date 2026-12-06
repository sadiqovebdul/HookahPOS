const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const dataDir = require('path').join(require('os').tmpdir(), 'hookahpos_e2e_whatsapp');
fs.rmSync(dataDir, { recursive: true, force: true }); fs.mkdirSync(dataDir, { recursive: true });
const calls = []; let refuseText = false;
const stub = http.createServer((req, res) => {
  let b = ''; req.on('data', c => b += c); req.on('end', () => {
    let j = {}; try { j = JSON.parse(b); } catch {}
    calls.push({ path: req.url, auth: req.headers.authorization, body: j });
    res.setHeader('content-type', 'application/json');
    if (refuseText && j.type === 'text') { res.statusCode = 400; return res.end(JSON.stringify({ error: { message: 'Re-engagement message', code: 131047 } })); }
    res.end(JSON.stringify({ messages: [{ id: 'wamid.1' }] }));
  });
}).listen(18997);
const server = spawn(process.env.HOOKAHPOS_BIN || './hookah_linux', [], { env: { ...process.env, HOOKAHPOS_DATA_DIR: dataDir, HOOKAHPOS_NO_BROWSER: '1', HOOKAHPOS_WHATSAPP_BASE: 'http://127.0.0.1:18997' }, stdio: 'ignore' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const TOK = 'EAAGabcdefghijklmnopqrstuvwxyz0123456789';
(async () => {
  await sleep(900);
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ timezoneId: 'Asia/Baku', viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto('http://127.0.0.1:17831/'); await page.waitForSelector('.navbtn');
  const unlock = async () => { await page.waitForTimeout(300); if (await page.locator('.modalback input[type=password]').count()) { await page.fill('.modalback input[type=password]', '1234'); await page.click('.modalback [data-ok]'); await page.waitForTimeout(500); } };
  await page.evaluate(async () => {
    const A = await import('/js/auth.js'); const S = await import('/js/store.js'); const D = await import('/js/domain.js');
    S.db.settings.users = [{ id: 'a', name: 'Админ', role: 'admin', ...(await A.makeSecret('1234')) }];
    S.db.settings.storeName = 'Кальянная Тест'; S.touchSettings();
    S.put('products', { id: 'p1', name: 'Уголь', barcode: '1111111111', category: 'Угли', price: 20, cost: 8, stock: 50, active: true });
    D.openShift(100, 'Админ');
    D.createSale({ lines: [{ productId: 'p1', qty: 3 }], tender: { cash: 60 }, user: 'Админ' });
    await S.save();
  });
  await page.reload(); await page.waitForSelector('.navbtn');

  // icons are our own svg, no emoji airplane / plain "WA" text
  await page.click('.navbtn[data-page="reports"]'); await unlock();
  ok(await page.locator('[data-share="tg"] svg.mi').count() === 1 && await page.locator('[data-share="wa"] svg.mi').count() === 1, 'report buttons carry icons');
  ok(!/✈/.test(await page.locator('[data-share="tg"]').innerText()), 'no emoji airplane');
  ok(await page.locator('.app-footer a.wa svg').count() === 1, 'footer WhatsApp link has an icon');

  // not configured: the WhatsApp button opens wa.me (manual) and nothing hits the API
  let waUrl = ''; await ctx.route(/wa\.me/, r => { waUrl = r.request().url(); r.fulfill({ status: 200, body: 'ok' }); });
  await page.click('[data-share="wa"]'); await page.waitForTimeout(800);
  ok(/wa\.me\/\?text=/.test(waUrl) && calls.length === 0, 'not configured: opens wa.me, no API call');

  // settings
  await page.click('.navbtn[data-page="settings"]'); await unlock(); await page.waitForSelector('#xWhatsapp #xWaToken');
  await page.fill('#xWaToken', 'bad'); await page.fill('#xWaPhone', '123456789012345'); await page.fill('#xWaTo', '+994 50 123-45-67');
  await page.click('[data-x="wa-save"]'); await unlock(); await page.waitForTimeout(500);
  ok((await (await fetch('http://127.0.0.1:17831/api/whatsapp')).json()).configured === false, 'bad token refused');
  await page.fill('#xWaToken', TOK); await page.fill('#xWaPhone', '123456789012345'); await page.fill('#xWaTo', '+994 50 123-45-67'); await page.fill('#xWaTpl', 'shift_report');
  await page.click('[data-x="wa-save"]'); await unlock(); await page.waitForTimeout(500);
  const st = await (await fetch('http://127.0.0.1:17831/api/whatsapp')).json();
  ok(st.configured && st.to === '+994501234567' && st.template === 'shift_report' && !JSON.stringify(st).includes(TOK), 'saved, number normalised, token not returned');
  await page.click('[data-x="wa-test"]'); await page.waitForTimeout(700);
  ok(calls.length === 1 && calls[0].body.type === 'text' && calls[0].auth === 'Bearer ' + TOK && calls[0].path === '/123456789012345/messages', 'test message sent as text with the token in the header');

  // report buttons now send through the API
  calls.length = 0;
  await page.click('.navbtn[data-page="reports"]'); await unlock(); await page.click('[data-rtab="overview"]').catch(() => {});
  await page.click('[data-share="wa"]'); await page.waitForTimeout(800);
  ok(calls.length === 1 && /Кальянная Тест/.test(calls[0].body.text?.body || ''), 'reports → WhatsApp goes through the API with the report text');

  // shift close sends automatically; outside the 24 h window the template is used
  calls.length = 0; refuseText = true;
  await page.click('.navbtn[data-page="shift"]'); await page.waitForTimeout(300);
  await page.click('[data-act="close"]'); await page.waitForSelector('#cCount'); await page.fill('#cCount', '160'); await page.click('.modalback [data-ok]');
  await page.waitForTimeout(1500);
  const tpl = calls.find(c => c.body.type === 'template');
  ok(calls.length === 2 && calls[0].body.type === 'text' && !!tpl, 'shift close: text refused, template sent: ' + calls.map(c => c.body.type).join('+'));
  const param = tpl?.body.template?.components?.[0]?.parameters?.[0]?.text || '';
  ok(tpl?.body.template?.name === 'shift_report' && /Смена №0*1/.test(param) && !/[\n\t]/.test(param) && !/ {4}/.test(param), 'template variable is one clean line: ' + param.slice(0, 70));

  // auto switch off
  await page.waitForTimeout(500); if (await page.locator('.modalback [data-cancel]').count()) await page.click('.modalback [data-cancel]');
  await page.click('.navbtn[data-page="settings"]'); await unlock(); await page.waitForSelector('#xWaAuto');
  await page.uncheck('#xWaAuto'); await page.waitForTimeout(300);
  ok(await page.evaluate(async () => (await import('/js/store.js')).db.settings.whatsappAuto) === false, 'automatic sending can be switched off');
  // switch to AZ / EN: panel is translated
  await page.click('[data-lang="az"]'); await page.waitForTimeout(500);
  ok(!/[А-Яа-я]/.test(await page.locator('#xWhatsapp').innerText()), 'WhatsApp panel has no Russian left in AZ');
  await page.click('[data-lang="en"]'); await page.waitForTimeout(500);
  ok(!/[А-Яа-я]/.test(await page.locator('#xWhatsapp').innerText()), 'WhatsApp panel has no Russian left in EN');
  ok(errors.filter(e => !/status of 400/.test(e)).length === 0, 'no JS errors ' + errors.slice(0, 3).join(' || '));
  await browser.close(); server.kill(); stub.close();
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); server.kill(); process.exit(2); });
