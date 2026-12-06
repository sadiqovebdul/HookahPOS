// Shop running costs (rent, salaries, utilities…) and the net profit they lead to. Admin only.
import { db, touchSettings } from "../store.js";
import { esc, uid, num, rangeFor, dayKey } from "../util.js";
import { t, money, fmtDate } from "../i18n.js";
import { modal, toast, confirmBox, head, on } from "../ui.js";
import { register, rerender } from "../router.js";
import { audit, userName } from "../auth.js";
import { COST_CATEGORIES, addCost, deleteCost, applyRecurringCosts, periodReport } from "../domain.js";

const st = { range: "month", from: dayKey(), to: dayKey() };

const allCategories = () => {
  const out = COST_CATEGORIES.slice();
  for (const c of db.costs) if (c.category && !out.includes(c.category)) out.push(c.category);
  for (const r of db.settings.recurringCosts || []) if (r.category && !out.includes(r.category)) out.push(r.category);
  return out;
};
const catList = (id) => `<datalist id="${id}">${allCategories().map((c) => `<option value="${esc(t(c))}">`).join("")}</datalist>`;
/** The user may type the translated name: map it back to the stored (Russian) one. */
const storedCategory = (typed) => allCategories().find((c) => t(c) === typed.trim()) || typed.trim();
const monthNow = () => dayKey().slice(0, 7);

export async function costDialog() {
  const r = await modal({
    title: t("Новый расход"),
    size: "narrow",
    body: `<div class="grid"><div class="notice">${esc(t("Сюда вносят то, что платится не из кассы: аренда, зарплата, коммунальные услуги, реклама. Расходы из кассы (смена → «Расход») учитываются отдельно и уже входят в отчёты."))}</div>
<div class="field"><label>${esc(t("Сумма"))}, ₼ *</label><input id="cAmt" inputmode="decimal" autofocus></div>
<div class="field"><label>${esc(t("Категория"))} *</label><input id="cCat" list="cCats" value="${esc(t(COST_CATEGORIES[0]))}" maxlength="40">${catList("cCats")}</div>
<div class="field"><label>${esc(t("Дата"))}</label><input id="cDate" type="date" value="${dayKey()}"></div>
<div class="field"><label>${esc(t("Комментарий"))}</label><input id="cNote" maxlength="120"></div></div>`,
    onOk: (box) => {
      const a = num(box.querySelector("#cAmt").value);
      const cat = storedCategory(box.querySelector("#cCat").value);
      if (!(a > 0)) return toast(t("Укажите сумму"), "bad"), false;
      if (!cat) return toast(t("Укажите категорию"), "bad"), false;
      const day = box.querySelector("#cDate").value || dayKey();
      const res = addCost({ date: new Date(day + "T12:00:00"), amount: a, category: cat, note: box.querySelector("#cNote").value, user: userName() });
      if (res.error) return toast(t("Неверные данные"), "bad"), false;
      audit("cost_add", `${cat}: ${a}`);
      toast(t("Расход записан"));
      return true;
    },
  });
  return r === true;
}

