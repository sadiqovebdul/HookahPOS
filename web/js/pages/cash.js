import { db, get, put } from "../store.js";
import { $, $$, esc, uid, num, int, cents, r2, norm } from "../util.js";
import { t, money, fmtNum, fmtCur, fmtDateTime } from "../i18n.js";
import { toast, on, modal, confirmBox, head, pill, promptBox } from "../ui.js";
import { register, rerender, go } from "../router.js";
import { daySummary, activeProducts, findByCode, debtMap, createSale, calcTotals, currentShift, lowStock, minOf } from "../domain.js";
import { session, isAdmin, hasAdmin, requireAdmin, audit, userName, isCashier } from "../auth.js";
import { printReceipt } from "../print.js";
import { productDialog } from "./productform.js";
import { openShiftDialog } from "./shifts.js";

const PARK_KEY = "hookah_pos_parked";
const LIMIT = 150;

const state = {
  cart: [], // {productId, qty}
  discountMode: "amount", // amount | percent
  discountValue: "",
  customerId: "",
  currency: null,
  mode: null, // cash | card | transfer | split | debt
  cashIn: "",
  cardIn: "",
  transferIn: "",
  q: "",
  cat: "*",
  lastSaleId: null,
};
let parked = loadParked();

function loadParked() {
  try {
    const a = JSON.parse(localStorage.getItem(PARK_KEY) || "[]");
    return Array.isArray(a) ? a.filter((x) => x && Array.isArray(x.cart)) : [];
  } catch {
    return [];
  }
}
function saveParked() {
  try {
    localStorage.setItem(PARK_KEY, JSON.stringify(parked));
  } catch {}
}

const curMode = () => state.mode || db.settings.defaultPaymentMethod || "cash";
// Foreign currency only makes sense for cash; card, transfer, split and debt are always in AZN.
const curCur = () => (curMode() === "cash" ? state.currency || db.settings.defaultCurrency || "AZN" : "AZN");
const rateOf = (c) => Number(db.settings.rates?.[c]) || 1;

export function categoryList() {
  const out = db.settings.categories.slice();
  for (const p of db.products) if (p.category && !out.includes(p.category)) out.push(p.category);
  return out;
}

function discountAzn(gross) {
  const v = num(state.discountValue);
  if (!(v > 0)) return 0;
  if (state.discountMode === "percent") return Math.min(gross, Math.round(cents(gross) * Math.min(100, v)) / 10000);
  return Math.min(gross, v);
}

function cartInfo() {
  const lines = [];
  for (const it of state.cart) {
    const p = get("products", it.productId);
    if (p) lines.push({ p, qty: it.qty, priceAzn: Number.isFinite(it.price) ? it.price : p.price, changed: Number.isFinite(it.price) && it.price !== p.price });
  }
  const gross = calcTotals(lines, 0).gross;
  const disc = discountAzn(gross);
  const totals = calcTotals(lines, disc);
  const pct = totals.gross ? (totals.discount / totals.gross) * 100 : 0;
  return { lines, ...totals, pct, count: lines.reduce((a, l) => a + l.qty, 0) };
}

/** What the customer hands over, converted to AZN, for the active payment mode. */
function tenderOf(info) {
  const mode = curMode();
  const rate = rateOf(curCur());
  const cashAzn = (v) => {
    const n = num(v);
    return Number.isFinite(n) && n > 0 ? r2(n * rate) : 0;
  };
  if (mode === "cash") return { cash: state.cashIn === "" ? info.total : cashAzn(state.cashIn) };
  if (mode === "card") return { card: info.total };
  if (mode === "transfer") return { transfer: info.total };
  if (mode === "debt") return {};
  const card = Math.max(0, num(state.cardIn) || 0);
  const transfer = Math.max(0, num(state.transferIn) || 0);
  return { cash: cashAzn(state.cashIn), card, transfer };
}

