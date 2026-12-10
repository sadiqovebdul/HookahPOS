// "Товары и склад": product list, goods receipt (приёмка), inventory, write-offs, movement history, supplier orders.
import { db, get, put, del, save } from "../store.js";
import { $, $$, esc, uid, num, int, r2, cents, norm, parseCsv, toCsv, download, dayKey, nowIso, startOfDay } from "../util.js";
import { t, money, fmtNum, fmtDateTime, fmtDate } from "../i18n.js";
import { modal, toast, confirmBox, head, tabs, on, pill } from "../ui.js";
import { register, rerender, onNavigate } from "../router.js";
import { waLink, waPhone, activeProducts, stockItems, isBundle, findByCode, lowStock, minOf, receiveGoods, receiptDocs, cancelReceipt, applyInventory, movements, reorderList, WRITEOFF_REASONS, productHasHistory, adjustStock } from "../domain.js";
import { requireAdmin, requireManager, audit, userName, isCashier } from "../auth.js";
import { productDialog, adjustDialog, labelDialog, deleteProduct } from "./productform.js";
import { orderText, printOrder } from "../print.js";
import { categoryList } from "./cash.js";
import { DICT } from "../dict.js";

const TAB_KEY = "hookah_products_tab";
const st = {
  tab: (() => { try { return localStorage.getItem(TAB_KEY) || "list"; } catch { return "list"; } })(),
  q: "", cat: "*", filter: "all", limit: 100, selected: new Set(),
  recv: { supplierId: "", invoice: "", date: dayKey(), note: "", lines: [], q: "" },
  inv: { counts: new Map(), q: "", cat: "*", limit: 150 },
  phone: { n: 0, updated: "", device: "", counts: {} }, // counts sent from the phone, waiting for a person to load them
  mvProduct: "",
  woReason: "*",
  orderQty: new Map(),
};

const REASON = () => Object.fromEntries([...WRITEOFF_REASONS.map((r) => [r.id, t(r.label)]), ["inventory", t("Инвентаризация")]]);
const setTab = (tab) => {
  st.tab = tab;
  try { localStorage.setItem(TAB_KEY, tab); } catch {}
};

function tabItems() {
  const low = lowStock().length;
  return [
    { id: "list", label: t("Товары"), icon: "▦" },
    { id: "receive", label: t("Приёмка товара"), icon: "📥", hot: true, badge: st.recv.lines.length || "" },
    { id: "inventory", label: t("Инвентаризация"), icon: "☑" },
    { id: "writeoff", label: t("Списания"), icon: "🗑" },
    { id: "moves", label: t("Движение"), icon: "⇄" },
    { id: "order", label: t("Заказ поставщику"), icon: "📋", badge: low || "" },
  ];
}

function render() {
  const actions = `<button class="success" data-act="goto-receive">📥 ${esc(t("Принять товар"))}</button>${isCashier() ? "" : `<button class="primary" data-act="new">＋ ${esc(t("Новый товар"))}</button>`}`;
  const body = { list: listTab, receive: receiveTab, inventory: inventoryTab, writeoff: writeoffTab, moves: movesTab, order: orderTab }[st.tab]();
  return `${head(t("Товары и склад"), t("Остатки, приёмка, инвентаризация, списания"), actions)}${tabs(tabItems(), st.tab)}<div id="tabBody">${body}</div>`;
}

