import { db, get, del, put, save } from "../store.js";
import { esc, num, int, cents, rangeFor, norm, dayKey, toCsv, download } from "../util.js";
import { t, money, fmtNum, fmtDateTime } from "../i18n.js";
import { modal, toast, confirmBox, promptBox, head, tabs, on } from "../ui.js";
import { register, rerender } from "../router.js";
import { returnableLines, createReturn, deleteReturn, voidSale, salePayments, currentShift } from "../domain.js";
import { requireAdmin, requireManager, audit, userName, isCashier } from "../auth.js";
import { printReceipt } from "../print.js";

const st = { tab: "sales", range: "today", from: dayKey(), to: dayKey(), q: "", status: "all", limit: 100 };
const METHOD = () => ({ cash: t("Наличные"), card: t("Карта"), transfer: t("Перевод"), debt: t("В долг"), split: t("Разные") });

function filteredSales() {
  const [from, to] = rangeFor(st.range, st.from, st.to);
  const q = norm(st.q.trim());
  return db.sales
    .filter((s) => {
      const d = new Date(s.date);
      if (d < from || d >= to) return false;
      if (st.status === "debt" && !(s.debtAzn > 0)) return false;
      if (st.status === "voided" && !s.voided) return false;
      if (st.status === "ok" && s.voided) return false;
      if (q) {
        const c = s.customerId ? get("customers", s.customerId)?.name || "" : "";
        if (!norm(`${s.number} ${c} ${s.user || ""} ${s.lines.map((l) => l.name).join(" ")}`).includes(q)) return false;
      }
      return true;
    })
    .slice()
    .reverse();
}