function payPreview(info) {
  const tender = tenderOf(info);
  const total = cents(info.total);
  const card = cents(tender.card), transfer = cents(tender.transfer), cashIn = cents(tender.cash);
  const cashDue = total - card - transfer;
  const applied = Math.min(cashIn, Math.max(0, cashDue));
  return {
    tender,
    change: cashIn > cashDue ? (cashIn - Math.max(0, cashDue)) / 100 : 0,
    debt: Math.max(0, cashDue - applied) / 100,
    over: card + transfer > total,
  };
}

/* ---------------- rendering ---------------- */
function daySumHtml() {
  const d = daySummary();
  const cell = (label, value, extra = "") => `<div class="daycell"><div class="muted" style="font-size:11px">${esc(label)}</div><div style="font-weight:800;font-size:16px">${value}</div>${extra}</div>`;
  return `<div class="panel pad" id="daySum" style="margin-bottom:12px;display:flex;gap:26px;flex-wrap:wrap;align-items:center"><b style="font-size:12px;color:var(--muted)">${esc(t("СЕГОДНЯ"))}</b>${cell(t("Выручка"), money(d.revenue))}${cell(t("Чеков"), d.count + (d.count ? `<span class="muted" style="font-size:11px;font-weight:400"> · ${esc(t("средний"))} ${money(d.avgCheck)}</span>` : ""))}${cell(t("Прибыль"), money(d.profit))}${d.shiftOpen ? cell(t("Наличных в кассе"), money(d.expectedCash)) : ""}${d.debt > 0 ? cell(t("Продано в долг"), money(d.debt)) : ""}</div>`;
}

function render() {
  const s = db.settings;
  const shift = currentShift();
  const low = s.showLowStockAlert === false ? [] : lowStock();
  const banner = !shift && s.requireShift
    ? `<div class="notice warn" style="margin-bottom:12px;display:flex;align-items:center;justify-content:space-between;gap:12px"><span><b>${esc(t("Смена не открыта."))}</b> ${esc(t("Откройте смену, чтобы начать продажи."))}</span><button class="primary" data-act="open-shift">${esc(t("Открыть смену"))}</button></div>`
    : "";
  const lowHtml = low.length
    ? `<div class="notice warn" style="margin-bottom:12px"><b>${esc(t("Мало на складе ({n}):", { n: low.length }))}</b> ${low.slice(0, 6).map((x) => esc(x.name) + " — " + x.stock).join(" · ")}${low.length > 6 ? " · …" : ""} <button class="linkbtn" data-act="to-order">${esc(t("Заказать у поставщика"))}</button></div>`
    : "";
  const sumHtml = (isAdmin() || !hasAdmin() || Date.now() < session.elevatedUntil) && !isCashier() && s.showDaySummary !== false ? daySumHtml() : "";
  return `${head(t("Новая продажа"), t("Сканируйте штрихкод или найдите товар. Пример: 5*штрихкод — сразу 5 штук."), `<span class="muted" style="font-size:12px">F2 ${esc(t("поиск"))} · F8 ${esc(t("отложить"))} · F9 ${esc(t("оплата"))}</span>`)}${banner}${sumHtml}${lowHtml}
<div class="cashgrid"><section class="panel pad" id="catalog">${catalogHtml()}</section><section class="panel pad" id="cartPanel">${cartHtml()}</section></div>`;
}

function catalogHtml() {
  const prods = activeProducts();
  const cats = categoryList().filter((c) => prods.some((p) => p.category === c));
  const hasFav = prods.some((p) => p.favorite);
  const chips = [["*", t("Все")], ...(hasFav ? [["★", "★ " + t("Избранное")]] : []), ...cats.map((c) => [c, t(c)])];
  return `<div class="scanrow"><input id="scanInput" class="searchbox" placeholder="▣  ${esc(t("Штрихкод или название товара…"))}" autocomplete="off" value="${esc(state.q)}"><button class="primary" data-act="scan-go">${esc(t("Найти"))}</button></div>
<div class="catchips">${chips.map(([id, label]) => `<button data-cat="${esc(id)}" class="${state.cat === id ? "active" : ""}">${esc(label)}</button>`).join("")}</div><div id="tiles">${tilesHtml()}</div>`;
}