/* ====================================================== list */
function filteredProducts() {
  const q = norm(st.q.trim());
  const words = q ? q.split(/\s+/) : [];
  return db.products
    .filter((p) => {
      if (st.filter === "archived") return p.active === false;
      if (p.active === false) return false;
      if (st.filter === "low" && !((Number(p.stock) || 0) <= minOf(p) && (Number(p.stock) || 0) > 0)) return false;
      if (st.filter === "out" && (Number(p.stock) || 0) > 0) return false;
      if (st.filter === "stock" && !((Number(p.stock) || 0) > 0)) return false;
      if (st.cat !== "*" && (p.category || "") !== (st.cat === "—" ? "" : st.cat)) return false;
      if (words.length) {
        const hay = norm(`${p.name} ${p.barcode || ""} ${p.sku || ""} ${p.brand || ""} ${p.category || ""}`);
        return words.every((w) => hay.includes(w));
      }
      return true;
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

function listTab() {
  const all = filteredProducts();
  const shown = all.slice(0, st.limit);
  const hideCost = isCashier();
  const cats = categoryList();
  const totalUnits = all.reduce((a, p) => a + (Number(p.stock) || 0), 0);
  return `<div class="toolbar"><input id="pq" class="searchbox" style="min-width:260px" placeholder="${esc(t("Поиск: название, штрихкод, артикул…"))}" value="${esc(st.q)}" autocomplete="off">
<select id="pcat" class="searchbox"><option value="*">${esc(t("Все категории"))}</option>${cats.map((c) => `<option value="${esc(c)}" ${st.cat === c ? "selected" : ""}>${esc(t(c))}</option>`).join("")}<option value="—" ${st.cat === "—" ? "selected" : ""}>${esc(t("Без категории"))}</option></select>
<select id="pfilter" class="searchbox">${[["all", t("Все в наличии и нет")], ["stock", t("Только в наличии")], ["low", t("Заканчиваются")], ["out", t("Нет в наличии")], ["archived", t("Архив")]].map(([v, l]) => `<option value="${v}" ${st.filter === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>
<span class="muted">${all.length} ${esc(t("поз."))} · ${totalUnits} ${esc(t("шт"))}</span><span class="grow"></span>
<button data-act="labels">🏷 ${esc(t("Этикетки"))}${st.selected.size ? ` (${st.selected.size})` : ""}</button>
${isCashier() ? "" : `<button data-act="import">⇧ ${esc(t("Импорт CSV"))}</button>`}<button data-act="export">⇩ ${esc(t("Экспорт CSV"))}</button><button data-act="template" class="ghost">${esc(t("Шаблон CSV"))}</button><input type="file" id="csvFile" accept=".csv,text/csv" class="hidden"></div>
<div class="panel tablewrap"><table><thead><tr><th style="width:30px"><input type="checkbox" id="selAll" aria-label="all"></th><th>${esc(t("Название"))}</th><th>${esc(t("Штрихкод"))}</th><th>${esc(t("Категория"))}</th><th class="num">${esc(t("Цена"))}</th>${hideCost ? "" : `<th class="num">${esc(t("Закупка"))}</th>`}<th class="num">${esc(t("Остаток"))}</th><th></th></tr></thead><tbody>${
    shown.length
      ? shown.map((p) => {
          const stock = Number(p.stock) || 0;
          const pillKind = stock <= 0 ? "red" : stock <= minOf(p) ? "amber" : "green";
          return `<tr><td><input type="checkbox" data-sel="${p.id}" ${st.selected.has(p.id) ? "checked" : ""}></td><td><b>${esc(p.name)}</b>${isBundle(p) ? ` <span class="pill" title="${esc(t("Набор"))}">📦 ${esc(t("набор"))}</span>` : ""}${p.favorite ? ' <span style="color:#e0a526">★</span>' : ""}${p.brand ? `<div class="muted" style="font-size:11px">${esc(p.brand)}</div>` : ""}</td><td class="mono">${esc(p.barcode || "—")}</td><td>${esc(p.category ? t(p.category) : "—")}</td><td class="num">${money(p.price)}</td>${hideCost ? "" : `<td class="num">${money(p.cost)}</td>`}<td class="num"><span class="pill ${pillKind}">${stock}</span></td><td><div class="actions"><button class="small" data-edit="${p.id}">${esc(t("Изменить"))}</button>${isBundle(p) ? "" : `<button class="small" data-recv="${p.id}" title="${esc(t("Принять этот товар"))}">📥</button><button class="small" data-adj="${p.id}" title="${esc(t("Списать / скорректировать"))}">±</button>`}<button class="small ghost" data-hist="${p.id}" title="${esc(t("История движения"))}">⇄</button>${isCashier() ? "" : `<button class="small danger" data-delp="${p.id}" title="${esc(t("Удалить / в архив"))}">×</button>`}</div></td></tr>`;
        }).join("")
      : `<tr><td colspan="8" class="empty">${esc(db.products.length ? t("Ничего не найдено") : t("Товаров пока нет. Добавьте первый товар."))}</td></tr>`
  }</tbody></table></div>${all.length > shown.length ? `<div style="text-align:center;margin-top:12px"><button data-act="more">${esc(t("Показать ещё"))} (${all.length - shown.length})</button></div>` : ""}`;
}

/* ====================================================== receive */
function recvCost(p) { return p.cost || 0; }

function addRecvLine(p, qty = 1) {
  if (isBundle(p)) return toast(t("Набор не принимают на склад — принимайте товары, из которых он состоит"), "bad");
  const have = st.recv.lines.find((l) => l.productId === p.id);
  if (have) have.qty = int(have.qty) + qty;
  else st.recv.lines.push({ productId: p.id, qty, cost: String(recvCost(p)), price: String(p.price ?? "") });
}

function recvTotals() {
  let total = 0, units = 0;
  for (const l of st.recv.lines) {
    total += Math.round(cents(num(l.cost) || 0) * int(l.qty));
    units += int(l.qty);
  }
  return { total: total / 100, units };
}

function receiveTab() {
  const r = st.recv;
  const suppliers = db.suppliers.slice().sort((a, b) => a.name.localeCompare(b.name));
  const matches = r.q.trim() ? stockItems().filter((p) => { const hay = norm(`${p.name} ${p.barcode || ""} ${p.sku || ""} ${p.brand || ""}`); return norm(r.q).split(/\s+/).every((w) => hay.includes(w)); }).slice(0, 8) : [];
  const tot = recvTotals();
  const hideCost = isCashier();
  const lines = r.lines.map((l, i) => {
    const p = get("products", l.productId);
    if (!p) return "";
    const cost = num(l.cost), price = num(l.price);
    const margin = price > 0 && cost >= 0 ? Math.round(((price - cost) / price) * 100) : null;
    return `<tr><td><b>${esc(p.name)}</b><div class="muted" style="font-size:11px">${esc(p.barcode || "")}</div></td><td class="num">${p.stock}</td><td><input class="cell" data-rl="${i}" data-f="qty" value="${esc(l.qty)}" style="width:70px"></td>${hideCost ? "" : `<td><input class="cell" data-rl="${i}" data-f="cost" value="${esc(l.cost)}"></td><td><input class="cell" data-rl="${i}" data-f="price" value="${esc(l.price)}"></td><td class="num">${margin === null ? "—" : `<span class="pill ${margin < 15 ? "amber" : "green"}">${margin}%</span>`}</td><td class="num">${money((Math.round(cents(cost || 0) * int(l.qty))) / 100)}</td>`}<td><button class="small danger" data-rrm="${i}">×</button></td></tr>`;
  }).join("");
  const docs = receiptDocs().slice(0, 20);
  return `<div class="panel pad"><div class="formgrid three"><div class="field"><label>${esc(t("Поставщик"))}</label><div style="display:flex;gap:6px"><select id="rSup"><option value="">${esc(t("— не указан —"))}</option>${suppliers.map((s) => `<option value="${s.id}" ${r.supplierId === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select><button id="rSupNew" style="width:42px" title="${esc(t("Новый поставщик"))}">＋</button></div></div><div class="field"><label>${esc(t("№ накладной"))}</label><input id="rInv" value="${esc(r.invoice)}" maxlength="40"></div><div class="field"><label>${esc(t("Дата поступления"))}</label><input id="rDate" type="date" value="${esc(r.date)}" max="${dayKey()}"></div></div>
<div class="field" style="margin-top:12px;position:relative"><label>${esc(t("Добавить товар: сканируйте штрихкод или введите название"))}</label><input id="rScan" class="searchbox" style="width:100%;height:46px;font-size:15px" placeholder="▣  ${esc(t("Штрихкод или название…"))}" value="${esc(r.q)}" autocomplete="off" autofocus>${matches.length ? `<div class="panel" style="position:absolute;left:0;right:0;top:100%;z-index:6;max-height:300px;overflow:auto">${matches.map((p) => `<button data-radd="${p.id}" style="display:flex;width:100%;justify-content:space-between;border-radius:0;background:var(--panel);color:var(--ink);text-align:left"><span>${esc(p.name)} <span class="muted">${esc(p.barcode || "")}</span></span><span class="muted">${esc(t("ост."))} ${p.stock}</span></button>`).join("")}</div>` : ""}</div>
<div class="tablewrap" style="margin-top:12px"><table><thead><tr><th>${esc(t("Товар"))}</th><th class="num">${esc(t("Сейчас"))}</th><th>${esc(t("Кол-во"))}</th>${hideCost ? "" : `<th>${esc(t("Закупка"))}, ₼</th><th>${esc(t("Цена продажи"))}, ₼</th><th class="num">${esc(t("Маржа"))}</th><th class="num">${esc(t("Сумма"))}</th>`}<th></th></tr></thead><tbody>${lines || `<tr><td colspan="${hideCost ? 4 : 8}" class="empty">${esc(t("Список пуст. Сканируйте товары или найдите по названию — они появятся здесь."))}</td></tr>`}</tbody></table></div>
<div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-top:14px;flex-wrap:wrap"><div class="field" style="flex:1;min-width:200px"><input id="rNote" placeholder="${esc(t("Комментарий (необязательно)"))}" value="${esc(r.note)}" maxlength="200"></div><div style="text-align:right"><div class="muted">${tot.units} ${esc(t("шт"))} · ${r.lines.length} ${esc(t("поз."))}</div>${hideCost ? "" : `<div id="rTotal" style="font-size:22px;font-weight:800">${money(tot.total)}</div>`}</div><div class="actions"><button class="danger" data-act="recv-clear" ${r.lines.length ? "" : "disabled"}>${esc(t("Очистить"))}</button><button class="success big" data-act="recv-save" ${r.lines.length ? "" : "disabled"}>✔ ${esc(t("Принять на склад"))}</button></div></div></div>
<h2 class="section-title">${esc(t("Последние приёмки"))}</h2><div class="panel tablewrap"><table><thead><tr><th>${esc(t("Дата"))}</th><th>${esc(t("Накладная"))}</th><th>${esc(t("Поставщик"))}</th><th class="num">${esc(t("Поз."))}</th><th class="num">${esc(t("Сумма"))}</th><th></th></tr></thead><tbody>${docs.length ? docs.map((d) => `<tr><td>${esc(fmtDateTime(d.date))}</td><td>${esc(d.invoice || "—")}</td><td>${esc(d.supplierName || "—")}</td><td class="num">${d.lines.length}</td><td class="num">${hideCost ? "—" : money(d.total)}</td><td><div class="actions"><button class="small" data-doc="${esc(d.docId)}">${esc(t("Состав"))}</button><button class="small danger" data-docdel="${esc(d.docId)}">${esc(t("Отменить"))}</button></div></td></tr>`).join("") : `<tr><td colspan="6" class="empty">${esc(t("Приёмок пока нет"))}</td></tr>`}</tbody></table></div>`;
}

async function saveReceipt() {
  const r = st.recv;
  if (!r.lines.length) return;
  for (const l of r.lines) {
    const p = get("products", l.productId);
    if (int(l.qty) < 1) return toast(t("Количество должно быть не меньше 1: {n}", { n: p?.name }), "bad");
    if (!(num(l.cost) >= 0)) return toast(t("Укажите закупочную цену: {n}", { n: p?.name }), "bad");
    if (l.price !== "" && !(num(l.price) >= 0)) return toast(t("Неверная цена продажи: {n}", { n: p?.name }), "bad");
  }
  const cheap = isCashier() ? [] : r.lines.filter((l) => num(l.price) > 0 && num(l.price) < num(l.cost));
  if (cheap.length && !(await confirmBox(t("У {n} товаров цена продажи ниже закупки. Продолжить?", { n: cheap.length })))) return;
  const tot = recvTotals();
  const msg = isCashier() ? t("Принять {u} шт ({p} поз.)?", { u: tot.units, p: r.lines.length }) : t("Принять {u} шт ({p} поз.) на сумму {s}?", { u: tot.units, p: r.lines.length, s: money(tot.total) });
  if (!(await confirmBox(msg))) return;
  const d = r.date && r.date !== dayKey() ? new Date(r.date + "T12:00:00").toISOString() : nowIso();
  const res = receiveGoods({ supplierId: r.supplierId, invoice: r.invoice.trim(), date: d, note: r.note.trim(), user: userName(), lines: r.lines.map((l) => ({ productId: l.productId, qty: int(l.qty), cost: num(l.cost), price: l.price === "" ? null : num(l.price) })) });
  if (res.error) return toast(t("Не удалось принять товар"), "bad");
  audit("receipt", `${r.invoice || "—"}: ${tot.units} ${t("шт")}, ${tot.total}`);
  st.recv = { supplierId: r.supplierId, invoice: "", date: dayKey(), note: "", lines: [], q: "" };
  await save();
  toast(t("Товар принят на склад"));
  rerender();
}

async function scanReceive(value) {
  const v = value.trim();
  if (!v) return;
  let p = findByCode(v);
  if (!p) {
    const list = stockItems().filter((x) => norm(x.name).includes(norm(v)));
    if (list.length === 1) p = list[0];
    else if (list.length > 1) return;
    else if (/^[0-9A-Za-z\-]{6,}$/.test(v)) {
      if (await confirmBox(t("Товар с кодом «{c}» не найден. Создать новый товар?", { c: v }))) {
        if (!(await requireManager(t("создание товара")))) return;
        const created = await productDialog(null, { barcode: v });
        if (created) {
          st.recv.q = "";
          addRecvLine(created);
          rerender();
        }
      }
      return;
    } else return toast(t("Товар не найден"), "bad");
  }
  st.recv.q = "";
  addRecvLine(p);
  rerender();
  const input = $("#rScan");
  input?.focus();
}

/* ====================================================== inventory */
function invList() {
  const q = norm(st.inv.q.trim());
  return stockItems()
    .filter((p) => (st.inv.cat === "*" || (p.category || "") === st.inv.cat) && (!q || norm(`${p.name} ${p.barcode || ""} ${p.sku || ""}`).includes(q)))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}
/** Counts that a phone sent to the computer (see /inv on the phone server). Checked while the tab is open. */
async function pollPhoneInv() {
  if (st.tab !== "inventory" || !document.getElementById("tabBody") || document.hidden) return;
  try {
    const r = await fetch("/api/phone-inventory", { cache: "no-store" });
    if (!r.ok) return;
    const b = await r.json();
    const counts = b.counts || {};
    const n = Object.keys(counts).length;
    if (n === st.phone.n && (b.updated || "") === st.phone.updated) return;
    st.phone = { n, updated: b.updated || "", device: b.device || "", counts };
    redrawBody();
  } catch {}
}
setInterval(pollPhoneInv, 5000);

const phoneBanner = () => st.phone.n
  ? `<div class="notice" style="margin-bottom:12px;display:flex;gap:10px;align-items:center;flex-wrap:wrap"><span style="flex:1;min-width:220px">📱 ${esc(t("С телефона пришёл подсчёт: {n} поз.", { n: st.phone.n }))} <span class="muted">${esc([st.phone.updated ? fmtDateTime(st.phone.updated) : "", st.phone.device].filter(Boolean).join(" · "))}</span></span><button class="primary" data-act="inv-phone-load">${esc(t("Загрузить с телефона"))}</button><button data-act="inv-phone-drop">${esc(t("Отбросить"))}</button></div>`
  : "";

async function clearPhoneInv() {
  try { await fetch("/api/phone-inventory", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clear: true }) }); } catch {}
  st.phone = { n: 0, updated: "", device: "", counts: {} };
}

async function loadPhoneInv() {
  if (st.inv.counts.size && !(await confirmBox(t("На компьютере уже есть введённые количества. Значения с телефона заменят совпадающие товары. Продолжить?")))) return;
  let used = 0, skipped = 0;
  for (const [id, c] of Object.entries(st.phone.counts)) {
    const p = get("products", id);
    if (!p || isBundle(p)) { skipped++; continue; }
    st.inv.counts.set(id, String(int(c)));
    used++;
  }
  await clearPhoneInv();
  toast(skipped ? t("Загружено {n} поз., пропущено {s} (товара уже нет)", { n: used, s: skipped }) : t("Загружено {n} поз. с телефона — проверьте разницу и нажмите «Применить»", { n: used }));
  rerender();
}

function inventoryTab() {
  const list = invList();
  const shown = list.slice(0, st.inv.limit);
  const counted = st.inv.counts.size;
  let diffUnits = 0;
  for (const [id, c] of st.inv.counts) diffUnits += int(c) - (get("products", id)?.stock || 0);
  return `${phoneBanner()}<div class="notice" style="margin-bottom:12px">${esc(t("Считайте товар на полках: сканируйте штрихкод (+1 к посчитанному) или вводите количество вручную. Пустое поле = товар не считался и не изменится. Нажмите «Применить» — расхождения запишутся в журнал."))}</div>
<div class="toolbar"><input id="iScan" class="searchbox" style="min-width:280px;height:42px" placeholder="▣  ${esc(t("Сканировать товар (+1)"))}" autocomplete="off"><input id="iq" class="searchbox" placeholder="${esc(t("Фильтр по названию…"))}" value="${esc(st.inv.q)}"><select id="icat" class="searchbox"><option value="*">${esc(t("Все категории"))}</option>${categoryList().map((c) => `<option value="${esc(c)}" ${st.inv.cat === c ? "selected" : ""}>${esc(t(c))}</option>`).join("")}</select><span class="grow"></span><span class="muted">${esc(t("Посчитано"))}: ${counted}</span><button data-act="inv-reset" ${counted ? "" : "disabled"}>${esc(t("Сбросить"))}</button><button class="primary" data-act="inv-apply" ${counted ? "" : "disabled"}>✔ ${esc(t("Применить"))}</button></div>
<div class="panel tablewrap"><table><thead><tr><th>${esc(t("Товар"))}</th><th>${esc(t("Штрихкод"))}</th><th class="num">${esc(t("В программе"))}</th><th>${esc(t("Посчитано"))}</th><th class="num">${esc(t("Разница"))}</th></tr></thead><tbody>${shown.length ? shown.map((p) => { const c = st.inv.counts.get(p.id); const d = c === undefined || c === "" ? null : int(c) - p.stock; return `<tr id="inv_${p.id}"><td><b>${esc(p.name)}</b></td><td class="mono">${esc(p.barcode || "")}</td><td class="num">${p.stock}</td><td><input class="cell" data-ic="${p.id}" value="${c === undefined ? "" : esc(c)}" style="width:80px"></td><td class="num">${d === null ? "" : `<span class="pill ${d === 0 ? "green" : d < 0 ? "red" : "amber"}">${d > 0 ? "+" : ""}${d}</span>`}</td></tr>`; }).join("") : `<tr><td colspan="5" class="empty">${esc(t("Ничего не найдено"))}</td></tr>`}</tbody></table></div>${list.length > shown.length ? `<div style="text-align:center;margin-top:12px"><button data-act="inv-more">${esc(t("Показать ещё"))} (${list.length - shown.length})</button></div>` : ""}`;
}

async function applyInv() {
  const counts = new Map();
  let lost = 0, found = 0, same = 0;
  for (const [id, c] of st.inv.counts) {
    if (c === "" || c === undefined) continue;
    const p = get("products", id);
    if (!p) continue;
    const d = int(c) - p.stock;
    if (!d) same++;
    else if (d < 0) lost += -d * (p.cost || 0);
    else found += d * (p.cost || 0);
    counts.set(id, int(c));
  }
  if (!counts.size) return;
  if (!(await requireManager(t("применение инвентаризации")))) return;
  const ok = await confirmBox(t("Применить инвентаризацию?\nСовпало: {a}\nИзменится: {b}\nНедостача: {l}\nИзлишек: {f}", { a: same, b: counts.size - same, l: money(r2(lost)), f: money(r2(found)) }));
  if (!ok) return;
  const res = applyInventory(counts, userName());
  audit("inventory", `${res.changed} ${t("поз.")}, −${res.shortage} / +${res.surplus}`);
  st.inv.counts = new Map();
  await save();
  toast(t("Инвентаризация применена: изменено {n}", { n: res.changed }));
  rerender();
}

/* ====================================================== write-offs */
function writeoffTab() {
  const rows = db.adjustments.filter((a) => st.woReason === "*" || a.reason === st.woReason).slice().reverse().slice(0, 300);
  const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  let cost = 0;
  for (const a of db.adjustments) if (a.kind !== "inventory" && a.delta < 0 && new Date(a.date) >= monthStart) cost += -a.delta * cents(a.costAzn);
  const R = REASON();
  return `<div class="stats">${isCashier() ? "" : `<div class="panel stat"><div class="label">${esc(t("Списано в этом месяце (по закупке)"))}</div><div class="value">${money(cost / 100)}</div></div>`}</div>
<div class="toolbar"><button class="primary" data-act="wo-new">🗑 ${esc(t("Списать товар"))}</button><select id="woR" class="searchbox"><option value="*">${esc(t("Все причины"))}</option>${Object.entries(R).map(([k, v]) => `<option value="${k}" ${st.woReason === k ? "selected" : ""}>${esc(v)}</option>`).join("")}</select></div>
<div class="panel tablewrap"><table><thead><tr><th>${esc(t("Дата"))}</th><th>${esc(t("Товар"))}</th><th class="num">${esc(t("Изменение"))}</th><th>${esc(t("Причина"))}</th><th>${esc(t("Комментарий"))}</th><th>${esc(t("Кто"))}</th></tr></thead><tbody>${rows.length ? rows.map((a) => `<tr><td>${esc(fmtDateTime(a.date))}</td><td>${esc(a.productName)}</td><td class="num"><span class="pill ${a.delta < 0 ? "red" : "green"}">${a.delta > 0 ? "+" : ""}${a.delta}</span></td><td>${esc(R[a.reason] || a.reason)}</td><td>${esc(a.note || "")}</td><td>${esc(a.user || "")}</td></tr>`).join("") : `<tr><td colspan="6" class="empty">${esc(t("Записей нет"))}</td></tr>`}</tbody></table></div>`;
}

/* ====================================================== movement */
function movesTab() {
  const p = st.mvProduct ? get("products", st.mvProduct) : null;
  let body = `<div class="empty">${esc(t("Выберите товар, чтобы увидеть всю историю: приёмки, продажи, возвраты, списания."))}</div>`;
  if (p) {
    const mv = movements(p.id);
    const sumQ = mv.reduce((a, m) => a + m.qty, 0);
    const opening = (Number(p.stock) || 0) - sumQ;
    let bal = opening;
    const T = { sale: t("Продажа"), return: t("Возврат"), purchase: t("Приёмка"), writeoff: t("Списание"), inventory: t("Инвентаризация") };
    const R = REASON();
    const rows = mv.map((m) => { bal += m.qty; return `<tr><td>${esc(fmtDateTime(m.date))}</td><td>${esc(T[m.type])}</td><td>${esc(m.type === "writeoff" || m.type === "inventory" ? R[m.ref] || m.ref : m.ref)}${m.note ? " · " + esc(m.note) : ""}</td><td class="num"><span class="pill ${m.qty < 0 ? "red" : "green"}">${m.qty > 0 ? "+" : ""}${m.qty}</span></td><td class="num">${bal}</td></tr>`; });
    body = `<div class="stats"><div class="panel stat"><div class="label">${esc(t("Остаток сейчас"))}</div><div class="value">${p.stock}</div></div><div class="panel stat"><div class="label">${esc(t("Начальный остаток / ввод вручную"))}</div><div class="value">${opening}</div><div class="hint">${esc(t("то, что не объясняется операциями"))}</div></div></div><div class="panel tablewrap"><table><thead><tr><th>${esc(t("Дата"))}</th><th>${esc(t("Операция"))}</th><th>${esc(t("Документ"))}</th><th class="num">${esc(t("Кол-во"))}</th><th class="num">${esc(t("Остаток"))}</th></tr></thead><tbody><tr><td colspan="4" class="muted">${esc(t("Начальный остаток"))}</td><td class="num">${opening}</td></tr>${rows.join("")}</tbody></table></div>`;
  }
  return `<div class="toolbar"><button data-act="mv-pick" class="primary">${esc(p ? p.name : t("Выбрать товар…"))}</button>${p ? `<span class="muted mono">${esc(p.barcode || "")}</span>` : ""}</div>${body}`;
}

/* ====================================================== supplier order */
function orderTab() {
  const rows = reorderList();
  if (!rows.length) return `<div class="empty panel">✔ ${esc(t("Всё в порядке: ничего не заканчивается. Минимальный остаток задаётся в карточке товара (по умолчанию — в настройках)."))}</div>`;
  const groups = new Map();
  for (const r of rows) {
    const k = r.supplierId || "";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  return Array.from(groups, ([sid, list]) => {
    const sup = sid ? get("suppliers", sid) : null;
    return `<section class="panel" style="margin-bottom:14px"><div class="pad" style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap"><h3 style="margin:0">${esc(sup ? sup.name : t("Без поставщика"))} <span class="badge soft">${list.length}</span></h3><div class="actions"><button class="small" data-ocopy="${sid}">⧉ ${esc(t("Копировать"))}</button><button class="small" data-oprint="${sid}">🖨 ${esc(t("Печать"))}</button><button class="small" data-owa="${sid}">${esc(t("WhatsApp"))}</button><button class="small" data-otg="${sid}">${esc(t("Telegram"))}</button><button class="small" data-ocsv="${sid}">⇩ CSV</button><button class="small success" data-oreceive="${sid}">📥 ${esc(t("Создать приёмку"))}</button></div></div><div class="tablewrap"><table><thead><tr><th>${esc(t("Товар"))}</th><th class="num">${esc(t("Остаток"))}</th><th class="num">${esc(t("Минимум"))}</th><th>${esc(t("Заказать"))}</th></tr></thead><tbody>${list.map((r) => `<tr><td><b>${esc(r.product.name)}</b></td><td class="num">${r.product.stock}</td><td class="num">${minOf(r.product)}</td><td><input class="cell" data-oq="${r.product.id}" value="${st.orderQty.get(r.product.id) ?? r.qty}" style="width:70px"></td></tr>`).join("")}</tbody></table></div></section>`;
  }).join("");
}
function orderRows(sid) {
  return reorderList().filter((r) => (r.supplierId || "") === sid).map((r) => ({ ...r, qty: Math.max(1, int(st.orderQty.get(r.product.id) ?? r.qty)) }));
}

/* ====================================================== pickers & CSV */
export function pickProduct({ title = t("Выберите товар"), onlyActive = true } = {}) {
  return new Promise((resolve) => {
    modal({
      title,
      ok: "",
      cancel: t("Закрыть"),
      body: `<input id="pkQ" class="searchbox" style="width:100%;height:44px" placeholder="▣  ${esc(t("Штрихкод или название…"))}" autocomplete="off"><div id="pkList" style="margin-top:10px;max-height:50vh;overflow:auto"></div>`,
      onOpen: (box, close) => {
        const q = box.querySelector("#pkQ");
        const draw = () => {
          const w = norm(q.value).split(/\s+/).filter(Boolean);
          const list = db.products.filter((p) => (!onlyActive || p.active !== false) && w.every((x) => norm(`${p.name} ${p.barcode || ""} ${p.sku || ""}`).includes(x))).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 60);
          box.querySelector("#pkList").innerHTML = list.length ? list.map((p) => `<button data-p="${p.id}" style="display:flex;width:100%;justify-content:space-between;margin-bottom:4px;background:var(--panel2);color:var(--ink);text-align:left"><span>${esc(p.name)} <span class="muted">${esc(p.barcode || "")}</span></span><span class="muted">${esc(t("ост."))} ${p.stock}</span></button>`).join("") : `<div class="empty">${esc(t("Ничего не найдено"))}</div>`;
        };
        draw();
        q.addEventListener("input", draw);
        q.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            const exact = findByCode(q.value);
            const first = box.querySelector("[data-p]");
            const id = exact?.id || first?.dataset.p;
            if (id) { e.preventDefault(); e.stopPropagation(); close(id); }
          }
        });
        box.addEventListener("click", (e) => { const b = e.target.closest("[data-p]"); if (b) close(b.dataset.p); });
      },
    }).then((r) => resolve(typeof r === "string" ? get("products", r) : null));
  });
}