function rangeSelect() {
  const opts = [["today", t("Сегодня")], ["yesterday", t("Вчера")], ["7d", t("7 дней")], ["30d", t("30 дней")], ["month", t("Этот месяц")], ["all", t("Всё время")], ["custom", t("Период…")]];
  return `<select id="hRange" class="searchbox">${opts.map(([v, l]) => `<option value="${v}" ${st.range === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>${st.range === "custom" ? `<input type="date" id="hFrom" class="searchbox" value="${st.from}"><input type="date" id="hTo" class="searchbox" value="${st.to}">` : ""}`;
}

function salesTab() {
  const list = filteredSales();
  const shown = list.slice(0, st.limit);
  const live = list.filter((s) => !s.voided);
  const total = live.reduce((a, s) => a + cents(s.totalAzn), 0);
  const M = METHOD();
  return `<div class="toolbar">${rangeSelect()}<input id="hq" class="searchbox" placeholder="${esc(t("№ чека, клиент, товар…"))}" value="${esc(st.q)}"><select id="hStatus" class="searchbox">${[["all", t("Все чеки")], ["ok", t("Без аннулированных")], ["debt", t("С долгом")], ["voided", t("Аннулированные")]].map(([v, l]) => `<option value="${v}" ${st.status === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select><span class="grow"></span><span class="muted">${live.length} ${esc(t("чеков"))} · <b>${money(total / 100)}</b></span><button data-act="export">⇩ CSV</button></div>
<div class="panel tablewrap"><table><thead><tr><th>${esc(t("Чек"))}</th><th>${esc(t("Дата"))}</th><th>${esc(t("Клиент"))}</th><th>${esc(t("Кассир"))}</th><th>${esc(t("Оплата"))}</th><th class="num">${esc(t("Сумма"))}</th><th class="num">${esc(t("Долг"))}</th><th></th></tr></thead><tbody>${shown.length ? shown.map((s) => `<tr ${s.voided ? 'style="opacity:.55"' : ""}><td><b>№${esc(s.number)}</b> ${s.voided ? `<span class="pill red">${esc(t("аннулирован"))}</span>` : ""}</td><td>${esc(fmtDateTime(s.date))}</td><td>${esc(s.customerId ? get("customers", s.customerId)?.name || "—" : t("Без клиента"))}</td><td>${esc(s.user || "")}</td><td>${esc(M[s.paymentMethod] || s.paymentMethod || "")}</td><td class="num"><b>${money(s.totalAzn)}</b></td><td class="num">${s.debtAzn > 0 ? `<span class="pill amber">${money(s.debtAzn)}</span>` : "—"}</td><td><div class="actions"><button class="small" data-open="${s.id}">${esc(t("Открыть"))}</button><button class="small" data-print="${s.id}" title="${esc(t("Печать"))}">🖨</button>${s.voided ? "" : `<button class="small" data-return="${s.id}">${esc(t("Возврат"))}</button><button class="small danger" data-void="${s.id}" title="${esc(t("Аннулировать чек"))}">⊘</button>`}</div></td></tr>`).join("") : `<tr><td colspan="8" class="empty">${esc(t("Чеков за этот период нет"))}</td></tr>`}</tbody></table></div>${list.length > shown.length ? `<div style="text-align:center;margin-top:12px"><button data-act="more">${esc(t("Показать ещё"))} (${list.length - shown.length})</button></div>` : ""}`;
}

function returnsTab() {
  const [from, to] = rangeFor(st.range, st.from, st.to);
  const list = db.returns.filter((r) => { const d = new Date(r.date); return d >= from && d < to; }).slice().reverse();
  const M = METHOD();
  return `<div class="toolbar">${rangeSelect()}</div><div class="panel tablewrap"><table><thead><tr><th>${esc(t("Дата"))}</th><th>${esc(t("Чек"))}</th><th>${esc(t("Товары"))}</th><th class="num">${esc(t("Возврат"))}</th><th>${esc(t("Способ"))}</th><th>${esc(t("Причина"))}</th><th></th></tr></thead><tbody>${list.length ? list.map((r) => `<tr><td>${esc(fmtDateTime(r.date))}</td><td>№${esc(r.saleNumber)}</td><td>${esc((r.lines || []).map((l) => `${l.name} ×${l.qty}`).join(", "))}</td><td class="num"><b>${money(r.refundAzn)}</b>${r.debtReductionAzn > 0 ? `<div class="muted" style="font-size:11px">${esc(t("из них в счёт долга"))}: ${money(r.debtReductionAzn)}</div>` : ""}</td><td>${esc(r.debtReductionAzn >= r.refundAzn ? t("В счёт долга") : M[r.refundMethod || "cash"])}</td><td>${esc(r.reason || "")}</td><td><button class="small danger" data-delret="${r.id}">× ${esc(t("Удалить"))}</button></td></tr>`).join("") : `<tr><td colspan="7" class="empty">${esc(t("Возвратов за этот период нет"))}</td></tr>`}</tbody></table></div>`;
}

function auditTab() {
  const q = norm(st.q);
  const list = db.audit.filter((a) => !q || norm(`${a.action} ${a.details} ${a.user}`).includes(q)).slice().reverse().slice(0, 300);
  return `<div class="toolbar"><input id="hq" class="searchbox" placeholder="${esc(t("Поиск по журналу…"))}" value="${esc(st.q)}"><span class="muted">${esc(t("Последние 300 записей: вход, смены, цены, скидки, аннулирования, списания."))}</span></div><div class="panel tablewrap"><table><thead><tr><th>${esc(t("Время"))}</th><th>${esc(t("Кто"))}</th><th>${esc(t("Действие"))}</th><th>${esc(t("Детали"))}</th></tr></thead><tbody>${list.length ? list.map((a) => `<tr><td>${esc(fmtDateTime(a.at))}</td><td>${esc(a.user || "—")}</td><td><span class="pill">${esc(a.action)}</span></td><td>${esc(a.details || "")}</td></tr>`).join("") : `<tr><td colspan="4" class="empty">—</td></tr>`}</tbody></table></div>`;
}

function render() {
  const items = [{ id: "sales", label: t("Чеки") }, { id: "returns", label: t("Возвраты") }, ...(isCashier() ? [] : [{ id: "audit", label: t("Журнал действий") }])];
  if (!items.some((i) => i.id === st.tab)) st.tab = "sales";
  return `${head(t("Продажи и возвраты"), t("История чеков, возвраты и аннулирование"))}${tabs(items, st.tab)}<div id="hBody">${{ sales: salesTab, returns: returnsTab, audit: auditTab }[st.tab]()}</div>`;
}

function openSale(s) {
  const M = METHOD();
  const returned = db.returns.filter((r) => r.saleId === s.id);
  return modal({
    title: t("Чек №{n}", { n: s.number }), size: "", ok: t("Печать"), cancel: t("Закрыть"),
    body: `<div class="muted" style="margin-bottom:8px">${esc(fmtDateTime(s.date))}${s.user ? " · " + esc(s.user) : ""}${s.customerId ? " · " + esc(get("customers", s.customerId)?.name || "") : ""}</div>${s.voided ? `<div class="notice bad" style="margin-bottom:8px">${esc(t("Аннулирован"))}: ${esc(fmtDateTime(s.voided.at))} · ${esc(s.voided.by || "")} — ${esc(s.voided.reason || "")}</div>` : ""}<div class="tablewrap"><table><thead><tr><th>${esc(t("Товар"))}</th><th class="num">${esc(t("Цена"))}</th><th class="num">${esc(t("Кол-во"))}</th><th class="num">${esc(t("Сумма"))}</th></tr></thead><tbody>${s.lines.map((l) => `<tr><td>${esc(l.name)}</td><td class="num">${money(l.priceAzn)}</td><td class="num">${l.qty}</td><td class="num">${money((cents(l.priceAzn) * l.qty) / 100)}</td></tr>`).join("")}</tbody></table></div><div style="margin-top:12px">${s.discountAzn > 0 ? `<div class="kv"><span>${esc(t("Скидка"))}</span><b>−${money(s.discountAzn)}</b></div>` : ""}<div class="kv"><span>${esc(t("Итого"))}</span><b>${money(s.totalAzn)}</b></div>${salePayments(s).map((p) => `<div class="kv"><span>${esc(M[p.method])}</span><span>${money(p.amountAzn)}</span></div>`).join("")}${s.changeAzn > 0 ? `<div class="kv"><span>${esc(t("Сдача"))}</span><span>${money(s.changeAzn)}</span></div>` : ""}${s.debtAzn > 0 ? `<div class="kv"><span>${esc(t("В долг"))}</span><b>${money(s.debtAzn)}</b></div>` : ""}</div>${returned.length ? `<h4>${esc(t("Возвраты по чеку"))}</h4>${returned.map((r) => `<div class="kv"><span>${esc(fmtDateTime(r.date))} · ${esc((r.lines || []).map((l) => `${l.name} ×${l.qty}`).join(", "))}</span><b>−${money(r.refundAzn)}</b></div>`).join("")}` : ""}`,
  }).then((r) => { if (r === true) printReceipt(s); });
}

async function returnDialog(s) {
  if (!(await requireManager(t("возврат товара")))) return;
  const avail = returnableLines(s);
  if (!avail.length) return toast(t("По этому чеку всё уже возвращено"));
  const ratio = cents(s.grossAzn) ? cents(s.totalAzn) / cents(s.grossAzn) : 1;
  const r = await modal({
    title: t("Возврат по чеку №{n}", { n: s.number }), size: "",
    ok: t("Оформить возврат"),
    body: `<div class="tablewrap"><table><thead><tr><th>${esc(t("Товар"))}</th><th class="num">${esc(t("Цена"))}</th><th class="num">${esc(t("Можно вернуть"))}</th><th>${esc(t("Вернуть"))}</th></tr></thead><tbody>${avail.map((l) => `<tr><td>${esc(l.name)}</td><td class="num">${money((cents(l.priceAzn) * ratio) / 100)}</td><td class="num">${l.can}</td><td><input class="cell" data-rq="${l.productId}" data-max="${l.can}" data-price="${l.priceAzn}" value="0" style="width:70px"></td></tr>`).join("")}</tbody></table></div>${s.discountAzn > 0 ? `<div class="hint muted" style="margin-top:6px">${esc(t("Цены указаны с учётом скидки по чеку."))}</div>` : ""}<div class="formgrid" style="margin-top:12px"><div class="field"><label>${esc(t("Вернуть деньги"))}</label><select id="rMethod"><option value="cash">${esc(t("Наличными"))}</option><option value="card">${esc(t("На карту"))}</option><option value="transfer">${esc(t("Переводом"))}</option></select></div><div class="field"><label>${esc(t("Причина"))}</label><input id="rReason" maxlength="120"></div></div><div id="rSum" class="notice" style="margin-top:12px">${esc(t("К возврату"))}: <b>${money(0)}</b></div>`,
    onOpen: (box) => {
      box.addEventListener("input", () => {
        let sum = 0;
        box.querySelectorAll("[data-rq]").forEach((i) => { sum += Math.round(cents(i.dataset.price) * Math.max(0, int(i.value)) * ratio); });
        box.querySelector("#rSum").innerHTML = `${esc(t("К возврату"))}: <b>${money(sum / 100)}</b>`;
      });
    },
    onOk: async (box) => {
      const items = Array.from(box.querySelectorAll("[data-rq]")).map((i) => ({ productId: i.dataset.rq, qty: int(i.value) })).filter((x) => x.qty > 0);
      if (!items.length) return toast(t("Укажите количество"), "bad"), false;
      const method = box.querySelector("#rMethod").value;
      if (db.settings.requireShift && !currentShift()) return toast(t("Сначала откройте смену"), "bad"), false;
      const res = createReturn(s, items, { method, reason: box.querySelector("#rReason").value.trim(), user: userName() });
      if (res.error) return toast(t("Нельзя вернуть больше, чем куплено"), "bad"), false;
      audit("return", `№${s.number}: ${res.ret.refundAzn}`);
      await save();
      toast(t("Возврат оформлен: {x}", { x: money(res.ret.refundAzn) }));
      return true;
    },
  });
  if (r === true) rerender();
}

async function voidDialog(s) {
  if (!(await requireAdmin(t("аннулирование чека")))) return;
  if (db.returns.some((x) => x.saleId === s.id)) return toast(t("По чеку есть возвраты — аннулировать нельзя"), "bad");
  const sh = s.shiftId ? get("shifts", s.shiftId) : null;
  if (sh?.closedAt) return toast(t("Смена этого чека закрыта. Оформите возврат вместо аннулирования."), "bad");
  const reason = await promptBox(t("Причина аннулирования"), { title: t("Аннулировать чек №{n}?", { n: s.number }), hint: t("Товар вернётся на склад, чек исчезнет из отчётов и долгов."), ok: t("Аннулировать") });
  if (!reason || !reason.trim()) return;
  const res = voidSale(s, reason.trim(), userName());
  if (res.error) return toast(t("Не удалось аннулировать"), "bad");
  audit("void_sale", `№${s.number}: ${reason}`);
  await save();
  toast(t("Чек аннулирован"));
  rerender();
}

function mount(root) {
  on(root, "click", "[data-tab]", (el) => { st.tab = el.dataset.tab; st.q = ""; rerender(); });
  on(root, "change", "#hRange", (el) => { st.range = el.value; rerender(); });
  on(root, "change", "#hFrom", (el) => { st.from = el.value || dayKey(); rerender(); });
  on(root, "change", "#hTo", (el) => { st.to = el.value || dayKey(); rerender(); });
  on(root, "change", "#hStatus", (el) => { st.status = el.value; rerender(); });
  on(root, "input", "#hq", (el) => { st.q = el.value; st.limit = 100; const p = el.selectionStart; document.getElementById("hBody").innerHTML = { sales: salesTab, returns: returnsTab, audit: auditTab }[st.tab](); const n = document.getElementById("hq"); n.focus(); n.setSelectionRange(p, p); });
  on(root, "click", "[data-act]", (el) => {
    if (el.dataset.act === "more") { st.limit += 200; rerender(); }
    else if (el.dataset.act === "export") {
      const M = METHOD();
      download("HookahPOS_sales.csv", toCsv([[t("Чек"), t("Дата"), t("Клиент"), t("Кассир"), t("Сумма"), t("Оплачено"), t("Долг"), t("Оплата"), t("Статус")], ...filteredSales().map((s) => [s.number, s.date, get("customers", s.customerId)?.name || "", s.user || "", s.totalAzn, s.paidAzn, s.debtAzn, M[s.paymentMethod] || s.paymentMethod, s.voided ? "void" : ""])]), "text/csv;charset=utf-8");
    }
  });
  on(root, "click", "[data-open]", (el) => openSale(get("sales", el.dataset.open)));
  on(root, "click", "[data-print]", (el) => printReceipt(get("sales", el.dataset.print)));
  on(root, "click", "[data-return]", (el) => returnDialog(get("sales", el.dataset.return)));
  on(root, "click", "[data-void]", (el) => voidDialog(get("sales", el.dataset.void)));
  on(root, "click", "[data-delret]", async (el) => {
    const r = get("returns", el.dataset.delret);
    if (!r) return;
    if (!(await requireAdmin(t("удаление возврата")))) return;
    if (!(await confirmBox(t("Удалить возврат? Товар снова спишется со склада.")))) return;
    const res = deleteReturn(r);
    if (res.error) return toast(t("Нельзя удалить: товар из возврата уже продан или списан"), "bad");
    audit("return_delete", `№${r.saleNumber}`);
    await save();
    rerender();
  });
}

register({ id: "history", icon: "◷", title: () => t("Продажи и возвраты"), render, mount });