export async function recurringDialog(tpl) {
  const x = tpl || { id: uid(), active: true, day: 1, start: monthNow(), amountAzn: "", category: COST_CATEGORIES[0] };
  const r = await modal({
    title: tpl ? t("Постоянный расход") : t("Новый постоянный расход"),
    size: "narrow",
    body: `<div class="grid"><div class="notice">${esc(t("Такой расход записывается сам каждый месяц в выбранное число (например, аренда). Если число уже прошло, расход за этот месяц запишется сразу."))}</div>
<div class="field"><label>${esc(t("Категория"))} *</label><input id="rCat" list="rCats" value="${esc(t(x.category))}" maxlength="40">${catList("rCats")}</div>
<div class="field"><label>${esc(t("Сумма в месяц"))}, ₼ *</label><input id="rAmt" inputmode="decimal" value="${esc(x.amountAzn)}"></div>
<div class="field"><label>${esc(t("Число месяца (1–31)"))}</label><input id="rDay" inputmode="numeric" value="${esc(x.day)}"></div>
<div class="field"><label>${esc(t("Начиная с месяца"))}</label><input id="rStart" type="month" value="${esc(x.start)}"></div>
<div class="field"><label>${esc(t("Комментарий"))}</label><input id="rNote" maxlength="120" value="${esc(x.note || "")}"></div></div>`,
    onOk: (box) => {
      const a = num(box.querySelector("#rAmt").value);
      const cat = storedCategory(box.querySelector("#rCat").value);
      const day = Math.round(num(box.querySelector("#rDay").value));
      const start = box.querySelector("#rStart").value;
      if (!(a > 0)) return toast(t("Укажите сумму"), "bad"), false;
      if (!cat) return toast(t("Укажите категорию"), "bad"), false;
      if (!(day >= 1 && day <= 31)) return toast(t("Число месяца: от 1 до 31"), "bad"), false;
      if (!/^\d{4}-\d{2}$/.test(start)) return toast(t("Укажите месяц"), "bad"), false;
      Object.assign(x, { category: cat, amountAzn: Math.round(a * 100) / 100, day, start, note: box.querySelector("#rNote").value.trim() });
      if (!tpl) db.settings.recurringCosts.push(x);
      touchSettings();
      audit("cost_recurring", `${cat}: ${a}/${t("мес")}`);
      const n = applyRecurringCosts();
      toast(n ? t("Сохранено. Записано расходов: {n}", { n }) : t("Сохранено"));
      return true;
    },
  });
  return r === true;
}

