import { db, get, put, del, save } from "../store.js";
import { esc, uid, num, norm, toCsv, download, cents } from "../util.js";
import { t, money, fmtNum, fmtDateTime } from "../i18n.js";
import { modal, toast, confirmBox, head, on } from "../ui.js";
import { register, rerender } from "../router.js";
import { waLink, waPhone, debtMap, payDebt, currentShift, salePayments } from "../domain.js";
import { requireAdmin, audit, userName, mine } from "../auth.js";

const st = { q: "", onlyDebt: false };

export async function customerDialog(c) {
  const isNew = !c;
  const x = c || { id: uid() };
  const r = await modal({
    title: isNew ? t("Новый клиент") : t("Клиент: {n}", { n: x.name }),
    body: `<div class="formgrid"><div class="field wide"><label>${esc(t("Имя"))} *</label><input id="cName" value="${esc(x.name || "")}" maxlength="80"></div><div class="field"><label>${esc(t("Телефон"))}</label><input id="cPhone" value="${esc(x.phone || "")}" maxlength="30"></div><div class="field"><label>${esc(t("Личная скидка, %"))}</label><input id="cDisc" inputmode="decimal" value="${x.discountPct || ""}" placeholder="0"><span class="hint">${esc(t("Подставляется на кассе при выборе клиента"))}</span></div><div class="field"><label>${esc(t("Лимит долга, AZN"))}</label><input id="cLimit" inputmode="decimal" value="${x.debtLimit || ""}" placeholder="${esc(t("без лимита"))}"><span class="hint">${esc(t("Касса не даст продать в долг сверх этой суммы"))}</span></div><div class="field wide"><label>${esc(t("Заметка"))}</label><input id="cNote" value="${esc(x.note || "")}" maxlength="200"></div></div>`,
    onOk: (box) => {
      const name = box.querySelector("#cName").value.trim();
      const disc = num(box.querySelector("#cDisc").value || 0);
      const limit = num(box.querySelector("#cLimit").value || 0);
      if (!name) return toast(t("Укажите имя"), "bad"), false;
      if (!(limit >= 0)) return toast(t("Лимит долга не может быть отрицательным"), "bad"), false;
      if (!(disc >= 0 && disc <= 100)) return toast(t("Скидка от 0 до 100%"), "bad"), false;
      Object.assign(x, { name, phone: box.querySelector("#cPhone").value.trim(), note: box.querySelector("#cNote").value.trim(), discountPct: disc, debtLimit: limit });
      put("customers", x);
      toast(t("Клиент сохранён"));
      return x;
    },
  });
  return r && r !== true ? r : null;
}

export async function payDialog(c) {
  const owed = debtMap().get(c.id) || 0;
  if (!owed) return toast(t("У клиента нет долга")), false;
  const r = await modal({
    title: t("Приём оплаты: {n}", { n: c.name }),
    size: "narrow",
    ok: t("Принять"),
    body: `<div class="grid"><div class="notice warn">${esc(t("Долг"))}: <b>${money(owed)}</b></div><div class="field"><label>${esc(t("Сумма"))}, ₼ *</label><input id="pAmt" inputmode="decimal" value="${owed.toFixed(2)}" autofocus></div><div class="field"><label>${esc(t("Способ"))}</label><select id="pMethod"><option value="cash">${esc(t("Наличные"))}</option><option value="card">${esc(t("Карта"))}</option><option value="transfer">${esc(t("Перевод"))}</option></select></div></div>`,
    onOk: (box) => {
      if (db.settings.requireShift && !currentShift()) return toast(t("Сначала откройте смену"), "bad"), false;
      const a = num(box.querySelector("#pAmt").value);
      const res = payDebt(c.id, a, box.querySelector("#pMethod").value, userName());
      if (res.error) return toast(t("Сумма должна быть больше 0 и не больше долга"), "bad"), false;
      audit("debt_payment", `${c.name}: ${a}`);
      toast(t("Оплата принята"));
      return true;
    },
  });
  return r === true;
}