const CSV_ALIASES = {
  name: ["название", "наименование", "товар", "ad", "məhsul", "name", "product"],
  barcode: ["штрихкод", "баркод", "barcode", "barkod"],
  category: ["категория", "category", "kateqoriya"],
  price: ["цена", "розничнаяцена", "ценапродажи", "price", "qiymət", "qiymet"],
  cost: ["закупка", "закупочнаяцена", "себестоимость", "cost", "alış", "alis"],
  stock: ["остаток", "количество", "наличие", "stock", "qalıq", "qaliq", "say"],
  sku: ["артикул", "код", "sku"],
  brand: ["бренд", "производитель", "brand", "marka"],
  minStock: ["минимум", "минимальныйостаток", "min", "minstock"],
};
// Headers written by our own template/export in AZ or EN (and common Excel variants) must be recognised too.
for (const [k, ru] of [["name", "Название"], ["barcode", "Штрихкод"], ["category", "Категория"], ["price", "Цена"], ["cost", "Закупка"], ["stock", "Остаток"], ["sku", "Артикул"], ["brand", "Бренд"], ["minStock", "Минимум"]]) {
  const tr = DICT[ru];
  if (tr) CSV_ALIASES[k].push(...tr);
}
CSV_ALIASES.barcode.push("штрих-код", "штрихкод товара", "ean", "ean13", "barcode", "barkod");
CSV_ALIASES.brand.push("brend", "марка", "бренд товара");
CSV_ALIASES.sku.push("kod", "артикул", "vendorcode");
const hnorm = (x) => String(x || "").trim().toLowerCase().replace(/ё/g, "е").replace(/[\s_()\-,.]/g, "");

