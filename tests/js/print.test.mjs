import test from "node:test";
import assert from "node:assert/strict";

globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, rev: 1 }) });
const store = await import("../../web/js/store.js");
const P = await import("../../web/js/print.js");
const { db } = store;

test("receipt density and font size change the CSS", () => {
  const bold = P.receiptCss(80, "bold", "m");
  assert.match(bold, /font:700 12px/);
  assert.match(bold, /-webkit-text-stroke:0\.25px/);
  const normal = P.receiptCss(80, "normal", "m");
  assert.match(normal, /font:400 12px/);
  assert.doesNotMatch(normal, /text-stroke/);
  const extra = P.receiptCss(80, "extra", "l");
  assert.match(extra, /font:800 13\.8px/);
  assert.match(extra, /-webkit-text-stroke:0\.55px/);
  assert.match(P.receiptCss(58, "bold", "s"), /font:700 9\.9px/);
  assert.match(P.receiptCss(80, undefined, undefined), /font:700 12px/); // default = bold, medium
});

test("receipt shows logo and QR only when enabled", () => {
  store._resetForTests({ settings: { storeName: "Тест", paperWidth: 80 } });
  const sale = P.sampleSale();
  let html = P.receiptHtml(sale);
  assert.ok(!html.includes('class="logo"') && !html.includes("<svg"));
  db.settings.receiptLogo = "data:image/png;base64,AAAA";
  db.settings.receiptQr = "https://instagram.com/hookah.baku";
  db.settings.receiptQrCaption = "Наш Instagram";
  html = P.receiptHtml(sale);
  assert.match(html, /<img class="logo" src="data:image\/png;base64,AAAA"/);
  assert.ok(!html.includes("<svg"), "QR is off until enabled");
  db.settings.receiptQrOn = true;
  html = P.receiptHtml(sale);
  assert.match(html, /<svg[^>]+width="30mm"/);
  assert.match(html, /Наш Instagram/);
  db.settings.paperWidth = 58;
  assert.match(P.receiptHtml(sale), /<svg[^>]+width="24mm"/);
  db.settings.receiptQr = "x".repeat(300); // too long → no QR, no crash
  assert.ok(!P.receiptHtml(sale).includes("<svg"));
});

test("the sample receipt adds up", () => {
  const s = P.sampleSale();
  assert.equal(s.lines.reduce((a, l) => a + Math.round(l.priceAzn * 100) * l.qty, 0), Math.round(s.totalAzn * 100));
});
