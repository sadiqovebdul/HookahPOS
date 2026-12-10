// Printing through a hidden iframe: receipts (58/80 mm), Z-reports, price labels, order lists.
import { qrSvg } from "./qr.js";
import { db, get } from "./store.js";
import { esc, cents } from "./util.js";
import { t, moneyPlain, fmtDateTime, fmtDate, fmtTime } from "./i18n.js";
import { barcodeSvg } from "./barcode.js";
import { salePayments, shiftStats } from "./domain.js";

const METHOD_LABEL = () => ({ cash: t("Наличные"), card: t("Карта"), transfer: t("Перевод"), debt: t("В долг"), split: t("Разные") });

export function printHtml(html, pageCss = "", title = "HookahPOS") {
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
  frame.setAttribute("aria-hidden", "true");
  document.body.appendChild(frame);
  const doc = frame.contentDocument;
  doc.open();
  doc.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${pageCss}</style></head><body>${html}</body></html>`);
  doc.close();
  const cleanup = () => setTimeout(() => frame.remove(), 500);
  const go = () => {
    try {
      frame.contentWindow.focus();
      frame.contentWindow.addEventListener("afterprint", cleanup);
      frame.contentWindow.print();
    } catch {
      cleanup();
    }
    setTimeout(() => frame.isConnected && frame.remove(), 5 * 60 * 1000);
  };
  // give embedded SVG a tick to lay out
  if (doc.readyState === "complete") setTimeout(go, 50);
  else frame.onload = () => setTimeout(go, 50);
}

const DENSITY = { normal: { weight: 400, bold: 700, stroke: 0 }, bold: { weight: 700, bold: 800, stroke: 0.25 }, extra: { weight: 800, bold: 900, stroke: 0.55 } };
export const receiptCss = (w, density = db.settings.receiptDensity, fontScale = db.settings.receiptFont) => {
  const d = DENSITY[density] || DENSITY.bold;
  const k = { s: 0.9, m: 1, l: 1.15 }[fontScale] || 1;
  const px = (n) => Math.round(n * k * 10) / 10;
  return `
@page{size:${w}mm auto;margin:2mm}
*{box-sizing:border-box}
body{font:${d.weight} ${px(w === 58 ? 11 : 12)}px/1.35 Arial,Helvetica,sans-serif;width:${w - 6}mm;margin:0 auto;color:#000;${d.stroke ? `-webkit-text-stroke:${d.stroke}px #000` : ""}}
.c{text-align:center}.b{font-weight:${d.bold}}.sm{font-size:${px(w === 58 ? 10 : 11)}px;font-weight:${d.weight}}
h2{margin:0 0 2px;font-size:${px(w === 58 ? 15 : 17)}px}
.dash{border-top:1px dashed #000;margin:6px 0}
.row{display:flex;justify-content:space-between;gap:6px;margin:2px 0}
.row .n{flex:1;min-width:0;word-break:break-word}
.big{font-size:${px(w === 58 ? 14 : 16)}px;font-weight:${d.bold}}
.muted{color:#000}
.logo{display:block;margin:0 auto 4px;width:70%;image-rendering:pixelated}
.qr{text-align:center;margin-top:6px}.qr svg{display:block;margin:0 auto}`;
};

export function receiptHtml(sale) {
  const s = db.settings;
  const cust = sale.customerId ? get("customers", sale.customerId) : null;
  const L = METHOD_LABEL();
  const lines = sale.lines
    .map((l) => `<div class="row"><span class="n">${esc(l.name)}<br><span class="sm muted">${l.qty} × ${moneyPlain(l.priceAzn)}${l.listPriceAzn && l.listPriceAzn > l.priceAzn ? ` (−${Math.round((1 - l.priceAzn / l.listPriceAzn) * 100)}%)` : ""}</span></span><b>${moneyPlain((cents(l.priceAzn) * l.qty) / 100)}</b></div>`)
    .join("");
  const pays = salePayments(sale)
    .map((p) => `<div class="row"><span>${esc(L[p.method] || p.method)}</span><span>${moneyPlain(p.amountAzn)} AZN</span></div>`)
    .join("");
  const cur = sale.currency && sale.currency !== "AZN" ? `<div class="row"><span>${esc(t("В валюте"))}</span><span>${moneyPlain(sale.totalCurrency)} ${esc(sale.currency)}</span></div>` : "";
  const logo = s.receiptLogo ? `<img class="logo" src="${esc(s.receiptLogo)}" alt="">` : "";
  const qr = s.receiptQrOn && s.receiptQr ? qrSvg(s.receiptQr, Number(s.paperWidth) === 58 ? 24 : 30, 3, "mm") : "";
  return `<div class="c">${logo}<h2>${esc(s.storeName || "Hookah POS")}</h2>${s.storeAddress ? `<div class="sm">${esc(s.storeAddress)}</div>` : ""}${s.storePhone ? `<div class="sm">${esc(s.storePhone)}</div>` : ""}${s.storeTaxId ? `<div class="sm">${esc(t("VÖEN"))}: ${esc(s.storeTaxId)}</div>` : ""}</div>
<div class="dash"></div>
<div class="row"><span>${esc(t("Чек"))} №${esc(sale.number)}</span><span>${esc(fmtDateTime(sale.date))}</span></div>
${sale.user ? `<div class="row"><span>${esc(t("Кассир"))}</span><span>${esc(sale.user)}</span></div>` : ""}
${cust ? `<div class="row"><span>${esc(t("Клиент"))}</span><span>${esc(cust.name)}</span></div>` : ""}
<div class="dash"></div>${lines}<div class="dash"></div>
${sale.discountAzn > 0 ? `<div class="row"><span>${esc(t("Сумма"))}</span><span>${moneyPlain(sale.grossAzn)}</span></div><div class="row"><span>${esc(t("Скидка"))}</span><span>−${moneyPlain(sale.discountAzn)}</span></div>` : ""}
<div class="row big"><span>${esc(t("ИТОГО"))}</span><span>${moneyPlain(sale.totalAzn)} AZN</span></div>${cur}
${pays}
${sale.changeAzn > 0 ? `<div class="row"><span>${esc(t("Сдача"))}</span><span>${moneyPlain(sale.changeAzn)} AZN</span></div>` : ""}
${sale.debtAzn > 0 ? `<div class="row b"><span>${esc(t("В долг"))}</span><span>${moneyPlain(sale.debtAzn)} AZN</span></div>` : ""}
${sale.voided ? `<div class="c b" style="margin-top:6px">*** ${esc(t("АННУЛИРОВАН"))} ***</div>` : ""}
<div class="dash"></div>
<div class="c sm">${esc(s.receiptFooter || "")}</div>
${s.receiptNonFiscal ? `<div class="c sm muted" style="margin-top:3px">${esc(t("Не является фискальным документом"))}</div>` : ""}
${qr ? `<div class="qr">${qr}${s.receiptQrCaption ? `<div class="sm">${esc(s.receiptQrCaption)}</div>` : ""}</div>` : ""}
<div style="height:6mm"></div>`;
}
/** A made-up receipt for the settings preview and the test print. */
export function sampleSale() {
  return { id: "sample", number: "00000", date: new Date().toISOString(), user: t("Кассир"), customerId: null, lines: [{ name: t("Пример товара"), qty: 2, priceAzn: 12.5 }, { name: t("Другой товар"), qty: 1, priceAzn: 3.2 }], grossAzn: 28.2, discountAzn: 0, totalAzn: 28.2, payments: [{ method: "cash", amountAzn: 28.2 }], paidAzn: 28.2, changeAzn: 1.8, debtAzn: 0 };
}
export const printReceipt = (sale) => printHtml(receiptHtml(sale), receiptCss(Number(db.settings.paperWidth) || 80), "Receipt " + sale.number);

export function zReportHtml(shift, st = shiftStats(shift)) {
  const s = db.settings;
  const L = METHOD_LABEL();
  const row = (a, b, cls = "") => `<div class="row ${cls}"><span>${esc(a)}</span><span>${esc(b)}</span></div>`;
  const m = (x) => moneyPlain(x);
  const closed = !!shift.closedAt;
  return `<div class="c"><h2>${esc(s.storeName || "Hookah POS")}</h2><div class="b">${esc(closed ? t("Z-ОТЧЁТ (закрытие смены)") : t("X-ОТЧЁТ (смена открыта)"))}</div></div>
<div class="dash"></div>
${row(t("Смена") + " №", shift.number)}
${row(t("Открыта"), fmtDateTime(shift.openedAt) + (shift.openedBy ? " · " + shift.openedBy : ""))}
${closed ? row(t("Закрыта"), fmtDateTime(shift.closedAt) + (shift.closedBy ? " · " + shift.closedBy : "")) : ""}
<div class="dash"></div>
${row(t("Чеков"), st.count)}
${row(t("Продажи"), m(st.total))}
${st.discount ? row(t("в т.ч. скидки"), m(st.discount)) : ""}
${row(t("Возвраты"), "−" + m(st.refunds))}
${row(t("Итого выручка"), m(st.net), "b big")}
<div class="dash"></div>
${row(L.cash, m(st.byMethod.cash))}${row(L.card, m(st.byMethod.card))}${row(L.transfer, m(st.byMethod.transfer))}
${st.debt ? row(t("Продано в долг"), m(st.debt)) : ""}
<div class="dash"></div>
${row(t("Наличных в начале"), m(shift.openingCash))}
${row(t("+ Продажи наличными"), m(st.byMethod.cash))}
${st.debtByMethod.cash ? row(t("+ Погашение долгов"), m(st.debtByMethod.cash)) : ""}
${st.refundByMethod.cash ? row(t("− Возвраты наличными"), m(st.refundByMethod.cash)) : ""}
${st.cashOut ? row(t("− Расходы и изъятия"), m(st.cashOut)) : ""}
${st.cashIn ? row(t("+ Внесения"), m(st.cashIn)) : ""}
${row(t("Должно быть в кассе"), m(st.expectedCash), "b")}
${closed ? row(t("Посчитано"), m(shift.countedCash), "b") + row(t("Расхождение"), (shift.diff > 0 ? "+" : "") + m(shift.diff), "b big") : ""}
${shift.note ? `<div class="sm">${esc(shift.note)}</div>` : ""}
<div class="dash"></div><div class="sm">${esc(t("Подпись кассира"))}: ____________</div><div style="height:8mm"></div>`;
}
export const printZReport = (shift) => printHtml(zReportHtml(shift), receiptCss(Number(db.settings.paperWidth) || 80), "Z " + shift.number);

/* ---------------- price labels ---------------- */
export const LABEL_LAYOUTS = {
  "a4-3x8": { name: "A4: 3 × 8 (70 × 37 мм)", w: 70, h: 37, cols: 3, rows: 8, page: "A4", margin: "0" },
  "a4-4x10": { name: "A4: 4 × 10 (52 × 29 мм)", w: 52.5, h: 29.7, cols: 4, rows: 10, page: "A4", margin: "0" },
  "roll-58x40": { name: "Рулон 58 × 40 мм", w: 58, h: 40, cols: 1, rows: 1, page: "58mm 40mm", margin: "0" },
  "roll-40x30": { name: "Рулон 40 × 30 мм", w: 40, h: 30, cols: 1, rows: 1, page: "40mm 30mm", margin: "0" },
};

/** items: [{product, copies}] */
export function labelsHtml(items, layoutId) {
  const L = LABEL_LAYOUTS[layoutId] || LABEL_LAYOUTS["a4-3x8"];
  const small = L.h < 32;
  const cells = [];
  for (const { product: p, copies } of items) {
    for (let i = 0; i < copies; i++) {
      let bc = "";
      if (p.barcode) {
        try {
          bc = barcodeSvg(p.barcode, { moduleWidth: 1.5, height: small ? 26 : 34, showText: true, fontSize: small ? 9 : 11 });
        } catch {
          bc = `<div class="sm">${esc(p.barcode)}</div>`;
        }
      }
      cells.push(`<div class="lb"><div class="nm">${esc(p.name)}</div><div class="pr">${moneyPlain(p.price)} ₼</div><div class="bc">${bc}</div></div>`);
    }
  }
  const perPage = L.cols * L.rows;
  const pages = [];
  for (let i = 0; i < cells.length; i += perPage) pages.push(`<div class="sheet">${cells.slice(i, i + perPage).join("")}</div>`);
  const css = `@page{size:${L.page};margin:${L.margin}}*{box-sizing:border-box}body{margin:0;font-family:Arial,Helvetica,sans-serif;color:#000}
.sheet{display:grid;grid-template-columns:repeat(${L.cols},${L.w}mm);grid-auto-rows:${L.h}mm;page-break-after:always;${L.cols > 1 ? "" : "width:" + L.w + "mm;"}}
.sheet:last-child{page-break-after:auto}
.lb{width:${L.w}mm;height:${L.h}mm;padding:${small ? 1.2 : 2}mm ${small ? 1.5 : 2.5}mm;overflow:hidden;display:flex;flex-direction:column;align-items:center;justify-content:space-between;text-align:center}
.nm{font-size:${small ? 8 : 10}px;font-weight:700;line-height:1.15;max-height:2.4em;overflow:hidden}
.pr{font-size:${small ? 14 : 18}px;font-weight:800}
.bc svg{max-width:100%;height:auto;max-height:${small ? 11 : 14}mm}.sm{font-size:9px}`;
  return { html: pages.join(""), css };
}
export function printLabels(items, layoutId) {
  const { html, css } = labelsHtml(items, layoutId);
  printHtml(html, css, "Labels");
}

/* ---------------- supplier order (print / copy) ---------------- */
export function orderText(supplierName, rows) {
  const head = `${t("Заказ поставщику")}${supplierName ? ": " + supplierName : ""} (${fmtDate(new Date())})`;
  return head + "\n" + rows.map((r, i) => `${i + 1}. ${r.product.name} — ${r.qty} ${t("шт")}`).join("\n");
}
export function printOrder(supplierName, rows) {
  const body = `<h2>${esc(t("Заказ поставщику"))}${supplierName ? ": " + esc(supplierName) : ""}</h2><div>${esc(db.settings.storeName || "")} · ${esc(fmtDate(new Date()))}</div><table><thead><tr><th>#</th><th>${esc(t("Товар"))}</th><th>${esc(t("Остаток"))}</th><th>${esc(t("Заказать"))}</th></tr></thead><tbody>${rows.map((r, i) => `<tr><td>${i + 1}</td><td>${esc(r.product.name)}</td><td>${r.product.stock}</td><td><b>${r.qty}</b></td></tr>`).join("")}</tbody></table>`;
  printHtml(body, `@page{size:A4;margin:14mm}body{font:13px Arial,sans-serif}table{border-collapse:collapse;width:100%;margin-top:12px}th,td{border:1px solid #888;padding:6px 8px;text-align:left}`, "Order");
}