async function importCsv(file) {
  const rows = parseCsv(await file.text());
  if (rows.length < 2) return toast(t("В файле нет строк с товарами"), "bad");
  const headers = rows[0].map(hnorm);
  const col = {};
  for (const k in CSV_ALIASES) col[k] = headers.findIndex((h) => CSV_ALIASES[k].map(hnorm).includes(h));
  if (col.name < 0 || col.price < 0) return toast(t("Нужны колонки «Название» и «Цена». Скачайте шаблон CSV."), "bad");
  const prepared = [], errors = [], seen = new Set();
  let sciCodes = 0;
  const known = new Set(Object.values(col).filter((x) => x >= 0));
  const ignored = rows[0].map((h, idx) => [String(h).trim(), idx]).filter(([h, idx]) => h && !known.has(idx)).map(([h]) => h);
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const get_ = (k) => (col[k] >= 0 ? String(r[col[k]] ?? "").trim() : "");
    const n = (k, dflt) => { const raw = get_(k).replace(/\s/g, "").replace(",", "."); return raw === "" ? dflt : Number(raw); };
    // Missing column or empty cell = "not provided": existing products keep their stock/cost, new ones start at 0.
    const name = get_("name"), price = n("price", NaN), cost = n("cost", null), stock = n("stock", null), minStock = n("minStock", "");
    if (!name || !Number.isFinite(price) || price < 0 || (cost !== null && !(Number.isFinite(cost) && cost >= 0)) || (stock !== null && !(Number.isFinite(stock) && stock >= 0))) { errors.push(i + 1); continue; }
    let barcode = get_("barcode").replace(/^'/, "").replace(/\.0+$/, "");
    // Excel turns long numbers into 4,78E+12 and loses the digits: refuse to import a wrong code silently
    if (/^\d+([.,]\d+)?e\+?\d+$/i.test(barcode)) { errors.push(i + 1); sciCodes++; continue; }
    const sig = barcode ? "b:" + barcode : "n:" + name.toLowerCase();
    if (seen.has(sig)) { errors.push(i + 1); continue; }
    seen.add(sig);
    prepared.push({ name, barcode, category: get_("category"), price, cost: cost === null ? undefined : cost, stock: stock === null ? undefined : Math.floor(stock), sku: get_("sku"), brand: get_("brand"), minStock: minStock === "" ? "" : Math.max(0, Math.floor(minStock)) });
  }
  if (!prepared.length) return toast(t("В файле нет подходящих строк"), "bad");
  const find = (x) => (x.barcode && db.products.find((y) => (y.barcode || "") === x.barcode)) || db.products.find((y) => y.name.trim().toLowerCase() === x.name.toLowerCase());
  const nNew = prepared.filter((x) => !find(x)).length;
  let msg = t("Импорт: новых {a}, обновить существующих {b}. Строк с ошибками: {e}. Продолжить?", { a: nNew, b: prepared.length - nNew, e: errors.length });
  if (ignored.length) msg += "\n" + t("Не распознаны колонки (будут пропущены): {c}", { c: ignored.join(", ") });
  if (sciCodes) msg += "\n" + t("В {n} строках штрихкод испорчен Excel (вид 4,78E+12). Задайте колонке формат «Текст» и заполните заново.", { n: sciCodes });
  if (!(await confirmBox(msg))) return;
  for (const x of prepared) {
    const p = find(x);
    if (p) {
      const { stock, ...rest } = x;
      for (const k of Object.keys(rest)) if (rest[k] !== "" && rest[k] !== undefined) p[k] = rest[k];
      p.active = true;
      put("products", p);
      if (stock !== undefined && stock !== p.stock) adjustStock(p, stock - p.stock, { reason: "inventory", kind: "inventory", note: "CSV", user: userName() });
    } else {
      const cats = db.settings.categories;
      if (x.category && !cats.includes(x.category)) { cats.push(x.category); (await import("../store.js")).touchSettings(); }
      put("products", { id: uid(), ...x, cost: x.cost ?? 0, stock: x.stock ?? 0, active: true });
    }
  }
  audit("csv_import", `${prepared.length} / err ${errors.length}`);
  await save();
  toast(t("Импорт завершён: +{a}, обновлено {b}", { a: nNew, b: prepared.length - nNew }) + (errors.length ? " · " + t("пропущено строк: {e}", { e: errors.length }) : ""));
  rerender();
}