function historyDialog(c) {
  const rows = [];
  for (const s of db.sales) if (s.customerId === c.id && !s.voided) rows.push({ own: mine(s), date: s.date, label: t("Чек №{n}", { n: s.number }), total: s.totalAzn, debtDelta: s.debtAzn });
  for (const r of db.returns) if (r.customerId === c.id) rows.push({ own: mine(r), date: r.date, label: t("Возврат по чеку №{n}", { n: r.saleNumber }), total: -r.refundAzn, debtDelta: -r.debtReductionAzn });
  for (const p of db.payments) if (p.customerId === c.id) rows.push({ own: mine(p), date: p.date, label: t("Оплата долга"), total: 0, debtDelta: -p.amountAzn });
  rows.sort((a, b) => (a.date < b.date ? -1 : 1));
  let bal = 0;
  const out = rows.map((r) => { bal = Math.max(0, Math.round((bal + r.debtDelta) * 100) / 100); if (!r.own) return ""; return `<tr><td>${esc(fmtDateTime(r.date))}</td><td>${esc(r.label)}</td><td class="num">${r.total ? money(r.total) : ""}</td><td class="num">${r.debtDelta ? (r.debtDelta > 0 ? "+" : "") + fmtNum(r.debtDelta) : ""}</td><td class="num"><b>${fmtNum(bal)}</b></td></tr>`; });
  return modal({ title: t("История: {n}", { n: c.name }), size: "wide", ok: "", cancel: t("Закрыть"), body: `<div class="tablewrap"><table><thead><tr><th>${esc(t("Дата"))}</th><th>${esc(t("Операция"))}</th><th class="num">${esc(t("Сумма"))}</th><th class="num">${esc(t("Долг ±"))}</th><th class="num">${esc(t("Долг"))}</th></tr></thead><tbody>${out.reverse().filter(Boolean).join("") || `<tr><td colspan="5" class="empty">—</td></tr>`}</tbody></table></div>` });
}

function lastPurchase(map, id) { return map.get(id) || ""; }

function render() {
  const dm = debtMap();
  const last = new Map();
  const spent = new Map();
  for (const s of db.sales) if (!s.voided && s.customerId && mine(s)) { if ((last.get(s.customerId) || "") < s.date) last.set(s.customerId, s.date); spent.set(s.customerId, (spent.get(s.customerId) || 0) + cents(s.totalAzn)); }
  const q = norm(st.q);
  const list = db.customers.filter((c) => (!q || norm(c.name + " " + (c.phone || "")).includes(q)) && (!st.onlyDebt || (dm.get(c.id) || 0) > 0)).sort((a, b) => (dm.get(b.id) || 0) - (dm.get(a.id) || 0) || a.name.localeCompare(b.name));
  let totalDebt = 0;
  for (const v of dm.values()) totalDebt += cents(v);
  const debtors = Array.from(dm.values()).filter((v) => v > 0).length;
  return `${head(t("Клиенты и долги"), t("Постоянные покупатели, скидки и долги"), `<button class="primary" data-act="new">＋ ${esc(t("Новый клиент"))}</button><button data-act="export">⇩ ${esc(t("Экспорт CSV"))}</button>`)}
<div class="stats"><div class="panel stat"><div class="label">${esc(t("Клиентов"))}</div><div class="value">${db.customers.length}</div></div><div class="panel stat"><div class="label">${esc(t("Должны магазину"))}</div><div class="value" style="color:${totalDebt ? "var(--red)" : "inherit"}">${money(totalDebt / 100)}</div><div class="hint">${debtors} ${esc(t("должн."))}</div></div></div>
<div class="toolbar"><input id="cq" class="searchbox" placeholder="${esc(t("Поиск по имени или телефону…"))}" value="${esc(st.q)}"><label class="checkrow"><input type="checkbox" id="cdebt" ${st.onlyDebt ? "checked" : ""}>${esc(t("Только с долгом"))}</label></div>
<div class="panel tablewrap"><table><thead><tr><th>${esc(t("Клиент"))}</th><th>${esc(t("Телефон"))}</th><th class="num">${esc(t("Скидка"))}</th><th class="num">${esc(t("Покупок на"))}</th><th>${esc(t("Последняя покупка"))}</th><th class="num">${esc(t("Долг"))}</th><th></th></tr></thead><tbody>${list.length ? list.map((c) => { const d = dm.get(c.id) || 0; return `<tr><td><b>${esc(c.name)}</b>${c.note ? `<div class="muted" style="font-size:11px">${esc(c.note)}</div>` : ""}</td><td>${esc(c.phone || "—")}</td><td class="num">${c.discountPct ? c.discountPct + "%" : "—"}</td><td class="num">${money((spent.get(c.id) || 0) / 100)}</td><td>${last.get(c.id) ? esc(fmtDateTime(last.get(c.id))) : "—"}</td><td class="num">${d ? `<span class="pill red">${money(d)}</span>` : `<span class="pill green">0</span>`}</td><td><div class="actions">${d ? `<button class="small success" data-pay="${c.id}">${esc(t("Принять оплату"))}</button><button class="small" data-remind="${c.id}">${esc(t("Напомнить"))}</button>` : ""}<button class="small" data-hist="${c.id}">${esc(t("История"))}</button><button class="small" data-edit="${c.id}">${esc(t("Изменить"))}</button><button class="small danger" data-del="${c.id}">×</button></div></td></tr>`; }).join("") : `<tr><td colspan="7" class="empty">${esc(t("Клиентов пока нет"))}</td></tr>`}</tbody></table></div>`;
}