function render() {
  const [from, to] = rangeFor(st.range, st.from, st.to);
  const rep = periodReport(from, to);
  const costs = rep.costs.slice().sort((a, b) => (a.date < b.date ? 1 : -1));
  const max = Math.max(1, ...rep.byCostCategory.map((c) => c.amount));
  const rec = db.settings.recurringCosts || [];
  const opts = [["month", t("Этот месяц")], ["lastmonth", t("Прошлый месяц")], ["30d", t("30 дней")], ["year", t("Этот год")], ["all", t("Всё время")], ["custom", t("Период…")]];
  const stat = (label, value, hint = "", color = "") => `<div class="panel stat"><div class="label">${esc(label)}</div><div class="value" ${color ? `style="color:var(--${color})"` : ""}>${value}</div>${hint ? `<div class="hint">${esc(hint)}</div>` : ""}</div>`;
  return `${head(t("Расходы"), t("Аренда, зарплата, коммуналка — и чистая прибыль после них"), `<button class="primary" data-act="new">＋ ${esc(t("Расход"))}</button><button data-act="recur">🔁 ${esc(t("Постоянный расход"))}</button>`)}
<div class="toolbar"><select id="cRange" class="searchbox">${opts.map(([v, l]) => `<option value="${v}" ${st.range === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>${st.range === "custom" ? `<input type="date" id="cFrom" class="searchbox" value="${st.from}"><input type="date" id="cTo" class="searchbox" value="${st.to}">` : ""}<span class="muted">${esc(fmtDate(from))} — ${esc(fmtDate(new Date(to.getTime() - 1)))}</span></div>
<div class="stats">${stat(t("Расходы магазина"), money(rep.bizSpent), `${costs.length} ${t("записей")}`)}${stat(t("Валовая прибыль"), money(rep.profit), t("продажи − себестоимость"))}${stat(t("Расходы из кассы и списания"), money(rep.spent + rep.writeoffCost), t("уже учтены в отчётах"))}${stat(t("Чистая прибыль"), money(rep.netProfit), t("прибыль − все расходы и списания"), rep.netProfit < 0 ? "red" : "green")}</div>
<div class="grid cols2"><section class="panel"><div class="pad"><h3 style="margin:0">${esc(t("Записи"))}</h3></div><div class="tablewrap" style="max-height:60vh"><table><thead><tr><th>${esc(t("Дата"))}</th><th>${esc(t("Категория"))}</th><th>${esc(t("Комментарий"))}</th><th class="num">${esc(t("Сумма"))}</th><th></th></tr></thead><tbody>${costs.length ? costs.map((c) => `<tr><td>${esc(fmtDate(c.date))}</td><td>${esc(t(c.category))}${c.recurId ? ` <span class="pill" title="${esc(t("Постоянный расход"))}">🔁</span>` : ""}</td><td class="muted">${esc(c.note || "")}</td><td class="num">${money(c.amountAzn)}</td><td><button class="small danger" data-del="${c.id}" title="${esc(t("Удалить"))}">×</button></td></tr>`).join("") : `<tr><td colspan="5" class="empty">${esc(t("За этот период расходов нет"))}</td></tr>`}</tbody></table></div></section>
<div class="grid"><section class="panel pad"><h3 style="margin-top:0">${esc(t("По категориям"))}</h3>${rep.byCostCategory.length ? rep.byCostCategory.map((c) => `<div class="kv"><span>${esc(t(c.name))}</span><span style="display:flex;align-items:center;gap:10px"><span style="width:110px"><div class="bar"><i style="width:${Math.round((c.amount / max) * 100)}%"></i></div></span><b>${money(c.amount)}</b></span></div>`).join("") : `<div class="muted">${esc(t("Нет данных"))}</div>`}</section>
<section class="panel pad"><h3 style="margin-top:0">${esc(t("Постоянные расходы (каждый месяц)"))}</h3>${rec.length ? rec.map((r) => `<div class="kv"><span>${esc(t(r.category))}${r.note ? ` <span class="muted">· ${esc(r.note)}</span>` : ""}<div class="muted" style="font-size:11.5px">${esc(t("каждого {d}-го числа, с {m}", { d: r.day, m: r.start }))}${r.active === false ? " · " + esc(t("выключен")) : ""}</div></span><span style="display:flex;align-items:center;gap:6px"><b>${money(r.amountAzn)}</b><button class="small" data-redit="${r.id}">${esc(t("Изменить"))}</button><button class="small" data-rtoggle="${r.id}">${esc(r.active === false ? t("Включить") : t("Выключить"))}</button><button class="small danger" data-rdel="${r.id}">×</button></span></div>`).join("") : `<div class="muted">${esc(t("Нет. Добавьте, например, аренду — она будет записываться сама."))}</div>`}</section></div></div>`;
}

function mount(root) {
  on(root, "change", "#cRange", (el) => { st.range = el.value; rerender(); });
  on(root, "change", "#cFrom", (el) => { st.from = el.value || dayKey(); rerender(); });
  on(root, "change", "#cTo", (el) => { st.to = el.value || dayKey(); rerender(); });
  on(root, "click", "[data-act=new]", async () => { if (await costDialog()) rerender(); });
  on(root, "click", "[data-act=recur]", async () => { if (await recurringDialog(null)) rerender(); });
  on(root, "click", "[data-redit]", async (el) => { if (await recurringDialog(db.settings.recurringCosts.find((x) => x.id === el.dataset.redit))) rerender(); });
  on(root, "click", "[data-rtoggle]", (el) => {
    const r = db.settings.recurringCosts.find((x) => x.id === el.dataset.rtoggle);
    if (!r) return;
    r.active = r.active === false;
    touchSettings();
    if (r.active) applyRecurringCosts();
    rerender();
  });
  on(root, "click", "[data-rdel]", async (el) => {
    const r = db.settings.recurringCosts.find((x) => x.id === el.dataset.rdel);
    if (!r || !(await confirmBox(t("Удалить постоянный расход «{n}»? Уже записанные расходы останутся.", { n: t(r.category) })))) return;
    db.settings.recurringCosts = db.settings.recurringCosts.filter((x) => x.id !== r.id);
    touchSettings();
    audit("cost_recurring_delete", r.category);
    rerender();
  });
  on(root, "click", "[data-del]", async (el) => {
    const c = db.costs.find((x) => x.id === el.dataset.del);
    if (!c || !(await confirmBox(t("Удалить расход «{c}» на {a}?", { c: t(c.category), a: money(c.amountAzn) })))) return;
    deleteCost(c);
    audit("cost_delete", `${c.category}: ${c.amountAzn}`);
    rerender();
  });
}

register({ id: "costs", icon: "₼", title: () => t("Расходы"), render, mount });