export function exportProductsCsv() {
  const head_ = [t("Название"), t("Штрихкод"), t("Категория"), t("Цена"), t("Закупка"), t("Остаток"), t("Артикул"), t("Бренд"), t("Минимум")];
  download("HookahPOS_products.csv", toCsv([head_, ...db.products.filter((p) => p.active !== false && !isBundle(p)).map((p) => [p.name, p.barcode, p.category, p.price, p.cost, p.stock, p.sku, p.brand, p.minStock ?? ""])]), "text/csv;charset=utf-8");
}

/* ====================================================== events */
function redrawBody() {
  const el = $("#tabBody");
  if (el) el.innerHTML = { list: listTab, receive: receiveTab, inventory: inventoryTab, writeoff: writeoffTab, moves: movesTab, order: orderTab }[st.tab]();
}
function keepFocus(fn) {
  const id = document.activeElement?.id, pos = document.activeElement?.selectionStart;
  fn();
  if (id) { const el = document.getElementById(id); if (el) { el.focus(); try { el.setSelectionRange(pos, pos); } catch {} } }
}

function mount(root) {
  on(root, "click", "[data-tab]", (el) => { setTab(el.dataset.tab); rerender(); if (el.dataset.tab === "inventory") pollPhoneInv(); });
  if (st.tab === "inventory") pollPhoneInv();
  on(root, "click", "[data-act]", async (el) => {
    const a = el.dataset.act;
    if (a === "goto-receive") { setTab("receive"); rerender(); $("#rScan")?.focus(); }
    else if (a === "new") { if (await requireManager(t("создание товара"))) { await productDialog(null); rerender(); } }
    else if (a === "more") { st.limit += 200; redrawBody(); }
    else if (a === "labels") {
      const list = st.selected.size ? db.products.filter((p) => st.selected.has(p.id)) : filteredProducts().slice(0, 60);
      if (!list.length) return toast(t("Нет товаров для печати"), "bad");
      if (!st.selected.size && !(await confirmBox(t("Ничего не отмечено. Напечатать этикетки для первых {n} товаров списка?", { n: list.length })))) return;
      await labelDialog(list);
    }
    else if (a === "import") $("#csvFile").click();
    else if (a === "export") exportProductsCsv();
    else if (a === "template") download("Товары_шаблон.csv", toCsv([[t("Название"), t("Штрихкод"), t("Категория"), t("Цена"), t("Закупка"), t("Остаток"), t("Артикул"), t("Бренд"), t("Минимум")], ["Уголь кокосовый 1 кг", "4780000000012", "Угли", 12.5, 8, 10, "UG-001", "", 3]]), "text/csv;charset=utf-8");
    else if (a === "recv-clear") { if (await confirmBox(t("Очистить список приёмки?"))) { st.recv.lines = []; rerender(); } }
    else if (a === "recv-save") await saveReceipt();
    else if (a === "inv-reset") { if (await confirmBox(t("Сбросить все введённые количества?"))) { st.inv.counts = new Map(); rerender(); } }
    else if (a === "inv-apply") await applyInv();
    else if (a === "inv-phone-load") await loadPhoneInv();
    else if (a === "inv-phone-drop") { if (await confirmBox(t("Отбросить подсчёт с телефона?"))) { await clearPhoneInv(); redrawBody(); } }
    else if (a === "inv-more") { st.inv.limit += 200; redrawBody(); }
    else if (a === "wo-new") { if (!(await requireManager(t("списание товара")))) return; const p = await pickProduct({ title: t("Что списать?") }); if (p) { await adjustDialog(p); rerender(); } }
    else if (a === "mv-pick") { const p = await pickProduct({ onlyActive: false }); if (p) { st.mvProduct = p.id; rerender(); } }
    return;
  });
  on(root, "click", "[data-edit]", async (el) => { if (!(await requireManager(t("изменение товара")))) return; const p = get("products", el.dataset.edit); if (p) { await productDialog(p); rerender(); } });
  on(root, "click", "[data-recv]", (el) => { const p = get("products", el.dataset.recv); if (p) { addRecvLine(p); setTab("receive"); toast(t("Добавлено в приёмку: {n}", { n: p.name })); rerender(); } });
  on(root, "click", "[data-adj]", async (el) => { if (!(await requireManager(t("корректировка остатка")))) return; const p = get("products", el.dataset.adj); if (p) { await adjustDialog(p); rerender(); } });
  on(root, "click", "[data-hist]", (el) => { st.mvProduct = el.dataset.hist; setTab("moves"); rerender(); });
  on(root, "click", "[data-delp]", async (el) => { if (!(await requireAdmin(t("удаление товара")))) return; const p = get("products", el.dataset.delp); if (p) { await deleteProduct(p); rerender(); } });
  on(root, "change", "[data-sel]", (el) => { el.checked ? st.selected.add(el.dataset.sel) : st.selected.delete(el.dataset.sel); const b = $('[data-act="labels"]'); if (b) b.textContent = "🏷 " + t("Этикетки") + (st.selected.size ? ` (${st.selected.size})` : ""); });
  on(root, "change", "#selAll", (el) => { const list = filteredProducts().slice(0, st.limit); list.forEach((p) => (el.checked ? st.selected.add(p.id) : st.selected.delete(p.id))); redrawBody(); });
  on(root, "input", "#pq", (el) => { st.q = el.value; st.limit = 100; keepFocus(redrawBody); });
  on(root, "change", "#pcat", (el) => { st.cat = el.value; st.limit = 100; redrawBody(); });
  on(root, "change", "#pfilter", (el) => { st.filter = el.value; st.limit = 100; redrawBody(); });
  on(root, "change", "#csvFile", async (el) => { const f = el.files?.[0]; el.value = ""; if (f) await importCsv(f); });

  // receive
  on(root, "input", "#rScan", (el) => { st.recv.q = el.value; keepFocus(redrawBody); });
  root.addEventListener("keydown", (e) => {
    if (e.target.id === "rScan" && e.key === "Enter") { e.preventDefault(); scanReceive(e.target.value); }
    if (e.target.id === "iScan" && e.key === "Enter") { e.preventDefault(); invScan(e.target); }
  });
  on(root, "click", "[data-radd]", (el) => { const p = get("products", el.dataset.radd); if (p) { st.recv.q = ""; addRecvLine(p); rerender(); $("#rScan")?.focus(); } });
  on(root, "input", "[data-rl]", (el) => {
    const l = st.recv.lines[int(el.dataset.rl)];
    if (!l) return;
    l[el.dataset.f] = el.value;
    if (isCashier()) return; // cashiers have no cost/margin/sum cells
    // update only dependent cells to keep the caret in place
    const tr = el.closest("tr");
    const cost = num(l.cost), price = num(l.price);
    const margin = price > 0 && cost >= 0 ? Math.round(((price - cost) / price) * 100) : null;
    tr.children[5].innerHTML = margin === null ? "—" : `<span class="pill ${margin < 15 ? "amber" : "green"}">${margin}%</span>`;
    tr.children[6].textContent = money(Math.round(cents(cost || 0) * int(l.qty)) / 100);
    const tot = recvTotals();
    const totalEl = $("#rTotal");
    if (totalEl) totalEl.textContent = money(tot.total);
  });
  on(root, "click", "[data-rrm]", (el) => { st.recv.lines.splice(int(el.dataset.rrm), 1); rerender(); });
  on(root, "change", "#rSup", (el) => { st.recv.supplierId = el.value; });
  on(root, "input", "#rInv", (el) => { st.recv.invoice = el.value; });
  on(root, "input", "#rNote", (el) => { st.recv.note = el.value; });
  on(root, "change", "#rDate", (el) => { st.recv.date = el.value || dayKey(); });
  on(root, "click", "#rSupNew", async () => { const { supplierDialog } = await import("./suppliers.js"); const s = await supplierDialog(null); if (s) { st.recv.supplierId = s.id; rerender(); } });
  on(root, "click", "[data-doc]", (el) => {
    const d = receiptDocs().find((x) => x.docId === el.dataset.doc);
    if (!d) return;
    modal({ title: t("Приёмка {i}", { i: d.invoice || fmtDate(d.date) }), ok: "", cancel: t("Закрыть"), body: `<div class="muted" style="margin-bottom:8px">${esc(fmtDateTime(d.date))} · ${esc(d.supplierName || "—")}</div><div class="tablewrap"><table><thead><tr><th>${esc(t("Товар"))}</th><th class="num">${esc(t("Кол-во"))}</th>${isCashier() ? "" : `<th class="num">${esc(t("Закупка"))}</th><th class="num">${esc(t("Сумма"))}</th>`}</tr></thead><tbody>${d.lines.map((l) => `<tr><td>${esc(l.productName)}</td><td class="num">${l.qty}</td>${isCashier() ? "" : `<td class="num">${money(l.costAzn)}</td><td class="num">${money((cents(l.costAzn) * l.qty) / 100)}</td>`}</tr>`).join("")}</tbody></table></div>${isCashier() ? "" : `<div style="text-align:right;margin-top:10px"><b>${money(d.total)}</b></div>`}` });
  });
  on(root, "click", "[data-docdel]", async (el) => {
    if (!(await requireAdmin(t("отмена приёмки")))) return;
    if (!(await confirmBox(t("Отменить приёмку? Товар будет списан обратно со склада.")))) return;
    const res = cancelReceipt(el.dataset.docdel);
    if (res.error === "stock_used") return toast(t("Нельзя отменить: часть товара «{n}» уже продана", { n: res.product?.name }), "bad");
    audit("receipt_cancel", el.dataset.docdel);
    toast(t("Приёмка отменена"));
    rerender();
  });

  // inventory
  on(root, "input", "[data-ic]", (el) => {
    const v = el.value.trim();
    if (v === "") st.inv.counts.delete(el.dataset.ic); else st.inv.counts.set(el.dataset.ic, v.replace(/\D/g, ""));
    const p = get("products", el.dataset.ic);
    const cell = el.closest("tr").lastElementChild;
    const d = v === "" ? null : int(v) - p.stock;
    cell.innerHTML = d === null ? "" : `<span class="pill ${d === 0 ? "green" : d < 0 ? "red" : "amber"}">${d > 0 ? "+" : ""}${d}</span>`;
  });
  on(root, "input", "#iq", (el) => { st.inv.q = el.value; keepFocus(redrawBody); });
  on(root, "change", "#icat", (el) => { st.inv.cat = el.value; redrawBody(); });
  on(root, "change", "#woR", (el) => { st.woReason = el.value; redrawBody(); });

  // order
  on(root, "input", "[data-oq]", (el) => st.orderQty.set(el.dataset.oq, el.value));
  on(root, "click", "[data-ocopy]", async (el) => { const sid = el.dataset.ocopy; const rows = orderRows(sid); try { await navigator.clipboard.writeText(orderText(sid ? get("suppliers", sid)?.name : "", rows)); toast(t("Скопировано — вставьте в WhatsApp или почту")); } catch { toast(t("Не удалось скопировать"), "bad"); } });
  on(root, "click", "[data-owa]", (el) => { const sid = el.dataset.owa; const sup = sid ? get("suppliers", sid) : null; const link = waLink(sup?.phone || "", orderText(sup?.name || "", orderRows(sid))); window.open(link, "_blank", "noopener"); if (sup && !waPhone(sup.phone)) toast(t("У поставщика нет телефона — выберите контакт в WhatsApp вручную")); });
  on(root, "click", "[data-otg]", (el) => { const sid = el.dataset.otg; const sup = sid ? get("suppliers", sid) : null; window.open("https://t.me/share/url?url=%20&text=" + encodeURIComponent(orderText(sup?.name || "", orderRows(sid))), "_blank", "noopener"); });
  on(root, "click", "[data-ocsv]", (el) => { const sid = el.dataset.ocsv; const sup = sid ? get("suppliers", sid) : null; download("HookahPOS_order.csv", toCsv([[t("Товар"), t("Штрихкод"), t("Остаток"), t("Заказать")], ...orderRows(sid).map((r) => [r.product.name, r.product.barcode || "", r.product.stock ?? 0, r.qty])])); });
  on(root, "click", "[data-oprint]", (el) => { const sid = el.dataset.oprint; printOrder(sid ? get("suppliers", sid)?.name : "", orderRows(sid)); });
  on(root, "click", "[data-oreceive]", (el) => {
    const sid = el.dataset.oreceive;
    st.recv.supplierId = sid;
    for (const r of orderRows(sid)) { addRecvLine(r.product, 0); const l = st.recv.lines.find((x) => x.productId === r.product.id); l.qty = r.qty; }
    setTab("receive");
    rerender();
    toast(t("Заказ перенесён в приёмку — проверьте количество и закупочные цены"));
  });
}

function invScan(input) {
  const v = input.value.trim();
  input.value = "";
  if (!v) return;
  const p = findByCode(v) || activeProducts().find((x) => norm(x.name) === norm(v));
  if (!p) return toast(t("Товар не найден"), "bad");
  if (isBundle(p)) return toast(t("Набор не считают при инвентаризации — считайте его товары"), "bad");
  const cur = st.inv.counts.get(p.id);
  st.inv.counts.set(p.id, String((cur === undefined || cur === "" ? 0 : int(cur)) + 1));
  st.inv.q = ""; st.inv.cat = "*";
  const pos = invList().findIndex((x) => x.id === p.id);
  if (pos >= st.inv.limit) st.inv.limit = pos + 1;
  rerender();
  const row = document.getElementById("inv_" + p.id);
  row?.scrollIntoView({ block: "center" });
  row?.querySelector("input")?.classList.add("hit");
  $("#iScan")?.focus();
  toast(`${p.name}: ${st.inv.counts.get(p.id)}`);
}

register({ id: "products", icon: "▦", title: () => t("Товары и склад"), render, mount, onEnter: (opts) => { if (opts?.tab) setTab(opts.tab); } });
export const goReceiveWith = (product) => { addRecvLine(product); setTab("receive"); };