function mount(root) {
  on(root, "click", "[data-act]", async (el) => {
    if (el.dataset.act === "new") { await customerDialog(null); rerender(); }
    else if (el.dataset.act === "export") { const dm = debtMap(); download("HookahPOS_customers.csv", toCsv([[t("Клиент"), t("Телефон"), t("Скидка"), t("Долг")], ...db.customers.map((c) => [c.name, c.phone || "", c.discountPct || 0, dm.get(c.id) || 0])]), "text/csv;charset=utf-8"); }
  });
  on(root, "click", "[data-edit]", async (el) => { await customerDialog(get("customers", el.dataset.edit)); rerender(); });
  on(root, "click", "[data-remind]", (el) => {
    const c = get("customers", el.dataset.remind);
    const d = debtMap().get(c.id) || 0;
    if (!c || d <= 0) return;
    const text = t("Здравствуйте, {n}! Напоминаем: ваш долг в «{s}» составляет {a}.", { n: c.name, s: db.settings.storeName || "", a: money(d) }) + (db.settings.storePhone ? " " + t("Телефон") + ": " + db.settings.storePhone + "." : "") + " " + t("Спасибо!");
    if (!waPhone(c.phone)) toast(t("У клиента нет телефона — выберите контакт в WhatsApp вручную"));
    window.open(waLink(c.phone, text), "_blank", "noopener");
    audit("debt_reminder", c.name);
  });
  on(root, "click", "[data-pay]", async (el) => { await payDialog(get("customers", el.dataset.pay)); rerender(); });
  on(root, "click", "[data-hist]", (el) => historyDialog(get("customers", el.dataset.hist)));
  on(root, "click", "[data-del]", async (el) => {
    const c = get("customers", el.dataset.del);
    if (!c) return;
    const used = db.sales.some((s) => s.customerId === c.id) || db.payments.some((p) => p.customerId === c.id) || db.returns.some((r) => r.customerId === c.id);
    if (used) return toast(t("У клиента есть история покупок — удалять нельзя"), "bad");
    if (!(await requireAdmin(t("удаление клиента")))) return;
    if (!(await confirmBox(t("Удалить клиента «{n}»?", { n: c.name })))) return;
    del("customers", c.id);
    audit("customer_delete", c.name);
    rerender();
  });
  on(root, "input", "#cq", (el) => { st.q = el.value; const p = el.selectionStart; rerender(); const n = document.getElementById("cq"); n.focus(); n.setSelectionRange(p, p); });
  on(root, "change", "#cdebt", (el) => { st.onlyDebt = el.checked; rerender(); });
}

register({ id: "customers", icon: "♙", title: () => t("Клиенты и долги"), render, mount });