function filtered() {
  const q = norm(state.q.trim());
  let list = activeProducts();
  if (state.cat === "★") list = list.filter((p) => p.favorite);
  else if (state.cat !== "*") list = list.filter((p) => p.category === state.cat);
  if (q) {
    const words = q.split(/\s+/);
    list = list.filter((p) => {
      const hay = norm(`${p.name} ${p.barcode || ""} ${p.sku || ""} ${p.brand || ""} ${p.category || ""}`);
      return words.every((w) => hay.includes(w));
    });
  }
  return list.sort((a, b) => (b.favorite ? 1 : 0) - (a.favorite ? 1 : 0) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

function tilesHtml() {
  const all = filtered();
  if (!db.products.length)
    return `<div class="empty">${esc(t("Товаров пока нет. Добавьте первый товар."))}<br><button class="primary" style="margin-top:12px" data-act="new-product">＋ ${esc(t("Добавить товар"))}</button></div>`;
  if (!all.length) return `<div class="empty">${esc(t("Ничего не найдено"))}</div>`;
  const list = all.slice(0, LIMIT);
  const inCart = new Map(state.cart.map((c) => [c.productId, c.qty]));
  return `<div class="productsgrid">${list
    .map((p) => {
      const stock = Number(p.stock) || 0;
      const cls = stock <= 0 ? "out" : stock <= minOf(p) ? "low" : "";
      const n = inCart.get(p.id);
      return `<button class="producttile ${cls}" data-add="${p.id}">${p.favorite ? '<span class="star">★</span>' : ""}<span class="pname">${esc(p.name)}</span><span class="pmeta">${esc(p.category ? t(p.category) : "")}${p.category ? " · " : ""}${esc(t("ост."))} <b>${stock}</b>${n ? ` · <b>🛒${n}</b>` : ""}</span><span class="price">${money(p.price)}</span></button>`;
    })
    .join("")}</div>${all.length > LIMIT ? `<div class="muted" style="margin-top:10px;font-size:12px">${esc(t("Показаны первые {n} из {m}. Уточните поиск.", { n: LIMIT, m: all.length }))}</div>` : ""}`;
}

function cartHtml() {
  const info = cartInfo();
  const mode = curMode();
  const cur = curCur();
  const rate = rateOf(cur);
  const pv = payPreview(info);
  const cust = state.customerId ? get("customers", state.customerId) : null;
  const dm = debtMap();
  const customers = db.customers.slice().sort((a, b) => a.name.localeCompare(b.name));
  const last = state.lastSaleId ? get("sales", state.lastSaleId) : db.sales.filter((s) => !s.voided).slice(-1)[0];
  const lines = info.lines.length
    ? info.lines
        .map(
          ({ p, qty, priceAzn, changed }) => `<div class="cartline"><div><div class="cartname">${esc(p.name)}</div><div class="cartdetail"><button class="linkbtn" data-pr="${p.id}" title="${esc(t("Изменить цену"))}" style="${changed ? "font-weight:800;color:var(--amber, #b7791f)" : ""}">${money(priceAzn)} ✎</button>${changed ? ` <s class="muted">${money(p.price)}</s> <span class="pill ${priceAzn < p.price ? "green" : "amber"}">${priceAzn < p.price ? "−" : "+"}${fmtNum(Math.abs(Math.round((1 - priceAzn / (p.price || 1)) * 1000) / 10), 1)}%</span>` : ""} × ${qty} = <b>${money((cents(priceAzn) * qty) / 100)}</b> · ${esc(t("ост."))} ${p.stock}</div><button class="linkbtn" data-rm="${p.id}">${esc(t("Убрать"))}</button></div><div class="qtybox"><button data-q="${p.id}" data-d="-1">−</button><input data-qi="${p.id}" value="${qty}" inputmode="numeric" aria-label="${esc(t("Количество"))}"><button data-q="${p.id}" data-d="1">+</button></div></div>`,
        )
        .join("")
    : `<div class="empty">${esc(t("Корзина пока пуста"))}</div>`;
  const parkedHtml = parked.length
    ? `<div class="parked">${parked.map((x, i) => `<button class="small" data-unpark="${i}" title="${esc(t("Вернуть отложенный чек"))}">⏸ ${esc(x.label || "#" + (i + 1))}</button>`).join("")}</div>`
    : "";
  const modes = [["cash", t("Наличные")], ["card", t("Карта")], ["transfer", t("Перевод")], ["split", t("Разные")], ["debt", t("В долг")]];
  let payBox = "";
  const q = (v) => v.toFixed(2);
  if (mode === "cash") {
    const exact = r2(info.total / rate);
    const quick = (cur === "AZN" ? [5, 10, 20, 50, 100] : [10, 20, 50, 100]).filter((v) => v >= exact);
    payBox = `<div class="field"><label>${esc(t("Принято"))} (${esc(cur)})</label><div style="display:flex;gap:8px"><input id="cashIn" inputmode="decimal" placeholder="${q(exact)}" value="${esc(state.cashIn)}"><select id="curSel" style="width:92px">${["AZN", "USD", "EUR"].map((c) => `<option ${c === cur ? "selected" : ""}>${c}</option>`).join("")}</select></div></div><div class="quickcash"><button class="small" data-cash="${q(exact)}">${esc(t("Без сдачи"))}</button>${quick.slice(0, 5).map((v) => `<button class="small" data-cash="${v}">${v}</button>`).join("")}</div>${pv.change > 0 ? `<div>${esc(t("Сдача"))}: <span class="changebox">${fmtNum(pv.change / (cur === "AZN" ? 1 : 1))} ₼</span></div>` : ""}${pv.debt > 0 ? `<div class="notice warn">${esc(t("Недостача {x} уйдёт в долг клиента", { x: money(pv.debt) }))}</div>` : ""}`;
  } else if (mode === "split") {
    payBox = `<div class="formgrid three"><div class="field"><label>${esc(t("Наличные"))}</label><input id="cashIn" inputmode="decimal" value="${esc(state.cashIn)}" placeholder="0.00"></div><div class="field"><label>${esc(t("Карта"))}</label><input id="cardIn" inputmode="decimal" value="${esc(state.cardIn)}" placeholder="0.00"></div><div class="field"><label>${esc(t("Перевод"))}</label><input id="transferIn" inputmode="decimal" value="${esc(state.transferIn)}" placeholder="0.00"></div></div>${pv.change > 0 ? `<div>${esc(t("Сдача"))}: <span class="changebox">${money(pv.change)}</span></div>` : ""}${pv.debt > 0 ? `<div class="notice warn">${esc(t("В долг: {x}", { x: money(pv.debt) }))}</div>` : ""}${pv.over ? `<div class="notice bad">${esc(t("Карта и перевод больше суммы чека"))}</div>` : ""}`;
  } else if (mode === "debt") {
    payBox = `<div class="notice warn">${esc(t("Вся сумма записывается в долг клиента."))}</div>`;
  }
  const disc = state.discountMode === "percent" ? "%" : "₼";
  return `<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><h2 style="font-size:18px;margin:0">${esc(t("Корзина"))}</h2><div class="actions"><span class="pill">${info.count} ${esc(t("шт"))}</span><button class="small" data-act="park" ${info.lines.length ? "" : "disabled"}>⏸ ${esc(t("Отложить"))}</button><button class="small danger" data-act="clear" ${info.lines.length ? "" : "disabled"}>${esc(t("Очистить"))}</button></div></div>${parkedHtml}<div id="cartLines" style="max-height:34vh;overflow:auto">${lines}</div>
<div class="checkout"><div class="formgrid"><div class="field"><label>${esc(t("Скидка"))}</label><div style="display:flex;gap:6px"><input id="discIn" inputmode="decimal" value="${esc(state.discountValue)}" placeholder="0"><button id="discMode" style="width:46px" title="${esc(t("Сумма / проценты"))}">${disc}</button></div></div><div class="field"><label>${esc(t("Клиент"))}</label><div style="display:flex;gap:6px"><select id="custSel"><option value="">${esc(t("Без клиента"))}</option>${customers.map((c) => `<option value="${c.id}" ${state.customerId === c.id ? "selected" : ""}>${esc(c.name)}${dm.get(c.id) > 0 ? " · " + esc(t("долг")) + " " + fmtNum(dm.get(c.id)) : ""}</option>`).join("")}</select><button id="custNew" style="width:42px" title="${esc(t("Новый клиент"))}">＋</button></div></div></div>
<div class="paymodes">${modes.map(([id, label]) => `<button data-mode="${id}" class="${mode === id ? "active" : ""}">${esc(label)}</button>`).join("")}</div>${payBox}
<div><div class="totalrow"><span>${esc(t("Сумма"))}</span><b>${money(info.gross)}</b></div>${info.discount > 0 ? `<div class="totalrow"><span>${esc(t("Скидка"))}${info.pct ? ` (${fmtNum(info.pct, info.pct % 1 ? 1 : 0)}%)` : ""}</span><b>− ${money(info.discount)}</b></div>` : ""}<div class="totalrow final"><span>${esc(t("К оплате"))}</span><span>${cur === "AZN" ? money(info.total) : `${fmtCur(info.total / rate, cur)} <small class="muted">(${money(info.total)})</small>`}</span></div></div>
<button class="success big" id="payBtn" ${info.lines.length ? "" : "disabled"}>✔ ${esc(t("Оплатить"))} (F9)</button>
<div class="lastsale"><div><b>${esc(t("Последний чек"))}</b><div class="muted">${last ? `№${esc(last.number)} · ${money(last.totalAzn)} · ${esc(fmtDateTime(last.date))}` : esc(t("Продаж пока нет"))}</div></div><button class="small" data-act="reprint" ${last ? "" : "disabled"}>🖨 ${esc(t("Печать"))}</button></div></div>`;
}

/* ---------------- cart operations ---------------- */
function addToCart(id, qty = 1) {
  const p = get("products", id);
  if (!p) return false;
  const have = state.cart.find((c) => c.productId === id);
  const next = (have?.qty || 0) + qty;
  if (next > (Number(p.stock) || 0) && !db.settings.allowOversell) {
    toast(t("Недостаточно товара «{n}»: на складе {s}", { n: p.name, s: p.stock }), "bad");
    return false;
  }
  if (have) have.qty = next;
  else state.cart.push({ productId: id, qty: next });
  return true;
}

function refreshCart() {
  const el = $("#cartPanel");
  if (!el) return;
  const active = document.activeElement?.id;
  el.innerHTML = cartHtml();
  if (active && $("#" + active)) {
    const input = $("#" + active);
    input.focus();
    try {
      const l = input.value.length;
      input.setSelectionRange(l, l);
    } catch {}
  }
}
const refreshTiles = () => {
  const el = $("#tiles");
  if (el) el.innerHTML = tilesHtml();
};

async function scan(raw) {
  let v = String(raw || "").trim();
  if (!v) return;
  let qty = 1;
  const m = v.match(/^(\d{1,3})\*(.+)$/);
  if (m) {
    qty = int(m[1]);
    v = m[2].trim();
  }
  let p = findByCode(v) || activeProducts().find((x) => norm(x.name) === norm(v));
  if (!p) {
    const found = filtered().filter(() => true);
    state.q = v;
    const list = filtered();
    if (list.length === 1) p = list[0];
    else if (list.length > 1) {
      refreshTiles();
      toast(t("Найдено: {n}. Выберите товар.", { n: list.length }));
      return;
    } else {
      state.q = "";
      const inp0 = $("#scanInput");
      if (inp0) inp0.value = "";
      refreshTiles();
      if (/^[0-9A-Za-z\-]{6,}$/.test(v) && (await confirmBox(t("Товар с кодом «{c}» не найден. Создать?", { c: v })))) {
        if (!(await requireAdmin(t("создание товара")))) return;
        const created = await productDialog(null, { barcode: v });
        if (created) addToCart(created.id, qty);
        rerender();
      } else toast(t("Товар не найден"), "bad");
      return;
    }
  }
  state.q = "";
  const input = $("#scanInput");
  if (input) input.value = "";
  if (addToCart(p.id, qty)) refreshCart();
  refreshTiles();
}

let paying = false;
async function pay() {
  if (paying) return; // F9 pressed twice / double click must not create two receipts
  paying = true;
  try {
    await payInner();
  } finally {
    paying = false;
  }
}

async function payInner() {
  const info = cartInfo();
  if (!info.lines.length) return;
  const s = db.settings;
  if (s.requireShift && !currentShift()) {
    if (await confirmBox(t("Смена не открыта. Открыть сейчас?"))) await openShiftDialog();
    rerender();
    return;
  }
  if (isCashier() && info.pct > (Number(s.maxCashierDiscount) || 0) + 1e-9) {
    if (!(await requireAdmin(t("скидка выше {p}%", { p: s.maxCashierDiscount })))) return;
  }
  const pv = payPreview(info);
  if (pv.over) return toast(t("Карта и перевод больше суммы чека"), "bad");
  if ((pv.debt > 0 || curMode() === "debt") && !state.customerId) return toast(t("Для продажи в долг выберите клиента"), "bad");
  if (s.confirmSale && !(await confirmBox(t("Завершить продажу на {x}?", { x: money(info.total) })))) return;
  const btn = $("#payBtn");
  if (btn) btn.disabled = true;
  const rate = rateOf(curCur());
  const res = createSale({
    lines: state.cart.map((c) => ({ productId: c.productId, qty: c.qty, priceAzn: Number.isFinite(c.price) ? c.price : undefined })),
    discountAzn: info.discount,
    customerId: state.customerId || null,
    tender: pv.tender,
    currency: curCur(),
    rate,
    user: userName(),
  });
  if (res.error) {
    const msg = {
      stock: t("Недостаточно товара «{n}»: на складе {s}", { n: res.product?.name, s: res.have }),
      no_shift: t("Смена не открыта"),
      need_customer: t("Для продажи в долг выберите клиента"),
      overpay_noncash: t("Карта и перевод больше суммы чека"),
      debt_limit: t("Лимит долга клиента превышен: долг {o}, в долг {a}, лимит {l}", { o: money(res.owed), a: money(res.add), l: money(res.limit) }),
    }[res.error] || t("Не удалось завершить продажу");
    toast(msg, "bad");
    if (btn) btn.disabled = false;
    return;
  }
  const { sale } = res;
  if (res.oversold) audit("oversell", "№" + sale.number);
  if (info.pct >= 30) audit("big_discount", `№${sale.number}: ${fmtNum(info.pct, 0)}%`);
  state.lastSaleId = sale.id;
  state.cart = [];
  state.discountValue = "";
  state.customerId = "";
  state.cashIn = state.cardIn = state.transferIn = "";
  state.mode = null;
  state.currency = null;
  rerender();
  const saved = await import("../store.js").then((m) => m.save());
  if (!saved) toast(t("Продажа проведена, но не сохранена на диск! Проверьте индикатор сохранения."), "bad");
  if (sale.changeAzn > 0 || sale.debtAzn > 0) await saleDone(sale);
  else toast(t("Продажа №{n} проведена", { n: sale.number }));
  if (s.autoPrintReceipt) printReceipt(sale);
  $("#scanInput")?.focus();
}

function saleDone(sale) {
  return modal({
    title: t("Продажа №{n}", { n: sale.number }),
    size: "narrow",
    ok: t("Новая продажа"),
    cancel: t("Печать чека"),
    body: `<div style="text-align:center"><div class="muted">${esc(t("Итого"))}</div><div style="font-size:26px;font-weight:800">${money(sale.totalAzn)}</div>${sale.changeAzn > 0 ? `<div class="muted" style="margin-top:10px">${esc(t("Сдача"))}</div><div style="font-size:38px;font-weight:850;color:var(--green)">${money(sale.changeAzn)}</div>` : ""}${sale.debtAzn > 0 ? `<div class="notice warn" style="margin-top:10px">${esc(t("В долг"))}: ${money(sale.debtAzn)}</div>` : ""}</div>`,
  }).then((r) => {
    if (r === null) printReceipt(sale);
  });
}

/* ---------------- events ---------------- */
function mount(root) {
  on(root, "click", "[data-add]", (el) => {
    if (addToCart(el.dataset.add)) {
      // the search text is only a way to find the product: once it is in the cart, start clean
      state.q = "";
      const inp = $("#scanInput");
      if (inp) inp.value = "";
      refreshCart();
      refreshTiles();
    }
    $("#scanInput")?.focus();
  });
  on(root, "click", "[data-cat]", (el) => {
    state.cat = el.dataset.cat;
    state.q = ""; // choosing a category must not be combined with an old search text
    $("#catalog").innerHTML = catalogHtml();
    $("#scanInput")?.focus();
  });
  on(root, "click", "[data-pr]", async (el) => {
    const c = state.cart.find((x) => x.productId === el.dataset.pr);
    const p = c && get("products", c.productId);
    if (!p) return;
    const cur = Number.isFinite(c.price) ? c.price : p.price;
    const raw = await promptBox(t("Новая цена за 1 шт, ₼ — или скидка: 10% / -2"), { title: p.name, value: String(cur), hint: t("Обычная цена: {p}. «15» — новая цена, «10%» — скидка 10%, «-2» — минус 2 ₼ с цены. Пусто — вернуть как в каталоге.", { p: money(p.price) }), ok: t("Применить") });
    if (raw === null || raw === undefined) return;
    const txt = String(raw).trim();
    if (txt === "") { delete c.price; refreshCart(); refreshTiles(); $("#scanInput")?.focus(); return; }
    // "10%" = discount in percent, "-2" = minus 2 ₼ per unit, "15" = the new unit price
    const pct = /^-?\s*\d+([.,]\d+)?\s*%$/.test(txt);
    const minus = !pct && /^-\s*\d/.test(txt);
    const v = pct ? num(txt.replace("%", "").replace("-", "")) : num(txt.replace("-", ""));
    if (!Number.isFinite(v) || v < 0 || (pct && v > 100)) return toast(t("Неверная цена"), "bad");
    const nv = Math.max(0, Math.round((pct ? p.price * (1 - v / 100) : minus ? p.price - v : v) * 100) / 100);
    if (nv === p.price) { delete c.price; }
    else {
      // a cashier may raise the price freely, but may lower it only within the discount limit; a deeper cut needs the administrator
      const lowest = p.price * (1 - (Number(db.settings.maxCashierDiscount) || 0) / 100);
      if (isCashier() && nv < lowest - 1e-9 && !(await requireAdmin(t("изменение цены")))) return;
      if (nv < (Number(p.cost) || 0) && !isCashier() && !(await confirmBox(t("Цена ниже закупки ({c}). Продолжить?", { c: money(p.cost) })))) return;
      c.price = nv;
      audit("price_change", `${p.name}: ${p.price} → ${nv}`);
    }
    refreshCart();
    refreshTiles();
    $("#scanInput")?.focus();
  });
  on(root, "click", "[data-rm]", (el) => {
    state.cart = state.cart.filter((c) => c.productId !== el.dataset.rm);
    refreshCart();
    refreshTiles();
  });
  on(root, "click", "[data-q]", (el) => {
    const c = state.cart.find((x) => x.productId === el.dataset.q);
    if (!c) return;
    const d = int(el.dataset.d);
    if (d > 0) addToCart(c.productId, 1);
    else c.qty = Math.max(0, c.qty - 1);
    state.cart = state.cart.filter((x) => x.qty > 0);
    refreshCart();
    refreshTiles();
  });
  on(root, "change", "[data-qi]", (el) => {
    const c = state.cart.find((x) => x.productId === el.dataset.qi);
    if (!c) return;
    const want = Math.max(0, int(el.value));
    const p = get("products", c.productId);
    if (want > (Number(p.stock) || 0) && !db.settings.allowOversell) toast(t("Недостаточно товара «{n}»: на складе {s}", { n: p.name, s: p.stock }), "bad");
    else c.qty = want;
    state.cart = state.cart.filter((x) => x.qty > 0);
    refreshCart();
    refreshTiles();
  });
  on(root, "click", "[data-mode]", (el) => {
    state.mode = el.dataset.mode;
    refreshCart();
  });
  on(root, "click", "[data-cash]", (el) => {
    state.cashIn = el.dataset.cash;
    refreshCart();
  });
  on(root, "input", "#cashIn, #cardIn, #transferIn", (el) => {
    state[{ cashIn: "cashIn", cardIn: "cardIn", transferIn: "transferIn" }[el.id]] = el.value;
    refreshCart();
  });
  on(root, "input", "#discIn", (el) => {
    state.discountValue = el.value;
    refreshCart();
  });
  on(root, "click", "#discMode", () => {
    state.discountMode = state.discountMode === "amount" ? "percent" : "amount";
    refreshCart();
  });
  on(root, "change", "#curSel", (el) => {
    state.currency = el.value;
    state.cashIn = "";
    refreshCart();
  });
  on(root, "change", "#custSel", (el) => {
    state.customerId = el.value;
    const c = get("customers", el.value);
    if (c?.discountPct > 0 && !state.discountValue) {
      state.discountMode = "percent";
      state.discountValue = String(c.discountPct);
    }
    refreshCart();
  });
  on(root, "click", "#custNew", async () => {
    const { customerDialog } = await import("./customers.js");
    const c = await customerDialog(null);
    if (c) {
      state.customerId = c.id;
      refreshCart();
    }
  });
  on(root, "click", "#payBtn", pay);
  on(root, "click", "[data-act]", async (el) => {
    const a = el.dataset.act;
    if (a === "scan-go") scan($("#scanInput").value);
    else if (a === "open-shift") {
      await openShiftDialog();
      rerender();
    } else if (a === "new-product") {
      if (await requireAdmin(t("создание товара"))) {
        await productDialog(null);
        rerender();
      }
    } else if (a === "to-order") go("products", { tab: "order" });
    else if (a === "park") {
      parked.push({ cart: state.cart, customerId: state.customerId, discountValue: state.discountValue, discountMode: state.discountMode, label: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) + " · " + state.cart.reduce((n, c) => n + c.qty, 0) + t("шт") });
      saveParked();
      state.cart = [];
      state.discountValue = "";
      state.customerId = "";
      rerender();
    } else if (a === "clear") {
      if (await confirmBox(t("Очистить корзину?"))) {
        state.cart = [];
        state.discountValue = "";
        refreshCart();
        refreshTiles();
      }
    } else if (a === "reprint") {
      const last = state.lastSaleId ? get("sales", state.lastSaleId) : db.sales.filter((s) => !s.voided).slice(-1)[0];
      if (last) printReceipt(last);
    }
  });
  on(root, "click", "[data-unpark]", async (el) => {
    const i = int(el.dataset.unpark);
    const x = parked[i];
    if (!x) return;
    if (state.cart.length && !(await confirmBox(t("Текущая корзина будет заменена. Продолжить?")))) return;
    state.cart = x.cart.filter((c) => get("products", c.productId));
    state.customerId = x.customerId || "";
    state.discountValue = x.discountValue || "";
    state.discountMode = x.discountMode || "amount";
    parked.splice(i, 1);
    saveParked();
    rerender();
  });
  const scanInput = $("#scanInput");
  scanInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      scan(scanInput.value);
    }
  });
  scanInput?.addEventListener("input", () => {
    state.q = scanInput.value;
    refreshTiles();
  });
  scanInput?.focus();
}

/** Called when the cashier leaves the sales screen: next visit starts with an empty search and "all" category. */
export function resetCashSearch() {
  state.q = "";
  state.cat = "*";
}

/** Global shortcuts + "type anywhere to search" (barcode scanners just type). */
export function installCashHotkeys(currentPage) {
  document.addEventListener("keydown", (e) => {
    if (currentPage() !== "cash") return;
    if (document.querySelector(".modalback, .blockback")) return;
    if (e.key === "F2") {
      e.preventDefault();
      $("#scanInput")?.focus();
    } else if (e.key === "F9") {
      e.preventDefault();
      pay();
    } else if (e.key === "F8") {
      e.preventDefault();
      $('[data-act="park"]')?.click();
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const tag = document.activeElement?.tagName;
      if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") $("#scanInput")?.focus();
    }
  });
}

register({ id: "cash", icon: "▣", title: () => t("Касса"), render, mount });
